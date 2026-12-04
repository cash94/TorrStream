const { Router } = require('express');
const { historyAddSchema, historyRemoveSchema, validate } = require('../lib/validation');
const asyncHandler = require('../lib/async-handler.js');

function createHistoryRoutes(ctx) {
    const router = Router();
    const history = ctx.services.history;
    const requireAdmin = ctx.middleware.requireAdmin;

    router.get('/history/popular-weekly', function (req, res) {
        var snapshot = history.getPopular();
        res.set('Cache-Control', 'no-store');
        if (!snapshot) return res.status(503).json({ success: false });
        res.json(snapshot);
    });

    // GET /api/history
    //
    // У записи — resume: где остановились (раздача, файл, позиция, серия), из
    // общих таймкодов фильма/серии (services/timecodes.js). По нему главная
    // показывает «Продолжить» прямо в баннере, без захода в карточку. Поле есть
    // только у того, что смотрели с 1.0.56; старые клиенты его не замечают.
    router.get('/history', (req, res) => {
        const clientId = req.clientId;
        const historyData = history.getClientHistory(clientId);
        const timecodes = ctx.services.timecodes;
        const list = (historyData.history || []).map((it) => {
            const resume = timecodes && it ? timecodes.getResume(clientId, it.mediaType, it.tmdbId) : null;
            return resume ? Object.assign({}, it, { resume }) : it;
        });
        res.json({
            success: true,
            clientId,
            history: list,
            total: (historyData.history || []).length,
            lastUpdated: historyData.lastUpdated,
            timestamp: Date.now()
        });
    });

    // POST /api/history/add
    router.post('/history/add', validate(historyAddSchema, 'body'), (req, res) => {
        const clientId = req.clientId;
        const { tmdbId, title, mediaType, posterPath } = req.validated;
        const result = history.addToHistory(clientId, tmdbId, title, mediaType, posterPath || null);
        if (result) {
            res.json({ success: true, message: 'Запись добавлена в историю', clientId });
        } else {
            res.status(500).json({ success: false, error: 'Ошибка добавления в историю' });
        }
    });

    // DELETE /api/history/remove
    router.delete('/history/remove', validate(historyRemoveSchema, 'body'), (req, res) => {
        const clientId = req.clientId;
        const { tmdbId, mediaType } = req.validated;
        const result = history.removeFromHistory(clientId, tmdbId, mediaType);
        res.json({
            success: true,
            message: result ? 'Запись удалена из истории' : 'Запись не найдена',
            clientId
        });
    });

    // DELETE /api/history/clear
    router.delete('/history/clear', (req, res) => {
        const clientId = req.clientId;
        history.clearClientHistory(clientId);
        res.json({ success: true, message: 'История очищена', clientId });
    });

    // GET /api/history/stats (admin, async fs)
    router.get('/history/stats', requireAdmin, asyncHandler(async (req, res) => {
        const historyStats = await history.getHistoryStats();
        res.json({
            success: true,
            stats: historyStats,
            totalClientsWithHistory: Object.keys(historyStats).length
        });
    }));

    // GET /api/admin/history/:clientId (admin)
    router.get('/admin/history/:clientId', requireAdmin, (req, res) => {
        const { clientId } = req.params;
        const historyData = history.getClientHistory(clientId);
        res.json({
            success: true,
            clientId,
            history: historyData.history || [],
            total: (historyData.history || []).length,
            lastUpdated: historyData.lastUpdated
        });
    });

    return router;
}

module.exports = { createHistoryRoutes };
