//! История просмотров и список популярного за неделю.
use crate::ctx::Ctx;
use crate::db::{self, exec};
use crate::http::{Fail, Out, Req, Resp, Router};
use crate::js::{self, now_ms};
use crate::{guard, schemas, timecodes};
use http::Method;
use rusqlite::Connection;
use serde_json::{json, Map, Value};
use std::sync::Arc;

const MAX: i64 = 100;
const DAY: i64 = 86_400_000;
pub const VIEW: &str = "/api/history/view";

pub fn trim(t: &Connection, id: &str, at: i64) -> db::R<()> {
    exec(t, "DELETE FROM history WHERE client_id = ? AND rowid NOT IN (SELECT rowid FROM history WHERE client_id = ? ORDER BY watched_at DESC, rowid DESC LIMIT ?)", &[&id, &id, &MAX])?;
    touch(t, id, at)
}
fn touch(t: &Connection, id: &str, at: i64) -> db::R<()> {
    exec(t, "INSERT OR REPLACE INTO history_meta (client_id, last_updated) VALUES (?, ?)", &[&id, &at]).map(|_| ())
}
fn watched(v: &Value) -> Value { v.as_i64().map(|t| json!(js::iso(t))).unwrap_or(Value::Null) }

fn load(c: &Ctx, id: &str) -> db::R<(Vec<Value>, Value)> {
    let items = c.db.all("SELECT * FROM history WHERE client_id = ? ORDER BY watched_at DESC, rowid DESC", &[&id])?.iter().map(|r| json!({
        "tmdbId": r["tmdb_id"], "title": r["title"], "mediaType": r["media_type"], "posterPath": r["poster_path"], "timestamp": r["watched_at"], "watchedAt": watched(&r["watched_at"])
    })).collect();
    let updated = c.db.one("SELECT last_updated FROM history_meta WHERE client_id = ?", &[&id])?.map(|r| r["last_updated"].clone()).unwrap_or_else(|| json!(now_ms()));
    Ok((items, updated))
}

fn list(c: &Arc<Ctx>, q: &Req) -> Out {
    let (mut items, updated) = load(c, &q.client_id)?;
    for it in items.iter_mut() {
        if let Some(r) = timecodes::resume(c, &q.client_id, it["mediaType"].as_str().unwrap_or(""), it["tmdbId"].as_str().unwrap_or(""))? { it["resume"] = r; }
    }
    Ok(Resp::json(json!({ "success": true, "clientId": q.client_id, "history": items, "total": items.len(), "lastUpdated": updated, "timestamp": now_ms() })))
}
fn admin_list(c: &Arc<Ctx>, q: &Req) -> Out {
    let id = q.param("clientId");
    let (items, updated) = load(c, id)?;
    Ok(Resp::json(json!({ "success": true, "clientId": id, "history": items, "total": items.len(), "lastUpdated": updated })))
}
fn add(c: &Arc<Ctx>, q: &Req) -> Out {
    let v = q.valid_body(&schemas::history_add())?;
    if !js::truthy(&v["tmdbId"]) { return Err(Fail::new(500, "Ошибка добавления в историю")); }
    let (tmdb, id, now) = (js::string(&v["tmdbId"]), &q.client_id, now_ms());
    let poster = js::str_or(v.get("posterPath"));
    let poster = (!poster.is_empty()).then_some(poster);
    c.db.tx(|t| {
        db::ensure_client(t, id)?;
        exec(t, "INSERT INTO history (client_id, tmdb_id, media_type, title, poster_path, watched_at) VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT(client_id, tmdb_id, media_type) DO UPDATE SET title = excluded.title, poster_path = excluded.poster_path, watched_at = excluded.watched_at",
            &[id, &tmdb, &v["mediaType"].as_str(), &v["title"].as_str(), &poster, &now])?;
        trim(t, id, now)
    })?;
    Ok(Resp::json(json!({ "success": true, "message": "Запись добавлена в историю", "clientId": id })))
}
fn remove(c: &Arc<Ctx>, q: &Req) -> Out {
    let v = q.valid_body(&schemas::history_remove())?;
    let gone = c.db.tx(|t| {
        let n = exec(t, "DELETE FROM history WHERE client_id = ? AND tmdb_id = ? AND media_type = ?", &[&q.client_id, &js::string(&v["tmdbId"]), &v["mediaType"].as_str()])?;
        if n > 0 { touch(t, &q.client_id, now_ms())?; }
        Ok(n > 0)
    })?;
    Ok(Resp::json(json!({ "success": true, "message": if gone { "Запись удалена из истории" } else { "Запись не найдена" }, "clientId": q.client_id })))
}
fn clear(c: &Arc<Ctx>, q: &Req) -> Out {
    c.db.tx(|t| {
        db::ensure_client(t, &q.client_id)?;
        exec(t, "DELETE FROM history WHERE client_id = ?", &[&q.client_id])?;
        touch(t, &q.client_id, now_ms())
    })?;
    Ok(Resp::json(json!({ "success": true, "message": "История очищена", "clientId": q.client_id })))
}
fn stats(c: &Arc<Ctx>, _: &Req) -> Out {
    let mut out = Map::new();
    for r in c.db.all("SELECT h.client_id, COUNT(*) AS total, m.last_updated FROM history h LEFT JOIN history_meta m ON m.client_id = h.client_id GROUP BY h.client_id", &[])? {
        let mut o = json!({ "totalWatched": r["total"] });
        if !r["last_updated"].is_null() { o["lastUpdated"] = r["last_updated"].clone(); }
        o["recentWatched"] = json!([]);
        out.insert(r["client_id"].as_str().unwrap_or("").into(), o);
    }
    for r in c.db.all("SELECT client_id, tmdb_id, media_type, title, watched_at FROM (SELECT *, rowid AS rid, ROW_NUMBER() OVER (PARTITION BY client_id
        ORDER BY watched_at DESC, rowid DESC) AS rn FROM history) WHERE rn <= 5 ORDER BY client_id, watched_at DESC, rid DESC", &[])? {
        if let Some(a) = out.get_mut(r["client_id"].as_str().unwrap_or("")).and_then(|o| o["recentWatched"].as_array_mut()) {
            a.push(json!({ "tmdbId": r["tmdb_id"], "title": r["title"], "mediaType": r["media_type"], "watchedAt": watched(&r["watched_at"]) }));
        }
    }
    let n = out.len();
    Ok(Resp::json(json!({ "success": true, "stats": out, "totalClientsWithHistory": n })))
}

/// Популярное за неделю: снимок раз в сутки, лежит и на диске
fn popular(c: &Arc<Ctx>, _: &Req) -> Out {
    let Some(p) = c.popular.lock().unwrap().clone() else { return Ok(Resp::json(json!({ "success": false })).status(503).set("cache-control", "no-store")) };
    let now = now_ms();
    Ok(Resp::json(json!({ "success": true, "items": p["items"], "refreshIn": DAY - now % DAY, "stale": p["updatedAt"].as_i64().unwrap_or(0) < now / DAY * DAY })).set("cache-control", "no-store"))
}
/// Гость начал фильм: считаем просмотр, не записывая, кто смотрел
fn view(c: &Arc<Ctx>, q: &Req) -> Out {
    guard::rate_limit(c, q, "popular-view", 120, 3_600_000)?;
    let v = q.valid_body(&schemas::popular_view())?;
    let s = |k: &str| v.get(k).and_then(|x| x.as_str());
    c.db.exec("INSERT INTO popular_views (day, media_type, tmdb_id, title, poster_path, views) VALUES (?, ?, ?, ?, ?, 1)
        ON CONFLICT(day, media_type, tmdb_id) DO UPDATE SET views = views + 1", &[&(now_ms() / DAY), &s("mediaType"), &s("tmdbId"), &s("title"), &s("posterPath")])?;
    Ok(Resp::json(json!({ "success": true })))
}
fn refresh_popular(c: &Ctx) -> Result<(), String> {
    let now = now_ms();
    let _ = c.db.exec("DELETE FROM popular_views WHERE day < ?", &[&(now / DAY - 7)]);
    // Гости историю на сервере не хранят — от них только счётчик по дням
    let items: Vec<Value> = c.db.all("SELECT CAST(tmdb_id AS INTEGER) AS id, media_type, MAX(NULLIF(title, '')) AS title, MAX(NULLIF(poster_path, '')) AS poster_path
        FROM (SELECT tmdb_id, media_type, title, poster_path, 1 AS n FROM history WHERE watched_at BETWEEN ? AND ? AND media_type IN ('movie', 'tv')
            UNION ALL SELECT tmdb_id, media_type, title, poster_path, views FROM popular_views WHERE day >= ?)
        GROUP BY media_type, tmdb_id ORDER BY SUM(n) DESC, media_type, tmdb_id LIMIT 20",
        &[&(now - 7 * DAY), &now, &(now / DAY - 7)]).map_err(|e| e.to_string())?.iter()
        .map(|r| json!({ "id": r["id"], "media_type": r["media_type"], "title": r["title"], "name": r["title"], "poster_path": r["poster_path"] })).collect();
    let snap = json!({ "items": items, "updatedAt": now });
    let path = c.cfg.app_dir.join("popular-weekly.json");
    let tmp = c.cfg.app_dir.join(format!("popular-weekly.json.{}.tmp", std::process::id()));
    std::fs::write(&tmp, snap.to_string()).and_then(|_| std::fs::rename(&tmp, &path)).map_err(|e| e.to_string())?;
    *c.popular.lock().unwrap() = Some(snap);
    Ok(())
}
pub fn start_popular(c: Arc<Ctx>) {
    if let Some(v) = std::fs::read_to_string(c.cfg.app_dir.join("popular-weekly.json")).ok().and_then(|t| serde_json::from_str::<Value>(&t).ok()) {
        if v["items"].is_array() && v["updatedAt"].is_number() { *c.popular.lock().unwrap() = Some(v); }
    }
    let step = move || {
        let now = now_ms();
        let start = now / DAY * DAY;
        let at = c.popular.lock().unwrap().as_ref().and_then(|p| p["updatedAt"].as_i64()).unwrap_or(0);
        if at < start || at > now {
            if let Err(e) = refresh_popular(&c) { eprintln!("Обновление популярных просмотров: {e}"); return 60_000; }
        }
        start + DAY - now
    };
    let mut wait = step();
    tokio::spawn(async move { loop { tokio::time::sleep(std::time::Duration::from_millis(wait.max(1000) as u64)).await; wait = step(); } });
}

pub fn routes(r: &mut Router) {
    r.on(Method::GET, "/api/history/popular-weekly", popular);
    r.on(Method::POST, VIEW, view);
    r.on(Method::GET, "/api/history", list);
    r.on(Method::POST, "/api/history/add", add);
    r.on(Method::DELETE, "/api/history/remove", remove);
    r.on(Method::DELETE, "/api/history/clear", clear);
    r.on_admin(Method::GET, "/api/history/stats", stats);
    r.on_admin(Method::GET, "/api/admin/history/:clientId", admin_list);
}
