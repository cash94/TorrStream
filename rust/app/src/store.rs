//! Сегменты и плейлисты HLS: в памяти до лимита, сверх него — на диске
//! (lib/hls-store.js).
use crate::ctx::Ctx;
use crate::http::{Req, Resp};
use bytes::Bytes;
use http::Method;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;

const MB: u64 = 1_048_576;

#[derive(Default)]
struct Mem { dirs: BTreeMap<String, HashMap<String, Bytes>>, open: HashSet<String>, bytes: u64, files: u64 }
pub struct Store { dir: PathBuf, limit: AtomicU64, mem: Mutex<Mem> }

/// Только латиница, цифры, «_-.» и ни одной части с точки
fn is_rel(rel: &str) -> bool { crate::zod::matches(r"^[A-Za-z0-9_-]+(?:/[A-Za-z0-9_][A-Za-z0-9_.-]*)*$", rel) }
fn split(rel: &str) -> (&str, &str) { rel.rsplit_once('/').unwrap_or(("", rel)) }
fn within(d: &str, dir: &str) -> bool { d.strip_prefix(dir).is_some_and(|r| r.is_empty() || r.starts_with('/')) }

/// Настройка в мегабайтах: «auto» — четверть памяти, но не больше 2 ГБ
pub fn auto_mb(total: u64) -> u64 { (total / 4 / MB).min(2048) }
pub fn limit_mb(setting: Option<String>, total: u64) -> u64 {
    setting.filter(|s| s != "auto").and_then(|s| s.parse::<f64>().ok()).filter(|n| *n >= 0.0).map(|n| n as u64).unwrap_or_else(|| auto_mb(total))
}
pub fn total_memory() -> u64 { let mut s = sysinfo::System::new(); s.refresh_memory(); s.total_memory() }

impl Mem {
    fn get(&self, rel: &str) -> Option<Bytes> { let (d, n) = split(rel); self.dirs.get(d)?.get(n).cloned() }
    fn remove(&mut self, rel: &str) -> bool {
        let (d, n) = split(rel);
        let Some(files) = self.dirs.get_mut(d) else { return false };
        let Some(b) = files.remove(n) else { return false };
        if files.is_empty() { self.dirs.remove(d); }
        self.bytes -= b.len() as u64;
        self.files -= 1;
        true
    }
    fn set(&mut self, rel: &str, b: Bytes) {
        self.remove(rel);
        let (d, n) = split(rel);
        self.bytes += b.len() as u64;
        self.files += 1;
        self.dirs.entry(d.into()).or_default().insert(n.into(), b);
    }
    fn is_open(&self, rel: &str) -> bool { self.open.iter().any(|d| within(rel, d)) }
}

impl Store {
    pub fn new(dir: PathBuf, limit_mb: u64) -> Store { Store { dir, limit: AtomicU64::new(limit_mb * MB), mem: Default::default() } }
    fn abs(&self, rel: &str) -> PathBuf { rel.split('/').fold(self.dir.clone(), |p, s| p.join(s)) }
    pub fn set_limit(&self, mb: u64) { self.limit.store(mb * MB, Ordering::Relaxed); }
    /// Занято байт, файлов, лимит
    pub fn stats(&self) -> (u64, u64, u64) { let m = self.mem.lock().unwrap(); (m.bytes, m.files, self.limit.load(Ordering::Relaxed)) }

    /// Папка принимает файлы, пока её не удалили: опоздавшая запись не оживит поток
    pub fn open_dir(&self, rel: &str) { self.mem.lock().unwrap().open.insert(rel.into()); }
    pub fn write(&self, rel: &str, b: Bytes) -> std::io::Result<()> {
        if !is_rel(rel) { return Err(std::io::ErrorKind::InvalidInput.into()); }
        let limit = self.limit.load(Ordering::Relaxed);
        let was;
        {
            let mut m = self.mem.lock().unwrap();
            if !m.is_open(rel) { return Ok(()); }
            was = m.remove(rel);
            if limit > 0 && m.bytes + b.len() as u64 <= limit { m.set(rel, b); drop(m); if !was { let _ = std::fs::remove_file(self.abs(rel)); } return Ok(()); }
        }
        let p = self.abs(rel);
        std::fs::create_dir_all(p.parent().unwrap())?;
        let tmp = p.with_extension("tmp");
        std::fs::write(&tmp, b)?;
        std::fs::rename(&tmp, &p)
    }
    /// Дописать (субтитры): всегда в памяти, это единицы килобайт
    pub fn append(&self, rel: &str, b: &[u8]) {
        let mut m = self.mem.lock().unwrap();
        if !is_rel(rel) || !m.is_open(rel) { return; }
        let old = m.get(rel).unwrap_or_default();
        m.set(rel, [&old[..], b].concat().into());
    }
    pub fn read(&self, rel: &str) -> Option<Bytes> {
        if !is_rel(rel) { return None; }
        if let Some(b) = self.mem.lock().unwrap().get(rel) { return Some(b); }
        std::fs::read(self.abs(rel)).ok().map(Bytes::from)
    }
    pub fn text(&self, rel: &str) -> String { self.read(rel).map(|b| String::from_utf8_lossy(&b).into_owned()).unwrap_or_default() }
    pub fn size(&self, rel: &str) -> u64 {
        if let Some(b) = self.mem.lock().unwrap().get(rel) { return b.len() as u64; }
        std::fs::metadata(self.abs(rel)).map(|m| m.len()).unwrap_or(0)
    }
    pub fn exists(&self, rel: &str) -> bool { is_rel(rel) && (self.mem.lock().unwrap().get(rel).is_some() || self.abs(rel).exists()) }
    pub fn list(&self, dir: &str) -> HashSet<String> {
        let mut names: HashSet<String> = self.mem.lock().unwrap().dirs.get(dir).map(|f| f.keys().cloned().collect()).unwrap_or_default();
        for e in std::fs::read_dir(self.abs(dir)).into_iter().flatten().flatten() {
            let n = e.file_name().to_string_lossy().into_owned();
            if e.file_type().is_ok_and(|t| t.is_file()) && !n.ends_with(".tmp") { names.insert(n); }
        }
        names
    }
    pub fn unlink(&self, rel: &str) -> bool { let m = self.mem.lock().unwrap().remove(rel); std::fs::remove_file(self.abs(rel)).is_ok() || m }
    pub fn remove_dir(&self, dir: &str) {
        if !is_rel(dir) { return; }
        {
            let mut m = self.mem.lock().unwrap();
            m.open.retain(|d| !within(d, dir));
            let gone: Vec<String> = m.dirs.keys().filter(|d| within(d, dir)).cloned().collect();
            for d in gone { for b in m.dirs.remove(&d).unwrap().values() { m.bytes -= b.len() as u64; m.files -= 1; } }
        }
        let _ = std::fs::remove_dir_all(self.abs(dir));
    }
    /// Папки потоков, в памяти и на диске
    pub fn streams(&self) -> HashSet<String> {
        let mut s: HashSet<String> = { let m = self.mem.lock().unwrap(); m.dirs.keys().chain(m.open.iter()).filter_map(|d| d.split('/').next()).map(String::from).collect() };
        s.extend(std::fs::read_dir(&self.dir).into_iter().flatten().flatten().filter(|e| e.file_type().is_ok_and(|t| t.is_dir())).map(|e| e.file_name().to_string_lossy().into_owned()));
        s.retain(|n| crate::hls::is_id(n));
        s
    }
    /// Убрать из субтитров реплики, закончившиеся раньше cutoff секунд
    pub fn trim_vtt(&self, rel: &str, cutoff: f64) {
        let mut m = self.mem.lock().unwrap();
        let Some(b) = m.get(rel) else { return };
        if let Some(t) = trimmed(&String::from_utf8_lossy(&b), cutoff) { m.set(rel, t.into()); }
    }

    /// GET /hls/<поток>/…: память, затем диск; понимает Range
    pub async fn serve(&self, c: &Ctx, q: &Req) -> Option<Resp> {
        if !matches!(q.method, Method::GET | Method::HEAD) { return None; }
        let rel = q.path.get(..5).filter(|p| p.eq_ignore_ascii_case("/hls/")).map(|_| &q.path[5..]).filter(|r| is_rel(r))?;
        let mem = self.mem.lock().unwrap().get(rel);
        let b = match mem { Some(b) => b, None => tokio::fs::read(self.abs(rel)).await.ok()?.into() };
        let len = b.len();
        let mime = match rel.rsplit('.').next().unwrap_or("") { "m3u8" => "application/vnd.apple.mpegurl", "mp4" => "video/mp4", "vtt" => "text/vtt; charset=utf-8", _ => "application/octet-stream" };
        let mut r = Resp::new(200).set("content-type", mime).set("cache-control", "no-cache").set("accept-ranges", "bytes");
        let mut part = b;
        match range(q.header("range"), len) {
            Some(Err(())) => return Some(r.status(416).set("content-range", &format!("bytes */{len}"))),
            Some(Ok((from, to))) => { r = r.status(206).set("content-range", &format!("bytes {from}-{to}/{len}")); part = part.slice(from..to + 1); }
            None => {}
        }
        if q.method == Method::GET && !rel.ends_with(".m3u8") { crate::traffic::add(c, &q.client_id, part.len() as i64); }
        r.put("content-length", &part.len().to_string());
        r.body = part.into();
        Some(r)
    }
}

fn range(h: &str, len: usize) -> Option<Result<(usize, usize), ()>> {
    let (a, b) = h.strip_prefix("bytes=")?.split_once('-')?;
    let n = |s: &str| if s.is_empty() { Some(None) } else { s.parse::<usize>().ok().map(Some) };
    let (from, to) = match (n(a)?, n(b)?) {
        (Some(f), t) => (f, t.unwrap_or(usize::MAX).min(len.saturating_sub(1))),
        (None, Some(t)) => (len.saturating_sub(t), len.saturating_sub(1)),
        (None, None) => return None,
    };
    Some(if from > to || from >= len { Err(()) } else { Ok((from, to)) })
}

fn vtt_time(t: &str) -> f64 { t.split(':').fold(0.0, |s, p| s * 60.0 + p.parse::<f64>().unwrap_or(0.0)) }
fn trimmed(text: &str, cutoff: f64) -> Option<String> {
    let text = text.replace("\r\n", "\n");
    let mut blocks: Vec<&str> = text.split("\n\n").collect();
    if blocks.len() < 3 { return None; }
    let (n, last) = (blocks.len(), blocks.len() - 1); // последняя реплика может быть недописана
    let mut i = 0;
    blocks.retain(|b| {
        i += 1;
        let end = b.lines().find_map(|l| l.split_once(" --> ")).and_then(|(_, e)| e.split_whitespace().next()).map(vtt_time);
        i == 1 || i - 1 == last || end.is_none_or(|e| e >= cutoff)
    });
    (blocks.len() < n).then(|| blocks.join("\n\n"))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn memory_then_disk() {
        let dir = std::env::temp_dir().join(format!("ts-store-{}", std::process::id()));
        let s = Store::new(dir.clone(), 1);
        s.write("a/g0/x.mp4", Bytes::from_static(b"1")).unwrap();
        assert!(!s.exists("a/g0/x.mp4"), "папка не открыта");
        s.open_dir("a/g0");
        s.write("a/g0/x.mp4", Bytes::from(vec![1; 700_000])).unwrap();
        s.write("a/g0/video/y.mp4", Bytes::from(vec![2; 700_000])).unwrap();
        assert_eq!((s.stats().0, s.stats().1), (700_000, 1));
        assert_eq!((s.size("a/g0/video/y.mp4"), s.list("a/g0/video").len()), (700_000, 1));
        assert!(s.read("../x").is_none() && s.read("a/../x").is_none() && s.read("a/.x").is_none());
        s.remove_dir("a");
        assert!(!s.exists("a/g0/x.mp4") && !s.exists("a/g0/video/y.mp4") && s.stats().0 == 0);
        let _ = std::fs::remove_dir_all(dir);
    }
    #[test]
    fn ranges() {
        assert_eq!(range("", 10), None);
        assert_eq!(range("bytes=2-", 10), Some(Ok((2, 9))));
        assert_eq!(range("bytes=2-50", 10), Some(Ok((2, 9))));
        assert_eq!(range("bytes=-3", 10), Some(Ok((7, 9))));
        assert_eq!(range("bytes=10-", 10), Some(Err(())));
        assert_eq!(range("bytes=-", 10), None);
    }
    #[test]
    fn vtt() {
        let t = "WEBVTT\n\n00:01.000 --> 00:02.000\nа\n\n01:00:01.000 --> 01:00:02.000\nб\n\n00:03.000 --> 00:0";
        assert_eq!(trimmed(t, 10.0).unwrap(), "WEBVTT\n\n01:00:01.000 --> 01:00:02.000\nб\n\n00:03.000 --> 00:0");
        assert!(trimmed(t, 1.0).is_none());
    }
}
