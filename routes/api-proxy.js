const { Router } = require('express');
const asyncHandler = require('../lib/async-handler.js');

/**
 * Состояние зеркал из apiproxy.json (services/api-proxy.js).
 *
 *   GET  /api/apiproxy/status  — какие зеркала, какие отложены и почему, когда
 *                                конфиг последний раз загрузился. Ключи в ответе
 *                                замаскированы, так что маршрут открытый.
 *   POST /api/apiproxy/reload  — перечитать конфиг прямо сейчас, не дожидаясь
 *                                планового раза в 6 часов (только админ).
 *   GET  /api/client-config    — клиентская часть: зеркала картинок и API
 *                                заставок. Её забирает телевизор при старте.
 */
function createApiProxyRoutes(ctx) {
    const router = Router();
    const apiProxy = ctx.services.apiProxy;

    router.get('/apiproxy/status', (req, res) => {
        res.json({ success: true, ...apiProxy.get() });
    });

    router.post('/apiproxy/reload', ctx.middleware.requireAdmin, asyncHandler(async (req, res) => {
        const state = await apiProxy.load();
        res.json({ success: !state.lastError, ...state });
    }));

    router.get('/client-config', (req, res) => {
        // Конфиг меняется редко, а спрашивают его при каждом открытии
        // приложения — пусть телевизор держит ответ пять минут
        res.set('Cache-Control', 'public, max-age=300');
        res.json({ success: true, ...apiProxy.clientConfig() });
    });

    return router;
}

module.exports = { createApiProxyRoutes };
