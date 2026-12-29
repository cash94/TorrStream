//! Пути и переменные окружения — те же, что в lib/config.js.
use std::env;
use std::path::PathBuf;

pub const VERSION: &str = "TorrStream.2.0.1";
/// Так сервер представляется во всех своих запросах; без него часть зеркал отвечает 403.
pub const USER_AGENT: &str = "TorrStream Server";

pub struct Config {
    pub port: u16,
    pub app_dir: PathBuf,
    pub cache_dir: PathBuf,
    pub db_path: PathBuf,
    pub hls_dir: PathBuf,
    pub torrserver: PathBuf,
    pub public_dir: PathBuf,
}

pub fn var(name: &str) -> Option<String> {
    env::var(name).ok().filter(|v| !v.is_empty())
}

fn public_dir() -> PathBuf {
    let mut list = vec![];
    if let Some(p) = var("TORRSTREAM_PUBLIC") { list.push(PathBuf::from(p)); }
    if let Ok(exe) = env::current_exe() { if let Some(d) = exe.parent() { list.push(d.join("public")); } }
    list.push(env::current_dir().unwrap_or_default().join("public"));
    list.iter().find(|d| d.join("index.html").exists()).unwrap_or(&list[list.len() - 1]).clone()
}

impl Config {
    pub fn load() -> Config {
        let win = cfg!(windows);
        let home = var(if win { "USERPROFILE" } else { "HOME" }).map(PathBuf::from).unwrap_or_default();
        let app_dir = var("TORRSTREAM_HOME").map(PathBuf::from).unwrap_or_else(|| home.join(".videoloop-server"));
        Config {
            port: var("PORT").and_then(|p| p.parse().ok()).unwrap_or(3000),
            cache_dir: app_dir.join("cache"),
            db_path: var("TORRSTREAM_DB").map(PathBuf::from).unwrap_or_else(|| app_dir.join("videoloop.db")),
            hls_dir: var("HLS_DIR").map(PathBuf::from).unwrap_or_else(|| app_dir.join("hls")),
            torrserver: var("TORRSERVER_PATH").map(PathBuf::from).unwrap_or_else(|| PathBuf::from(if win { "C:\\Vidaa\\TorrServer-windows-amd64.exe" } else { "/opt/Vidaa/TorrServer" })),
            public_dir: public_dir(),
            app_dir,
        }
    }
}
