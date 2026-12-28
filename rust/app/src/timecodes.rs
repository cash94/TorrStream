//! Таймкоды по файлу раздачи и общие по фильму или серии TMDB.
use crate::ctx::Ctx;
use crate::db::{self, exec, R};
use crate::http::{Out, Req, Resp, Router};
use crate::js::{self, now_ms};
use crate::schemas;
use http::Method;
use serde_json::{json, Map, Value};
use std::sync::Arc;

fn stamp(v: &Value) -> i64 { v["updated_at"].as_i64().unwrap_or(0) }
fn positive(v: &Value) -> bool { v["timecode"].as_f64().unwrap_or(0.0) > 0.0 }

fn own(c: &Ctx, id: &str, hash: &str, file: &str) -> R<Option<Value>> { c.db.one("SELECT * FROM timecodes WHERE client_id = ? AND hash = ? AND file_id = ?", &[&id, &hash, &file]) }
fn shared(c: &Ctx, id: &str, key: &str) -> R<Option<Value>> { c.db.one("SELECT * FROM media_timecodes WHERE client_id = ? AND media_key = ?", &[&id, &key]) }
fn linked(c: &Ctx, id: &str, hash: &str, file: &str) -> R<Option<String>> {
    Ok(c.db.one("SELECT media_key FROM timecode_links WHERE client_id = ? AND hash = ? AND file_id = ?", &[&id, &hash, &file])?.and_then(|r| r["media_key"].as_str().map(String::from)))
}
#[allow(clippy::too_many_arguments)]
fn save_shared(c: &Ctx, id: &str, key: &str, tc: Option<f64>, dur: Option<f64>, hash: &str, file: &str, at: i64) -> R<()> {
    c.db.tx(|t| {
        db::ensure_client(t, id)?;
        exec(t, "INSERT INTO media_timecodes (client_id, media_key, timecode, duration, hash, file_id, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(client_id, media_key) DO UPDATE SET timecode = excluded.timecode, duration = excluded.duration, hash = excluded.hash, file_id = excluded.file_id, updated_at = excluded.updated_at",
            &[&id, &key, &tc, &dur, &hash, &file, &at]).map(|_| ())
    })
}

/// Какой фильм лежит в файле. Новую связь запоминаем, а свой более свежий
/// таймкод файла поднимаем в общий.
fn media_key(c: &Ctx, id: &str, hash: &str, file: &str, given: Option<&str>) -> R<Option<String>> {
    let known = linked(c, id, hash, file)?;
    let Some(key) = given else { return Ok(known) };
    if known.as_deref() != Some(key) {
        c.db.tx(|t| {
            db::ensure_client(t, id)?;
            exec(t, "INSERT INTO timecode_links (client_id, hash, file_id, media_key, updated_at) VALUES (?, ?, ?, ?, ?)
                ON CONFLICT(client_id, hash, file_id) DO UPDATE SET media_key = excluded.media_key, updated_at = excluded.updated_at", &[&id, &hash, &file, &key, &now_ms()])
        })?;
    }
    if let Some(o) = own(c, id, hash, file)?.filter(positive) {
        if shared(c, id, key)?.is_none_or(|s| stamp(&s) < stamp(&o)) {
            let at = if stamp(&o) > 0 { stamp(&o) } else { now_ms() };
            save_shared(c, id, key, o["timecode"].as_f64(), o["duration"].as_f64(), hash, file, at)?;
        }
    }
    Ok(Some(key.into()))
}

fn find(c: &Ctx, id: &str, hash: &str, file: &str, given: Option<&str>) -> R<Option<Value>> {
    let mine = own(c, id, hash, file)?;
    let Some(key) = media_key(c, id, hash, file, given)? else { return Ok(mine) };
    let Some(common) = shared(c, id, &key)? else { return Ok(mine) };
    Ok(match mine { Some(m) if stamp(&m) >= stamp(&common) => Some(m), _ => Some(common) })
}

/// Где остановились в этом файле; 0 — с начала
pub fn position(c: &Ctx, id: &str, hash: &str, file: &str) -> R<Value> { Ok(find(c, id, hash, file, None)?.filter(positive).map(|m| m["timecode"].clone()).unwrap_or(json!(0))) }

/// «Продолжить» для карточки истории
pub fn resume(c: &Ctx, id: &str, media: &str, tmdb: &str) -> R<Option<Value>> {
    if tmdb.is_empty() || tmdb.len() > 10 || !tmdb.bytes().all(|b| b.is_ascii_digit()) { return Ok(None); }
    let m = if media == "tv" {
        c.db.one("SELECT * FROM media_timecodes WHERE client_id = ? AND media_key LIKE ? ORDER BY updated_at DESC LIMIT 1", &[&id, &format!("tv:{tmdb}:%")])?
    } else { shared(c, id, &format!("movie:{tmdb}"))? };
    let Some(m) = m.filter(|m| positive(m) && !js::str_or(m.get("hash")).is_empty()) else { return Ok(None) };
    let dur = if m["duration"].is_null() { json!(0) } else { m["duration"].clone() };
    let mut o = json!({ "hash": m["hash"], "fileId": m["file_id"], "timecode": m["timecode"], "duration": dur, "updatedAt": m["updated_at"] });
    let p: Vec<&str> = m["media_key"].as_str().unwrap_or("").split(':').collect();
    if let ["tv", _, s, e] = p[..] { o["season"] = json!(s.parse::<i64>().unwrap_or(0)); o["episode"] = json!(e.parse::<i64>().unwrap_or(0)); }
    Ok(Some(o))
}

fn s<'a>(v: &'a Map<String, Value>, k: &str) -> &'a str { v.get(k).and_then(|x| x.as_str()).unwrap_or("") }

fn save(c: &Arc<Ctx>, q: &Req) -> Out {
    let v = q.valid_body(&schemas::timecode_save())?;
    let (id, hash, file) = (s(&v, "clientId"), s(&v, "hash"), s(&v, "fileId"));
    let (tc, dur) = (v["timecode"].as_f64(), v.get("duration").and_then(|d| d.as_f64()));
    c.db.tx(|t| {
        db::ensure_client(t, id)?;
        exec(t, "INSERT INTO timecodes (client_id, hash, file_id, timecode, duration, updated_at) VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT(client_id, hash, file_id) DO UPDATE SET timecode = excluded.timecode, duration = excluded.duration, updated_at = excluded.updated_at", &[&id, &hash, &file, &tc, &dur, &now_ms()])
    })?;
    if let Some(key) = media_key(c, id, hash, file, v.get("mediaKey").and_then(|k| k.as_str()))? { save_shared(c, id, &key, tc, dur, hash, file, now_ms())?; }
    Ok(Resp::json(json!({ "success": true, "message": "Таймкод сохранен" })))
}
fn get(c: &Arc<Ctx>, q: &Req) -> Out {
    let v = q.valid_query(&schemas::timecode_get())?;
    Ok(Resp::json(match find(c, &q.client_id, s(&v, "hash"), s(&v, "fileId"), v.get("mediaKey").and_then(|k| k.as_str()))? {
        Some(d) => json!({ "success": true, "timecode": d["timecode"], "duration": d["duration"], "timestamp": d["updated_at"] }),
        None => json!({ "success": true, "timecode": 0, "duration": null }),
    }))
}
fn delete(c: &Arc<Ctx>, q: &Req) -> Out {
    let v = q.valid_body(&schemas::timecode_get())?;
    let (id, hash, file) = (&q.client_id, s(&v, "hash"), s(&v, "fileId"));
    c.db.exec("DELETE FROM timecodes WHERE client_id = ? AND hash = ? AND file_id = ?", &[id, &hash, &file])?;
    if let Some(key) = linked(c, id, hash, file)? {
        c.db.exec("DELETE FROM media_timecodes WHERE client_id = ? AND media_key = ? AND hash = ? AND file_id = ?", &[id, &key, &hash, &file])?;
    }
    Ok(Resp::json(json!({ "success": true, "message": "Таймкод удален" })))
}
fn list(c: &Arc<Ctx>, q: &Req) -> Out {
    let l: Vec<Value> = c.db.all("SELECT * FROM timecodes WHERE client_id = ?", &[&q.client_id])?.iter().map(|r| json!({
        "clientId": r["client_id"], "hash": r["hash"], "fileId": r["file_id"], "timecode": r["timecode"], "duration": r["duration"], "timestamp": r["updated_at"]
    })).collect();
    Ok(Resp::json(json!({ "success": true, "count": l.len(), "timecodes": l })))
}
fn batch(c: &Arc<Ctx>, q: &Req) -> Out {
    let v = q.valid_body(&schemas::timecode_batch())?;
    let mut ids: Vec<i64> = v["fileIds"].as_array().map(|a| a.iter().filter_map(|x| x.as_i64()).collect()).unwrap_or_default();
    // Целые ключи объекта JavaScript перечисляет по возрастанию
    ids.sort_unstable();
    ids.dedup();
    let mut out = Map::new();
    for f in ids {
        let f = f.to_string();
        let key = v.get("mediaKeys").and_then(|m| m.get(&f)).and_then(|k| k.as_str());
        if let Some(d) = find(c, &q.client_id, s(&v, "hash"), &f, key)?.filter(positive) {
            out.insert(f, json!({ "timecode": d["timecode"], "duration": d["duration"], "timestamp": d["updated_at"] }));
        }
    }
    Ok(Resp::json(json!({ "success": true, "timecodes": out })))
}

pub fn routes(r: &mut Router) {
    r.on(Method::POST, "/api/timecode/save", save);
    r.on(Method::GET, "/api/timecode/get", get);
    r.on(Method::DELETE, "/api/timecode/delete", delete);
    r.on(Method::GET, "/api/timecode/list", list);
    r.on(Method::POST, "/api/timecode/batch", batch);
}
