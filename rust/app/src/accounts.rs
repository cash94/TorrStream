//! Учётные записи: регистрация, вход, восстановление, управление из админки.
use crate::access::{self, Session};
use crate::clients;
use crate::ctx::Ctx;
use crate::db::{self, exec};
use crate::guard;
use crate::http::{Fail, Out, Req, Resp, Router};
use crate::js::{self, now_ms};
use crate::limiter::Limiter;
use crate::{schemas, zod};
use http::Method;
use serde_json::{json, Map, Value};
use std::sync::Arc;
use subtle::ConstantTimeEq;

const ALPHABET: &[u8] = b"ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

pub struct Limits { attempts: Limiter, registrations: Limiter, login_fails: Limiter }
impl Default for Limits {
    fn default() -> Self {
        Limits { attempts: Limiter::new(600_000, 10), registrations: Limiter::new(3_600_000, 5), login_fails: Limiter::new(3_600_000, 100) }
    }
}

fn check_limit(l: &Limiter, key: &str) -> Result<(), Fail> {
    if l.take(key) { return Ok(()); }
    Err(Fail { retry_after: Some(l.retry_after(key)), ..Fail::code(429, "too_many", "Слишком много попыток. Попробуйте позже.") })
}
fn valid_login(s: &str) -> bool { zod::matches("^[A-Za-z0-9]{3,32}$", s) }
fn check_login(s: &str) -> Result<(), Fail> { if valid_login(s) { Ok(()) } else { Err(Fail::code(400, "bad_login", "Логин: от 3 до 32 латинских букв и цифр")) } }
fn check_password(s: &str) -> Result<(), Fail> { if (6..=128).contains(&js::len(s)) { Ok(()) } else { Err(Fail::code(400, "bad_password", "Пароль: от 6 до 128 символов")) } }

async fn scrypt(password: String, salt: Vec<u8>, n: u64, r: u32, p: u32, len: usize) -> Option<Vec<u8>> {
    if !n.is_power_of_two() || !(2..=1 << 20).contains(&n) || r > 32 || p > 16 || !(16..=128).contains(&len) { return None; }
    tokio::task::spawn_blocking(move || {
        let mut out = vec![0u8; len];
        let params = ::scrypt::Params::new(n.trailing_zeros() as u8, r, p, 32).ok()?;
        ::scrypt::scrypt(password.as_bytes(), &salt, &params, &mut out).ok()?;
        Some(out)
    }).await.ok()?
}
/// scrypt$N$r$p$соль$хеш — как в базе сервера на Node
async fn hash_password(password: &str) -> Result<String, Fail> {
    let salt = js::random_hex(16);
    let key = scrypt(password.into(), hex::decode(&salt).unwrap(), 16384, 8, 1, 64).await.ok_or_else(|| Fail::new(500, "Внутренняя ошибка сервера"))?;
    Ok(format!("scrypt$16384$8$1${salt}${}", hex::encode(key)))
}
async fn verify_password(password: &str, stored: &str) -> bool {
    let p: Vec<&str> = stored.split('$').collect();
    if p.len() != 6 || p[0] != "scrypt" { return false; }
    let (Ok(n), Ok(r), Ok(par), Ok(salt), Ok(want)) = (p[1].parse(), p[2].parse(), p[3].parse(), hex::decode(p[4]), hex::decode(p[5])) else { return false };
    scrypt(password.into(), salt, n, r, par, want.len()).await.is_some_and(|k| k.ct_eq(&want).into())
}
fn recovery_code() -> String {
    let b = hex::decode(js::random_hex(8)).unwrap();
    let s: String = b.iter().map(|x| ALPHABET[*x as usize % ALPHABET.len()] as char).collect();
    format!("{}-{}", &s[..4], &s[4..])
}
fn normalize_code(s: &str) -> String { s.to_uppercase().chars().filter(|c| c.is_ascii_alphanumeric()).collect() }

fn text(u: &Value, k: &str) -> String { u[k].as_str().unwrap_or("").into() }
fn by_login(c: &Ctx, login: &str) -> db::R<Option<Value>> { c.db.one("SELECT * FROM users WHERE login_lc = ?", &[&login.to_lowercase()]) }
fn by_id(c: &Ctx, id: i64) -> Result<Value, Fail> { c.db.one("SELECT * FROM users WHERE user_id = ?", &[&id])?.ok_or_else(|| Fail::code(404, "not_found", "Пользователь не найден")) }

/// История, таймкоды, дорожки и избранное устройства — в учётку; свежее побеждает
pub fn merge(t: &rusqlite::Connection, from: &str, to: &str) -> db::R<()> {
    db::ensure_client(t, to)?;
    exec(t, "INSERT INTO timecodes (client_id, hash, file_id, timecode, duration, updated_at)
        SELECT ?, hash, file_id, timecode, duration, updated_at FROM timecodes WHERE client_id = ?
        ON CONFLICT(client_id, hash, file_id) DO UPDATE SET timecode = excluded.timecode, duration = excluded.duration, updated_at = excluded.updated_at
        WHERE COALESCE(excluded.updated_at, 0) > COALESCE(timecodes.updated_at, 0)", &[&to, &from])?;
    exec(t, "INSERT INTO media_timecodes (client_id, media_key, timecode, duration, hash, file_id, updated_at)
        SELECT ?, media_key, timecode, duration, hash, file_id, updated_at FROM media_timecodes WHERE client_id = ?
        ON CONFLICT(client_id, media_key) DO UPDATE SET timecode = excluded.timecode, duration = excluded.duration, hash = excluded.hash,
        file_id = excluded.file_id, updated_at = excluded.updated_at
        WHERE COALESCE(excluded.updated_at, 0) > COALESCE(media_timecodes.updated_at, 0)", &[&to, &from])?;
    exec(t, "INSERT INTO timecode_links (client_id, hash, file_id, media_key, updated_at)
        SELECT ?, hash, file_id, media_key, updated_at FROM timecode_links WHERE client_id = ?
        ON CONFLICT(client_id, hash, file_id) DO UPDATE SET media_key = excluded.media_key, updated_at = excluded.updated_at
        WHERE COALESCE(excluded.updated_at, 0) > COALESCE(timecode_links.updated_at, 0)", &[&to, &from])?;
    exec(t, "INSERT INTO media_prefs (client_id, hash, file_id, audio_track, subtitle_track, updated_at)
        SELECT ?, hash, file_id, audio_track, subtitle_track, updated_at FROM media_prefs WHERE client_id = ?
        ON CONFLICT(client_id, hash, file_id) DO UPDATE SET audio_track = COALESCE(excluded.audio_track, media_prefs.audio_track),
        subtitle_track = COALESCE(excluded.subtitle_track, media_prefs.subtitle_track), updated_at = excluded.updated_at
        WHERE COALESCE(excluded.updated_at, 0) > COALESCE(media_prefs.updated_at, 0)", &[&to, &from])?;
    let moved = exec(t, "INSERT INTO history (client_id, tmdb_id, media_type, title, poster_path, watched_at)
        SELECT ?, tmdb_id, media_type, title, poster_path, watched_at FROM history WHERE client_id = ?
        ON CONFLICT(client_id, tmdb_id, media_type) DO UPDATE SET title = excluded.title, poster_path = excluded.poster_path, watched_at = excluded.watched_at
        WHERE COALESCE(excluded.watched_at, 0) > COALESCE(history.watched_at, 0)", &[&to, &from])?;
    if moved > 0 { crate::history::trim(t, to, now_ms())?; }
    exec(t, "INSERT INTO favorites (client_id, tmdb_id, media_type, title, poster_path, vote_average, release_date, added_at)
        SELECT ?, tmdb_id, media_type, title, poster_path, vote_average, release_date, added_at FROM favorites WHERE client_id = ?
        ON CONFLICT(client_id, tmdb_id, media_type) DO UPDATE SET title = excluded.title, poster_path = excluded.poster_path,
        vote_average = excluded.vote_average, release_date = excluded.release_date, added_at = excluded.added_at
        WHERE COALESCE(excluded.added_at, 0) > COALESCE(favorites.added_at, 0)", &[&to, &from])?;
    Ok(())
}
/// Данные устройства — в учётку. Ошибка слияния вход не срывает
fn bring_device(c: &Ctx, device: Option<&str>, data_id: &str) {
    let Some(device) = device.filter(|d| !d.is_empty() && *d != data_id) else { return };
    if let Err(e) = c.db.tx(|t| merge(t, device, data_id)) { eprintln!("[accounts] Слияние данных устройства не удалось: {e}"); return; }
    let Some(from) = clients::get(c, device) else { return };
    if js::str_or(from["torrentServer"].get("url")).is_empty() { return; }
    let mut to = clients::get(c, data_id).unwrap_or_else(|| json!({ "firstSeen": now_ms() }));
    if to.get("torrentServer").is_some_and(|t| !js::str_or(t.get("url")).is_empty()) { return; }
    to["torrentServer"] = from["torrentServer"].clone();
    to["lastSeen"] = json!(now_ms());
    let _ = clients::save(c, data_id, to);
}

fn open_session(c: &Ctx, user_id: i64, q: &Req) -> Result<String, Fail> {
    let token = js::random_hex(32);
    let ua = q.header_lossy("user-agent");
    let ua = (!ua.is_empty()).then(|| js::cut(&ua, 200));
    let now = now_ms();
    c.db.exec("INSERT INTO sessions (token_hash, user_id, created_at, last_seen, user_agent) VALUES (?, ?, ?, ?, ?)", &[&js::sha256(&token), &user_id, &now, &now, &ua])?;
    c.db.exec("UPDATE users SET last_login = ? WHERE user_id = ?", &[&now, &user_id])?;
    Ok(token)
}

async fn create_user(c: &Ctx, login: &str, password: &str, role: &str) -> Result<(Value, String), Fail> {
    let taken = || Fail::code(409, "login_taken", "Этот логин уже занят");
    if by_login(c, login)?.is_some() { return Err(taken()); }
    let hash = hash_password(password).await?;
    let data_id = format!("u{}", js::random_hex(16));
    for _ in 0..3 {
        let code = recovery_code();
        let now = now_ms();
        let r = c.db.insert("INSERT INTO users (login, login_lc, password_hash, recovery_hash, data_id, created_at, last_login, role) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            &[&login, &login.to_lowercase(), &hash, &js::sha256(&normalize_code(&code)), &data_id, &now, &now, &role]);
        match r {
            Ok(id) => return Ok((by_id(c, id)?, code)),
            Err(e) if e.to_string().contains("UNIQUE") => if by_login(c, login)?.is_some() { return Err(taken()); },
            Err(e) => return Err(e.into()),
        }
    }
    Err(Fail::code(500, "internal", "Не удалось создать учётную запись"))
}

/// Устройство, данные которого можно слить в учётку: чужое — нельзя
fn own_device(c: &Ctx, q: &Req, v: &Map<String, Value>) -> Result<Option<String>, Fail> {
    match v.get("clientId").and_then(|x| x.as_str()) { Some(id) if guard::can_use_client(c, q, id)? => Ok(Some(id.into())), _ => Ok(None) }
}
fn done(q: &Req, mut v: Value) -> Out {
    let token = v.get("token").and_then(|t| t.as_str()).map(String::from);
    let mut out = json!({ "success": true });
    out.as_object_mut().unwrap().append(v.as_object_mut().unwrap());
    let mut r = Resp::json(out);
    if let Some(t) = token { access::set_cookie(q, &mut r, &t); }
    Ok(r)
}

async fn register(c: Arc<Ctx>, q: Req) -> Out {
    let v = q.valid_body(&schemas::account_login())?;
    if access::settings(&c).auth { return Err(Fail::code(403, "registration_closed", "Регистрация закрыта: учётные записи создаёт администратор")); }
    let (login, password) = (js::str_or(v.get("login")), js::str_or(v.get("password")));
    check_login(&login)?;
    check_password(&password)?;
    check_limit(&c.limits.registrations, &q.address().text())?;
    let (u, code) = create_user(&c, &login, &password, "user").await?;
    let data_id = text(&u, "data_id");
    bring_device(&c, own_device(&c, &q, &v)?.as_deref(), &data_id);
    let token = open_session(&c, u["user_id"].as_i64().unwrap_or(0), &q)?;
    println!("👤 Зарегистрирован пользователь {login}");
    done(&q, json!({ "token": token, "login": u["login"], "dataId": data_id, "recoveryCode": code }))
}

async fn login(c: Arc<Ctx>, q: Req) -> Out {
    let v = q.valid_body(&schemas::account_login())?;
    let (login, password, ip) = (js::str_or(v.get("login")), js::str_or(v.get("password")), q.address().text());
    check_limit(&c.limits.attempts, &ip)?;
    let key = login.to_lowercase();
    check_limit(&c.limits.login_fails, &key)?;
    let user = if valid_login(&login) { by_login(&c, &login)? } else { None };
    // Неизвестный логин считается столько же времени, сколько известный
    let ok = match &user { Some(u) => verify_password(&password, &text(u, "password_hash")).await, None => { hash_password(&password).await?; false } };
    let (true, Some(u)) = (ok, user) else { return Err(Fail::code(401, "bad_credentials", "Неверный логин или пароль")) };
    c.limits.attempts.refund(&ip);
    c.limits.login_fails.refund(&key);
    let data_id = text(&u, "data_id");
    bring_device(&c, own_device(&c, &q, &v)?.as_deref(), &data_id);
    let token = open_session(&c, u["user_id"].as_i64().unwrap_or(0), &q)?;
    done(&q, json!({ "token": token, "login": u["login"], "dataId": data_id, "role": u["role"] }))
}

fn me(c: &Arc<Ctx>, q: &Req) -> Out {
    let token = access::token(q);
    let Some(s) = access::by_token(c, token.as_deref()) else { return Err(Fail::new(401, "Сессия недействительна")) };
    let mut r = Resp::json(json!({ "success": true, "login": s.login, "dataId": s.data_id, "role": s.role }));
    access::set_cookie(q, &mut r, &token.unwrap_or_default());
    Ok(r)
}
fn logout(c: &Arc<Ctx>, q: &Req) -> Out {
    if let Some(t) = access::token(q) { c.db.exec("DELETE FROM sessions WHERE token_hash = ?", &[&js::sha256(&t)])?; }
    let mut r = Resp::json(json!({ "success": true }));
    access::clear_cookie(&mut r);
    Ok(r)
}

fn by_recovery(c: &Ctx, q: &Req, code: &str) -> Result<Value, Fail> {
    check_limit(&c.limits.attempts, &q.address().text())?;
    let n = normalize_code(code);
    let u = if n.len() == 8 { c.db.one("SELECT * FROM users WHERE recovery_hash = ?", &[&js::sha256(&n)])? } else { None };
    u.ok_or_else(|| Fail::code(404, "bad_code", "Неверный код восстановления"))
}
fn recover_check(c: &Arc<Ctx>, q: &Req) -> Out {
    let v = q.valid_body(&schemas::recover_check())?;
    done(q, json!({ "login": by_recovery(c, q, &js::str_or(v.get("code")))?["login"] }))
}
async fn recover_reset(c: Arc<Ctx>, q: Req) -> Out {
    let v = q.valid_body(&schemas::recover_reset())?;
    let password = js::str_or(v.get("password"));
    check_password(&password)?;
    let u = by_recovery(&c, &q, &js::str_or(v.get("code")))?;
    let id = u["user_id"].as_i64().unwrap_or(0);
    set_password(&c, id, &password).await?;
    let data_id = text(&u, "data_id");
    bring_device(&c, own_device(&c, &q, &v)?.as_deref(), &data_id);
    let token = open_session(&c, id, &q)?;
    println!("🔑 Пароль восстановлен: {}", text(&u, "login"));
    done(&q, json!({ "token": token, "login": u["login"], "dataId": data_id }))
}
/// Новый пароль закрывает все прежние входы
async fn set_password(c: &Ctx, id: i64, password: &str) -> Result<(), Fail> {
    let h = hash_password(password).await?;
    c.db.exec("UPDATE users SET password_hash = ? WHERE user_id = ?", &[&h, &id])?;
    c.db.exec("DELETE FROM sessions WHERE user_id = ?", &[&id])?;
    Ok(())
}

// ---- админка ----
async fn setup(c: Arc<Ctx>, q: Req) -> Out {
    let (login, password, ip) = (js::str_or(q.body.get("login")), js::str_or(q.body.get("password")), q.address().text());
    if !access::check_setup_code(&c, &q, &js::str_or(q.body.get("code"))) {
        check_limit(&c.limits.attempts, &ip)?;
        return Err(Fail::code(403, "bad_setup_code", "Неверный код из журнала сервера"));
    }
    let exists = || Fail::code(409, "admin_exists", "Администратор уже создан — войдите");
    if access::has_admin(&c) { return Err(exists()); }
    check_login(&login)?;
    check_password(&password)?;
    check_limit(&c.limits.attempts, &ip)?;
    // Два запроса разом не должны создать двух первых администраторов
    let _one = c.setup_lock.lock().await;
    if access::has_admin(&c) { return Err(exists()); }
    let (u, code) = create_user(&c, &login, &password, "admin").await?;
    let token = open_session(&c, u["user_id"].as_i64().unwrap_or(0), &q)?;
    println!("👑 Создан администратор {login}");
    access::refresh_setup_code(&c);
    done(&q, json!({ "token": token, "login": u["login"], "role": "admin", "dataId": u["data_id"], "recoveryCode": code }))
}
fn check_role(r: &str) -> Result<(), Fail> { if matches!(r, "admin" | "user") { Ok(()) } else { Err(Fail::code(400, "bad_role", "Роль: admin или user")) } }
fn admins(c: &Ctx) -> i64 { c.db.count("SELECT COUNT(*) FROM users WHERE role = 'admin'", &[]) }

fn list_users(c: &Arc<Ctx>, _: &Req) -> Out {
    let users: Vec<Value> = c.db.all("SELECT user_id, login, role, created_at, last_login FROM users ORDER BY login_lc", &[])?.iter()
        .map(|u| json!({ "userId": u["user_id"], "login": u["login"], "role": u["role"], "createdAt": u["created_at"], "lastLogin": u["last_login"] })).collect();
    Ok(Resp::json(json!({ "success": true, "users": users })))
}
async fn add_user(c: Arc<Ctx>, q: Req) -> Out {
    let (login, password) = (js::str_or(q.body.get("login")), js::str_or(q.body.get("password")));
    let role = q.body.get("role").filter(|v| js::truthy(v)).map(js::string).unwrap_or_else(|| "user".into());
    check_login(&login)?;
    check_password(&password)?;
    check_role(&role)?;
    let (u, code) = create_user(&c, &login, &password, &role).await?;
    println!("👤 Администратор создал пользователя {login} ({role})");
    done(&q, json!({ "userId": u["user_id"], "login": u["login"], "role": u["role"], "recoveryCode": code }))
}
fn user_param(q: &Req) -> i64 { q.param("id").parse().unwrap_or(-1) }
async fn edit_user(c: Arc<Ctx>, q: Req) -> Out {
    let id = user_param(&q);
    let u = by_id(&c, id)?;
    let mut role = text(&u, "role");
    if let Some(r) = q.body.get("role") {
        let r = js::string(r);
        check_role(&r)?;
        if role == "admin" && r != "admin" && admins(&c) <= 1 { return Err(Fail::code(409, "last_admin", "Это единственный администратор — его роль не изменить")); }
        c.db.exec("UPDATE users SET role = ? WHERE user_id = ?", &[&r, &id])?;
        role = r;
    }
    if let Some(p) = q.body.get("password") {
        let p = js::string(p);
        check_password(&p)?;
        set_password(&c, id, &p).await?;
    }
    done(&q, json!({ "userId": id, "login": u["login"], "role": role }))
}
fn delete_user(c: &Arc<Ctx>, q: &Req) -> Out {
    let me: Session = access::require_admin(c, q)?;
    let id = user_param(q);
    let u = by_id(c, id)?;
    if id == me.user_id { return Err(Fail::code(409, "self_delete", "Нельзя удалить самого себя")); }
    if u["role"] == "admin" && admins(c) <= 1 { return Err(Fail::code(409, "last_admin", "Это единственный администратор — его нельзя удалить")); }
    c.db.exec("DELETE FROM users WHERE user_id = ?", &[&id])?;
    println!("🗑️ Удалён пользователь {}", text(&u, "login"));
    Ok(Resp::json(json!({ "success": true, "userId": id })))
}

pub fn routes(r: &mut Router) {
    r.wait(Method::POST, "/api/account/register", register);
    r.wait(Method::POST, "/api/account/login", login);
    r.on(Method::GET, "/api/account/me", me);
    r.on(Method::POST, "/api/account/logout", logout);
    r.on(Method::POST, "/api/account/recover/check", recover_check);
    r.wait(Method::POST, "/api/account/recover/reset", recover_reset);
    r.wait(Method::POST, "/api/admin/setup", setup);
    r.on_admin(Method::GET, "/api/admin/users", list_users);
    r.wait_admin(Method::POST, "/api/admin/users", add_user);
    r.wait_admin(Method::POST, "/api/admin/users/:id", edit_user);
    r.on_admin(Method::DELETE, "/api/admin/users/:id", delete_user);
}
