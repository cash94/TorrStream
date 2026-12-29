//! Раз в сутки: таймкоды, дорожки и неактивные устройства старше 30 дней.
use crate::ctx::Ctx;
use crate::db::{all, exec};
use crate::http::{Out, Req, Resp, Router};
use crate::js::now_ms;
use crate::{clients, devices};
use http::Method;
use serde_json::{json, Value};
use std::sync::Arc;

const DAYS: i64 = 30;

pub fn run(c: &Ctx) -> Value {
    let started = now_ms();
    let cutoff = started - DAYS * 86_400_000;
    clients::flush(c);
    let r = c.db.tx(|t| {
        let tc = exec(t, "DELETE FROM timecodes WHERE COALESCE(updated_at, 0) < ?", &[&cutoff])? + exec(t, "DELETE FROM media_timecodes WHERE COALESCE(updated_at, 0) < ?", &[&cutoff])?;
        exec(t, "DELETE FROM timecode_links WHERE COALESCE(updated_at, 0) < ?", &[&cutoff])?;
        let mp = exec(t, "DELETE FROM media_prefs WHERE COALESCE(updated_at, 0) < ?", &[&cutoff])?;
        let ids: Vec<String> = all(t, "SELECT c.client_id FROM clients c WHERE COALESCE(c.last_seen, c.first_seen, 0) < ?
            AND c.client_id NOT IN (SELECT data_id FROM users)
            AND NOT EXISTS (SELECT 1 FROM timecodes t WHERE t.client_id = c.client_id)
            AND NOT EXISTS (SELECT 1 FROM media_timecodes mt WHERE mt.client_id = c.client_id)
            AND NOT EXISTS (SELECT 1 FROM media_prefs m WHERE m.client_id = c.client_id)
            AND NOT EXISTS (SELECT 1 FROM history h WHERE h.client_id = c.client_id AND COALESCE(h.watched_at, 0) >= ?)", &[&cutoff, &cutoff])?
            .iter().filter_map(|r| r["client_id"].as_str().map(String::from)).collect();
        for id in &ids { exec(t, "DELETE FROM clients WHERE client_id = ?", &[id])?; }
        Ok((tc, mp, ids))
    });
    let out = match r {
        Ok((tc, mp, ids)) => {
            ids.iter().for_each(|i| clients::forget(c, i));
            devices::forget(c);
            if tc + mp + ids.len() > 0 { println!("🧹 Очистка старше {DAYS} дней: таймкодов {tc}, дорожек {mp}, клиентов {}", ids.len()); }
            json!({ "at": started, "ok": true, "retentionDays": DAYS, "timecodes": tc, "prefs": mp, "clients": ids.len(), "ms": now_ms() - started })
        }
        Err(e) => json!({ "at": started, "ok": false, "error": e.to_string(), "retentionDays": DAYS }),
    };
    c.db.set_meta("cleanup_last", &out.to_string());
    out
}
fn last(c: &Arc<Ctx>, _: &Req) -> Out {
    let l = c.db.meta("cleanup_last").and_then(|t| serde_json::from_str::<Value>(&t).ok()).unwrap_or(Value::Null);
    Ok(Resp::json(json!({ "success": true, "retentionDays": DAYS, "last": l })))
}
fn now(c: &Arc<Ctx>, _: &Req) -> Out { Ok(Resp::json(json!({ "success": true, "retentionDays": DAYS, "last": run(c) }))) }

pub fn routes(r: &mut Router) {
    r.on_admin(Method::GET, "/api/admin/cleanup", last);
    r.on_admin(Method::POST, "/api/admin/cleanup", now);
}
