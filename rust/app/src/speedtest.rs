//! Замер скорости: до этого сервера и от него до TorrServer.
use crate::ctx::Ctx;
use crate::guard::{check_upstream, pinned_client, rate_limit};
use crate::http::{Fail, Out, Req, Resp, Router};
use crate::js::{self, now_ms};
use axum::body::Body;
use bytes::Bytes;
use futures_util::{stream, StreamExt};
use http::Method;
use serde_json::json;
use std::convert::Infallible;
use std::sync::{Arc, LazyLock};
use std::time::Duration;

const CHUNK: usize = 256 * 1024;
const SIZE: usize = 200 * 1024 * 1024;
static DATA: LazyLock<Bytes> = LazyLock::new(|| (0..CHUNK).map(|i| (i & 0xff) as u8).collect::<Vec<u8>>().into());

fn download(c: &Arc<Ctx>, q: &Req) -> Out {
    rate_limit(c, q, "speedtest", 20, 600_000)?;
    let id: String = q.param("id").chars().filter(|x| x.is_ascii_alphanumeric() || "_.-".contains(*x)).take(64).collect();
    let body = Body::from_stream(stream::iter((0..SIZE / CHUNK).map(|_| Ok::<_, Infallible>(DATA.clone()))));
    Ok(Resp::stream(200, body).set("content-type", "application/octet-stream").set("content-length", &SIZE.to_string())
        .set("cache-control", "no-cache, no-store, must-revalidate").set("pragma", "no-cache").set("expires", "0").set("x-test-id", &id))
}
async fn measure(c: Arc<Ctx>, q: Req) -> Out {
    rate_limit(&c, &q, "speedtest", 20, 600_000)?;
    let err = |s: u16, e: &str| Fail::body(s, json!({ "error": e }));
    let raw = q.q("url").unwrap_or("").to_string();
    if raw.is_empty() { return Err(err(400, "URL не указан")); }
    let (u, ips) = check_upstream(&c, &q, &raw).await?;
    let mut r = pinned_client(&u, &ips, Duration::from_secs(60))?.get(format!("{}/download/200", u.as_str().trim_end_matches('/')));
    let auth = q.header("authorization");
    if auth.to_lowercase().starts_with("basic ") { r = r.header("authorization", auth); }
    let (start, end) = (now_ms(), tokio::time::Instant::now() + Duration::from_secs(20));
    let r = match tokio::time::timeout_at(end, r.send()).await {
        Err(_) => return Err(err(502, "Таймаут подключения к TorrServer")),
        Ok(Err(e)) => return Err(err(502, if e.is_connect() { "TorrServer не отвечает" } else { "Обрыв соединения с TorrServer" })),
        Ok(Ok(r)) => r,
    };
    let st = r.status().as_u16();
    if st == 401 { return Err(err(401, "Ошибка авторизации TorrServer")); }
    if r.status().is_redirection() { return Err(err(502, "TorrServer перенаправляет на другой адрес")); }
    if !r.status().is_success() { return Err(err(st, &format!("HTTP {st}"))); }
    let (mut got, mut late, mut s) = (0usize, false, r.bytes_stream());
    loop {
        match tokio::time::timeout_at(end, s.next()).await {
            Err(_) => { late = true; break; }
            Ok(None) => break,
            Ok(Some(Ok(b))) => got += b.len(),
            Ok(Some(Err(_))) => return Err(err(502, "Обрыв соединения с TorrServer")),
        }
    }
    let ms = now_ms() - start;
    let bps = if ms > 0 { got as f64 / (ms as f64 / 1000.0) } else { 0.0 };
    Ok(Resp::json(json!({
        "success": true, "speedMbps": format!("{:.2} Mbps", bps * 8.0 / 1_048_576.0), "speedBytesPerSec": js::num(bps), "durationMs": ms,
        "bytesReceived": got, "timeoutReached": late, "testCompleted": got >= SIZE
    })))
}
pub fn routes(r: &mut Router) {
    r.on(Method::GET, "/api/speedtest/download/:id", download);
    r.wait(Method::GET, "/api/speedtest/measure-torrserver", measure);
}
