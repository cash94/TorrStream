//! Каталоги релизов: загрузка с зеркала, хранение в базе, готовые ответы в памяти.
use crate::ctx::Ctx;
use crate::http::{Fail, Out, Req, Resp, Router};
use crate::js::{self, format_bytes, iso, now_ms};
use crate::{access, tmdb, zod};
use bytes::Bytes;
use http::Method;
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex, OnceLock, RwLock};
use std::time::Duration;

/// Имя, файл на зеркале, подпись
pub const SOURCES: &[(&str, &str, &str)] = &[
    ("movie", "movies_id", "🎬 Фильмы"), ("tv", "tv_id", "📺 Сериалы"), ("cartoons_tv", "cartoons_tv_id", "🐼 Мультсериалы"),
    ("cartoons", "cartoons_id", "🦊 Мультфильмы"), ("anime", "anime_id", "🌸 Аниме"), ("quadhd", "4k_id", "🎞️ QuadHD (4K)"),
    ("legends", "legends_id", "🏆 Легенды"), ("kp_popular", "kp_popular_id", "🔥 Кинопоиск · Популярное"),
    ("kp_pop_movies", "kp_pop_movies_id", "🔥 Кинопоиск · Популярные фильмы"), ("kp_pop_series", "kp_pop_series_id", "🔥 Кинопоиск · Популярные сериалы"),
    ("kp_reality", "kp_reality_id", "Реалити шоу"), ("kp_top250", "kp_top250_id", "⭐ Кинопоиск · Топ 250 фильмов"),
    ("kp_top250_tv", "kp_top250_tv_id", "⭐ Кинопоиск · Топ 250 сериалов"), ("kp_family", "kp_family_id", "👨‍👩‍👧 Кинопоиск · Семейное"),
    ("kp_comics", "kp_comics_id", "🦸 Кинопоиск · Комиксы"), ("kp_love", "kp_love_id", "💗 Кинопоиск · Про любовь"),
];
const COOLDOWN: i64 = 15 * 60_000;

pub struct Entry {
    pub etag: String,
    pub updated: i64,
    pub count: i64,
    pub size: i64,
    pub body: Bytes,
    pub gzip: Bytes,
    payload: String,
    data: OnceLock<(Value, HashMap<String, usize>)>,
}
impl Entry {
    /// Разобранный каталог и номера элементов по id — только когда понадобились
    pub fn data(&self) -> &(Value, HashMap<String, usize>) {
        self.data.get_or_init(|| {
            let d: Value = serde_json::from_str(&self.payload).unwrap_or(Value::Null);
            let ids = d["items"].as_array().map(|a| a.iter().enumerate().filter_map(|(i, x)| x.get("id").map(|id| (js::string(id), i))).collect()).unwrap_or_default();
            (d, ids)
        })
    }
}
#[derive(Default)]
pub struct Catalogs {
    entries: RwLock<HashMap<String, Arc<Entry>>>,
    attempts: Mutex<HashMap<String, i64>>,
    busy: tokio::sync::Mutex<()>,
}

pub fn title(name: &str) -> &'static str { SOURCES.iter().find(|s| s.0 == name).map(|s| s.2).unwrap_or("") }
pub fn entry(c: &Ctx, name: &str) -> Option<Arc<Entry>> { c.catalogs.entries.read().unwrap().get(name).cloned() }
pub fn loaded(c: &Ctx) -> usize { c.catalogs.entries.read().unwrap().len() }
pub fn total_size(c: &Ctx) -> i64 { c.catalogs.entries.read().unwrap().values().map(|e| e.size).sum() }

fn gzip(b: &[u8]) -> Bytes {
    use std::io::Write;
    let mut e = flate2::write::GzEncoder::new(vec![], flate2::Compression::default());
    let _ = e.write_all(b);
    e.finish().unwrap_or_default().into()
}

/// Новое содержимое — в базу; то же самое — только отметка о проверке
pub fn upsert(c: &Ctx, name: &str, payload: &str, count: i64, updated: Option<i64>) -> crate::db::R<bool> {
    let (etag, now) = (js::sha1(payload.as_bytes()), now_ms());
    if c.db.exec("UPDATE catalogs SET checked_at = ? WHERE name = ? AND etag = ?", &[&now, &name, &etag])? > 0 { return Ok(false); }
    c.db.exec("INSERT INTO catalogs (name, payload, etag, item_count, size, updated_at, checked_at) VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(name) DO UPDATE SET payload = excluded.payload, etag = excluded.etag, item_count = excluded.item_count, size = excluded.size, updated_at = excluded.updated_at, checked_at = excluded.checked_at",
        &[&name, &payload, &etag, &count, &(payload.len() as i64), &updated.unwrap_or(now), &now])?;
    Ok(true)
}

fn load(c: &Ctx, name: &str) {
    let Ok(Some(mut r)) = c.db.one("SELECT * FROM catalogs WHERE name = ?", &[&name]) else { c.catalogs.entries.write().unwrap().remove(name); return };
    let Value::String(payload) = r["payload"].take() else { return };
    let count = r["item_count"].as_i64().unwrap_or(0);
    let updated = r["updated_at"].as_i64().unwrap_or(0);
    let body = Bytes::from(format!("{{\"success\":true,\"name\":{},\"displayName\":{},\"data\":{payload},\"itemsCount\":{count},\"lastModified\":{updated}}}", json!(name), json!(title(name))));
    let e = Entry { etag: format!("\"{}\"", r["etag"].as_str().unwrap_or("")), updated, count, size: r["size"].as_i64().filter(|s| *s > 0).unwrap_or(payload.len() as i64), gzip: gzip(&body), body, payload, data: OnceLock::new() };
    c.catalogs.entries.write().unwrap().insert(name.into(), Arc::new(e));
}

/// Лишние пробелы в ключах и порядковый номер каждого элемента
fn clean(v: Value) -> Value {
    match v {
        Value::Array(a) => Value::Array(a.into_iter().map(clean).collect()),
        Value::Object(mut o) => {
            let mut out = Map::new();
            if let Some(Value::Array(items)) = o.get_mut("items").map(Value::take) {
                out.insert("all_index".into(), json!(items.len()));
                out.insert("items".into(), Value::Array(items.into_iter().enumerate().map(|(i, it)| {
                    let mut x = Map::new();
                    x.insert("num_index".into(), json!(i));
                    if let Value::Object(f) = it { x.extend(f); }
                    clean(Value::Object(x))
                }).collect()));
                for (k, v) in o { if k != "items" { out.insert(k.trim().into(), clean(v)); } }
            } else {
                for (k, v) in o { out.insert(k.trim().into(), clean(v)); }
            }
            Value::Object(out)
        }
        mut x => { js::normalize(&mut x); x }
    }
}
fn prepare(raw: &[u8], cleaning: bool) -> Result<(String, i64), String> {
    let text = if raw.starts_with(&[0x1f, 0x8b]) {
        use std::io::Read;
        let mut s = vec![];
        flate2::read::GzDecoder::new(raw).read_to_end(&mut s).map_err(|e| e.to_string())?;
        s
    } else { raw.to_vec() };
    let mut d: Value = serde_json::from_slice(&text).map_err(|e| e.to_string())?;
    if cleaning { d = clean(d); } else { js::normalize(&mut d); }
    let n = d["items"].as_array().or(d.as_array()).map(|a| a.len()).unwrap_or(0);
    Ok((d.to_string(), n as i64))
}

/// Скачать один каталог; true — изменился
async fn update(c: &Arc<Ctx>, name: &'static str) -> Result<bool, String> {
    c.catalogs.attempts.lock().unwrap().insert(name.into(), now_ms());
    let file = SOURCES.iter().find(|s| s.0 == name).ok_or("Неизвестный каталог")?.1;
    let r = c.web.get(format!("https://cash94.github.io/releases/{file}.json")).timeout(Duration::from_secs(60)).send().await.map_err(|e| e.to_string())?;
    if !r.status().is_success() { return Err(format!("HTTP {}", r.status().as_u16())); }
    let raw = r.bytes().await.map_err(|e| e.to_string())?;
    let c2 = c.clone();
    tokio::task::spawn_blocking(move || {
        let (payload, n) = prepare(&raw, true)?;
        let changed = upsert(&c2, name, &payload, n, None).map_err(|e| e.to_string())?;
        if changed || entry(&c2, name).is_none() { load(&c2, name); }
        println!("✅ Каталог {name}: {n} элементов{}", if changed { "" } else { " (без изменений)" });
        Ok(changed)
    }).await.map_err(|e| e.to_string())?
}

pub struct Report { ok: Vec<&'static str>, changed: Vec<&'static str>, failed: Vec<(String, String)> }
pub async fn update_all(c: &Arc<Ctx>) -> Report {
    use futures_util::StreamExt;
    let _one = c.catalogs.busy.lock().await;
    let mut rep = Report { ok: vec![], changed: vec![], failed: vec![] };
    let jobs: Vec<_> = SOURCES.iter().map(|x| { let (c, name) = (c.clone(), x.0); async move { (name, update(&c, name).await) } }).collect();
    let mut s = futures_util::stream::iter(jobs).buffered(3);
    while let Some((name, r)) = s.next().await {
        match r {
            Ok(ch) => { rep.ok.push(name); if ch { rep.changed.push(name); } }
            Err(e) => { eprintln!("❌ Ошибка загрузки каталога {name}: {e}"); rep.failed.push((name.into(), e)); }
        }
    }
    println!("📊 Результат обновления каталогов: +{} (изменилось {}), -{}", rep.ok.len(), rep.changed.len(), rep.failed.len());
    rep
}

/// Старая папка с JSON-файлами (версии до базы): перенести и убрать
fn migrate(c: &Ctx) {
    let dir = c.cfg.app_dir.join("catalog");
    let Ok(list) = std::fs::read_dir(&dir) else { return };
    let mut failed = false;
    for f in list.flatten() {
        let p = f.path();
        let name = p.file_stem().and_then(|s| s.to_str()).unwrap_or("").to_string();
        if p.extension().is_none_or(|e| e != "json") || !SOURCES.iter().any(|s| s.0 == name) { continue; }
        let at = f.metadata().ok().and_then(|m| m.modified().ok()).and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map(|d| d.as_millis() as i64);
        let r = std::fs::read(&p).map_err(|e| e.to_string()).and_then(|b| prepare(&b, false)).and_then(|(t, n)| upsert(c, &name, &t, n, at).map_err(|e| e.to_string()));
        if let Err(e) = r { failed = true; eprintln!("❌ Миграция каталога {name}: {e}"); }
    }
    if !failed { let _ = std::fs::remove_dir_all(&dir); }
}

pub async fn start(c: Arc<Ctx>) {
    let c2 = c.clone();
    let _ = tokio::task::spawn_blocking(move || { migrate(&c2); for s in SOURCES { load(&c2, s.0); } }).await;
    if loaded(&c) < SOURCES.len() && crate::online() { update_all(&c).await; }
    if !crate::online() { return; }
    tmdb::startup_import(&c).await;
    tokio::time::sleep(Duration::from_secs(120)).await;
    tmdb::sync_catalog_details(&c);
    loop {
        tokio::time::sleep(Duration::from_secs(6 * 3600)).await;
        if !update_all(&c).await.changed.is_empty() { tmdb::sync_catalog_details(&c); }
    }
}

fn info(name: &str, e: &Entry) -> Value {
    json!({ "size": e.size, "sizeFormatted": format_bytes(e.size as f64), "lastModified": e.updated, "lastModifiedISO": iso(e.updated), "itemCount": e.count, "name": name })
}
fn list(c: &Arc<Ctx>, _: &Req) -> Out {
    let all: Vec<Value> = SOURCES.iter().filter_map(|s| entry(c, s.0).map(|e| { let i = info(s.0, &e); json!({
        "id": s.0, "name": s.2, "file": format!("{}.json", s.0), "size": i["size"], "sizeFormatted": i["sizeFormatted"], "lastModified": i["lastModified"], "lastModifiedISO": i["lastModifiedISO"]
    }) })).collect();
    Ok(Resp::json(json!({ "success": true, "catalogs": all })))
}
fn status(c: &Arc<Ctx>, _: &Req) -> Out {
    let (mut have, mut miss) = (vec![], vec![]);
    for s in SOURCES {
        match entry(c, s.0) {
            Some(e) => { let i = info(s.0, &e); have.push(json!({ "name": s.0, "displayName": s.2, "size": i["size"], "sizeFormatted": i["sizeFormatted"], "lastModified": i["lastModified"], "lastModifiedISO": i["lastModifiedISO"], "itemCount": i["itemCount"] })); }
            None => miss.push(json!({ "name": s.0, "displayName": s.2 })),
        }
    }
    Ok(Resp::json(json!({ "success": true, "loaded": have, "missing": miss, "totalLoaded": have.len(), "totalMissing": miss.len() })))
}
fn known(q: &Req) -> Result<&'static str, Fail> {
    let schema = vec![("name", zod::re(50, "^[a-z0-9_]+$", "/^[a-z0-9_]+$/"))];
    zod::parse(&schema, &json!({ "name": q.param("name") })).map_err(|b| Fail::body(400, b))?;
    SOURCES.iter().find(|s| s.0 == q.param("name")).map(|s| s.0).ok_or_else(|| Fail::new(404, "Каталог не найден"))
}
fn found(c: &Ctx, q: &Req) -> Result<Arc<Entry>, Fail> { entry(c, known(q)?).ok_or_else(|| Fail::new(404, "Файл каталога не найден")) }

fn one(c: &Arc<Ctx>, q: &Req) -> Out {
    let e = found(c, q)?;
    let zip = q.header("accept-encoding").split(',').any(|x| x.split(';').next().unwrap_or("").trim() == "gzip");
    let mut r = Resp::raw(200, "application/json; charset=utf-8", if zip { e.gzip.clone() } else { e.body.clone() });
    r.put("etag", &e.etag);
    r.put("last-modified", &chrono::DateTime::from_timestamp_millis(e.updated).unwrap_or_default().format("%a, %d %b %Y %H:%M:%S GMT").to_string());
    r.put("cache-control", "no-cache");
    if zip { r.put("content-encoding", "gzip"); }
    Ok(r)
}
/// parseInt(x, 10) || d
fn int(q: &Req, k: &str, d: i64) -> i64 {
    let s = js::str_or(q.query.get(k));
    let s = s.trim();
    let end = s.char_indices().find(|(i, ch)| !(ch.is_ascii_digit() || (*i == 0 && (*ch == '-' || *ch == '+')))).map(|x| x.0).unwrap_or(s.len());
    s[..end].parse().ok().filter(|n| *n != 0).unwrap_or(d)
}
fn items(c: &Arc<Ctx>, q: &Req) -> Out {
    let e = found(c, q)?;
    let empty = vec![];
    let all = e.data().0["items"].as_array().unwrap_or(&empty);
    let from = int(q, "from", 0).max(0) as usize;
    let limit = int(q, "limit", 50).clamp(1, 500) as usize;
    let total = e.data().0["all_index"].as_u64().filter(|n| *n > 0).unwrap_or(all.len() as u64);
    let part: Vec<Value> = all.iter().skip(from).take(limit).enumerate().map(|(i, x)| {
        let mut x = x.clone();
        if x.get("num_index").is_none() && x.is_object() { x["num_index"] = json!(from + i); }
        x
    }).collect();
    let n = part.len();
    Ok(Resp::json(json!({ "success": true, "items": part, "pagination": { "from": from, "limit": limit, "returned": n, "total": total, "hasMore": ((from + n) as u64) < total } })))
}
fn item(c: &Arc<Ctx>, q: &Req) -> Out {
    let e = found(c, q)?;
    let (d, ids) = e.data();
    let i = ids.get(q.param("id")).ok_or_else(|| Fail::new(404, "Элемент не найден"))?;
    Ok(Resp::json(json!({ "success": true, "item": d["items"][*i] })))
}
fn cache_in_background(c: &Arc<Ctx>, names: Vec<&'static str>) {
    let c = c.clone();
    tokio::spawn(async move { for n in names { if let Some(e) = entry(&c, n) { tmdb::cache_catalog(&c, n, &e.data().0).await; } } tmdb::sync_catalog_details(&c); });
}
async fn refresh(c: Arc<Ctx>, q: Req) -> Out {
    let name = known(&q)?;
    let force = (q.q("force") == Some("1") || q.body.get("force") == Some(&Value::Bool(true))) && access::session(&c, &q).is_some_and(|s| s.role == "admin");
    let since = now_ms() - c.catalogs.attempts.lock().unwrap().get(name).copied().unwrap_or(0);
    if !force && since < COOLDOWN {
        return Ok(Resp::json(json!({ "success": true, "changed": false, "skipped": true, "retryInSec": (COOLDOWN - since + 999) / 1000, "message": format!("Каталог {name} недавно проверялся") })));
    }
    let changed = update(&c, name).await.map_err(|e| Fail::new(500, e))?;
    if changed { cache_in_background(&c, vec![name]); }
    Ok(Resp::json(json!({ "success": true, "changed": changed, "message": format!("Каталог {name} успешно обновлен") })))
}
async fn refresh_all(c: Arc<Ctx>, _: Req) -> Out {
    let r = update_all(&c).await;
    cache_in_background(&c, r.changed.clone());
    Ok(Resp::json(json!({
        "success": true, "results": { "success": r.ok, "failed": r.failed.iter().map(|(n, e)| json!({ "name": n, "error": e })).collect::<Vec<_>>(), "changed": r.changed },
        "tmdbCache": { "background": true, "catalogs": r.changed }
    })))
}
/// id всех фильмов и сериалов каталогов — для докачки деталей
pub fn all_ids(c: &Ctx) -> Vec<(String, String)> {
    let mut seen = HashSet::new();
    let mut out = vec![];
    for s in SOURCES {
        let Some(e) = entry(c, s.0) else { continue };
        for it in e.data().0["items"].as_array().into_iter().flatten() {
            if let Some(k) = tmdb::item_key(s.0, it) { if seen.insert(k.clone()) { out.push(k); } }
        }
    }
    out
}

pub fn routes(r: &mut Router) {
    r.on(Method::GET, "/api/catalogs", list);
    r.on(Method::GET, "/api/catalogs/status", status);
    r.wait_admin(Method::POST, "/api/catalogs/update-all", refresh_all);
    r.on(Method::GET, "/api/catalog/:name", one);
    r.on(Method::GET, "/api/catalog/:name/items", items);
    r.on(Method::GET, "/api/catalog/:name/item/:id", item);
    r.wait(Method::POST, "/api/catalog/:name/update", refresh);
}
