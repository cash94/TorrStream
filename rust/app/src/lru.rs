//! Кэш в памяти с пределом числа записей; время записи знает вызывающий.
use crate::js::now_ms;
use std::collections::HashMap;
use std::sync::Mutex;

pub struct Lru<V> { max: usize, map: Mutex<HashMap<String, (V, i64, i64)>> }
impl<V: Clone> Lru<V> {
    pub fn new(max: usize) -> Self { Lru { max, map: Default::default() } }
    /// Значение и когда оно записано
    pub fn get(&self, k: &str) -> Option<(V, i64)> {
        let mut m = self.map.lock().unwrap();
        let e = m.get_mut(k)?;
        e.2 = now_ms();
        Some((e.0.clone(), e.1))
    }
    pub fn fresh(&self, k: &str, ttl: i64) -> Option<V> { self.get(k).filter(|e| now_ms() - e.1 < ttl).map(|e| e.0) }
    pub fn set(&self, k: &str, v: V) { self.set_at(k, v, now_ms()) }
    pub fn set_at(&self, k: &str, v: V, at: i64) {
        let mut m = self.map.lock().unwrap();
        // Освобождаем сразу десятую часть, чтобы не искать самую старую на каждой записи
        if m.len() >= self.max && !m.contains_key(k) {
            let mut ages: Vec<i64> = m.values().map(|e| e.2).collect();
            let cut = ages.len() / 10;
            let edge = *ages.select_nth_unstable(cut).1;
            m.retain(|_, e| e.2 > edge);
        }
        m.insert(k.into(), (v, at, now_ms()));
    }
    pub fn clear(&self) { self.map.lock().unwrap().clear() }
}
