const { Router } = require('express');
const { historyAddSchema, historyRemoveSchema, validate } = require('../lib/validation');
const asyncHandler = require('../lib/async-handler.js');

function createHistoryRoutes(ctx) {
    const router = Router();
    const history = ctx.services.history;
    const requireAdmin = ctx.middleware.requireAdmin;

    // GET /api/history
    router.get('/history', (req, res) => {
        const clientId = req.clientId;
        const historyData = history.getClientHistory(clientId);
        res.json({
            success: true,
            clientId,
            history: historyData.history || [],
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