//! TorrStream — сервер на Rust. Соответствие серверу на Node — в rust/MAP.md.
mod access;
mod accounts;
mod admin;
mod admin_ui;
mod api_proxy;
mod av;
mod catalogs;
mod cleanup;
mod clients;
mod config;
mod ctx;
mod db;
mod devices;
mod diagnostics;
mod file_info;
mod front;
mod guard;
mod history;
mod hls;
mod http;
mod js;
mod limiter;
mod lru;
mod modules;
mod net_address;
mod online;
mod prefs;
mod schemas;
mod search_sign;
mod smarthub;
mod speedtest;
mod status;
mod store;
mod studios;
mod sync;
mod timecodes;
mod tmdb;
mod traffic;
mod trailers;
mod updater;
mod user_data;
mod vod;
mod zod;

use axum::extract::{ConnectInfo, State};
use ctx::Ctx;
use std::net::SocketAddr;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, LazyLock};
use std::time::Duration;
use tower_http::compression::predicate::{Predicate, SizeAbove};
use tower_http::compression::CompressionLayer;

/// TORRSTREAM_OFFLINE=1 — сам сервер в интернет не ходит (проверки без сети)
pub fn online() -> bool {
    static ON: LazyLock<bool> = LazyLock::new(|| config::var("TORRSTREAM_OFFLINE").as_deref() != Some("1"));
    *ON
}

fn routes() -> http::Router {
    let mut r = http::Router::default();
    for f in [history::routes, user_data::routes, clients::routes, devices::routes, timecodes::routes, prefs::routes, sync::routes, accounts::routes, admin::routes, cleanup::routes, traffic::routes, diagnostics::routes,
        catalogs::routes, tmdb::routes, studios::routes, smarthub::routes, trailers::routes, search_sign::routes, status::routes, online::routes, file_info::routes, hls::routes, api_proxy::routes, speedtest::routes,
        front::routes, admin_ui::routes, modules::routes] { f(&mut r); }
    r
}

/// Сжимаем только текст: видео и картинки уже сжаты
pub fn is_text(h: &::http::HeaderMap) -> bool {
    let t = h.get("content-type").and_then(|v| v.to_str().ok()).unwrap_or("");
    (t.starts_with("text/") || ["json", "javascript", "xml", "x-icon"].iter().any(|x| t.contains(x))) && !h.contains_key("content-encoding")
}
#[derive(Clone, Copy)]
struct Text;
impl Predicate for Text { fn should_compress<B: axum::body::HttpBody>(&self, r: &::http::Response<B>) -> bool { is_text(r.headers()) } }

async fn entry(State(c): State<Arc<Ctx>>, ConnectInfo(peer): ConnectInfo<SocketAddr>, r: ::http::Request<axum::body::Body>) -> ::http::Response<axum::body::Body> {
    http::serve(c, net_address::unmap(peer.ip()), r).await
}

/// Накопленное в памяти — в базу; второй вызов ничего не делает
pub fn shutdown(c: &Ctx) {
    static DONE: AtomicBool = AtomicBool::new(false);
    if DONE.swap(true, Ordering::SeqCst) { return; }
    c.modules.stop();
    hls::stop_all(c);
    traffic::flush(c);
    clients::flush(c);
    smarthub::flush(c);
    c.db.close();
}

fn every(c: &Arc<Ctx>, first: u64, secs: u64, f: fn(&Ctx)) {
    let c = c.clone();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_secs(first)).await;
        loop {
            let c2 = c.clone();
            let _ = tokio::task::spawn_blocking(move || f(&c2)).await;
            tokio::time::sleep(Duration::from_secs(secs)).await;
        }
    });
}

/// После обновления прежний процесс освобождает порт не сразу — ждём до 20 с
async fn listen(port: u16) -> std::io::Result<tokio::net::TcpListener> {
    let mut tries = 0;
    loop {
        // «::» принимает и IPv4; где IPv6 выключен — обычный IPv4
        let r = match dual(port) { Ok(l) => Ok(l), Err(e) if e.kind() == std::io::ErrorKind::AddrInUse => Err(e), Err(_) => tokio::net::TcpListener::bind(("0.0.0.0", port)).await };
        match r {
            Err(e) if e.kind() == std::io::ErrorKind::AddrInUse && tries < 20 => {
                if tries == 0 { println!("⏳ Порт {port} занят — жду, пока освободится..."); }
                tries += 1;
                tokio::time::sleep(Duration::from_secs(1)).await;
            }
            r => return r,
        }
    }
}
fn dual(port: u16) -> std::io::Result<tokio::net::TcpListener> {
    let s = socket2::Socket::new(socket2::Domain::IPV6, socket2::Type::STREAM, None)?;
    s.set_only_v6(false)?;
    #[cfg(unix)]
    s.set_reuse_address(true)?;
    s.set_nonblocking(true)?;
    s.bind(&SocketAddr::from(([0u16; 8], port)).into())?;
    s.listen(1024)?;
    tokio::net::TcpListener::from_std(s.into())
}

/// На Windows рядом с сервером обычно лежит TorrServer — запускаем и его
fn start_torrserver(c: &Ctx) -> Option<std::process::Child> {
    if !cfg!(windows) { return None; }
    if !c.cfg.torrserver.exists() { println!("ℹ️ TorrServer не найден по пути: {}", c.cfg.torrserver.display()); return None; }
    match std::process::Command::new(&c.cfg.torrserver).stdin(std::process::Stdio::null()).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null()).spawn() {
        Ok(p) => { println!("✅ TorrServer запущен: http://{}:8090", status::local_ip()); Some(p) }
        Err(e) => { eprintln!("❌ Ошибка запуска TorrServer: {e}"); None }
    }
}

async fn stop_signal() {
    #[cfg(unix)] {
        let mut t = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()).expect("SIGTERM");
        tokio::select! { _ = tokio::signal::ctrl_c() => {}, _ = t.recv() => {} }
    }
    #[cfg(windows)] {
        // Закрытие окна консоли — тоже остановка: успеваем записать накопленное
        let (mut a, mut b, mut c) = (tokio::signal::windows::ctrl_close().expect("ctrl_close"), tokio::signal::windows::ctrl_shutdown().expect("ctrl_shutdown"), tokio::signal::windows::ctrl_break().expect("ctrl_break"));
        tokio::select! { _ = tokio::signal::ctrl_c() => {}, _ = a.recv() => {}, _ = b.recv() => {}, _ = c.recv() => {} }
    }
}

#[cfg(target_env = "musl")]
#[global_allocator]
static ALLOC: mimalloc::MiMalloc = mimalloc::MiMalloc;

#[tokio::main]
async fn main() {
    if std::env::args().any(|a| a == "--version") { println!("{}", config::VERSION); return; }
    let c = match Ctx::new(config::Config::load(), routes()) { Ok(c) => Arc::new(c), Err(e) => { eprintln!("❌ {e}"); std::process::exit(1); } };
    println!("📁 Директория приложения: {}\n🗄️ База данных: {}", c.cfg.app_dir.display(), c.cfg.db_path.display());
    if let Err(e) = net_address::set_trusted_proxies(&access::proxies(&c)) { eprintln!("⚠️ Доверенные прокси: {e}"); }
    if online() { api_proxy::load(&c).await; }

    let l = match listen(c.cfg.port).await { Ok(l) => l, Err(e) => { eprintln!("❌ Не удалось занять порт {}: {e}", c.cfg.port); std::process::exit(1); } };
    println!("🚀 {} на порту {}\n🌐 Адрес в сети: http://{}:{}", config::VERSION, c.cfg.port, status::local_ip(), c.cfg.port);
    access::refresh_setup_code(&c);
    history::start_popular(c.clone());
    tokio::spawn(catalogs::start(c.clone()));
    status::start(c.clone());
    hls::start(c.clone());
    updater::start(c.clone());
    modules::start(c.clone());
    if online() { api_proxy::start(c.clone()); tokio::spawn(studios::start(c.clone())); }
    every(&c, 0, 300, sync::purge);
    every(&c, 60, 60, |c| { clients::flush(c); smarthub::flush(c); traffic::flush(c); devices::count_hour(c, js::now_ms()); });
    every(&c, 60, 86_400, |c| { cleanup::run(c); });
    let ts = start_torrserver(&c);

    let app = axum::Router::new().fallback(entry).with_state(c.clone()).layer(CompressionLayer::new().compress_when(SizeAbove::new(1024).and(Text)));
    tokio::select! {
        r = axum::serve(l, app.into_make_service_with_connect_info::<SocketAddr>()) => if let Err(e) = r { eprintln!("❌ {e}"); },
        _ = stop_signal() => println!("Остановка..."),
    }
    shutdown(&c);
    if let Some(mut p) = ts { let _ = p.kill(); }
}
