//! Проверка входных данных. Правила и тексты ошибок — как у zod в сервере на
//! Node (lib/validation.js): ответы 400 видят клиенты и админка.
use crate::js;
use regex::Regex;
use serde_json::{json, Map, Value};
use std::sync::LazyLock;

pub enum T {
    Str { min: usize, max: usize, re: Option<(&'static str, &'static str)>, url: bool },
    Num { int: bool, min: Option<f64> },
    Bool,
    Lit(Value),
    Enum(&'static [&'static str]),
    /// Любой из вариантов; своя ошибка — «Invalid input»
    Or(Vec<T>),
    Opt(Box<T>),
    Null(Box<T>),
    Default(Box<T>, Value),
    /// На выходе всегда строка
    ToStr(Box<T>),
    /// Массив целых id файлов, лишнее отбрасывается
    Ids,
    /// Объект: ключ до n символов → значение
    Record(usize, Box<T>),
}

pub type Schema = Vec<(&'static str, T)>;

pub fn s(min: usize, max: usize) -> T { T::Str { min, max, re: None, url: false } }
/// Второе — как шаблон выглядит в сообщении zod (исходник JS) либо `!свой текст`
pub fn re(max: usize, r: &'static str, shown: &'static str) -> T { T::Str { min: 0, max, re: Some((r, shown)), url: false } }
pub fn opt(t: T) -> T { T::Opt(Box::new(t)) }
pub fn nullish(t: T) -> T { T::Opt(Box::new(T::Null(Box::new(t)))) }
pub fn int(min: f64) -> T { T::Num { int: true, min: Some(min) } }
pub fn number(min: Option<f64>) -> T { T::Num { int: false, min } }

type Issue = (Vec<String>, String);

fn kind(v: Option<&Value>) -> &'static str {
    match v {
        None => "undefined",
        Some(Value::Null) => "null",
        Some(Value::Array(_)) => "array",
        Some(Value::Object(_)) => "object",
        Some(Value::String(_)) => "string",
        Some(Value::Number(_)) => "number",
        Some(Value::Bool(_)) => "boolean",
    }
}

pub fn matches(re: &'static str, s: &str) -> bool {
    use std::collections::HashMap;
    use std::sync::Mutex;
    static CACHE: LazyLock<Mutex<HashMap<&'static str, Regex>>> = LazyLock::new(Default::default);
    CACHE.lock().unwrap().entry(re).or_insert_with(|| Regex::new(re).unwrap()).is_match(s)
}

fn expected(want: &str, v: Option<&Value>) -> Vec<Issue> {
    vec![(vec![], format!("Invalid input: expected {want}, received {}", kind(v)))]
}

fn check(t: &T, v: Option<&Value>) -> Result<Option<Value>, Vec<Issue>> {
    match t {
        T::Opt(inner) => if v.is_none() { Ok(None) } else { check(inner, v) },
        T::Null(inner) => if matches!(v, Some(Value::Null)) { Ok(Some(Value::Null)) } else { check(inner, v) },
        T::Default(inner, d) => if v.is_none() { Ok(Some(d.clone())) } else { check(inner, v) },
        T::ToStr(inner) => Ok(check(inner, v)?.map(|x| Value::String(js::string(&x)))),
        T::Str { min, max, re, url } => {
            let Some(Value::String(x)) = v else { return Err(expected("string", v)) };
            let mut bad = vec![];
            let n = js::len(x);
            if n < *min { bad.push((vec![], format!("Too small: expected string to have >={min} characters"))); }
            if *url && url::Url::parse(x).is_err() { bad.push((vec![], "Invalid URL".into())); }
            if let Some((r, shown)) = re {
                if !matches(r, x) {
                    bad.push((vec![], match shown.strip_prefix('!') { Some(m) => m.to_string(), None => format!("Invalid string: must match pattern {shown}") }));
                }
            }
            if n > *max { bad.push((vec![], format!("Too big: expected string to have <={max} characters"))); }
            if bad.is_empty() { Ok(v.cloned()) } else { Err(bad) }
        }
        T::Num { int, min } => {
            let Some(Value::Number(n)) = v else { return Err(expected("number", v)) };
            let f = n.as_f64().unwrap_or(0.0);
            if *int && f.fract() != 0.0 { return Err(vec![(vec![], "Invalid input: expected int, received number".into())]); }
            if let Some(m) = min { if f < *m { return Err(vec![(vec![], format!("Too small: expected number to be >={}", js::num(*m)))]); } }
            Ok(Some(js::num(f)))
        }
        T::Bool => if matches!(v, Some(Value::Bool(_))) { Ok(v.cloned()) } else { Err(expected("boolean", v)) },
        T::Lit(l) => if v == Some(l) { Ok(v.cloned()) } else { Err(vec![(vec![], format!("Invalid input: expected {l}"))]) },
        T::Enum(list) => match v {
            Some(Value::String(x)) if list.contains(&x.as_str()) => Ok(v.cloned()),
            _ => Err(vec![(vec![], format!("Invalid option: expected one of {}", list.iter().map(|x| format!("\"{x}\"")).collect::<Vec<_>>().join("|")))]),
        },
        T::Or(all) => {
            for one in all { if let Ok(x) = check(one, v) { return Ok(x); } }
            // Подошёл хотя бы тип — показываем, что не так именно с ним
            for one in all { if let (T::Str { re: Some(_), .. }, Some(Value::String(_))) = (one, v) { return check(one, v); } }
            Err(vec![(vec![], "Invalid input".into())])
        }
        T::Ids => {
            let Some(Value::Array(a)) = v else { return Err(expected("array", v)) };
            let one = int(1.0);
            let mut bad = vec![];
            let mut out = vec![];
            for (i, x) in a.iter().enumerate() {
                match check(&one, Some(x)) {
                    Ok(x) => if out.len() < 5000 { out.extend(x) },
                    Err(e) => bad.extend(e.into_iter().map(|(_, m)| (vec![i.to_string()], m))),
                }
            }
            if bad.is_empty() { Ok(Some(Value::Array(out))) } else { Err(bad) }
        }
        T::Record(max, inner) => {
            let Some(Value::Object(o)) = v else { return Err(expected("record", v)) };
            let mut bad = vec![];
            for (k, x) in o {
                if js::len(k) > *max { bad.push((vec![k.clone()], "Invalid key in record".into())); continue; }
                if let Err(e) = check(inner, Some(x)) { bad.extend(e.into_iter().map(|(_, m)| (vec![k.clone()], m))); }
            }
            if bad.is_empty() { Ok(v.cloned()) } else { Err(bad) }
        }
    }
}

/// Ok — только описанные поля; Err — тело ответа 400
pub fn parse(schema: &Schema, data: &Value) -> Result<Map<String, Value>, Value> {
    let mut issues: Vec<Issue> = vec![];
    let mut out = Map::new();
    if let Value::Object(o) = data {
        for (name, t) in schema {
            match check(t, o.get(*name)) {
                Ok(Some(v)) => { out.insert(name.to_string(), v); }
                Ok(None) => {}
                Err(list) => issues.extend(list.into_iter().map(|(mut p, m)| { p.insert(0, name.to_string()); (p, m) })),
            }
        }
    } else {
        issues = expected("object", Some(data));
    }
    if issues.is_empty() { return Ok(out); }
    Err(json!({
        "success": false, "error": "Validation error",
        "details": issues.iter().map(|(p, m)| json!({ "field": p.join("."), "message": m })).collect::<Vec<_>>()
    }))
}

pub fn valid_key(k: &str) -> bool {
    matches(r"^[a-zA-Z0-9][a-zA-Z0-9_-]{0,199}$", k)
}
