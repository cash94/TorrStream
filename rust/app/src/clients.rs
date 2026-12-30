//! Устройства: чей это запрос, адрес TorrServer устройства. Списки для админки — в devices.rs.
use crate::ctx::Ctx;
use crate::db;
use crate::http::{Out, Req, Resp, Router};
use crate::js::{self, now_ms};
use crate::{guard, net_address as na, schemas, zod};
use hmac::Mac;
use http::Method;
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};

const TOUCH_MS: i64 = 10 * 60 * 1000;
/// Молчащее дольше устройство из памяти убираем: в базе оно остаётся. Срок
/// намного больше минуты между записями в базу, иначе пропал бы последний заход
const IDLE_MS: i64 = 30 * 60 * 1000;

#[derive(Default)]
pub struct Clients {
    /// Запись и когда к ней обращались
    known: Mutex<HashMap<String, (Value, i64)>>,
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
    if let Some(e) = c.clients.known.lock().unwrap().get_mut(id) { e.1 = now_ms(); return Some(e.0.clone()); }
    let v = from_row(&c.db.one("SELECT * FROM clients WHERE client_id = ?", &[&id]).ok()??);
    // Пока читали базу, запись могли сохранить заново — тогда верна она
    Some(c.clients.known.lock().unwrap().entry(id.into()).or_insert((v, now_ms())).0.clone())
}
pub fn save(c: &Ctx, id: &str, d: Value) -> db::R<()> {
    if !zod::valid_key(id) { return Ok(()); }
    upsert(c, id, &d)?;
    c.clients.dirty.lock().unwrap().remove(id);
    c.clients.known.lock().unwrap().insert(id.into(), (d, now_ms()));
    Ok(())
}
/// Мелкие правки (последнее обращение) пишутся в базу раз в минуту
fn touch(c: &Ctx, id: &str, d: Value) {
    c.clients.known.lock().unwrap().insert(id.into(), (d, now_ms()));
    c.clients.dirty.lock().unwrap().insert(id.into());
}
pub fn forget(c: &Ctx, id: &str) {
    c.clients.known.lock().unwrap().remove(id);
    c.clients.dirty.lock().unwrap().remove(id);
}
pub fn flush(c: &Ctx) {
    let ids: Vec<String> = c.clients.dirty.lock().unwrap().drain().collect();
    for id in ids {
        let d = c.clients.known.lock().unwrap().get(&id).map(|e| e.0.clone());
        if let Some(d) = d { if let Err(e) = upsert(c, &id, &d) { eprintln!("[clients] {id}: {e}"); } }
    }
    drop_idle(&mut c.clients.known.lock().unwrap(), now_ms());
}
fn drop_idle(m: &mut HashMap<String, (Value, i64)>, now: i64) {
    m.retain(|_, e| now - e.1 < IDLE_MS);
    if m.capacity() > 4 * m.len() { m.shrink_to_fit(); }
}
pub fn count(c: &Ctx) -> i64 { c.db.count("SELECT COUNT(*) FROM clients", &[]) }

fn given(q: &Req) -> Option<&str> {
    [q.query.get("clientId"), q.body.get("clientId")].into_iter().flatten().find(|v| js::truthy(v)).and_then(|v| v.as_str()).filter(|s| zod::valid_key(s))
}
/// clientId запроса: явный — из запроса, иначе вычисленный с секретом сервера
pub fn client_id(c: &Ctx, q: &Req) -> String {
    if let Some(id) = given(q) {
        if let Some(mut k) = get(c, id) {
            if now_ms() - k["lastSeen"].as_i64().unwrap_or(0) > TOUCH_MS {
                k["lastSeen"] = json!(now_ms());
                touch(c, id, k);
            }
        }
        return id.to_string();
    }
    let Visit { ua, lang, ip, .. } = Visit::of(q);
    let data = format!("{ip}-{ua}-{lang}");
    let legacy = { use md5::Digest; hex::encode(md5::Md5::digest(data.as_bytes())) };
    if get(c, &legacy).is_some() { return legacy; }
    let mut m = hmac::Hmac::<sha2::Sha256>::new_from_slice(c.id_secret.as_bytes()).unwrap();
    m.update(data.as_bytes());
    hex::encode(m.finalize().into_bytes())[..32].to_string()
}

/// Заход устройства без своего clientId
pub struct Visit { id: String, ua: String, lang: String, ip: String }
impl Visit {
    fn of(q: &Req) -> Visit {
        let or = |s: String| if s.is_empty() { "unknown".to_string() } else { s };
        Visit { id: q.client_id.clone(), ua: or(q.header_lossy("user-agent")), lang: or(q.header_lossy("accept-language")), ip: q.address().text() }
    }
}
/// None — не обращение приложения: страницы и чужие адреса открывают и роботы
pub fn visit(q: &Req) -> Option<Visit> {
    let p = q.lower();
    // Гость ничего на сервере не хранит и со своим clientId виден только здесь:
    // этот запрос приложение делает при каждом запуске
    let mine = given(q).is_none() || p == "/api/client/config";
    ((p.starts_with("/api/") || p.starts_with("/hls")) && mine && p != crate::history::VIEW).then(|| Visit::of(q))
}
/// Записывается только после удачного ответа: перебор адресов устройств не создаёт
pub fn record(c: &Ctx, v: Visit) {
    // Без firstSeen — строка, заведённая ради первой же записи истории или таймкода
    let had = get(c, &v.id);
    let ts = had.as_ref().map(|k| k["torrentServer"].clone()).unwrap_or(Value::Null);
    match had.filter(|k| !k["firstSeen"].is_null()) {
        Some(mut k) => { k["lastSeen"] = json!(now_ms()); k["ip"] = json!(v.ip); touch(c, &v.id, k); }
        None => {
            println!("🆕 Новый клиент: {} (IP: {})", v.id, v.ip);
            let d = json!({ "firstSeen": now_ms(), "userAgent": v.ua, "ip": v.ip, "acceptLanguage": v.lang, "lastSeen": now_ms(), "torrentServer": ts, "authEnabled": false });
            if let Err(e) = save(c, &v.id, d) { eprintln!("[clients] {}: {e}", v.id); }
        }
    }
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

pub fn routes(r: &mut Router) {
    r.on(Method::GET, "/api/client/config", get_config);
    r.on(Method::POST, "/api/client/config", set_config);
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn idle() {
        let mut m = HashMap::from([("старое".to_string(), (Value::Null, 0)), ("свежее".to_string(), (Value::Null, 1))]);
        drop_idle(&mut m, IDLE_MS);
        assert_eq!(m.keys().collect::<Vec<_>>(), ["свежее"]);
    }
}
