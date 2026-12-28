//! Состояние входа, настройки доступа и обновление — для админки и клиента.
use crate::ctx::Ctx;
use crate::http::{Fail, Out, Req, Resp, Router};
use crate::hls::{self, MAX_TRACKS};
use crate::{access, js, net_address, store, updater};
use http::Method;
use serde_json::{json, Value};
use std::sync::Arc;

const MB: u64 = 1_048_576;

fn me(c: &Ctx, q: &Req) -> Value { access::session(c, q).map(|s| json!({ "login": s.login, "role": s.role })).unwrap_or(Value::Null) }
fn bad(e: impl Into<String>) -> Fail { Fail::code(400, "bad_value", e) }

fn auth_status(c: &Arc<Ctx>, q: &Req) -> Out {
    let u = me(c, q);
    Ok(Resp::json(json!({ "success": true, "enabled": access::settings(c).auth, "local": access::is_local(c, q), "authenticated": !u.is_null(), "allowed": access::allowed(c, q), "user": u })))
}
fn state(c: &Arc<Ctx>, q: &Req) -> Out {
    let (s, u, admin) = (access::settings(c), me(c, q), access::has_admin(c));
    let local = access::is_local(c, q);
    let mut o = json!({ "success": true, "hasAdmin": admin, "setupCodeRequired": !admin && access::refresh_setup_code(c).is_some() && !local, "authEnabled": s.auth, "allowLan": s.allow_lan });
    if u["role"] == "admin" { o["trustedProxies"] = json!(s.proxies); }
    o["local"] = json!(local);
    o["user"] = u;
    Ok(Resp::json(o))
}
fn settings(c: &Arc<Ctx>, q: &Req) -> Out {
    if let Some(a) = q.body.get("trustedProxies").and_then(|v| v.as_array()) {
        let l: Vec<String> = a.iter().map(|v| js::string(v).trim().to_string()).filter(|s| !s.is_empty()).take(50).collect();
        net_address::set_trusted_proxies(&l).map_err(bad)?;
        c.db.set_meta("access_trusted_proxies", &l.join(" "));
    }
    for (k, key) in [("authEnabled", "access_auth_enabled"), ("allowLan", "access_allow_lan")] {
        if let Some(b) = q.body.get(k).and_then(|v| v.as_bool()) { c.db.set_meta(key, if b { "1" } else { "0" }); }
    }
    let s = access::settings(c);
    println!("🔐 Вход по паролю: {}; домашняя сеть без пароля: {}", if s.auth { "включён" } else { "выключен" }, if s.allow_lan { "да" } else { "нет" });
    Ok(Resp::json(json!({ "success": true, "authEnabled": s.auth, "allowLan": s.allow_lan, "trustedProxies": s.proxies })))
}

fn cache_state(c: &Ctx) -> Value {
    let total = store::total_memory();
    let (used, files, limit) = c.store.stats();
    json!({
        "success": true, "setting": c.db.meta("hls_ram_mb").unwrap_or_else(|| "auto".into()), "envOverride": std::env::var("HLS_RAM_MB").is_ok(), "limitMb": limit / MB, "autoMb": store::auto_mb(total),
        "totalMemMb": (total as f64 / MB as f64).round() as u64, "usedBytes": used, "files": files, "ingest": limit > 0, "diskDir": c.cfg.hls_dir.display().to_string()
    })
}
fn cache_get(c: &Arc<Ctx>, _: &Req) -> Out { Ok(Resp::json(cache_state(c))) }
fn cache_set(c: &Arc<Ctx>, q: &Req) -> Out {
    let v = q.body.get("mb").cloned().unwrap_or(Value::Null);
    let set = if v.is_null() || v == "auto" || v == "" { "auto".to_string() } else {
        let n = js::number(&v).map(f64::floor).filter(|n| (0.0..=262_144.0).contains(n)).ok_or_else(|| bad("Размер — число мегабайт от 0 до 262144 или «auto»"))?;
        format!("{n:.0}")
    };
    c.db.set_meta("hls_ram_mb", &set);
    c.store.set_limit(store::limit_mb(std::env::var("HLS_RAM_MB").ok().or(Some(set)), store::total_memory()));
    cache_get(c, q)
}
fn tracks(c: &Arc<Ctx>, _: &Req) -> Out {
    let (audio, subs) = hls::limits(c);
    Ok(Resp::json(json!({ "success": true, "limit": MAX_TRACKS, "audio": audio, "subs": subs })))
}
fn tracks_set(c: &Arc<Ctx>, q: &Req) -> Out {
    for (k, key) in [("audio", "hls_max_audio"), ("subs", "hls_max_subs")] {
        let Some(v) = q.body.get(k) else { continue };
        let n = js::number(v).map(|n| n.floor() as i64).filter(|n| (1..=MAX_TRACKS).contains(n)).ok_or_else(|| bad(format!("Число дорожек — от 1 до {MAX_TRACKS}")))?;
        c.db.set_meta(key, &n.to_string());
    }
    tracks(c, q)
}
fn streams(c: &Arc<Ctx>, q: &Req) -> Out {
    if !access::is_self(q) { return Err(Fail::body(403, json!({ "error": "Только локально" }))); }
    Ok(Resp::json(json!({ "active": hls::count(c) })))
}

fn ok(mut v: Value) -> Out {
    let mut o = json!({ "success": true });
    o.as_object_mut().unwrap().append(v.as_object_mut().unwrap());
    Ok(Resp::json(o))
}
async fn update_get(c: Arc<Ctx>, _: Req) -> Out { if !updater::checked(&c) { updater::check(&c).await; } ok(updater::state(&c)) }
async fn update_check(c: Arc<Ctx>, _: Req) -> Out { updater::check(&c).await; ok(updater::state(&c)) }
async fn update_install(c: Arc<Ctx>, _: Req) -> Out { updater::install(&c, "admin").await.map_err(|e| Fail::code(400, "update_failed", e))?; ok(updater::state(&c)) }
async fn update_rollback(c: Arc<Ctx>, _: Req) -> Out { updater::rollback(&c).map_err(|e| Fail::code(400, "rollback_failed", e))?; ok(updater::state(&c)) }
fn update_auto(c: &Arc<Ctx>, q: &Req) -> Out { updater::set_auto(c, q.body.get("auto").is_some_and(js::truthy)); ok(updater::state(c)) }

pub fn routes(r: &mut Router) {
    r.on(Method::GET, "/api/auth/status", auth_status);
    r.on(Method::GET, "/api/admin/state", state);
    r.on_admin(Method::POST, "/api/admin/settings", settings);
    r.on_admin(Method::GET, "/api/admin/hls-cache", cache_get);
    r.on_admin(Method::POST, "/api/admin/hls-cache", cache_set);
    r.on_admin(Method::GET, "/api/admin/hls-tracks", tracks);
    r.on_admin(Method::POST, "/api/admin/hls-tracks", tracks_set);
    r.wait_admin(Method::GET, "/api/admin/update", update_get);
    r.wait_admin(Method::POST, "/api/admin/update/check", update_check);
    r.wait_admin(Method::POST, "/api/admin/update/install", update_install);
    r.wait_admin(Method::POST, "/api/admin/update/rollback", update_rollback);
    r.on_admin(Method::POST, "/api/admin/update/settings", update_auto);
    r.on(Method::GET, "/api/server/streams", streams);
}
