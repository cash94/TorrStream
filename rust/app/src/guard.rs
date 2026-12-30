//! Чьи это данные, куда серверу можно ходить и кому отвечать (services/guard.js).
use crate::ctx::Ctx;
use crate::http::{Fail, Req, Resp};
use crate::js::now_ms;
use crate::limiter::Limiter;
use crate::net_address::{self as na};
use crate::{access, clients, zod};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::net::IpAddr;
use std::sync::{Arc, LazyLock, Mutex};
use url::Url;

const HOUR: i64 = 3_600_000;
const UNKNOWN_IDS_LIMIT: usize = 60;
const MIRROR_ORIGIN: &str = "https://cash94.github.io";

fn env_list(name: &str) -> Vec<String> {
    std::env::var(name).unwrap_or_default().split(',').map(|s| s.trim().to_lowercase()).filter(|s| !s.is_empty()).collect()
}
static EXTRA_ORIGINS: LazyLock<Vec<String>> = LazyLock::new(|| env_list("TORRSTREAM_ORIGINS"));
static EXTRA_HOSTS: LazyLock<Vec<String>> = LazyLock::new(|| env_list("TORRSTREAM_HOSTS"));

#[derive(Default)]
pub struct Guard {
    unknown: Mutex<HashMap<String, (HashSet<String>, i64)>>,
    limits: Mutex<HashMap<&'static str, Arc<Limiter>>>,
    saved: Mutex<(i64, HashSet<String>)>,
}

fn is_home_hostname(host: &str) -> bool {
    if let Some(ip) = na::parse_ip(host) { return na::is_loopback(&ip) || na::is_private(&ip); }
    !host.contains('.') || [".local", ".lan", ".home", ".internal", ".localdomain", ".localhost", ".home.arpa"].iter().any(|s| host.ends_with(s))
}

/// Имя сервера в запросе — адрес или домашнее имя (защита от DNS rebinding)
pub fn trusted_host(q: &Req) -> bool {
    let h = q.header("host");
    if h.is_empty() { return true; }
    let Some(host) = Url::parse(&format!("http://{h}")).ok().and_then(|u| u.host_str().map(|s| s.to_lowercase())) else { return false };
    na::parse_ip(&host).is_some() || is_home_hostname(&host) || EXTRA_HOSTS.contains(&host)
}

/// Origin — наша страница, зеркало, приложение на ТВ или домашний адрес
pub fn trusted_origin(q: &Req) -> bool {
    if !q.headers.contains_key("origin") { return true; }
    let o = q.header("origin").to_lowercase();
    if o.is_empty() { return true; }
    if o == MIRROR_ORIGIN || EXTRA_ORIGINS.contains(&o) { return true; }
    if o == "null" || o.starts_with("file://") {
        let ua = q.header_lossy("user-agent").to_lowercase();
        return ["tizen", "web0s", "webos", "vidaa", "smart-tv"].iter().any(|t| ua.contains(t));
    }
    let Ok(u) = Url::parse(&o) else { return false };
    let Some(host) = u.host_str() else { return false };
    let full = u.port().map(|p| format!("{host}:{p}")).unwrap_or_else(|| host.to_string());
    full == q.header("host").to_lowercase() || is_home_hostname(host)
}

/// Что ответить чужим сайтам в браузере
pub enum Cors { Trusted(Option<String>), Any, Closed }
impl Cors {
    pub fn answers(&self) -> bool { !matches!(self, Cors::Closed) }
    pub fn apply(&self, r: &mut Resp) {
        match self {
            Cors::Closed => return,
            Cors::Any => r.put("access-control-allow-origin", "*"),
            Cors::Trusted(o) => {
                if let Some(o) = o { r.put("access-control-allow-origin", o); }
                r.append("vary", "Origin");
                r.put("access-control-allow-credentials", "true");
            }
        }
        if r.status == 204 && r.headers.get("content-length").is_some_and(|v| v == "0") {
            r.put("access-control-allow-methods", "GET, POST, PUT, DELETE, OPTIONS");
            r.put("access-control-allow-headers", "Origin, X-Requested-With, Content-Type, Accept, Range, Authorization");
        }
        r.put("access-control-expose-headers", "Content-Length, Content-Range, X-Content-Duration");
    }
}
pub fn cors(q: &Req) -> Cors {
    if trusted_origin(q) { return Cors::Trusted(q.headers.get("origin").and_then(|v| v.to_str().ok()).map(String::from)); }
    if !q.address().home() || q.lower().starts_with("/msx/") { Cors::Any } else { Cors::Closed }
}

/// Роботы, которым можно: поисковики, картинка ссылки в мессенджерах, проверка доступности
const GOOD_BOTS: [&str; 15] = ["googlebot", "yandex", "bingbot", "duckduckbot", "mail.ru_bot", "applebot", "baiduspider", "seznambot",
    "telegrambot", "discordbot", "slackbot", "twitterbot", "facebookexternalhit", "linkedinbot", "uptimerobot"];
/// Роботы и сканеры, которые так себя и называют
const BAD_BOTS: [&str; 25] = ["bot", "crawl", "spider", "scan", "censys", "zgrab", "nmap", "nikto", "sqlmap", "nuclei", "gobuster", "dirbuster", "scrapy", "httrack", "expanse", "paloalto",
    "internet-measurement", "internetmeasurement", "l9explore", "l9tcpid", "leakix", "shodan", "netcraft", "headlesschrome", "chatgpt-user"];
fn bad_agent(ua: &str) -> bool {
    // Cubot — марка телефонов
    let ua = ua.to_lowercase().replace("cubot", "");
    BAD_BOTS.iter().any(|b| ua.contains(b)) && !GOOD_BOTS.iter().any(|b| ua.contains(b))
}
/// Адреса, которых у сервера нет: их перебирают в поисках чужих дыр
fn trap(path: &str) -> bool {
    if path.starts_with("/api/") || path.starts_with("/hls") { return false; }
    let mut parts = path.split('/').filter(|s| !s.is_empty());
    let first = path.trim_start_matches('/').split('/').next().unwrap_or("");
    let ext = path.trim_end_matches('/').rsplit('/').next().and_then(|f| f.rsplit_once('.')).map_or("", |x| x.1);
    matches!(ext, "php" | "php7" | "phtml" | "asp" | "aspx" | "jsp" | "cgi" | "env" | "sql" | "bak")
        || matches!(first, "cgi-bin" | "phpmyadmin" | "pma" | "vendor" | "actuator" | "boaform" | "hnap1" | "solr" | "owa" | "geoserver" | "_ignition" | "wordpress")
        || parts.any(|s| (s.starts_with('.') && s != ".well-known") || s.starts_with("%2e") || s.starts_with("wp-"))
}
/// Робот или сканер из интернета. Домашних не трогаем: там могут быть свои программы
pub fn is_bot(q: &Req) -> bool { !q.address().home() && (trap(&q.lower()) || bad_agent(&q.header_lossy("user-agent"))) }

/// Не больше max запросов с адреса за окно
pub fn rate_limit(c: &Ctx, q: &Req, name: &'static str, max: u32, window: i64) -> Result<(), Fail> {
    let l = c.guard.limits.lock().unwrap().entry(name).or_insert_with(|| Arc::new(Limiter::new(window, max))).clone();
    let key = q.address().text();
    if l.take(&key) { Ok(()) } else { Err(Fail::too_many(Some(l.retry_after(&key)))) }
}

/// Запрос из дома: адрес, имя сервера и страница — свои
pub fn is_home(q: &Req) -> bool {
    let a = q.address();
    if !trusted_origin(q) || (!a.proxied && !trusted_host(q)) { return false; }
    a.ip.is_some_and(|ip| if na::is_loopback(&ip) { !a.proxied } else { na::is_private(&ip) })
}
pub fn is_privileged(c: &Ctx, q: &Req) -> bool { is_home(q) || access::session(c, q).is_some_and(|s| s.role == "admin") }

/// Данные учётки — только с её входом или администратору
pub fn can_use_client(c: &Ctx, q: &Req, id: &str) -> Result<bool, Fail> {
    if c.db.one("SELECT user_id FROM users WHERE data_id = ?", &[&id])?.is_none() { return Ok(true); }
    Ok(access::session(c, q).is_some_and(|s| s.role == "admin" || s.data_id == id))
}

fn known_id(c: &Ctx, q: &Req, id: &str) -> bool {
    if clients::get(c, id).is_some() { return true; }
    let now = now_ms();
    let mut m = c.guard.unknown.lock().unwrap();
    if m.len() > 10000 { m.retain(|_, v| now <= v.1); }
    let seen = m.entry(q.address().text()).or_insert_with(|| (HashSet::new(), now + HOUR));
    if now > seen.1 { *seen = (HashSet::new(), now + HOUR); }
    if seen.0.contains(id) { return true; }
    if seen.0.len() >= UNKNOWN_IDS_LIMIT { return false; }
    seen.0.insert(id.to_string());
    true
}

/// Чужой clientId в адресе или теле запроса — отказ, до маршрутов
pub fn client_gate(c: &Ctx, q: &Req) -> Result<(), Fail> {
    let p = q.lower();
    if !p.starts_with("/api/") && !p.starts_with("/hls") { return Ok(()); }
    for v in [q.query.get("clientId"), q.body.get("clientId")].into_iter().flatten() {
        let id = match v {
            Value::Null => continue,
            Value::String(s) if s.is_empty() => continue,
            Value::String(s) => s,
            _ => return Err(Fail::new(400, "Некорректный clientId")),
        };
        if !zod::valid_key(id) { continue; }
        // Вход проходит всегда: слить ли данные устройства, решают учётки
        if !p.starts_with("/api/account/") && !can_use_client(c, q, id)? { return Err(Fail::code(403, "foreign_client", "Нужен вход в этот аккаунт")); }
        if !known_id(c, q, id) { return Err(Fail::too_many(None)); }
    }
    Ok(())
}

/// Адреса TorrServer, сохранённые из дома или администратором
fn trusted_torrservers(c: &Ctx) -> HashSet<String> {
    let mut s = c.guard.saved.lock().unwrap();
    if now_ms() - s.0 > 30_000 {
        // Только адреса: вся таблица устройств — это десятки тысяч строк
        let rows = c.db.read("SELECT DISTINCT torrent_server FROM clients WHERE torrent_server IS NOT NULL", &[]).unwrap_or_default();
        let set = rows.iter().filter_map(|r| {
            let ts: Value = serde_json::from_str(r["torrent_server"].as_str()?).ok()?;
            if ts.get("external").is_some_and(|v| v == true) { return None; }
            Some(Url::parse(ts.get("url")?.as_str()?).ok()?.origin().ascii_serialization())
        }).collect();
        *s = (now_ms(), set);
    }
    s.1.clone()
}
pub fn forget_torrservers(c: &Ctx) { c.guard.saved.lock().unwrap().0 = 0; }

pub async fn resolve(u: &Url) -> Result<Vec<IpAddr>, Fail> {
    let host = u.host_str().unwrap_or("");
    if let Some(ip) = na::parse_ip(host) { return Ok(vec![ip]); }
    let list: Vec<IpAddr> = tokio::net::lookup_host((host, 80)).await.map(|i| i.map(|a| na::unmap(a.ip())).collect()).unwrap_or_default();
    if list.is_empty() { Err(Fail::code(400, "bad_url", "Адрес не найден")) } else { Ok(list) }
}

/// Адрес, по которому серверу можно сходить ради этого запроса, и IP, на
/// которые он указывает: соединяться нужно именно с ними.
pub async fn check_upstream(c: &Ctx, q: &Req, raw: &str) -> Result<(Url, Vec<IpAddr>), Fail> {
    let bad = || Fail::code(400, "bad_url", "Некорректный URL");
    let u = Url::parse(raw).map_err(|_| bad())?;
    if !matches!(u.scheme(), "http" | "https") { return Err(bad()); }
    let ips = resolve(&u).await?;
    if ips.iter().any(na::is_forbidden) { return Err(Fail::code(403, "forbidden_target", "Адрес запрещён")); }
    if !ips.iter().any(na::is_internal) || is_privileged(c, q) || trusted_torrservers(c).contains(&u.origin().ascii_serialization()) { return Ok((u, ips)); }
    Err(Fail::code(403, "forbidden_target", "Адрес домашней сети: сохраните TorrServer из дома или под администратором"))
}

/// Клиент, который соединится только с проверенными адресами и не пойдёт по
/// перенаправлению: имя, сменившее IP после проверки, его не обманет.
pub fn pinned_client(u: &Url, ips: &[IpAddr], timeout: std::time::Duration) -> Result<reqwest::Client, Fail> {
    pinned(u, ips).timeout(timeout).build().map_err(|e| Fail::new(500, e.to_string()))
}
pub fn pinned(u: &Url, ips: &[IpAddr]) -> reqwest::ClientBuilder {
    let addrs: Vec<std::net::SocketAddr> = ips.iter().map(|i| (*i, 0).into()).collect();
    reqwest::Client::builder().user_agent(crate::config::USER_AGENT).redirect(reqwest::redirect::Policy::none()).no_proxy().resolve_to_addrs(u.host_str().unwrap_or(""), &addrs)
}

#[cfg(test)]
mod tests {
    use super::{bad_agent, trap};
    #[test]
    fn bots() {
        for u in ["Mozilla/5.0 (compatible; CensysInspect/1.1; +https://about.censys.io/)", "Mozilla/5.0 zgrab/0.x", "Mozilla/5.0 AppleWebKit/537.36 (compatible; GPTBot/1.2)", "Mozilla/5.0 (compatible; AhrefsBot/7.0)",
            "Mozilla/5.0 (X11; Linux x86_64) HeadlessChrome/140.0 Safari/537.36", "Mozilla/5.0 (Linux; Android 5.0) (compatible; Bytespider)"] { assert!(bad_agent(u), "{u}"); }
        for u in ["", "okhttp/3.12.13", "curl/8.5", "VLC/3.0.20 LibVLC/3.0.20", "Go-http-client/1.1", "Lavf/60.3.100", "TorrStream Server", "Mozilla/5.0 (SMART-TV; Linux; Tizen 6.5) Version/6.5 TV Safari/537.36",
            "Mozilla/5.0 (Web0S; Linux/SmartTV) Chrome/79 Safari/537.36", "Mozilla/5.0 (Linux; Android 11; CUBOT P40) Chrome/120.0 Mobile", "Mozilla/5.0 (Windows NT 10.0) Chrome/130 YaBrowser/24 Safari/537.36",
            "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)", "Mozilla/5.0 (compatible; YandexBot/3.0; +http://yandex.com/bots)", "TelegramBot (like TwitterBot)"] { assert!(!bad_agent(u), "{u}"); }
    }
    #[test]
    fn traps() {
        for p in ["/.env", "/.git/config", "/api.php", "/wp-login.php", "/blog/wp-includes/x.js", "/vendor/phpunit/x", "/cgi-bin/luci", "/index.php/", "/%2eenv", "/backup.sql"] { assert!(trap(p), "{p}"); }
        for p in ["/", "/potate", "/robots.txt", "/.well-known/acme-challenge/x", "/js/player.js", "/msx/start.json", "/hls/a/.x", "/api/history", "/catalog-worker.js", "/favicon.ico"] { assert!(!trap(p), "{p}"); }
    }
}
