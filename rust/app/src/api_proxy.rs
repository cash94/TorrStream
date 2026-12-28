//! Зеркала TMDB: список из apiproxy.json, отложенные после сбоя, три режима.
use crate::ctx::Ctx;
use crate::http::{Out, Req, Resp, Router};
use crate::js::{self, now_ms};
use crate::zod;
use http::Method;
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::sync::atomic::{AtomicI64, AtomicUsize, Ordering};
use std::sync::{Arc, LazyLock, Mutex, RwLock};
use std::time::Duration;

const TIMEOUT: Duration = Duration::from_secs(10);
const COOLDOWN: i64 = 5 * 60_000;
const META: &str = "apiproxy";
static CONFIG_URL: LazyLock<String> = LazyLock::new(|| crate::config::var("API_PROXY_CONFIG_URL").unwrap_or_else(|| "https://cash94.github.io/apiproxy.json".into()));
static ENV_KEY: LazyLock<Option<String>> = LazyLock::new(|| crate::config::var("TMDB_API_KEY"));

#[derive(Clone, PartialEq)]
struct Mirror { api: String, key: Option<String>, weight: u32 }
#[derive(Clone, PartialEq)]
struct Conf { tmdb: Vec<Mirror>, key: String, mode: String, details: Vec<String>, images: Vec<String>, skip: String, subs: String }
impl Default for Conf {
    fn default() -> Self {
        let l = |a: &[&str]| a.iter().map(|s| s.to_string()).collect();
        Conf {
            tmdb: vec![Mirror { api: "http://tsapi.hnar.online".into(), key: None, weight: 1 }], key: "064ea5b59beec7eccb3fe99059d58a50".into(), mode: "failover".into(),
            details: l(&["http://vidaa.hnar.online/cachedetails.json"]),
            images: l(&["tsimg.hnar.online", "nl.imagetmdb.com", "mocha.stull.xyz", "proxy.vokino.pro/image", "nmtmdb.duckdns.org"]),
            skip: "tsskip.torrstream.online".into(), subs: String::new(),
        }
    }
}
struct Seen { source: &'static str, loaded: Option<i64>, checked: Option<i64>, error: Option<String> }
pub struct ApiProxy { conf: RwLock<Conf>, seen: Mutex<Seen>, down: Mutex<HashMap<String, (i64, String)>>, turn: AtomicUsize, emergency: AtomicI64, busy: tokio::sync::Mutex<()> }

fn web_url(v: &Value) -> Option<String> {
    let u = url::Url::parse(v.as_str()?.trim()).ok()?;
    matches!(u.scheme(), "http" | "https").then(|| u.to_string())
}
fn key(v: &Value) -> Option<String> { v.as_str().map(|s| s.trim().to_string()).filter(|s| zod::matches(r"^[A-Za-z0-9._-]{8,200}$", s)) }
fn host(v: &Value) -> Option<String> {
    let s = v.as_str()?.trim();
    let s = ["https://", "http://", "//"].iter().find_map(|p| s.get(..p.len()).filter(|h| h.eq_ignore_ascii_case(p)).map(|_| &s[p.len()..])).unwrap_or(s).trim_end_matches('/');
    zod::matches(r"^[A-Za-z0-9.-]+(:[0-9]{1,5})?(/[A-Za-z0-9._~/-]*)?$", s).then(|| s.to_string())
}
fn uniq(v: &Value, f: fn(&Value) -> Option<String>) -> Vec<String> {
    let one = [v.clone()];
    let mut out: Vec<String> = vec![];
    for x in v.as_array().map(|a| a.as_slice()).unwrap_or(&one) { if let Some(s) = f(x) { if !out.contains(&s) { out.push(s); } } else { eprintln!("⚠️ apiproxy.json: «{}» пропущено", js::string(x)); } }
    out
}
/// Негодные значения пропускаем, остальные применяем поверх текущих
fn apply(raw: &Value, c: &mut Conf) -> bool {
    let Some(o) = raw.as_object() else { return false };
    let before = o.len();
    if before == 0 { return false; }
    let mut used = false;
    if let Some(k) = o.get("tmdbApiKey").and_then(key) { c.key = k; used = true; }
    let list = o.get("tmdb").and_then(|v| v.as_array().cloned()).or_else(|| o.get("tmdbApi").map(|v| vec![json!({ "api": v })]));
    if let Some(list) = list {
        let mut m: Vec<Mirror> = vec![];
        for e in &list {
            let Some(api) = web_url(if e.is_string() { e } else { &e["api"] }).map(|u| u.trim_end_matches('/').to_string()) else { eprintln!("⚠️ apiproxy.json: зеркало пропущено"); continue };
            if m.iter().any(|x| x.api == api) { continue; }
            let w = e.get("weight").and_then(js::number).filter(|w| w.fract() == 0.0 && (1.0..=100.0).contains(w)).unwrap_or(1.0) as u32;
            m.push(Mirror { api, key: e.get("key").and_then(key), weight: w });
        }
        if !m.is_empty() { c.tmdb = m; used = true; }
    }
    if let Some(m) = o.get("tmdbMode").and_then(|v| v.as_str()).map(|s| s.trim().to_lowercase()).filter(|s| ["failover", "balance", "race"].contains(&s.as_str())) { c.mode = m; used = true; }
    if let Some(v) = o.get("tmdbDetails") { let l = uniq(v, web_url); if !l.is_empty() { c.details = l; used = true; } }
    if let Some(v) = o.get("tmdbImages") { let l = uniq(v, host); if !l.is_empty() { c.images = l; used = true; } }
    if let Some(h) = o.get("skipApi").and_then(host) { c.skip = h; used = true; }
    if let Some(v) = o.get("subsApi") {
        if v.is_null() || v == "" { c.subs = String::new(); used = true; } else if let Some(h) = host(v) { c.subs = h; used = true; }
    }
    used
}
fn dump(c: &Conf, at: i64) -> Value {
    json!({ "tmdb": c.tmdb.iter().map(|m| json!({ "api": m.api, "key": m.key, "weight": m.weight })).collect::<Vec<_>>(), "tmdbApiKey": c.key, "tmdbMode": c.mode, "tmdbDetails": c.details, "tmdbImages": c.images, "skipApi": c.skip, "subsApi": c.subs, "loadedAt": at })
}
fn mask(k: &str) -> String { if k.is_empty() { "—".into() } else if k.len() > 8 { format!("{}…{}", &k[..4], &k[k.len() - 4..]) } else { "…".into() } }

impl ApiProxy {
    pub fn new(saved: Option<String>) -> ApiProxy {
        let mut c = Conf::default();
        let ok = saved.and_then(|t| serde_json::from_str::<Value>(&t).ok()).is_some_and(|v| apply(&v, &mut c));
        ApiProxy {
            conf: RwLock::new(c), seen: Mutex::new(Seen { source: if ok { "сохранённая копия" } else { "значения по умолчанию" }, loaded: None, checked: None, error: None }),
            down: Default::default(), turn: AtomicUsize::new(0), emergency: AtomicI64::new(0), busy: Default::default(),
        }
    }
    fn conf(&self) -> Conf { self.conf.read().unwrap().clone() }
    pub fn details_urls(&self) -> Vec<String> { self.conf().details }
}

pub async fn load(c: &Arc<Ctx>) {
    let p = &c.api;
    let _one = p.busy.lock().await;
    p.seen.lock().unwrap().checked = Some(now_ms());
    let got: Result<Value, String> = async {
        let r = c.web.get(CONFIG_URL.as_str()).header("cache-control", "no-cache").timeout(Duration::from_secs(5)).send().await
            .map_err(|e| if e.is_timeout() { "нет ответа за 5 с".to_string() } else { "сеть недоступна".into() })?;
        if !r.status().is_success() { return Err(format!("HTTP {}", r.status().as_u16())); }
        r.json().await.map_err(|_| "ответ не похож на JSON".into())
    }.await;
    let done = got.and_then(|v| {
        let mut n = p.conf();
        if !apply(&v, &mut n) { return Err("в конфиге нет ни одного пригодного значения".into()); }
        c.db.set_meta(META, &dump(&n, now_ms()).to_string());
        *p.conf.write().unwrap() = n;
        Ok(())
    });
    let mut s = p.seen.lock().unwrap();
    match done {
        Ok(()) => { s.source = "apiproxy.json"; s.loaded = Some(now_ms()); s.error = None; }
        Err(e) => { eprintln!("⚠️ Конфиг зеркал не применён ({e}), используется: {}", s.source); s.error = Some(e); }
    }
}
pub fn start(c: Arc<Ctx>) { tokio::spawn(async move { loop { tokio::time::sleep(Duration::from_secs(6 * 3600)).await; load(&c).await; } }); }

fn key_for(c: &Conf, m: &Mirror) -> String { ENV_KEY.clone().or(m.key.clone()).unwrap_or(c.key.clone()) }

/// Ответ TMDB: код и тело
pub struct Got { pub status: u16, body: reqwest::Response }
impl Got {
    pub fn ok(&self) -> bool { (200..300).contains(&self.status) }
    pub async fn bytes(self) -> Result<Vec<u8>, String> { self.body.bytes().await.map(|b| b.to_vec()).map_err(|_| "обрыв ответа".into()) }
    pub async fn json(self) -> Result<Value, String> {
        let mut v: Value = self.body.json().await.map_err(|_| "ответ TMDB не разобран".to_string())?;
        js::normalize(&mut v);
        Ok(v)
    }
}
fn is_failure(s: u16) -> bool { s >= 500 || matches!(s, 401 | 403 | 429) }

async fn ask(c: &Ctx, conf: &Conf, m: &Mirror, path: &str) -> Result<Got, String> {
    let sep = if path.contains('?') { '&' } else { '?' };
    let r = c.web.get(format!("{}/{path}{sep}api_key={}", m.api, js::encode(&key_for(conf, m)))).timeout(TIMEOUT).send().await;
    let reason = match &r {
        Ok(r) if !is_failure(r.status().as_u16()) => { c.api.down.lock().unwrap().remove(&m.api); None }
        Ok(r) => Some(format!("HTTP {}", r.status().as_u16())),
        Err(e) => Some(if e.is_timeout() { "нет ответа за 10 с".into() } else { "сеть недоступна".to_string() }),
    };
    if let Some(t) = &reason {
        let old = c.api.down.lock().unwrap().insert(m.api.clone(), (now_ms() + COOLDOWN, t.clone()));
        if conf.tmdb.len() > 1 && old.is_none_or(|o| o.0 <= now_ms()) { eprintln!("⚠️ Зеркало TMDB {}: {t} — отложено на 5 мин", m.api); }
    }
    r.map(|r| Got { status: r.status().as_u16(), body: r }).map_err(|_| reason.unwrap_or_default())
}
async fn in_turn(c: &Ctx, conf: &Conf, list: &[Mirror], path: &str) -> Result<Got, String> {
    let mut last = Err("Нет ни одного зеркала TMDB".to_string());
    for m in list {
        match ask(c, conf, m, path).await {
            Ok(g) if !is_failure(g.status) => return Ok(g),
            Ok(g) => last = Ok(g),
            Err(e) => if last.is_err() { last = Err(e) },
        }
    }
    last
}
/// Запрос к TMDB через зеркала; path — без ведущей косой и без ключа
pub async fn get(c: &Arc<Ctx>, path: &str) -> Result<Got, String> {
    let path = path.trim_start_matches('/');
    let conf = c.api.conf();
    let now = now_ms();
    let (rest, mut up): (Vec<Mirror>, Vec<Mirror>) = {
        let d = c.api.down.lock().unwrap();
        conf.tmdb.iter().cloned().partition(|m| d.get(&m.api).is_some_and(|x| x.0 > now))
    };
    let r = if conf.mode == "race" && up.len() > 1 {
        use futures_util::stream::{FuturesUnordered, StreamExt};
        let mut all: FuturesUnordered<_> = up.iter().map(|m| ask(c, &conf, m, path)).collect();
        let (mut won, mut last) = (None, None);
        while let Some(r) = all.next().await {
            match r { Ok(g) if !is_failure(g.status) => { won = Some(g); break; } r => last = Some(r) }
        }
        drop(all);
        match (won, rest.is_empty()) {
            (Some(g), _) => Ok(g),
            (None, true) => last.unwrap_or_else(|| Err("Нет ни одного зеркала TMDB".into())),
            (None, false) => in_turn(c, &conf, &rest, path).await,
        }
    } else {
        if conf.mode == "balance" && up.len() > 1 {
            let total: u32 = up.iter().map(|m| m.weight).sum();
            let mut slot = (c.api.turn.fetch_add(1, Ordering::Relaxed) as u32 % total) as i64;
            let first = up.iter().position(|m| { slot -= m.weight as i64; slot < 0 }).unwrap_or(0);
            up.rotate_left(first);
        }
        up.extend(rest);
        in_turn(c, &conf, &up, path).await
    };
    if r.as_ref().map(|g| is_failure(g.status)).unwrap_or(true) && now - c.api.emergency.load(Ordering::Relaxed) > 600_000 {
        c.api.emergency.store(now, Ordering::Relaxed);
        let c = c.clone();
        tokio::spawn(async move { load(&c).await });
    }
    r
}

fn state(c: &Ctx) -> Map<String, Value> {
    let (conf, now, d, s) = (c.api.conf(), now_ms(), c.api.down.lock().unwrap(), c.api.seen.lock().unwrap());
    let v = json!({
        "source": s.source, "configUrl": *CONFIG_URL, "tmdbMode": conf.mode,
        "tmdb": conf.tmdb.iter().map(|m| { let h = d.get(&m.api).filter(|h| h.0 > now); json!({ "api": m.api, "key": mask(&key_for(&conf, m)), "weight": m.weight, "down": h.is_some(), "downUntil": h.map(|h| h.0), "reason": h.map(|h| h.1.clone()) }) }).collect::<Vec<_>>(),
        "tmdbDetails": conf.details, "tmdbImages": conf.images, "skipApi": conf.skip, "subsApi": conf.subs, "loadedAt": s.loaded, "checkedAt": s.checked, "lastError": s.error
    });
    match v { Value::Object(o) => o, _ => Map::new() }
}
fn with(ok: bool, o: Map<String, Value>) -> Resp { let mut r = Map::new(); r.insert("success".into(), json!(ok)); r.extend(o); Resp::json(Value::Object(r)) }
fn status(c: &Arc<Ctx>, _: &Req) -> Out { Ok(with(true, state(c))) }
async fn reload(c: Arc<Ctx>, _: Req) -> Out { load(&c).await; let s = state(&c); Ok(with(s["lastError"].is_null(), s)) }
fn for_client(c: &Arc<Ctx>, _: &Req) -> Out {
    let k = c.api.conf();
    Ok(Resp::json(json!({ "success": true, "tmdbImages": k.images, "skipApi": k.skip, "subsApi": k.subs })).set("cache-control", "public, max-age=300"))
}
pub fn routes(r: &mut Router) {
    r.on(Method::GET, "/api/apiproxy/status", status);
    r.wait_admin(Method::POST, "/api/apiproxy/reload", reload);
    r.on(Method::GET, "/api/client-config", for_client);
}
