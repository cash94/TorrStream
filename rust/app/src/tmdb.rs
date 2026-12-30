//! TMDB: карточки, детали, поиск, подборки — с кэшем в базе и в памяти.
use crate::api_proxy::get as ask;
use crate::ctx::Ctx;
use crate::http::{Fail, Out, Req, Resp, Router};
use crate::js::{self, now_ms, truthy};
use crate::lru::Lru;
use crate::{catalogs, db, schemas, zod};
use futures_util::{stream, StreamExt};
use http::Method;
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};
use std::time::Duration;

const DAY: i64 = 86_400_000;
const BASIC_URL: &str = "https://cash94.github.io/msx/cache/tmdbCache.json";
/// Подборки главной: адрес TMDB, фильтры, тип
const PRESETS: &[(&str, &str, &str, &str)] = &[
    ("trending_week", "trending/all/week", "", ""),
    ("pop_streaming", "discover/movie", "with_watch_monetization_types=flatrate&watch_region=RU&sort_by=popularity.desc", "movie"),
    ("pop_ontv", "tv/on_the_air", "", "tv"),
    ("pop_rent", "discover/movie", "with_watch_monetization_types=rent&watch_region=RU&sort_by=popularity.desc", "movie"),
    ("pop_theatres", "movie/now_playing", "region=RU", "movie"), ("top_movies", "movie/top_rated", "", "movie"), ("top_tv", "tv/top_rated", "", "tv"),
    ("popular_movies", "movie/popular", "", "movie"), ("popular_tv", "tv/popular", "", "tv"),
];

pub struct Tmdb {
    basic: Lru<Arc<Value>>, details: Lru<Arc<str>>, logos: Lru<Value>, home: Lru<Value>, discover: Lru<Value>, person: Lru<Arc<str>>, parts: Lru<Value>,
    flight: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>, sync: Mutex<Option<Value>>, archive: tokio::sync::Mutex<()>,
}
impl Default for Tmdb {
    fn default() -> Self { Tmdb { basic: Lru::new(500), details: Lru::new(500), logos: Lru::new(5000), home: Lru::new(200), discover: Lru::new(300), person: Lru::new(500), parts: Lru::new(500), flight: Default::default(), sync: Default::default(), archive: Default::default() } }
}

// ---- преобразования ответа ----
type Obj = Map<String, Value>;
/// Поле есть — копируем; нет — в JSON его не будет, как с undefined
fn put(o: &mut Obj, k: &str, v: Option<&Value>) { match v { Some(v) => { o.insert(k.into(), v.clone()); } None => { o.shift_remove(k); } } }
fn take(v: &Value, keys: &[(&str, &str)]) -> Value { let mut o = Obj::new(); for (to, from) in keys { put(&mut o, to, v.get(*from)); } Value::Object(o) }
fn same(v: &Value, keys: &[&str]) -> Value { take(v, &keys.iter().map(|k| (*k, *k)).collect::<Vec<_>>()) }
fn each(v: Option<&Value>, max: usize, f: impl Fn(&Value) -> Value) -> Option<Value> { v?.as_array().map(|a| Value::Array(a.iter().take(max).map(f).collect())) }
fn or(v: &Value, keys: &[&str], d: Value) -> Value { keys.iter().filter_map(|k| v.get(*k)).find(|x| truthy(x)).cloned().unwrap_or(d) }
fn rating(v: &Value) -> Value { v.get("vote_average").filter(|x| x.is_number()).cloned().unwrap_or(Value::Null) }
fn genres(v: &Value) -> Value { each(v.get("genre_ids"), 4, |x| x.clone()).unwrap_or(json!([])) }

pub fn pick_logo(logos: Option<&Value>) -> Value {
    let Some(a) = logos.and_then(|l| l.as_array()) else { return Value::Null };
    for lang in ["ru", "en", ""] {
        let mut l: Vec<&Value> = a.iter().filter(|x| truthy(&x["file_path"]) && x["iso_639_1"].as_str().unwrap_or("") == lang).collect();
        let svg = |x: &Value| x["file_path"].as_str().unwrap_or("").to_lowercase().ends_with(".svg");
        let n = |x: &Value, k: &str| x[k].as_f64().unwrap_or(0.0);
        l.sort_by(|a, b| svg(a).cmp(&svg(b)).then(n(b, "vote_average").total_cmp(&n(a, "vote_average"))).then(n(b, "width").total_cmp(&n(a, "width"))));
        if let Some(x) = l.first() { return json!({ "file_path": x["file_path"], "aspect_ratio": or(x, &["aspect_ratio"], Value::Null), "lang": lang }); }
    }
    Value::Null
}
pub fn pick_certification(d: &Value, tv: bool) -> Value {
    let Some(a) = d[if tv { "content_ratings" } else { "release_dates" }]["results"].as_array() else { return Value::Null };
    for country in ["RU", "US"] {
        let Some(e) = a.iter().find(|r| r["iso_3166_1"] == country) else { continue };
        let v = if tv { js::str_or(e.get("rating")) } else {
            e["release_dates"].as_array().into_iter().flatten().map(|d| js::str_or(d.get("certification"))).find(|s| !s.trim().is_empty()).unwrap_or_default()
        };
        if !v.trim().is_empty() { return json!({ "country": country, "value": v.trim() }); }
    }
    Value::Null
}
fn format_item(d: &Value, kind: &str, id: &str) -> Value {
    let tv = kind == "tv";
    let mut o = Obj::new();
    put(&mut o, "id", d.get("id"));
    o.insert("type".into(), json!(kind));
    for (k, from) in [("title", if tv { "name" } else { "title" }), ("original_title", if tv { "original_name" } else { "original_title" }), ("overview", "overview"), ("poster_path", "poster_path"),
        ("backdrop_path", "backdrop_path"), ("vote_average", "vote_average"), ("vote_count", "vote_count"), ("popularity", "popularity"), ("release_date", if tv { "first_air_date" } else { "release_date" })] { put(&mut o, k, d.get(from)); }
    for (k, on) in [("runtime", !tv), ("number_of_seasons", tv), ("number_of_episodes", tv)] { if on { put(&mut o, k, d.get(k)); } else { o.insert(k.into(), Value::Null); } }
    put(&mut o, "status", d.get("status"));
    for (k, f) in [("genres", &["id", "name"][..]), ("production_companies", &["id", "name", "logo_path"][..]), ("production_countries", &["iso_3166_1", "name"][..]), ("spoken_languages", &["iso_639_1", "name"][..])] {
        put(&mut o, k, each(d.get(k), usize::MAX, |x| same(x, f)).as_ref());
    }
    o.insert("imdb_id".into(), or(d, &["imdb_id"], Value::Null));
    o.insert("links".into(), Value::Object(["details", "credits", "videos", "images", "similar", "recommendations"].iter().map(|k| (k.to_string(), json!(format!("/api/tmdb/{k}?id={id}&type={kind}")))).collect()));
    Value::Object(o)
}
fn enrich(d: &Value, kind: &str) -> Value {
    let tv = kind == "tv";
    let mut o = d.as_object().cloned().unwrap_or_default();
    o.insert("type".into(), json!(kind));
    o.insert("logo".into(), pick_logo(d["images"].get("logos")));
    o.insert("certification".into(), pick_certification(d, tv));
    o.shift_remove("release_dates");
    o.shift_remove("content_ratings");
    if tv { for (k, f) in [("title", "name"), ("original_title", "original_name"), ("release_date", "first_air_date")] { put(&mut o, k, d.get(f)); } }
    put(&mut o, "seasons", if tv { each(d.get("seasons"), usize::MAX, |s| same(s, &["id", "season_number", "episode_count", "air_date", "poster_path", "name", "overview"])) } else { None }.as_ref());
    put(&mut o, "cast", each(d["credits"].get("cast"), 20, |p| same(p, &["id", "name", "character", "profile_path", "order"])).as_ref());
    let crew = |jobs: &[&str], keys: &[&str]| d["credits"]["crew"].as_array().map(|a| Value::Array(a.iter().filter(|p| jobs.contains(&p["job"].as_str().unwrap_or(""))).map(|p| same(p, keys)).collect()));
    let mut c = Obj::new();
    put(&mut c, "directors", crew(&["Director"], &["id", "name", "profile_path"]).as_ref());
    put(&mut c, "writers", crew(&["Writer", "Screenplay"], &["id", "name", "job", "profile_path"]).as_ref());
    o.insert("crew".into(), Value::Object(c));
    let videos = d["videos"]["results"].as_array().map(|a| Value::Array(a.iter().filter(|v| v["site"] == "YouTube").map(|v| same(v, &["key", "name", "type", "official"])).collect()));
    put(&mut o, "videos", videos.as_ref());
    let mut im = Obj::new();
    put(&mut im, "posters", each(d["images"].get("posters"), 10, |x| same(x, &["file_path", "width", "height", "iso_639_1"])).as_ref());
    put(&mut im, "backdrops", each(d["images"].get("backdrops"), 10, |x| same(x, &["file_path", "width", "height"])).as_ref());
    o.insert("images".into(), Value::Object(im));
    let like = [("id", "id"), ("title", if tv { "name" } else { "title" }), ("poster_path", "poster_path"), ("release_date", if tv { "first_air_date" } else { "release_date" }), ("vote_average", "vote_average")];
    for k in ["similar", "recommendations"] { put(&mut o, k, each(d[k].get("results"), 12, |x| take(x, &like)).as_ref()); }
    Value::Object(o)
}
/// Карточка подборки; без постера — None
fn card(raw: &Value, kind: &str) -> Option<Value> {
    if !truthy(&raw["poster_path"]) { return None; }
    let mut o = Obj::new();
    put(&mut o, "id", raw.get("id"));
    o.insert("media_type".into(), json!(kind));
    for (k, v) in [("title", or(raw, &["title", "name"], json!(""))), ("poster_path", raw["poster_path"].clone()), ("vote_average", rating(raw)), ("release_date", or(raw, &["release_date", "first_air_date"], Value::Null)),
        ("backdrop_path", or(raw, &["backdrop_path"], Value::Null)), ("overview", or(raw, &["overview"], json!("")))] { o.insert(k.into(), v); }
    Some(Value::Object(o))
}

// ---- кэш в базе ----
fn basic_get(c: &Ctx, kind: &str, id: &str) -> Option<Arc<Value>> {
    let k = format!("{kind}_{id}");
    if let Some((v, _)) = c.tmdb.basic.get(&k) { return Some(v); }
    let r = c.db.one("SELECT payload, cached_at FROM tmdb_basic WHERE media_type = ? AND tmdb_id = ?", &[&kind, &id]).ok()??;
    if now_ms() - r["cached_at"].as_i64().unwrap_or(0) >= 7 * DAY { return None; }
    let v = Arc::new(serde_json::from_str::<Value>(r["payload"].as_str()?).ok()?);
    c.tmdb.basic.set(&k, v.clone());
    Some(v)
}
fn basic_set(c: &Ctx, kind: &str, id: &str, v: &Value) {
    c.tmdb.basic.set(&format!("{kind}_{id}"), Arc::new(v.clone()));
    if let Err(e) = c.db.exec("INSERT OR REPLACE INTO tmdb_basic (media_type, tmdb_id, payload, cached_at) VALUES (?, ?, ?, ?)", &[&kind, &id, &v.to_string(), &now_ms()]) { eprintln!("Ошибка сохранения кэша TMDB {kind}_{id}: {e}"); }
}
fn details_get(c: &Ctx, kind: &str, id: &str) -> Option<(Arc<str>, i64)> {
    let k = format!("{kind}_{id}");
    if let Some(e) = c.tmdb.details.get(&k) { return Some(e); }
    let r = c.db.one("SELECT payload, cached_at FROM tmdb_details WHERE media_type = ? AND tmdb_id = ?", &[&kind, &id]).ok()??;
    let (p, at): (Arc<str>, i64) = (r["payload"].as_str()?.into(), r["cached_at"].as_i64().unwrap_or(0));
    c.tmdb.details.set_at(&k, p.clone(), at);
    Some((p, at))
}
fn details_set(c: &Ctx, kind: &str, id: &str, payload: String) {
    if let Err(e) = c.db.exec("INSERT OR REPLACE INTO tmdb_details (media_type, tmdb_id, payload, cached_at) VALUES (?, ?, ?, ?)", &[&kind, &id, &payload, &now_ms()]) { eprintln!("Ошибка сохранения деталей TMDB {kind}_{id}: {e}"); }
    c.tmdb.details.set(&format!("{kind}_{id}"), payload.into());
}
/// Детали из TMDB в кэш; None — в TMDB такого нет. Одинаковые запросы ждут первый
async fn fetch_details(c: &Arc<Ctx>, kind: &str, id: &str) -> Result<Option<Arc<str>>, String> {
    let key = format!("{kind}_{id}");
    let lock = c.tmdb.flight.lock().unwrap().entry(key.clone()).or_default().clone();
    let started = now_ms();
    let r = async {
        let _g = lock.lock().await;
        if let Some((p, at)) = c.tmdb.details.get(&key) { if at >= started { return Ok(Some(p)); } }
        let more = if kind == "tv" { "content_ratings" } else { "release_dates" };
        let g = ask(c, &format!("{kind}/{id}?language=ru-RU&append_to_response=credits,videos,images,similar,recommendations,{more}&include_image_language=ru,en,null")).await?;
        if g.status == 404 { return Ok(None); }
        if !g.ok() { return Err(format!("HTTP {}", g.status)); }
        details_set(c, kind, id, enrich(&g.json().await?, kind).to_string());
        Ok(c.tmdb.details.get(&key).map(|e| e.0))
    }.await;
    let mut m = c.tmdb.flight.lock().unwrap();
    if m.get(&key).is_some_and(|l| Arc::strong_count(l) <= 2) { m.remove(&key); }
    r
}
async fn logo(c: &Arc<Ctx>, kind: &str, id: &str) -> Result<Value, String> {
    let k = format!("{kind}_{id}");
    if let Some((v, at)) = c.tmdb.logos.get(&k) { if now_ms() - at < if v.is_null() { DAY } else { 7 * DAY } { return Ok(v); } }
    let g = ask(c, &format!("{kind}/{id}/images?include_image_language=ru,en,null")).await?;
    let v = if g.status == 404 { Value::Null } else if !g.ok() { return Err(format!("HTTP {}", g.status)); } else { pick_logo(g.json().await?.get("logos")) };
    c.tmdb.logos.set(&k, v.clone());
    Ok(v)
}
async fn certification(c: &Arc<Ctx>, kind: &str, id: &str) -> Result<Value, String> {
    let part = if kind == "tv" { "content_ratings" } else { "release_dates" };
    let g = ask(c, &format!("{kind}/{id}/{part}")).await?;
    if g.status == 404 { return Ok(Value::Null); }
    if !g.ok() { return Err(format!("HTTP {}", g.status)); }
    Ok(pick_certification(&json!({ part: g.json().await? }), kind == "tv"))
}

// ---- маршруты ----
fn s<'a>(v: &'a Obj, k: &str) -> &'a str { v.get(k).and_then(|x| x.as_str()).unwrap_or("") }
fn upstream(e: String) -> Fail { Fail::body(500, json!({ "error": "Ошибка при запросе к TMDB", "details": e })) }
fn gateway(e: String) -> Fail { Fail::body(502, json!({ "success": false, "error": "Ошибка при запросе к TMDB", "details": e })) }
fn not_found(t: &str) -> Fail { Fail::body(404, json!({ "error": t })) }

fn search_path(kind: &str, query: &str, year: &str) -> String {
    let y = if year.is_empty() { String::new() } else if kind == "tv" { format!("&first_air_date_year={year}") } else { format!("&year={year}") };
    format!("search/{kind}?query={}&language=ru-RU{y}", js::encode(query))
}
async fn search(c: Arc<Ctx>, q: Req) -> Out {
    let v = q.valid_query(&schemas::tmdb_search())?;
    let g = ask(&c, &search_path(s(&v, "type"), s(&v, "query"), s(&v, "year"))).await.map_err(|e| Fail::new(502, e))?;
    if !g.ok() { return Err(Fail::body(if g.status == 404 { 404 } else { 502 }, json!({ "error": format!("TMDB: HTTP {}", g.status) }))); }
    Ok(Resp::json(g.json().await.map_err(|e| Fail::new(502, e))?))
}
async fn search_all(c: Arc<Ctx>, q: Req) -> Out {
    let v = q.valid_query(&schemas::tmdb_search())?;
    let one = |kind: &'static str| {
        let (c, p) = (c.clone(), search_path(kind, s(&v, "query"), s(&v, "year")));
        async move {
            let g = ask(&c, &p).await?;
            if !g.ok() { return Err(format!("HTTP {}", g.status)); }
            let d = g.json().await?;
            let tv = kind == "tv";
            Ok::<Vec<Value>, String>(d["results"].as_array().into_iter().flatten().map(|i| {
                let name = if tv { "name" } else { "title" };
                let mut o = take(i, &[("id", "id")]);
                let m = o.as_object_mut().unwrap();
                m.insert("media_type".into(), json!(kind));
                for (k, f) in [("title", name), ("name", name), ("vote_average", "vote_average"), ("vote_count", "vote_count"), ("overview", "overview"), ("poster_path", "poster_path"), ("backdrop_path", "backdrop_path")] { put(m, k, i.get(f)); }
                let d = if tv { "first_air_date" } else { "release_date" };
                put(m, d, i.get(d));
                o
            }).collect())
        }
    };
    let (m, t) = tokio::join!(one("movie"), one("tv"));
    let partial = m.is_err() || t.is_err();
    if let (Err(e), Err(_)) = (&m, &t) { return Err(Fail::body(502, json!({ "error": format!("TMDB: {e}") }))); }
    let mut all = m.unwrap_or_default();
    all.extend(t.unwrap_or_default());
    let n = |x: &Value, k: &str| x[k].as_f64().unwrap_or(0.0);
    all.sort_by(|a, b| n(b, "vote_average").total_cmp(&n(a, "vote_average")).then(n(b, "vote_count").total_cmp(&n(a, "vote_count"))));
    Ok(Resp::json(json!({ "success": true, "results": all, "partial": partial })))
}
async fn details(c: Arc<Ctx>, q: Req) -> Out {
    let v = q.valid_query(&schemas::tmdb_id())?;
    let (id, kind) = (s(&v, "id").to_string(), s(&v, "type").to_string());
    let Some((p, at)) = details_get(&c, &kind, &id) else {
        return match fetch_details(&c, &kind, &id).await.map_err(upstream)? { Some(p) => Ok(Resp::raw(200, "application/json; charset=utf-8", p.to_string())), None => Err(not_found("Контент не найден")) };
    };
    if now_ms() - at >= 7 * DAY {
        let (c, kind, id) = (c.clone(), kind.clone(), id.clone());
        tokio::spawn(async move { if let Err(e) = fetch_details(&c, &kind, &id).await { eprintln!("⚠️ Фоновое обновление деталей {kind}/{id}: {e}"); } });
    }
    // Записи старых версий — без логотипа и возраста: дополняем, но не дольше 1,5 с
    let wait = Duration::from_millis(1500);
    let (l, k) = tokio::join!(
        async { if p.contains("\"logo\":") { None } else { tokio::time::timeout(wait, logo(&c, &kind, &id)).await.ok()?.ok() } },
        async { if p.contains("\"certification\":") { None } else { tokio::time::timeout(wait, certification(&c, &kind, &id)).await.ok()?.ok() } });
    let mut body = p.to_string();
    if l.is_some() || k.is_some() {
        if let Ok(Value::Object(mut o)) = serde_json::from_str::<Value>(&p) {
            if let Some(x) = l { o.insert("logo".into(), x); }
            if let Some(x) = k { o.insert("certification".into(), x); }
            body = Value::Object(o).to_string();
            details_set(&c, &kind, &id, body.clone());
        }
    }
    Ok(Resp::raw(200, "application/json; charset=utf-8", body))
}
async fn fetch_item(c: &Arc<Ctx>, kind: &str, id: &str) -> Result<Option<Value>, String> {
    let g = ask(c, &format!("{kind}/{id}?language=ru-RU")).await?;
    if g.status == 404 { return Ok(None); }
    if !g.ok() { return Err(format!("HTTP {}", g.status)); }
    let v = format_item(&g.json().await?, kind, id);
    basic_set(c, kind, id, &v);
    Ok(Some(v))
}
async fn item(c: Arc<Ctx>, q: Req) -> Out {
    let v = q.valid_query(&schemas::tmdb_id())?;
    let (id, kind) = (s(&v, "id"), s(&v, "type"));
    if let Some(x) = basic_get(&c, kind, id) { return Ok(Resp::json((*x).clone())); }
    fetch_item(&c, kind, id).await.map_err(upstream)?.map(Resp::json).ok_or_else(|| not_found("Контент не найден"))
}
async fn items(c: Arc<Ctx>, q: Req) -> Out {
    let kind = if q.q("type") == Some("tv") { "tv" } else { "movie" };
    let mut seen = HashSet::new();
    let ids: Vec<String> = js::str_or(q.query.get("ids")).split(',').map(|x| x.trim().to_string()).filter(|x| zod::matches("^[0-9]+$", x) && seen.insert(x.clone())).take(50).collect();
    let out: Vec<Value> = stream::iter(ids).map(|id| { let c = c.clone(); async move {
        let x = match basic_get(&c, kind, &id) { Some(x) => Some((*x).clone()), None => fetch_item(&c, kind, &id).await.ok().flatten() }.unwrap_or(Value::Null);
        json!({ "id": id.parse::<f64>().map(js::num).unwrap_or(Value::Null), "poster_path": or(&x, &["poster_path"], Value::Null), "title": or(&x, &["title", "name"], Value::Null), "media_type": kind })
    } }).buffered(8).collect().await;
    Ok(Resp::json(json!({ "success": true, "items": out })))
}
async fn logo_route(c: Arc<Ctx>, q: Req) -> Out {
    let v = q.valid_query(&schemas::tmdb_id())?;
    let l = logo(&c, s(&v, "type"), s(&v, "id")).await.map_err(|e| Fail::new(502, e))?;
    Ok(Resp::json(json!({ "success": true, "logo": l })))
}
async fn season(c: Arc<Ctx>, q: Req) -> Out {
    let v = q.valid_query(&schemas::tmdb_season())?;
    let g = ask(&c, &format!("tv/{}/season/{}?language=ru-RU", s(&v, "id"), s(&v, "seasonNumber"))).await.map_err(upstream)?;
    if g.status == 404 { return Err(not_found("Сезон не найден")); }
    if !g.ok() { return Err(upstream(format!("HTTP {}", g.status))); }
    let d = g.json().await.map_err(upstream)?;
    let mut o = take(&d, &[("id", "id"), ("seasonNumber", "season_number"), ("name", "name"), ("overview", "overview"), ("posterPath", "poster_path")]);
    o["episodes"] = each(d.get("episodes"), usize::MAX, |e| take(e, &[("id", "id"), ("episodeNumber", "episode_number"), ("name", "name"), ("overview", "overview"), ("stillPath", "still_path"), ("airDate", "air_date"), ("runtime", "runtime"), ("voteAverage", "vote_average")])).unwrap_or(json!([]));
    Ok(Resp::json(o))
}
async fn seasons(c: Arc<Ctx>, q: Req) -> Out {
    let v = q.valid_query(&schemas::tmdb_id())?;
    let g = ask(&c, &format!("tv/{}?language=ru-RU", s(&v, "id"))).await.map_err(upstream)?;
    if !g.ok() { return Err(upstream(format!("HTTP {}", g.status))); }
    let d = g.json().await.map_err(upstream)?;
    let mut o = Obj::new();
    o.insert("success".into(), json!(true));
    put(&mut o, "tvId", d.get("id"));
    put(&mut o, "tvName", d.get("name"));
    o.insert("seasons".into(), each(d.get("seasons"), usize::MAX, |x| take(x, &[("id", "id"), ("seasonNumber", "season_number"), ("name", "name"), ("overview", "overview"), ("posterPath", "poster_path"), ("episodeCount", "episode_count"), ("airDate", "air_date")])).unwrap_or(json!([])));
    Ok(Resp::json(Value::Object(o)))
}
/// Свежее из памяти, иначе из TMDB; TMDB не ответил — прежнее с пометкой stale
fn cached_or<V>(old: Option<(V, i64)>, e: String) -> Result<(V, bool), Fail> { old.map(|o| (o.0, true)).ok_or_else(|| gateway(e)) }

async fn person(c: Arc<Ctx>, q: Req) -> Out {
    let v = q.valid_query(&schemas::tmdb_person())?;
    let (id, role) = (s(&v, "id"), if s(&v, "role") == "crew" { "crew" } else { "cast" });
    let key = format!("{id}:{role}");
    // Список лежит готовым текстом: разобранный занимает в памяти в несколько раз больше
    let reply = |items: &str, cached: bool, stale: bool| {
        let mut o = json!({ "success": true, "personId": id, "role": role, "cached": cached });
        if stale { o["stale"] = json!(true); }
        let head = o.to_string();
        Ok(Resp::raw(200, "application/json; charset=utf-8", format!("{},\"items\":{items}}}", &head[..head.len() - 1])))
    };
    if let Some(x) = c.tmdb.person.fresh(&key, 3 * DAY) { return reply(&x, true, false); }
    let got: Result<Value, String> = async {
        let g = ask(&c, &format!("person/{id}/combined_credits?language=ru-RU")).await?;
        if !g.ok() { return Err(format!("HTTP {}", g.status)); }
        let d = g.json().await?;
        let mut seen = HashSet::new();
        let mut list: Vec<(f64, Value)> = vec![];
        for raw in d[role].as_array().into_iter().flatten() {
            if role == "crew" && !["Director", "Creator"].contains(&raw["job"].as_str().unwrap_or("")) { continue; }
            if !truthy(&raw["id"]) { continue; }
            let kind = if raw["media_type"] == "tv" { "tv" } else { "movie" };
            // Ток-шоу, новости и «в роли себя» — не фильмография
            if raw["genre_ids"].as_array().into_iter().flatten().any(|g| [10767, 10763, 10764].contains(&g.as_i64().unwrap_or(0))) { continue; }
            let role_name = js::str_or(raw.get("character"));
            if zod::matches(r"(?i)^self\b", &role_name) { continue; }
            let Some(mut x) = card(raw, kind) else { continue };
            if !seen.insert(format!("{}_{kind}", js::string(&raw["id"]))) { continue; }
            x["genre_ids"] = genres(raw);
            let mut o = Obj::new();
            for (k, val) in x.as_object().unwrap() { o.insert(k.clone(), val.clone()); if k == "title" { o.insert("character".into(), json!(role_name)); } }
            let (avg, n) = (raw["vote_average"].as_f64().unwrap_or(0.0), raw["vote_count"].as_f64().unwrap_or(0.0));
            list.push((if avg > 0.0 && n > 0.0 { avg * (n + 1.0).ln() } else { 0.0 }, Value::Object(o)));
        }
        list.sort_by(|a, b| b.0.total_cmp(&a.0));
        Ok(Value::Array(list.into_iter().take(100).map(|x| x.1).collect()))
    }.await;
    match got {
        Ok(x) => { let x: Arc<str> = x.to_string().into(); c.tmdb.person.set(&key, x.clone()); reply(&x, false, false) }
        Err(e) => { let (x, stale) = cached_or(c.tmdb.person.get(&key), e)?; reply(&x, true, stale) }
    }
}
async fn parts(c: Arc<Ctx>, q: Req) -> Out {
    let v = q.valid_query(&schemas::tmdb_parts())?;
    let id = s(&v, "id");
    let reply = |x: &Value, cached: bool, stale: bool| {
        let mut o = json!({ "success": true, "id": id, "name": x["name"], "cached": cached });
        if stale { o["stale"] = json!(true); }
        o["items"] = x["items"].clone();
        Ok(Resp::json(o))
    };
    if let Some(x) = c.tmdb.parts.fresh(id, 3 * DAY) { return reply(&x, true, false); }
    let got: Result<Value, String> = async {
        let g = ask(&c, &format!("collection/{id}?language=ru-RU")).await?;
        if !g.ok() { return Err(format!("HTTP {}", g.status)); }
        let d = g.json().await?;
        let mut l: Vec<Value> = d["parts"].as_array().into_iter().flatten().filter(|r| truthy(&r["id"])).filter_map(|r| card(r, if r["media_type"] == "tv" { "tv" } else { "movie" })).collect();
        let date = |x: &Value| x["release_date"].as_str().unwrap_or("9999").to_string();
        l.sort_by_key(date);
        Ok(json!({ "name": or(&d, &["name"], json!("")), "items": l }))
    }.await;
    match got {
        Ok(x) => { c.tmdb.parts.set(id, x.clone()); reply(&x, false, false) }
        Err(e) => { let (x, stale) = cached_or(c.tmdb.parts.get(id), e)?; reply(&x, true, stale) }
    }
}

pub struct Collection { pub items: Value, cached: bool, stale: bool, age: i64 }
pub async fn collection(c: &Arc<Ctx>, preset: &str, page: i64) -> Result<Collection, String> {
    let (_, path, extra, kind) = PRESETS.iter().find(|p| p.0 == preset).ok_or("нет такой подборки")?;
    let key = format!("{preset}:{page}");
    let old = c.tmdb.home.get(&key);
    if let Some((x, at)) = &old { if now_ms() - at < DAY { return Ok(Collection { items: x.clone(), cached: true, stale: false, age: now_ms() - at }); } }
    let got: Result<Value, String> = async {
        let mut u = format!("{path}?language=ru-RU&page={page}");
        if !extra.is_empty() { u += &format!("&{extra}"); }
        if preset == "trending_week" { u += &format!("&_ts_day={}", now_ms() / DAY); }
        let g = ask(c, &u).await?;
        if !g.ok() { return Err(format!("HTTP {}", g.status)); }
        let d = g.json().await?;
        let mut l: Vec<Value> = d["results"].as_array().into_iter().flatten().filter(|r| r["media_type"] != "person").filter_map(|r| {
            let k = if kind.is_empty() { r["media_type"].as_str().filter(|x| !x.is_empty()).unwrap_or("movie") } else { kind };
            let mut x = card(r, k)?;
            x["genre_ids"] = genres(r);
            Some(x)
        }).take(20).collect();
        // Логотипы — сколько успеем за 4 с, остальные придут со следующим обновлением
        let deadline = tokio::time::Instant::now() + Duration::from_secs(4);
        let jobs: Vec<_> = l.iter().map(|x| {
            let (c, k, id) = (c.clone(), if x["media_type"] == "tv" { "tv" } else { "movie" }, js::string(&x["id"]));
            async move { tokio::time::timeout_at(deadline, logo(&c, k, &id)).await.ok()?.ok() }
        }).collect();
        let logos: Vec<Option<Value>> = stream::iter(jobs).buffered(8).collect().await;
        for (x, g) in l.iter_mut().zip(logos) { if let Some(g) = g { x["logo"] = g; } }
        Ok(Value::Array(l))
    }.await;
    match (got, old) {
        (Ok(x), _) => { c.tmdb.home.set(&key, x.clone()); Ok(Collection { items: x, cached: false, stale: false, age: 0 }) }
        (Err(_), Some((x, at))) => Ok(Collection { items: x, cached: true, stale: true, age: now_ms() - at }),
        (Err(e), None) => Err(e),
    }
}
async fn collection_route(c: Arc<Ctx>, q: Req) -> Out {
    let v = q.valid_query(&schemas::tmdb_collection())?;
    let page = s(&v, "page").parse::<i64>().ok().filter(|p| *p > 0).unwrap_or(1);
    let r = collection(&c, s(&v, "preset"), page).await.map_err(gateway)?;
    let mut o = json!({ "success": true, "preset": v["preset"], "cached": r.cached, "age": r.age, "items": r.items });
    if r.stale { o["stale"] = json!(true); }
    Ok(Resp::json(o))
}
/// Подборка по фильтрам: { cached, stale?, items, totalPages }
pub async fn discover(c: &Arc<Ctx>, kind: &str, filters: &[(String, String)], page: i64) -> Result<Value, String> {
    let mut f: Vec<String> = filters.iter().map(|(k, v)| format!("{k}={}", js::encode(v))).collect();
    f.sort();
    let key = format!("{kind}?{}#{page}", f.join("&"));
    let reply = |x: &Value, cached: bool, stale: bool| {
        let mut o = json!({ "cached": cached });
        if stale { o["stale"] = json!(true); }
        o["items"] = x["items"].clone();
        o["totalPages"] = x["totalPages"].clone();
        o
    };
    if let Some(x) = c.tmdb.discover.fresh(&key, DAY) { return Ok(reply(&x, true, false)); }
    let got: Result<Value, String> = async {
        let more = if f.is_empty() { String::new() } else { format!("&{}", f.join("&")) };
        let g = ask(c, &format!("discover/{kind}?language=ru-RU&page={page}{more}")).await?;
        if !g.ok() { return Err(format!("HTTP {}", g.status)); }
        let d = g.json().await?;
        let l: Vec<Value> = d["results"].as_array().into_iter().flatten().filter_map(|r| { let mut x = card(r, kind)?; x["genre_ids"] = genres(r); Some(x) }).collect();
        Ok(json!({ "items": l, "totalPages": d["total_pages"].as_i64().filter(|n| *n > 0).unwrap_or(1).min(500) }))
    }.await;
    match got {
        Ok(x) => { c.tmdb.discover.set(&key, x.clone()); Ok(reply(&x, false, false)) }
        Err(e) => c.tmdb.discover.get(&key).map(|(x, _)| reply(&x, true, true)).ok_or(e),
    }
}
async fn discover_route(c: Arc<Ctx>, q: Req) -> Out {
    let v = q.valid_query(&schemas::tmdb_discover())?;
    let page = s(&v, "page").parse::<i64>().ok().filter(|p| *p > 0).unwrap_or(1).min(500);
    let f: Vec<(String, String)> = v.iter().filter(|(k, _)| *k != "type" && *k != "page").map(|(k, x)| (k.clone(), js::string(x))).collect();
    let r = discover(&c, s(&v, "type"), &f, page).await.map_err(gateway)?;
    let mut o = json!({ "success": true });
    o.as_object_mut().unwrap().extend(r.as_object().unwrap().clone());
    Ok(Resp::json(o))
}

// ---- фоновое наполнение ----
/// Тип и id элемента каталога
pub fn item_key(catalog: &str, it: &Value) -> Option<(String, String)> {
    if !truthy(it.get("id")?) { return None; }
    let d = if catalog.contains("tv") || catalog.contains("series") { "tv" } else { "movie" };
    Some((it["media_type"].as_str().filter(|t| matches!(*t, "tv" | "movie")).unwrap_or(d).into(), js::string(&it["id"])))
}
pub async fn cache_catalog(c: &Arc<Ctx>, name: &str, data: &Value) {
    let mut known: HashSet<String> = HashSet::new();
    let old = now_ms() - 7 * DAY;
    for r in c.db.all("SELECT media_type, tmdb_id FROM tmdb_basic WHERE cached_at > ?", &[&old]).unwrap_or_default() { known.insert(format!("{}_{}", js::string(&r["media_type"]), js::string(&r["tmdb_id"]))); }
    let todo: Vec<(String, String)> = data["items"].as_array().into_iter().flatten().filter_map(|i| item_key(name, i)).filter(|(k, id)| !known.contains(&format!("{k}_{id}"))).collect();
    println!("🔄 Кэширование {} элементов для {name}", todo.len());
    for part in todo.chunks(10) {
        futures_util::future::join_all(part.iter().map(|(k, id)| fetch_item(c, k, id))).await;
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
}
pub fn sync_catalog_details(c: &Arc<Ctx>) { if c.db.count("SELECT COUNT(*) FROM tmdb_details", &[]) > 0 { sync_details(c, false, false); } }
/// Докачать детали: недостающие, а с refresh — и старше недели
fn sync_details(c: &Arc<Ctx>, all: bool, refresh: bool) {
    {
        let mut st = c.tmdb.sync.lock().unwrap();
        if st.as_ref().is_some_and(|x| x["running"] == true) { return; }
        *st = Some(json!({ "running": true, "scope": if all { "all" } else { "catalogs" }, "refresh": refresh, "startedAt": now_ms(), "finishedAt": null, "total": 0, "planned": 0, "done": 0, "added": 0, "updated": 0, "missing": 0, "failed": 0, "error": null }));
    }
    let c = c.clone();
    tokio::spawn(async move {
        let set = |k: &str, v: Value| if let Some(s) = c.tmdb.sync.lock().unwrap().as_mut() { s[k] = v; };
        let bump = |k: &str| if let Some(s) = c.tmdb.sync.lock().unwrap().as_mut() { s[k] = json!(s[k].as_i64().unwrap_or(0) + 1); };
        let mut list = catalogs::all_ids(&c);
        if all {
            let mut seen: HashSet<_> = list.iter().cloned().collect();
            for r in c.db.all("SELECT media_type, tmdb_id FROM tmdb_basic", &[]).unwrap_or_default() {
                let k = (if r["media_type"] == "tv" { "tv" } else { "movie" }.to_string(), js::string(&r["tmdb_id"]));
                if seen.insert(k.clone()) { list.push(k); }
            }
        }
        set("total", json!(list.len()));
        let ages: HashMap<(String, String), i64> = c.db.all("SELECT media_type, tmdb_id, cached_at FROM tmdb_details", &[]).unwrap_or_default().iter()
            .map(|r| ((js::string(&r["media_type"]), js::string(&r["tmdb_id"])), r["cached_at"].as_i64().unwrap_or(0))).collect();
        let todo: Vec<((String, String), bool)> = list.into_iter().filter_map(|k| match ages.get(&k) { None => Some((k, true)), Some(at) if refresh && now_ms() - at >= 7 * DAY => Some((k, false)), _ => None }).collect();
        set("planned", json!(todo.len()));
        stream::iter(todo).for_each_concurrent(4, |((k, id), new)| { let (c, bump) = (&c, &bump); async move {
            match fetch_details(c, &k, &id).await { Ok(None) => bump("missing"), Ok(_) => bump(if new { "added" } else { "updated" }), Err(_) => bump("failed") }
            bump("done");
            tokio::time::sleep(Duration::from_millis(150)).await;
        } }).await;
        set("running", json!(false));
        set("finishedAt", json!(now_ms()));
    });
}
fn sync_state(c: &Ctx) -> Value { c.tmdb.sync.lock().unwrap().clone().unwrap_or_else(|| json!({ "running": false, "never": true })) }
fn sync_start(c: &Arc<Ctx>, q: &Req) -> Out {
    sync_details(c, q.q("scope") == Some("all"), matches!(q.q("refresh"), Some("1" | "true")));
    Ok(Resp::json(json!({ "success": true, "started": true, "state": sync_state(c) })))
}
fn sync_get(c: &Arc<Ctx>, _: &Req) -> Out { Ok(Resp::json(json!({ "success": true, "state": sync_state(c) }))) }

/// Архив карточек с зеркала — в базу. Скачиваем, только если таблица пуста или force
async fn import(c: &Arc<Ctx>, details: bool, urls: Vec<String>, force: bool) -> Result<(), String> {
    let table = if details { "tmdb_details" } else { "tmdb_basic" };
    let name = if details { "tmdbCacheDetails" } else { "tmdbCache" };
    if c.db.count(&format!("SELECT COUNT(*) FROM {table}"), &[]) > 0 && !force { return Ok(()); }
    let _one = c.tmdb.archive.lock().await;
    let file = c.cfg.app_dir.join(format!("{name}.zip"));
    let mut last = String::from("нет адреса архива");
    for u in urls {
        let r: Result<(), String> = async {
            use tokio::io::AsyncWriteExt;
            let r = c.web.get(&u).send().await.map_err(|_| "сеть недоступна".to_string())?;
            if !r.status().is_success() { return Err(format!("Ошибка HTTP {}", r.status().as_u16())); }
            let head = |k| r.headers().get(k).and_then(|v| v.to_str().ok()).map(String::from);
            let meta = json!({ "url": u, "etag": head("etag"), "lastModified": head("last-modified"), "checkedAt": now_ms() });
            let mut f = tokio::fs::File::create(&file).await.map_err(|e| e.to_string())?;
            let mut s = r.bytes_stream();
            while let Some(b) = tokio::time::timeout(Duration::from_secs(60), s.next()).await.map_err(|_| "Таймаут загрузки (нет данных 60 с)".to_string())? { f.write_all(&b.map_err(|_| "обрыв загрузки".to_string())?).await.map_err(|e| e.to_string())?; }
            f.flush().await.map_err(|e| e.to_string())?;
            drop(f);
            let (c2, p) = (c.clone(), file.clone());
            let n = tokio::task::spawn_blocking(move || read_archive(&c2, &p, details)).await.map_err(|e| e.to_string())??;
            if details { c.tmdb.details.clear(); } else { c.tmdb.basic.clear(); }
            c.db.set_meta(&format!("archive:{name}"), &meta.to_string());
            println!("✅ {name}: в БД записано {n} записей");
            Ok(())
        }.await;
        let _ = tokio::fs::remove_file(&file).await;
        match r { Ok(()) => return Ok(()), Err(e) => last = e }
    }
    Err(last)
}
fn read_archive(c: &Ctx, path: &std::path::Path, details: bool) -> Result<usize, String> {
    use std::io::Read;
    let mut z = zip::ZipArchive::new(std::fs::File::open(path).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
    let table = if details { "tmdb_details" } else { "tmdb_basic" };
    let sql = format!("INSERT OR REPLACE INTO {table} (media_type, tmdb_id, payload, cached_at) VALUES (?, ?, ?, ?)");
    let (mut total, mut batch): (usize, Vec<(String, String, String, i64)>) = (0, vec![]);
    let flush = |b: &mut Vec<(String, String, String, i64)>| -> Result<usize, String> {
        let n = b.len();
        c.db.tx(|t| { for r in b.iter() { db::exec(t, &sql, &[&r.0, &r.1, &r.2, &r.3])?; } Ok(()) }).map_err(|e| e.to_string())?;
        b.clear();
        Ok(n)
    };
    for i in 0..z.len() {
        let mut f = z.by_index(i).map_err(|e| e.to_string())?;
        let base = f.name().rsplit('/').next().unwrap_or("").strip_suffix(".json").unwrap_or("").to_string();
        let Some((kind, id)) = base.split_once('_').filter(|_| zod::matches("^(movie|tv)_[0-9]+$", &base)) else { continue };
        let mut text = String::new();
        // Запись архива больше 16 МБ — не карточка фильма
        if f.by_ref().take(16 << 20).read_to_string(&mut text).is_err() { continue; }
        let Ok(mut v) = serde_json::from_str::<Value>(&text) else { continue };
        js::normalize(&mut v);
        let at = if details { now_ms() } else { v["timestamp"].as_i64().unwrap_or(0) };
        let v = if details { v } else { v.get("data").cloned().unwrap_or(v) };
        batch.push((kind.into(), id.into(), v.to_string(), at));
        if batch.len() >= 500 { total += flush(&mut batch)?; }
    }
    Ok(total + flush(&mut batch)?)
}
pub async fn startup_import(c: &Arc<Ctx>) {
    let force = crate::config::var("TMDB_CACHE_REFRESH").as_deref() == Some("1");
    if let Err(e) = import(c, false, vec![BASIC_URL.into()], force).await { eprintln!("❌ Фоновое обновление TMDB кэша не удалось: {e}"); }
    if let Err(e) = import(c, true, c.api.details_urls(), force).await { eprintln!("❌ Фоновое обновление TMDB деталей не удалось: {e}"); }
}
fn refresh_archives(c: &Arc<Ctx>, _: &Req) -> Out {
    let c = c.clone();
    tokio::spawn(async move {
        if let Err(e) = import(&c, false, vec![BASIC_URL.into()], true).await { eprintln!("❌ Обновление TMDB кэша: {e}"); }
        if let Err(e) = import(&c, true, c.api.details_urls(), true).await { eprintln!("❌ Обновление TMDB деталей: {e}"); }
    });
    Ok(Resp::json(json!({ "success": true, "started": true })))
}
async fn export(c: Arc<Ctx>, _: Req) -> Out {
    let path = c.cfg.app_dir.join(format!("tmdbCacheDetails.export-{}-{}.zip", std::process::id(), now_ms()));
    let (c2, p) = (c.clone(), path.clone());
    let made = tokio::task::spawn_blocking(move || -> Result<usize, String> {
        use std::io::Write;
        let mut z = zip::ZipWriter::new(std::fs::File::create(&p).map_err(|e| e.to_string())?);
        let ids = c2.db.all("SELECT media_type, tmdb_id FROM tmdb_details", &[]).map_err(|e| e.to_string())?;
        for r in &ids {
            let (k, id) = (js::string(&r["media_type"]), js::string(&r["tmdb_id"]));
            let Some(x) = c2.db.one("SELECT payload FROM tmdb_details WHERE media_type = ? AND tmdb_id = ?", &[&k, &id]).map_err(|e| e.to_string())? else { continue };
            z.start_file(format!("{k}_{id}.json"), zip::write::SimpleFileOptions::default()).map_err(|e| e.to_string())?;
            z.write_all(x["payload"].as_str().unwrap_or("").as_bytes()).map_err(|e| e.to_string())?;
        }
        z.finish().map_err(|e| e.to_string())?;
        Ok(ids.len())
    }).await.map_err(|e| e.to_string()).and_then(|r| r);
    let opened = match made { Ok(n) => tokio::fs::File::open(&path).await.map(|f| (f, n)).map_err(|e| e.to_string()), Err(e) => Err(e) };
    let (f, n) = match opened { Ok(x) => x, Err(e) => { let _ = std::fs::remove_file(&path); return Err(Fail::new(500, e)); } };
    let size = f.metadata().await.map(|m| m.len()).unwrap_or(0);
    // Файл удаляется, когда ответ дочитан или оборван
    struct Gone(std::path::PathBuf);
    impl Drop for Gone { fn drop(&mut self) { let p = self.0.clone(); std::thread::spawn(move || { for _ in 0..20 { if std::fs::remove_file(&p).is_ok() { break; } std::thread::sleep(Duration::from_millis(200)); } }); } }
    let gone = Gone(path);
    let body = tokio_util::io::ReaderStream::new(f).map(move |x| { let _ = &gone; x });
    Ok(Resp::stream(200, axum::body::Body::from_stream(body)).set("content-type", "application/zip").set("content-length", &size.to_string()).set("x-entries", &n.to_string()))
}

pub fn routes(r: &mut Router) {
    r.on_admin(Method::POST, "/api/tmdb/cache/refresh", refresh_archives);
    r.wait(Method::GET, "/api/tmdb/search", search);
    r.wait(Method::GET, "/api/tmdb/search/all", search_all);
    r.wait(Method::GET, "/api/tmdb/details", details);
    r.on_admin(Method::POST, "/api/tmdb/details/sync", sync_start);
    r.on_admin(Method::GET, "/api/tmdb/details/sync", sync_get);
    r.wait_admin(Method::GET, "/api/tmdb/details/archive", export);
    r.wait(Method::GET, "/api/tmdb/item", item);
    r.wait(Method::GET, "/api/tmdb/logo", logo_route);
    r.wait(Method::GET, "/api/tmdb/items", items);
    r.wait(Method::GET, "/api/tmdb/season", season);
    r.wait(Method::GET, "/api/tmdb/seasons", seasons);
    r.wait(Method::GET, "/api/tmdb/person/credits", person);
    r.wait(Method::GET, "/api/tmdb/collection/parts", parts);
    r.wait(Method::GET, "/api/tmdb/discover", discover_route);
    r.wait(Method::GET, "/api/tmdb/collection", collection_route);
}
