// workers/tmdb-import.js — импорт ZIP-архива кэша TMDB в БД вне основного потока.
//
// Прежде архив распаковывался на диск (~10 000 JSON-файлов), а затем
// importDirectory читал, разбирал и вставлял их синхронно в основном потоке
// одной транзакцией — сервер замирал на секунды при каждом старте.
//
// Здесь архив читается прямо из zip (без распаковки на диск), вставка идёт
// через собственное соединение SQLite короткими транзакциями по BATCH_SIZE
// строк: WAL позволяет основному потоку читать в это время, а его редкие
// записи ждут не дольше одной пачки (busy_timeout).
const { parentPort, workerData } = require('worker_threads');

// Глушим ExperimentalWarning node:sqlite так же, как lib/db.js
process.removeAllListeners('warning');
process.on('warning', (w) => {
    if (w.name === 'ExperimentalWarning' && /SQLite/i.test(w.message)) return;
    console.warn(`${w.name}: ${w.message}`);
});

const { DatabaseSync } = require('node:sqlite');
const AdmZip = require('adm-zip');
const path = require('path');
const { IMPORTERS } = require('../lib/import-json.js');

const BATCH_SIZE = 500;

let db = null;
function getDb() {
    if (db) return db;
    db = new DatabaseSync(workerData.dbPath);
    db.exec('PRAGMA busy_timeout = 10000');
    db.exec('PRAGMA synchronous = NORMAL');
    db.exec('PRAGMA foreign_keys = ON');
    return db;
}

function importZip(importerName, zipPath) {
    const spec = IMPORTERS[importerName];
    if (!spec) throw new Error(`Неизвестный импортёр: ${importerName}`);

    const conn = getDb();
    const insert = conn.prepare(spec.sql);
    const zip = new AdmZip(zipPath);
    const now = Date.now();

    let files = 0, failed = 0, planned = 0, applied = 0;
    let pending = [];

    const flush = () => {
        if (pending.length === 0) return;
        conn.exec('BEGIN');
        try {
            for (const row of pending) applied += insert.run(...row).changes;
            conn.exec('COMMIT');
        } catch (e) {
            try { conn.exec('ROLLBACK'); } catch (_) { }
            throw e;
        }
        pending = [];
    };

    for (const entry of zip.getEntries()) {
        if (entry.isDirectory || !entry.entryName.endsWith('.json')) continue;
        const base = path.basename(entry.entryName, '.json');
        if (spec.accept && !spec.accept(base)) continue;
        files++;
        let rows;
        try {
            rows = spec.rows(JSON.parse(entry.getData().toString('utf8')), base, now);
        } catch (e) {
            failed++;
            continue;
        }
        for (const row of rows) {
            planned++;
            pending.push(row);
        }
        if (pending.length >= BATCH_SIZE) flush();
    }
    flush();

    return { files, failed, planned, applied, ok: applied === planned };
}

parentPort.on('message', (task) => {
    try {
        if (task.type !== 'importZip') throw new Error(`Неизвестная задача: ${task.type}`);
        const started = Date.now();
        const result = importZip(task.importer, task.zipPath);
        parentPort.postMessage({ success: true, ...result, ms: Date.now() - started });
    } catch (error) {
        parentPort.postMessage({ success: false, error: error.message });
    }
});
