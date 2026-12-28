//! Мелочи, в которых ответ JavaScript отличается от привычного Rust: длина строк
//! в UTF-16, числа без «.0», разбор строки запроса, даты.
use chrono::{Local, SecondsFormat, TimeZone, Utc};
use serde_json::{Map, Number, Value};

pub fn now_ms() -> i64 {
    Utc::now().timestamp_millis()
}

pub fn iso(ms: i64) -> String {
    Utc.timestamp_millis_opt(ms).single().map(|d| d.to_rfc3339_opts(SecondsFormat::Millis, true)).unwrap_or_default()
}

/// `toLocaleString()` с русской локалью
pub fn locale(ms: i64) -> String {
    Local.timestamp_millis_opt(ms).single().map(|d| d.format("%d.%m.%Y, %H:%M:%S").to_string()).unwrap_or_else(|| "Invalid Date".into())
}

/// Число так, как его напишет JSON.stringify: 120, а не 120.0
pub fn num(v: f64) -> Value {
    if !v.is_finite() {
        return Value::Null;
    }
    if v.fract() == 0.0 && v.abs() < 9.007_199_254_740_992e15 {
        return Value::from(v as i64);
    }
    Number::from_f64(v).map(Value::Number).unwrap_or(Value::Null)
}

pub fn normalize(v: &mut Value) {
    match v {
        Value::Number(n) if n.is_f64() => *v = num(n.as_f64().unwrap_or(0.0)),
        Value::Array(a) => a.iter_mut().for_each(normalize),
        Value::Object(o) => o.values_mut().for_each(normalize),
        _ => {}
    }
}

pub fn len(s: &str) -> usize {
    s.encode_utf16().count()
}

/// `s.slice(0, max)`
pub fn cut(s: &str, max: usize) -> String {
    let mut n = 0;
    for (i, c) in s.char_indices() {
        n += c.len_utf16();
        if n > max {
            return s[..i].to_string();
        }
    }
    s.to_string()
}

/// `String(v)` для значений из JSON
pub fn string(v: &Value) -> String {
    match v {
        Value::Null => "null".into(),
        Value::String(s) => s.clone(),
        Value::Number(n) => n.as_f64().map(|f| num(f).to_string()).unwrap_or_else(|| n.to_string()),
        Value::Array(a) => a.iter().map(|x| if x.is_null() { String::new() } else { string(x) }).collect::<Vec<_>>().join(","),
        Value::Object(_) => "[object Object]".into(),
        Value::Bool(b) => b.to_string(),
    }
}

pub fn truthy(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().is_some_and(|f| f != 0.0),
        Value::String(s) => !s.is_empty(),
        _ => true,
    }
}

/// `String(x || '')` для необязательного поля
pub fn str_or(v: Option<&Value>) -> String {
    match v {
        Some(x) if truthy(x) => string(x),
        _ => String::new(),
    }
}

/// `Number(v)`; None — NaN
pub fn number(v: &Value) -> Option<f64> {
    match v {
        Value::Null => Some(0.0),
        Value::Bool(b) => Some(*b as i32 as f64),
        Value::Number(n) => n.as_f64(),
        Value::String(s) => {
            let t = s.trim();
            if t.is_empty() { Some(0.0) } else { t.parse::<f64>().ok().filter(|f| f.is_finite()) }
        }
        _ => None,
    }
}

pub fn format_bytes(bytes: f64) -> String {
    if bytes <= 0.0 || !bytes.is_finite() {
        return "0 B".into();
    }
    let sizes = ["B", "KB", "MB", "GB", "TB"];
    let i = ((bytes.ln() / 1024f64.ln()).floor() as usize).min(4);
    let v: f64 = format!("{:.2}", bytes / 1024f64.powi(i as i32)).parse().unwrap_or(0.0);
    format!("{} {}", num(v), sizes[i])
}

pub fn decode(s: &str) -> String {
    let s = s.replace('+', " ");
    percent_encoding::percent_decode_str(&s).decode_utf8().map(|c| c.into_owned()).unwrap_or(s)
}

/// `encodeURIComponent`
pub fn encode(s: &str) -> String {
    use percent_encoding::{utf8_percent_encode, AsciiSet, NON_ALPHANUMERIC};
    const SET: &AsciiSet = &NON_ALPHANUMERIC.remove(b'-').remove(b'_').remove(b'.').remove(b'!').remove(b'~').remove(b'*').remove(b'\'').remove(b'(').remove(b')');
    utf8_percent_encode(s, SET).to_string()
}

/// Строка запроса, как её разбирает qs в Express: повтор ключа — массив,
/// `a[b]=c` — объект, `a[]=c` — массив.
pub fn parse_query(q: &str) -> Map<String, Value> {
    let mut out = Map::new();
    for part in q.split('&').take(1000) {
        if part.is_empty() {
            continue;
        }
        let (k, v) = part.split_once('=').unwrap_or((part, ""));
        let (k, v) = (decode(k), Value::String(decode(v)));
        if let Some((base, sub)) = k.split_once('[').and_then(|(b, r)| r.strip_suffix(']').map(|s| (b, s))).filter(|(b, _)| !b.is_empty()) {
            if sub.is_empty() || sub.parse::<u8>().is_ok() {
                match out.entry(base.to_string()).or_insert_with(|| Value::Array(vec![])) {
                    Value::Array(a) => a.push(v),
                    x => *x = Value::Array(vec![x.take(), v]),
                }
            } else {
                match out.entry(base.to_string()).or_insert_with(|| Value::Object(Map::new())) {
                    Value::Object(o) => { o.insert(sub.to_string(), v); }
                    x => *x = Value::Array(vec![x.take(), v]),
                }
            }
            continue;
        }
        match out.get_mut(&k) {
            None => { out.insert(k, v); }
            Some(Value::Array(a)) => a.push(v),
            Some(x) => *x = Value::Array(vec![x.take(), v]),
        }
    }
    out
}

pub fn random_hex(bytes: usize) -> String {
    use rand::RngCore;
    let mut b = vec![0u8; bytes];
    rand::rngs::OsRng.fill_bytes(&mut b);
    hex::encode(b)
}

pub fn sha256(s: &str) -> String {
    use sha2::Digest;
    hex::encode(sha2::Sha256::digest(s.as_bytes()))
}

pub fn sha1(b: &[u8]) -> String {
    use sha1::Digest;
    hex::encode(sha1::Sha1::digest(b))
}
