//! Кто сейчас обращается к API (экран «Онлайн» в админке). Только в памяти.
//! Устройство — адрес и браузер, а если оно называет свой clientId, то ещё и он.
use crate::ctx::Ctx;
use crate::http::{Out, Req, Resp, Router};
use crate::js::{self, now_ms};
use crate::{access, devices};
use http::Method;
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex};

const MINUTE: i64 = 60_000;
const WINDOW: i64 = 5;
const TIMELINE: i64 = 60;
const MAX: usize = 3000;

#[derive(Default)]
struct Mark { m: i64, requests: i64, denied: i64 }
#[derive(Default)]
struct Device { ip: String, ua: String, id: Option<String>, login: Option<String>, path: String, last: i64, marks: Vec<Mark>, minute: i64 }
/// Минута общего графика: номер, запросы, устройства
type Minute = (i64, i64, i64);
#[derive(Default)]
struct Data { devices: HashMap<String, Device>, latest: HashMap<String, String>, timeline: VecDeque<Minute> }
#[derive(Default)]
pub struct Online { data: Mutex<Data> }

pub struct Seen { ip: String, ua: String, id: Option<String>, login: Option<String>, path: String }

/// Что известно о запросе до ответа. None — такой не считаем
pub fn seen(c: &Ctx, q: &Req) -> Option<Seen> {
    let p = q.lower();
    // server/streams опрашивает приложение-сервер на самом устройстве
    if !p.starts_with("/api/") || p == "/api/server/streams" { return None; }
    let s = access::session(c, q);
    // Сама админка — не клиент
    if !q.header("x-torrstream-admin").is_empty() && s.as_ref().is_some_and(|s| s.role == "admin") { return None; }
    let given = [q.query.get("clientId"), q.body.get("clientId")].into_iter().flatten().find(|v| js::truthy(v)).and_then(|v| v.as_str());
    let ua = q.header_lossy("user-agent");
    Some(Seen {
        ip: q.address().text(), ua: if ua.is_empty() { "unknown".into() } else { js::cut(&ua, 200) },
        id: given.filter(|g| *g == q.client_id).map(String::from), login: s.map(|s| s.login), path: js::cut(&q.path, 120),
    })
}

impl Data {
    fn prune(&mut self, now: i64) {
        self.devices.retain(|_, d| now - d.last <= WINDOW * MINUTE);
        // Поток выдуманных адресов и браузеров память не займёт
        if self.devices.len() >= MAX {
            let mut by: Vec<(i64, String)> = self.devices.iter().map(|(k, d)| (d.last, k.clone())).collect();
            by.sort();
            for (_, k) in by.into_iter().take(self.devices.len() + MAX / 10 - MAX) { self.devices.remove(&k); }
        }
        let live = &self.devices;
        self.latest.retain(|_, k| live.contains_key(k));
    }
    fn record(&mut self, s: Seen, status: u16, now: i64) {
        let (m, denied) = (now.div_euclid(MINUTE), matches!(status, 401 | 403 | 429));
        let base = format!("{}|{}", s.ip, s.ua);
        // Чужой clientId в отклонённом запросе устройство не называет
        let id = s.id.filter(|_| !denied);
        let key = match &id { Some(i) => format!("{base}|{i}"), None => self.latest.get(&base).cloned().unwrap_or_else(|| base.clone()) };
        if !self.devices.contains_key(&key) {
            let d = if id.is_some() { self.devices.remove(&base) } else { None };
            if d.is_none() && self.devices.len() >= MAX { self.prune(now); }
            self.devices.insert(key.clone(), d.unwrap_or_else(|| Device { ip: s.ip, ua: s.ua, ..Default::default() }));
        }
        let d = self.devices.get_mut(&key).unwrap();
        self.latest.insert(base, key);
        if id.is_some() { d.id = id; }
        if s.login.is_some() { d.login = s.login; }
        d.last = now;
        d.path = s.path;
        if d.marks.last().is_none_or(|x| x.m != m) { d.marks.retain(|x| x.m >= m - WINDOW); d.marks.push(Mark { m, ..Default::default() }); }
        let mark = d.marks.last_mut().unwrap();
        mark.requests += 1;
        if denied { mark.denied += 1; }
        if self.timeline.back().is_none_or(|t| t.0 != m) { self.timeline.retain(|t| t.0 > m - TIMELINE); self.timeline.push_back((m, 0, 0)); }
        let t = self.timeline.back_mut().unwrap();
        t.1 += 1;
        if !denied && d.minute != m { d.minute = m; t.2 += 1; }
    }
    fn count(&mut self, now: i64) -> usize {
        self.prune(now);
        let from = now.div_euclid(MINUTE) - WINDOW;
        self.devices.values().filter(|d| d.marks.iter().filter(|x| x.m >= from).any(|x| x.requests > x.denied)).count()
    }
    fn state(&mut self, now: i64, full: bool) -> Value {
        self.prune(now);
        let (last, clean) = (now.div_euclid(MINUTE), |s: &str| s.chars().filter(|c| !"<>\"'`&".contains(*c)).collect::<String>());
        let mut list: Vec<(i64, i64, i64, Value)> = self.devices.values().map(|d| {
            let (n, x) = d.marks.iter().filter(|x| x.m >= last - WINDOW).fold((0, 0), |a, x| (a.0 + x.requests, a.1 + x.denied));
            (d.last, n, x, json!({ "clientId": d.id, "login": d.login, "ip": clean(&d.ip), "device": devices::name(&d.ua), "userAgent": clean(&d.ua), "lastSeen": d.last, "path": clean(&d.path), "requests": n, "denied": x }))
        }).collect();
        list.sort_by_key(|x| -x.0);
        let line: Vec<Value> = (last - TIMELINE + 1..=last).map(|m| {
            let t = self.timeline.iter().find(|t| t.0 == m).copied().unwrap_or((m, 0, 0));
            json!({ "at": m * MINUTE, "clients": t.2, "requests": t.1 })
        }).collect();
        let mut o = json!({
            "success": true, "windowMinutes": WINDOW,
            "online": list.iter().filter(|x| x.1 > x.2).count(), "refused": list.iter().filter(|x| x.1 <= x.2).count(),
            "requests": list.iter().map(|x| x.1).sum::<i64>(), "timeline": line
        });
        if full { o["clients"] = list.into_iter().map(|x| x.3).collect(); }
        o
    }
}

pub fn record(c: &Ctx, s: Seen, status: u16) { c.online.data.lock().unwrap().record(s, status, now_ms()); }
/// Сколько устройств на связи — то же число, что в state
pub fn count(c: &Ctx) -> usize { c.online.data.lock().unwrap().count(now_ms()) }
/// list=0 — без списка устройств: им админка обновляет только число и график
fn state(c: &Arc<Ctx>, q: &Req) -> Out { Ok(Resp::json(c.online.data.lock().unwrap().state(now_ms(), q.q("list") != Some("0")))) }
pub fn routes(r: &mut Router) { r.on_admin(Method::GET, "/api/admin/online", state); }

#[cfg(test)]
mod tests {
    use super::*;
    fn s(id: Option<&str>) -> Seen { Seen { ip: "1.1.1.1".into(), ua: "tv".into(), id: id.map(String::from), login: None, path: "/api/x".into() } }
    #[test]
    fn one_device() {
        let (mut d, t) = (Data::default(), 100 * MINUTE);
        d.record(s(None), 200, t);
        d.record(s(Some("a")), 200, t);
        d.record(s(None), 200, t);
        d.record(s(Some("чужой")), 403, t);
        let v = d.state(t, true);
        assert_eq!((v["online"].as_u64(), v["requests"].as_i64(), v["clients"][0]["denied"].as_i64(), v["clients"][0]["clientId"].as_str()), (Some(1), Some(4), Some(1), Some("a")));
        assert_eq!(v["timeline"][59]["clients"], 1);
        assert_eq!((d.count(t), d.count(t + 6 * MINUTE)), (1, 0));
        assert_eq!(d.state(t + 6 * MINUTE, true)["online"], 0);
    }
    #[test]
    fn flood() {
        let mut d = Data::default();
        for i in 0..5000 { d.record(Seen { ip: i.to_string(), ..s(None) }, 200, 1000 + i); }
        assert!(d.devices.len() <= MAX && d.latest.len() <= MAX + MAX / 5);
    }
}
