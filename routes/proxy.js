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
async function sendMirrorOrLocal(res, mirrorUrl, filePath, contentType) {
    try {
        const response = await fetch(mirrorUrl);
        if (!response.ok) throw new Error('HTTP ' + response.status);
        const body = await response.text();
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

    // GET / — главная страница: зеркало, иначе локальный файл
    router.get('/', asyncHandler(async (req, res) => {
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
            const response = await fetch('https://cash94.github.io/msx/js/catalog-worker.js');
            if (!response.ok) throw new Error('GitHub: HTTP ' + response.status);
            const code = await response.text();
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
            const response = await fetch('https://cash94.github.io/msx/js/torrents-worker.js');
            if (!response.ok) throw new Error('HTTP ' + response.status);
            const code = await response.text();
            res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
            res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
            res.send(code);
        } catch (error) {
            console.error('Torrents worker proxy error:', error.message);
            const ok = await sendLocalFile(res, path.join(publicDir, 'js', 'torrents-worker.js'));
            if (!ok && !res.headersSent) res.status(502).send('// Worker unavailable');
        }
    }));

    // GET /potate
    router.get('/potate', asyncHandler(async (req, res) => {
        try {
            const response = await fetch('https://cash94.github.io/msx/potate.html');
            const html = await response.text();
            res.send(html);
        } catch (error) {
            await sendLocalFile(res, path.join(publicDir, 'index.html'));
        }
    }));

    // GET /api/version
    router.get('/api/version', (req, res) => {
        res.json({ version });
    });

    return router;
}

module.exports = { createProxyRoutes };