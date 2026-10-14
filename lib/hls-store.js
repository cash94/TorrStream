/**
 * Хранилище HLS-потоков: сегменты в памяти процесса, при нехватке — на диске.
 *
 * Раньше кэш в памяти был только там, где HLS_DIR сам лежит в RAM: tmpfs на
 * Linux, RAM-диск на macOS, а на Windows — диск R: от ImDisk, который
 * пользователь ставил и настраивал вручную. Теперь ffmpeg отдаёт сегменты не
 * в папку, а запросами PUT на внутренний HTTP-приёмник (только 127.0.0.1), и
 * сервер держит их в памяти сам — на любой системе и без лишних программ.
 *
 * Адреса — относительные пути внутри HLS_DIR через «/»: `<streamId>/g<N>/segment3.mp4`.
 * Файл лежит либо в памяти, либо на диске по тому же пути внутри HLS_DIR:
 *  - не влез в лимит — пишется на диск (так и раньше было без RAM-диска);
 *  - читатели (раздача /hls, проверки появления плейлиста, очистка) спрашивают
 *    сначала память, потом диск, поэтому им всё равно, где файл.
 * Без приёмника (не поднялся или лимит 0) ffmpeg пишет прямо на диск — это тоже работает.
 *
 * Поколение потока разложено по папкам: video/ (init и сегменты видео),
 * audio0…audioN/ (по папке на аудиодорожку) и subs/ (sN.vtt — субтитры дорожки
 * N одним растущим файлом: ffmpeg дописывает реплики по мере чтения, а сервер
 * обрезает те, что остались позади, — trimVtt).
 */
const fs = require('fs');
const path = require('path');
const http = require('http');

const MIME = {
    '.m3u8': 'application/vnd.apple.mpegurl',
    '.mp4': 'video/mp4',
    '.m4s': 'video/iso.segment',
    '.ts': 'video/mp2t',
    '.vtt': 'text/vtt; charset=utf-8',
    '.aac': 'audio/aac'
};

// Путь внутри HLS_DIR: имена из букв, цифр, «_», «-», «.» — без «..» и пустых частей
const REL_RE = /^[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_][A-Za-z0-9_.-]*)*$/;
// Один файл больше этого — не сегмент, а ошибка или злоупотребление
const MAX_FILE_BYTES = 1024 * 1024 * 1024;

function createHlsStore({ dir, limitBytes = 0 }) {
    // каталог → (имя файла → Buffer)
    const memDirs = new Map();
    let memBytes = 0;
    let memFiles = 0;
    let limit = Math.max(0, Math.floor(Number(limitBytes) || 0));
    // Каталоги, в которые принимает приёмник. Удалённый каталог закрывается, и
    // запоздалые PUT от добиваемого ffmpeg не воскрешают его в памяти
    const openDirs = new Set();
    let ingestBase = null;
    let ingestServer = null;

    const isRel = (rel) => typeof rel === 'string' && REL_RE.test(rel);
    const split = (rel) => {
        const i = rel.lastIndexOf('/');
        return i < 0 ? ['', rel] : [rel.slice(0, i), rel.slice(i + 1)];
    };
    const abs = (rel) => path.join(dir, ...rel.split('/'));

    /** Абсолютный путь внутри HLS_DIR → относительный («/»), иначе null */
    function relOf(absPath) {
        if (!absPath) return null;
        const r = path.relative(dir, absPath);
        if (!r || r.startsWith('..') || path.isAbsolute(r)) return null;
        const rel = r.split(path.sep).join('/');
        return isRel(rel) ? rel : null;
    }

    function memGet(rel) {
        const [d, name] = split(rel);
        const files = memDirs.get(d);
        return files ? files.get(name) || null : null;
    }

    function memDelete(rel) {
        const [d, name] = split(rel);
        const files = memDirs.get(d);
        const buf = files && files.get(name);
        if (!buf) return false;
        files.delete(name);
        memBytes -= buf.length;
        memFiles--;
        if (files.size === 0) memDirs.delete(d);
        return true;
    }

    function memSet(rel, buf) {
        memDelete(rel);
        const [d, name] = split(rel);
        let files = memDirs.get(d);
        if (!files) { files = new Map(); memDirs.set(d, files); }
        files.set(name, buf);
        memBytes += buf.length;
        memFiles++;
    }

    /** Записать файл: в память, если влезает в лимит, иначе на диск. */
    async function write(rel, data) {
        if (!isRel(rel)) throw new Error('Недопустимый путь HLS: ' + rel);
        const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data));
        const old = memGet(rel);
        const freed = old ? old.length : 0;
        if (limit > 0 && memBytes - freed + buf.length <= limit) {
            memSet(rel, buf);
            // Прежняя версия могла лечь на диск, пока память была занята
            if (!old) fs.promises.unlink(abs(rel)).catch(() => { });
            return 'memory';
        }
        if (old) memDelete(rel);
        await fs.promises.mkdir(path.dirname(abs(rel)), { recursive: true });
        // Через временный файл: читатель не должен увидеть недописанный плейлист
        const tmp = abs(rel) + '.tmp' + process.pid;
        await fs.promises.writeFile(tmp, buf);
        await fs.promises.rename(tmp, abs(rel));
        return 'disk';
    }

    async function read(rel) {
        if (!isRel(rel)) return null;
        const buf = memGet(rel);
        if (buf) return buf;
        return fs.promises.readFile(abs(rel)).catch(() => null);
    }

    /** Размер файла (память или диск), 0 — нет */
    async function size(rel) {
        if (!isRel(rel)) return 0;
        const buf = memGet(rel);
        if (buf) return buf.length;
        return fs.promises.stat(abs(rel)).then((st) => st.size, () => 0);
    }

    function existsSync(rel) {
        if (!isRel(rel)) return false;
        return !!memGet(rel) || fs.existsSync(abs(rel));
    }

    async function exists(rel) {
        if (!isRel(rel)) return false;
        if (memGet(rel)) return true;
        return fs.promises.access(abs(rel)).then(() => true, () => false);
    }

    /** Имена файлов каталога — и из памяти, и с диска */
    async function list(dirRel) {
        if (!isRel(dirRel)) return [];
        const names = new Set(memDirs.has(dirRel) ? memDirs.get(dirRel).keys() : []);
        const onDisk = await fs.promises.readdir(abs(dirRel), { withFileTypes: true }).catch(() => []);
        for (const e of onDisk) if (e.isFile() && !e.name.includes('.tmp')) names.add(e.name);
        return Array.from(names);
    }

    async function unlink(rel) {
        if (!isRel(rel)) return false;
        const inMem = memDelete(rel);
        const onDisk = await fs.promises.unlink(abs(rel)).then(() => true, () => false);
        return inMem || onDisk;
    }

    /** Открыть каталог поколения для приёма от ffmpeg */
    function openDir(dirRel) {
        if (isRel(dirRel)) openDirs.add(dirRel);
    }

    function isOpen(dirRel) {
        for (let d = dirRel; d; d = split(d)[0]) if (openDirs.has(d)) return true;
        return false;
    }

    /** Дописать в файл в памяти (растущие субтитры). Лимит не проверяется: это килобайты */
    function append(rel, chunk) {
        if (!isRel(rel)) return;
        const old = memGet(rel);
        memSet(rel, old ? Buffer.concat([old, chunk]) : Buffer.from(chunk));
    }

    // «00:01:02.500» / «01:02.500» → секунды
    function vttTime(t) {
        const p = t.trim().split(':').map(Number);
        return p.length === 3 ? p[0] * 3600 + p[1] * 60 + p[2] : p[0] * 60 + p[1];
    }

    /**
     * Убрать из растущего файла субтитров реплики, закончившиеся раньше cutoffSec
     * (относительно начала поколения) — как удаляются просмотренные сегменты.
     * Последний, возможно недописанный, блок не трогаем.
     */
    function trimVtt(rel, cutoffSec) {
        const buf = isRel(rel) && memGet(rel);
        if (!buf) return 0;
        const text = buf.toString('utf8');
        const blocks = text.split(/\r?\n\r?\n/);
        if (blocks.length < 3) return 0;
        const tail = blocks.pop();          // может быть недописан
        const head = blocks.shift();        // «WEBVTT»
        let dropped = 0;
        const keep = blocks.filter((b) => {
            const m = b.match(/([\d:.]+)\s+-->\s+([\d:.]+)/);
            if (m && vttTime(m[2]) < cutoffSec) { dropped++; return false; }
            return true;
        });
        if (dropped) memSet(rel, Buffer.from([head, ...keep, tail].join('\n\n'), 'utf8'));
        return dropped;
    }

    /** Удалить каталог со всем содержимым (и вложенными) — в памяти и на диске */
    async function removeDir(dirRel) {
        if (!isRel(dirRel)) return;
        const prefix = dirRel + '/';
        for (const d of Array.from(openDirs)) if (d === dirRel || d.startsWith(prefix)) openDirs.delete(d);
        for (const [d, files] of Array.from(memDirs)) {
            if (d !== dirRel && !d.startsWith(prefix)) continue;
            for (const buf of files.values()) { memBytes -= buf.length; memFiles--; }
            memDirs.delete(d);
        }
        await fs.promises.rm(abs(dirRel), { recursive: true, force: true }).catch(() => { });
    }

    /** Верхний уровень (id потоков) — из памяти и с диска */
    async function topLevel() {
        const names = new Set();
        for (const d of memDirs.keys()) names.add(d.split('/')[0]);
        for (const d of openDirs) names.add(d.split('/')[0]);
        const onDisk = await fs.promises.readdir(dir, { withFileTypes: true }).catch(() => []);
        for (const e of onDisk) if (e.isDirectory()) names.add(e.name);
        names.delete('');
        return Array.from(names);
    }

    function setLimit(bytes) {
        limit = Math.max(0, Math.floor(Number(bytes) || 0));
    }

    function stats() {
        return { memBytes, memFiles, limitBytes: limit, ingest: !!ingestBase };
    }

    // ---- Раздача /hls из памяти (с диска раздаёт express.static дальше) ----
    function serve(req, res, next) {
        if (req.method !== 'GET' && req.method !== 'HEAD') return next();
        let rel;
        try { rel = decodeURIComponent(req.path).replace(/^\/+/, ''); } catch (e) { return next(); }
        const buf = isRel(rel) && memGet(rel);
        if (!buf) return next();
        res.setHeader('Content-Type', MIME[path.extname(rel).toLowerCase()] || 'application/octet-stream');
        res.setHeader('Cache-Control', 'no-cache');
        res.setHeader('Accept-Ranges', 'bytes');
        let start = 0, end = buf.length - 1;
        const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
        if (m && (m[1] || m[2])) {
            if (m[1]) { start = +m[1]; if (m[2]) end = Math.min(+m[2], end); }
            else { start = Math.max(0, buf.length - +m[2]); }
            if (start > end || start >= buf.length) {
                res.setHeader('Content-Range', `bytes */${buf.length}`);
                return res.status(416).end();
            }
            res.status(206);
            res.setHeader('Content-Range', `bytes ${start}-${end}/${buf.length}`);
        }
        res.setHeader('Content-Length', end - start + 1);
        if (req.method === 'HEAD') return res.end();
        res.end(start === 0 && end === buf.length - 1 ? buf : buf.subarray(start, end + 1));
    }

    // ---- Приёмник для ffmpeg (-method PUT) ----
    function handleIngest(req, res) {
        let rel;
        try { rel = decodeURIComponent(req.url.split('?')[0]).replace(/^\/+/, ''); } catch (e) { rel = ''; }
        const done = (code) => { if (!res.headersSent) { res.writeHead(code); res.end(); } };
        if (!isRel(rel)) { req.resume(); return done(400); }
        const [d] = split(rel);

        if (req.method === 'GET' || req.method === 'HEAD') {
            // append_list: ffmpeg перед стартом читает прежний плейлист
            read(rel).then((buf) => {
                if (!buf) return done(404);
                res.writeHead(200, { 'Content-Length': buf.length });
                res.end(req.method === 'HEAD' ? undefined : buf);
            }, () => done(500));
            return;
        }
        if (req.method === 'DELETE') {
            unlink(rel).then(() => done(204), () => done(204));
            return;
        }
        if (req.method !== 'PUT' && req.method !== 'POST') { req.resume(); return done(405); }
        // Каталог закрыт (поток остановлен или сменилось поколение) — не принимаем
        if (!isOpen(d)) { req.resume(); return done(410); }

        // Субтитры — один PUT на весь поток: ffmpeg дописывает реплики, пока
        // работает. Каждый кусок сразу кладём в память, чтобы плеер их видел
        if (/\/subs\/[^/]+\.vtt$/.test(rel)) {
            memDelete(rel);
            req.on('data', (c) => { if (isOpen(d)) append(rel, c); });
            req.on('end', () => done(200));
            req.on('error', () => { });
            return;
        }

        const chunks = [];
        let size = 0, tooBig = false;
        req.on('data', (c) => {
            if (tooBig) return;
            size += c.length;
            if (size > MAX_FILE_BYTES) { tooBig = true; chunks.length = 0; return; }
            chunks.push(c);
        });
        // Оборванный запрос (ffmpeg убит) — недописанный файл не сохраняем
        req.on('end', () => {
            if (tooBig) return done(413);
            if (!isOpen(d)) return done(410);
            write(rel, Buffer.concat(chunks, size)).then(() => done(200), (e) => {
                console.error(`❌ HLS: не удалось сохранить ${rel}: ${e.message}`);
                done(500);
            });
        });
        req.on('error', () => { });
    }

    /** Поднять приёмник на 127.0.0.1 (случайный порт). Возвращает базовый URL или null. */
    function startIngest() {
        return new Promise((resolve) => {
            const srv = http.createServer(handleIngest);
            // ffmpeg приостанавливают (буфер полон, пауза) прямо посреди PUT
            // сегмента — на минуты и часы. Стандартные таймауты Node (5 мин на
            // запрос, 5 с простоя соединения) оборвали бы такой сегмент
            srv.requestTimeout = 0;
            srv.headersTimeout = 0;
            srv.keepAliveTimeout = 0;
            srv.timeout = 0;
            srv.once('error', (e) => {
                console.warn(`⚠️ HLS: приёмник в памяти не запустился (${e.message}) — сегменты пишутся на диск`);
                resolve(null);
            });
            srv.listen(0, '127.0.0.1', () => {
                ingestServer = srv;
                ingestBase = `http://127.0.0.1:${srv.address().port}`;
                resolve(ingestBase);
            });
        });
    }

    function stop() {
        if (ingestServer) { try { ingestServer.close(); } catch (e) { } }
        ingestServer = null;
        ingestBase = null;
    }

    return {
        dir,
        relOf,
        write,
        read,
        exists,
        existsSync,
        size,
        list,
        unlink,
        openDir,
        removeDir,
        append,
        trimVtt,
        topLevel,
        setLimit,
        stats,
        serve,
        startIngest,
        stop,
        /** Базовый URL приёмника, если писать через память можно; иначе null */
        get ingestBase() { return limit > 0 ? ingestBase : null; },
        get limitBytes() { return limit; }
    };
}

/**
 * Размер кэша в памяти по умолчанию: четверть ОЗУ, но не больше 2 ГБ (столько
 * же советовали выделять под RAM-диск R:). На 2-гигабайтной приставке выходит
 * 512 МБ, на ПК — 2 ГБ.
 */
const AUTO_MAX_MB = 2048;
function autoLimitMb(totalMemBytes) {
    return Math.max(0, Math.min(AUTO_MAX_MB, Math.floor(totalMemBytes / 4 / 1048576)));
}

/** Значение настройки ('auto' | число МБ, 0 — выключено) → МБ */
function resolveLimitMb(setting, totalMemBytes) {
    if (setting === undefined || setting === null || setting === '' || setting === 'auto') return autoLimitMb(totalMemBytes);
    const n = Math.floor(Number(setting));
    return isFinite(n) && n >= 0 ? n : autoLimitMb(totalMemBytes);
}

module.exports = { createHlsStore, autoLimitMb, resolveLimitMb, MIME };
