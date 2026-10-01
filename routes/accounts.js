const { Router } = require('express');
const {
    accountRegisterSchema, accountLoginSchema, accountRecoverCheckSchema,
    accountRecoverResetSchema, validate
} = require('../lib/validation');
const { AccountError } = require('../services/accounts.js');

/** IP клиента — так же, как его определяет services/clients.js. */
function clientIp(req) {
    let ip = req.headers['x-forwarded-for'] || req.ip || (req.connection && req.connection.remoteAddress) || 'unknown';
    if (ip.includes(',')) ip = ip.split(',')[0].trim();
    return ip.replace(/^::ffff:/, '');
}

/** Токен сессии: заголовок Authorization: Bearer <token>. */
function bearer(req) {
    const h = req.headers.authorization || '';
    const m = /^Bearer\s+([a-f0-9]{64})$/i.exec(h);
    return m ? m[1] : null;
}

function createAccountsRoutes(ctx) {
    const router = Router();
    const accounts = ctx.services.accounts;

    // Ошибки сервиса — в ответ с их статусом; остальное — 500 без подробностей.
    const handle = (fn) => async (req, res) => {
        try {
            res.json(Object.assign({ success: true }, await fn(req)));
        } catch (e) {
            if (e instanceof AccountError) {
                if (e.retryAfter) res.set('Retry-After', String(e.retryAfter));
                return res.status(e.status).json({ success: false, error: e.message, code: e.code });
            }
            console.error('[accounts]', e);
            res.status(500).json({ success: false, error: 'Внутренняя ошибка сервера' });
        }
    };

    const meta = (req) => ({ ip: clientIp(req), userAgent: req.headers['user-agent'] });

    // POST /api/account/register  { login, password, clientId? }
    router.post('/account/register', validate(accountRegisterSchema, 'body'), handle((req) =>
        accounts.register(Object.assign({}, req.validated, meta(req)))));

    // POST /api/account/login  { login, password, clientId? }
    router.post('/account/login', validate(accountLoginSchema, 'body'), handle((req) =>
        accounts.login(Object.assign({}, req.validated, meta(req)))));

    // GET /api/account/me  (Authorization: Bearer)
    router.get('/account/me', (req, res) => {
        const s = accounts.me(bearer(req));
        if (!s) return res.status(401).json({ success: false, error: 'Сессия недействительна' });
        res.json({ success: true, login: s.login, dataId: s.dataId });
    });

    // POST /api/account/logout  (Authorization: Bearer)
    router.post('/account/logout', (req, res) => {
        accounts.logout(bearer(req));
        res.json({ success: true });
    });

    // POST /api/account/recover/check  { code }
    router.post('/account/recover/check', validate(accountRecoverCheckSchema, 'body'), handle((req) =>
        accounts.recoverCheck(Object.assign({}, req.validated, meta(req)))));

    // POST /api/account/recover/reset  { code, password, clientId? }
    router.post('/account/recover/reset', validate(accountRecoverResetSchema, 'body'), handle((req) =>
        accounts.recoverReset(Object.assign({}, req.validated, meta(req)))));

    return router;
}

module.exports = { createAccountsRoutes };
