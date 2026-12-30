//! Сведения о файле раздачи и всё, что нужно плееру перед запуском.
use crate::av::{self, Input};
use crate::ctx::Ctx;
use crate::http::{Fail, Out, Req, Resp, Router};
use crate::js::{self, now_ms};
use crate::{clients, guard, prefs, schemas, timecodes};
use http::Method;
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::sync::{Arc, LazyLock, Mutex};
use std::time::Duration;

type Gate = Arc<tokio::sync::Mutex<()>>;
pub struct Probes { slots: tokio::sync::Semaphore, flight: Mutex<HashMap<String, Gate>> }
impl Default for Probes { fn default() -> Self { Probes { slots: tokio::sync::Semaphore::new(4), flight: Default::default() } } }

fn s<'a>(v: &'a Map<String, Value>, k: &str) -> &'a str { v.get(k).and_then(|x| x.as_str()).unwrap_or("") }
fn int(v: &Value) -> i64 { js::str_or(Some(v)).trim().parse::<f64>().map(|f| f as i64).unwrap_or(0) }

fn probe_key(u: &str) -> String {
    static RE: LazyLock<regex::Regex> = LazyLock::new(|| regex::Regex::new("/play/([A-Za-z0-9]{8,64})/([0-9]+)").unwrap());
    match RE.captures(u) { Some(m) => format!("ts:{}:{}", m[1].to_lowercase(), &m[2]), None => format!("url:{}", js::sha1(u.as_bytes())) }
}
async fn read(c: &Ctx, i: &Input, ms: u64) -> Result<Value, String> {
    let _slot = c.probes.slots.acquire().await.map_err(|e| e.to_string())?;
    av::probe(i.clone(), Duration::from_millis(ms)).await
}
fn stored(c: &Ctx, key: &str) -> Option<Value> {
    let r = c.db.one("SELECT payload, cached_at FROM probe_cache WHERE key = ?", &[&key]).ok()??;
    let at = r["cached_at"].as_i64().unwrap_or(0);
    let v = serde_json::from_str(r["payload"].as_str()?).ok().filter(|_| !(key.starts_with("url:") && at > 0 && now_ms() - at > 7 * 86_400_000));
    if v.is_none() { let _ = c.db.exec("DELETE FROM probe_cache WHERE key = ?", &[&key]); }
    v
}
/// Проба файла; одинаковые запросы ждут одну и ту же
pub async fn probe(c: &Ctx, input: &Input) -> Option<Value> {
    let key = probe_key(input.url.as_str());
    if let Some(v) = stored(c, &key) { return Some(v); }
    let gate = c.probes.flight.lock().unwrap().entry(key.clone()).or_default().clone();
    let lock = gate.lock().await;
    let mut out = stored(c, &key);
    if out.is_none() {
        for ms in [15_000, 40_000] {
            match read(c, input, ms).await {
                Ok(v) if v["streams"].as_array().is_some_and(|a| !a.is_empty()) => { out = Some(v); break; }
                Ok(_) => eprintln!("[probe] в пробе нет потоков"),
                Err(e) => eprintln!("[probe] {e}"),
            }
        }
        if let Some(v) = &out { let _ = c.db.exec("INSERT OR REPLACE INTO probe_cache (key, payload, cached_at) VALUES (?, ?, ?)", &[&key, &v.to_string(), &now_ms()]); }
    }
    drop(lock);
    let mut m = c.probes.flight.lock().unwrap();
    if Arc::strong_count(&gate) <= 2 { m.remove(&key); }
    out
}

fn describe(p: &Value) -> Value {
    let streams = p["streams"].as_array().cloned().unwrap_or_default();
    let of = |k: &str| streams.iter().filter(move |x| x["codec_type"] == k).cloned().collect::<Vec<Value>>();
    let put = |o: &mut Value, k: &str, v: &Value| if !v.is_null() { o[k] = v.clone(); };
    let tag = |x: &Value, k: &str, d: String| js::str_or(x["tags"].get(k)).pipe(|t| if t.is_empty() { d } else { t });
    let on = |x: &Value, k: &str| x["disposition"][k].as_i64() == Some(1);
    let audio: Vec<Value> = of("audio").iter().enumerate().map(|(i, x)| {
        let mut o = json!({ "index": i });
        put(&mut o, "codec", &x["codec_name"]);
        o["language"] = json!(tag(x, "language", "unknown".into()));
        o["title"] = json!(tag(x, "title", format!("Дорожка {}", i + 1)));
        for k in ["channels", "sample_rate", "bit_rate"] { put(&mut o, k, &x[k]); }
        o["default"] = json!(on(x, "default"));
        o
    }).collect();
    let subs: Vec<Value> = of("subtitle").iter().enumerate().map(|(i, x)| {
        let mut o = json!({ "index": i });
        put(&mut o, "codec", &x["codec_name"]);
        o["language"] = json!(tag(x, "language", "unknown".into()));
        o["title"] = json!(tag(x, "title", format!("Субтитры {}", i + 1)));
        o["default"] = json!(on(x, "default"));
        o["forced"] = json!(on(x, "forced"));
        put(&mut o, "format", &x["codec_name"]);
        o
    }).collect();
    let video = of("video").first().map(|v| {
        let dv = v["side_data_list"].as_array().into_iter().flatten().find(|d| d["side_data_type"].as_str().unwrap_or("").to_uppercase().contains("DOVI"))
            .map(|d| json!({ "profile": int(&d["dv_profile"]), "level": int(&d["dv_level"]), "compat": int(&d["dv_bl_signal_compatibility_id"]) }));
        let mut o = json!({});
        put(&mut o, "codec", &v["codec_name"]);
        for k in ["width", "height"] { put(&mut o, k, &v[k]); }
        o["bit_rate"] = json!(int(&v["bit_rate"]));
        o["color_transfer"] = v["color_transfer"].as_str().filter(|x| !x.is_empty()).map(|x| json!(x)).unwrap_or(Value::Null);
        o["dovi"] = json!(dv);
        o
    });
    let f = &p["format"];
    json!({ "success": true, "duration": js::num(js::str_or(f.get("duration")).parse().unwrap_or(0.0)), "bit_rate": int(&f["bit_rate"]), "size": int(&f["size"]), "video": video, "audio": audio, "subtitles": subs })
}
trait Pipe: Sized { fn pipe<R>(self, f: impl FnOnce(Self) -> R) -> R { f(self) } }
impl Pipe for String {}

async fn info(c: &Ctx, q: &Req, v: &Map<String, Value>, client: &str) -> Result<Value, Fail> {
    let (hash, file) = (s(v, "hash"), s(v, "fileId"));
    if let Some(v) = c.db.one("SELECT payload FROM file_info WHERE hash = ? AND file_id = ?", &[&hash, &file])?.and_then(|r| serde_json::from_str(r["payload"].as_str()?).ok()) { return Ok(v); }
    // Гость держит адрес TorrServer у себя и присылает его с запросом
    let ts = v.get("torrserver").map(|u| js::string(u).trim_end_matches('/').to_string()).or_else(|| clients::get(c, client).map(|d| js::str_or(d["torrentServer"].get("url")))).filter(|u| !u.is_empty()).ok_or_else(|| Fail::new(400, "TorrServer URL не найден"))?;
    let (url, ips) = guard::check_upstream(c, q, &format!("{ts}/play/{}/{}", js::encode(hash), js::encode(file))).await?;
    let p = probe(c, &Input { url, ips }).await.ok_or_else(|| Fail::new(500, "FFprobe не смог проанализировать файл"))?;
    let v = describe(&p);
    c.db.exec("INSERT OR REPLACE INTO file_info (hash, file_id, payload, cached_at) VALUES (?, ?, ?, ?)", &[&hash, &file, &v.to_string(), &now_ms()])?;
    Ok(v)
}
async fn get(c: Arc<Ctx>, q: Req) -> Out {
    let v = q.valid_query(&schemas::file_info())?;
    let id = q.q("clientId").filter(|x| !x.is_empty()).unwrap_or(&q.client_id);
    match info(&c, &q, &v, id).await {
        Ok(x) => Ok(Resp::json(x)),
        Err(e) if matches!(e.status, 400 | 403) => Err(Fail::body(e.status, json!({ "error": e.error }))),
        Err(e) => Err(e),
    }
}
/// Одним запросом: сведения о файле, выбранные дорожки и таймкод
async fn prepare(c: Arc<Ctx>, q: Req) -> Out {
    let v = q.valid_query(&schemas::file_info())?;
    let (hash, file) = (s(&v, "hash"), s(&v, "fileId"));
    let p = prefs::pair(&c, &q.client_id, &v)?;
    let tc = if q.q("timecode") == Some("1") { timecodes::position(&c, &q.client_id, hash, file)? } else { Value::Null };
    let (i, err) = match info(&c, &q, &v, &q.client_id).await { Ok(x) => (x, Value::Null), Err(e) => (Value::Null, json!(e.error)) };
    Ok(Resp::json(json!({ "success": true, "fileInfo": i, "fileInfoError": err, "prefs": p, "timecode": tc })))
}
pub fn routes(r: &mut Router) {
    r.wait(Method::GET, "/api/file/info", get);
    r.wait(Method::GET, "/api/playback/prepare", prepare);
}
