const { Router } = require('express');
const { tmdbIdSchema, trailerSaveSchema, validate } = require('../lib/validation');

/**
 * Кэш трейлеров RuTube: какой ролик нашёлся для фильма или сериала.
 *
 * Ищет трейлер клиент (catalog.js: fetchRutubeTrailer) — поиск RuTube и до трёх
 * play/options на сравнение качества, всё через модуль rutube-proxy. Найденное
 * он кладёт сюда, и следующий показ того же фильма на любом устройстве обходится
 * одним play/options по готовому id (catalog.js: fetchRutubeTrailerCached).
 *
 *   GET    /api/trailer/cache?id=603&type=movie  → { cached: false }
 *                                                  | { cached: true, videoId, title }
 *                                                  (videoId null — недавно искали, не нашли)
 *   POST   /api/trailer/cache  { id, type, videoId|null, title }
 *   DELETE /api/trailer/cache?id=603&type=movie  — ролик удалили на RuTube
 */

// Найденный ролик держим долго: если его удалят, клиент сам попросит забыть
// (DELETE) и найдёт новый. «Не нашли» — сутки: так же ответил бы и сбой сети,
// а трейлер к новинке на RuTube появляется не сразу.
const FOUND_TTL_MS = 180 * 24 * 60 * 60 * 1000;
const MISSING_TTL_MS = 24 * 60 * 60 * 1000;

function createTrailerRoutes(ctx) {
    const router = Router();
    const trailers = ctx.repos.trailers;
    const writeLimit = ctx.services.guard.rateLimit('trailer-write', 120, 10 * 60 * 1000);

    router.get('/trailer/cache', validate(tmdbIdSchema, 'query'), (req, res) => {
        const { id, type } = req.validated;
        const entry = trailers.get(type, id);
        const ttl = entry && entry.videoId ? FOUND_TTL_MS : MISSING_TTL_MS;
        if (!entry || Date.now() - entry.cachedAt > ttl) return res.json({ success: true, cached: false });
        res.json({ success: true, cached: true, videoId: entry.videoId, title: entry.title });
    });

    router.post('/trailer/cache', writeLimit, validate(trailerSaveSchema, 'body'), (req, res) => {
        const { id, type, videoId, title } = req.validated;
        trailers.set(type, id, videoId || null, title || null);
        res.json({ success: true });
    });

    router.delete('/trailer/cache', writeLimit, validate(tmdbIdSchema, 'query'), (req, res) => {
        const { id, type } = req.validated;
        trailers.remove(type, id);
        res.json({ success: true });
    });

    return router;
}

module.exports = { createTrailerRoutes };
