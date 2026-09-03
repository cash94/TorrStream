const { Router } = require('express');
const asyncHandler = require('../lib/async-handler.js');
const path = require('path');

function createProxyRoutes(ctx) {
    const router = Router();
    const { version } = ctx;
    const publicDir = path.join(__dirname, '..', 'public');

    // GET / — главная страница (прокси на GitHub, fallback на локальный файл)
    router.get('/', asyncHandler(async (req, res) => {
        try {
            res.sendFile(path.join(publicDir, 'index.html'));
        } catch (error) {
            const response = await fetch('https://cash94.github.io/msx/index.html');
            const html = await response.text();
            res.send(html);
        }
    }));

    // GET /catalog-worker.js
    router.get('/catalog-worker.js', asyncHandler(async (req, res) => {
        // ?local=1 — отдаём файл из public/js, как и torrents-worker.js ниже.
        // Без этого воркер всегда приезжал с зеркала, и правки
        // public/js/catalog-worker.js не было видно даже при локальной отладке.
        if (req.query.local === '1') {
            res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
            return res.sendFile(path.join(publicDir, 'js', 'catalog-worker.js'));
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
            res.status(502).send('// Worker unavailable');
        }
    }));

    // GET /torrents-worker.js
    router.get('/torrents-worker.js', asyncHandler(async (req, res) => {
        // ?local=1 — отдаём файл из public/js, как и остальные модули при
        // локальной отладке. Без этого воркер всегда приезжал с зеркала, и
        // правки public/js/torrents-worker.js не было видно вообще ничем.
        if (req.query.local === '1') {
            res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
            return res.sendFile(path.join(publicDir, 'js', 'torrents-worker.js'));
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
            res.status(502).send('// Worker unavailable');
        }
    }));

    // GET /potate
    router.get('/potate', asyncHandler(async (req, res) => {
        try {
            const response = await fetch('https://cash94.github.io/msx/potate.html');
            const html = await response.text();
            res.send(html);
        } catch (error) {
            res.sendFile(path.join(publicDir, 'index.html'));
        }
    }));

    // GET /api/version
    router.get('/api/version', (req, res) => {
        res.json({ version });
    });

    return router;
}

module.exports = { createProxyRoutes };