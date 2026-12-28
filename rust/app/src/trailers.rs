//! Найденные трейлеры: кто нашёл — сохранил, остальным искать не нужно.
use crate::ctx::Ctx;
use crate::guard::rate_limit;
use crate::http::{Out, Req, Resp, Router};
use crate::js::now_ms;
use crate::schemas;
use http::Method;
use serde_json::{json, Map, Value};
use std::sync::Arc;

fn s<'a>(v: &'a Map<String, Value>, k: &str) -> Option<&'a str> { v.get(k).and_then(|x| x.as_str()).filter(|x| !x.is_empty()) }

fn get(c: &Arc<Ctx>, q: &Req) -> Out {
    let v = q.valid_query(&schemas::tmdb_id())?;
    let r = c.db.one("SELECT video_id, title, cached_at FROM trailers WHERE media_type = ? AND tmdb_id = ?", &[&s(&v, "type"), &s(&v, "id")])?;
    let r = r.filter(|r| now_ms() - r["cached_at"].as_i64().unwrap_or(0) <= if r["video_id"].is_null() { 86_400_000 } else { 180 * 86_400_000 });
    Ok(Resp::json(match r {
        Some(r) => json!({ "success": true, "cached": true, "videoId": r["video_id"], "title": r["title"] }),
        None => json!({ "success": true, "cached": false }),
    }))
}
fn save(c: &Arc<Ctx>, q: &Req) -> Out {
    rate_limit(c, q, "trailer-write", 120, 600_000)?;
    let v = q.valid_body(&schemas::trailer_save())?;
    c.db.exec("INSERT OR REPLACE INTO trailers (media_type, tmdb_id, video_id, title, cached_at) VALUES (?, ?, ?, ?, ?)", &[&s(&v, "type"), &s(&v, "id"), &s(&v, "videoId"), &s(&v, "title"), &now_ms()])?;
    Ok(Resp::json(json!({ "success": true })))
}
fn remove(c: &Arc<Ctx>, q: &Req) -> Out {
    rate_limit(c, q, "trailer-write", 120, 600_000)?;
    let v = q.valid_query(&schemas::tmdb_id())?;
    c.db.exec("DELETE FROM trailers WHERE media_type = ? AND tmdb_id = ?", &[&s(&v, "type"), &s(&v, "id")])?;
    Ok(Resp::json(json!({ "success": true })))
}
pub fn routes(r: &mut Router) {
    r.on(Method::GET, "/api/trailer/cache", get);
    r.on(Method::POST, "/api/trailer/cache", save);
    r.on(Method::DELETE, "/api/trailer/cache", remove);
}
