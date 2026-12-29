//! Запрос, ответ и таблица маршрутов. Порядок обработки — как в server.js:
//! заголовки безопасности → CORS → тело → clientId → вход → чужие данные →
//! маршрут → модули → статика. Пути сравниваются без учёта регистра, как в Express.
use crate::ctx::Ctx;
use crate::{access, clients, guard, js, modules, net_address, zod};
use axum::body::Body;
use bytes::Bytes;
use futures_util::future::BoxFuture;
use http::{header, HeaderMap, HeaderName, HeaderValue, Method, StatusCode};
use serde_json::{json, Map, Value};
use std::net::IpAddr;
use std::sync::{Arc, OnceLock};

pub const BODY_LIMIT: usize = 1024 * 1024;

pub struct Req {
    pub method: Method,
    pub path: String,
    pub raw_query: String,
    pub query: Value,
    pub headers: HeaderMap,
    pub raw_body: Bytes,
    pub body: Value,
    pub peer: IpAddr,
    pub params: Vec<(String, String)>,
    pub client_id: String,
    pub session: OnceLock<Option<access::Session>>,
}

impl Req {
    pub fn header(&self, name: &str) -> &str { self.headers.get(name).and_then(|v| v.to_str().ok()).unwrap_or("") }
    /// Заголовок с байтами вне ASCII — как есть, а не пустой
    pub fn header_lossy(&self, name: &str) -> String { self.headers.get(name).map(|v| v.as_bytes().iter().map(|b| *b as char).collect()).unwrap_or_default() }
    pub fn q(&self, name: &str) -> Option<&str> { self.query.get(name).and_then(|v| v.as_str()) }
    pub fn param(&self, name: &str) -> &str { self.params.iter().find(|p| p.0 == name).map(|p| p.1.as_str()).unwrap_or("") }
    pub fn address(&self) -> net_address::Address {
        let h = |n| self.headers.get(n).and_then(|v: &HeaderValue| v.to_str().ok());
        net_address::client_address(self.peer, h("x-forwarded-for"), h("x-real-ip"))
    }
    pub fn lower(&self) -> String { self.path.to_lowercase() }
    pub fn https(&self) -> bool { self.header("x-forwarded-proto").split(',').next().unwrap_or("").trim() == "https" }
    pub fn valid_query(&self, s: &zod::Schema) -> Result<Map<String, Value>, Fail> { zod::parse(s, &self.query).map_err(Fail::body400) }
    pub fn valid_body(&self, s: &zod::Schema) -> Result<Map<String, Value>, Fail> { zod::parse(s, &self.body).map_err(Fail::body400) }
}

pub struct Resp {
    pub status: StatusCode,
    pub headers: HeaderMap,
    pub body: Body,
    /// Готовые байты — чтобы посчитать ETag, как res.send() в Express
    pub bytes: Option<Bytes>,
    pub etag: bool,
}

impl Resp {
    pub fn new(status: u16) -> Resp {
        Resp { status: StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR), headers: HeaderMap::new(), body: Body::empty(), bytes: None, etag: false }
    }
    pub fn json(v: Value) -> Resp { Resp::raw(200, "application/json; charset=utf-8", v.to_string()) }
    pub fn raw(status: u16, content_type: &str, body: impl Into<Bytes>) -> Resp {
        let mut r = Resp::new(status).set("content-type", content_type);
        r.bytes = Some(body.into());
        r.etag = true;
        r
    }
    pub fn stream(status: u16, body: Body) -> Resp { let mut r = Resp::new(status); r.body = body; r }
    pub fn status(mut self, s: u16) -> Resp { self.status = StatusCode::from_u16(s).unwrap_or(self.status); self }
    pub fn set(mut self, k: &str, v: &str) -> Resp { self.put(k, v); self }
    pub fn put(&mut self, k: &str, v: &str) {
        if let (Ok(k), Ok(v)) = (HeaderName::from_bytes(k.as_bytes()), HeaderValue::from_bytes(v.as_bytes())) { self.headers.insert(k, v); }
    }
    pub fn append(&mut self, k: &'static str, v: &str) {
        if let Ok(v) = HeaderValue::from_bytes(v.as_bytes()) { self.headers.append(k, v); }
    }
}

/// Отказ: код ответа, текст для человека и машинный код
#[derive(Debug, Clone)]
pub struct Fail {
    pub status: u16,
    pub error: String,
    pub code: Option<&'static str>,
    pub retry_after: Option<i64>,
    pub body: Option<Value>,
}
pub type Out = Result<Resp, Fail>;

impl Fail {
    pub fn new(status: u16, error: impl Into<String>) -> Fail { Fail { status, error: error.into(), code: None, retry_after: None, body: None } }
    pub fn code(status: u16, code: &'static str, error: impl Into<String>) -> Fail { Fail { code: Some(code), ..Fail::new(status, error) } }
    pub fn body(status: u16, body: Value) -> Fail { Fail { body: Some(body), ..Fail::new(status, "") } }
    fn body400(b: Value) -> Fail { Fail::body(400, b) }
    pub fn auth() -> Fail { Fail::code(401, "auth_required", "Нужен вход") }
    pub fn too_many(retry: Option<i64>) -> Fail { Fail { retry_after: retry, ..Fail::code(429, "too_many", "Слишком много запросов. Попробуйте позже.") } }
    fn resp(self) -> Resp {
        let b = self.body.unwrap_or_else(|| {
            let mut b = json!({ "success": false, "error": self.error });
            if let Some(c) = self.code { b["code"] = json!(c); }
            b
        });
        let mut r = Resp::json(b).status(self.status);
        if let Some(s) = self.retry_after { r.put("retry-after", &s.to_string()); }
        r
    }
}
/// Внутренние сбои: подробности — в журнал, клиенту — общая фраза
impl From<rusqlite::Error> for Fail {
    fn from(e: rusqlite::Error) -> Fail { eprintln!("❌ БД: {e}"); Fail::new(500, "Внутренняя ошибка сервера") }
}

type Handler = Box<dyn Fn(Arc<Ctx>, Req) -> BoxFuture<'static, Out> + Send + Sync>;
struct Route { method: Method, parts: Vec<String>, names: Vec<Option<String>>, admin: bool, handler: Handler }
#[derive(Default)]
pub struct Router { routes: Vec<Route> }

impl Router {
    fn add(&mut self, method: Method, path: &str, admin: bool, handler: Handler) {
        let parts: Vec<String> = path.split('/').filter(|p| !p.is_empty()).map(|p| p.to_string()).collect();
        let names = parts.iter().map(|p| p.strip_prefix(':').map(String::from)).collect();
        self.routes.push(Route { method, parts: parts.iter().map(|p| p.to_lowercase()).collect(), names, admin, handler });
    }
    /// Обычный обработчик, без ожидания сети
    pub fn on(&mut self, method: Method, path: &str, f: fn(&Arc<Ctx>, &Req) -> Out) {
        self.add(method, path, false, Box::new(move |c, q| Box::pin(async move { f(&c, &q) })));
    }
    pub fn on_admin(&mut self, method: Method, path: &str, f: fn(&Arc<Ctx>, &Req) -> Out) {
        self.add(method, path, true, Box::new(move |c, q| Box::pin(async move { f(&c, &q) })));
    }
    pub fn wait<F: std::future::Future<Output = Out> + Send + 'static>(&mut self, method: Method, path: &str, f: fn(Arc<Ctx>, Req) -> F) {
        self.add(method, path, false, Box::new(move |c, q| Box::pin(f(c, q))));
    }
    pub fn wait_admin<F: std::future::Future<Output = Out> + Send + 'static>(&mut self, method: Method, path: &str, f: fn(Arc<Ctx>, Req) -> F) {
        self.add(method, path, true, Box::new(move |c, q| Box::pin(f(c, q))));
    }
    fn matching<'a>(&'a self, path: &'a str) -> impl Iterator<Item = (&'a Route, Vec<(String, String)>)> + 'a {
        let segs = segments(path);
        self.routes.iter().filter_map(move |r| {
            let segs = segs.as_ref()?;
            if r.parts.len() != segs.len() { return None; }
            let mut params = vec![];
            for (i, s) in segs.iter().enumerate() {
                match &r.names[i] {
                    Some(n) => params.push((n.clone(), percent_encoding::percent_decode_str(s).decode_utf8().ok()?.into_owned())),
                    None => if s.to_lowercase() != r.parts[i] { return None; },
                }
            }
            Some((r, params))
        })
    }
}

/// Части пути. Двойная косая — не наш путь: проверка входа смотрит на начало
/// строки, и «//api/…» не должен находить маршрут в обход неё
pub fn segments(path: &str) -> Option<Vec<&str>> {
    let p = path.strip_prefix('/')?;
    let p = p.strip_suffix('/').unwrap_or(p);
    if p.is_empty() { return (path == "/").then(Vec::new); }
    let s: Vec<&str> = p.split('/').collect();
    (!s.iter().any(|x| x.is_empty())).then_some(s)
}

/// Статика клиента clientId не использует — реестр клиентов ради неё не трогаем
fn is_asset(p: &str) -> bool {
    let l = p.to_lowercase();
    let ext = l.rsplit('.').next().unwrap_or("");
    matches!(ext, "js" | "mjs" | "css" | "map" | "png" | "jpg" | "jpeg" | "gif" | "webp" | "svg" | "ico" | "woff" | "woff2" | "ttf" | "eot" | "html")
        && l.contains('.') && !p.starts_with("/api/") && !p.starts_with("/hls/")
}

/// Чей запрос и можно ли ему: до любого маршрута
fn gates(c: &Ctx, req: &mut Req) -> Result<(), Fail> {
    if !(matches!(req.method, Method::GET | Method::HEAD) && is_asset(&req.path)) { req.client_id = clients::client_id(c, req); }
    access::gate(c, req)?;
    guard::client_gate(c, req)
}

async fn route(c: &Arc<Ctx>, mut req: Req) -> Out {
    let method = if req.method == Method::HEAD { Method::GET } else { req.method.clone() };
    let path = req.path.clone();
    let mut allow: Vec<String> = vec![];
    for (r, params) in c.router.matching(&path) {
        if r.method != method { allow.push(r.method.to_string()); continue; }
        if r.admin { access::require_admin(c, &req)?; }
        req.params = params;
        return (r.handler)(c.clone(), req).await;
    }
    if req.method == Method::OPTIONS && !allow.is_empty() {
        if allow.iter().any(|m| m == "GET") { allow.push("HEAD".into()); }
        return Ok(Resp::raw(200, "text/html; charset=utf-8", allow.join(",")).set("allow", &allow.join(",")));
    }
    if let Some(r) = c.store.serve(c, &req).await { return Ok(r); }
    if let Some(r) = crate::hls::segment(c, &req).await { return r; }
    if let Some(out) = modules::handle(c, &req).await { return out; }
    if method == Method::GET { if let Some(r) = static_file(c, &req, &path).await { return Ok(r); } }
    let mut none = Resp::raw(404, "text/html; charset=utf-8", format!(
        "<!DOCTYPE html>\n<html lang=\"en\">\n<head>\n<meta charset=\"utf-8\">\n<title>Error</title>\n</head>\n<body>\n<pre>Cannot {} {}</pre>\n</body>\n</html>\n",
        req.method, escape(&req.path))).set("content-security-policy", "default-src 'none'");
    none.etag = false;
    Ok(none)
}

fn escape(s: &str) -> String { s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;").replace('\'', "&#39;") }

/// Файл из public: ServeDir не выпускает за пределы папки
pub async fn static_file(c: &Ctx, req: &Req, path: &str) -> Option<Resp> {
    use tower::ServiceExt;
    if path.split('/').any(|p| p.starts_with('.') || p.to_lowercase().starts_with("%2e")) { return None; }
    let mut b = http::Request::builder().method(req.method.clone()).uri(path);
    for h in ["range", "if-modified-since", "if-range", "if-unmodified-since"] { if let Some(v) = req.headers.get(h) { b = b.header(h, v); } }
    let r = tower_http::services::ServeDir::new(&c.cfg.public_dir).oneshot(b.body(Body::empty()).ok()?).await.ok()?;
    if r.status() == 404 || r.status() == 405 { return None; }
    let (p, body) = r.into_parts();
    let mut out = Resp::stream(p.status.as_u16(), Body::new(body));
    out.headers = p.headers;
    let text = match path.rsplit('.').next().unwrap_or("") { "js" | "mjs" => "application/javascript", "css" => "text/css", "html" | "" | "/" => "text/html", "json" => "application/json", _ => "" };
    if !text.is_empty() && out.status != 304 && !out.status.is_redirection() { out.put("content-type", &format!("{text}; charset=UTF-8")); }
    let part = |h: &str| out.headers.get(h).and_then(|v| v.to_str().ok()).unwrap_or("").to_string();
    if out.status == 200 { let tag = format!("W/\"{}\"", js::sha1((part("last-modified") + &part("content-length")).as_bytes())); out.put("etag", &tag); }
    out.put("cache-control", "public, max-age=0");
    Some(out)
}

fn parse_body(headers: &HeaderMap, raw: &Bytes) -> Result<Value, Fail> {
    let ct = headers.get(header::CONTENT_TYPE).and_then(|v| v.to_str().ok()).unwrap_or("").split(';').next().unwrap_or("").trim().to_lowercase();
    if ct != "application/json" || raw.is_empty() { return Ok(json!({})); }
    match serde_json::from_slice::<Value>(raw) {
        Ok(v) if v.is_object() || v.is_array() => Ok(v),
        _ => Err(Fail::new(400, "Некорректный JSON в теле запроса")),
    }
}

/// Одна точка входа для всех запросов
pub async fn serve(c: Arc<Ctx>, peer: IpAddr, r: http::Request<Body>) -> http::Response<Body> {
    let (p, body) = r.into_parts();
    let raw_query = p.uri.query().unwrap_or("").to_string();
    let mut req = Req {
        method: p.method, path: p.uri.path().to_string(), query: Value::Object(js::parse_query(&raw_query)), raw_query, headers: p.headers,
        raw_body: Bytes::new(), body: json!({}), peer, params: vec![], client_id: String::new(), session: OnceLock::new(),
    };
    let lower = req.lower();
    let none_match = req.header("if-none-match").to_string();
    let is_get = matches!(req.method, Method::GET | Method::HEAD);
    let cors = guard::cors(&req);
    let label = format!("{} {}", req.method, req.path);

    let mut early = true;
    let (mut seen, mut visit) = (None, None);
    let result = if req.method == Method::OPTIONS && cors.answers() {
        Ok(Resp::new(204).set("content-length", "0"))
    } else if guard::is_bot(&req) {
        Err(Fail::code(403, "bot", "Доступ запрещён"))
    } else {
        let read = if is_get { Ok(Bytes::new()) } else { axum::body::to_bytes(body, BODY_LIMIT).await.map_err(|_| Fail::new(413, "request entity too large")) };
        match read.and_then(|raw| { let v = parse_body(&req.headers, &raw)?; Ok((raw, v)) }) {
            Ok((raw, v)) => {
                req.raw_body = raw;
                req.body = v;
                let pass = gates(&c, &mut req);
                seen = crate::online::seen(&c, &req);
                visit = clients::visit(&req);
                match pass { Ok(()) => { early = false; route(&c, req).await } Err(e) => Err(e) }
            }
            Err(e) => Err(e),
        }
    };
    let mut out = result.unwrap_or_else(|f| { if f.status >= 500 { eprintln!("❌ [{label}] {}", f.error); } f.resp() });
    if let Some(s) = seen { crate::online::record(&c, s, out.status.as_u16()); }
    if let Some(v) = visit.filter(|_| out.status.as_u16() < 400) { clients::record(&c, v); }

    if !lower.starts_with("/hls") { out.put("x-content-type-options", "nosniff"); }
    if lower.starts_with("/potate") || lower.starts_with("/api/admin") {
        out.put("x-frame-options", "DENY");
        out.put("referrer-policy", "no-referrer");
    }
    // Ответ зависит от адреса страницы и от того, умеет ли клиент сжатие, —
    // кэши по пути должны это знать
    let own = out.headers.remove(header::VARY);
    cors.apply(&mut out);
    if let Some(v) = own { out.headers.append(header::VARY, v); }
    if !early && crate::is_text(&out.headers) { out.append("vary", "Accept-Encoding"); }
    let vary: Vec<&str> = out.headers.get_all(header::VARY).iter().filter_map(|v| v.to_str().ok()).collect();
    if vary.len() > 1 { let v = vary.join(", "); out.put("vary", &v); }
    // Замер скорости со сжатием показал бы не скорость сети
    if lower.starts_with("/api/speedtest") { out.put("content-encoding", "identity"); }

    if let Some(b) = out.bytes.take() {
        if out.etag && !out.headers.contains_key(header::ETAG) {
            use base64::Engine;
            use sha1::Digest;
            let h = base64::engine::general_purpose::STANDARD.encode(sha1::Sha1::digest(&b));
            out.put("etag", &format!("W/\"{:x}-{}\"", b.len(), &h[..27]));
        }
        let tag = out.headers.get(header::ETAG).and_then(|v| v.to_str().ok()).unwrap_or("").trim_start_matches("W/").to_string();
        if is_get && out.status == 200 && !tag.is_empty() && none_match.split(',').any(|t| t.trim().trim_start_matches("W/") == tag || t.trim() == "*") {
            out.status = StatusCode::NOT_MODIFIED;
            out.headers.remove(header::CONTENT_TYPE);
        } else {
            out.body = Body::from(b);
        }
    } else if is_get && out.status == 200 && out.headers.get(header::ETAG).is_some_and(|t| t.to_str().is_ok_and(|t| none_match.split(',').any(|x| x.trim() == t))) {
        out.status = StatusCode::NOT_MODIFIED;
        out.body = Body::empty();
        out.headers.remove(header::CONTENT_LENGTH);
    }
    let mut res = http::Response::new(out.body);
    *res.status_mut() = out.status;
    *res.headers_mut() = out.headers;
    res
}

#[cfg(test)]
mod tests {
    use super::segments;
    #[test]
    fn paths() {
        assert_eq!(segments("/"), Some(vec![]));
        assert_eq!(segments("/api/history/"), Some(vec!["api", "history"]));
        for p in ["//api/history", "/api//history", "/api/history//", "//", "api"] { assert_eq!(segments(p), None, "{p}"); }
    }
}
