//! Отчёты о сбоях воспроизведения с устройств.
use crate::ctx::Ctx;
use crate::http::{Fail, Out, Req, Resp, Router};
use crate::js::{self, now_ms};
use crate::{access, zod};
use http::Method;
use rusqlite::ToSql;
use serde_json::{json, Value};
use std::sync::atomic::Ordering;
use std::sync::Arc;

const DAY: i64 = 86_400_000;

fn part(v: Option<&Value>, max: usize) -> String { match v { None | Some(Value::Null) => String::new(), Some(x) => js::cut(&js::string(x), max) } }

fn submit(c: &Arc<Ctx>, q: &Req) -> Out {
    let b = &q.body;
    if !b.is_object() { return Err(Fail::new(400, "Ожидается JSON-объект")); }
    let kind = js::str_or(b.get("kind"));
    if !zod::matches("^[a-z0-9_]{1,40}$", &kind) { return Err(Fail::new(400, "Поле kind: латиница, цифры и _")); }
    let mut report = b.clone();
    js::normalize(&mut report);
    let payload = report.to_string();
    if payload.len() > 256 * 1024 { return Err(Fail::new(413, "Отчёт слишком большой")); }
    if !c.diag_limit.take(&q.address().text()) { return Err(Fail::new(429, "Слишком много отчётов")); }
    let e = &b["error"];
    let mime = [js::str_or(e.get("mime")), js::str_or(e["format"].get("mime")), Some(js::str_or(b["media"].get("container"))).filter(|x| !x.is_empty()).map(|x| format!("container:{x}")).unwrap_or_default()]
        .into_iter().find(|x| !x.is_empty()).unwrap_or_default();
    let signature = format!("{}|{}|{}", kind, part(e.get("codeName"), 80), js::cut(&mime, 80));
    let d = &b["device"];
    let device = [part(d.get("manufacturer"), 60), part(d.get("model"), 80)].into_iter().filter(|x| !x.is_empty()).collect::<Vec<_>>().join(" ").trim().to_string();
    let none = |s: String| (!s.is_empty()).then_some(s);
    let id = c.db.insert("INSERT INTO diagnostics (received_at, client_id, kind, signature, device, app_version, payload) VALUES (?, ?, ?, ?, ?, ?, ?)",
        &[&now_ms(), &none(q.client_id.clone()), &kind, &signature, &none(device), &none(part(b["app"].get("version"), 40)), &payload])?;
    if c.diag_count.fetch_add(1, Ordering::Relaxed) % 100 == 99 {
        c.db.exec("DELETE FROM diagnostics WHERE received_at < ?", &[&(now_ms() - 120 * DAY)])?;
        c.db.exec("DELETE FROM diagnostics WHERE id <= (SELECT id FROM diagnostics ORDER BY id DESC LIMIT 1 OFFSET 20000)", &[])?;
    }
    Ok(Resp::json(json!({ "success": true, "id": id })))
}

fn guard(c: &Ctx, q: &Req) -> Result<(), Fail> { if access::is_self(q) { Ok(()) } else { access::require_admin(c, q).map(|_| ()) } }
fn row(r: &Value, full: bool) -> Value {
    let mut o = json!({ "id": r["id"], "receivedAt": r["received_at"], "clientId": r["client_id"], "kind": r["kind"], "signature": r["signature"], "device": r["device"], "appVersion": r["app_version"] });
    let p = serde_json::from_str::<Value>(r["payload"].as_str().unwrap_or(""));
    if full { o["report"] = p.unwrap_or_else(|_| r["payload"].clone()); return o; }
    let Ok(p) = p else { return o };
    let pick = |v: &Value, keys: &[&str]| if js::truthy(v) { Value::Object(keys.iter().filter_map(|k| v.get(*k).map(|x| (k.to_string(), x.clone()))).collect()) } else { Value::Null };
    o["reason"] = if js::truthy(&p["reason"]) { p["reason"].clone() } else { Value::Null };
    o["error"] = pick(&p["error"], &["codeName", "message", "mime"]);
    o["media"] = pick(&p["media"], &["fileName", "container"]);
    o
}
/// Начало периода: ?days=N, по умолчанию 30
fn since(q: &Req) -> i64 {
    let d = q.query.get("days").and_then(js::number).filter(|d| *d != 0.0).unwrap_or(30.0).clamp(1.0, 100_000.0);
    now_ms() - (d * DAY as f64) as i64
}
fn list(c: &Arc<Ctx>, q: &Req) -> Out {
    guard(c, q)?;
    let mut sql = String::from("SELECT * FROM diagnostics WHERE 1");
    let mut args: Vec<Box<dyn ToSql>> = vec![];
    if let Some(b) = q.query.get("before").filter(|v| js::truthy(v)) { sql += " AND id < ?"; args.push(Box::new(js::number(b).unwrap_or(0.0) as i64)); }
    for k in ["kind", "signature", "device"] {
        if let Some(v) = q.q(k).filter(|v| !v.is_empty()) { sql += &format!(" AND {k} = ?"); args.push(Box::new(v.to_string())); }
    }
    let limit = q.query.get("limit").and_then(js::number).filter(|n| *n != 0.0).unwrap_or(50.0).clamp(1.0, 500.0) as i64;
    args.push(Box::new(limit));
    let refs: Vec<&dyn ToSql> = args.iter().map(|b| b.as_ref()).collect();
    let items: Vec<Value> = c.db.all(&(sql + " ORDER BY id DESC LIMIT ?"), &refs)?.iter().map(|r| row(r, false)).collect();
    Ok(Resp::json(json!({ "success": true, "items": items })))
}
fn summary(c: &Arc<Ctx>, q: &Req) -> Out {
    guard(c, q)?;
    let s = since(q);
    Ok(Resp::json(json!({
        "success": true, "total": c.db.count("SELECT COUNT(*) FROM diagnostics", &[]),
        "signatures": c.db.all("SELECT signature, kind, COUNT(*) AS reports, COUNT(DISTINCT device) AS devices, COUNT(DISTINCT client_id) AS clients, MIN(received_at) AS first,
            MAX(received_at) AS last, MAX(id) AS lastId FROM diagnostics WHERE received_at >= ? GROUP BY signature ORDER BY reports DESC LIMIT 500", &[&s])?,
        "devices": c.db.all("SELECT device, COUNT(*) AS reports, COUNT(DISTINCT signature) AS signatures, MAX(received_at) AS last, MAX(app_version) AS appVersion
            FROM diagnostics WHERE received_at >= ? GROUP BY device ORDER BY reports DESC LIMIT 500", &[&s])?
    })))
}
fn export(c: &Arc<Ctx>, q: &Req) -> Out {
    guard(c, q)?;
    let all: Vec<Value> = c.db.all("SELECT * FROM diagnostics WHERE received_at >= ? ORDER BY id", &[&since(q)])?.iter().map(|r| row(r, true)).collect();
    Ok(Resp::json(json!(all)).set("content-disposition", &format!("attachment; filename=\"torrstream-diagnostics-{}.json\"", &js::iso(now_ms())[..10])))
}
fn one(c: &Arc<Ctx>, q: &Req) -> Out {
    guard(c, q)?;
    let r = c.db.one("SELECT * FROM diagnostics WHERE id = ?", &[&q.param("id").parse::<i64>().unwrap_or(-1)])?.ok_or_else(|| Fail::new(404, "Нет такого отчёта"))?;
    let mut o = json!({ "success": true });
    o.as_object_mut().unwrap().append(row(&r, true).as_object_mut().unwrap());
    Ok(Resp::json(o))
}
fn delete(c: &Arc<Ctx>, q: &Req) -> Out {
    guard(c, q)?;
    let n = if let Some(id) = q.query.get("id").filter(|v| js::truthy(v)) { c.db.exec("DELETE FROM diagnostics WHERE id = ?", &[&(js::number(id).unwrap_or(-1.0) as i64)])? }
        else if let Some(s) = q.query.get("signature").filter(|v| js::truthy(v)) { c.db.exec("DELETE FROM diagnostics WHERE signature = ?", &[&js::string(s)])? }
        else { c.db.exec("DELETE FROM diagnostics", &[])? };
    Ok(Resp::json(json!({ "success": true, "deleted": n })))
}
pub fn routes(r: &mut Router) {
    r.on(Method::POST, "/api/diagnostics", submit);
    r.on(Method::GET, "/api/admin/diagnostics/summary", summary);
    r.on(Method::GET, "/api/admin/diagnostics/export", export);
    r.on(Method::GET, "/api/admin/diagnostics/:id", one);
    r.on(Method::GET, "/api/admin/diagnostics", list);
    r.on(Method::DELETE, "/api/admin/diagnostics", delete);
}
