//! Чтение видео по сети и нарезка встроенными библиотеками FFmpeg
//! (csrc/av.c). Каждый поток работает в своём системном потоке.
use crate::guard;
use crate::net_address as na;
use crate::store::Store;
use crate::vod::{Job as VodJob, Next, Vod};
use bytes::Bytes;
use std::ffi::{c_char, c_int, c_void, CStr, CString};
use std::net::IpAddr;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, LazyLock, Mutex, Once};
use std::time::Duration;
use tokio::sync::oneshot;
use tokio_util::sync::CancellationToken;
use url::Url;

#[repr(C)]
struct Host {
    user: *mut c_void,
    read: extern "C" fn(*mut c_void, *mut u8, c_int) -> c_int,
    seek: extern "C" fn(*mut c_void, i64) -> i64,
    size: extern "C" fn(*mut c_void) -> i64,
    stopped: extern "C" fn(*mut c_void) -> c_int,
    wait: extern "C" fn(*mut c_void) -> c_int,
    open: extern "C" fn(*mut c_void, *const c_char) -> c_int,
    write: extern "C" fn(*mut c_void, c_int, *const u8, c_int) -> c_int,
    close: extern "C" fn(*mut c_void, c_int),
    grid: extern "C" fn(*mut c_void, *const i64, c_int, i64),
    next: extern "C" fn(*mut c_void, c_int, *mut c_int) -> c_int,
    begin: extern "C" fn(*mut c_void, c_int, c_int) -> c_int,
    data: extern "C" fn(*mut c_void, c_int, c_int, *const u8, c_int),
    end: extern "C" fn(*mut c_void, c_int, c_int),
    head: extern "C" fn(*mut c_void, c_int, *const u8, c_int),
    cue: extern "C" fn(*mut c_void, c_int, i64, i64, *const u8, c_int),
    ended: extern "C" fn(*mut c_void, c_int) -> c_int,
}
#[repr(C)]
struct VodTask {
    url: *const c_char, video_tag: *const c_char,
    strict: c_int, strip_dovi: c_int, nb_audio: c_int, nb_subs: c_int,
    audio: *const c_int, audio_copy: *const c_int, subs: *const c_int,
}
#[repr(C)]
struct Job {
    url: *const c_char, out: *const c_char, segments: *const c_char, var_map: *const c_char, video_tag: *const c_char,
    start: f64,
    copyts: c_int, strict: c_int, strip_dovi: c_int, hls_sub: c_int,
    nb_audio: c_int, nb_subs: c_int,
    audio: *const c_int, audio_copy: *const c_int, subs: *const c_int,
    sub_names: *const *const c_char,
}
extern "C" {
    fn ts_init();
    fn ts_error() -> *const c_char;
    fn ts_probe(h: *mut Host, url: *const c_char, json: *mut *mut c_char) -> c_int;
    fn ts_free(s: *mut c_char);
    fn ts_hls(h: *mut Host, j: *const Job) -> c_int;
    fn ts_vod(h: *mut Host, j: *const VodTask) -> c_int;
}
fn last_error(code: c_int) -> String {
    let s = unsafe { CStr::from_ptr(ts_error()) }.to_string_lossy().trim().to_string();
    if s.is_empty() { format!("код {code}") } else { s }
}

// ---------- файл по сети ----------

/// Откуда читать: адрес и IP, проверенные guard::check_upstream
#[derive(Clone)]
pub struct Input { pub url: Url, pub ips: Vec<IpAddr> }

/// HTTP с произвольным доступом: Range, повтор после обрыва, перенаправления с
/// той же проверкой адреса.
struct Source {
    rt: tokio::runtime::Handle, input: Input, stop: CancellationToken,
    clients: Vec<(String, reqwest::Client)>,
    body: Option<reqwest::Response>,
    /// Начало непрочитанного куска и сам кусок
    at: u64, chunk: Bytes,
    pos: u64, size: Option<u64>, ranged: bool, opened: bool,
    /// Сбой после всех повторов: дальше спрашивать бесполезно
    failed: Option<String>,
    /// Поток без перезапусков: прыжок обрывает ожидание сети
    vod: Option<Arc<Vod>>,
}
/// Чтение прервано прыжком — это не сбой
const LEFT: &str = "Прыжок";
enum Fault { Fatal(String), Again(String) }
/// Вперёд ближе этого — дочитываем то же соединение, а не открываем новое
const SKIP: u64 = 1 << 20;

impl Source {
    fn new(rt: tokio::runtime::Handle, input: Input, stop: CancellationToken) -> Source {
        Source { rt, input, stop, clients: vec![], body: None, at: 0, chunk: Bytes::new(), pos: 0, size: None, ranged: false, opened: false, failed: None, vod: None }
    }
    fn client(&mut self, u: &Url, ips: &[IpAddr]) -> Result<reqwest::Client, Fault> {
        let key = u.origin().ascii_serialization();
        if let Some(c) = self.clients.iter().find(|c| c.0 == key) { return Ok(c.1.clone()); }
        let c = guard::pinned(u, ips).connect_timeout(Duration::from_secs(10)).read_timeout(Duration::from_secs(60)).no_gzip().no_brotli()
            .user_agent("TorrStream").build().map_err(|e| Fault::Fatal(e.to_string()))?;
        self.clients.push((key, c.clone()));
        Ok(c)
    }
    async fn open(&mut self) -> Result<(), Fault> {
        let (mut url, mut ips) = (self.input.url.clone(), self.input.ips.clone());
        let home = ips.iter().any(na::is_internal);
        self.body = None;
        self.chunk = Bytes::new();
        for _ in 0..6 {
            let r = self.client(&url, &ips)?.get(url.clone()).header("range", format!("bytes={}-", self.pos)).send().await.map_err(|e| Fault::Again(e.without_url().to_string()))?;
            let s = r.status().as_u16();
            if matches!(s, 301 | 302 | 303 | 307 | 308) {
                let next = r.headers().get("location").and_then(|l| url.join(l.to_str().ok()?).ok()).filter(|u| matches!(u.scheme(), "http" | "https")).ok_or_else(|| Fault::Fatal("Некорректное перенаправление".into()))?;
                ips = guard::resolve(&next).await.map_err(|e| Fault::Fatal(e.error))?;
                if ips.iter().any(na::is_forbidden) || (!home && ips.iter().any(na::is_internal)) { return Err(Fault::Fatal("Перенаправление на запрещённый адрес".into())); }
                url = next;
                continue;
            }
            let h = |n: &str| r.headers().get(n).and_then(|v| v.to_str().ok()).unwrap_or("").to_string();
            match s {
                206 => { self.size = h("content-range").rsplit('/').next().and_then(|t| t.parse().ok()).or(self.size); self.ranged = true; }
                200 if self.pos == 0 => { self.size = r.content_length(); self.ranged = h("accept-ranges").contains("bytes"); }
                416 => { self.at = self.pos; return Ok(()); }
                500.. | 408 | 429 => return Err(Fault::Again(format!("HTTP {s}"))),
                _ => return Err(Fault::Fatal(format!("HTTP {s}"))),
            }
            self.at = self.pos;
            self.body = Some(r);
            return Ok(());
        }
        Err(Fault::Fatal("Слишком много перенаправлений".into()))
    }
    /// Куcок, начинающийся с pos; пустой — конец файла
    async fn fill(&mut self) -> Result<(), Fault> {
        if self.size.is_some_and(|s| self.pos >= s) { self.chunk = Bytes::new(); self.at = self.pos; return Ok(()); }
        if self.body.is_none() || self.pos < self.at || self.pos > self.at + self.chunk.len() as u64 + SKIP { self.open().await?; }
        self.opened = true;
        loop {
            let skip = (self.pos - self.at).min(self.chunk.len() as u64);
            let _ = self.chunk.split_to(skip as usize);
            self.at += skip;
            if !self.chunk.is_empty() { return Ok(()); }
            let Some(r) = self.body.as_mut() else { return Ok(()) };
            match r.chunk().await {
                Ok(Some(b)) => self.chunk = b,
                Ok(None) => { self.body = None; return if self.size.is_some_and(|s| self.at < s) { Err(Fault::Again("Соединение закрыто раньше времени".into())) } else { Ok(()) }; }
                Err(e) => { self.body = None; return Err(Fault::Again(e.without_url().to_string())); }
            }
        }
    }
    /// То же с повторами: сбой сети на секунды показ не обрывает
    fn ready(&mut self) -> Result<(), String> {
        if let Some(e) = &self.failed { return Err(e.clone()); }
        let r = self.retry();
        if let Err(e) = &r { if e != LEFT { self.failed = Some(e.clone()); } }
        r
    }
    fn retry(&mut self) -> Result<(), String> {
        let (rt, stop, vod) = (self.rt.clone(), self.stop.clone(), self.vod.clone());
        let left = || async { match &vod { Some(v) => while !v.leaving() { v.kick.notified().await }, None => std::future::pending().await } };
        rt.block_on(async {
            let mut tries = 0u32;
            loop {
                let r = tokio::select! { biased; _ = stop.cancelled() => return Err("Остановлено".into()), _ = left() => return Err(LEFT.into()), r = self.fill() => r };
                match r {
                    Ok(()) => return Ok(()),
                    Err(Fault::Fatal(e)) => return Err(e),
                    Err(Fault::Again(e)) => { self.body = None; tries += 1; if tries > if self.opened { 5 } else { 2 } { return Err(e); } }
                }
                tokio::select! { _ = stop.cancelled() => return Err("Остановлено".into()), _ = left() => return Err(LEFT.into()), _ = tokio::time::sleep(Duration::from_millis(if tries == 1 { 50 } else { 200 << tries.min(4) })) => {} }
            }
        })
    }
}

// ---------- управление потоком ----------

/// Память на поток, как в браузерном WASM: просмотренное уходит, вперёд — пока
/// помещается следующий сегмент. TORRSTREAM_STREAM_MB, по умолчанию 100
pub static LIMIT: LazyLock<u64> = LazyLock::new(|| crate::config::var("TORRSTREAM_STREAM_MB").and_then(|v| v.parse::<u64>().ok()).unwrap_or(100).max(8) << 20);

/// Общее у потока нарезки и запросов к нему
#[derive(Default)]
pub struct Control { pub stop: CancellationToken, room: Mutex<Room>, wake: Condvar, pub done: AtomicBool }
#[derive(Default)]
struct Room {
    paused: bool,
    /// Лежит байт; размер последнего сегмента — столько же попросит следующий
    held: u64, last: u64,
    /// Номера: последний готовый сегмент видео и тот, что сейчас играет
    newest: i64, playing: i64,
}
impl Room {
    /// Один готовый сегмент впереди нужен всегда: без него плеер встанет
    fn full(&self) -> bool { self.held + self.last > *LIMIT && self.newest > self.playing }
}
impl Control {
    pub fn paused(&self) -> bool { let r = self.room.lock().unwrap(); r.paused || r.full() }
    pub fn pause(&self, on: bool) { self.room.lock().unwrap().paused = on; self.wake.notify_all(); }
    /// Сегменты тяжёлые: место нужнее впереди, чем под просмотренное
    pub fn heavy(&self) -> bool { self.room.lock().unwrap().last > *LIMIT / 8 }
    pub fn halt(&self) { self.stop.cancel(); self.wake.notify_all(); }
    /// Плеер дошёл до сегмента playing, освободилось freed байт
    pub fn played(&self, playing: i64, freed: u64) {
        let mut r = self.room.lock().unwrap();
        r.playing = playing;
        r.held = r.held.saturating_sub(freed);
        drop(r);
        self.wake.notify_all();
    }
    fn saved(&self, video: Option<i64>, bytes: u64) {
        let mut r = self.room.lock().unwrap();
        r.held += bytes;
        if let Some(n) = video { r.newest = n; r.last = bytes; }
    }
}

/// Задание на нарезку
pub struct Hls {
    pub input: Input, pub start: f64,
    /// Папка потока в хранилище; tracks — звук и субтитры отдельными дорожками
    pub dir: String, pub tracks: bool,
    pub video_tag: Option<&'static str>, pub strict: i32, pub strip_dovi: bool,
    /// Дорожки звука и копировать ли их как есть
    pub audio: Vec<(i32, bool)>, pub subs: Vec<i32>,
}
struct Work {
    src: Source, ctl: Arc<Control>,
    out: Option<(Arc<Store>, String, bool)>,
    files: Vec<Option<(String, Vec<u8>)>>,
    ready: Option<oneshot::Sender<Result<(), String>>>,
    error: String,
    vod: Option<Arc<Vod>>,
}
fn work<'a>(u: *mut c_void) -> &'a mut Work { unsafe { &mut *(u as *mut Work) } }

extern "C" fn read(u: *mut c_void, buf: *mut u8, n: c_int) -> c_int {
    let w = work(u);
    if let Err(e) = w.src.ready() { w.error = e; return -1; }
    let n = (n as usize).min(w.src.chunk.len());
    let b = w.src.chunk.split_to(n);
    unsafe { std::ptr::copy_nonoverlapping(b.as_ptr(), buf, n) };
    w.src.at += n as u64;
    w.src.pos += n as u64;
    n as c_int
}
extern "C" fn seek(u: *mut c_void, pos: i64) -> i64 {
    let s = &mut work(u).src;
    if pos as u64 != s.pos && s.opened && !s.ranged { return -1; }
    s.pos = pos as u64;
    pos
}
extern "C" fn size(u: *mut c_void) -> i64 {
    let w = work(u);
    if !w.src.opened { if let Err(e) = w.src.ready() { w.error = e; } }
    if !w.src.ranged { return -1; }
    w.src.size.map(|s| s as i64).unwrap_or(-1)
}
extern "C" fn stopped(u: *mut c_void) -> c_int { work(u).ctl.stop.is_cancelled() as c_int }
extern "C" fn wait(u: *mut c_void) -> c_int {
    let c = &work(u).ctl;
    let mut g = c.room.lock().unwrap();
    // Проверка раз в секунду — на случай, если остановили между проверкой и сном
    while (g.paused || g.full()) && !c.stop.is_cancelled() { g = c.wake.wait_timeout(g, Duration::from_secs(1)).unwrap().0; }
    drop(g);
    c.stop.is_cancelled() as c_int
}
fn video_number(name: &str, tracks: bool) -> Option<i64> { name.strip_prefix(if tracks { "video/seg" } else { "segment" })?.strip_suffix(".mp4")?.parse().ok() }
extern "C" fn open(u: *mut c_void, name: *const c_char) -> c_int {
    let w = work(u);
    if w.out.is_none() { return -1; }
    let name = unsafe { CStr::from_ptr(name) }.to_string_lossy();
    let name = name.strip_prefix("mem:/").unwrap_or(&name).to_string();
    let i = w.files.iter().position(|f| f.is_none()).unwrap_or_else(|| { w.files.push(None); w.files.len() - 1 });
    w.files[i] = Some((name, vec![]));
    i as c_int
}
extern "C" fn write(u: *mut c_void, id: c_int, buf: *const u8, n: c_int) -> c_int {
    let w = work(u);
    let (Some((store, dir, _)), Some(Some((name, data)))) = (&w.out, w.files.get_mut(id as usize)) else { return -1 };
    let b = unsafe { std::slice::from_raw_parts(buf, n as usize) };
    // Субтитры плеер дочитывает по мере появления реплик
    if name.starts_with("subs/") { store.append(&format!("{dir}/{name}"), b); } else { data.extend_from_slice(b); }
    n
}
extern "C" fn close(u: *mut c_void, id: c_int) {
    let w = work(u);
    let (Some((store, dir, tracks)), Some(Some((name, data)))) = (&w.out, w.files.get_mut(id as usize).map(|f| f.take())) else { return };
    if name.starts_with("subs/") { return; }
    if name.ends_with(".mp4") { w.ctl.saved(video_number(&name, *tracks), data.len() as u64); }
    if let Err(e) = store.write(&format!("{dir}/{name}"), data.into()) { eprintln!("❌ HLS: не удалось сохранить {dir}/{name}: {e}"); }
    if name == if *tracks { "video/index.m3u8" } else { "stream_main.m3u8" } { if let Some(r) = w.ready.take() { let _ = r.send(Ok(())); } }
}
// ---------- поток без перезапусков (vod.rs) ----------

fn vod<'a>(u: *mut c_void) -> &'a Arc<Vod> { work(u).vod.as_ref().expect("поток с сеткой") }
fn bytes<'a>(b: *const u8, n: c_int) -> &'a [u8] { if n <= 0 { &[] } else { unsafe { std::slice::from_raw_parts(b, n as usize) } } }
extern "C" fn grid(u: *mut c_void, starts: *const i64, n: c_int, duration: i64) {
    let w = work(u);
    vod(u).grid(unsafe { std::slice::from_raw_parts(starts, n as usize) }, duration);
    if let Some(r) = w.ready.take() { let _ = r.send(Ok(())); }
}
extern "C" fn next(u: *mut c_void, idle: c_int, audio: *mut c_int) -> c_int {
    match vod(u).next(idle != 0) {
        Next::Go => -1,
        Next::Stop => -2,
        Next::Jump(seg, a) => { let w = work(u); w.src.failed = None; w.error.clear(); unsafe { *audio = a as c_int }; seg as c_int }
    }
}
extern "C" fn begin(u: *mut c_void, track: c_int, seg: c_int) -> c_int { vod(u).begin(track as usize, seg as i64) as c_int }
extern "C" fn data(u: *mut c_void, track: c_int, seg: c_int, b: *const u8, n: c_int) { vod(u).data(track as usize, seg as i64, bytes(b, n)) }
extern "C" fn end(u: *mut c_void, track: c_int, seg: c_int) { vod(u).end(track as usize, seg as i64) }
extern "C" fn head(u: *mut c_void, track: c_int, b: *const u8, n: c_int) { vod(u).head(track as usize, bytes(b, n)) }
extern "C" fn cue(u: *mut c_void, sub: c_int, from: i64, to: i64, b: *const u8, n: c_int) { vod(u).cue(sub as usize, from, to, &String::from_utf8_lossy(bytes(b, n))) }
extern "C" fn ended(u: *mut c_void, code: c_int) -> c_int {
    let (w, v) = (work(u), vod(u));
    if code == 0 {
        if v.leaving() || v.ctl.stop.is_cancelled() { return 0; }
        let Some(e) = w.src.failed.clone() else { return 1 };
        eprintln!("❌ HLS: чтение остановилось: {e}");
        v.stalled(Some(503));
        return 0;
    }
    if code < 0 && !v.leaving() && !v.ctl.stop.is_cancelled() { eprintln!("❌ HLS: {}", if w.error.is_empty() { last_error(code) } else { w.error.clone() }); }
    const INVALIDDATA: c_int = -1094995529;
    v.stalled((code < 0).then_some(if code == INVALIDDATA && w.src.failed.is_none() { 404 } else { 503 }));
    0
}
fn host(w: &mut Work) -> Host {
    static INIT: Once = Once::new();
    INIT.call_once(|| unsafe { ts_init() });
    Host { user: w as *mut Work as *mut c_void, read, seek, size, stopped, wait, open, write, close, grid, next, begin, data, end, head, cue, ended }
}

/// Сведения о файле, как у ffprobe -show_format -show_streams
pub async fn probe(input: Input, limit: Duration) -> Result<serde_json::Value, String> {
    let ctl = Arc::new(Control::default());
    let _stop = ctl.stop.clone().drop_guard();
    let rt = tokio::runtime::Handle::current();
    let c2 = ctl.clone();
    let job = tokio::task::spawn_blocking(move || {
        let url = CString::new(input.url.as_str()).map_err(|e| e.to_string())?;
        let mut w = Work { src: Source::new(rt, input, c2.stop.clone()), ctl: c2, out: None, files: vec![], ready: None, error: String::new(), vod: None };
        let mut h = host(&mut w);
        let mut p: *mut c_char = std::ptr::null_mut();
        let r = unsafe { ts_probe(&mut h, url.as_ptr(), &mut p) };
        if r < 0 { return Err(if w.error.is_empty() { last_error(r) } else { w.error }); }
        let s = unsafe { CStr::from_ptr(p) }.to_string_lossy().into_owned();
        unsafe { ts_free(p) };
        serde_json::from_str(&s).map_err(|e| e.to_string())
    });
    tokio::time::timeout(limit, job).await.map_err(|_| "Файл не ответил вовремя".to_string())?.map_err(|e| e.to_string())?
}

/// Запустить нарезку; канал ответит, когда готов плейлист или стало ясно, что его не будет
pub fn start(j: Hls, store: Arc<Store>, ctl: Arc<Control>) -> std::io::Result<oneshot::Receiver<Result<(), String>>> {
    let (tx, rx) = oneshot::channel();
    let rt = tokio::runtime::Handle::current();
    std::thread::Builder::new().name("hls".into()).stack_size(4 << 20).spawn(move || {
        let s = |t: &str| CString::new(t).unwrap_or_default();
        let has_sub = !j.tracks && !j.subs.is_empty();
        let map = if j.tracks {
            if j.audio.is_empty() { "v:0,name:video".to_string() } else { (0..j.audio.len()).fold("v:0,agroup:aud,name:video".to_string(), |m, k| format!("{m} a:{k},agroup:aud,name:audio{k}")) }
        } else { format!("v:0{}{},name:main", if j.audio.is_empty() { "" } else { ",a:0" }, if has_sub { ",s:0" } else { "" }) };
        let (url, var_map) = (s(j.input.url.as_str()), s(&map));
        let (out, segments) = if j.tracks { (s("mem:/%v/index.m3u8"), s("mem:/%v/seg%d.mp4")) } else { (s("mem:/stream_%v.m3u8"), s("mem:/segment%d.mp4")) };
        let tag = j.video_tag.map(&s);
        let audio: Vec<c_int> = j.audio.iter().map(|a| a.0).collect();
        let copy: Vec<c_int> = j.audio.iter().map(|a| a.1 as c_int).collect();
        let subs: &[c_int] = if j.tracks { &j.subs } else { &[] };
        let names: Vec<CString> = subs.iter().map(|i| s(&format!("mem:/subs/s{i}.vtt"))).collect();
        let name_ptrs: Vec<*const c_char> = names.iter().map(|n| n.as_ptr()).collect();
        let job = Job {
            url: url.as_ptr(), out: out.as_ptr(), segments: segments.as_ptr(), var_map: var_map.as_ptr(), video_tag: tag.as_ref().map_or(std::ptr::null(), |t| t.as_ptr()),
            start: j.start, copyts: j.tracks as c_int, strict: j.strict, strip_dovi: j.strip_dovi as c_int, hls_sub: if has_sub { j.subs[0] } else { -1 },
            nb_audio: audio.len() as c_int, nb_subs: subs.len() as c_int, audio: audio.as_ptr(), audio_copy: copy.as_ptr(), subs: subs.as_ptr(), sub_names: name_ptrs.as_ptr(),
        };
        let mut w = Work { src: Source::new(rt, j.input.clone(), ctl.stop.clone()), ctl: ctl.clone(), out: Some((store, j.dir.clone(), j.tracks)), files: vec![], ready: Some(tx), error: String::new(), vod: None };
        let mut h = host(&mut w);
        let r = unsafe { ts_hls(&mut h, &job) };
        ctl.done.store(true, Ordering::Relaxed);
        let e = if w.error.is_empty() { last_error(r) } else { w.error.clone() };
        if r < 0 && !ctl.stop.is_cancelled() { eprintln!("❌ HLS [{}]: {e}", j.dir); }
        if let Some(t) = w.ready.take() { let _ = t.send(Err(e)); }
    })?;
    Ok(rx)
}

/// Открыть файл как поток без перезапусков. Канал ответит, когда известна сетка
/// сегментов; отказ — у файла нет индекса или он не читается
pub fn start_vod(j: VodJob, v: Arc<Vod>) -> std::io::Result<oneshot::Receiver<Result<(), String>>> {
    let (tx, rx) = oneshot::channel();
    let rt = tokio::runtime::Handle::current();
    std::thread::Builder::new().name("hls".into()).stack_size(4 << 20).spawn(move || {
        let url = CString::new(j.input.url.as_str()).unwrap_or_default();
        let tag = j.video_tag.map(|t| CString::new(t).unwrap_or_default());
        let audio: Vec<c_int> = j.audio.iter().map(|a| a.0).collect();
        let copy: Vec<c_int> = j.audio.iter().map(|a| a.1 as c_int).collect();
        let task = VodTask {
            url: url.as_ptr(), video_tag: tag.as_ref().map_or(std::ptr::null(), |t| t.as_ptr()), strict: j.strict, strip_dovi: j.strip_dovi as c_int,
            nb_audio: audio.len() as c_int, nb_subs: j.subs.len() as c_int, audio: audio.as_ptr(), audio_copy: copy.as_ptr(), subs: j.subs.as_ptr(),
        };
        let mut src = Source::new(rt, j.input.clone(), v.ctl.stop.clone());
        src.vod = Some(v.clone());
        let mut w = Work { src, ctl: v.ctl.clone(), out: None, files: vec![], ready: Some(tx), error: String::new(), vod: Some(v.clone()) };
        let mut h = host(&mut w);
        let r = unsafe { ts_vod(&mut h, &task) };
        v.ctl.done.store(true, Ordering::Relaxed);
        if let Some(t) = w.ready.take() { let _ = t.send(Err(if w.error.is_empty() { last_error(r) } else { w.error.clone() })); }
    })?;
    Ok(rx)
}

#[cfg(test)]
mod tests {
    use super::*;
    /// AV_SAMPLES — папка с файлами, рядом с каждым — вывод ffprobe в <файл>.json
    #[tokio::test(flavor = "multi_thread")]
    async fn like_ffprobe() {
        let Ok(dir) = std::env::var("AV_SAMPLES") else { return };
        let app = axum::Router::new().fallback_service(tower_http::services::ServeDir::new(&dir));
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = l.local_addr().unwrap().port();
        tokio::spawn(async move { axum::serve(l, app).await });
        let mut n = 0;
        for e in std::fs::read_dir(&dir).unwrap().flatten() {
            let f = e.file_name().into_string().unwrap();
            let Some(name) = f.strip_suffix(".json") else { continue };
            let want: serde_json::Value = serde_json::from_slice(&std::fs::read(e.path()).unwrap()).unwrap();
            let url = Url::parse(&format!("http://127.0.0.1:{port}/{name}")).unwrap();
            let got = probe(Input { url, ips: vec!["127.0.0.1".parse().unwrap()] }, Duration::from_secs(20)).await.unwrap();
            assert_eq!(got["streams"].as_array().unwrap().len(), want["streams"].as_array().unwrap().len(), "{name}");
            // Всё, что сообщаем мы, совпадает с ffprobe
            for (g, w) in got["streams"].as_array().unwrap().iter().zip(want["streams"].as_array().unwrap()).chain([(&got["format"], &want["format"])]) {
                for (k, v) in g.as_object().unwrap() {
                    if let ("disposition", Some(d)) = (k.as_str(), v.as_object()) { for (k, v) in d { assert_eq!(v, &w["disposition"][k], "{name}: {k}"); } } else { assert_eq!(v, &w[k], "{name}: {k}"); }
                }
            }
            n += 1;
        }
        assert!(n > 0);
    }
}
