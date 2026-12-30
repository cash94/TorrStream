//! Данные зрителя одним куском: гость забирает их на устройство, учётка сверяет
//! с ними свою копию. Формат один в обе стороны.
use crate::ctx::Ctx;
use crate::db::{self, exec, R};
use crate::http::{Fail, Out, Req, Resp, Router};
use crate::js::{self, now_ms};
use crate::zod::{self, Schema};
use crate::{access, accounts, clients, schemas};
use http::Method;
use rusqlite::Connection;
use serde_json::{json, Map, Value};
use std::sync::Arc;

const MAX_ROWS: usize = 5000;
pub const MAX_FAVORITES: i64 = 2000;
const PARTS: [&str; 6] = ["history", "timecodes", "media", "prefs", "favorites", "torrserver"];

fn favorites(c: &Ctx, id: &str) -> R<Vec<Value>> {
    c.db.all("SELECT tmdb_id AS tmdbId, media_type AS mediaType, title, poster_path AS posterPath, vote_average AS voteAverage, release_date AS releaseDate, added_at AS at
        FROM favorites WHERE client_id = ? ORDER BY added_at DESC, rowid DESC", &[&id])
}

/// since — только новее: таймкоды и дорожки копятся тысячами, возить их целиком незачем
fn bundle(c: &Ctx, id: &str, want: &[&str], since: i64) -> R<Value> {
    let mut o = json!({ "success": true, "clientId": id, "now": now_ms() });
    for part in PARTS.iter().filter(|p| want.contains(p)) {
        o[*part] = match *part {
            "history" => c.db.all("SELECT tmdb_id AS tmdbId, media_type AS mediaType, title, poster_path AS posterPath, watched_at AS at
                FROM history WHERE client_id = ? ORDER BY watched_at DESC, rowid DESC", &[&id])?.into(),
            "timecodes" => c.db.all("SELECT t.hash, t.file_id AS fileId, t.timecode, t.duration, t.updated_at AS at, l.media_key AS mediaKey FROM timecodes t
                LEFT JOIN timecode_links l ON l.client_id = t.client_id AND l.hash = t.hash AND l.file_id = t.file_id WHERE t.client_id = ? AND COALESCE(t.updated_at, 0) >= ?", &[&id, &since])?.into(),
            "media" => c.db.all("SELECT media_key AS mediaKey, timecode, duration, hash, file_id AS fileId, updated_at AS at FROM media_timecodes WHERE client_id = ? AND COALESCE(updated_at, 0) >= ?", &[&id, &since])?.into(),
            "prefs" => c.db.all("SELECT hash, file_id AS fileId, audio_track AS audioTrack, subtitle_track AS subtitleTrack, updated_at AS at FROM media_prefs WHERE client_id = ? AND COALESCE(updated_at, 0) >= ?", &[&id, &since])?.into(),
            "favorites" => favorites(c, id)?.into(),
            _ => clients::get(c, id).map(|d| d["torrentServer"].clone()).filter(|t| !js::str_or(t.get("url")).is_empty()).unwrap_or(Value::Null),
        };
    }
    Ok(o)
}

/// Строки раздела; непонятные пропускаем — одна старая запись не должна сорвать остальные
fn rows(b: &Value, part: &str, schema: &Schema) -> Vec<Map<String, Value>> {
    b[part].as_array().map(|a| a.iter().take(MAX_ROWS).filter_map(|x| zod::parse(schema, x).ok()).collect()).unwrap_or_default()
}
/// Часы устройства могут спешить: запись из будущего была бы вечно самой свежей
fn at(v: &Map<String, Value>, now: i64) -> i64 { v["at"].as_i64().unwrap_or(0).min(now) }
fn s<'a>(v: &'a Map<String, Value>, k: &str) -> Option<&'a str> { v.get(k).and_then(|x| x.as_str()) }
fn f(v: &Map<String, Value>, k: &str) -> Option<f64> { v.get(k).and_then(|x| x.as_f64()) }
fn i(v: &Map<String, Value>, k: &str) -> Option<i64> { v.get(k).and_then(|x| x.as_i64()) }

/// Присланное кладём под временным id и сливаем теми же правилами, что и
/// устройство при входе: свежее побеждает
fn put(t: &Connection, tmp: &str, b: &Value, now: i64) -> R<()> {
    db::ensure_client(t, tmp)?;
    for v in rows(b, "history", &schemas::sync_history()) {
        exec(t, "INSERT OR REPLACE INTO history (client_id, tmdb_id, media_type, title, poster_path, watched_at) VALUES (?, ?, ?, ?, ?, ?)",
            &[&tmp, &s(&v, "tmdbId"), &s(&v, "mediaType"), &s(&v, "title"), &s(&v, "posterPath"), &at(&v, now)])?;
    }
    for v in rows(b, "timecodes", &schemas::sync_timecode()) {
        exec(t, "INSERT OR REPLACE INTO timecodes (client_id, hash, file_id, timecode, duration, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
            &[&tmp, &s(&v, "hash"), &s(&v, "fileId"), &f(&v, "timecode"), &f(&v, "duration"), &at(&v, now)])?;
        if let Some(key) = s(&v, "mediaKey") {
            exec(t, "INSERT OR REPLACE INTO timecode_links (client_id, hash, file_id, media_key, updated_at) VALUES (?, ?, ?, ?, ?)", &[&tmp, &s(&v, "hash"), &s(&v, "fileId"), &key, &at(&v, now)])?;
        }
    }
    for v in rows(b, "media", &schemas::sync_media()) {
        exec(t, "INSERT OR REPLACE INTO media_timecodes (client_id, media_key, timecode, duration, hash, file_id, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
            &[&tmp, &s(&v, "mediaKey"), &f(&v, "timecode"), &f(&v, "duration"), &s(&v, "hash"), &s(&v, "fileId"), &at(&v, now)])?;
    }
    for v in rows(b, "prefs", &schemas::sync_pref()) {
        exec(t, "INSERT OR REPLACE INTO media_prefs (client_id, hash, file_id, audio_track, subtitle_track, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
            &[&tmp, &s(&v, "hash"), &s(&v, "fileId"), &i(&v, "audioTrack"), &i(&v, "subtitleTrack"), &at(&v, now)])?;
    }
    for v in rows(b, "favorites", &schemas::sync_favorite()) {
        exec(t, "INSERT OR REPLACE INTO favorites (client_id, tmdb_id, media_type, title, poster_path, vote_average, release_date, added_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            &[&tmp, &s(&v, "tmdbId"), &s(&v, "mediaType"), &s(&v, "title"), &s(&v, "posterPath"), &f(&v, "voteAverage"), &s(&v, "releaseDate"), &at(&v, now)])?;
    }
    Ok(())
}
/// Удаления: добавленное позже самого удаления остаётся
fn drop_removed(t: &Connection, id: &str, b: &Value, now: i64) -> R<()> {
    for (part, table, time) in [("history", "history", "watched_at"), ("favorites", "favorites", "added_at")] {
        let gone = &b["removed"][part];
        for v in rows(&b["removed"], part, &schemas::sync_removed()) {
            exec(t, &format!("DELETE FROM {table} WHERE client_id = ? AND tmdb_id = ? AND media_type = ? AND COALESCE({time}, 0) <= ?"), &[&id, &s(&v, "tmdbId"), &s(&v, "mediaType"), &at(&v, now)])?;
        }
        // Очищен весь раздел — вместо списка время
        if let Some(when) = gone.as_i64() {
            exec(t, &format!("DELETE FROM {table} WHERE client_id = ? AND COALESCE({time}, 0) <= ?"), &[&id, &when.min(now)])?;
        }
    }
    Ok(())
}

fn want(list: Option<&str>) -> Vec<&str> { match list { Some(l) => l.split(',').collect(), None => PARTS.to_vec() } }

fn export(c: &Arc<Ctx>, q: &Req) -> Out {
    if q.q("clientId").is_none_or(|x| x.is_empty()) { return Err(Fail::new(400, "Нужен clientId")); }
    Ok(Resp::json(bundle(c, &q.client_id, &want(q.q("want")), 0)?).set("cache-control", "no-store"))
}

/// Изменения устройства — в учётку, в ответ разделы, которые оно просит
fn sync(c: &Arc<Ctx>, q: &Req) -> Out {
    let Some(u) = access::session(c, q) else { return Err(Fail::code(401, "account_required", "Нужна учётная запись")) };
    let (id, now) = (u.data_id.as_str(), now_ms());
    let tmp = format!("tmp{}", js::random_hex(16));
    c.db.tx(|t| {
        db::ensure_client(t, id)?;
        drop_removed(t, id, &q.body, now)?;
        put(t, &tmp, &q.body, now)?;
        accounts::merge(t, &tmp, id)?;
        exec(t, "DELETE FROM clients WHERE client_id = ?", &[&tmp])?;
        exec(t, "DELETE FROM favorites WHERE client_id = ? AND rowid NOT IN (SELECT rowid FROM favorites WHERE client_id = ? ORDER BY added_at DESC LIMIT ?)", &[&id, &id, &MAX_FAVORITES])
    })?;
    let list = q.body["want"].as_str();
    Ok(Resp::json(bundle(c, id, &want(Some(list.unwrap_or(""))), q.body["since"].as_i64().unwrap_or(0))?).set("cache-control", "no-store"))
}

pub fn routes(r: &mut Router) {
    r.on(Method::GET, "/api/user-data", export);
    r.on(Method::POST, "/api/user-data/sync", sync);
}
