//! Нагрузка, место на диске и сводка для админки.
use crate::ctx::Ctx;
use crate::http::{Out, Req, Resp, Router};
use crate::js::{self, format_bytes, now_ms};
use crate::{catalogs, clients, hls};
use http::Method;
use serde_json::{json, Value};
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::Instant;
use sysinfo::{Pid, ProcessRefreshKind, ProcessesToUpdate, System};

pub struct Status { sys: Mutex<System>, storage: Mutex<Option<Value>>, started: Instant }
impl Default for Status {
    fn default() -> Self { Status { sys: Mutex::new(System::new()), storage: Default::default(), started: Instant::now() } }
}

fn uptime(s: f64) -> String {
    let s = s as u64;
    let mut p: Vec<String> = [(s / 86400, "д"), (s % 86400 / 3600, "ч"), (s % 3600 / 60, "м"), (s % 60, "с")].iter().filter(|x| x.0 > 0).map(|x| format!("{}{}", x.0, x.1)).collect();
    if p.is_empty() { p.push("0с".into()); }
    p.join(" ")
}
fn round2(v: f64) -> Value { js::num(format!("{v:.2}").parse().unwrap_or(0.0)) }

struct Load { cpu: Value, memory: Value, uptime: Value, rss: u64, total: u64, system: Value }
fn load(c: &Ctx) -> Load {
    let mut s = c.status.sys.lock().unwrap();
    let pid = Pid::from_u32(std::process::id());
    s.refresh_memory();
    if s.cpus().is_empty() { s.refresh_cpu_all(); }
    s.refresh_processes_specifics(ProcessesToUpdate::Some(&[pid]), true, ProcessRefreshKind::nothing().with_cpu().with_memory());
    let (rss, cpu_ms) = s.process(pid).map(|p| (p.memory(), p.accumulated_cpu_time())).unwrap_or((0, 0));
    let up = c.status.started.elapsed().as_secs_f64().max(0.001);
    let pct = round2((cpu_ms as f64 / 1000.0 / up * 100.0).min(100.0));
    let (total, free) = (s.total_memory(), s.available_memory());
    let used = total.saturating_sub(free);
    let f = |v: u64| format_bytes(v as f64);
    let la = System::load_average();
    let cpu = s.cpus().first();
    let os = match std::env::consts::OS { "windows" => "win32", "macos" => "darwin", o => o };
    Load {
        // Отдельной кучи, как у Node, нет: вся память процесса — в rss
        cpu: json!({ "user": cpu_ms * 1000, "system": 0, "userPercent": pct, "systemPercent": 0, "totalPercent": pct }),
        memory: json!({ "rss": rss, "heapTotal": rss, "heapUsed": rss, "external": 0, "arrayBuffers": 0, "rssFormatted": f(rss), "heapTotalFormatted": f(rss), "heapUsedFormatted": f(rss), "externalFormatted": f(0), "arrayBuffersFormatted": f(0) }),
        uptime: json!({ "seconds": up, "formatted": uptime(up) }), rss, total,
        system: json!({
            "platform": os, "arch": crate::updater::arch(), "nodeVersion": "Rust", "hostname": System::host_name().unwrap_or_default(),
            "cpus": { "count": s.cpus().len(), "model": cpu.map(|p| p.brand().trim()).filter(|b| !b.is_empty()).unwrap_or("Unknown"), "speed": format!("{} MHz", cpu.map(|p| p.frequency()).unwrap_or(0)),
                "loadAverage": { "1min": format!("{:.2}", la.one), "5min": format!("{:.2}", la.five), "15min": format!("{:.2}", la.fifteen) } },
            "memory": { "total": total, "free": free, "used": used, "totalFormatted": f(total), "freeFormatted": f(free), "usedFormatted": f(used), "usagePercent": format!("{:.2}", used as f64 / total.max(1) as f64 * 100.0) }
        }),
    }
}

fn dir_size(p: &Path) -> (u64, u64) {
    let mut out = (0, 0);
    for e in std::fs::read_dir(p).into_iter().flatten().flatten() {
        out.1 += 1;
        let Ok(m) = e.metadata() else { continue };
        out.0 += if m.is_dir() { dir_size(&e.path()).0 } else { m.len() };
    }
    out
}
fn storage(c: &Ctx) -> Value {
    let part = |(size, n): (u64, u64)| json!({ "size": size, "sizeFormatted": format_bytes(size as f64), "fileCount": n });
    let (hls, cache, db) = (dir_size(&c.cfg.hls_dir), dir_size(&c.cfg.cache_dir), c.db.file_size());
    let n = |t: &str| json!({ "fileCount": c.db.count(&format!("SELECT COUNT(*) FROM {t}"), &[]) });
    let only = |size: u64| json!({ "size": size, "sizeFormatted": format_bytes(size as f64) });
    json!({
        "catalog": part((catalogs::total_size(c) as u64, catalogs::loaded(c) as u64)), "hls": part(hls), "cache": part(cache),
        "fileInfoCache": n("file_info"), "clients": n("clients"), "timecodes": n("timecodes"), "audioPrefs": n("media_prefs"), "history": n("history"), "sync": n("sync_codes"),
        "database": only(db), "total": only(hls.0 + cache.0 + db)
    })
}
pub fn start(c: Arc<Ctx>) {
    tokio::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_secs(5)).await;
        loop {
            let c2 = c.clone();
            if let Ok(v) = tokio::task::spawn_blocking(move || storage(&c2)).await { *c.status.storage.lock().unwrap() = Some(v); }
            tokio::time::sleep(std::time::Duration::from_secs(60)).await;
        }
    });
}
pub fn local_ip() -> String {
    let skip = ["docker", "vbox", "vmware", "vpn"];
    if_addrs::get_if_addrs().unwrap_or_default().into_iter()
        .find(|i| !i.is_loopback() && i.ip().is_ipv4() && !skip.iter().any(|s| i.name.to_lowercase().contains(s)))
        .map(|i| i.ip().to_string()).unwrap_or_else(|| "localhost".into())
}

async fn short(c: Arc<Ctx>, _: Req) -> Out {
    Ok(Resp::json(json!({ "status": "running", "streamsCount": hls::count(&c), "ffmpeg": "available", "clientsCount": clients::count(&c), "streams": hls::list(&c) })))
}
async fn full(c: Arc<Ctx>, _: Req) -> Out {
    let l = load(&c);
    let kept = c.status.storage.lock().unwrap().clone();
    let mut st = match kept { Some(v) => v, None => storage(&c) };
    let path = |p: &Path| json!(p.display().to_string());
    st["catalog"]["path"] = path(&c.cfg.db_path);
    st["database"]["path"] = path(&c.cfg.db_path);
    st["hls"]["path"] = path(&c.cfg.hls_dir);
    st["cache"]["path"] = path(&c.cfg.cache_dir);
    let (used, files, limit) = c.store.stats();
    let mb = |b: u64| if b < 10 << 20 { format!("{:.1} MB", b as f64 / 1048576.0) } else { format!("{:.0} MB", b as f64 / 1048576.0) };
    st["hlsRam"] = json!({ "path": "Память: кэш HLS", "size": used, "fileCount": files, "limit": limit, "ingest": limit > 0, "sizeFormatted": format!("{} из {}", mb(used), if limit > 0 { mb(limit) } else { "—".into() }) });
    let when = |v: &Value| v.as_i64().map(js::locale).unwrap_or_else(|| "Invalid Date".into());
    let details: Vec<Value> = c.db.all("SELECT client_id, first_seen, last_seen, torrent_server IS NOT NULL AS configured FROM clients LIMIT 20", &[])?.iter()
        .map(|d| json!({ "id": format!("{}...", js::cut(d["client_id"].as_str().unwrap_or(""), 8)), "firstSeen": when(&d["first_seen"]), "lastSeen": when(&d["last_seen"]), "hasConfig": d["configured"] == 1 })).collect();
    let now = now_ms();
    Ok(Resp::json(json!({
        "success": true, "timestamp": now, "timestampFormatted": js::locale(now),
        "process": { "pid": std::process::id(), "title": "TorrStream", "cpu": l.cpu, "memory": l.memory, "uptime": l.uptime },
        "system": l.system, "storage": st, "streams": { "count": hls::count(&c), "streams": hls::list(&c) },
        "clients": { "total": clients::count(&c), "active": 0, "details": details },
        "diagnostics": { "ffmpegAvailable": true, "activeStreamsCount": hls::count(&c), "totalCatalogsLoaded": catalogs::loaded(&c), "totalCatalogsCount": catalogs::SOURCES.len() }
    })))
}
fn quick(c: &Arc<Ctx>, _: &Req) -> Out {
    let l = load(c);
    let m = &l.system["memory"];
    Ok(Resp::json(json!({
        "success": true, "timestamp": now_ms(), "cpu": { "percent": l.cpu["totalPercent"], "userPercent": l.cpu["userPercent"], "systemPercent": 0 },
        "memory": { "process": { "used": l.memory["rssFormatted"], "heapUsed": l.memory["heapUsedFormatted"], "percent": format!("{:.2}", l.rss as f64 / l.total.max(1) as f64 * 100.0) },
            "system": { "total": m["totalFormatted"], "used": m["usedFormatted"], "free": m["freeFormatted"], "percent": m["usagePercent"] } },
        "uptime": l.uptime["formatted"], "streams": hls::count(c), "clients": clients::count(c)
    })))
}
pub fn routes(r: &mut Router) {
    r.wait_admin(Method::GET, "/status", short);
    r.wait_admin(Method::GET, "/api/status/load", full);
    r.on_admin(Method::GET, "/api/status/quick", quick);
}
