const { Router } = require('express');
const { AccountError } = require('../services/accounts.js');

/** IP клиента для лимита попыток — так же, как в routes/accounts.js. */
function clientIp(req) {
    let ip = req.headers['x-forwarded-for'] || req.ip || (req.connection && req.connection.remoteAddress) || 'unknown';
    if (ip.includes(',')) ip = ip.split(',')[0].trim();
    return ip.replace(/^::ffff:/, '');
}

/**
 * Вход по паролю и админка: состояние входа для приложения, первичная
 * настройка, пользователи и переключатели доступа (services/access.js).
 */
function createAdminRoutes(ctx) {
    const router = Router();
    const accounts = ctx.services.accounts;
    const access = ctx.services.access;
    const requireAdmin = access.requireAdmin;

    const fail = (res, e) => {
        if (e instanceof AccountError) {
            if (e.retryAfter) res.set('Retry-After', String(e.retryAfter));
            return res.status(e.status).json({ success: false, error: e.message, code: e.code });
        }
        console.error('[admin]', e);
        res.status(500).json({ success: false, error: 'Внутренняя ошибка сервера' });
    };
    const handle = (fn) => async (req, res) => {
        try {
            const data = await fn(req, res);
            if (data && data.token) access.setSessionCookie(req, res, data.token);
            res.json(Object.assign({ success: true }, data));
        } catch (e) {
            fail(res, e);
        }
    };

    const me = (req) => {
        const s = access.session(req);
        return s ? { login: s.login, role: s.role } : null;
    };

    // GET /api/auth/status — нужен ли вход этому устройству (страница входа)
    router.get('/auth/status', (req, res) => {
        const s = access.settings();
        res.json({
            success: true,
            enabled: s.authEnabled,
            local: access.isLocal(req),
            authenticated: !!access.session(req),
            allowed: access.allowed(req),
            user: me(req)
        });
    });

    // GET /api/admin/state — что показать в админке: создание администратора,
    // вход или саму админку
    router.get('/admin/state', (req, res) => {
        const s = access.settings();
        const hasAdmin = accounts.hasAdmin();
        res.json({
            success: true,
            hasAdmin,
            setupCodeRequired: !hasAdmin && access.setupCodeRequired(req),
            authEnabled: s.authEnabled,
            allowLan: s.allowLan,
            local: access.isLocal(req),
            user: me(req)
        });
    });

    // POST /api/admin/setup  { login, password, code? } — первый администратор
    router.post('/admin/setup', handle(async (req) => {
        const b = req.body || {};
        if (!access.checkSetupCode(req, b.code)) {
            throw new AccountError('bad_setup_code', 'Неверный код из журнала сервера', 403);
        }
        const r = await accounts.adminSetup({
            login: String(b.login || ''), password: String(b.password || ''),
            ip: clientIp(req), userAgent: req.headers['user-agent']
        });
        access.refreshSetupCode();
        return r;
    }));

    // GET /api/admin/users
    router.get('/admin/users', requireAdmin, handle(() => accounts.listUsers()));

    // POST /api/admin/users  { login, password, role }
    router.post('/admin/users', requireAdmin, handle((req) => {
        const b = req.body || {};
        return accounts.adminCreateUser({ login: String(b.login || ''), password: String(b.password || ''), role: b.role || 'user' });
    }));

    // POST /api/admin/users/:id  { role?, password? }
    router.post('/admin/users/:id', requireAdmin, handle((req) => {
        const b = req.body || {};
        const patch = {};
        if (b.role !== undefined) patch.role = String(b.role);
        if (b.password !== undefined) patch.password = String(b.password);
        return accounts.adminUpdateUser(Number(req.params.id), patch);
    }));

    // DELETE /api/admin/users/:id
    router.delete('/admin/users/:id', requireAdmin, handle((req) =>
        accounts.adminDeleteUser(Number(req.params.id), access.session(req).userId)));

    // GET /api/admin/cleanup — итог последней очистки; POST — очистить сейчас
    router.get('/admin/cleanup', requireAdmin, handle(() => ({
        retentionDays: ctx.services.cleanup.RETENTION_DAYS,
        last: ctx.services.cleanup.last()
    })));
    router.post('/admin/cleanup', requireAdmin, handle(() => ({
        retentionDays: ctx.services.cleanup.RETENTION_DAYS,
        last: ctx.services.cleanup.run()
    })));

    // POST /api/admin/settings  { authEnabled?, allowLan? }
    router.post('/admin/settings', requireAdmin, handle((req) => {
        const b = req.body || {};
        const patch = {};
        if (typeof b.authEnabled === 'boolean') patch.authEnabled = b.authEnabled;
        if (typeof b.allowLan === 'boolean') patch.allowLan = b.allowLan;
        return access.setSettings(patch);
    }));

    return router;
}

module.exports = { createAdminRoutes };
