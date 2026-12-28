const { Router } = require('express');
const {
    accountRegisterSchema, accountLoginSchema, accountRecoverCheckSchema,
    accountRecoverResetSchema, validate
} = require('../lib/validation');
const { AccountError } = require('../services/accounts.js');

/** Токен сессии: заголовок Authorization: Bearer <token>. */
function bearer(req) {
    const h = req.headers.authorization || '';
    const m = /^Bearer\s+([a-f0-9]{64})$/i.exec(h);
    return m ? m[1] : null;
}

function createAccountsRoutes(ctx) {
    const router = Router();
    const accounts = ctx.services.accounts;
    const access = ctx.services.access;
    const guard = ctx.services.guard;

    // Ошибки сервиса — в ответ с их статусом; остальное — 500 без подробностей.
    // Ответ с токеном сессии ставит ещё и cookie ts_auth: с ней проходят
    // запросы страницы, воркеров и видео, когда включён вход (services/access.js)
    const handle = (fn) => async (req, res) => {
        try {
            const data = await fn(req);
            if (data && data.token && access) access.setSessionCookie(req, res, data.token);
            res.json(Object.assign({ success: true }, data));
        } catch (e) {
            if (e instanceof AccountError) {
                if (e.retryAfter) res.set('Retry-After', String(e.retryAfter));
                return res.status(e.status).json({ success: false, error: e.message, code: e.code });
            }
            console.error('[accounts]', e);
            res.status(500).json({ success: false, error: 'Внутренняя ошибка сервера' });
        }
    };

    // clientId устройства — для слияния его данных с учёткой. Данные чужой
    // учётки так не забрать: её clientId без входа в неё отбрасываем
    const meta = (req) => {
        const m = { ip: guard.addressOf(req), userAgent: req.headers['user-agent'] };
        const id = req.validated && req.validated.clientId;
        if (id && !guard.canUseClient(req, id)) m.clientId = undefined;
        return m;
    };

    // POST /api/account/register  { login, password, clientId? }
    router.post('/account/register', validate(accountRegisterSchema, 'body'), handle((req) =>
        accounts.register(Object.assign({}, req.validated, meta(req)))));

    // POST /api/account/login  { login, password, clientId? }
    router.post('/account/login', validate(accountLoginSchema, 'body'), handle((req) =>
        accounts.login(Object.assign({}, req.validated, meta(req)))));

    // GET /api/account/me  (Authorization: Bearer)
    // Токен из заголовка или cookie. Действующий — обновляет cookie: так её
    // получают устройства, вошедшие ещё до появления входа на сервер
    router.get('/account/me', (req, res) => {
        const token = bearer(req) || (access && access.tokenFrom(req));
        const s = accounts.me(token);
        if (!s) return res.status(401).json({ success: false, error: 'Сессия недействительна' });
        if (access) access.setSessionCookie(req, res, token);
        res.json({ success: true, login: s.login, dataId: s.dataId, role: s.role });
    });

    // POST /api/account/logout  (Authorization: Bearer)
    router.post('/account/logout', (req, res) => {
        accounts.logout(bearer(req) || (access && access.tokenFrom(req)));
        if (access) access.clearSessionCookie(req, res);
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
