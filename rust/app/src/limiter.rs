//! Счётчик попыток за окно времени. Живёт в памяти процесса.
use crate::js::now_ms;
use std::collections::HashMap;
use std::sync::Mutex;

pub struct Limiter {
    window: i64,
    limit: u32,
    hits: Mutex<HashMap<String, (u32, i64)>>,
}

impl Limiter {
    pub fn new(window: i64, limit: u32) -> Limiter { Limiter { window, limit, hits: Default::default() } }
    /// true — можно. Каждая проверка считается попыткой
    pub fn take(&self, key: &str) -> bool {
        let now = now_ms();
        let mut m = self.hits.lock().unwrap();
        if m.len() > 5000 { m.retain(|_, h| now <= h.1); }
        let h = m.entry(key.to_string()).or_insert((0, now + self.window));
        if now > h.1 { *h = (0, now + self.window); }
        h.0 = h.0.saturating_add(1);
        h.0 <= self.limit
    }
    /// Удачная попытка лимит не тратит
    pub fn refund(&self, key: &str) {
        if let Some(h) = self.hits.lock().unwrap().get_mut(key) { h.0 = h.0.saturating_sub(1); }
    }
    pub fn retry_after(&self, key: &str) -> i64 {
        self.hits.lock().unwrap().get(key).map(|h| ((h.1 - now_ms() + 999) / 1000).max(1)).unwrap_or(0)
    }
}
