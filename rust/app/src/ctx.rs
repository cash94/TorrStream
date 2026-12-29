//! Общее состояние сервера.
use crate::config::Config;
use crate::db::Db;
use crate::limiter::Limiter;
use crate::{accounts, api_proxy, catalogs, clients, devices, file_info, front, guard, hls, http, js, modules, online, smarthub, status, store, tmdb, updater};
use serde_json::Value;
use std::sync::atomic::AtomicU32;
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

pub struct Ctx {
    pub cfg: Config,
    pub db: Db,
    pub router: http::Router,
    pub clients: clients::Clients,
    pub devices: devices::Devices,
    pub guard: guard::Guard,
    pub limits: accounts::Limits,
    pub setup_code: Mutex<Option<String>>,
    pub setup_lock: tokio::sync::Mutex<()>,
    /// Секрет для id устройств без явного clientId: по адресу и браузеру его не вычислить
    pub id_secret: String,
    pub sync_misses: Limiter,
    pub diag_limit: Limiter,
    pub diag_count: AtomicU32,
    pub popular: Mutex<Option<Value>>,
    pub catalogs: catalogs::Catalogs,
    pub api: api_proxy::ApiProxy,
    pub tmdb: tmdb::Tmdb,
    pub smarthub: smarthub::SmartHub,
    pub front: front::Front,
    pub status: status::Status,
    pub online: online::Online,
    pub probes: file_info::Probes,
    pub hls: hls::Hls,
    pub store: Arc<store::Store>,
    pub traffic: Mutex<HashMap<(String, String), i64>>,
    pub updater: updater::Updater,
    pub modules: modules::Modules,
    /// Запросы в интернет
    pub web: reqwest::Client,
    /// То же без перенаправлений
    pub direct: reqwest::Client,
    /// Запросы к своему же компьютеру: без системного прокси и перенаправлений
    pub local: reqwest::Client,
}

impl Ctx {
    pub fn new(cfg: Config, router: http::Router) -> Result<Ctx, String> {
        for d in [&cfg.app_dir, &cfg.cache_dir, &cfg.hls_dir] { std::fs::create_dir_all(d).map_err(|e| format!("{}: {e}", d.display()))?; }
        let db = Db::open(&cfg.db_path).map_err(|e| format!("База {}: {e}", cfg.db_path.display()))?;
        let id_secret = db.meta("client_id_secret").filter(|s| s.len() >= 32).unwrap_or_else(|| { let s = js::random_hex(32); db.set_meta("client_id_secret", &s); s });
        let http = |b: reqwest::ClientBuilder| b.user_agent(crate::config::USER_AGENT).connect_timeout(Duration::from_secs(10)).build().map_err(|e| e.to_string());
        Ok(Ctx {
            router, clients: Default::default(), devices: Default::default(), guard: Default::default(), limits: Default::default(), setup_code: Default::default(), setup_lock: Default::default(), id_secret,
            sync_misses: Limiter::new(300_000, 100), diag_limit: Limiter::new(3_600_000, 60), diag_count: Default::default(), popular: Default::default(),
            catalogs: Default::default(), api: api_proxy::ApiProxy::new(db.meta("apiproxy")), tmdb: Default::default(), smarthub: smarthub::SmartHub::new(db.meta("smarthub_ips")),
            front: Default::default(), status: Default::default(), online: Default::default(), probes: Default::default(), hls: Default::default(), traffic: Default::default(),
            store: Arc::new(store::Store::new(cfg.hls_dir.clone(), store::limit_mb(std::env::var("HLS_RAM_MB").ok().or_else(|| db.meta("hls_ram_mb")), store::total_memory()))), updater: Default::default(), modules: modules::Modules::new(cfg.app_dir.join("modules")),
            web: http(reqwest::Client::builder().redirect(reqwest::redirect::Policy::limited(5)))?,
            direct: http(reqwest::Client::builder().redirect(reqwest::redirect::Policy::none()))?,
            local: http(reqwest::Client::builder().redirect(reqwest::redirect::Policy::none()).no_proxy())?,
            db, cfg,
        })
    }
}
