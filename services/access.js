/**
 * Доступ к серверу по логину и паролю.
 *
 * Включается в админке (/potate). Пока выключен, сервер открыт, как раньше.
 * Включён — запросы к данным и видео (/api, /hls, /msx, /status, /video-info)
 * проходят только с входом, кроме:
 *   - запросов с самого сервера (127.0.0.1 / ::1), напрямую, без прокси;
 *   - запросов из домашней сети (192.168.x.x, 10.x.x.x и т. п.) — если в
 *     админке оставлена галка «без пароля из домашней сети»;
 *   - служебных: версия, состояние входа, сам вход/выход, восстановление
 *     пароля, состояние и первичная настройка админки.
 * Страница приложения (/) без входа показывает страницу входа (routes/proxy.js).
 *
 * Вход — сессия учётки (services/accounts.js): токен приходит в cookie
 * ts_auth (её ставит сервер при входе — так она сама уходит со всеми
 * запросами страницы, воркеров, hls.js и <video>) или в заголовке
 * Authorization: Bearer (админка, нативная часть приложений).
 *
 * Про nginx. За обратным прокси все запросы приходят с 127.0.0.1, и считать их
 * «с самого сервера» нельзя. Если непосредственный собеседник — loopback и
 * есть X-Forwarded-For / X-Real-IP, адрес клиента берём оттуда (последний в
 * X-Forwarded-For дописал наш прокси). От чужого, не loopback, собеседника эти
 * заголовки не читаем — их можно подделать.
 */

const crypto = require('crypto');
const net = require('net');

const COOKIE = 'ts_auth';
const COOKIE_MAX_AGE_SEC = 365 * 24 * 60 * 60;

const KEY_ENABLED = 'access_auth_enabled';
const KEY_ALLOW_LAN = 'access_allow_lan';

// Пути, закрытые входом (когда он включён). Всё прочее — страница, админка,
// скрипты, картинки — открыто: без них не открылась бы и страница входа.
const PROTECTED_PREFIXES = ['/api/', '/hls', '/msx', '/status', '/video-info'];

// Служебные маршруты, открытые всегда
const PUBLIC_API = [
    '/api/version',
    '/api/auth/status',
    '/api/account/login',
    '/api/account/me',
    '/api/account/logout',
    '/api/account/register',      // сам сервис отказывает, пока вход включён
    '/api/account/recover/check',
    '/api/account/recover/reset',
    '/api/admin/state',
    '/api/admin/setup',
    // Карточки Smart Hub: Samsung ни cookie, ни токена не пришлёт
    '/api/smarthub/preview'
];

function stripV4Mapped(ip) {
    return String(ip || '').replace(/^::ffff:/i, '');
}

function isLoopback(ip) {
    ip = stripV4Mapped(ip);
    return ip === '::1' || /^127\./.test(ip);
}

/** Частные адреса: домашняя сеть, link-local, IPv6 ULA. */
function isPrivate(ip) {
    ip = stripV4Mapped(ip);
    if (net.isIPv4(ip)) {
        const [a, b] = ip.split('.').map(Number);
        return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
    }
    if (net.isIPv6(ip)) {
        const l = ip.toLowerCase();
        return /^f[cd]/.test(l) || /^fe[89ab]/.test(l);
    }
    return false;
}

/**
 * { ip, proxied } — адрес клиента и пришёл ли запрос через наш обратный
 * прокси (собеседник loopback + заголовки прокси).
 */
function clientAddress(req) {
    const peer = stripV4Mapped(req.socket && req.socket.remoteAddress);
    const xff = req.headers['x-forwarded-for'];
    const real = req.headers['x-real-ip'];
    if (isLoopback(peer) && (xff || real)) {
        let ip = '';
        if (xff) {
            const parts = String(xff).split(',').map((p) => p.trim()).filter(Boolean);
            ip = parts[parts.length - 1] || '';
        }
        if (!ip && real) ip = String(real).trim();
        return { ip: stripV4Mapped(ip), proxied: true };
    }
    return { ip: peer, proxied: false };
}

function parseCookies(header) {
    const out = {};
    String(header || '').split(';').forEach((part) => {
        const i = part.indexOf('=');
        if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
    });
    return out;
}

/** Токен сессии: Authorization: Bearer или cookie ts_auth. */
function tokenFrom(req) {
    const m = /^Bearer\s+([a-f0-9]{64})$/i.exec(req.headers.authorization || '');
    if (m) return m[1];
    const c = parseCookies(req.headers.cookie)[COOKIE];
    return c && /^[a-f0-9]{64}$/i.test(c) ? c : null;
}

function isHttps(req) {
    return req.secure || String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https';
}

function createAccessService(ctx) {
    const { repos } = ctx;
    const accounts = () => ctx.services.accounts;

    // Код для первого администратора — пока его нет. В журнал сервера: его
    // видит только владелец сервера, а не первый, кто открыл /potate.
    let setupCode = null;
    function refreshSetupCode() {
        if (accounts().hasAdmin()) { setupCode = null; return; }
        if (!setupCode) {
            setupCode = crypto.randomBytes(4).toString('hex').toUpperCase();
            console.log(`🔑 Администратор ещё не создан. Код для создания в /potate (не с самого сервера и не из домашней сети): ${setupCode}`);
        }
    }

    function settings() {
        return {
            authEnabled: repos.meta.get(KEY_ENABLED) === '1',
            // По умолчанию домашняя сеть без пароля
            allowLan: repos.meta.get(KEY_ALLOW_LAN) !== '0'
        };
    }

    function setSettings({ authEnabled, allowLan }) {
        if (typeof authEnabled === 'boolean') repos.meta.set(KEY_ENABLED, authEnabled ? '1' : '0');
        if (typeof allowLan === 'boolean') repos.meta.set(KEY_ALLOW_LAN, allowLan ? '1' : '0');
        const s = settings();
        console.log(`🔐 Вход по паролю: ${s.authEnabled ? 'включён' : 'выключен'}; домашняя сеть без пароля: ${s.allowLan ? 'да' : 'нет'}`);
        return s;
    }

    /** Запрос «свой»: с самого сервера напрямую, или из домашней сети (если разрешено). */
    function isLocal(req) {
        const { ip, proxied } = clientAddress(req);
        if (isLoopback(ip)) return !proxied;
        return settings().allowLan && isPrivate(ip);
    }

    /** Запрос с самого сервера напрямую (не через обратный прокси) — без оглядки на allowLan. */
    function isSelf(req) {
        const { ip, proxied } = clientAddress(req);
        return isLoopback(ip) && !proxied;
    }

    /** Сессия запроса (кэш на сам запрос) — { userId, login, dataId, role } или null. */
    function session(req) {
        if (req._tsSession !== undefined) return req._tsSession;
        req._tsSession = accounts().me(tokenFrom(req));
        return req._tsSession;
    }

    /** Можно ли запросу к данным: вход выключен, свой или с входом. */
    function allowed(req) {
        return !settings().authEnabled || isLocal(req) || !!session(req);
    }

    function isProtectedPath(p) {
        if (PUBLIC_API.indexOf(p) !== -1) return false;
        return PROTECTED_PREFIXES.some((pre) => p === pre.replace(/\/$/, '') || p.indexOf(pre) === 0);
    }

    /** Промежуточный обработчик: закрытые пути без входа — 401. */
    function gate(req, res, next) {
        if (req.method === 'OPTIONS') return next();
        if (!isProtectedPath(req.path) || allowed(req)) return next();
        res.status(401).json({ success: false, error: 'Нужен вход', code: 'auth_required' });
    }

    /** Только администратор (вместо прежнего x-admin-token). */
    function requireAdmin(req, res, next) {
        const s = session(req);
        if (!s) return res.status(401).json({ success: false, error: 'Нужен вход администратора', code: 'auth_required' });
        if (s.role !== 'admin') return res.status(403).json({ success: false, error: 'Доступ запрещен', code: 'forbidden' });
        next();
    }

    function setSessionCookie(req, res, token) {
        const parts = [`${COOKIE}=${token}`, 'Path=/', `Max-Age=${COOKIE_MAX_AGE_SEC}`, 'HttpOnly', 'SameSite=Lax'];
        if (isHttps(req)) parts.push('Secure');
        res.append('Set-Cookie', parts.join('; '));
    }

    function clearSessionCookie(req, res) {
        res.append('Set-Cookie', `${COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax`);
    }

    /** Код нужен, если администратора нет и запрос не «свой». */
    function setupCodeRequired(req) {
        refreshSetupCode();
        return !!setupCode && !isLocal(req);
    }

    function checkSetupCode(req, code) {
        refreshSetupCode();
        if (!setupCode || isLocal(req)) return true;
        const a = Buffer.from(String(code || '').trim().toUpperCase());
        const b = Buffer.from(setupCode);
        return a.length === b.length && crypto.timingSafeEqual(a, b);
    }

    return {
        settings,
        setSettings,
        isLocal,
        isSelf,
        session,
        allowed,
        gate,
        requireAdmin,
        tokenFrom,
        setSessionCookie,
        clearSessionCookie,
        refreshSetupCode,
        setupCodeRequired,
        checkSetupCode,
        clientAddress
    };
}

module.exports = {
    createAccessService,
    // для тестов
    _internals: { isLoopback, isPrivate, clientAddress, parseCookies, PROTECTED_PREFIXES, PUBLIC_API }
};
