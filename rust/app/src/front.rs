//! Страница приложения: свежая — с зеркала, без сети — из памяти или папки public.
use crate::ctx::Ctx;
use crate::http::{static_file, Out, Req, Resp, Router};
use crate::js::now_ms;
use crate::access;
use bytes::Bytes;
use http::Method;
use serde_json::json;
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

const MIRROR: &str = "https://cash94.github.io/msx/";
const TTL: i64 = 5 * 60_000;
const NO_STORE: &str = "no-store, no-cache, must-revalidate";
const HTML: &str = "text/html; charset=utf-8";
const SCRIPT: &str = "application/javascript; charset=utf-8";

#[derive(Default)]
pub struct Front(Mutex<HashMap<String, (Bytes, i64)>>);

async fn mirror(c: &Ctx, name: &str) -> Option<Bytes> {
    let old = c.front.0.lock().unwrap().get(name).cloned();
    if let Some((b, at)) = &old { if now_ms() - at < TTL { return Some(b.clone()); } }
    if crate::online() {
        let got = async { c.web.get(format!("{MIRROR}{name}")).timeout(Duration::from_secs(8)).send().await?.error_for_status()?.bytes().await }.await;
        match got {
            Ok(b) => { c.front.0.lock().unwrap().insert(name.into(), (b.clone(), now_ms())); return Some(b); }
            Err(e) => eprintln!("⚠️ Зеркало недоступно ({name}): {}", e.without_url()),
        }
    }
    old.map(|o| o.0)
}
async fn page(c: &Ctx, q: &Req, name: &str, kind: &str) -> Resp {
    let local = q.q("local") == Some("1");
    if !local { if let Some(b) = mirror(c, name).await { return Resp::raw(200, kind, b); } }
    match static_file(c, q, &format!("/{name}")).await {
        Some(r) if local && kind == HTML => r.set("content-type", HTML),
        Some(r) => r,
        None if local => Resp::raw(404, HTML, format!("{}нет public/{name}", if kind == HTML { "" } else { "// " })),
        None => Resp::raw(502, HTML, if kind == HTML { "// unavailable" } else { "// Worker unavailable" }),
    }
}
async fn index(c: Arc<Ctx>, q: Req) -> Out {
    if !access::allowed(&c, &q) { return Ok(page(&c, &q, "login.html", HTML).await.set("cache-control", NO_STORE)); }
    let r = page(&c, &q, "index.html", HTML).await;
    Ok(if q.q("local") == Some("1") { r.set("cache-control", NO_STORE) } else { r })
}
async fn worker(c: Arc<Ctx>, q: Req) -> Out {
    let r = page(&c, &q, &format!("js/{}", q.lower().trim_matches('/')), SCRIPT).await;
    // Свой файл вместо зеркала — с обычным кэшем, остальное не кэшируется
    Ok(if q.q("local") == Some("1") || !r.headers.contains_key("cache-control") { r.set("cache-control", NO_STORE) } else { r })
}

fn version(_: &Arc<Ctx>, _: &Req) -> Out { Ok(Resp::json(json!({ "version": crate::config::VERSION }))) }
fn msx(_: &Arc<Ctx>, q: &Req) -> Out {
    // Express без trust proxy всегда отвечает http
    let base = format!("http://{}", q.header("host"));
    Ok(Resp::json(json!({
        "name": "TorrStream ", "type": "list ", "headline": "TorrStream ", "version": "1.0.0 ", "parameter": format!("content:{base}/msx/start.json"),
        "action": "[settings:validate_links:0|home] ", "template": { "type": "separate ", "layout": "0,0,2,3 ", "color": "msx-glass " },
        "items": [{ "image": format!("{base}/msx/icon.png"), "label": "Запустить TorrStream ", "action": format!("link:{base}") }]
    })))
}
fn icon(_: &Arc<Ctx>, _: &Req) -> Out {
    let to = "https://cash94.github.io/msx/favicon.ico";
    Ok(Resp::raw(302, "text/plain; charset=utf-8", format!("Found. Redirecting to {to}")).set("location", to).set("vary", "Accept")).map(|mut r| { r.etag = false; r })
}
pub fn routes(r: &mut Router) {
    r.wait(Method::GET, "/", index);
    for w in ["/catalog-worker.js", "/torrents-worker.js", "/wasm-audio-worker.js"] { r.wait(Method::GET, w, worker); }
    r.on(Method::GET, "/api/version", version);
    r.on(Method::GET, "/msx/start.json", msx);
    r.on(Method::GET, "/msx/icon.png", icon);
}
