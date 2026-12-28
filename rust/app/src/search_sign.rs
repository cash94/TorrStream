//! Подпись поисковых запросов к мосту: ключ клиенту не отдаётся.
use crate::ctx::Ctx;
use crate::guard::rate_limit;
use crate::http::{Fail, Out, Req, Resp, Router};
use crate::js::{self, now_ms};
use base64::Engine;
use hmac::Mac;
use http::Method;
use serde_json::json;
use std::sync::Arc;

const MASK: [u8; 32] = [30, 191, 17, 98, 35, 171, 150, 84, 219, 125, 168, 149, 140, 50, 79, 86, 71, 205, 124, 239, 175, 178, 181, 30, 147, 92, 132, 27, 41, 154, 156, 61];

fn sign(q: &str, t: i64) -> String {
    let a = base64::engine::general_purpose::STANDARD.decode("ChzuYJe4DCp2B4EN7n5O/eCMp9pvq1ZTmUWrTsxxfH8=").unwrap_or_default();
    let key: Vec<u8> = a.iter().zip(MASK).map(|(x, m)| x ^ m).collect();
    let mut m = hmac::Hmac::<sha2::Sha256>::new_from_slice(&key).unwrap();
    m.update(format!("v1\n{t}\n{q}").as_bytes());
    hex::encode(m.finalize().into_bytes())
}
fn token(c: &Arc<Ctx>, r: &Req) -> Out {
    let q = r.q("q").unwrap_or("");
    if q.is_empty() || js::len(q) > 500 { return Err(Fail::body(400, json!({ "success": false }))); }
    if rate_limit(c, r, "search-sign", 60, 60_000).is_err() { return Err(Fail::body(429, json!({ "success": false }))); }
    let t = now_ms() / 1000;
    Ok(Resp::json(json!({ "success": true, "token": format!("1.{t}.{}", sign(q, t)) })).set("cache-control", "no-store"))
}
pub fn routes(r: &mut Router) { r.on(Method::GET, "/api/search-sign", token); }
