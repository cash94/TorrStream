//! Раз в сутки: таймкоды, дорожки и неактивные устройства старше 30 дней, а также
//! устройства, зашедшие один раз и ничего не сохранившие, — почти все они роботы.
use crate::ctx::Ctx;
use crate::db::{self, all, exec};
use crate::http::{Out, Req, Resp, Router};
use crate::js::now_ms;
use crate::{clients, devices};
use http::Method;
use serde_json::{json, Value};
use std::sync::Arc;

const DAYS: i64 = 30;
const HOUR: i64 = 3_600_000;

/// Живой зритель ничего не теряет: при следующем заходе запись появится снова.
/// Порциями, чтобы десятки тысяч строк не задержали остальных
fn once(c: &Ctx, now: i64) -> db::R<Vec<String>> {
    let mut ids = vec![];
    loop {
        let part = c.db.tx(|t| all(t, "DELETE FROM clients WHERE client_id IN (SELECT c.client_id FROM clients c WHERE c.last_seen < ? AND c.last_seen - c.first_seen < ? AND c.torrent_server IS NULL
            AND c.client_id NOT IN (SELECT data_id FROM users)
            AND NOT EXISTS (SELECT 1 FROM timecodes x WHERE x.client_id = c.client_id)
            AND NOT EXISTS (SELECT 1 FROM media_timecodes x WHERE x.client_id = c.client_id)
            AND NOT EXISTS (SELECT 1 FROM timecode_links x WHERE x.client_id = c.client_id)
            AND NOT EXISTS (SELECT 1 FROM media_prefs x WHERE x.client_id = c.client_id)
            AND NOT EXISTS (SELECT 1 FROM history x WHERE x.client_id = c.client_id)
            AND NOT EXISTS (SELECT 1 FROM history_meta x WHERE x.client_id = c.client_id)
            AND NOT EXISTS (SELECT 1 FROM traffic x WHERE x.client_id = c.client_id) LIMIT 1000) RETURNING client_id", &[&(now - 24 * HOUR), &HOUR]))?;
        ids.extend(part.iter().filter_map(|r| r["client_id"].as_str().map(String::from)));
        if part.len() < 1000 { return Ok(ids); }
        std::thread::sleep(std::time::Duration::from_millis(20));
    }
}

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
    }).and_then(|(tc, mp, mut ids)| { ids.extend(once(c, started)?); Ok((tc, mp, ids)) });
    let out = match r {
        Ok((tc, mp, ids)) => {
            ids.iter().for_each(|i| clients::forget(c, i));
            devices::forget(c);
            if tc + mp + ids.len() > 0 { println!("🧹 Очистка: таймкодов {tc}, дорожек {mp}, клиентов {}", ids.len()); }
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
async fn now(c: Arc<Ctx>, _: Req) -> Out {
    let last = tokio::task::spawn_blocking(move || run(&c)).await.unwrap_or(Value::Null);
    Ok(Resp::json(json!({ "success": true, "retentionDays": DAYS, "last": last })))
}

pub fn routes(r: &mut Router) {
    r.on_admin(Method::GET, "/api/admin/cleanup", last);
    r.wait_admin(Method::POST, "/api/admin/cleanup", now);
}
