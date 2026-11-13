const { Router } = require('express');
const { DiagnosticsError } = require('../services/diagnostics.js');

/**
 * Диагностика воспроизведения (services/diagnostics.js).
 *
 *   POST   /api/diagnostics                       — отчёт с устройства (JSON)
 *
 * Чтение — администратору или с самого сервера (curl localhost):
 *   GET    /api/admin/diagnostics/summary?days=30 — сводка: сбои и устройства
 *   GET    /api/admin/diagnostics?limit=50&before=&kind=&signature=&device=
 *   GET    /api/admin/diagnostics/export?days=30  — все отчёты целиком, файлом
 *   GET    /api/admin/diagnostics/:id             — один отчёт целиком
 *   DELETE /api/admin/diagnostics?signature=|id=  — без параметров — всё
 */
function createDiagnosticsRoutes(ctx) {
    const router = Router();
    const diag = ctx.services.diagnostics;
    const access = ctx.services.access;

    const fail = (res, e) => {
        if (e instanceof DiagnosticsError) {
            return res.status(e.status).json({ success: false, error: e.message });
        }
        console.error('[diagnostics]', e);
        res.status(500).json({ success: false, error: 'Внутренняя ошибка сервера' });
    };

    // Администратор — или запрос с самого сервера: разбирать отчёты удобнее
    // всего curl'ом по ssh, а заводить ради этого учётку незачем
    const adminOrSelf = (req, res, next) => {
        if (access.isSelf(req)) return next();
        return access.requireAdmin(req, res, next);
    };

    router.post('/diagnostics', (req, res) => {
        try {
            const id = diag.submit(req.body, {
                clientId: req.clientId,
                ip: access.clientAddress(req).ip
            });
            res.json({ success: true, id });
        } catch (e) {
            fail(res, e);
        }
    });

    router.get('/admin/diagnostics/summary', adminOrSelf, (req, res) => {
        try {
            res.json(Object.assign({ success: true }, diag.summary(req.query.days)));
        } catch (e) {
            fail(res, e);
        }
    });

    router.get('/admin/diagnostics/export', adminOrSelf, (req, res) => {
        try {
            const stamp = new Date().toISOString().slice(0, 10);
            res.set('Content-Disposition', `attachment; filename="torrstream-diagnostics-${stamp}.json"`);
            res.json(diag.exportAll(req.query.days));
        } catch (e) {
            fail(res, e);
        }
    });

    router.get('/admin/diagnostics/:id(\\d+)', adminOrSelf, (req, res) => {
        try {
            const item = diag.get(req.params.id);
            if (!item) return res.status(404).json({ success: false, error: 'Нет такого отчёта' });
            res.json(Object.assign({ success: true }, item));
        } catch (e) {
            fail(res, e);
        }
    });

    router.get('/admin/diagnostics', adminOrSelf, (req, res) => {
        try {
            const { limit, before, kind, signature, device } = req.query;
            res.json({ success: true, items: diag.list({ limit, before, kind, signature, device }) });
        } catch (e) {
            fail(res, e);
        }
    });

    router.delete('/admin/diagnostics', adminOrSelf, (req, res) => {
        try {
            const deleted = diag.remove({ id: req.query.id, signature: req.query.signature });
            res.json({ success: true, deleted });
        } catch (e) {
            fail(res, e);
        }
    });

    return router;
}

module.exports = { createDiagnosticsRoutes };
