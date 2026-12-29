//! Трафик HLS по устройствам и месяцам.
use crate::ctx::Ctx;
use crate::http::{Out, Req, Resp, Router};
use crate::js::format_bytes;
use crate::{clients, devices, js, schemas};
use http::Method;
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::sync::Arc;

fn month() -> String { chrono::Local::now().format("%Y-%m").to_string() }

/// Копим в памяти, в базу — раз в минуту и перед показом
pub fn add(c: &Ctx, client: &str, bytes: i64) {
    if !client.is_empty() && bytes > 0 { *c.traffic.lock().unwrap().entry((client.into(), month())).or_default() += bytes; }
}
pub fn flush(c: &Ctx) {
    for ((id, m), n) in std::mem::take(&mut *c.traffic.lock().unwrap()) {
        if let Err(e) = c.db.exec("INSERT INTO traffic (client_id, month, bytes) VALUES (?, ?, ?) ON CONFLICT (client_id, month) DO UPDATE SET bytes = bytes + excluded.bytes", &[&id, &m, &n]) { eprintln!("❌ Трафик: {e}"); }
    }
}

fn months(c: &Arc<Ctx>, _: &Req) -> Out {
    flush(c);
    let m: Vec<Value> = c.db.all("SELECT DISTINCT month FROM traffic ORDER BY month DESC", &[])?.iter().map(|r| r["month"].clone()).collect();
    Ok(Resp::json(json!({ "success": true, "months": m })))
}
fn by_clients(c: &Arc<Ctx>, q: &Req) -> Out {
    flush(c);
    let v = q.valid_query(&schemas::traffic_month())?;
    let m = v.get("month").and_then(|m| m.as_str()).map(String::from).unwrap_or_else(month);
    let rows = c.db.all("SELECT client_id, bytes FROM traffic WHERE month = ? ORDER BY bytes DESC", &[&m])?;
    let total: i64 = rows.iter().filter_map(|r| r["bytes"].as_i64()).sum();
    let list: Vec<Value> = rows.iter().map(|r| {
        let d = clients::get(c, r["client_id"].as_str().unwrap_or("")).unwrap_or(Value::Null);
        let or = |k: &str, max| d[k].as_str().filter(|s| !s.is_empty()).map(|s| js::cut(s, max)).unwrap_or_else(|| "unknown".into());
        json!({ "clientId": r["client_id"], "bytes": r["bytes"], "formatted": format_bytes(r["bytes"].as_f64().unwrap_or(0.0)), "ip": or("ip", 100), "device": devices::name(&or("userAgent", 200)), "userAgent": or("userAgent", 50), "lastSeen": d["lastSeen"] })
    }).collect();
    Ok(Resp::json(json!({ "success": true, "month": m, "totalBytes": total, "totalFormatted": format_bytes(total as f64), "clients": list })))
}
fn one(c: &Arc<Ctx>, q: &Req) -> Out {
    flush(c);
    let id = q.param("clientId");
    let map: BTreeMap<String, i64> = c.db.all("SELECT month, bytes FROM traffic WHERE client_id = ?", &[&id])?.iter().map(|r| (r["month"].as_str().unwrap_or("").into(), r["bytes"].as_i64().unwrap_or(0))).collect();
    let total: i64 = map.values().sum();
    let hist: Vec<Value> = map.iter().rev().map(|(m, b)| json!({ "month": m, "bytes": b, "formatted": format_bytes(*b as f64) })).collect();
    let d = clients::get(c, id).unwrap_or(Value::Null);
    let or = |k: &str| d[k].as_str().filter(|s| !s.is_empty()).unwrap_or("unknown").to_string();
    Ok(Resp::json(json!({ "success": true, "clientId": id, "ip": or("ip"), "userAgent": or("userAgent"), "totalBytes": total, "totalFormatted": format_bytes(total as f64), "history": hist })))
}
pub fn routes(r: &mut Router) {
    r.on_admin(Method::GET, "/api/traffic/months", months);
    r.on_admin(Method::GET, "/api/traffic/clients", by_clients);
    r.on_admin(Method::GET, "/api/traffic/client/:clientId", one);
}
