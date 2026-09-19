// workers/catalog-fetch.js — загрузка и подготовка каталога вне основного потока.
//
// Заменяет пару gzip-processor.js + json-processor.js. Прежде основной поток
// читал распакованный файл целиком, копировал строку в воркер, получал обратно
// разобранный объект (structured clone ещё раз), сериализовал его с отступами
// и писал на диск — всё синхронно. Теперь воркер делает всё сам и отдаёт одну
// компактную строку и её хэш; в БД её кладёт основной поток одной вставкой.
const { parentPort } = require('worker_threads');
const zlib = require('zlib');
const crypto = require('crypto');
const fs = require('fs');

const FETCH_TIMEOUT_MS = 60000;

// Рекурсивная очистка ключей от пробелов и добавление индексов
// (перенесено из workers/json-processor.js без изменений логики)
function cleanJsonKeys(obj) {
    if (Array.isArray(obj)) {
        return obj.map(item => cleanJsonKeys(item));
    } else if (obj !== null && typeof obj === 'object') {
        const cleaned = {};
        if (obj.items && Array.isArray(obj.items)) {
            cleaned.all_index = obj.items.length;
            cleaned.items = obj.items.map((item, index) => cleanJsonKeys({ num_index: index, ...item }));
            for (const [key, value] of Object.entries(obj)) {
                if (key !== 'items') cleaned[key.trim()] = cleanJsonKeys(value);
            }
        } else {
            for (const [key, value] of Object.entries(obj)) {
                cleaned[key.trim()] = (value !== null && typeof value === 'object') ? cleanJsonKeys(value) : value;
            }
        }
        return cleaned;
    }
    return obj;
}

function isGzip(buf) {
    return buf.length > 2 && buf[0] === 0x1f && buf[1] === 0x8b;
}

function prepare(buf, clean) {
    const raw = isGzip(buf) ? zlib.gunzipSync(buf) : buf;
    let data = JSON.parse(raw.toString('utf8'));
    if (clean) data = cleanJsonKeys(data);
    const payload = JSON.stringify(data);
    const etag = crypto.createHash('sha1').update(payload).digest('hex');
    const itemCount = Array.isArray(data.items) ? data.items.length : (Array.isArray(data) ? data.length : 0);
    return { payload, etag, itemCount };
}

parentPort.on('message', async (task) => {
    try {
        if (task.type === 'fetch') {
            const response = await fetch(task.url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
            if (!response.ok) throw new Error(`HTTP ${response.status}: ${response.statusText}`);
            const buf = Buffer.from(await response.arrayBuffer());
            parentPort.postMessage({ success: true, ...prepare(buf, true) });
        } else if (task.type === 'file') {
            // Миграция со старого CATALOG_DIR: файлы уже очищены, только
            // перечитываем компактно
            const buf = await fs.promises.readFile(task.path);
            const stat = await fs.promises.stat(task.path);
            parentPort.postMessage({ success: true, mtimeMs: stat.mtimeMs, ...prepare(buf, false) });
        } else {
            parentPort.postMessage({ success: false, error: `Неизвестная задача: ${task.type}` });
        }
    } catch (error) {
        parentPort.postMessage({ success: false, error: error.message });
    }
});
