const { Router } = require('express');
const asyncHandler = require('../lib/async-handler.js');
const path = require('path');
const { resolvePublicDir } = require('../lib/public-dir.js');

/**
 * Отдать локальный файл из public.
 *
 * res.sendFile сообщает об ошибке через колбэк, а не исключением — именно
 * поэтому прежний try/catch вокруг него не срабатывал никогда: в собранном exe
 * ошибка уходила в errorHandler, и клиент видел JSON вместо страницы.
 *
 * @returns {Promise<boolean>} удалось ли отдать
 */
function sendLocalFile(res, filePath) {
    return new Promise((resolve) => {
        res.sendFile(filePath, (err) => {
            if (!err) return resolve(true);
            if (!res.headersSent) console.warn('⚠️ Нет локального файла', filePath + ':', err.message);
            resolve(false);
        });
    });
}

/**
 * Зеркало первым, локальный файл — запасным.
 *
 * Порядок именно такой: на зеркале лежит свежая версия фронта, а файл внутри
 * сборки застывает на день компиляции. Локальный нужен, когда сети нет.
 */
// Ответы зеркала кэшируются в памяти: прежде главная страница и воркеры
// запрашивались с GitHub на КАЖДУЮ загрузку, без таймаута — медленное зеркало
// превращалось в медленный старт приложения на телевизоре.
const MIRROR_TTL_MS = 5 * 60 * 1000;
const MIRROR_TIMEOUT_MS = 8000;
const mirrorCache = new Map(); // url -> { body, at }

/**
 * Текст с зеркала: свежий кэш → запрос → устаревший кэш при ошибке.
 * @returns {Promise<string>} бросает, если нет ни ответа, ни кэша
 */
async function fetchMirror(url) {
    const cached = mirrorCache.get(url);
    if (cached && Date.now() - cached.at < MIRROR_TTL_MS) return cached.body;
    try {
        const response = await fetch(url, { signal: AbortSignal.timeout(MIRROR_TIMEOUT_MS) });
        if (!response.ok) throw new Error('HTTP ' + response.status);
        const body = await response.text();
        mirrorCache.set(url, { body, at: Date.now() });
        return body;
    } catch (e) {
        if (cached) {
            console.warn('⚠️ Зеркало недоступно (' + url + '):', e.message, '— отдаём копию из памяти');
            return cached.body;
        }
        throw e;
    }
}

async function sendMirrorOrLocal(res, mirrorUrl, filePath, contentType) {
    try {
        const body = await fetchMirror(mirrorUrl);
        if (contentType) res.setHeader('Content-Type', contentType);
        res.send(body);
        return;
    } catch (e) {
        console.warn('⚠️ Зеркало недоступно (' + mirrorUrl + '):', e.message, '— отдаём локальный файл');
    }
    if (res.headersSent) return;
    const ok = await sendLocalFile(res, filePath);
    if (!ok && !res.headersSent) res.status(502).send('// unavailable');
}

function createProxyRoutes(ctx) {
    const router = Router();
    const { version } = ctx;
    const publicDir = resolvePublicDir();

    // GET / — главная страница: зеркало, иначе локальный файл.
    // ?local=1 — сразу локальный public/index.html, как у воркеров ниже: без
    // этого правки разметки (новые экраны, пункты настроек) при локальной
    // отладке не было видно — страница всё равно приезжала с GitHub.
    router.get('/', asyncHandler(async (req, res) => {
        // Включён вход по паролю (services/access.js), а запрос без входа и не
        // «свой» — вместо приложения страница входа. После входа сервер ставит
        // cookie, страница перезагружается и получает уже приложение
        const access = ctx.services.access;
        if (access && !access.allowed(req)) {
            res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
            res.setHeader('Content-Type', 'text/html; charset=utf-8');
            if (req.query.local === '1') {
                const ok = await sendLocalFile(res, path.join(publicDir, 'login.html'));
                if (!ok && !res.headersSent) res.status(404).send('нет public/login.html');
                return;
            }
            await sendMirrorOrLocal(res, 'https://cash94.github.io/msx/login.html', path.join(publicDir, 'login.html'), 'text/html; charset=utf-8');
            return;
        }
        if (req.query.local === '1') {
            res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
            res.setHeader('Content-Type', 'text/html; charset=utf-8');
            const ok = await sendLocalFile(res, path.join(publicDir, 'index.html'));
            if (!ok && !res.headersSent) res.status(404).send('нет public/index.html');
            return;
        }
        await sendMirrorOrLocal(
            res,
            'https://cash94.github.io/msx/index.html',
            path.join(publicDir, 'index.html'),
            'text/html; charset=utf-8'
        );
    }));

    // GET /catalog-worker.js
    router.get('/catalog-worker.js', asyncHandler(async (req, res) => {
        // ?local=1 — отдаём файл из public/js, как и torrents-worker.js ниже.
        // Без этого воркер всегда приезжал с зеркала, и правки
        // public/js/catalog-worker.js не было видно даже при локальной отладке.
        if (req.query.local === '1') {
            res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
            return sendLocalFile(res, path.join(publicDir, 'js', 'catalog-worker.js'))
                .then(function (ok) {
                    // Флаг просит именно локальный файл — подсовывать вместо него
                    // зеркало значит отлаживать не тот код
                    if (!ok && !res.headersSent) res.status(404).send('// нет public/js/catalog-worker.js');
                });
        }
        try {
            const code = await fetchMirror('https://cash94.github.io/msx/js/catalog-worker.js');
            res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
            res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
            res.send(code);
        } catch (error) {
            console.error('Worker proxy error:', error.message);
            // Зеркало молчит — отдаём версию из public. Без воркера каталог
            // не работает вообще, так что старая копия лучше 502
            const ok = await sendLocalFile(res, path.join(publicDir, 'js', 'catalog-worker.js'));
            if (!ok && !res.headersSent) res.status(502).send('// Worker unavailable');
        }
    }));

    // GET /torrents-worker.js
    router.get('/torrents-worker.js', asyncHandler(async (req, res) => {
        // ?local=1 — отдаём файл из public/js, как и остальные модули при
        // локальной отладке. Без этого воркер всегда приезжал с зеркала, и
        // правки public/js/torrents-worker.js не было видно вообще ничем.
        if (req.query.local === '1') {
            res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
            return sendLocalFile(res, path.join(publicDir, 'js', 'torrents-worker.js'))
                .then(function (ok) {
                    if (!ok && !res.headersSent) res.status(404).send('// нет public/js/torrents-worker.js');
                });
        }
        try {
            const code = await fetchMirror('https://cash94.github.io/msx/js/torrents-worker.js');
            res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
            res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
            res.send(code);
        } catch (error) {
            console.error('Torrents worker proxy error:', error.message);
            const ok = await sendLocalFile(res, path.join(publicDir, 'js', 'torrents-worker.js'));
            if (!ok && !res.headersSent) res.status(502).send('// Worker unavailable');
        }
    }));

    // GET /wasm-audio-worker.js — прямой файл через WASM в браузере
    // (public/js/wasm-playback.js). Так же, как воркеры выше: воркеру нужен
    // свой адрес страницы. Сборку libav.js (js/wasm-audio/, 3,5 МБ) он сам
    // берёт с зеркала — через сервер её не гоняем
    router.get('/wasm-audio-worker.js', asyncHandler(async (req, res) => {
        if (req.query.local === '1') {
            res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
            return sendLocalFile(res, path.join(publicDir, 'js', 'wasm-audio-worker.js'))
                .then(function (ok) {
                    if (!ok && !res.headersSent) res.status(404).send('// нет public/js/wasm-audio-worker.js');
                });
        }
        try {
            const code = await fetchMirror('https://cash94.github.io/msx/js/wasm-audio-worker.js');
            res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
            res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
            res.send(code);
        } catch (error) {
            console.error('WASM worker proxy error:', error.message);
            const ok = await sendLocalFile(res, path.join(publicDir, 'js', 'wasm-audio-worker.js'));
            if (!ok && !res.headersSent) res.status(502).send('// Worker unavailable');
        }
    }));

    // GET /potate
    // ?local=1 — локальная public/potate.html (отладка, как у «/»); зеркало
    // недоступно — тоже она, а не главная страница приложения
    router.get('/potate', asyncHandler(async (req, res) => {
        res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        if (req.query.local === '1') {
            const ok = await sendLocalFile(res, path.join(publicDir, 'potate.html'));
            if (!ok && !res.headersSent) res.status(404).send('нет public/potate.html');
            return;
        }
        await sendMirrorOrLocal(res, 'https://cash94.github.io/msx/potate.html', path.join(publicDir, 'potate.html'), 'text/html; charset=utf-8');
    }));

    // GET /api/version
    router.get('/api/version', (req, res) => {
        res.json({ version });
    });

    return router;
}

module.exports = { createProxyRoutes };