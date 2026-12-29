//! Устройства для админки: группы, страницы и сводка. Всё считает SQLite в
//! соединении только для чтения: список в память не выгружается, и запись
//! данных зрителей этих запросов не ждёт.
use crate::ctx::Ctx;
use crate::db;
use crate::http::{Out, Req, Resp, Router};
use crate::js::{self, now_ms};
use crate::online;
use http::Method;
use rusqlite::{functions::FunctionFlags, Connection};
use std::collections::BTreeMap;
use serde_json::{json, Value};
use std::sync::{Arc, Mutex};

const PAGE: i64 = 20;
const HOUR: i64 = 3_600_000;
const DAY: i64 = 24 * HOUR;
/// Группы без поиска одинаковы для всех открытых админок
const KEEP_MS: i64 = 30_000;
/// Записи учёток — не устройства: сами устройства видны по входам
const FREE: &str = "client_id NOT IN (SELECT data_id FROM users)";

#[derive(Default)]
pub struct Devices { groups: Mutex<Option<(i64, Vec<Value>)>> }

/// Платформа по строке браузера. Android — одна: телефон, планшет, приставка,
/// браузер и само приложение (его нативная часть подписывается okhttp)
fn platform(ua: &str) -> &'static str {
    let has = |list: &[&str]| list.iter().any(|s| ua.contains(s));
    if ua.is_empty() || ua == "unknown" { "unknown" }
    else if ua.starts_with("torrstream server") { "server" }
    else if has(&["tizen"]) { "samsung" }
    else if has(&["web0s", "webos"]) { "lg" }
    else if has(&["vidaa"]) { "vidaa" }
    else if has(&["appletv", "tvos"]) { "appletv" }
    else if has(&["iphone"]) { "iphone" }
    else if has(&["ipad"]) { "ipad" }
    else if has(&["android", "okhttp", "dalvik"]) { "android" }
    else if has(&["smart-tv"]) { "samsung" }
    else if has(&["hisense"]) { "vidaa" }
    else if has(&["windows"]) { "windows" }
    else if has(&["macintosh"]) { "mac" }
    else if has(&["linux", "x11"]) { "linux" }
    else { "other" }
}
/// Браузер без версии: после обновления устройство остаётся в своей группе
fn browser(ua: &str) -> &'static str {
    let has = |list: &[&str]| list.iter().any(|s| ua.contains(s));
    if has(&["edg/", "edge/", "edga/", "edgios/"]) { "Edge" }
    else if has(&["opr/", "opera"]) { "Opera" }
    else if has(&["yabrowser"]) { "Яндекс Браузер" }
    else if has(&["firefox", "fxios"]) { "Firefox" }
    else if has(&["chrome/", "chromium/", "crios"]) { "Chrome" }
    else if has(&["safari/"]) { "Safari" }
    else { "" }
}
/// Группа устройства: платформа, а у компьютеров, iPhone и iPad ещё и браузер — «windows:Chrome»
fn kind(ua: &str) -> String {
    let ua = ua.to_ascii_lowercase();
    let p = platform(&ua);
    let b = if matches!(p, "windows" | "mac" | "linux" | "iphone" | "ipad") { browser(&ua) } else { "" };
    if b.is_empty() { p.into() } else { format!("{p}:{b}") }
}
fn platform_name(p: &str) -> &'static str {
    match p {
        "android" => "Android", "samsung" => "Телевизор Samsung", "lg" => "Телевизор LG", "vidaa" => "Телевизор VIDAA", "appletv" => "Apple TV", "iphone" => "iPhone", "ipad" => "iPad",
        "windows" => "Компьютер с Windows", "mac" => "Компьютер Mac", "linux" => "Компьютер с Linux", "server" => "Сервер TorrStream", "other" => "Другая программа", _ => "Неизвестное устройство",
    }
}
fn kind_name(k: &str) -> String {
    match k.split_once(':') { Some((p, b)) => format!("{}, {b}", platform_name(p)), None => platform_name(k).into() }
}
/// Как назвать одно устройство: незнакомую программу — её же подписью
pub fn name(ua: &str) -> String {
    let k = kind(ua);
    if k == "other" { js::cut(&plain(ua), 28) } else { kind_name(&k) }
}
pub fn plain(s: &str) -> String { s.chars().filter(|c| !"<>\"'`&".contains(*c)).collect() }

/// Функции для запросов ниже: device_kind(ua) и device_match(id, ip, ua, искомое)
pub fn register(c: &Connection) -> db::R<()> {
    let flags = FunctionFlags::SQLITE_UTF8 | FunctionFlags::SQLITE_DETERMINISTIC;
    c.create_scalar_function("device_kind", 1, flags, |x| Ok(kind(&x.get::<Option<String>>(0)?.unwrap_or_default())))?;
    c.create_scalar_function("device_match", 4, flags, |x| {
        let s = |i| x.get::<Option<String>>(i).map(Option::unwrap_or_default);
        let (id, ip, ua, find) = (s(0)?, s(1)?, s(2)?, s(3)?);
        Ok(find.is_empty() || [id, ip, kind_name(&kind(&ua)), ua].iter().any(|v| v.to_lowercase().contains(&find)))
    })
}

fn find(q: &Req) -> String { js::cut(q.q("q").unwrap_or("").trim(), 100).to_lowercase() }
fn offset(q: &Req) -> i64 { q.q("page").and_then(|p| p.parse::<i64>().ok()).unwrap_or(0).clamp(0, 1_000_000) * PAGE }
fn text(v: &Value, max: usize) -> Value { v.as_str().map(|s| json!(plain(&js::cut(s, max)))).unwrap_or(Value::Null) }
fn client(r: &Value) -> Value {
    json!({ "id": r["id"], "name": name(r["ua"].as_str().unwrap_or("")), "userAgent": text(&r["ua"], 200), "ip": text(&r["ip"], 100), "firstSeen": r["first"], "lastSeen": r["last"], "hasConfig": r["configured"] == 1 })
}

fn load_groups(c: &Ctx, find: &str) -> db::R<Vec<Value>> {
    let rows = c.db.read(&format!("SELECT device_kind(user_agent) AS kind, COUNT(*) AS n, SUM(COALESCE(last_seen, 0) >= ?) AS day, MAX(last_seen) AS last, MIN(first_seen) AS first,
        SUM(torrent_server IS NOT NULL) AS configured, COUNT(DISTINCT ip) AS ips, MIN(ip) AS ip, MIN(client_id) AS id, MIN(user_agent) AS ua
        FROM clients WHERE {FREE} AND (?2 = '' OR device_match(client_id, ip, user_agent, ?2)) GROUP BY 1 ORDER BY n DESC, kind"), &[&(now_ms() - DAY), &find])?;
    Ok(rows.iter().map(|r| {
        let k = r["kind"].as_str().unwrap_or("");
        let mut o = json!({ "kind": k, "name": kind_name(k), "count": r["n"], "day": r["day"], "lastSeen": r["last"], "firstSeen": r["first"], "configured": r["configured"], "ips": r["ips"], "ip": text(&r["ip"], 100) });
        if r["n"] == 1 { o["client"] = client(r); }
        o
    }).collect())
}
fn all_groups(c: &Ctx) -> db::R<Vec<Value>> {
    let mut kept = c.devices.groups.lock().unwrap();
    if let Some((at, g)) = &*kept { if now_ms() - at < KEEP_MS { return Ok(g.clone()); } }
    let g = load_groups(c, "")?;
    *kept = Some((now_ms(), g.clone()));
    Ok(g)
}
pub fn forget(c: &Ctx) { *c.devices.groups.lock().unwrap() = None; }
fn sum(list: &[Value], key: &str) -> i64 { list.iter().filter_map(|g| g[key].as_i64()).sum() }

fn groups(c: &Arc<Ctx>, q: &Req) -> Out {
    let f = find(q);
    let g = if f.is_empty() { all_groups(c)? } else { load_groups(c, &f)? };
    Ok(Resp::json(json!({ "success": true, "total": sum(&g, "count"), "groups": g })))
}
/// Одна страница устройств группы, недавние сверху
fn list(c: &Arc<Ctx>, q: &Req) -> Out {
    let rows = c.db.read(&format!("SELECT client_id AS id, user_agent AS ua, ip, first_seen AS first, last_seen AS last, torrent_server IS NOT NULL AS configured
        FROM clients WHERE {FREE} AND (?1 = '' OR device_kind(user_agent) = ?1) AND (?2 = '' OR device_match(client_id, ip, user_agent, ?2)) ORDER BY last_seen DESC, id LIMIT ?3 OFFSET ?4"),
        &[&q.q("kind").unwrap_or(""), &find(q), &PAGE, &offset(q)])?;
    Ok(Resp::json(json!({ "success": true, "clients": rows.iter().map(client).collect::<Vec<_>>() })))
}
/// Страница учёток с их входами, у каждой — последние
fn accounts(c: &Arc<Ctx>, q: &Req) -> Out {
    let f = find(q);
    let from = "FROM users u LEFT JOIN clients c ON c.client_id = u.data_id WHERE ?1 = '' OR device_match(u.login || ' ' || u.data_id, c.ip, c.user_agent, ?1)";
    let total = c.db.read(&format!("SELECT COUNT(*) AS n {from}"), &[&f])?[0]["n"].clone();
    let users = c.db.read(&format!("SELECT u.user_id, u.login, c.client_id AS id {from} ORDER BY u.user_id LIMIT ?2 OFFSET ?3"), &[&f, &PAGE, &offset(q)])?;
    let mut list = vec![];
    for u in &users {
        let id = u["user_id"].as_i64();
        let s = c.db.read("SELECT user_agent AS ua, created_at, last_seen, COUNT(*) OVER () AS n FROM sessions WHERE user_id = ? ORDER BY last_seen DESC LIMIT ?", &[&id, &PAGE])?;
        list.push(json!({
            "userId": id, "login": u["login"], "clientId": u["id"], "total": s.first().map(|x| x["n"].clone()).unwrap_or(json!(0)),
            "devices": s.iter().map(|x| json!({ "name": name(x["ua"].as_str().unwrap_or("")), "userAgent": text(&x["ua"], 200), "createdAt": x["created_at"], "lastSeen": x["last_seen"] })).collect::<Vec<_>>()
        }));
    }
    Ok(Resp::json(json!({ "success": true, "total": total, "accounts": list })))
}
/// Раз в минуту: кто заходил в текущем часе. Устройство, заглянувшее и в
/// следующий час, из прежнего уже выпало бы, поэтому число только растёт
pub fn count_hour(c: &Ctx, now: i64) {
    let hour = now / HOUR;
    let run = || -> db::R<()> {
        let rows = c.db.read(&format!("SELECT device_kind(user_agent) AS kind, COUNT(*) AS n FROM clients WHERE last_seen >= ? AND {FREE} GROUP BY 1"), &[&(hour * HOUR)])?;
        let mut by: BTreeMap<&str, i64> = BTreeMap::new();
        for r in &rows { *by.entry(r["kind"].as_str().unwrap_or("").split(':').next().unwrap_or("")).or_default() += r["n"].as_i64().unwrap_or(0); }
        by.remove("server");
        c.db.tx(|t| {
            for (p, n) in &by { db::exec(t, "INSERT INTO visits (hour, platform, devices) VALUES (?, ?, ?) ON CONFLICT (hour, platform) DO UPDATE SET devices = MAX(devices, excluded.devices)", &[&hour, p, n])?; }
            db::exec(t, "DELETE FROM visits WHERE hour < ?", &[&(hour - 48)]).map(|_| ())
        })
    };
    if let Err(e) = run() { eprintln!("[devices] посещения за час: {e}"); }
}
/// Последние 24 часа, пустые тоже, и с какого часа ведётся счёт
fn hours(c: &Ctx, now: i64) -> db::R<(Vec<Value>, Value)> {
    let last = now / HOUR;
    let rows = c.db.read("SELECT hour, platform, devices FROM visits WHERE hour > ?", &[&(last - 24)])?;
    let list = (last - 23..=last).map(|h| {
        let one: serde_json::Map<String, Value> = rows.iter().filter(|r| r["hour"] == h).map(|r| (r["platform"].as_str().unwrap_or("").to_string(), r["devices"].clone())).collect();
        json!({ "at": h * HOUR, "platforms": one })
    }).collect();
    Ok((list, c.db.read("SELECT MIN(hour) * 3600000 AS at FROM visits", &[])?[0]["at"].clone()))
}
/// Готовые суммы для «Обзора». Другие серверы TorrStream зрителями не считаются
fn summary(c: &Arc<Ctx>, _: &Req) -> Out {
    let g = all_groups(c)?;
    let (hours, since) = hours(c, now_ms())?;
    let mut list: Vec<(&str, i64, i64)> = vec![];
    for x in &g {
        let p = x["kind"].as_str().unwrap_or("").split(':').next().unwrap_or("");
        if p == "server" { continue; }
        let (n, day) = (x["count"].as_i64().unwrap_or(0), x["day"].as_i64().unwrap_or(0));
        match list.iter_mut().find(|l| l.0 == p) { Some(l) => { l.1 += n; l.2 += day; } None => list.push((p, n, day)) }
    }
    list.sort_by_key(|l| (-l.2, -l.1));
    Ok(Resp::json(json!({
        "success": true, "online": online::count(c), "day": list.iter().map(|l| l.2).sum::<i64>(), "total": list.iter().map(|l| l.1).sum::<i64>(),
        "platforms": list.iter().map(|l| json!({ "id": l.0, "name": platform_name(l.0), "total": l.1, "day": l.2 })).collect::<Vec<_>>(), "hours": hours, "hoursSince": since
    })))
}

pub fn routes(r: &mut Router) {
    r.on_admin(Method::GET, "/api/admin/devices/summary", summary);
    r.on_admin(Method::GET, "/api/admin/devices/groups", groups);
    r.on_admin(Method::GET, "/api/admin/devices/accounts", accounts);
    r.on_admin(Method::GET, "/api/clients", list);
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn kinds() {
        for (ua, want) in [
            ("Mozilla/5.0 (Linux; Android 13; Pixel 7) Chrome/120.0 Mobile Safari/537.36", "android"),
            ("Mozilla/5.0 (Linux; Android 11; BRAVIA 4K UR2 Build/PI; wv) Chrome/120.0 lampa_client", "android"),
            ("Mozilla/5.0 (Linux; Android 9; Hisense SmartTV) Chrome/90.0", "android"),
            ("okhttp/3.12.13", "android"), ("Dalvik/2.1.0 (Linux; U; Android 11)", "android"),
            ("Mozilla/5.0 (SMART-TV; Linux; Tizen 6.5) Chrome/63.0 TV Safari/537.36", "samsung"), ("Mozilla/5.0 (Web0S; Linux/SmartTV) Chrome/79.0", "lg"),
            ("Mozilla/5.0 (X11; Linux aarch64) Chrome/88.0 (+DRM; Hisense; VIDAA U7.6)", "vidaa"), ("Mozilla/5.0 (Windows NT 10.0) Chrome/120.0 Safari/537.36", "windows:Chrome"),
            ("Mozilla/5.0 (Windows NT 10.0) Chrome/120.0 Safari/537.36 Edg/120.0", "windows:Edge"), ("TorrStream Server", "server"), ("curl/8.1", "other"), ("unknown", "unknown"), ("", "unknown"),
        ] { assert_eq!(kind(ua), want, "{ua}"); }
        assert_eq!((name("curl/8.1<b>"), name("okhttp/3.12.13"), kind_name("windows:Edge")), ("curl/8.1b".into(), "Android".into(), "Компьютер с Windows, Edge".into()));
    }
}
