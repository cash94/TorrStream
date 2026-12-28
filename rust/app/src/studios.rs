//! «Студии»: сервер раз в сутки собирает подборки, телевизор получает готовый список.
use crate::ctx::Ctx;
use crate::http::{Fail, Out, Req, Resp, Router};
use crate::js::{self, now_ms};
use crate::{catalogs, tmdb};
use http::Method;
use serde_json::{json, Value};
use std::collections::HashSet;
use std::sync::{Arc, LazyLock};
use std::time::Duration;

const DAY: i64 = 86_400_000;
const RETRY: i64 = 30 * 60_000;
const STARTUP_DELAY: i64 = 20_000;
const GAP: Duration = Duration::from_millis(150);
static STUDIOS: LazyLock<Vec<Value>> = LazyLock::new(|| serde_json::from_str(include_str!("studios.json")).expect("studios.json"));

fn id(s: &Value) -> &str { s["id"].as_str().unwrap_or("") }
fn checked(c: &Ctx, s: &Value) -> i64 {
    c.db.one("SELECT checked_at FROM catalogs WHERE name = ?", &[&format!("studio_{}", id(s))]).ok().flatten().and_then(|r| r["checked_at"].as_i64()).unwrap_or(0)
}
fn fresh(c: &Ctx, s: &Value) -> bool { now_ms() - checked(c, s) < DAY }

async fn build(c: &Arc<Ctx>, s: &Value) -> bool {
    let (mut items, mut seen, mut failed) = (vec![], HashSet::new(), 0);
    let today = js::iso(now_ms())[..10].to_string();
    for src in s["sources"].as_array().into_iter().flatten() {
        let f: Vec<(String, String)> = src["params"].as_object().into_iter().flatten()
            .map(|(k, v)| (k.clone(), if v == "today" { today.clone() } else { js::string(v) })).collect();
        match tmdb::discover(c, src["type"].as_str().unwrap_or("movie"), &f, 1).await {
            Ok(r) => for it in r["items"].as_array().into_iter().flatten() {
                if js::truthy(&it["id"]) && seen.insert(format!("{}_{}", js::string(&it["media_type"]), js::string(&it["id"]))) { items.push(it.clone()); }
            },
            Err(_) => failed += 1,
        }
        tokio::time::sleep(GAP).await;
    }
    // Неполной подборкой хорошую не затираем
    if items.is_empty() || (failed > 0 && checked(c, s) > 0) { return false; }
    let n = items.len() as i64;
    catalogs::upsert(c, &format!("studio_{}", id(s)), &Value::Array(items).to_string(), n, None).is_ok() && failed == 0
}
pub async fn start(c: Arc<Ctx>) {
    let next = |c: &Ctx| (STUDIOS.iter().map(|s| checked(c, s)).min().unwrap_or(0) + DAY - now_ms()).max(60_000);
    let mut wait = if STUDIOS.iter().all(|s| fresh(&c, s)) { next(&c) } else { STARTUP_DELAY };
    loop {
        tokio::time::sleep(Duration::from_millis(wait as u64)).await;
        let mut left = 0;
        for s in STUDIOS.iter() { if !fresh(&c, s) && !build(&c, s).await { left += 1; } }
        if left > 0 { eprintln!("⚠️ Студии: не обновлено {left} из {}, повтор через полчаса", STUDIOS.len()); } else { println!("🎞️ Студии обновлены"); }
        wait = if left > 0 { RETRY } else { next(&c) };
    }
}

fn list(_: &Arc<Ctx>, _: &Req) -> Out {
    let tiles: Vec<Value> = STUDIOS.iter().map(|s| { let mut t = s.clone(); t.as_object_mut().unwrap().shift_remove("sources"); t }).collect();
    Ok(Resp::json(json!({ "success": true, "title": "Студии", "tiles": tiles })).set("cache-control", "no-cache"))
}
fn one(c: &Arc<Ctx>, q: &Req) -> Out {
    let k = q.param("id");
    if !STUDIOS.iter().any(|s| id(s) == k) { return Err(Fail::new(404, "Студия не найдена")); }
    let Some(r) = c.db.one("SELECT payload, etag, checked_at FROM catalogs WHERE name = ?", &[&format!("studio_{k}")])? else {
        return Err(Fail { retry_after: Some(30), ..Fail::new(503, "Подборка ещё собирается") });
    };
    let body = format!("{{\"success\":true,\"updatedAt\":{},\"items\":{}}}", r["checked_at"], r["payload"].as_str().unwrap_or("[]"));
    Ok(Resp::raw(200, "application/json; charset=utf-8", body).set("etag", &format!("\"{}\"", r["etag"].as_str().unwrap_or(""))).set("cache-control", "no-cache"))
}
pub fn routes(r: &mut Router) {
    r.on(Method::GET, "/api/studios", list);
    r.on(Method::GET, "/api/studios/:id", one);
}
