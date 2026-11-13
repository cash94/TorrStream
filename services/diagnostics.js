/**
 * Диагностика воспроизведения с устройств.
 *
 * Встроенный плеер Android (ExoPlayer) при сбое откатывается: программный
 * декодер видео → PCM вместо битстрима → «безопасный» звук → libVLC. Каждый
 * такой откат, как и окончательный отказ, приходит сюда отчётом: устройство,
 * его декодеры и звуковой выход, дорожки файла и сама ошибка. Из этой базы
 * видно, что именно ExoPlayer не играет и на чём, — чтобы чинить встроенный
 * плеер, а не держать libVLC «на всякий случай».
 *
 * Отчёт хранится как прислан (payload), колонками — только вид, «подпись»
 * сбоя и устройство: по ним сводка в админке.
 */

const MAX_PAYLOAD_BYTES = 256 * 1024;
const MAX_ROWS = 20000;
const RETENTION_MS = 120 * 24 * 60 * 60 * 1000;
const TRIM_EVERY = 100;

// Не больше стольких отчётов в час с одного адреса: плеер сам себя
// ограничивает, это — от сломанного или чужого клиента
const RATE_WINDOW_MS = 60 * 60 * 1000;
const RATE_MAX = 60;

const KIND_RE = /^[a-z0-9_]{1,40}$/;

class DiagnosticsError extends Error {
    constructor(status, message) {
        super(message);
        this.status = status;
    }
}

function str(v, max) {
    if (v === undefined || v === null) return '';
    return String(v).slice(0, max);
}

/**
 * Что сломалось — без устройства: вид отчёта, код ошибки ExoPlayer и кодек
 * дорожки, на которой сломалось (или контейнер). Одинаковые сбои с разных устройств — одна
 * строка сводки.
 */
function signatureOf(report) {
    const e = report.error || {};
    const media = report.media || {};
    // Кодека нет, когда ExoPlayer не разобрал сам контейнер (WMV, RMVB) — тогда по контейнеру
    const what = e.mime || (e.format && e.format.mime) || (media.container ? 'container:' + media.container : '');
    return [str(report.kind, 40), str(e.codeName, 80), str(what, 80)].join('|');
}

function deviceOf(report) {
    const d = report.device || {};
    return [str(d.manufacturer, 60), str(d.model, 80)].filter(Boolean).join(' ').trim() || null;
}

function createDiagnosticsService(ctx) {
    const { db } = ctx.db;
    const q = (sql) => db.prepare(sql);

    const S = {
        insert: q(`INSERT INTO diagnostics (received_at, client_id, kind, signature, device, app_version, payload)
            VALUES (?, ?, ?, ?, ?, ?, ?)`),
        get: q('SELECT * FROM diagnostics WHERE id = ?'),
        count: q('SELECT COUNT(*) AS n FROM diagnostics'),
        trimOld: q('DELETE FROM diagnostics WHERE received_at < ?'),
        trimExcess: q(`DELETE FROM diagnostics WHERE id <= (
            SELECT id FROM diagnostics ORDER BY id DESC LIMIT 1 OFFSET ?)`),
        summary: q(`SELECT signature, kind, COUNT(*) AS reports, COUNT(DISTINCT device) AS devices,
                COUNT(DISTINCT client_id) AS clients, MIN(received_at) AS first, MAX(received_at) AS last,
                MAX(id) AS lastId
            FROM diagnostics WHERE received_at >= ?
            GROUP BY signature ORDER BY reports DESC LIMIT 500`),
        byDevice: q(`SELECT device, COUNT(*) AS reports, COUNT(DISTINCT signature) AS signatures,
                MAX(received_at) AS last, MAX(app_version) AS appVersion
            FROM diagnostics WHERE received_at >= ?
            GROUP BY device ORDER BY reports DESC LIMIT 500`),
        deleteAll: q('DELETE FROM diagnostics'),
        deleteSignature: q('DELETE FROM diagnostics WHERE signature = ?'),
        deleteOne: q('DELETE FROM diagnostics WHERE id = ?')
    };

    const rate = new Map();
    let sinceTrim = 0;

    function rateLimited(ip) {
        const now = Date.now();
        let entry = rate.get(ip);
        if (!entry || now - entry.start > RATE_WINDOW_MS) {
            entry = { start: now, n: 0 };
            rate.set(ip, entry);
            // Карта адресов не должна расти бесконечно
            if (rate.size > 5000) {
                for (const [k, v] of rate) if (now - v.start > RATE_WINDOW_MS) rate.delete(k);
            }
        }
        entry.n++;
        return entry.n > RATE_MAX;
    }

    function trim() {
        S.trimOld.run(Date.now() - RETENTION_MS);
        S.trimExcess.run(MAX_ROWS);
    }

    /**
     * Принять отчёт. Проверяется только то, без чего его не разложить по
     * колонкам; остальное — как прислано: состав полей растёт вместе с
     * плеером, и старый сервер не должен отбрасывать отчёты нового.
     */
    function submit(report, { clientId, ip }) {
        if (!report || typeof report !== 'object' || Array.isArray(report)) {
            throw new DiagnosticsError(400, 'Ожидается JSON-объект');
        }
        if (!KIND_RE.test(String(report.kind || ''))) {
            throw new DiagnosticsError(400, 'Поле kind: латиница, цифры и _');
        }
        const payload = JSON.stringify(report);
        if (Buffer.byteLength(payload) > MAX_PAYLOAD_BYTES) {
            throw new DiagnosticsError(413, 'Отчёт слишком большой');
        }
        if (rateLimited(ip || 'unknown')) {
            throw new DiagnosticsError(429, 'Слишком много отчётов');
        }

        const app = report.app || {};
        const r = S.insert.run(
            Date.now(),
            clientId || null,
            report.kind,
            signatureOf(report),
            deviceOf(report),
            str(app.version, 40) || null,
            payload
        );
        if (++sinceTrim >= TRIM_EVERY) {
            sinceTrim = 0;
            try { trim(); } catch (e) { console.error('[diagnostics] trim:', e.message); }
        }
        return Number(r.lastInsertRowid);
    }

    function rowOut(row, withPayload) {
        if (!row) return null;
        const out = {
            id: row.id,
            receivedAt: row.received_at,
            clientId: row.client_id,
            kind: row.kind,
            signature: row.signature,
            device: row.device,
            appVersion: row.app_version
        };
        if (withPayload) {
            try { out.report = JSON.parse(row.payload); } catch (e) { out.report = row.payload; }
        } else {
            // Коротко, без списка декодеров: для списка в админке
            try {
                const p = JSON.parse(row.payload);
                out.reason = p.reason || null;
                out.error = p.error ? { codeName: p.error.codeName, message: p.error.message, mime: p.error.mime } : null;
                out.media = p.media ? { fileName: p.media.fileName, container: p.media.container } : null;
            } catch (e) { /* битый payload — без подробностей */ }
        }
        return out;
    }

    function list({ limit = 50, before, kind, signature, device } = {}) {
        const where = [];
        const args = [];
        if (before) { where.push('id < ?'); args.push(Number(before)); }
        if (kind) { where.push('kind = ?'); args.push(kind); }
        if (signature) { where.push('signature = ?'); args.push(signature); }
        if (device) { where.push('device = ?'); args.push(device); }
        const sql = `SELECT * FROM diagnostics ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
            ORDER BY id DESC LIMIT ?`;
        args.push(Math.max(1, Math.min(500, Number(limit) || 50)));
        return db.prepare(sql).all(...args).map((row) => rowOut(row, false));
    }

    function get(id) {
        return rowOut(S.get.get(Number(id)), true);
    }

    function summary(days = 30) {
        const since = Date.now() - Math.max(1, Number(days) || 30) * 24 * 60 * 60 * 1000;
        return {
            total: S.count.get().n,
            signatures: S.summary.all(since),
            devices: S.byDevice.all(since)
        };
    }

    /** Все отчёты за период целиком — выгрузка для разбора. */
    function exportAll(days = 30) {
        const since = Date.now() - Math.max(1, Number(days) || 30) * 24 * 60 * 60 * 1000;
        return db.prepare('SELECT * FROM diagnostics WHERE received_at >= ? ORDER BY id')
            .all(since).map((row) => rowOut(row, true));
    }

    /** Удалить: всё, одну «подпись» (сбой исправлен) или один отчёт. */
    function remove({ id, signature } = {}) {
        if (id) return Number(S.deleteOne.run(Number(id)).changes);
        if (signature) return Number(S.deleteSignature.run(String(signature)).changes);
        return Number(S.deleteAll.run().changes);
    }

    return { submit, list, get, summary, exportAll, remove };
}

module.exports = { createDiagnosticsService, DiagnosticsError, signatureOf };
