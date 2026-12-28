const { Router } = require('express');
const os = require('os');
const { AccountError } = require('../services/accounts.js');
const { autoLimitMb } = require('../lib/hls-store.js');

/**
 * Вход по паролю и админка: состояние входа для приложения, первичная
 * настройка, пользователи и переключатели доступа (services/access.js).
 */
function createAdminRoutes(ctx) {
    const router = Router();
    const accounts = ctx.services.accounts;
    const access = ctx.services.access;
    const guard = ctx.services.guard;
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
            // Адреса своих прокси — только администратору
            trustedProxies: (me(req) || {}).role === 'admin' ? s.trustedProxies : undefined,
            local: access.isLocal(req),
            user: me(req)
        });
    });

    // POST /api/admin/setup  { login, password, code? } — первый администратор
    router.post('/admin/setup', handle(async (req) => {
        const b = req.body || {};
        const r = await accounts.adminSetup({
            login: String(b.login || ''), password: String(b.password || ''),
            codeOk: access.checkSetupCode(req, b.code),
            ip: guard.addressOf(req), userAgent: req.headers['user-agent']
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

    // GET /api/admin/online — кто обращался к API за последние минуты
    router.get('/admin/online', requireAdmin, handle(() => ctx.services.online.state()));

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
        if (Array.isArray(b.trustedProxies)) patch.trustedProxies = b.trustedProxies.map((s) => String(s).trim()).filter(Boolean).slice(0, 50);
        try {
            return access.setSettings(patch);
        } catch (e) {
            throw new AccountError('bad_value', e.message, 400);
        }
    }));

    // GET /api/admin/hls-cache — кэш HLS в памяти: настройка, лимит, занято
    // POST { mb: 'auto' | число МБ (0 — выключить) }
    const hlsCacheState = () => {
        const st = ctx.hlsStore.stats();
        const MB = 1048576;
        return {
            setting: ctx.repos.meta.get('hls_ram_mb') || 'auto',
            // Задано переменной окружения HLS_RAM_MB — настройка админки не действует
            envOverride: process.env.HLS_RAM_MB !== undefined,
            limitMb: Math.round(st.limitBytes / MB),
            autoMb: autoLimitMb(os.totalmem()),
            totalMemMb: Math.round(os.totalmem() / MB),
            usedBytes: st.memBytes,
            files: st.memFiles,
            ingest: st.ingest,
            diskDir: ctx.HLS_DIR
        };
    };
    router.get('/admin/hls-cache', requireAdmin, handle(() => hlsCacheState()));
    // GET/POST /api/admin/hls-tracks { audio: 1…8, subs: 1…8 } — сколько
    // аудиодорожек и субтитров сервер сразу кладёт в поток (окно вокруг
    // выбранной); по умолчанию по одной — как раньше
    const tracksState = () => Object.assign({ limit: ctx.services.hls.MAX_TRACKS_LIMIT }, ctx.services.hls.trackLimits());
    router.get('/admin/hls-tracks', requireAdmin, handle(() => tracksState()));
    router.post('/admin/hls-tracks', requireAdmin, handle((req) => {
        const b = req.body || {};
        const num = (v) => (v === undefined ? undefined : Math.floor(Number(v)));
        try {
            ctx.services.hls.setTrackLimits({ audio: num(b.audio), subs: num(b.subs) });
        } catch (e) {
            throw new AccountError('bad_value', `Число дорожек — от 1 до ${ctx.services.hls.MAX_TRACKS_LIMIT}`, 400);
        }
        const st = tracksState();
        console.log(`🎧 HLS: в потоке до ${st.audio} аудиодорожек и ${st.subs} субтитров (новые запуски и перемотка)`);
        return st;
    }));

    router.post('/admin/hls-cache', requireAdmin, handle((req) => {
        const v = (req.body || {}).mb;
        let setting;
        if (v === 'auto' || v === '' || v == null) setting = 'auto';
        else {
            const n = Math.floor(Number(v));
            if (!isFinite(n) || n < 0 || n > 262144) {
                throw new AccountError('bad_value', 'Размер — число мегабайт от 0 до 262144 или «auto»', 400);
            }
            setting = String(n);
        }
        ctx.repos.meta.set('hls_ram_mb', setting);
        // Действует сразу: уже лежащее в памяти остаётся, новое — по новому лимиту
        ctx.hlsStore.setLimit(ctx.hlsRamLimitMb() * 1048576);
        console.log(`⚡ HLS: лимит кэша в памяти — ${Math.round(ctx.hlsStore.limitBytes / 1048576)} МБ (${setting})`);
        return hlsCacheState();
    }));

    // ---- Обновление сервера (services/updater.js) ----
    // GET — состояние; POST check — проверить сейчас; install — скачать,
    // заменить и перезапуститься; rollback — вернуть прежнюю версию;
    // settings { auto } — ставить обновления самому ночью
    const updater = ctx.services.updater;
    // Ещё не проверяли (сервер только что запущен) — проверяем сразу, чтобы
    // отметка о новой версии не ждала первой плановой проверки
    router.get('/admin/update', requireAdmin, handle(async () => {
        if (!updater.state().checkedAt) await updater.check();
        return updater.state();
    }));
    router.post('/admin/update/check', requireAdmin, handle(() => updater.check()));
    router.post('/admin/update/install', requireAdmin, handle(async () => {
        try { return await updater.install(); } catch (e) { throw new AccountError('update_failed', e.message, 400); }
    }));
    router.post('/admin/update/rollback', requireAdmin, handle(async () => {
        try { return await updater.rollback(); } catch (e) { throw new AccountError('rollback_failed', e.message, 400); }
    }));
    router.post('/admin/update/settings', requireAdmin, handle((req) => updater.setAuto(!!(req.body || {}).auto)));

    // GET /api/server/streams — сколько сейчас смотрят. Только с самого
    // устройства: по нему приложение TorrStream Server на Android выбирает
    // момент для автоустановки обновления
    router.get('/server/streams', (req, res) => {
        if (!access.isSelf(req)) return res.status(403).json({ error: 'Только локально' });
        res.json({ active: ctx.activeStreams.size });
    });

    return router;
}

module.exports = { createAdminRoutes };
