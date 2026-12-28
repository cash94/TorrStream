//! Модули с зеркала: каждый в своём потоке и своём движке QuickJS. До файлов,
//! процессов и чужих данных модулю не добраться — наружу ведут только функции
//! из prelude.js.
use crate::ctx::Ctx;
use crate::http::{Fail, Out, Req, Resp, Router};
use crate::js::{self, now_ms};
use crate::{access, api_proxy, status, zod};
use base64::Engine;
use http::Method;
use rquickjs::{context::intrinsic, function::Func, CatchResultExt, Context, Function, Object, Runtime, TypedArray};
use serde_json::{json, Map, Value};
use std::collections::{BinaryHeap, HashMap};
use std::path::PathBuf;
use std::rc::Rc;
use std::cell::RefCell;
use std::sync::atomic::{AtomicI64, AtomicU64, Ordering};
use std::sync::mpsc::{channel, Receiver, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex};
use std::time::Duration;

const REGISTRY: &str = "https://cash94.github.io/registry.json";
const MAX_CODE: usize = 5 << 20;
const MAX_REPLY: usize = 64 << 20;
const MAX_ROWS: i64 = 100_000;
/// Модуль, занявший поток дольше, прерывается
const MAX_BUSY: i64 = 5_000;
const ANSWER: Duration = Duration::from_secs(120);

struct Reply { status: u16, headers: String, body: Vec<u8>, etag: bool }
enum Event {
    Request { id: u64, route: usize, text: String },
    Closed(u64),
    Net { id: u64, r: Result<Net, String> },
    Stop,
}
struct Net { url: String, status: u16, reason: String, headers: String, body: Vec<u8> }
struct Route { method: String, parts: Vec<String> }
struct Loaded { tx: Sender<Event>, routes: Vec<Route>, answers: Arc<Mutex<HashMap<u64, tokio::sync::oneshot::Sender<Reply>>>>, version: String, at: i64, order: u64 }

pub struct Modules { dir: PathBuf, loaded: Mutex<HashMap<String, Arc<Loaded>>>, ids: AtomicU64, change: tokio::sync::Mutex<()> }

fn valid(name: &str) -> Result<(), String> { if zod::matches("(?i)^[a-z0-9][a-z0-9_-]{0,63}$", name) { Ok(()) } else { Err("Недопустимое имя модуля".into()) } }

impl Modules {
    pub fn new(dir: PathBuf) -> Modules { Modules { dir, loaded: Default::default(), ids: AtomicU64::new(1), change: Default::default() } }
    fn read(&self, file: &str) -> Value { std::fs::read_to_string(self.dir.join(file)).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or(Value::Null) }
    fn write(&self, file: &str, v: &Value) -> Result<(), String> {
        let p = self.dir.join(file);
        let tmp = p.with_extension("tmp");
        std::fs::create_dir_all(p.parent().unwrap_or(&self.dir)).and_then(|_| std::fs::write(&tmp, serde_json::to_string_pretty(v).unwrap_or_default())).and_then(|_| std::fs::rename(&tmp, &p)).map_err(|e| e.to_string())
    }
    fn registry(&self) -> Map<String, Value> { self.read("registry.json").as_object().cloned().unwrap_or_default() }
    fn disabled(&self) -> Vec<String> { self.read("disabled.json").as_array().into_iter().flatten().filter_map(|v| v.as_str().map(String::from)).collect() }
    fn unload(&self, name: &str) {
        if let Some(l) = self.loaded.lock().unwrap().remove(name) { let _ = l.tx.send(Event::Stop); println!("🧩 Модуль выгружен: {name}"); }
    }
    pub fn stop(&self) {
        let all: Vec<_> = self.loaded.lock().unwrap().drain().collect();
        for (_, l) in all { let _ = l.tx.send(Event::Stop); }
    }
}

// ---- движок ----
struct Timers(BinaryHeap<std::cmp::Reverse<(i64, u64)>>);
struct Shared { name: String, c: Arc<Ctx>, rt: tokio::runtime::Handle, tx: Sender<Event>, answers: Arc<Mutex<HashMap<u64, tokio::sync::oneshot::Sender<Reply>>>>, routes: Mutex<Vec<Route>>, timers: Mutex<Timers>, jobs: Mutex<HashMap<u64, tokio::task::AbortHandle>> }

fn why(e: &reqwest::Error) -> String { if e.is_timeout() { "ETIMEDOUT" } else if e.is_connect() { "ECONNREFUSED" } else { "UND_ERR_SOCKET" }.into() }
async fn read_reply(r: reqwest::Response, max: usize) -> Result<Net, String> {
    let headers: Vec<(String, String)> = r.headers().iter().map(|(k, v)| (k.to_string(), v.to_str().unwrap_or("").to_string())).collect();
    let mut n = Net { url: r.url().to_string(), status: r.status().as_u16(), reason: r.status().canonical_reason().unwrap_or("").into(), headers: json!(headers).to_string(), body: vec![] };
    use futures_util::StreamExt;
    let mut s = r.bytes_stream();
    while let Some(b) = s.next().await {
        n.body.extend_from_slice(&b.map_err(|e| why(&e))?);
        if n.body.len() > max { return Err("Файл слишком большой".into()); }
    }
    Ok(n)
}
/// Скачать по https: код модуля и ctx.httpGet
async fn https(c: &Ctx, url: &str) -> Result<Net, String> {
    if !url.to_lowercase().starts_with("https://") { return Err("Нужен адрес https://".into()); }
    if !crate::online() { return Err("нет сети".into()); }
    let r = c.web.get(url).timeout(Duration::from_secs(15)).send().await.map_err(|e| why(&e))?;
    if r.url().scheme() != "https" { return Err("Нужен адрес https://".into()); }
    read_reply(r, MAX_CODE).await
}

impl Shared {
    /// Сетевой запрос модуля: результат вернётся в его поток событием
    fn spawn(self: &Arc<Self>, id: u64, f: impl std::future::Future<Output = Result<Net, String>> + Send + 'static) {
        let me = self.clone();
        let mut jobs = self.jobs.lock().unwrap();
        let h = self.rt.spawn(async move {
            let r = f.await;
            me.jobs.lock().unwrap().remove(&id);
            let _ = me.tx.send(Event::Net { id, r });
        });
        jobs.insert(id, h.abort_handle());
    }
    fn answer(&self, id: u64, r: Reply) { if let Some(t) = self.answers.lock().unwrap().remove(&id) { let _ = t.send(r); } }
}

fn url_parts(href: String, base: String, field: String, value: String) -> String {
    let u = if base.is_empty() { url::Url::parse(&href) } else { url::Url::parse(&base).and_then(|b| b.join(&href)) };
    let Ok(mut u) = u else { return "null".into() };
    let opt = |v: &str| if v.is_empty() { None } else { Some(v.to_string()) };
    match field.as_str() {
        "search" => u.set_query(opt(value.trim_start_matches('?')).as_deref()),
        "hash" => u.set_fragment(opt(value.trim_start_matches('#')).as_deref()),
        "pathname" => u.set_path(&value),
        "protocol" => { let _ = u.set_scheme(value.trim_end_matches(':')); }
        "hostname" => { let _ = u.set_host(opt(&value).as_deref()); }
        "host" => { let (h, p) = value.split_once(':').unwrap_or((&value, "")); let _ = u.set_host(Some(h)); let _ = u.set_port(p.parse().ok()); }
        "port" => { let _ = u.set_port(value.parse().ok()); }
        "username" => { let _ = u.set_username(&value); }
        "password" => { let _ = u.set_password(opt(&value).as_deref()); }
        _ => {}
    }
    let host = u.host_str().unwrap_or("").to_string();
    let port = u.port().map(|p| p.to_string()).unwrap_or_default();
    json!({
        "href": u.as_str(), "origin": u.origin().ascii_serialization(), "protocol": format!("{}:", u.scheme()), "username": u.username(), "password": u.password().unwrap_or(""),
        "host": if port.is_empty() { host.clone() } else { format!("{host}:{port}") }, "hostname": host, "port": port, "pathname": u.path(),
        "search": u.query().filter(|q| !q.is_empty()).map(|q| format!("?{q}")).unwrap_or_default(), "hash": u.fragment().filter(|f| !f.is_empty()).map(|f| format!("#{f}")).unwrap_or_default()
    }).to_string()
}
fn bytes<'js>(a: &TypedArray<'js, u8>) -> Vec<u8> { a.as_bytes().map(|b| b.to_vec()).unwrap_or_default() }
fn utf8<'js>(c: rquickjs::Ctx<'js>, s: String) -> rquickjs::Result<TypedArray<'js, u8>> { TypedArray::new(c, s.into_bytes()) }
fn text(b: TypedArray<u8>, enc: String) -> String {
    let b = bytes(&b);
    // Однобайтная кодировка — для старых сайтов; остальное считаем UTF-8
    if matches!(enc.as_str(), "latin1" | "iso-8859-1" | "binary" | "ascii") { return b.iter().map(|x| *x as char).collect(); }
    String::from_utf8_lossy(b.strip_prefix(b"\xef\xbb\xbf").unwrap_or(&b)).into_owned()
}
fn encode(b: TypedArray<u8>, enc: String) -> String {
    let b = bytes(&b);
    match enc.as_str() {
        "hex" => hex::encode(b),
        "base64" => base64::engine::general_purpose::STANDARD.encode(b),
        "base64url" => base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(b),
        "latin1" | "binary" | "ascii" => b.iter().map(|x| *x as char).collect(),
        _ => String::from_utf8_lossy(&b).into_owned(),
    }
}
fn decode<'js>(c: rquickjs::Ctx<'js>, s: String, enc: String) -> rquickjs::Result<TypedArray<'js, u8>> {
    let v = match enc.as_str() {
        "hex" => hex::decode(&s).unwrap_or_default(),
        "base64" | "base64url" => {
            let t: String = s.chars().filter(|c| !c.is_whitespace() && *c != '=').map(|c| match c { '-' => '+', '_' => '/', c => c }).collect();
            base64::engine::general_purpose::STANDARD_NO_PAD.decode(t).unwrap_or_default()
        }
        "latin1" | "binary" | "ascii" => s.chars().map(|c| c as u32 as u8).collect(),
        _ => s.into_bytes(),
    };
    TypedArray::new(c, v)
}

/// Записи модуля в общей базе — через своё соединение, чтобы транзакция модуля
/// не держала остальной сервер
fn module_db(conn: &rusqlite::Connection, name: &str, op: &str, args: &Value) -> Result<Value, String> {
    let s = |i: usize| args[i].as_str().unwrap_or("").to_string();
    let e = |e: rusqlite::Error| { eprintln!("[{name}] ctx.db: {e}"); "ctx.db: ошибка базы".to_string() };
    let one = |sql: &str, p: &[&dyn rusqlite::ToSql]| crate::db::one(conn, sql, p).map_err(e);
    let exec = |sql: &str, p: &[&dyn rusqlite::ToSql]| crate::db::exec(conn, sql, p).map_err(e);
    let get = || one("SELECT value FROM module_data WHERE module = ? AND key = ?", &[&name, &s(0)]);
    let room = || -> Result<(), String> {
        let n = one("SELECT COUNT(*) AS n FROM module_data WHERE module = ?", &[&name])?.and_then(|r| r["n"].as_i64()).unwrap_or(0);
        if n >= MAX_ROWS { Err(format!("ctx.db: у модуля уже {MAX_ROWS} записей")) } else { Ok(()) }
    };
    let end = |p: &str| format!("{p}\u{ffff}");
    Ok(match op {
        "get" => get()?.map(|r| r["value"].clone()).unwrap_or(Value::Null),
        "set" => {
            if get()?.is_none() { room()?; }
            exec("INSERT INTO module_data (module, key, value, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(module, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at", &[&name, &s(0), &s(1), &now_ms()])?;
            Value::Null
        }
        "add" => {
            if get()?.is_some() { return Ok(json!(false)); }
            room()?;
            json!(exec("INSERT OR IGNORE INTO module_data (module, key, value, updated_at) VALUES (?, ?, ?, ?)", &[&name, &s(0), &s(1), &now_ms()])? > 0)
        }
        "delete" => json!(exec("DELETE FROM module_data WHERE module = ? AND key = ?", &[&name, &s(0)])? > 0),
        "list" => Value::Array(crate::db::all(conn, "SELECT key, value, updated_at FROM module_data WHERE module = ? AND key >= ? AND key < ? ORDER BY key LIMIT ? OFFSET ?", &[&name, &s(0), &end(&s(0)), &args[1].as_i64(), &args[2].as_i64()]).map_err(e)?),
        "count" => one("SELECT COUNT(*) AS n FROM module_data WHERE module = ? AND key >= ? AND key < ?", &[&name, &s(0), &end(&s(0))])?.map(|r| r["n"].clone()).unwrap_or(json!(0)),
        "begin" => { exec("BEGIN IMMEDIATE", &[])?; Value::Null }
        "commit" => { exec("COMMIT", &[])?; Value::Null }
        "rollback" => { exec("ROLLBACK", &[])?; Value::Null }
        _ => return Err("ctx.db: неизвестная операция".into()),
    })
}

fn install<'js>(c: &rquickjs::Ctx<'js>, sh: &Arc<Shared>, conn: Rc<RefCell<rusqlite::Connection>>) -> rquickjs::Result<()> {
    let g = c.globals();
    let name = sh.name.clone();
    g.set("__log", Func::from(move |level: String, t: String| { if level == "log" { println!("[{name}] {t}") } else { eprintln!("[{name}] {t}") } }))?;
    let s = sh.clone();
    g.set("__timer", Func::from(move |id: f64, ms: f64| s.timers.lock().unwrap().0.push(std::cmp::Reverse((now_ms() + ms as i64, id as u64)))))?;
    let s = sh.clone();
    g.set("__abort", Func::from(move |id: f64| { if let Some(h) = s.jobs.lock().unwrap().remove(&(id as u64)) { h.abort(); } }))?;
    let s = sh.clone();
    g.set("__fetch", Func::from(move |id: f64, url: String, method: String, headers: String, redirect: String, body: TypedArray<u8>| {
        let (c, body) = (s.c.clone(), bytes(&body));
        s.spawn(id as u64, async move {
            if !crate::online() { return Err("ENETUNREACH".into()); }
            let u = url::Url::parse(&url).ok().filter(|u| matches!(u.scheme(), "http" | "https")).ok_or("ERR_INVALID_URL")?;
            let m = Method::from_bytes(method.as_bytes()).map_err(|_| "ERR_INVALID_METHOD".to_string())?;
            let mut r = if redirect == "follow" { &c.web } else { &c.direct }.request(m, u).timeout(Duration::from_secs(300));
            let h: Vec<(String, String)> = serde_json::from_str(&headers).unwrap_or_default();
            if !h.iter().any(|x| x.0 == "user-agent") { r = r.header("user-agent", "node"); }
            if !h.iter().any(|x| x.0 == "accept") { r = r.header("accept", "*/*"); }
            for (k, v) in h { r = r.header(k, v); }
            if !body.is_empty() { r = r.body(body); }
            read_reply(r.send().await.map_err(|e| why(&e))?, MAX_REPLY).await
        });
    }))?;
    let s = sh.clone();
    g.set("__httpGet", Func::from(move |id: f64, url: String| { let c = s.c.clone(); s.spawn(id as u64, async move { https(&c, &url).await }); }))?;
    let s = sh.clone();
    g.set("__tmdb", Func::from(move |id: f64, path: String| {
        let c = s.c.clone();
        s.spawn(id as u64, async move {
            let r = api_proxy::get(&c, path.trim_start_matches('/')).await?;
            let status = r.status;
            Ok(Net { url: String::new(), status, reason: String::new(), headers: "[[\"content-type\",\"application/json\"]]".into(), body: r.bytes().await? })
        });
    }))?;
    let s = sh.clone();
    g.set("__route", Func::from(move |method: String, path: String| s.routes.lock().unwrap().push(Route { method, parts: path.split('/').filter(|p| !p.is_empty()).map(String::from).collect() })))?;
    let s = sh.clone();
    g.set("__respond", Func::from(move |id: f64, status: u16, headers: String, body: String, etag: bool| s.answer(id as u64, Reply { status, headers, body: body.into_bytes(), etag })))?;
    let s = sh.clone();
    g.set("__respondBytes", Func::from(move |id: f64, status: u16, headers: String, body: TypedArray<u8>, etag: bool| s.answer(id as u64, Reply { status, headers, body: bytes(&body), etag })))?;
    let name = sh.name.clone();
    g.set("__db", Func::from(move |op: String, args: String| -> String {
        let a: Value = serde_json::from_str(&args).unwrap_or(Value::Null);
        match module_db(&conn.borrow(), &name, &op, &a) { Ok(v) => json!({ "ok": v }), Err(e) => json!({ "error": e }) }.to_string()
    }))?;
    g.set("__url", Func::from(url_parts))?;
    g.set("__utf8", Function::new(c.clone(), utf8)?)?;
    g.set("__text", Func::from(text))?;
    g.set("__encode", Func::from(encode))?;
    g.set("__decode", Function::new(c.clone(), decode)?)?;
    let d = &sh.c.modules.dir;
    let p = |p: &std::path::Path| p.display().to_string();
    g.set("__info", json!({
        "name": sh.name, "version": crate::config::VERSION, "ip": status::local_ip(),
        "dirs": { "app": p(&sh.c.cfg.app_dir), "cache": p(&sh.c.cfg.cache_dir), "hls": p(&sh.c.cfg.hls_dir), "modules": p(d), "own": p(&d.join(&sh.name).join("data")) }
    }).to_string())
}

fn engine(sh: Arc<Shared>, rx: Receiver<Event>, code: String, ready: tokio::sync::oneshot::Sender<Result<(), String>>) {
    let busy = Arc::new(AtomicI64::new(i64::MAX));
    let limit = || busy.store(now_ms() + MAX_BUSY, Ordering::Relaxed);
    let made = (|| -> Result<_, String> {
        let rt = Runtime::new().map_err(|e| e.to_string())?;
        rt.set_memory_limit(256 << 20);
        rt.set_max_stack_size(1 << 20);
        let b = busy.clone();
        rt.set_interrupt_handler(Some(Box::new(move || now_ms() > b.load(Ordering::Relaxed))));
        let cx = Context::builder().with::<intrinsic::All>().build(&rt).map_err(|e| e.to_string())?;
        let conn = rusqlite::Connection::open(&sh.c.cfg.db_path).map_err(|e| e.to_string())?;
        conn.busy_timeout(Duration::from_secs(5)).map_err(|e| e.to_string())?;
        limit();
        let hooks = cx.with(|c| -> Result<_, String> {
            let err = |e: rquickjs::CaughtError| e.to_string();
            install(&c, &sh, Rc::new(RefCell::new(conn))).catch(&c).map_err(err)?;
            let h: Object = c.eval(include_str!("prelude.js")).catch(&c).map_err(err)?;
            let mut o = rquickjs::context::EvalOptions::default();
            o.strict = false;
            c.eval_with_options::<(), _>(format!("(function(module, exports){{{code}\n}}).call(module.exports, module, module.exports);"), o).catch(&c).map_err(err)?;
            let init: Function = h.get("init").catch(&c).map_err(err)?;
            init.call::<_, ()>(()).catch(&c).map_err(err)?;
            Ok(rquickjs::Persistent::save(&c, h))
        })?;
        Ok((rt, cx, hooks))
    })();
    let (rt, cx, hooks) = match made { Ok(x) => x, Err(e) => { let _ = ready.send(Err(e)); return; } };
    let _ = ready.send(Ok(()));
    // Вызвать функцию из prelude.js и доделать всё, что она поставила в очередь
    let settle = || loop {
        limit();
        match rt.execute_pending_job() {
            Ok(false) => break,
            Ok(true) => {}
            Err(e) => { let _ = e.0.with(|c| { let x = c.catch(); eprintln!("[{}] {}", sh.name, x.as_exception().map(|e| e.to_string()).unwrap_or_default()); }); }
        }
    };
    settle();
    loop {
        let next = sh.timers.lock().unwrap().0.peek().map(|t| t.0 .0);
        let ev = match next {
            Some(at) if at <= now_ms() => Err(RecvTimeoutError::Timeout),
            Some(at) => rx.recv_timeout(Duration::from_millis((at - now_ms()).max(1) as u64)),
            None => rx.recv().map_err(|_| RecvTimeoutError::Disconnected),
        };
        let stop = matches!(ev, Ok(Event::Stop) | Err(RecvTimeoutError::Disconnected));
        limit();
        cx.with(|c| {
            let Ok(h) = hooks.clone().restore(&c) else { return };
            let f = |n: &str| h.get::<_, Function>(n);
            let r = (|| -> rquickjs::Result<()> {
                match ev {
                    Ok(Event::Request { id, route, text }) => f("request")?.call((id as f64, route as f64, text)),
                    Ok(Event::Closed(id)) => f("closed")?.call((id as f64,)),
                    Ok(Event::Net { id, r: Ok(n) }) => f("arrived")?.call((id as f64, "", n.url, n.status, n.reason, n.headers, TypedArray::<u8>::new(c.clone(), n.body)?)),
                    Ok(Event::Net { id, r: Err(e) }) => f("arrived")?.call((id as f64, e)),
                    Ok(Event::Stop) | Err(RecvTimeoutError::Disconnected) => f("destroy")?.call(()),
                    Err(RecvTimeoutError::Timeout) => {
                        let due: Vec<u64> = { let mut t = sh.timers.lock().unwrap(); let mut v = vec![]; while t.0.peek().is_some_and(|x| x.0 .0 <= now_ms()) { v.extend(t.0.pop().map(|x| x.0 .1)); } v };
                        for id in due { f("timer")?.call::<_, ()>((id as f64,))?; }
                        Ok(())
                    }
                }
            })();
            if let Err(e) = r.catch(&c) { eprintln!("[{}] {e}", sh.name); }
        });
        if stop { break; }
        settle();
    }
    for (_, h) in sh.jobs.lock().unwrap().drain() { h.abort(); }
    sh.answers.lock().unwrap().clear();
}

// ---- установка и загрузка ----
fn version(code: &str) -> String {
    static RE: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| regex::Regex::new(r#"version\s*:\s*['"]([^'"]+)['"]"#).unwrap());
    RE.captures(code).map(|m| m[1].to_string()).unwrap_or_else(|| "0.0.0".into())
}
async fn load(c: &Arc<Ctx>, name: &str) -> Result<(), String> {
    valid(name)?;
    let m = &c.modules;
    let code = std::fs::read_to_string(m.dir.join(name).join("module.js")).map_err(|_| format!("Модуль не найден: {name}"))?;
    m.unload(name);
    let (tx, rx) = channel();
    let answers: Arc<Mutex<HashMap<_, _>>> = Default::default();
    let sh = Arc::new(Shared { name: name.into(), c: c.clone(), rt: tokio::runtime::Handle::current(), tx: tx.clone(), answers: answers.clone(), routes: Default::default(), timers: Mutex::new(Timers(BinaryHeap::new())), jobs: Default::default() });
    let (ok, ready) = tokio::sync::oneshot::channel();
    let s2 = sh.clone();
    std::thread::Builder::new().name(format!("module:{name}")).stack_size(4 << 20).spawn(move || engine(s2, rx, code, ok)).map_err(|e| e.to_string())?;
    ready.await.map_err(|_| "Модуль не запустился".to_string())??;
    let v = m.registry().get(name).and_then(|r| r["version"].as_str().map(String::from)).unwrap_or_else(|| "0.0.0".into());
    let routes = std::mem::take(&mut *sh.routes.lock().unwrap());
    println!("🧩 Модуль загружен: {name} v{v}, маршрутов: {}", routes.len());
    m.loaded.lock().unwrap().insert(name.into(), Arc::new(Loaded { tx, routes, answers, version: v, at: now_ms(), order: m.ids.fetch_add(1, Ordering::Relaxed) }));
    Ok(())
}
/// sha256 в реестре — от строки версии, codeSha256 — от самого кода
async fn fetch_module(c: &Arc<Ctx>, name: &str, url: &str, sha: &str, code_sha: &str) -> Result<Value, String> {
    valid(name)?;
    let r = https(c, url).await?;
    if r.status != 200 { return Err(format!("HTTP {}", r.status)); }
    let code = String::from_utf8_lossy(&r.body).into_owned();
    let v = version(&code);
    let (vs, cs) = (js::sha256(&v), js::sha256(&code));
    if !sha.is_empty() && sha != vs { return Err(format!("Хэш версии не совпадает для {name}: ожидался {sha}, получен {vs}")); }
    if !code_sha.is_empty() && code_sha != cs { return Err(format!("Хэш кода не совпадает для {name}: ожидался {code_sha}, получен {cs}")); }
    let dir = c.modules.dir.join(name);
    let tmp = dir.join("module.js.tmp");
    std::fs::create_dir_all(&dir).and_then(|_| std::fs::write(&tmp, &code)).and_then(|_| std::fs::rename(&tmp, dir.join("module.js"))).map_err(|e| e.to_string())?;
    let meta = json!({ "name": name, "sourceUrl": url, "sha256": vs, "codeSha256": cs, "installedAt": now_ms(), "version": v });
    c.modules.write(&format!("{name}/meta.json"), &meta)?;
    let mut reg = c.modules.registry();
    reg.insert(name.into(), meta.clone());
    c.modules.write("registry.json", &Value::Object(reg))?;
    println!("📦 Модуль {name} установлен (v{v})");
    Ok(meta)
}
async fn remote(c: &Ctx) -> Result<Map<String, Value>, String> {
    let r = https(c, REGISTRY).await?;
    if r.status != 200 { return Err(format!("HTTP {}", r.status)); }
    serde_json::from_slice::<Value>(&r.body).map_err(|e| e.to_string()).map(|v| v["modules"].as_object().cloned().unwrap_or_default())
}
async fn check(c: &Arc<Ctx>) {
    let all = match remote(c).await { Ok(m) => m, Err(e) => { eprintln!("⚠️ Проверка обновлений модулей не удалась: {e}"); return; } };
    let _one = c.modules.change.lock().await;
    let have = c.modules.registry();
    for (name, m) in all {
        let s = |k: &str| m[k].as_str().unwrap_or("").to_string();
        let need = match have.get(&name) { None => !s("url").is_empty(), Some(h) => !s("sha256").is_empty() && h["sha256"] != m["sha256"] };
        if !need { continue; }
        println!("🔄 Модуль {name}: {}", if have.contains_key(&name) { "обновление" } else { "автоустановка" });
        let r = match fetch_module(c, &name, &s("url"), &s("sha256"), &s("codeSha256")).await {
            Ok(_) if !c.modules.disabled().contains(&name) => load(c, &name).await,
            Ok(_) => Ok(()),
            Err(e) => Err(e),
        };
        if let Err(e) = r { eprintln!("   ❌ {name}: {e}"); }
    }
}
pub fn start(c: Arc<Ctx>) {
    tokio::spawn(async move {
        {
            let _one = c.modules.change.lock().await;
            let off = c.modules.disabled();
            for name in c.modules.registry().keys() {
                if off.contains(name) { println!("🧩 Модуль выключен в админке, не загружаем: {name}"); continue; }
                if let Err(e) = load(&c, name).await { eprintln!("❌ Ошибка загрузки модуля {name}: {e}"); }
            }
        }
        if !crate::online() { return; }
        tokio::time::sleep(Duration::from_secs(3)).await;
        loop { check(&c).await; tokio::time::sleep(Duration::from_secs(1800)).await; }
    });
}

// ---- ответы ----
fn find(l: &Loaded, method: &Method, segs: &[&str]) -> Option<(usize, Map<String, Value>)> {
    let want = if method == Method::HEAD { "GET" } else { method.as_str() };
    l.routes.iter().enumerate().find_map(|(i, r)| {
        if (r.method != want && r.method != "ALL") || r.parts.len() != segs.len() { return None; }
        let mut p = Map::new();
        for (a, b) in r.parts.iter().zip(segs) {
            match a.strip_prefix(':') { Some(n) => { p.insert(n.into(), json!(percent_encoding::percent_decode_str(b).decode_utf8_lossy())); } None => if a.to_lowercase() != b.to_lowercase() { return None; } }
        }
        Some((i, p))
    })
}
/// Клиент ушёл, не дождавшись, — модуль узнаёт об этом и бросает работу
struct Waiting { id: u64, l: Arc<Loaded> }
impl Drop for Waiting { fn drop(&mut self) { if self.l.answers.lock().unwrap().remove(&self.id).is_some() { let _ = self.l.tx.send(Event::Closed(self.id)); } } }

pub async fn handle(c: &Arc<Ctx>, q: &Req) -> Option<Out> {
    let segs = crate::http::segments(&q.path)?;
    let mut all: Vec<Arc<Loaded>> = c.modules.loaded.lock().unwrap().values().cloned().collect();
    all.sort_by_key(|l| l.order);
    let (l, (route, params)) = all.into_iter().find_map(|l| find(&l, &q.method, &segs).map(|r| (l, r)))?;
    let headers: Map<String, Value> = q.headers.keys().map(|k| (k.to_string(), json!(q.headers.get_all(k).iter().map(|v| String::from_utf8_lossy(v.as_bytes()).into_owned()).collect::<Vec<_>>().join(", ")))).collect();
    let url = if q.raw_query.is_empty() { q.path.clone() } else { format!("{}?{}", q.path, q.raw_query) };
    let user = access::session(c, q).map(|s| json!({ "id": s.user_id, "login": s.login, "role": s.role }));
    let text = json!({ "method": q.method.as_str(), "url": url, "path": q.path, "query": q.query, "body": q.body, "params": params, "headers": headers, "ip": q.address().text(), "clientId": q.client_id, "user": user }).to_string();
    let id = c.modules.ids.fetch_add(1, Ordering::Relaxed);
    let (tx, rx) = tokio::sync::oneshot::channel();
    l.answers.lock().unwrap().insert(id, tx);
    let w = Waiting { id, l: l.clone() };
    let busy = || Fail::new(503, "Модуль не отвечает");
    if l.tx.send(Event::Request { id, route, text }).is_err() { return Some(Err(busy())); }
    let r = tokio::time::timeout(ANSWER, rx).await;
    drop(w);
    let Ok(Ok(r)) = r else { return Some(Err(busy())) };
    let mut out = Resp::raw(r.status, "application/octet-stream", r.body);
    out.headers.clear();
    out.etag = r.etag;
    for (k, v) in serde_json::from_str::<Map<String, Value>>(&r.headers).unwrap_or_default() {
        match v { Value::Array(a) => for x in a { if let (Ok(k), Ok(v)) = (http::HeaderName::from_bytes(k.as_bytes()), x.as_str().unwrap_or("").parse()) { out.headers.append(k, v); } }, v => out.put(&k, v.as_str().unwrap_or("")) }
    }
    Some(Ok(out))
}

fn bad(status: u16, e: String) -> Fail { Fail::body(status, json!({ "error": e })) }
fn done() -> Out { Ok(Resp::json(json!({ "success": true }))) }
fn list(c: &Arc<Ctx>, _: &Req) -> Out {
    let (reg, off, on) = (c.modules.registry(), c.modules.disabled(), c.modules.loaded.lock().unwrap().clone());
    let l: Vec<Value> = reg.iter().map(|(n, m)| {
        let x = on.get(n);
        json!({ "name": n, "version": x.map(|x| json!(x.version)).unwrap_or_else(|| json!(m["version"].as_str().unwrap_or("0.0.0"))), "enabled": !off.contains(n), "loaded": x.is_some(), "loadedAt": x.map(|x| x.at), "installedAt": m["installedAt"], "sourceUrl": m["sourceUrl"] })
    }).collect();
    Ok(Resp::json(json!({ "success": true, "modules": l })))
}
async fn available(c: Arc<Ctx>, _: Req) -> Out { Ok(Resp::json(json!({ "success": true, "modules": remote(&c).await.map_err(|e| bad(500, e))? }))) }
async fn add(c: Arc<Ctx>, q: Req) -> Out {
    let s = |k: &str| js::str_or(q.body.get(k));
    if s("name").is_empty() || s("url").is_empty() { return Err(bad(400, "name и url обязательны".into())); }
    let _one = c.modules.change.lock().await;
    let meta = fetch_module(&c, &s("name"), &s("url"), &s("sha256"), &s("codeSha256")).await.map_err(|e| bad(500, e))?;
    load(&c, &s("name")).await.map_err(|e| bad(500, e))?;
    Ok(Resp::json(json!({ "success": true, "meta": meta })))
}
async fn switch(c: &Arc<Ctx>, name: &str, on: bool) -> Out {
    let m = &c.modules;
    let _one = m.change.lock().await;
    if !m.registry().contains_key(name) { return Err(bad(400, format!("Модуль не установлен: {name}"))); }
    let mut off = m.disabled();
    off.retain(|n| n != name);
    if !on { off.push(name.into()); }
    m.write("disabled.json", &json!(off)).map_err(|e| bad(400, e))?;
    if !on { m.unload(name); } else if !m.loaded.lock().unwrap().contains_key(name) { load(c, name).await.map_err(|e| bad(400, e))?; }
    done()
}
async fn enable(c: Arc<Ctx>, q: Req) -> Out { switch(&c, q.param("name"), true).await }
async fn disable(c: Arc<Ctx>, q: Req) -> Out { switch(&c, q.param("name"), false).await }
async fn reload(c: Arc<Ctx>, q: Req) -> Out {
    let n = q.param("name");
    let _one = c.modules.change.lock().await;
    if !c.modules.registry().contains_key(n) { return Err(bad(500, "Модуль не установлен".into())); }
    if c.modules.disabled().iter().any(|x| x == n) { return Err(bad(500, "Модуль выключен — сначала включите".into())); }
    load(&c, n).await.map_err(|e| bad(500, e))?;
    done()
}
async fn remove(c: Arc<Ctx>, q: Req) -> Out {
    let n = q.param("name");
    valid(n).map_err(|e| bad(500, e))?;
    let _one = c.modules.change.lock().await;
    c.modules.unload(n);
    let dir = c.modules.dir.join(n);
    if dir.exists() { std::fs::remove_dir_all(dir).map_err(|e| bad(500, e.to_string()))?; }
    let mut reg = c.modules.registry();
    if reg.shift_remove(n).is_some() { c.modules.write("registry.json", &Value::Object(reg)).map_err(|e| bad(500, e))?; }
    done()
}
async fn check_now(c: Arc<Ctx>, _: Req) -> Out { check(&c).await; done() }

pub fn routes(r: &mut Router) {
    r.on_admin(Method::GET, "/api/modules", list);
    r.wait_admin(Method::GET, "/api/modules/available", available);
    r.wait_admin(Method::POST, "/api/modules/install", add);
    r.wait_admin(Method::POST, "/api/modules/check-updates", check_now);
    r.wait_admin(Method::POST, "/api/modules/:name/enable", enable);
    r.wait_admin(Method::POST, "/api/modules/:name/disable", disable);
    r.wait_admin(Method::POST, "/api/modules/:name/reload", reload);
    r.wait_admin(Method::DELETE, "/api/modules/:name", remove);
}
