//! Админка /potate: файлы вшиты в сервер и не зависят от зеркала.
use crate::ctx::Ctx;
use crate::http::{Out, Req, Resp, Router};
use crate::js;
use http::Method;
use std::sync::Arc;

const CSP: &str = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; font-src 'self'; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'; require-trusted-types-for 'script'";

fn file(body: &'static [u8], kind: &str) -> Out {
    Ok(Resp::raw(200, kind, body).set("content-security-policy", CSP).set("cache-control", "no-cache").set("etag", &format!("\"{}\"", js::sha1(body))))
}
fn page(_: &Arc<Ctx>, _: &Req) -> Out { file(include_bytes!("../../../admin/index.html"), "text/html; charset=utf-8") }
fn css(_: &Arc<Ctx>, _: &Req) -> Out { file(include_bytes!("../../../admin/app.css"), "text/css; charset=utf-8") }
fn script(_: &Arc<Ctx>, _: &Req) -> Out { file(include_bytes!("../../../admin/app.js"), "application/javascript; charset=utf-8") }
fn cyrillic(_: &Arc<Ctx>, _: &Req) -> Out { file(include_bytes!("../../../admin/inter-cyrillic.woff2"), "font/woff2") }
fn latin(_: &Arc<Ctx>, _: &Req) -> Out { file(include_bytes!("../../../admin/inter-latin.woff2"), "font/woff2") }
pub fn routes(r: &mut Router) {
    r.on(Method::GET, "/potate", page);
    r.on(Method::GET, "/potate/app.css", css);
    r.on(Method::GET, "/potate/app.js", script);
    r.on(Method::GET, "/potate/inter-cyrillic.woff2", cyrillic);
    r.on(Method::GET, "/potate/inter-latin.woff2", latin);
}
