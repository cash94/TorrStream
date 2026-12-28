//! Перенос данных на другое устройство по одноразовому коду (живёт 5 минут).
use crate::ctx::Ctx;
use crate::guard::rate_limit;
use crate::http::{Fail, Out, Req, Resp, Router};
use crate::js::now_ms;
use crate::schemas;
use http::Method;
use serde_json::json;
use std::sync::Arc;

const TTL: i64 = 300_000;

fn create(c: &Arc<Ctx>, q: &Req) -> Out {
    rate_limit(c, q, "sync-create", 30, 600_000)?;
    let v = q.valid_body(&schemas::sync_create())?;
    let (code, id, now) = (v["code"].as_str(), v["clientId"].as_str(), now_ms());
    c.db.exec("DELETE FROM sync_codes WHERE code = ? AND expires_at IS NOT NULL AND expires_at < ?", &[&code, &now])?;
    if c.db.exec("INSERT OR IGNORE INTO sync_codes (code, client_id, created_at, expires_at) VALUES (?, ?, ?, ?)", &[&code, &id, &now, &(now + TTL)])? == 0 {
        return Err(Fail::body(409, json!({ "error": "Код уже существует, попробуйте другой" })));
    }
    Ok(Resp::json(json!({ "success": true, "message": "Код синхронизации создан", "code": code, "expiresIn": TTL })))
}
fn verify(c: &Arc<Ctx>, q: &Req) -> Out {
    rate_limit(c, q, "sync-verify", 10, 600_000)?;
    let v = q.valid_body(&schemas::sync_verify())?;
    let code = v["code"].as_str();
    // Промахи со всех адресов вместе — против перебора с многих IP
    if !c.sync_misses.take("all") { return Err(Fail::body(429, json!({ "error": "Слишком много попыток. Создайте новый код позже" }))); }
    let Some(r) = c.db.one("SELECT * FROM sync_codes WHERE code = ?", &[&code])? else { return Err(Fail::body(404, json!({ "error": "Код не найден или истек" }))) };
    c.sync_misses.refund("all");
    c.db.exec("DELETE FROM sync_codes WHERE code = ?", &[&code])?;
    if r["expires_at"].as_i64().is_some_and(|t| t != 0 && now_ms() > t) { return Err(Fail::body(410, json!({ "error": "Код истек" }))); }
    Ok(Resp::json(json!({ "success": true, "clientId": r["client_id"], "message": "Код подтвержден" })))
}
pub fn purge(c: &Ctx) { let _ = c.db.exec("DELETE FROM sync_codes WHERE expires_at IS NOT NULL AND expires_at < ?", &[&now_ms()]); }

pub fn routes(r: &mut Router) {
    r.on(Method::POST, "/api/sync/create", create);
    r.on(Method::POST, "/api/sync/verify", verify);
}
