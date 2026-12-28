//! Вход по логину и паролю: какие пути закрыты, чья сессия у запроса, код для
//! первого администратора. Правила — из services/access.js.
use crate::ctx::Ctx;
use crate::http::{Fail, Req, Resp};
use crate::js::{self, now_ms};
use crate::{guard, net_address as na, zod};
use subtle::ConstantTimeEq;

const COOKIE: &str = "ts_auth";
const SESSION_TOUCH_MS: i64 = 3_600_000;
const PROTECTED: &[&str] = &["/api/", "/hls", "/msx", "/status", "/video-info"];
/// Служебные маршруты, открытые всегда
const PUBLIC: &[&str] = &[
    "/api/version", "/api/auth/status", "/api/account/login", "/api/account/me", "/api/account/logout", "/api/account/register",
    "/api/account/recover/check", "/api/account/recover/reset", "/api/admin/state", "/api/admin/setup", "/api/smarthub/preview",
];

#[derive(Clone, Debug)]
pub struct Session { pub user_id: i64, pub login: String, pub data_id: String, pub role: String }
pub struct Settings { pub auth: bool, pub allow_lan: bool, pub proxies: Vec<String> }

fn is_token(t: &str) -> bool { zod::matches("^[a-fA-F0-9]{64}$", t) }

pub fn bearer(q: &Req) -> Option<String> {
    let h = q.header("authorization");
    let (scheme, t) = h.split_once(char::is_whitespace)?;
    (scheme.eq_ignore_ascii_case("bearer") && is_token(t.trim_start())).then(|| t.trim_start().to_string())
}
/// Токен сессии: Authorization: Bearer или cookie ts_auth
pub fn token(q: &Req) -> Option<String> {
    bearer(q).or_else(|| {
        let c = q.header_lossy("cookie");
        let v = c.split(';').rev().find_map(|p| p.split_once('=').filter(|(k, _)| k.trim() == COOKIE).map(|(_, v)| v.trim().to_string()))?;
        is_token(&v).then_some(v)
    })
}

/// Чей это токен. Время последнего входа двигаем не чаще раза в час
pub fn by_token(c: &Ctx, token: Option<&str>) -> Option<Session> {
    let hash = js::sha256(token.filter(|t| is_token(t))?);
    let r = c.db.one("SELECT s.user_id, s.last_seen, u.login, u.data_id, u.role FROM sessions s JOIN users u ON u.user_id = s.user_id WHERE s.token_hash = ?", &[&hash]).ok()??;
    if now_ms() - r["last_seen"].as_i64().unwrap_or(0) > SESSION_TOUCH_MS {
        let _ = c.db.exec("UPDATE sessions SET last_seen = ? WHERE token_hash = ?", &[&now_ms(), &hash]);
    }
    let s = |k: &str| r[k].as_str().unwrap_or("").to_string();
    Some(Session { user_id: r["user_id"].as_i64()?, login: s("login"), data_id: s("data_id"), role: if s("role").is_empty() { "user".into() } else { s("role") } })
}
pub fn session(c: &Ctx, q: &Req) -> Option<Session> { q.session.get_or_init(|| by_token(c, token(q).as_deref())).clone() }

pub fn proxies(c: &Ctx) -> Vec<String> {
    let text = crate::config::var("TORRSTREAM_TRUSTED_PROXIES").or_else(|| c.db.meta("access_trusted_proxies")).unwrap_or_default();
    text.split(|ch: char| ch.is_whitespace() || ch == ',' || ch == ';').filter(|s| !s.is_empty()).map(String::from).collect()
}
pub fn settings(c: &Ctx) -> Settings {
    Settings {
        auth: c.db.meta("access_auth_enabled").as_deref() == Some("1"),
        allow_lan: c.db.meta("access_allow_lan").as_deref() != Some("0"),
        proxies: proxies(c),
    }
}

/// Запрос «свой»: с самого сервера напрямую или из домашней сети, если разрешено
pub fn is_local(c: &Ctx, q: &Req) -> bool {
    guard::is_home(q) && (q.address().ip.is_some_and(|i| na::is_loopback(&i)) || settings(c).allow_lan)
}
pub fn is_self(q: &Req) -> bool { guard::is_home(q) && q.address().ip.is_some_and(|i| na::is_loopback(&i)) }
pub fn allowed(c: &Ctx, q: &Req) -> bool { !settings(c).auth || is_local(c, q) || session(c, q).is_some() }

pub fn is_protected(path: &str) -> bool {
    let p = path.to_lowercase();
    let p = if p.len() > 1 { p.trim_end_matches('/') } else { &p };
    !PUBLIC.contains(&p) && PROTECTED.iter().any(|pre| p == pre.trim_end_matches('/') || p.starts_with(pre))
}
pub fn gate(c: &Ctx, q: &Req) -> Result<(), Fail> {
    if q.method == http::Method::OPTIONS || !is_protected(&q.path) || allowed(c, q) { Ok(()) } else { Err(Fail::auth()) }
}
pub fn require_admin(c: &Ctx, q: &Req) -> Result<Session, Fail> {
    match session(c, q) {
        None => Err(Fail::code(401, "auth_required", "Нужен вход администратора")),
        Some(s) if s.role != "admin" => Err(Fail::code(403, "forbidden", "Доступ запрещен")),
        Some(s) => Ok(s),
    }
}

pub fn set_cookie(q: &Req, r: &mut Resp, token: &str) {
    r.append("set-cookie", &format!("{COOKIE}={token}; Path=/; Max-Age=31536000; HttpOnly; SameSite=Lax{}", if q.https() { "; Secure" } else { "" }));
}
pub fn clear_cookie(r: &mut Resp) { r.append("set-cookie", &format!("{COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax")); }

pub fn has_admin(c: &Ctx) -> bool { c.db.count("SELECT COUNT(*) FROM users WHERE role = 'admin'", &[]) > 0 }

/// Код для первого администратора виден только в журнале сервера
pub fn refresh_setup_code(c: &Ctx) -> Option<String> {
    let mut code = c.setup_code.lock().unwrap();
    if has_admin(c) { *code = None; }
    else if code.is_none() {
        let fresh = js::random_hex(4).to_uppercase();
        println!("🔑 Администратор ещё не создан. Код для создания в /potate (не с самого сервера и не из домашней сети): {fresh}");
        *code = Some(fresh);
    }
    code.clone()
}
pub fn check_setup_code(c: &Ctx, q: &Req, given: &str) -> bool {
    match refresh_setup_code(c) {
        Some(code) if !is_local(c, q) => code.as_bytes().ct_eq(given.trim().to_uppercase().as_bytes()).into(),
        _ => true,
    }
}

#[cfg(test)]
mod tests {
    use super::is_protected;
    #[test]
    fn paths() {
        for p in ["/api/history", "/API/History", "/hls/x.ts", "/HLS", "/status/", "/Video-Info", "/msx/start.json", "/api/admin/users"] { assert!(is_protected(p), "{p}"); }
        for p in ["/", "/potate", "/api/version", "/API/Version/", "/api/account/login", "/js/app.js"] { assert!(!is_protected(p), "{p}"); }
    }
}
