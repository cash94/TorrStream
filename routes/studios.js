const { Router } = require('express');

/**
 * «Студии» (services/studios.js):
 *   GET /api/studios      — плитки ряда
 *   GET /api/studios/:id  — готовый список студии: { success, updatedAt, items }
 * 503 — список ещё собирается (первые минуты после установки).
 */
function createStudiosRoutes(ctx) {
    const router = Router();
    const studios = ctx.services.studios;

    router.get('/studios', (req, res) => {
        res.set('Cache-Control', 'no-cache');
        res.json({ success: true, title: 'Студии', tiles: studios.list() });
    });

    router.get('/studios/:id', (req, res) => {
        if (!studios.has(req.params.id)) return res.status(404).json({ success: false, error: 'Студия не найдена' });
        const s = studios.get(req.params.id);
        if (!s) {
            res.set('Retry-After', '30');
            return res.status(503).json({ success: false, error: 'Подборка ещё собирается' });
        }
        const etag = '"' + s.etag + '"';
        res.set('ETag', etag);
        res.set('Cache-Control', 'no-cache');
        if (req.headers['if-none-match'] === etag) return res.status(304).end();
        res.type('json').send(`{"success":true,"updatedAt":${s.updatedAt},"items":${s.payload}}`);
    });

    return router;
}

module.exports = { createStudiosRoutes };
