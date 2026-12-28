const { Router } = require('express');
const { syncCreateSchema, syncVerifySchema, validate } = require('../lib/validation');

function createSyncRoutes(ctx) {
    const router = Router();
    const sync = ctx.services.sync;
    // Код — четыре цифры на 5 минут: без лимита его подбирали за миллисекунды
    const verifyLimit = ctx.services.guard.rateLimit('sync-verify', 10, 10 * 60 * 1000);
    const createLimit = ctx.services.guard.rateLimit('sync-create', 30, 10 * 60 * 1000);

    // POST /api/sync/create
    router.post('/sync/create', createLimit, validate(syncCreateSchema, 'body'), (req, res) => {
        const { code, clientId } = req.validated;
        const result = sync.createCode(code, clientId);
        if (result.error === 'exists') {
            return res.status(409).json({ error: 'Код уже существует, попробуйте другой' });
        }
        if (result.error) {
            return res.status(500).json({ error: result.error });
        }
        res.json({
            success: true,
            message: 'Код синхронизации создан',
            code,
            expiresIn: 5 * 60 * 1000
        });
    });

    // POST /api/sync/verify
    router.post('/sync/verify', verifyLimit, validate(syncVerifySchema, 'body'), (req, res) => {
        const { code } = req.validated;
        const result = sync.verifyCode(code);
        if (result.error === 'locked') {
            return res.status(429).json({ error: 'Слишком много попыток. Создайте новый код позже' });
        }
        if (result.error === 'not_found') {
            return res.status(404).json({ error: 'Код не найден или истек' });
        }
        if (result.error === 'expired') {
            return res.status(410).json({ error: 'Код истек' });
        }
        if (result.error) {
            return res.status(500).json({ error: result.error });
        }
        res.json({
            success: true,
            clientId: result.clientId,
            message: 'Код подтвержден'
        });
    });

    return router;
}

module.exports = { createSyncRoutes };