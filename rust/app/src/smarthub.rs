//! Smart Hub на Tizen: телевизор спрашивает карточки без клиента, поэтому
//! история подбирается по внешнему адресу, который отметил сам клиент.
use crate::ctx::Ctx;
use crate::http::{Out, Req, Resp, Router};
use crate::js::{self, now_ms};
use crate::{timecodes, tmdb, zod};
use http::Method;
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

const META: &str = "smarthub_ips";
const TTL: i64 = 60 * 86_400_000;
const MAX: usize = 20_000;
/// Smart Hub понимает только JPEG и PNG, а часть зеркал отдаёт WebP
const HOSTS: &[&str] = &["nl.imagetmdb.com", "mocha.stull.xyz", "image.tmdb.org"];

pub struct SmartHub {
    ips: Mutex<HashMap<String, (String, i64)>>,
    fetches: Mutex<HashMap<String, (i64, usize)>>,
    dirty: AtomicBool,
    /// Зеркало с JPEG, когда проверяли, нашли ли
    host: tokio::sync::Mutex<(&'static str, i64, bool)>,
}
fn prune<V>(m: &mut HashMap<String, V>, at: impl Fn(&V) -> i64) {
    if m.len() <= MAX { return; }
    let mut t: Vec<i64> = m.values().map(&at).collect();
    t.sort_unstable();
    let cut = t[t.len() - MAX];
    m.retain(|_, v| at(v) >= cut);
}
impl SmartHub {
    pub fn new(saved: Option<String>) -> SmartHub {
        let now = now_ms();
        let v: Value = saved.and_then(|t| serde_json::from_str(&t).ok()).unwrap_or(Value::Null);
        let ips = v.as_object().into_iter().flatten().filter_map(|(ip, e)| {
            let t = e["t"].as_i64().unwrap_or(0);
            (js::truthy(&e["c"]) && now - t < TTL).then(|| (ip.clone(), (js::string(&e["c"]), t)))
        }).collect();
        SmartHub { ips: Mutex::new(ips), fetches: Default::default(), dirty: AtomicBool::new(false), host: tokio::sync::Mutex::new((HOSTS[0], 0, false)) }
    }
    fn client(&self, ip: &str) -> Option<String> { self.ips.lock().unwrap().get(ip).filter(|e| now_ms() - e.1 < TTL).map(|e| e.0.clone()) }
}
/// Отметки пишутся в базу пачкой, раз в минуту
pub fn flush(c: &Ctx) {
    if !c.smarthub.dirty.swap(false, Ordering::Relaxed) { return; }
    let o: Map<String, Value> = c.smarthub.ips.lock().unwrap().iter().map(|(ip, (id, t))| (ip.clone(), json!({ "c": id, "t": t }))).collect();
    c.db.set_meta(META, &Value::Object(o).to_string());
}

async fn serves_jpeg(c: &Ctx, host: &str, path: &str) -> bool {
    let Ok(r) = c.web.get(format!("http://{host}/t/p/w92{path}")).timeout(Duration::from_secs(5)).send().await else { return false };
    let t = r.headers().get("content-type").and_then(|v| v.to_str().ok()).unwrap_or("").to_lowercase();
    r.status().is_success() && (t.starts_with("image/jpeg") || t.starts_with("image/png"))
}
async fn jpeg_host(c: &Ctx, sample: Option<String>) -> &'static str {
    let mut h = c.smarthub.host.lock().await;
    let Some(p) = sample.filter(|_| now_ms() - h.1 >= if h.2 { 3_600_000 } else { 600_000 }) else { return h.0 };
    let mut found = None;
    if crate::online() { for host in HOSTS { if serves_jpeg(c, host, &p).await { found = Some(*host); break; } } }
    if found.is_none() { eprintln!("⚠️ Smart Hub: ни одно зеркало не отдало JPEG, оставляю {}", h.0); }
    *h = (found.unwrap_or(h.0), now_ms(), found.is_some());
    h.0
}

fn is_http(v: &str) -> bool { let l = v.to_lowercase(); l.starts_with("http://") || l.starts_with("https://") }
fn tmdb_path(v: &str) -> Option<String> {
    let v = v.trim();
    if v.is_empty() { return None; }
    let p = if is_http(v) {
        let cut = v.split(['?', '#']).next().unwrap_or("");
        let at = cut.to_lowercase().find("/t/p/")? + 5;
        let rest = &cut[at..];
        rest[rest.find('/').filter(|i| *i > 0)?..].to_string()
    } else if v.starts_with('/') { v.to_string() } else { format!("/{v}") };
    zod::matches("^/[A-Za-z0-9._-]+$", &p).then_some(p)
}
fn tile(host: &str, section: &str, id: &Value, kind: &Value, title: &str, poster: &Value, sub: String) -> Option<Value> {
    let p = poster.as_str().unwrap_or("");
    let img = match tmdb_path(p) { Some(x) => format!("http://{host}/t/p/w342{x}"), None if is_http(p.trim()) => p.trim().to_string(), None => return None };
    if title.is_empty() || id.is_null() { return None; }
    let mut d = json!({ "s": section, "id": js::string(id), "media_type": if kind == "tv" { "tv" } else { "movie" }, "title": title });
    if !p.to_lowercase().starts_with("http:") && !p.to_lowercase().starts_with("https:") { d["poster"] = json!(p); }
    let mut t = json!({ "title": title, "image_ratio": "4by3", "image_url": img, "action_data": d.to_string(), "is_playable": false });
    if !sub.is_empty() { t["subtitle"] = json!(sub); }
    Some(t)
}
fn label(kind: &Value) -> &'static str { if kind == "tv" { "Сериал" } else { "Фильм" } }

fn history(c: &Ctx, host: &str, id: Option<&str>) -> Vec<Value> {
    let Some(id) = id else { return vec![] };
    let rows = c.db.all("SELECT tmdb_id, media_type, title, poster_path FROM history WHERE client_id = ? ORDER BY watched_at DESC, rowid DESC", &[&id]).unwrap_or_default();
    rows.iter().filter(|r| js::truthy(&r["tmdb_id"])).filter_map(|r| {
        let mut sub = label(&r["media_type"]).to_string();
        if let Ok(Some(x)) = timecodes::resume(c, id, r["media_type"].as_str().unwrap_or(""), &js::string(&r["tmdb_id"])) {
            let (tc, du) = (x["timecode"].as_f64().unwrap_or(0.0), x["duration"].as_f64().unwrap_or(0.0));
            if js::truthy(&x["season"]) && js::truthy(&x["episode"]) { sub = format!("Сезон {} · Серия {}", x["season"], x["episode"]); }
            else if du > 0.0 && tc > 0.0 { sub += &format!(" · просмотрено {}%", ((tc / du * 100.0).round() as i64).min(99)); }
        }
        tile(host, "history", &r["tmdb_id"], &r["media_type"], &js::str_or(r.get("title")), &r["poster_path"], sub)
    }).take(15).collect()
}

async fn preview(c: Arc<Ctx>, q: Req) -> Out {
    let ip = q.address().text();
    let client = c.smarthub.client(&ip);
    let items = match tmdb::collection(&c, "trending_week", 1).await { Ok(x) => x.items, Err(e) => { eprintln!("⚠️ Smart Hub: тренды не загрузились: {e}"); json!([]) } };
    let items = items.as_array().cloned().unwrap_or_default();
    let host = jpeg_host(&c, items.iter().find_map(|i| tmdb_path(i["poster_path"].as_str()?))).await;
    let mine = history(&c, host, client.as_deref());
    let trend: Vec<Value> = items.iter().filter_map(|i| {
        let year = js::cut(i["release_date"].as_str().unwrap_or(""), 4);
        let sub = if zod::matches("^[0-9]{4}$", &year) { format!("{} · {year}", label(&i["media_type"])) } else { label(&i["media_type"]).into() };
        tile(host, "trending_week", &i["id"], &i["media_type"], &js::str_or(i.get("title")), &i["poster_path"], sub)
    }).take(40 - mine.len()).collect();
    let n = mine.len() + trend.len();
    let mut s = vec![];
    if !mine.is_empty() { s.push(json!({ "title": "Продолжить просмотр", "position": 0, "tiles": mine })); }
    if !trend.is_empty() { s.push(json!({ "title": "В тренде на этой неделе", "position": 1, "tiles": trend })); }
    let mut f = c.smarthub.fetches.lock().unwrap();
    f.insert(ip, (now_ms(), n));
    prune(&mut f, |v| v.0);
    Ok(Resp::json(json!({ "sections": s })).set("cache-control", "no-cache"))
}
fn register(c: &Arc<Ctx>, q: &Req) -> Out {
    let ip = q.address().text();
    if !q.client_id.is_empty() {
        let mut m = c.smarthub.ips.lock().unwrap();
        m.insert(ip.clone(), (q.client_id.clone(), now_ms()));
        prune(&mut m, |v| v.1);
        c.smarthub.dirty.store(true, Ordering::Relaxed);
    }
    let f = c.smarthub.fetches.lock().unwrap().get(&ip).copied();
    Ok(Resp::json(json!({ "success": true, "ip": ip, "fetchedAt": f.map(|x| x.0), "fetchedTiles": f.map(|x| x.1).unwrap_or(0) })))
}
pub fn routes(r: &mut Router) {
    r.wait(Method::GET, "/api/smarthub/preview", preview);
    r.on(Method::POST, "/api/smarthub/register", register);
}

#[cfg(test)]
mod tests {
    use super::tmdb_path;
    #[test]
    fn poster_paths() {
        assert_eq!(tmdb_path("/a.jpg").as_deref(), Some("/a.jpg"));
        assert_eq!(tmdb_path("a.jpg").as_deref(), Some("/a.jpg"));
        assert_eq!(tmdb_path("https://x.org/t/p/w500/a.jpg?1").as_deref(), Some("/a.jpg"));
        assert_eq!(tmdb_path("https://x.org/a.jpg"), None);
        assert_eq!(tmdb_path("/a/../b"), None);
    }
}
