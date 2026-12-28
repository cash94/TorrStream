//! Выбранные аудиодорожка и субтитры по файлу раздачи.
use crate::ctx::Ctx;
use crate::db::{self, exec, R};
use crate::http::{Out, Req, Resp, Router};
use crate::js::now_ms;
use crate::schemas;
use http::Method;
use serde_json::{json, Map, Value};
use std::sync::Arc;

fn s<'a>(v: &'a Map<String, Value>, k: &str) -> &'a str { v.get(k).and_then(|x| x.as_str()).unwrap_or("") }
fn row(c: &Ctx, id: &str, v: &Map<String, Value>) -> R<Option<Value>> {
    c.db.one("SELECT * FROM media_prefs WHERE client_id = ? AND hash = ? AND file_id = ?", &[&id, &s(v, "hash"), &s(v, "fileId")])
}
fn latest(c: &Ctx, id: &str, hash: &str, col: &str) -> R<Option<Value>> {
    c.db.one(&format!("SELECT file_id, {col} AS track FROM media_prefs WHERE client_id = ? AND hash = ? AND {col} IS NOT NULL ORDER BY updated_at DESC LIMIT 1"), &[&id, &hash])
}
fn save(c: &Ctx, id: &str, v: &Map<String, Value>, col: &str, track: Option<i64>) -> R<()> {
    c.db.tx(|t| {
        db::ensure_client(t, id)?;
        exec(t, &format!("INSERT INTO media_prefs (client_id, hash, file_id, {col}, updated_at) VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(client_id, hash, file_id) DO UPDATE SET {col} = excluded.{col}, updated_at = excluded.updated_at"), &[&id, &s(v, "hash"), &s(v, "fileId"), &track, &now_ms()]).map(|_| ())
    })
}
fn with_time(mut o: Value, r: Option<&Value>) -> Value { if let Some(r) = r { o["timestamp"] = r["updated_at"].clone(); } o }

/// Нет выбора для файла — берём последний в этой же раздаче
pub fn pair(c: &Ctx, id: &str, v: &Map<String, Value>) -> R<Value> {
    let r = row(c, id, v)?;
    let pick = |col: &str| -> R<(Value, Value)> {
        if let Some(t) = r.as_ref().map(|r| r[col].clone()).filter(|t| !t.is_null()) { return Ok((t, Value::Null)); }
        Ok(latest(c, id, s(v, "hash"), col)?.map(|l| (l["track"].clone(), l["file_id"].clone())).unwrap_or((Value::Null, Value::Null)))
    };
    let ((audio, af), (sub, sf)) = (pick("audio_track")?, pick("subtitle_track")?);
    Ok(json!({ "audioTrack": audio, "subtitleTrack": if sub.is_null() { json!(-1) } else { sub }, "inherited": { "audioFrom": af, "subtitleFrom": sf } }))
}
fn both(c: &Arc<Ctx>, q: &Req) -> Out {
    let v = q.valid_query(&schemas::file_info())?;
    let p = pair(c, &q.client_id, &v)?;
    let mut o = with_time(json!({ "success": true, "audioTrack": p["audioTrack"], "subtitleTrack": p["subtitleTrack"] }), row(c, &q.client_id, &v)?.as_ref());
    o["inherited"] = p["inherited"].clone();
    Ok(Resp::json(o))
}
fn get_audio(c: &Arc<Ctx>, q: &Req) -> Out {
    let v = q.valid_query(&schemas::file_info())?;
    let r = row(c, &q.client_id, &v)?.filter(|r| !r["audio_track"].is_null());
    Ok(Resp::json(with_time(json!({ "success": true, "audioTrack": r.as_ref().map(|r| r["audio_track"].clone()) }), r.as_ref())))
}
fn get_sub(c: &Arc<Ctx>, q: &Req) -> Out {
    let v = q.valid_query(&schemas::file_info())?;
    let r = row(c, &q.client_id, &v)?.filter(|r| !r["subtitle_track"].is_null());
    Ok(Resp::json(with_time(json!({ "success": true, "subtitleTrack": r.as_ref().map(|r| r["subtitle_track"].clone()).unwrap_or(json!(-1)) }), r.as_ref())))
}
fn save_audio(c: &Arc<Ctx>, q: &Req) -> Out {
    let v = q.valid_body(&schemas::audio_pref())?;
    save(c, &q.client_id, &v, "audio_track", v["audioTrack"].as_i64())?;
    Ok(Resp::json(json!({ "success": true, "message": "Предпочтение аудиодорожки сохранено" })))
}
fn save_sub(c: &Arc<Ctx>, q: &Req) -> Out {
    let v = q.valid_body(&schemas::subtitle_pref())?;
    save(c, &q.client_id, &v, "subtitle_track", v["subtitleTrack"].as_i64())?;
    Ok(Resp::json(json!({ "success": true, "message": "Предпочтение субтитров сохранено" })))
}
fn delete_audio(c: &Arc<Ctx>, q: &Req) -> Out {
    let v = q.valid_body(&schemas::file_info())?;
    c.db.tx(|t| {
        exec(t, "UPDATE media_prefs SET audio_track = NULL WHERE client_id = ? AND hash = ? AND file_id = ?", &[&q.client_id, &s(&v, "hash"), &s(&v, "fileId")])?;
        exec(t, "DELETE FROM media_prefs WHERE audio_track IS NULL AND subtitle_track IS NULL", &[])
    })?;
    Ok(Resp::json(json!({ "success": true, "message": "Предпочтение аудиодорожки удалено" })))
}

pub fn routes(r: &mut Router) {
    r.on(Method::GET, "/api/media/prefs/get", both);
    r.on(Method::POST, "/api/audio/pref/save", save_audio);
    r.on(Method::GET, "/api/audio/pref/get", get_audio);
    r.on(Method::DELETE, "/api/audio/pref/delete", delete_audio);
    r.on(Method::POST, "/api/subtitle/pref/save", save_sub);
    r.on(Method::GET, "/api/subtitle/pref/get", get_sub);
}
