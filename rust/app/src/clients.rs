//! Устройства: чей это запрос, адрес TorrServer устройства, список для админки.
use crate::ctx::Ctx;
use crate::db;
use crate::http::{Fail, Out, Req, Resp, Router};
use crate::js::{self, now_ms};
use crate::{guard, net_address as na, schemas, zod};
use hmac::Mac;
use http::Method;
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};

const TOUCH_MS: i64 = 10 * 60 * 1000;

#[derive(Default)]
pub struct Clients {
    known: Mutex<HashMap<String, Value>>,
    dirty: Mutex<HashSet<String>>,
}

fn from_row(r: &Value) -> Value {
    json!({
        "firstSeen": r["first_seen"], "userAgent": r["user_agent"], "ip": r["ip"], "acceptLanguage": r["accept_language"], "lastSeen": r["last_seen"],
        "torrentServer": r["torrent_server"].as_str().and_then(|t| serde_json::from_str::<Value>(t).ok()).unwrap_or(Value::Null),
        "authEnabled": r["auth_enabled"] == 1
    })
}

fn upsert(c: &Ctx, id: &str, d: &Value) -> db::R<usize> {
    let ts = d.get("torrentServer").filter(|v| !v.is_null()).map(|v| v.to_string());
    let s = |k: &str| d.get(k).and_then(|v| v.as_str());
    let n = |k: &str| d.get(k).and_then(|v| v.as_i64());
    c.db.exec("INSERT INTO clients (client_id, first_seen, last_seen, user_agent, ip, accept_language, torrent_server, auth_enabled)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(client_id) DO UPDATE SET first_seen = excluded.first_seen, last_seen = excluded.last_seen,
        user_agent = excluded.user_agent, ip = excluded.ip, accept_language = excluded.accept_language, torrent_server = excluded.torrent_server,
        auth_enabled = excluded.auth_enabled",
        &[&id, &n("firstSeen"), &n("lastSeen"), &s("userAgent"), &s("ip"), &s("acceptLanguage"), &ts, &(d.get("authEnabled") == Some(&Value::Bool(true)))])
}

pub fn get(c: &Ctx, id: &str) -> Option<Value> {
    if !zod::valid_key(id) { return None; }
    if let Some(v) = c.clients.known.lock().unwrap().get(id) { return Some(v.clone()); }
    let v = from_row(&c.db.one("SELECT * FROM clients WHERE client_id = ?", &[&id]).ok()??);
    c.clients.known.lock().unwrap().insert(id.into(), v.clone());
    Some(v)
}
pub fn save(c: &Ctx, id: &str, d: Value) -> db::R<()> {
    if !zod::valid_key(id) { return Ok(()); }
    upsert(c, id, &d)?;
    c.clients.dirty.lock().unwrap().remove(id);
    c.clients.known.lock().unwrap().insert(id.into(), d);
    Ok(())
}
/// Мелкие правки (последнее обращение) пишутся в базу раз в минуту
fn touch(c: &Ctx, id: &str, d: Value) {
    c.clients.known.lock().unwrap().insert(id.into(), d);
    c.clients.dirty.lock().unwrap().insert(id.into());
}
pub fn forget(c: &Ctx, id: &str) {
    c.clients.known.lock().unwrap().remove(id);
    c.clients.dirty.lock().unwrap().remove(id);
}
pub fn flush(c: &Ctx) {
    let ids: Vec<String> = c.clients.dirty.lock().unwrap().drain().collect();
    for id in ids {
        let d = c.clients.known.lock().unwrap().get(&id).cloned();
        if let Some(d) = d { if let Err(e) = upsert(c, &id, &d) { eprintln!("[clients] {id}: {e}"); } }
    }
}
pub fn all(c: &Ctx) -> Vec<(String, Value)> {
    let known = c.clients.known.lock().unwrap().clone();
    let mut seen = HashSet::new();
    let mut out: Vec<(String, Value)> = c.db.all("SELECT * FROM clients", &[]).unwrap_or_default().iter().map(|r| {
        let id = r["client_id"].as_str().unwrap_or("").to_string();
        seen.insert(id.clone());
        let d = known.get(&id).cloned().unwrap_or_else(|| from_row(r));
        (id, d)
    }).collect();
    out.extend(known.into_iter().filter(|(k, _)| !seen.contains(k)));
    out
}

/// clientId запроса: явный — из запроса, иначе вычисленный с секретом сервера
pub fn client_id(c: &Ctx, q: &Req) -> Result<String, Fail> {
    let given = [q.query.get("clientId"), q.body.get("clientId")].into_iter().flatten().find(|v| js::truthy(v));
    if let Some(id) = given.and_then(|v| v.as_str()).filter(|s| zod::valid_key(s)) {
        if let Some(mut k) = get(c, id) {
            if now_ms() - k["lastSeen"].as_i64().unwrap_or(0) > TOUCH_MS {
                k["lastSeen"] = json!(now_ms());
                touch(c, id, k);
            }
        }
        return Ok(id.to_string());
    }
    let or = |s: String| if s.is_empty() { "unknown".to_string() } else { s };
    let (ua, lang, ip) = (or(q.header_lossy("user-agent")), or(q.header_lossy("accept-language")), q.address().text());
    let data = format!("{ip}-{ua}-{lang}");
    let legacy = { use md5::Digest; hex::encode(md5::Md5::digest(data.as_bytes())) };
    let id = if get(c, &legacy).is_some() { legacy } else {
        let mut m = hmac::Hmac::<sha2::Sha256>::new_from_slice(c.id_secret.as_bytes()).unwrap();
        m.update(data.as_bytes());
        hex::encode(m.finalize().into_bytes())[..32].to_string()
    };
    match get(c, &id) {
        Some(mut k) => { k["lastSeen"] = json!(now_ms()); k["ip"] = json!(ip); touch(c, &id, k); }
        None => {
            println!("🆕 Новый клиент: {id} (IP: {ip})");
            save(c, &id, json!({ "firstSeen": now_ms(), "userAgent": ua, "ip": ip, "acceptLanguage": lang, "lastSeen": now_ms(), "torrentServer": null, "authEnabled": false }))?;
        }
    }
    Ok(id)
}

/// Для старой админки, которая подставляет эти строки в разметку
fn plain(v: &Value) -> Value {
    match v.as_str() { Some(s) => json!(s.chars().filter(|c| !"<>\"'`&".contains(*c)).collect::<String>()), None => v.clone() }
}

fn get_config(c: &Arc<Ctx>, q: &Req) -> Out {
    let v = q.valid_query(&schemas::client_id())?;
    // Снаружи новому устройству — случайный id: он и есть ключ к его данным
    let id = match v.get("clientId").and_then(|x| x.as_str()) {
        Some(s) => s.to_string(),
        None if q.address().ip.is_some_and(|i| na::is_internal(&i)) => q.client_id.clone(),
        None => format!("d{}", js::random_hex(16)),
    };
    let ts = get(c, &id).map(|d| d["torrentServer"].clone()).unwrap_or(Value::Null);
    let s = |k: &str| js::str_or(ts.get(k));
    let has = !s("url").is_empty();
    Ok(Resp::json(json!({
        "clientId": id,
        "config": { "url": s("url"), "authEnabled": ts.get("authEnabled").is_some_and(js::truthy), "login": s("login"), "password": s("password"), "hasPassword": !s("password").is_empty() },
        "hasSavedConfig": has, "timestamp": now_ms()
    })))
}

fn set_config(c: &Arc<Ctx>, q: &Req) -> Out {
    let v = q.valid_body(&schemas::client_config())?;
    let id = v.get("clientId").and_then(|x| x.as_str());
    let mut d = id.and_then(|i| get(c, i)).unwrap_or_else(|| json!({ "firstSeen": now_ms() }));
    let mut ts = Map::new();
    ts.insert("url".into(), json!(js::str_or(v.get("url"))));
    ts.insert("authEnabled".into(), json!(v.get("authEnabled").is_some_and(js::truthy)));
    ts.insert("login".into(), json!(js::str_or(v.get("login"))));
    let pw = js::str_or(v.get("password"));
    if !pw.is_empty() { ts.insert("password".into(), json!(pw)); }
    // Адрес, сохранённый чужим снаружи, прав на домашнюю сеть не даёт
    if !guard::is_privileged(c, q) { ts.insert("external".into(), json!(true)); }
    d["torrentServer"] = Value::Object(ts);
    d["lastSeen"] = json!(now_ms());
    guard::forget_torrservers(c);
    let mut out = json!({ "success": true });
    if let Some(i) = id { save(c, i, d)?; out["clientId"] = json!(i); }
    out["message"] = json!("Конфигурация сохранена");
    Ok(Resp::json(out))
}

fn list(c: &Arc<Ctx>, _: &Req) -> Out {
    let users = c.db.all("SELECT user_id, login, role, data_id, last_login FROM users", &[])?;
    let owner: HashMap<&str, &Value> = users.iter().map(|u| (u["data_id"].as_str().unwrap_or(""), &u["user_id"])).collect();
    let clients: Vec<Value> = all(c).into_iter().map(|(id, d)| {
        let mut o = json!({ "id": id, "firstSeen": d["firstSeen"], "lastSeen": d["lastSeen"] });
        if let Some(ua) = d["userAgent"].as_str() { o["userAgent"] = plain(&json!(js::cut(ua, 200))); }
        if d.get("ip").is_some() { o["ip"] = plain(&d["ip"]); }
        o["hasConfig"] = json!(js::truthy(&d["torrentServer"]));
        o["userId"] = owner.get(id.as_str()).map(|v| (*v).clone()).unwrap_or(Value::Null);
        o
    }).collect();
    let sessions = c.db.all("SELECT user_id, created_at, last_seen, user_agent FROM sessions ORDER BY last_seen DESC", &[])?;
    let accounts: Vec<Value> = users.iter().map(|u| json!({
        "userId": u["user_id"], "login": u["login"], "role": u["role"], "lastLogin": u["last_login"],
        "devices": sessions.iter().filter(|s| s["user_id"] == u["user_id"])
            .map(|s| json!({ "userAgent": plain(&s["user_agent"]), "createdAt": s["created_at"], "lastSeen": s["last_seen"] })).collect::<Vec<_>>()
    })).collect();
    Ok(Resp::json(json!({ "total": clients.len(), "clients": clients, "accounts": accounts })))
}

pub fn routes(r: &mut Router) {
    r.on(Method::GET, "/api/client/config", get_config);
    r.on(Method::POST, "/api/client/config", set_config);
    r.on_admin(Method::GET, "/api/clients", list);
}
