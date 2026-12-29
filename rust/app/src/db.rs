//! SQLite: та же база и та же схема (v9), что у сервера на Node. Строки
//! приходят как JSON-объекты с именами колонок — их почти всегда и отдаём.
use crate::js;
use rusqlite::{types::ValueRef, Connection, OptionalExtension, Row, ToSql};
use serde_json::{Map, Value};
use std::path::Path;
use std::sync::Mutex;

const SCHEMA_VERSION: i64 = 9;

pub struct Db {
    conn: Mutex<Connection>,
    /// Тяжёлые выборки админки: в WAL они не держат тех, кто пишет
    read: Mutex<Connection>,
    path: std::path::PathBuf,
}

pub type R<T> = rusqlite::Result<T>;

fn to_json(row: &Row) -> R<Value> {
    let mut o = Map::new();
    for i in 0..row.as_ref().column_count() {
        let name = row.as_ref().column_name(i)?.to_string();
        o.insert(name, match row.get_ref(i)? {
            ValueRef::Null => Value::Null,
            ValueRef::Integer(n) => Value::from(n),
            ValueRef::Real(f) => js::num(f),
            ValueRef::Text(t) => Value::String(String::from_utf8_lossy(t).into_owned()),
            ValueRef::Blob(_) => Value::Null,
        });
    }
    Ok(Value::Object(o))
}

pub fn exec(c: &Connection, sql: &str, p: &[&dyn ToSql]) -> R<usize> { c.prepare_cached(sql)?.execute(p) }
pub fn one(c: &Connection, sql: &str, p: &[&dyn ToSql]) -> R<Option<Value>> { c.prepare_cached(sql)?.query_row(p, to_json).optional() }
pub fn all(c: &Connection, sql: &str, p: &[&dyn ToSql]) -> R<Vec<Value>> { c.prepare_cached(sql)?.query_map(p, to_json)?.collect() }

impl Db {
    pub fn open(path: &Path) -> R<Db> {
        if let Some(d) = path.parent() { let _ = std::fs::create_dir_all(d); }
        let c = Connection::open(path)?;
        c.set_prepared_statement_cache_capacity(200);
        c.busy_timeout(std::time::Duration::from_secs(5))?;
        c.execute_batch("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA synchronous = NORMAL;")?;
        c.execute_batch(include_str!("schema.sql"))?;
        let cols = all(&c, "PRAGMA table_info(users)", &[])?;
        if !cols.iter().any(|x| x["name"] == "role") {
            c.execute_batch("ALTER TABLE users ADD COLUMN role TEXT NOT NULL DEFAULT 'user'")?;
        }
        let v: i64 = c.query_row("PRAGMA user_version", [], |r| r.get(0))?;
        if v < SCHEMA_VERSION { c.execute_batch(&format!("PRAGMA user_version = {SCHEMA_VERSION}"))?; }
        let r = Connection::open(path)?;
        r.busy_timeout(std::time::Duration::from_secs(5))?;
        r.execute_batch("PRAGMA query_only = ON")?;
        crate::devices::register(&r)?;
        Ok(Db { conn: Mutex::new(c), read: Mutex::new(r), path: path.into() })
    }

    pub fn exec(&self, sql: &str, p: &[&dyn ToSql]) -> R<usize> { exec(&self.conn.lock().unwrap(), sql, p) }
    pub fn one(&self, sql: &str, p: &[&dyn ToSql]) -> R<Option<Value>> { one(&self.conn.lock().unwrap(), sql, p) }
    pub fn all(&self, sql: &str, p: &[&dyn ToSql]) -> R<Vec<Value>> { all(&self.conn.lock().unwrap(), sql, p) }
    pub fn read(&self, sql: &str, p: &[&dyn ToSql]) -> R<Vec<Value>> { all(&self.read.lock().unwrap(), sql, p) }
    pub fn count(&self, sql: &str, p: &[&dyn ToSql]) -> i64 {
        self.conn.lock().unwrap().query_row(sql, p, |r| r.get(0)).unwrap_or(0)
    }
    pub fn insert(&self, sql: &str, p: &[&dyn ToSql]) -> R<i64> {
        let c = self.conn.lock().unwrap();
        exec(&c, sql, p)?;
        Ok(c.last_insert_rowid())
    }
    /// Всё внутри — одной транзакцией; ошибка откатывает
    pub fn tx<X>(&self, f: impl FnOnce(&Connection) -> R<X>) -> R<X> {
        let mut c = self.conn.lock().unwrap();
        let t = c.transaction()?;
        let x = f(&t)?;
        t.commit()?;
        Ok(x)
    }

    pub fn meta(&self, key: &str) -> Option<String> {
        self.one("SELECT value FROM meta WHERE key = ?", &[&key]).ok().flatten().and_then(|r| r["value"].as_str().map(String::from))
    }
    pub fn set_meta(&self, key: &str, value: &str) {
        if let Err(e) = self.exec("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", &[&key, &value]) {
            eprintln!("[db] meta {key}: {e}");
        }
    }
    pub fn file_size(&self) -> u64 {
        ["", "-wal", "-shm"].iter().map(|s| {
            let mut p = self.path.clone().into_os_string();
            p.push(s);
            std::fs::metadata(p).map(|m| m.len()).unwrap_or(0)
        }).sum()
    }
    pub fn close(&self) {
        let _ = self.conn.lock().unwrap().query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |_| Ok(()));
    }
}

pub fn ensure_client(c: &Connection, id: &str) -> R<usize> { exec(c, "INSERT OR IGNORE INTO clients (client_id) VALUES (?)", &[&id]) }
