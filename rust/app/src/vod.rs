//! Поток без перезапусков: плейлист на весь файл известен сразу, а сегменты
//! готовятся по запросу. Файл открыт один раз (csrc/vod.c), перемотка и смена
//! звука переводят чтение на нужное место, субтитры копятся все сразу.
use crate::av::{Control, Input};
use crate::store::Store;
use bytes::Bytes;
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::fmt::Write;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::Duration;
use tokio::sync::{watch, Notify};

/// На столько секунд сдвинуто время внутри сегментов (VOD_SHIFT в csrc/vod.c)
pub const SHIFT: i64 = 10;
/// Плеер просит дальше этого от места чтения — прыгаем, а не ждём
const NEAR: i64 = 2;
/// Запас видео у плеера, сегментов
const AHEAD: i64 = 10;
/// Чтение увели раньше первой части (опоздал запрос с прежнего места) — просим снова
const AGAIN: Duration = Duration::from_secs(1);
/// Столько ждём сегмент: раздача бывает медленной
const PATIENCE: Duration = Duration::from_secs(45);
/// Текст субтитров одной дорожки
const CUES: usize = 4 << 20;

/// Дорожка: 0 — видео, 1 + k — звук k. Вместе с номером сегмента
type Key = (usize, i64);
/// Сегмент, который ещё пишется: его уже отдают по частям
#[derive(Default)]
struct Growing {
    parts: Mutex<Vec<Bytes>>, state: watch::Sender<(usize, Life)>,
    /// Частей в этот заход: после прыжка сегмент пишется с начала, а отданное уже отдано
    again: AtomicUsize,
}
#[derive(Default, Clone, Copy, PartialEq)]
enum Life { #[default] Going, Done, Dropped }
struct Cues { all: BTreeSet<(i64, i64, String)>, bytes: usize }

#[derive(Default)]
struct State {
    /// Начала сегментов и конец файла, секунды
    grid: Vec<f64>,
    goal: Option<(i64, usize)>,
    audio: usize,
    /// Что пишется или будет следующим: видео и звук
    pos: [i64; 2],
    growing: HashMap<Key, Arc<Growing>>,
    held: BTreeMap<Key, u64>,
    total: u64, last: u64,
    playing: i64,
    paused: bool, idle: bool, failed: Option<u16>,
    heads: HashMap<usize, Bytes>,
    cues: Vec<Cues>,
    /// Чего ждут запросы; номер -1 — заголовок дорожки
    waiting: Vec<Key>,
}
pub struct Vod {
    store: Arc<Store>, dir: String, limit: u64,
    st: Mutex<State>, wake: Condvar,
    /// Звонок ждущим запросам; прерывание чтения при прыжке
    bell: watch::Sender<()>, pub kick: Notify, pub ctl: Arc<Control>,
}
/// Сегмент целиком или то, что готово, и продолжение
pub enum Found { Whole(Bytes), Parts(Parts) }
pub struct Parts { seg: Arc<Growing>, next: usize, _wait: Waiting }
struct Waiting(Arc<Vod>, Key);
impl Waiting { fn new(v: &Arc<Vod>, k: Key) -> Waiting { v.st.lock().unwrap().waiting.push(k); v.wake.notify_all(); Waiting(v.clone(), k) } }
impl Drop for Waiting { fn drop(&mut self) { let mut s = self.0.st.lock().unwrap(); if let Some(i) = s.waiting.iter().position(|k| *k == self.1) { s.waiting.swap_remove(i); } } }

impl Parts {
    /// Следующая часть; None — сегмент закончился, ошибка — чтение ушло в другое место
    pub async fn next(&mut self) -> Option<std::io::Result<Bytes>> {
        let mut rx = self.seg.state.subscribe();
        loop {
            let (n, life) = *rx.borrow_and_update();
            if self.next < n { self.next += 1; return Some(Ok(self.seg.parts.lock().unwrap()[self.next - 1].clone())); }
            match life { Life::Done => return None, Life::Dropped => return Some(Err(std::io::ErrorKind::Interrupted.into())), Life::Going => {} }
            if tokio::time::timeout(PATIENCE, rx.changed()).await.is_err() { return Some(Err(std::io::ErrorKind::TimedOut.into())); }
        }
    }
}

fn name(track: usize) -> String { if track == 0 { "video".into() } else { format!("audio{}", track - 1) } }
fn stamp(ms: i64) -> String { let ms = ms.max(0); format!("{:02}:{:02}:{:02}.{:03}", ms / 3_600_000, ms / 60_000 % 60, ms / 1000 % 60, ms % 1000) }

impl State {
    fn count(&self) -> i64 { self.grid.len() as i64 - 1 }
    fn forget(&mut self, k: &Key) -> bool { self.held.remove(k).map(|n| self.total -= n).is_some() }
    /// Ждут то, до чего чтение дойдёт само: останавливаться нельзя
    fn urgent(&self) -> bool {
        self.waiting.iter().any(|k| if k.1 < 0 { !self.heads.contains_key(&k.0) } else { let p = self.pos[k.0.min(1)]; !self.held.contains_key(k) && k.1 >= p && k.1 <= p + NEAR })
    }
    /// Что можно убрать: чужой звук, просмотренное, потом то, что дальше места чтения
    fn spare(&self, limit: u64) -> Option<Key> {
        let keep = if self.last > limit / 8 { self.playing } else { self.playing - 1 };
        let own = |k: &&Key| k.0 == 0 || k.0 == self.audio + 1;
        self.held.keys().find(|k| !own(k))
            .or_else(|| self.held.keys().filter(|k| k.1 < keep).min_by_key(|k| k.1))
            .or_else(|| self.held.keys().filter(|k| k.1 > self.pos[0].max(self.playing + 1)).max_by_key(|k| k.1)).copied()
    }
}

impl Vod {
    pub fn new(store: Arc<Store>, dir: String, limit: u64, subs: usize, ctl: Arc<Control>) -> Arc<Vod> {
        let st = State { cues: (0..subs).map(|_| Cues { all: BTreeSet::new(), bytes: 0 }).collect(), ..Default::default() };
        Arc::new(Vod { store, dir, limit, st: Mutex::new(st), wake: Condvar::new(), bell: watch::channel(()).0, kick: Notify::new(), ctl })
    }
    fn file(&self, k: &Key) -> String { format!("{}/{}/seg{}.mp4", self.dir, name(k.0), k.1) }

    // ---------- со стороны чтения ----------

    pub fn grid(&self, starts: &[i64], duration: i64) {
        let mut s = self.st.lock().unwrap();
        s.grid = starts.iter().chain([&duration]).map(|t| *t as f64 / 1e6).collect();
    }
    /// Перед каждым пакетом: прыжок, пауза или дальше
    pub fn next(&self, idle: bool) -> Next {
        let mut s = self.st.lock().unwrap();
        s.idle = idle;
        loop {
            if self.ctl.stop.is_cancelled() { return Next::Stop; }
            if let Some((seg, audio)) = s.goal.take() { s.audio = audio; s.idle = false; s.failed = None; return Next::Jump(seg, audio); }
            if !idle && !self.full(&mut s) { return Next::Go; }
            s = self.wake.wait_timeout(s, Duration::from_millis(500)).unwrap().0;
        }
    }
    /// Памяти нет даже после уборки. Сегмент, которого ждут, пишем всё равно
    fn full(&self, s: &mut State) -> bool {
        while s.total + s.last > self.limit {
            let Some(k) = s.spare(self.limit) else { break };
            s.forget(&k);
            self.store.unlink(&self.file(&k));
        }
        !s.urgent() && (s.paused || (s.total + s.last > self.limit && s.pos[0] > s.playing + 1))
    }
    /// Прыжок уже заказан — читать дальше незачем
    pub fn leaving(&self) -> bool { self.st.lock().unwrap().goal.is_some() }
    pub fn begin(&self, track: usize, seg: i64) -> bool {
        let mut s = self.st.lock().unwrap();
        if s.goal.is_some() { return false; }
        s.pos[track.min(1)] = seg;
        if s.held.contains_key(&(track, seg)) { return false; }
        s.growing.entry((track, seg)).or_default().again.store(0, Ordering::Relaxed);
        drop(s);
        self.bell.send_replace(());
        true
    }
    pub fn data(&self, track: usize, seg: i64, b: &[u8]) {
        let Some(g) = self.st.lock().unwrap().growing.get(&(track, seg)).cloned() else { return };
        let n = g.again.fetch_add(1, Ordering::Relaxed);
        let mut p = g.parts.lock().unwrap();
        if n < p.len() { return; }
        p.push(Bytes::copy_from_slice(b));
        drop(p);
        g.state.send_modify(|s| s.0 += 1);
    }
    pub fn end(&self, track: usize, seg: i64) {
        let k = (track, seg);
        let Some(g) = self.st.lock().unwrap().growing.get(&k).cloned() else {
            let mut s = self.st.lock().unwrap();
            if s.goal.is_none() { s.pos[track.min(1)] = seg + 1; }
            return;
        };
        let all: Bytes = g.parts.lock().unwrap().concat().into();
        let size = all.len() as u64;
        if let Err(e) = self.store.write(&self.file(&k), all) { eprintln!("❌ HLS: не удалось сохранить {}: {e}", self.file(&k)); }
        {
            let mut s = self.st.lock().unwrap();
            s.growing.remove(&k);
            if s.held.insert(k, size).is_none() { s.total += size; }
            if track == 0 { s.last = size; }
            if s.goal.is_none() { s.pos[track.min(1)] = seg + 1; }
        }
        g.state.send_modify(|s| s.1 = Life::Done);
        self.bell.send_replace(());
    }
    pub fn head(&self, track: usize, b: &[u8]) {
        self.st.lock().unwrap().heads.entry(track).or_insert_with(|| Bytes::copy_from_slice(b));
        self.bell.send_replace(());
    }
    pub fn cue(&self, sub: usize, from: i64, to: i64, text: &str) {
        let text = text.trim();
        if text.is_empty() || to <= from { return; }
        let mut s = self.st.lock().unwrap();
        let near = s.grid.get(s.playing.max(0) as usize).map(|t| (t * 1000.0) as i64).unwrap_or(0);
        let Some(c) = s.cues.get_mut(sub) else { return };
        let n = text.len();
        // Пустая строка внутри реплики для WebVTT — конец реплики
        if c.all.insert((from / 1000, to / 1000, text.replace('\r', "").replace("\n\n", "\n"))) { c.bytes += n; }
        while c.bytes > CUES {
            let old = if c.all.first().is_some_and(|f| f.0 < near) { c.all.pop_first() } else { c.all.pop_last() };
            c.bytes -= old.map(|o| o.2.len()).unwrap_or(c.bytes).min(c.bytes);
        }
    }
    /// Файл кончился или чтение сорвалось: до следующего прыжка делать нечего
    /// error — чем ответить ждущим: 404 — файл не такой, как обещал индекс (плеер
    /// вернётся к прежнему способу), 503 — раздача не отвечает
    pub fn stalled(&self, error: Option<u16>) {
        let mut s = self.st.lock().unwrap();
        if s.goal.is_some() { return; }
        s.idle = true;
        if error.is_some() { s.failed = error; Self::abort(&mut s, |_| false); }
        drop(s);
        self.bell.send_replace(());
    }
    fn abort(s: &mut State, keep: impl Fn(&Key) -> bool) { s.growing.retain(|k, g| { let stay = keep(k); if !stay { g.state.send_modify(|x| x.1 = Life::Dropped); } stay }); }

    // ---------- со стороны плеера ----------

    pub fn starts(&self) -> Vec<f64> { self.st.lock().unwrap().grid.clone() }
    pub fn at(&self, t: f64) -> i64 { let s = self.st.lock().unwrap(); (s.grid.partition_point(|g| *g <= t) as i64 - 1).clamp(0, (s.count() - 1).max(0)) }
    pub fn go(&self, seg: i64, audio: usize) { self.jump(&mut self.st.lock().unwrap(), seg, audio); }
    fn jump(&self, s: &mut State, seg: i64, audio: usize) {
        // Начатое рядом с новым местом допишется: его, возможно, уже качают. При смене
        // звука плеер стоит на месте, а видео у него набрано на десятки секунд вперёд
        Self::abort(s, |k| (k.0 == 0 && k.1 <= seg + AHEAD || k.0 == audio + 1 && k.1 <= seg + NEAR) && k.1 >= seg);
        s.goal = Some((seg, audio));
        s.pos = [seg; 2];
        s.playing = seg;
        s.failed = None;
        self.wake.notify_all();
        self.kick.notify_one();
    }
    pub fn pause(&self, on: bool) { self.st.lock().unwrap().paused = on; self.wake.notify_all(); }
    pub fn paused(&self) -> bool { let mut s = self.st.lock().unwrap(); s.idle || self.full(&mut s) }
    /// Плеер играет сегмент seg
    pub fn played(&self, seg: i64) { let mut s = self.st.lock().unwrap(); if s.goal.is_none() { s.playing = seg.clamp(0, (s.count() - 1).max(0)); } drop(s); self.wake.notify_all(); }
    /// Есть ли смысл просто подождать; нет — чтение прыгает
    fn want(&self, k: Key) {
        let mut s = self.st.lock().unwrap();
        let audio = s.goal.map(|g| g.1).unwrap_or(s.audio);
        let same = k.0 == 0 || k.0 == audio + 1;
        let p = s.pos[k.0.min(1)];
        if same && s.failed.is_none() && (!s.idle || s.goal.is_some()) && k.1 >= p && k.1 <= p + NEAR { return; }
        // Видео и звук одной перемотки просят соседние сегменты: берём меньший
        let seg = match s.goal { Some((g, _)) if (g - k.1).abs() <= NEAR => g.min(k.1), _ => k.1 };
        self.jump(&mut s, seg, if k.0 == 0 { audio } else { k.0 - 1 });
    }
    pub async fn segment(self: &Arc<Self>, track: usize, seg: i64) -> Result<Found, u16> {
        let k = (track, seg);
        let mut wait = Waiting::new(self, k);
        let mut rx = self.bell.subscribe();
        let mut asked = false;
        let until = tokio::time::Instant::now() + PATIENCE;
        loop {
            rx.borrow_and_update();
            let (growing, held) = {
                let s = self.st.lock().unwrap();
                if seg < 0 || seg >= s.count() { return Err(404); }
                if let (true, Some(code)) = (asked, s.failed) { return Err(code); }
                (s.growing.get(&k).cloned(), s.held.contains_key(&k))
            };
            if let Some(g) = growing {
                let mut p = Parts { seg: g, next: 0, _wait: wait };
                // Первую часть ждём здесь: пока её нет, ещё можно ответить отказом
                return match p.next().await { Some(Ok(_)) => { p.next = 0; Ok(Found::Parts(p)) } None => Ok(Found::Whole(Bytes::new())),
                    Some(Err(_)) if tokio::time::Instant::now() < until => {
                        wait = p._wait;
                        let _ = tokio::time::timeout(AGAIN, rx.changed()).await;
                        asked = false;
                        continue;
                    }
                    Some(Err(_)) => Err(503),
                };
            }
            if held {
                if let Some(b) = self.store.read(&self.file(&k)) { return Ok(Found::Whole(b)); }
                self.st.lock().unwrap().forget(&k);
                continue;
            }
            if !asked { self.want(k); asked = true; continue; }
            tokio::select! {
                _ = self.ctl.stop.cancelled() => return Err(404),
                r = tokio::time::timeout_at(until, rx.changed()) => if !matches!(r, Ok(Ok(()))) { return Err(503); }
            }
        }
    }
    pub async fn init(self: &Arc<Self>, track: usize) -> Option<Bytes> {
        let _wait = Waiting::new(self, (track, -1));
        let mut rx = self.bell.subscribe();
        let until = tokio::time::Instant::now() + PATIENCE;
        loop {
            rx.borrow_and_update();
            if let Some(b) = self.st.lock().unwrap().heads.get(&track) { return Some(b.clone()); }
            tokio::select! {
                _ = self.ctl.stop.cancelled() => return None,
                r = tokio::time::timeout_at(until, rx.changed()) => if !matches!(r, Ok(Ok(()))) { return None; }
            }
        }
    }
    /// Реплики, которые кончаются не раньше from секунд
    pub fn vtt(&self, sub: usize, from: f64) -> Option<String> {
        let s = self.st.lock().unwrap();
        let mut o = String::from("WEBVTT\n\n");
        for (a, b, t) in s.cues.get(sub)?.all.iter().filter(|c| c.1 as f64 >= from * 1000.0) { let _ = write!(o, "{} --> {}\n{t}\n\n", stamp(*a), stamp(*b)); }
        Some(o)
    }
}
pub enum Next { Go, Stop, Jump(i64, usize) }

/// Плейлист дорожки: весь файл
pub fn playlist(grid: &[f64]) -> String {
    let longest = grid.windows(2).map(|w| w[1] - w[0]).fold(1.0, f64::max);
    let mut o = format!("#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-TARGETDURATION:{}\n#EXT-X-MEDIA-SEQUENCE:0\n#EXT-X-PLAYLIST-TYPE:VOD\n#EXT-X-MAP:URI=\"init.mp4\"\n", longest.ceil());
    for (i, w) in grid.windows(2).enumerate() { let _ = write!(o, "#EXTINF:{:.6},\nseg{i}.mp4\n", w[1] - w[0]); }
    o + "#EXT-X-ENDLIST\n"
}

/// Задание: дорожки и как их отдавать
pub struct Job {
    pub input: Input,
    pub video_tag: Option<&'static str>, pub strict: i32, pub strip_dovi: bool,
    pub audio: Vec<(i32, bool)>, pub subs: Vec<i32>,
}

#[cfg(test)]
mod tests {
    use super::*;
    /// 100 сегментов по 4 с, предел — limit байт
    fn vod(tag: &str, limit: u64) -> Arc<Vod> {
        let store = Arc::new(Store::new(std::env::temp_dir().join(format!("ts-vod-{tag}-{}", std::process::id())), 64));
        store.open_dir("a/g0");
        let v = Vod::new(store, "a/g0".into(), limit, 1, Arc::new(Control::default()));
        v.grid(&(0..100).map(|i| i * 4_000_000).collect::<Vec<_>>(), 400_000_000);
        v
    }
    fn write(v: &Vod, track: usize, seg: i64, parts: &[&[u8]]) {
        if !v.begin(track, seg) { return; }
        for p in parts { v.data(track, seg, p); }
        v.end(track, seg);
    }
    fn jump(v: &Vod) -> Option<(i64, usize)> { v.st.lock().unwrap().goal }

    #[test]
    fn whole_playlist() {
        let p = playlist(&[0.0, 4.5, 10.0]);
        assert!(p.contains("#EXT-X-TARGETDURATION:6\n") && p.contains("#EXTINF:4.500000,\nseg0.mp4\n#EXTINF:5.500000,\nseg1.mp4\n") && p.ends_with("#EXT-X-ENDLIST\n"));
        let v = vod("grid", 1 << 20);
        assert_eq!([v.at(0.0), v.at(3.9), v.at(4.0), v.at(399.0), v.at(9999.0)], [0, 0, 1, 99, 99]);
    }
    #[test]
    fn near_waits_far_jumps() {
        let v = vod("jump", 1 << 20);
        v.go(10, 0);
        assert!(matches!(v.next(true), Next::Jump(10, 0)));
        for near in [(0, 10), (1, 10), (0, 12)] { v.want(near); assert_eq!(jump(&v), None); }
        v.want((1, 50));
        assert_eq!(jump(&v), Some((50, 0)));
        // Звук и видео одной перемотки просят по очереди — прыжок один
        v.want((0, 51));
        assert_eq!(jump(&v), Some((50, 0)));
        assert!(matches!(v.next(false), Next::Jump(50, 0)));
        // Другая дорожка звука — прыжок на месте
        v.want((3, 50));
        assert_eq!(jump(&v), Some((50, 2)));
        // Пока прыжок не выполнен, прежнее место уже не пишется
        assert!(!v.begin(0, 50) && v.leaving());
    }
    #[test]
    fn memory_limit() {
        let v = vod("limit", 10_000);
        v.go(0, 0);
        v.next(true);
        for seg in 0..30 {
            write(&v, 0, seg, &[&[1; 900]]);
            write(&v, 1, seg, &[&[2; 100]]);
            v.played(seg);
            assert!(matches!(v.next(false), Next::Go));
            assert!(v.st.lock().unwrap().total <= 10_000);
        }
        // Плеер стоит — чтение останавливается, не выбрасывая того, что впереди
        for seg in 30..60 { if v.paused() { break; } write(&v, 0, seg, &[&[1; 900]]); }
        assert!(v.paused());
        let s = v.st.lock().unwrap();
        assert!(s.held.contains_key(&(0, 30)) && s.total <= 11_000, "{}", s.total);
    }
    #[test]
    fn cues_from_place() {
        let v = vod("cues", 1 << 20);
        v.go(0, 0);
        v.next(true);
        v.cue(0, 1_000_000, 2_000_000, "раз\n\nдва");
        v.cue(0, 1_000_000, 2_000_000, "раз\n\nдва");
        v.cue(0, 3_661_500_000, 3_662_000_000, "три");
        assert_eq!(v.vtt(0, 0.0).unwrap(), "WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nраз\nдва\n\n01:01:01.500 --> 01:01:02.000\nтри\n\n");
        assert!(!v.vtt(0, 10.0).unwrap().contains("раз"));
        assert!(v.vtt(1, 0.0).is_none());
    }
    #[tokio::test(flavor = "multi_thread")]
    async fn parts_while_writing() {
        let v = vod("parts", 1 << 20);
        assert!(matches!(v.segment(0, 100).await, Err(404)));
        let w = v.clone();
        let read = std::thread::spawn(move || {
            assert!(matches!(w.next(true), Next::Jump(7, 0)));
            assert!(w.begin(0, 7));
            w.data(0, 7, b"one");
            std::thread::sleep(Duration::from_millis(100));
            // Прыжок рядом: сегмент пишется с начала, отданное не повторяется
            w.go(6, 0);
            assert!(matches!(w.next(false), Next::Jump(6, 0)));
            write(&w, 0, 6, &[b"six"]);
            write(&w, 0, 7, &[b"one", b"two"]);
        });
        let Ok(Found::Parts(mut p)) = v.segment(0, 7).await else { panic!("частями") };
        let mut got = vec![];
        while let Some(b) = p.next().await { got.push(b.unwrap()); }
        assert_eq!(got, ["one", "two"]);
        read.join().unwrap();
        assert!(matches!(v.segment(0, 7).await, Ok(Found::Whole(b)) if b == "onetwo"));
        // Индекс обманул — отказ сразу, без ожидания
        let w = v.clone();
        std::thread::spawn(move || { assert!(matches!(w.next(true), Next::Jump(..))); w.stalled(Some(404)); });
        assert!(matches!(v.segment(0, 60).await, Err(404)));
    }
}
