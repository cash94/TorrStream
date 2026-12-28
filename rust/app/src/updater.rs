//! Обновление сервера из админки: скачать, проверить суммы, запустить с
//! --version, подменить файл. Сборки на Rust лежат в описании релиза под своим
//! ключом («windows-x64-rust»), чтобы сервер не заменил себя сборкой на Node.
use crate::config::VERSION;
use crate::ctx::Ctx;
use crate::js::{self, now_ms};
use chrono::Timelike;
use futures_util::StreamExt;
use serde_json::{json, Value};
use sha2::Digest;
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::Duration;

static MANIFEST: LazyLock<String> = LazyLock::new(|| crate::config::var("TORRSTREAM_UPDATE_URL")
    .unwrap_or_else(|| "https://github.com/cash94/cash94.github.io/releases/download/%23vidaa/TorrStream-version.json".into()));
const HOURS: &[u32] = &[3, 4, 5];

#[derive(Default)]
struct Now { manifest: Value, checked: i64, error: Option<String>, busy: bool, step: Option<String>, progress: i64 }
pub struct Updater(Mutex<Now>);
impl Default for Updater { fn default() -> Self { Updater(Mutex::new(Now { progress: -1, ..Default::default() })) } }

pub fn arch() -> &'static str { match std::env::consts::ARCH { "x86_64" => "x64", "aarch64" => "arm64", "x86" => "ia32", a => a } }
fn platform() -> String { format!("{}-{}", match std::env::consts::OS { "macos" => "darwin", o => o }, arch()) }
fn version(v: &str) -> Option<[u32; 3]> {
    static RE: LazyLock<regex::Regex> = LazyLock::new(|| regex::Regex::new(r"([0-9]+)\.([0-9]+)\.([0-9]+)").unwrap());
    let m = RE.captures(v)?;
    Some([m[1].parse().ok()?, m[2].parse().ok()?, m[3].parse().ok()?])
}
fn newer(a: &str, b: &str) -> bool { matches!((version(a), version(b)), (Some(a), Some(b)) if a > b) }
/// Файл для этой системы: MZ, ELF или Mach-O нужного процессора
fn right_binary(b: &[u8]) -> bool {
    if b.len() < 64 { return false; }
    match (std::env::consts::OS, std::env::consts::ARCH) {
        ("windows", _) => b.starts_with(b"MZ"),
        ("linux" | "android", a) => b.starts_with(b"\x7fELF") && u16::from_le_bytes([b[18], b[19]]) == match a { "x86_64" => 62, "aarch64" => 183, "arm" => 40, _ => 0 },
        ("macos", a) => b.starts_with(&[0xcf, 0xfa, 0xed, 0xfe]) && u32::from_le_bytes([b[4], b[5], b[6], b[7]]) == if a == "aarch64" { 0x0100_000c } else { 0x0100_0007 },
        _ => false,
    }
}
/// Путь запоминается при запуске: в Linux после переименования файла
/// current_exe указывает уже на «.old»
static EXE: LazyLock<PathBuf> = LazyLock::new(|| std::env::current_exe().unwrap_or_default());
fn exe() -> PathBuf { EXE.clone() }
fn with(p: &Path, ext: &str) -> PathBuf { let mut s = p.as_os_str().to_owned(); s.push(ext); s.into() }

fn mode() -> &'static str {
    if cfg!(target_os = "android") || crate::config::var("TORRSTREAM_ANDROID").is_some() { return "android"; }
    // Собран cargo и лежит в его папке — это запуск из исходников
    if exe().parent().and_then(|d| d.file_name()).is_some_and(|d| d == "debug" || d == "release") { return "source"; }
    if cfg!(windows) { return "windows"; }
    if std::env::var_os("INVOCATION_ID").is_some() { return "service"; }
    #[cfg(target_os = "macos")]
    if std::os::unix::process::parent_id() == 1 { return "service"; }
    "manual"
}
fn can_update() -> bool {
    if matches!(mode(), "android" | "source") { return false; }
    let probe = exe().with_file_name(format!(".torrstream-{}", std::process::id()));
    let ok = std::fs::write(&probe, b"").is_ok();
    let _ = std::fs::remove_file(probe);
    ok
}

pub fn checked(c: &Ctx) -> bool { c.updater.0.lock().unwrap().checked > 0 }
pub fn state(c: &Ctx) -> Value {
    let n = c.updater.0.lock().unwrap();
    let (m, latest) = (mode(), n.manifest["version"].as_str());
    let old = !matches!(m, "android" | "source") && with(&exe(), ".old").exists();
    json!({
        "current": VERSION, "latest": latest, "available": latest.is_some_and(|l| newer(l, VERSION)),
        "notes": n.manifest["notes"].as_array().map(|a| a.iter().take(30).map(js::string).collect::<Vec<_>>()).unwrap_or_default(),
        "checkedAt": n.checked, "error": n.error, "busy": n.busy, "step": n.step, "progress": n.progress, "mode": m, "canSelfUpdate": can_update(),
        "platform": platform(), "auto": c.db.meta("update_auto").as_deref() == Some("1"), "autoHours": HOURS, "activeStreams": crate::hls::count(c),
        "rollback": if old { json!({ "version": c.db.meta("update_prev_version") }) } else { Value::Null }
    })
}
pub fn set_auto(c: &Ctx, on: bool) { c.db.set_meta("update_auto", if on { "1" } else { "0" }); }

pub async fn check(c: &Arc<Ctx>) {
    let got: Result<Value, String> = async {
        if !crate::online() { return Err("нет сети".into()); }
        let u = format!("{}{}t={}", *MANIFEST, if MANIFEST.contains('?') { "&" } else { "?" }, now_ms());
        let r = c.web.get(u).header("user-agent", "TorrStream-server").timeout(Duration::from_secs(20)).send().await.map_err(|e| e.without_url().to_string())?;
        if !r.status().is_success() { return Err(format!("HTTP {}", r.status().as_u16())); }
        let v: Value = r.json().await.map_err(|_| "ответ не похож на JSON".to_string())?;
        if v["version"].as_str().and_then(version).is_none() { return Err("в описании версии нет номера".into()); }
        Ok(v)
    }.await;
    let mut n = c.updater.0.lock().unwrap();
    match got { Ok(v) => { n.manifest = v; n.error = None; } Err(e) => n.error = Some(format!("Не удалось проверить обновление: {e}")) }
    n.checked = now_ms();
}

fn step(c: &Ctx, s: &str, progress: i64) { let mut n = c.updater.0.lock().unwrap(); n.step = Some(s.into()); n.progress = progress; }
async fn run(bin: &Path, args: &[&str], secs: u64) -> Result<String, String> {
    let f = tokio::process::Command::new(bin).args(args).stdin(std::process::Stdio::null()).kill_on_drop(true).output();
    let o = tokio::time::timeout(Duration::from_secs(secs), f).await.map_err(|_| "нет ответа".to_string())?.map_err(|e| e.to_string())?;
    if o.status.success() { Ok(String::from_utf8_lossy(&o.stdout).into_owned()) } else { Err(js::cut(String::from_utf8_lossy(&o.stderr).trim(), 300)) }
}

async fn replace(c: &Arc<Ctx>, reason: &str) -> Result<(), String> {
    let io = |e: std::io::Error| e.to_string();
    step(c, "Проверяю версию", -1);
    check(c).await;
    let (m, err) = { let n = c.updater.0.lock().unwrap(); (n.manifest.clone(), n.error.clone()) };
    if let Some(e) = err { return Err(e); }
    let latest = m["version"].as_str().unwrap_or("").to_string();
    if !newer(&latest, VERSION) { return Err("Уже установлена последняя версия".into()); }
    let key = format!("{}-rust", platform());
    let a = &m["assets"][&key];
    let s = |k: &str| a[k].as_str().unwrap_or("").to_string();
    if s("zip").is_empty() || s("file").is_empty() || s("sha256").is_empty() { return Err(format!("В релизе нет сборки для {key}")); }
    if s("zipSha256").is_empty() { return Err("В описании версии нет контрольной суммы архива".into()); }
    let url = if s("url").is_empty() { url::Url::parse(&MANIFEST).and_then(|b| b.join(&s("zip"))).map_err(|e| e.to_string())?.to_string() } else { s("url") };
    if !url.to_lowercase().starts_with("https:") { return Err("Сборка должна скачиваться по https".into()); }

    let title = format!("Скачиваю {latest}");
    step(c, &title, 0);
    let r = c.web.get(&url).header("user-agent", "TorrStream-server").timeout(Duration::from_secs(1800)).send().await.map_err(|e| e.without_url().to_string())?;
    if !r.status().is_success() { return Err(format!("скачивание: HTTP {}", r.status().as_u16())); }
    let total = r.content_length().or(a["zipSize"].as_u64()).unwrap_or(0);
    let (mut zip, mut body) = (vec![], r.bytes_stream());
    while let Some(b) = body.next().await {
        zip.extend_from_slice(&b.map_err(|_| "обрыв скачивания".to_string())?);
        if zip.len() > 500 << 20 { return Err("Архив слишком большой".into()); }
        if total > 0 { step(c, &title, (zip.len() as u64 * 100 / total).min(99) as i64); }
    }
    if hex::encode(sha2::Sha256::digest(&zip)) != s("zipSha256") { return Err("Архив повреждён (sha256 не совпал) — попробуйте ещё раз".into()); }

    step(c, "Распаковываю", -1);
    let bin = {
        use std::io::Read;
        let mut z = zip::ZipArchive::new(std::io::Cursor::new(zip)).map_err(|e| e.to_string())?;
        let f = z.by_name(&s("file")).map_err(|_| format!("В архиве нет {}", s("file")))?;
        let mut b = vec![];
        f.take(1 << 30).read_to_end(&mut b).map_err(io)?;
        b
    };
    if hex::encode(sha2::Sha256::digest(&bin)) != s("sha256") { return Err("Сборка в архиве не совпала с описанием версии".into()); }
    if !right_binary(&bin) { return Err(format!("Сборка не для этой системы ({})", platform())); }

    let me = exe();
    let (next, old) = (with(&me, ".new"), with(&me, ".old"));
    std::fs::write(&next, &bin).map_err(io)?;
    #[cfg(unix)] { use std::os::unix::fs::PermissionsExt; std::fs::set_permissions(&next, std::fs::Permissions::from_mode(0o755)).map_err(io)?; }
    #[cfg(target_os = "macos")] {
        let p = next.display().to_string();
        let _ = run(Path::new("/usr/bin/xattr"), &["-c", &p], 30).await;
        run(Path::new("/usr/bin/codesign"), &["--force", "--sign", "-", &p], 30).await.map_err(|e| format!("Не удалось подписать сборку: {e}"))?;
    }
    step(c, "Проверяю, что новая версия запускается", -1);
    let said = run(&next, &["--version"], 60).await.map_err(|e| format!("Новая версия не запускается: {e}"))?;
    if !said.contains(&latest) { return Err(format!("Новая сборка сообщила другую версию: {}", js::cut(said.trim(), 60))); }
    step(c, "Заменяю файл", -1);
    let _ = std::fs::remove_file(&old);
    std::fs::rename(&me, &old).map_err(io)?;
    if let Err(e) = std::fs::rename(&next, &me) { let _ = std::fs::rename(&old, &me); return Err(format!("Не удалось заменить файл сервера: {e}")); }
    c.db.set_meta("update_prev_version", VERSION);
    println!("✅ Сервер обновлён {VERSION} → {latest} ({reason}), прежняя версия: {}", old.display());
    Ok(())
}
pub async fn install(c: &Arc<Ctx>, reason: &str) -> Result<(), String> {
    if !can_update() { return Err(if mode() == "android" { "Сервер на Android обновляется в приложении TorrStream Server" } else { "Этот сервер нельзя обновить отсюда (запущен из исходников или нет прав на папку)" }.into()); }
    {
        let mut n = c.updater.0.lock().unwrap();
        if n.busy { return Err("Обновление уже идёт".into()); }
        n.busy = true;
        n.error = None;
    }
    // Отдельной задачей: закрытая вкладка админки не оборвёт замену файла
    let (c2, why) = (c.clone(), reason.to_string());
    let r = tokio::spawn(async move { replace(&c2, &why).await }).await.unwrap_or_else(|e| Err(e.to_string()));
    match r {
        Ok(()) => { step(c, "Перезапуск", -1); restart(c); Ok(()) }
        Err(e) => {
            let mut n = c.updater.0.lock().unwrap();
            (n.busy, n.step, n.progress, n.error) = (false, None, -1, Some(e.clone()));
            let _ = std::fs::remove_file(with(&exe(), ".new"));
            eprintln!("❌ Обновление сервера: {e}");
            Err(e)
        }
    }
}
pub fn rollback(c: &Arc<Ctx>) -> Result<(), String> {
    if !can_update() { return Err("Этот сервер нельзя обновлять отсюда".into()); }
    let me = exe();
    let (old, tmp) = (with(&me, ".old"), with(&me, ".swap"));
    if !old.exists() { return Err("Прежней версии нет".into()); }
    { let mut n = c.updater.0.lock().unwrap(); if n.busy { return Err("Идёт обновление".into()); } n.busy = true; }
    let _ = std::fs::remove_file(&tmp);
    if let Err(e) = std::fs::rename(&me, &tmp).and_then(|_| std::fs::rename(&old, &me)).and_then(|_| std::fs::rename(&tmp, &old)) {
        if !me.exists() && tmp.exists() { let _ = std::fs::rename(&tmp, &me); }
        c.updater.0.lock().unwrap().busy = false;
        return Err(format!("Не удалось вернуть прежнюю версию: {e}"));
    }
    c.db.set_meta("update_prev_version", VERSION);
    step(c, "Перезапуск", -1);
    restart(c);
    Ok(())
}

/// Служба поднимет сервер сама, иначе — отдельным процессом с паузой
fn restart(c: &Arc<Ctx>) {
    let me = exe();
    #[cfg(windows)] {
        use std::os::windows::process::CommandExt;
        let _ = std::process::Command::new("cmd.exe").raw_arg(format!("/d /s /c \"ping -n 3 127.0.0.1 >nul & start \"TorrStream\" \"{}\"\"", me.display())).creation_flags(0x0800_0000 | 0x0000_0200).spawn();
    }
    #[cfg(unix)] if mode() == "manual" {
        let q = |s: String| format!("'{}'", s.replace('\'', "'\\''"));
        let log = c.cfg.app_dir.join("server.log");
        let _ = std::process::Command::new("/bin/sh").arg("-c").arg(format!("sleep 2; exec {} >> {} 2>&1", q(me.display().to_string()), q(log.display().to_string())))
            .stdin(std::process::Stdio::null()).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null()).spawn();
    }
    let c = c.clone();
    tokio::spawn(async move { tokio::time::sleep(Duration::from_millis(800)).await; crate::shutdown(&c); std::process::exit(0); });
}
pub fn start(c: Arc<Ctx>) {
    LazyLock::force(&EXE);
    if mode() == "source" || !crate::online() { return; }
    let _ = std::fs::remove_file(with(&exe(), ".new"));
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_secs(120)).await;
        loop {
            check(&c).await;
            let s = state(&c);
            if s["available"] == true && s["auto"] == true && s["canSelfUpdate"] == true && HOURS.contains(&chrono::Local::now().hour()) { let _ = install(&c, "автоустановка").await; }
            tokio::time::sleep(Duration::from_secs(1800)).await;
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn compare() {
        assert!(newer("TorrStream.1.0.76", "TorrStream.1.0.75"));
        assert!(newer("1.1.0", "1.0.99"));
        assert!(!newer("1.0.75", "1.0.75"));
        assert!(!newer("нет", "1.0.75"));
    }
}
