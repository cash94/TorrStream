//! Серверное воспроизведение: видео как есть, звук в AAC, субтитры в WebVTT
//! (services/hls.js, routes/hls.js). Режет av.rs, хранит store.rs.
use crate::av::{self, Control, Input};
use crate::ctx::Ctx;
use crate::http::{Fail, Out, Req, Resp, Router};
use crate::js::{self, now_ms};
use crate::vod::{self, Found, Vod};
use crate::{config, file_info, guard, schemas};
use http::Method;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::Duration;

pub const MAX_TRACKS: i64 = 8;
const IDLE: i64 = 40_000;
/// Сколько потоков сразу; 0 — серверное воспроизведение выключено
static MAX_STREAMS: LazyLock<usize> = LazyLock::new(|| config::var("TORRSTREAM_MAX_STREAMS").and_then(|v| v.parse().ok()).unwrap_or(24));
const TEXT_SUBS: &[&str] = &["subrip", "srt", "ass", "ssa", "mov_text", "webvtt", "text"];
const COPY_AUDIO: &[&str] = &["aac", "ac3", "eac3", "mp3", "opus", "flac", "dts", "truehd", "alac"];
const STRICT_AUDIO: &[&str] = &["opus", "flac", "dts", "truehd", "alac"];
const NOT_FOUND: &str = "Поток не найден";

#[derive(Default)]
pub struct Hls { active: Mutex<HashMap<String, Arc<Stream>>>, turns: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>, starting: AtomicI64 }
struct Stream {
    id: String, input: Input, client_id: String, generation: u32,
    /// <поток>/g<поколение> и папка с видео в нём
    dir: String, video: String,
    tracks: Option<Tracks>, audio_track: Value, multi: bool, dv: bool,
    started: i64, seen: AtomicI64, duration: Value, original: Value, offset: f64,
    info: Value, ctl: Arc<Control>,
    /// Поток без перезапусков; None — прежний, с новым поколением на каждую перемотку
    vod: Option<Arc<Vod>>,
}
#[derive(Clone)]
struct Tracks { audio: Vec<usize>, subs: Vec<usize>, selected: usize, codecs: Vec<String>, all: Vec<Value> }
struct Start { url: Input, id: String, at: f64, audio: Option<usize>, multi: bool, duration: Option<f64>, client: String, sub: Option<usize>, dv: bool, generation: u32, tracks: bool, vod: bool }

pub fn is_id(s: &str) -> bool { s.len() == 32 && s.bytes().all(|b| b.is_ascii_hexdigit()) }
fn text<'a>(v: &'a Value, k: &str) -> &'a str { v[k].as_str().unwrap_or("") }
fn lower(v: &Value, k: &str) -> String { text(v, k).trim().to_lowercase() }
fn int(v: &Value) -> i64 { js::str_or(Some(v)).trim().parse::<f64>().map(|f| f as i64).unwrap_or(0) }
fn of<'a>(p: &'a Value, kind: &'static str) -> impl Iterator<Item = &'a Value> { p["streams"].as_array().into_iter().flatten().filter(move |s| s["codec_type"] == kind) }
fn video(p: &Value) -> Option<&Value> { of(p, "video").next() }

// ---------- главный плейлист ----------

fn video_codec(name: &str, profile: &str, level: i64) -> String {
    match name {
        "h264" => {
            let p = match profile { "high" => "6400", "main" => "4d40", "baseline" | "constrained baseline" => "42e0", _ => "4240" };
            format!("avc1.{p}{:02x}", if level <= 0 { 31 } else { level })
        }
        "hevc" => format!("hvc1.{}.L{}.B0", if matches!(profile, "main 10" | "main10" | "rext") { "2.4" } else { "1.4" }, if level <= 0 { 120 } else { level }),
        "av1" => format!("av01.{}.{:02}M.08", match profile { "high" => 1, "professional" => 2, _ => 0 }, if (1..=31).contains(&level) { level } else { 19 }),
        "vp9" => "vp09.00.10.08".into(),
        _ => String::new(),
    }
}
fn audio_codec(s: &Value) -> &'static str {
    let p = text(s, "profile").to_uppercase();
    match lower(s, "codec_name").as_str() {
        "aac" => if p.contains("HE-AAC") { "mp4a.40.5" } else { "mp4a.40.2" },
        "ac3" => "ac-3", "eac3" => "ec-3", "mp3" => "mp4a.40.34", "opus" => "Opus", "flac" => "fLaC", "alac" => "alac", "truehd" => "mlpa",
        "dts" => if ["HD MA", "HD HRA", "DTS:X"].iter().any(|x| p.contains(x)) { "dtsh" } else if p.contains("EXPRESS") { "dtse" } else { "dtsc" },
        _ => "",
    }
}
fn frame_rate(v: &Value) -> f64 {
    let t = [text(v, "avg_frame_rate"), text(v, "r_frame_rate")].into_iter().find(|t| !t.is_empty()).unwrap_or("");
    let (a, b) = t.split_once('/').unwrap_or((t, "1"));
    match (a.parse::<f64>(), b.parse::<f64>()) { (Ok(a), Ok(b)) if b != 0.0 => a / b, _ => 0.0 }
}
fn bandwidth(p: &Value) -> i64 {
    let mut n = int(&p["format"]["bit_rate"]);
    if n <= 0 { n = p["streams"].as_array().into_iter().flatten().map(|s| int(&s["bit_rate"]).max(0)).sum(); }
    if n > 0 { (n as f64 * 1.1) as i64 } else { 5_000_000 }
}

/// Что делать с Dolby Vision: отдать как DV, вместе с HDR10 или убрать
#[derive(PartialEq, Debug, Clone, Copy)]
enum Dovi { None, Only, Hybrid, Strip }
struct Dv { plan: Dovi, profile: i64, level: i64, compat: i64, av1: bool }
fn dovi(p: &Value, wanted: bool) -> Dv {
    let mut d = Dv { plan: Dovi::None, profile: 0, level: 0, compat: 0, av1: false };
    let Some(v) = video(p) else { return d };
    let codec = lower(v, "codec_name");
    d.av1 = codec == "av1";
    let Some(s) = v["side_data_list"].as_array().into_iter().flatten().find(|s| text(s, "side_data_type").to_uppercase().contains("DOVI")) else { return d };
    if codec != "hevc" && !d.av1 { return d; }
    (d.profile, d.level, d.compat) = (int(&s["dv_profile"]), int(&s["dv_level"]), int(&s["dv_bl_signal_compatibility_id"]));
    d.plan = if d.compat == 0 { Dovi::Only } else if wanted && matches!(d.compat, 1 | 2 | 4) { Dovi::Hybrid } else { Dovi::Strip };
    d
}
impl Dv {
    fn codec(&self) -> String { format!("{}.{:02}.{:02}", if self.av1 { "dav1" } else { "dvh1" }, self.profile, self.level) }
    fn tag(&self, hevc: bool) -> Option<&'static str> { if self.plan == Dovi::Only { Some(if self.av1 { "dav1" } else { "dvh1" }) } else { hevc.then_some("hvc1") } }
}

fn master(p: &Value, dv: &Dv, playlist: &str, audio: &str, sub: bool) -> String {
    let none = Value::Null;
    let v = video(p).unwrap_or(&none);
    let mut o = String::from("#EXTM3U\n#EXT-X-VERSION:6\n#EXT-X-INDEPENDENT-SEGMENTS\n");
    if sub { o += "#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID=\"subs\",NAME=\"Subtitles\",DEFAULT=YES,AUTOSELECT=YES,LANGUAGE=\"und\",URI=\"stream_main_vtt.m3u8\"\n"; }
    let codec = if dv.plan == Dovi::Only { dv.codec() } else { video_codec(&lower(v, "codec_name"), &lower(v, "profile"), int(&v["level"])) };
    let codecs: Vec<&str> = [codec.as_str(), audio].into_iter().filter(|c| !c.is_empty()).collect();
    let range = match lower(v, "color_transfer").as_str() { "smpte2084" => "PQ", "arib-std-b67" => "HLG", _ if dv.plan == Dovi::Only => "PQ", _ => "" };
    let bw = bandwidth(p);
    o += &format!("#EXT-X-STREAM-INF:BANDWIDTH={bw},AVERAGE-BANDWIDTH={bw}");
    if !range.is_empty() { o += &format!(",VIDEO-RANGE={range}"); }
    if !codecs.is_empty() { o += &format!(",CODECS=\"{}\"", codecs.join(",")); }
    if dv.plan == Dovi::Hybrid { o += &format!(",SUPPLEMENTAL-CODECS=\"{}/{}\"", dv.codec(), match dv.compat { 1 => "db1p", 2 => "db2g", _ => "db4h" }); }
    let or = |k: &str, d: i64| v[k].as_i64().filter(|n| *n > 0).unwrap_or(d);
    let h = v["height"].as_i64().unwrap_or(0);
    o += &format!(",RESOLUTION={}x{}", or("width", 1920), or("height", 1080));
    let fps = frame_rate(v);
    if fps > 0.0 { o += &format!(",FRAME-RATE={fps:.3}"); }
    if sub { o += ",SUBTITLES=\"subs\""; }
    let name = match h { 2160.. => "4K UHD", 1080.. => "Full HD", 720.. => "HD", 480.. => "SD", _ => "Default" };
    o + &format!(",NAME=\"{name}\"\n{playlist}\n")
}
fn tracks_master(p: &Value, dv: &Dv, t: &Tracks) -> String {
    let codec = t.audio.iter().position(|i| *i == t.selected).map(|k| if t.codecs[k] == "aac" { "mp4a.40.2" } else { audio_codec(&t.all[t.selected]) }).unwrap_or("mp4a.40.2");
    let base = master(p, dv, "video/index.m3u8", codec, false);
    if t.audio.is_empty() { return base; }
    let q = |s: &str| s.replace('"', "'").replace(['\r', '\n'], " ");
    let media: String = t.audio.iter().enumerate().map(|(k, i)| {
        let a = &t.all[*i];
        let lang = Some(text(&a["tags"], "language")).filter(|l| !l.is_empty()).unwrap_or("und");
        let title = Some(text(&a["tags"], "title")).filter(|l| !l.is_empty()).unwrap_or(lang);
        let ch = if t.codecs[k] == "aac" { 2 } else { a["channels"].as_i64().filter(|c| *c > 0).unwrap_or(2) };
        format!("#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID=\"aud\",NAME=\"{}. {}\",LANGUAGE=\"{}\",DEFAULT={},AUTOSELECT=YES,CHANNELS=\"{ch}\",URI=\"audio{k}/index.m3u8\"\n", i + 1, q(title), q(lang), if *i == t.selected { "YES" } else { "NO" })
    }).collect();
    base.replace("#EXT-X-STREAM-INF:", &format!("{media}#EXT-X-STREAM-INF:AUDIO=\"aud\","))
}

// ---------- выбор дорожек ----------

pub fn limits(c: &Ctx) -> (i64, i64) {
    let n = |k: &str| c.db.meta(k).and_then(|v| v.parse::<i64>().ok()).filter(|n| (1..=MAX_TRACKS).contains(n)).unwrap_or(1);
    (n("hls_max_audio"), n("hls_max_subs"))
}
/// Не больше max подряд, выбранная — ближе к середине
fn window(all: &[usize], selected: usize, max: usize) -> Vec<usize> {
    if all.len() <= max { return all.to_vec(); }
    let pos = all.iter().position(|i| *i == selected).unwrap_or(0);
    let from = pos.saturating_sub((max - 1) / 2).min(all.len() - max);
    all[from..from + max].to_vec()
}
fn default_of(all: &[usize], s: &[Value]) -> usize { all.iter().copied().find(|i| s[*i]["disposition"]["default"] == 1).unwrap_or_else(|| all.first().copied().unwrap_or(0)) }
fn plan(p: &Value, audio: Option<usize>, sub: Option<usize>, multi: bool, (max_a, max_s): (i64, i64)) -> Tracks {
    let (all, subs): (Vec<Value>, Vec<Value>) = (of(p, "audio").cloned().collect(), of(p, "subtitle").cloned().collect());
    let idx: Vec<usize> = (0..all.len()).collect();
    let selected = audio.filter(|a| *a < all.len()).unwrap_or_else(|| default_of(&idx, &all));
    let audio = window(&idx, selected, max_a as usize);
    let texts: Vec<usize> = (0..subs.len()).filter(|i| TEXT_SUBS.contains(&lower(&subs[*i], "codec_name").as_str())).collect();
    let center = sub.filter(|s| texts.contains(s)).unwrap_or_else(|| default_of(&texts, &subs));
    let codecs = audio.iter().map(|i| { let n = lower(&all[*i], "codec_name"); if multi && COPY_AUDIO.contains(&n.as_str()) { n } else { "aac".into() } }).collect();
    Tracks { audio, subs: window(&texts, center, max_s as usize), selected, codecs, all }
}
/// Прежний режим: одна дорожка звука — номер и копировать ли как есть
fn one_audio(p: &Value, audio: Option<usize>, multi: bool) -> (usize, bool) {
    let known: Vec<String> = of(p, "audio").map(|a| lower(a, "codec_name")).collect();
    let fits = |n: &String| matches!(n.as_str(), "ac3" | "eac3" | "aac");
    match audio {
        Some(a) => (a, multi && known.get(a).is_some_and(fits)),
        None if multi => known.iter().position(fits).map(|i| (i, true)).unwrap_or((0, false)),
        None => (0, false),
    }
}

// ---------- жизнь потока ----------

fn stream(c: &Ctx, id: &str) -> Option<Arc<Stream>> { c.hls.active.lock().unwrap().get(id).cloned() }
fn root(dir: &str) -> &str { dir.split('/').next().unwrap_or(dir) }
fn drop_later(c: &Arc<Ctx>, dir: String, ms: u64) {
    let s = c.store.clone();
    tokio::spawn(async move { tokio::time::sleep(Duration::from_millis(ms)).await; let _ = tokio::task::spawn_blocking(move || s.remove_dir(&dir)).await; });
}
fn number(v: Option<f64>) -> Value { v.map(js::num).unwrap_or(Value::Null) }

/// Плеер ждёт поток 15 с: если индекс не пришёл за это время, успеть прежним способом
const OPEN: Duration = Duration::from_secs(8);
/// Поток без перезапусков: все дорожки сразу, перемотка — просто другой сегмент.
/// None — файл не подходит (нет индекса ключевых кадров), нужен прежний способ
async fn whole(c: &Arc<Ctx>, s: &Start, p: &Value) -> Option<Value> {
    let format = text(&p["format"], "format_name");
    if !format.contains("matroska") && !format.contains("mp4") { return None; }
    let dv = dovi(p, s.dv);
    let v = video(p)?.clone();
    let t = plan(p, s.audio, s.sub, s.multi, (i64::MAX, i64::MAX));
    let dir = format!("{}/g{}", s.id, s.generation);
    let ctl = Arc::new(Control::default());
    let flow = Vod::new(c.store.clone(), dir.clone(), *av::LIMIT, t.subs.len(), ctl.clone());
    c.store.open_dir(&dir);
    let job = vod::Job {
        input: s.url.clone(), video_tag: dv.tag(lower(&v, "codec_name") == "hevc"), strict: strict(&t.codecs, &dv), strip_dovi: dv.plan == Dovi::Strip,
        audio: t.audio.iter().zip(&t.codecs).map(|(i, c)| (*i as i32, c != "aac")).collect(), subs: t.subs.iter().map(|i| *i as i32).collect(),
    };
    let ready = av::start_vod(job, flow.clone()).ok()?;
    let ok = matches!(tokio::time::timeout(OPEN, ready).await, Ok(Ok(Ok(()))));
    let grid = flow.starts();
    let mut files = vec![("master.m3u8".to_string(), tracks_master(p, &dv, &t)), ("video/index.m3u8".into(), vod::playlist(&grid))];
    files.extend((0..t.audio.len()).map(|k| (format!("audio{k}/index.m3u8"), vod::playlist(&grid))));
    if !ok || files.into_iter().any(|(n, b)| c.store.write(&format!("{dir}/{n}"), b.into()).is_err()) {
        // Убрать сразу: прежний способ займёт эту же папку
        ctl.halt();
        let store = c.store.clone();
        let _ = tokio::task::spawn_blocking(move || store.remove_dir(&dir)).await;
        return None;
    }
    // Первый сегмент начинаем готовить, не дожидаясь плеера
    flow.go(flow.at(s.at), t.selected);
    let (lim_a, lim_s) = limits(c);
    let whole = number(grid.last().copied());
    let track = json!(t.selected);
    let out = json!({
        "success": true, "vod": true, "streamId": s.id, "generation": s.generation, "playlistUrl": format!("/hls/{dir}/master.m3u8"),
        "mediaPlaylistUrl": format!("/hls/{dir}/video/index.m3u8"), "type": "hls", "duration": whole, "originalDuration": whole, "seekOffset": 0, "startAt": js::num(s.at),
        "timeShift": vod::SHIFT, "audioTrack": track, "multiChannel": s.multi,
        "tracks": {
            "audio": t.audio, "selectedAudio": t.selected, "limits": { "audio": lim_a, "subs": lim_s },
            "subs": t.subs.iter().map(|i| json!({ "index": i, "url": format!("/hls/{dir}/subs/s{i}.vtt") })).collect::<Vec<_>>(), "backWindowSec": 0
        }
    });
    let now = now_ms();
    let st = Stream {
        id: s.id.clone(), input: s.url.clone(), client_id: s.client.clone(), generation: s.generation, video: format!("{dir}/video"), dir,
        tracks: Some(t), audio_track: track, multi: s.multi, dv: s.dv, started: now, seen: AtomicI64::new(now), duration: whole.clone(), original: whole, offset: 0.0,
        info: json!({ "width": v["width"], "height": v["height"], "codec": v["codec_name"], "bandwidth": bandwidth(p) }), ctl, vod: Some(flow),
    };
    c.hls.active.lock().unwrap().insert(s.id.clone(), Arc::new(st));
    Some(out)
}
/// «Неофициальное» — запись Dolby Vision, «экспериментальное» — звук, которому не место в MP4
fn strict(codecs: &[String], dv: &Dv) -> i32 {
    if codecs.iter().any(|c| STRICT_AUDIO.contains(&c.as_str())) { -2 } else if matches!(dv.plan, Dovi::Only | Dovi::Hybrid) { -1 } else { 0 }
}
/// GET /hls/<поток>/g<n>/…: то, что в хранилище ещё не лежит
pub async fn segment(c: &Arc<Ctx>, q: &Req) -> Option<Out> {
    static R: LazyLock<regex::Regex> = LazyLock::new(|| regex::Regex::new(r"^/hls/([0-9a-f]{32}/g\d+)/(?:(video|audio(\d+))/(?:(init)|seg(\d+))\.mp4|subs/s(\d+)\.vtt)$").unwrap());
    if !matches!(q.method, Method::GET | Method::HEAD) { return None; }
    let m = R.captures(&q.path)?;
    let s = stream(c, root(&m[1])).filter(|s| s.dir == m[1])?;
    let v = s.vod.clone()?;
    let n = |i: usize| m.get(i).and_then(|x| x.as_str().parse::<i64>().ok());
    if let Some(sub) = n(6) {
        let k = s.tracks.as_ref()?.subs.iter().position(|i| *i as i64 == sub)?;
        let from = q.q("from").and_then(float).unwrap_or(0.0);
        return Some(Ok(Resp::raw(200, "text/vtt; charset=utf-8", v.vtt(k, from)?).set("cache-control", "no-cache")));
    }
    let track = match n(3) { Some(k) if (k as usize) < s.tracks.as_ref()?.audio.len() => k as usize + 1, Some(_) => return None, None => 0 };
    let fail = |code: u16| Some(Err(Fail::new(code, if code == 404 { NOT_FOUND } else { "Раздача не отдаёт это место" })));
    let mp4 = |body: axum::body::Body| Resp::stream(200, body).set("content-type", "video/mp4").set("cache-control", "no-cache");
    let full = |b: bytes::Bytes| { crate::traffic::add(c, &q.client_id, b.len() as i64); mp4(b.clone().into()).set("content-length", &b.len().to_string()) };
    if m.get(4).is_some() { return match v.init(track).await { Some(b) => Some(Ok(full(b))), None => fail(503) }; }
    match v.segment(track, n(5)?).await {
        Ok(Found::Whole(b)) => Some(Ok(full(b))),
        Ok(Found::Parts(p)) => {
            let (c, id) = (c.clone(), q.client_id.clone());
            let parts = futures_util::stream::unfold(Some(p), move |p| {
                let (c, id) = (c.clone(), id.clone());
                async move {
                    let mut p = p?;
                    let r = p.next().await?;
                    if let Ok(b) = &r { crate::traffic::add(&c, &id, b.len() as i64); }
                    let more = r.is_ok().then_some(p);
                    Some((r, more))
                }
            });
            Some(Ok(mp4(axum::body::Body::from_stream(parts))))
        }
        Err(code) => fail(code),
    }
}

async fn create(c: &Arc<Ctx>, s: Start) -> Result<Value, String> {
    let p = file_info::probe(c, &s.url).await.unwrap_or(Value::Null);
    if s.vod { if let Some(r) = whole(c, &s, &p).await { return Ok(r); } }
    let dv = dovi(&p, s.dv);
    let t = s.tracks.then(|| plan(&p, s.audio, s.sub, s.multi, limits(c)));
    let v = video(&p).cloned().unwrap_or(Value::Null);
    let hevc = lower(&v, "codec_name") == "hevc";
    let (one, copy) = one_audio(&p, s.audio, s.multi);
    let silent = !p.is_null() && of(&p, "audio").next().is_none();
    let at = if s.at > 0.0 { s.at } else { 1.0 };
    let dir = format!("{}/g{}", s.id, s.generation);
    let job = av::Hls {
        input: s.url.clone(), start: at, dir: dir.clone(), tracks: s.tracks,
        video_tag: dv.tag(hevc),
        strict: strict(t.as_ref().map(|t| &t.codecs[..]).unwrap_or(&[]), &dv),
        strip_dovi: dv.plan == Dovi::Strip,
        audio: match &t { Some(t) => t.audio.iter().zip(&t.codecs).map(|(i, c)| (*i as i32, c != "aac")).collect(), None if silent => vec![], None => vec![(one as i32, copy)] },
        subs: match &t { Some(t) => t.subs.iter().map(|i| *i as i32).collect(), None => s.sub.iter().map(|i| *i as i32).collect() },
    };
    let ctl = Arc::new(Control::default());
    let fail = |e: String| { ctl.halt(); drop_later(c, dir.clone(), 200); e };
    c.store.open_dir(&dir);
    let ready = av::start(job, c.store.clone(), ctl.clone()).map_err(|e| fail(e.to_string()))?;
    match tokio::time::timeout(Duration::from_secs(30), ready).await {
        Ok(Ok(Ok(()))) => {}
        Ok(Ok(Err(e))) => return Err(fail(e)),
        Ok(Err(_)) => return Err(fail("Нарезка прервана".into())),
        Err(_) => return Err(fail("Timeout creating HLS stream".into())),
    }
    let text = match &t {
        Some(t) => tracks_master(&p, &dv, t),
        None => master(&p, &dv, "stream_main.m3u8", if silent { "" } else if copy { of(&p, "audio").nth(one).map(audio_codec).unwrap_or("") } else { "mp4a.40.2" }, s.sub.is_some()),
    };
    c.store.write(&format!("{dir}/master.m3u8"), text.into()).map_err(|e| fail(e.to_string()))?;

    let left = s.duration.map(|d| if s.at > 0.0 { (d - s.at).max(0.0) } else { d });
    let track = json!(t.as_ref().map(|t| t.selected).unwrap_or(one));
    let (lim_a, lim_s) = limits(c);
    let mut out = json!({
        "success": true, "streamId": s.id, "generation": s.generation, "playlistUrl": format!("/hls/{dir}/master.m3u8"),
        "mediaPlaylistUrl": format!("/hls/{dir}/{}", if s.tracks { "video/index.m3u8" } else { "stream_main.m3u8" }), "type": "hls",
        "duration": number(left), "originalDuration": number(s.duration), "seekOffset": js::num(at), "audioTrack": track, "multiChannel": s.multi
    });
    if let Some(t) = &t {
        out["tracks"] = json!({
            "audio": t.audio, "selectedAudio": t.selected, "limits": { "audio": lim_a, "subs": lim_s },
            "subs": t.subs.iter().map(|i| json!({ "index": i, "url": format!("/hls/{dir}/subs/s{i}.vtt") })).collect::<Vec<_>>(), "backWindowSec": 0
        });
    }
    let info = if p.is_null() { Value::Null } else { json!({ "width": v["width"], "height": v["height"], "codec": v["codec_name"], "bandwidth": bandwidth(&p) }) };
    let now = now_ms();
    let st = Stream {
        id: s.id.clone(), input: s.url, client_id: s.client, generation: s.generation, video: if s.tracks { format!("{dir}/video") } else { dir.clone() }, dir,
        tracks: t, audio_track: track, multi: s.multi, dv: s.dv, started: now, seen: AtomicI64::new(now), duration: number(left), original: number(s.duration), offset: at,
        info, ctl, vod: None,
    };
    c.hls.active.lock().unwrap().insert(s.id, Arc::new(st));
    Ok(out)
}

impl Stream {
    fn paused(&self) -> bool { match &self.vod { Some(v) => v.paused(), None => self.ctl.paused() } }
    fn pause(&self, on: bool) { match &self.vod { Some(v) => v.pause(on), None => self.ctl.pause(on) } }
}
/// Раз в 10 секунд: забытые потоки и папки, оставшиеся от прошлых запусков
pub fn start(c: Arc<Ctx>) {
    tokio::spawn(async move {
        loop {
            tokio::time::sleep(Duration::from_secs(10)).await;
            let now = now_ms();
            let old: Vec<Arc<Stream>> = { let mut m = c.hls.active.lock().unwrap(); let ids: Vec<String> = m.iter().filter(|(_, s)| now - s.seen.load(Ordering::Relaxed) > IDLE).map(|(k, _)| k.clone()).collect(); ids.iter().filter_map(|i| m.remove(i)).collect() };
            for s in old { s.ctl.halt(); }
            if c.hls.starting.load(Ordering::SeqCst) > 0 { continue; }
            let c2 = c.clone();
            let _ = tokio::task::spawn_blocking(move || for id in c2.store.streams() { if stream(&c2, &id).is_none() && c2.hls.starting.load(Ordering::SeqCst) == 0 { c2.store.remove_dir(&id); } }).await;
        }
    });
}
pub fn stop_all(c: &Ctx) { for (_, s) in c.hls.active.lock().unwrap().drain() { s.ctl.halt(); c.store.remove_dir(&s.id); } }
pub fn count(c: &Ctx) -> usize { c.hls.active.lock().unwrap().len() }
/// Потоки для админки
pub fn list(c: &Ctx) -> Vec<Value> {
    let now = now_ms();
    let mut l: Vec<Arc<Stream>> = c.hls.active.lock().unwrap().values().cloned().collect();
    l.sort_by_key(|s| s.started);
    l.iter().map(|s| json!({
        "id": s.id, "clientId": s.client_id, "uptime": now - s.started, "url": s.input.url.as_str(), "duration": s.duration, "originalDuration": s.original,
        "seekOffset": js::num(s.offset), "audioTrack": s.audio_track, "clients": 0, "isPaused": s.paused(), "ffmpegRunning": !s.ctl.done.load(Ordering::Relaxed)
    })).collect()
}

/// Пока поток создаётся, уборка его папку не трогает
struct Starting<'a>(&'a Ctx);
impl<'a> Starting<'a> { fn new(c: &'a Ctx) -> Self { c.hls.starting.fetch_add(1, Ordering::SeqCst); Starting(c) } }
impl Drop for Starting<'_> { fn drop(&mut self) { self.0.hls.starting.fetch_sub(1, Ordering::SeqCst); } }

// ---------- маршруты ----------

fn yes(v: Option<&str>) -> bool { matches!(v, Some("true" | "1")) }
/// Число в начале строки, как parseFloat
fn float(s: &str) -> Option<f64> {
    static R: LazyLock<regex::Regex> = LazyLock::new(|| regex::Regex::new(r"^\s*([+-]?(?:\d+\.?\d*|\.\d+))").unwrap());
    R.captures(s)?[1].parse().ok()
}
fn index(s: Option<&str>) -> Option<usize> { s.and_then(float).filter(|n| *n >= 0.0).map(|n| n as usize) }
fn off() -> Resp { Resp::json(json!({ "success": false, "code": "hls_disabled", "error": "Транскодирование на сервере отключено. Включите в настройках прямой режим." })) }

async fn open(c: Arc<Ctx>, q: Req) -> Out {
    q.valid_query(&schemas::hls_stream())?;
    if *MAX_STREAMS == 0 { return Ok(off()); }
    let raw = q.q("url").unwrap_or("");
    let raw = percent_encoding::percent_decode_str(raw).decode_utf8().map(|s| s.into_owned()).unwrap_or_else(|_| raw.into());
    let (url, ips) = guard::check_upstream(&c, &q, &raw).await?;
    let lock = Starting::new(&c);
    if count(&c) + c.hls.starting.load(Ordering::SeqCst) as usize > *MAX_STREAMS { return Err(Fail::body(503, json!({ "error": "Сервер занят: слишком много потоков" }))); }
    let audio = index(q.q("audio"));
    let s = Start {
        url: Input { url, ips }, id: js::random_hex(16), at: ["start", "seek", "t"].iter().find_map(|k| q.q(k).filter(|v| !v.is_empty())).and_then(float).filter(|n| *n >= 0.0).unwrap_or(0.0),
        audio, multi: yes(q.q("multiChannel")), duration: q.q("duration").and_then(float), client: q.client_id.clone(),
        sub: index(q.q("sub")), dv: yes(q.q("dv")), generation: 0, tracks: yes(q.q("tracks")), vod: yes(q.q("vod")) && yes(q.q("tracks")),
    };
    let mut r = create(&c, s).await.map_err(|e| Fail::new(500, e))?;
    drop(lock);
    r["clientId"] = json!(q.client_id);
    if r.get("tracks").is_none() { r["audioTrack"] = json!(audio); }
    Ok(Resp::json(r))
}

async fn seek(c: Arc<Ctx>, q: Req) -> Out {
    let v = q.valid_body(&schemas::hls_seek())?;
    let id = js::string(&v["streamId"]);
    let at = v["seekTime"].as_f64().unwrap_or(0.0);
    let get = |k: &str| v.get(k).map(|x| js::string(x));
    let _start = Starting::new(&c);
    // Перемотки одного потока идут по очереди
    let turn = c.hls.turns.lock().unwrap().entry(id.clone()).or_default().clone();
    let one = turn.lock().await;
    let r = async {
        let old = stream(&c, &id).ok_or_else(|| NOT_FOUND.to_string())?;
        old.pause(true);
        let s = Start {
            url: old.input.clone(), id: id.clone(), at, audio: index(get("audio").as_deref()).or_else(|| old.audio_track.as_u64().map(|n| n as usize)), multi: old.multi,
            duration: get("duration").as_deref().and_then(float), client: q.client_id.clone(), sub: index(get("sub").as_deref()), dv: yes(get("dv").as_deref()),
            generation: old.generation + 1, tracks: old.tracks.is_some() || yes(get("tracks").as_deref()), vod: false,
        };
        match create(&c, s).await {
            Ok(r) => { old.ctl.halt(); drop_later(&c, old.dir.clone(), 5000); Ok((r, old.multi)) }
            Err(e) => { old.pause(false); Err(e) }
        }
    }.await;
    drop(one);
    { let mut m = c.hls.turns.lock().unwrap(); if Arc::strong_count(&turn) <= 2 { m.remove(&id); } }
    let (r, multi) = r.map_err(|e| Fail::body(500, json!({ "error": format!("Ошибка перемотки: {e}") })))?;
    let mut o = json!({ "success": true, "streamId": id, "playlistUrl": r["playlistUrl"], "duration": r["duration"], "originalDuration": r["originalDuration"],
        "seekOffset": js::num(at), "audioTrack": r["audioTrack"], "multiChannel": multi, "clientId": q.client_id });
    for (k, x) in [("sub", v.get("sub")), ("tracks", r.get("tracks"))] { if let Some(x) = x { o[k] = x.clone(); } }
    Ok(Resp::json(o))
}

fn found(c: &Ctx, id: &str) -> Result<Arc<Stream>, Fail> { stream(c, id).ok_or_else(|| Fail::body(404, json!({ "error": NOT_FOUND }))) }
fn status(c: &Arc<Ctx>, q: &Req) -> Out {
    let s = found(c, q.param("streamId"))?;
    let has = |n: &str| c.store.exists(&format!("{}/{n}", s.video));
    let list = if s.tracks.is_some() { "index.m3u8" } else { "stream_main.m3u8" };
    Ok(Resp::json(json!({
        "id": s.id, "url": s.input.url.as_str(), "uptime": now_ms() - s.started, "clients": 0, "videoInfo": s.info, "duration": s.duration, "originalDuration": s.original,
        "seekOffset": js::num(s.offset), "audioTrack": s.audio_track, "filesCount": c.store.list(&s.video).len(), "initExists": has("init.mp4") || has("init_0.mp4"),
        "playlistExists": has(list), "ffmpegRunning": !s.ctl.done.load(Ordering::Relaxed), "hasClient": false, "dv": s.dv, "inMemory": c.store.stats().2 > 0
    })))
}
fn stop(c: &Arc<Ctx>, q: &Req) -> Out {
    let s = found(c, q.param("streamId"))?;
    s.ctl.halt();
    c.hls.active.lock().unwrap().remove(&s.id);
    c.store.remove_dir(root(&s.dir));
    Ok(Resp::json(json!({ "success": true })))
}

struct Seg { n: i64, file: String, start: f64, end: f64 }
fn segments(list: &str) -> Vec<Seg> {
    let (mut out, mut t, mut dur): (Vec<Seg>, f64, Option<f64>) = (vec![], 0.0, None);
    for l in list.lines().map(str::trim) {
        if let Some(d) = l.strip_prefix("#EXTINF:") { dur = Some(float(d).unwrap_or(0.0)); }
        else if !l.is_empty() && !l.starts_with('#') {
            let Some(d) = dur.take() else { continue };
            let stem = l.rsplit_once('.').map(|x| x.0).unwrap_or(l);
            let n = stem[stem.trim_end_matches(|c: char| c.is_ascii_digit()).len()..].parse().unwrap_or(out.len() as i64);
            out.push(Seg { n, file: l.into(), start: t, end: t + d });
            t += d;
        }
    }
    out
}
/// Удалить сегменты, закончившиеся к cutoff; сколько файлов и байт
fn drop_old(c: &Ctx, dir: &str, segs: &[Seg], cutoff: f64) -> (usize, u64) {
    let have = c.store.list(dir);
    let (mut n, mut bytes) = (0, 0);
    for x in segs.iter().take_while(|x| x.end <= cutoff).filter(|x| have.contains(&x.file)) {
        let f = format!("{dir}/{}", x.file);
        let size = c.store.size(&f);
        if c.store.unlink(&f) { n += 1; bytes += size; }
    }
    (n, bytes)
}
/// Плеер играет сегмент keep: просмотренное удаляем. Один предыдущий остаётся,
/// если сегменты не тяжёлые: у 4K место нужнее впереди
fn clean(c: &Arc<Ctx>, q: &Req) -> Out {
    let v = q.valid_body(&schemas::hls_cleanup())?;
    let id = q.param("streamId");
    if !is_id(id) { return Err(Fail::body(400, json!({ "error": "Некорректный streamId" }))); }
    let keep = int(&v["keepFromSegment"]);
    let s = stream(c, id).ok_or_else(|| Fail::body(404, json!({ "error": "Директория потока не найдена" })))?;
    if let Some(v) = &s.vod {
        v.played(keep);
        return Ok(Resp::json(json!({ "success": true, "streamId": id, "keepFromSegment": keep, "deleted": 0, "remaining": 0, "wasPaused": v.paused(), "availableFrom": 0 })));
    }
    let list = |dir: &str, name: &str| segments(&c.store.text(&format!("{dir}/{name}")));
    let video = list(&s.video, if s.tracks.is_some() { "index.m3u8" } else { "stream_main.m3u8" });
    let (mut n, mut bytes, mut left, mut from) = (0, 0, video.len(), 0.0);
    if let Some(cur) = video.iter().position(|x| x.n == keep) {
        left -= cur;
        from = video[if s.ctl.heavy() { cur } else { cur.saturating_sub(1) }].start;
        let mut add = |r: (usize, u64)| { n += r.0; bytes += r.1; };
        add(drop_old(c, &s.video, &video, from));
        if let Some(t) = &s.tracks {
            for k in 0..t.audio.len() { let d = format!("{}/audio{k}", s.dir); add(drop_old(c, &d, &list(&d, "index.m3u8"), from)); }
            for i in &t.subs { c.store.trim_vtt(&format!("{}/subs/s{i}.vtt", s.dir), s.offset + from - 15.0); }
        }
        s.ctl.played(keep, bytes);
    }
    let mut o = json!({ "success": true, "streamId": id, "keepFromSegment": keep, "deleted": n, "remaining": left, "wasPaused": s.ctl.paused() });
    if s.tracks.is_some() { o["availableFrom"] = js::num(from); } else { o["message"] = json!(format!("Удалено {n} сегментов. Осталось: {left}")); }
    Ok(Resp::json(o))
}
fn toggle(c: &Arc<Ctx>, q: &Req, on: bool, done: &str) -> Out {
    let v = q.valid_body(&schemas::stream_pause())?;
    let s = found(c, v["streamId"].as_str().unwrap_or(""))?;
    s.pause(on);
    Ok(Resp::json(json!({ "success": true, "message": done })))
}
fn pause(c: &Arc<Ctx>, q: &Req) -> Out { toggle(c, q, true, "Поток приостановлен") }
fn resume(c: &Arc<Ctx>, q: &Req) -> Out { toggle(c, q, false, "Поток возобновлен") }
fn activity(c: &Arc<Ctx>, q: &Req) -> Out {
    let s = stream(c, q.param("streamId")).ok_or_else(|| Fail::new(404, NOT_FOUND))?;
    let now = now_ms();
    s.seen.store(now, Ordering::Relaxed);
    Ok(Resp::json(json!({ "success": true, "lastActivity": now })))
}
async fn info(c: Arc<Ctx>, q: Req) -> Out {
    let raw = q.q("url").filter(|u| !u.is_empty()).ok_or_else(|| Fail::body(400, json!({ "error": "URL не указан" })))?;
    let raw = percent_encoding::percent_decode_str(raw).decode_utf8().map(|s| s.into_owned()).unwrap_or_else(|_| raw.into());
    let (url, ips) = guard::check_upstream(&c, &q, &raw).await?;
    let p = file_info::probe(&c, &Input { url, ips }).await.unwrap_or(Value::Null);
    let mut o = match video(&p) { Some(v) => json!({ "codec": v["codec_name"], "tag": v["codec_tag_string"], "width": v["width"], "height": v["height"] }), None => json!({ "codec": "h264" }) };
    if let Some(b) = video(&p).and_then(|v| v.get("bit_rate")) { o["bitrate"] = b.clone(); }
    o["duration"] = number(js::str_or(p["format"].get("duration")).parse().ok().filter(|d| *d > 0.0));
    Ok(Resp::json(o))
}
fn switched_off(_: &Arc<Ctx>, _: &Req) -> Out { Ok(Resp::json(json!({ "success": true, "hlsDisabled": true }))) }

pub fn routes(r: &mut Router) {
    if *MAX_STREAMS == 0 { r.on(Method::GET, "/api/hls-off/status", switched_off); }
    r.wait(Method::GET, "/hls/stream", open);
    r.wait(Method::POST, "/hls/stream/seek", seek);
    r.on(Method::GET, "/hls/status/:streamId", status);
    r.on(Method::POST, "/hls/stop/:streamId", stop);
    r.on(Method::POST, "/hls/cleanup-segments/:streamId", clean);
    r.on(Method::POST, "/hls/activity/:streamId", activity);
    r.on(Method::POST, "/api/stream/pause", pause);
    r.on(Method::POST, "/api/stream/resume", resume);
    r.wait(Method::GET, "/video-info", info);
}
