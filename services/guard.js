/**
 * Защита API: чьи это данные, куда серверу можно ходить и кому отвечать.
 *
 * Чьи данные. Всё личное (история, таймкоды, дорожки, адрес и пароль
 * TorrServer) лежит по clientId из запроса. Данные учётки (clientId = data_id)
 * отдаём только с её входом или администратору: знать идентификатор мало. У
 * устройства без учётки clientId и есть ключ, как токен: новые — случайные, а
 * перебор старых (md5 от IP и браузера) упирается в лимит неизвестных.
 *
 * Куда ходить. Адреса видео и TorrServer приходят от клиента. Внешние — можно
 * всем; домашняя сеть и сам сервер — запросам из дома, администратору и тем,
 * чей адрес совпал с TorrServer, сохранённым из дома или администратором.
 *
 * Кому отвечать. Чужому сайту, открытому в браузере дома, API не отвечает:
 * иначе он получил бы права домашней сети. Списки можно расширить переменными
 * TORRSTREAM_ORIGINS и TORRSTREAM_HOSTS (через запятую).
 */
const net = require('net');
const dns = require('dns').promises;
const { isValidKey } = require('../lib/validation.js');
const { createAttemptLimiter } = require('../lib/limiter.js');
const { clientAddress, isLoopback, isPrivate, isInternalTarget, isForbiddenTarget, stripV4Mapped } = require('../lib/net-address.js');

const HOUR = 60 * 60 * 1000;
const UNKNOWN_IDS_LIMIT = 60;           // неизвестных clientId с адреса за час
const MIRROR_ORIGIN = 'https://cash94.github.io';
// Страница из пакета приложения (file://): браузер шлёт Origin: null
const TV_UA = /Tizen|Web0S|webOS|VIDAA|SMART-TV/i;

const envList = (name) => String(process.env[name] || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
const EXTRA_ORIGINS = envList('TORRSTREAM_ORIGINS');
const EXTRA_HOSTS = envList('TORRSTREAM_HOSTS');

class GuardError extends Error {
    constructor(message, status, code) {
        super(message);
        this.status = status;
        this.code = code;
    }
}

function hostnameOf(hostHeader) {
    try { return new URL('http://' + hostHeader).hostname.toLowerCase(); } catch (e) { return ''; }
}

function isHomeHostname(host) {
    const ip = stripV4Mapped(host);
    if (net.isIP(ip)) return isLoopback(ip) || isPrivate(ip);
    return host.indexOf('.') === -1 || /\.(local|lan|home|internal|localdomain|localhost|home\.arpa)$/.test(host);
}

/**
 * Имя сервера в запросе — адрес или домашнее имя. Чужой домен, который указали
 * на домашний IP (DNS rebinding), прав домашней сети не получает.
 */
function isTrustedHost(req) {
    const header = req.headers.host;
    if (!header) return true;
    const host = hostnameOf(header);
    if (!host) return false;
    return !!net.isIP(stripV4Mapped(host)) || isHomeHostname(host) || EXTRA_HOSTS.indexOf(host) !== -1;
}

/** Origin запроса — наша страница, зеркало, приложение на ТВ или домашний адрес. */
function isTrustedOrigin(req) {
    const origin = req.headers.origin;
    if (!origin) return true;
    const o = String(origin).toLowerCase();
    if (o === MIRROR_ORIGIN || EXTRA_ORIGINS.indexOf(o) !== -1) return true;
    if (o === 'null' || o.indexOf('file://') === 0) return TV_UA.test(req.headers['user-agent'] || '');
    let u;
    try { u = new URL(o); } catch (e) { return false; }
    if (u.host === String(req.headers.host || '').toLowerCase()) return true;
    return isHomeHostname(u.hostname);
}

/** Параметры cors() для запроса. */
function corsOptions(req, cb) {
    const base = {
        methods: 'GET, POST, PUT, DELETE, OPTIONS',
        allowedHeaders: 'Origin, X-Requested-With, Content-Type, Accept, Range, Authorization',
        exposedHeaders: 'Content-Length, Content-Range, X-Content-Duration'
    };
    if (isTrustedOrigin(req)) return cb(null, Object.assign(base, { origin: true, credentials: true }));
    // Снаружи чужой сайт получает не больше, чем любой запрос без входа. Дома
    // адрес сам по себе даёт права — там чужим сайтам не отвечаем (кроме меню MSX)
    const { ip } = clientAddress(req);
    const home = isLoopback(ip) || isPrivate(ip);
    const open = !home || req.path.toLowerCase().indexOf('/msx/') === 0;
    cb(null, Object.assign(base, { origin: open ? '*' : false }));
}

/** Заголовки безопасности. На «/» рамку не запрещаем: приложение открывают из MSX. */
function securityHeaders(req, res, next) {
    const p = req.path.toLowerCase();
    if (p.indexOf('/hls') !== 0) res.setHeader('X-Content-Type-Options', 'nosniff');
    if (p.indexOf('/potate') === 0 || p.indexOf('/api/admin') === 0) {
        res.setHeader('X-Frame-Options', 'DENY');
        res.setHeader('Referrer-Policy', 'no-referrer');
    }
    next();
}

function createGuardService(ctx) {
    const access = () => ctx.services.access;
    const clients = () => ctx.services.clients;
    const unknownIds = new Map();       // ip → { ids: Set, resetAt }
    const limiters = new Map();         // имя → счётчик

    const addressOf = (req) => clientAddress(req).ip || 'unknown';

    function limit(res, limiter, key) {
        if (limiter.take(key)) return true;
        res.set('Retry-After', String(limiter.retryAfterSec(key)));
        res.status(429).json({ success: false, error: 'Слишком много запросов. Попробуйте позже.', code: 'too_many' });
        return false;
    }

    /** Обработчик: не больше max запросов с адреса за окно. */
    function rateLimit(name, max, windowMs) {
        if (!limiters.has(name)) limiters.set(name, createAttemptLimiter(windowMs, max));
        return (req, res, next) => { if (limit(res, limiters.get(name), addressOf(req))) next(); };
    }

    /** Запрос из дома (адрес, имя сервера и страница — свои), независимо от галки «без пароля». */
    function isHome(req) {
        const { ip, proxied } = clientAddress(req);
        if (!isTrustedOrigin(req)) return false;
        if (!proxied && !isTrustedHost(req)) return false;
        return isLoopback(ip) ? !proxied : isPrivate(ip);
    }

    /** Можно ли запросу к данным этого clientId. */
    function canUseClient(req, clientId) {
        const owner = ctx.repos.users.byDataId(clientId);
        if (!owner) return true;
        const s = access().session(req);
        return !!s && (s.role === 'admin' || s.dataId === clientId);
    }

    function knownId(req, clientId) {
        if (clients().getClientFromCache(clientId)) return true;
        const key = addressOf(req);
        const now = Date.now();
        let seen = unknownIds.get(key);
        if (!seen || now > seen.resetAt) {
            if (unknownIds.size > 10000) for (const [k, v] of unknownIds) if (now > v.resetAt) unknownIds.delete(k);
            seen = { ids: new Set(), resetAt: now + HOUR };
            unknownIds.set(key, seen);
        }
        if (seen.ids.has(clientId)) return true;
        if (seen.ids.size >= UNKNOWN_IDS_LIMIT) return false;
        seen.ids.add(clientId);
        return true;
    }

    /** Чужой clientId в адресе или теле запроса — отказ (до маршрутов). */
    function clientGate(req, res, next) {
        const p = req.path.toLowerCase();
        if (p.indexOf('/api/') !== 0 && p.indexOf('/hls') !== 0) return next();
        const ids = [req.query && req.query.clientId, req.body && req.body.clientId];
        for (const id of ids) {
            if (id === undefined || id === null || id === '') continue;
            if (typeof id !== 'string') return res.status(400).json({ success: false, error: 'Некорректный clientId' });
            if (!isValidKey(id)) continue;
            // Вход и регистрация проходят всегда: можно ли слить данные этого
            // устройства, решает canUseClient в routes/accounts.js
            if (p.indexOf('/api/account/') !== 0 && !canUseClient(req, id)) {
                return res.status(403).json({ success: false, error: 'Нужен вход в этот аккаунт', code: 'foreign_client' });
            }
            if (!knownId(req, id)) {
                return res.status(429).json({ success: false, error: 'Слишком много запросов. Попробуйте позже.', code: 'too_many' });
            }
        }
        next();
    }

    async function resolveTarget(url) {
        let u;
        try { u = new URL(String(url)); } catch (e) { throw new GuardError('Некорректный URL', 400, 'bad_url'); }
        if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new GuardError('Некорректный URL', 400, 'bad_url');
        const host = stripV4Mapped(u.hostname);
        let ips = [host];
        if (!net.isIP(host)) {
            try {
                ips = (await dns.lookup(host, { all: true })).map((r) => r.address);
            } catch (e) {
                throw new GuardError('Адрес не найден', 400, 'bad_url');
            }
        }
        return { url: u, ips };
    }

    // Адреса TorrServer, сохранённые из дома или администратором
    let savedOrigins = { at: 0, set: new Set() };
    function trustedTorrServers() {
        if (Date.now() - savedOrigins.at > 30 * 1000) {
            const set = new Set();
            for (const c of Object.values(clients().getAllClients())) {
                const ts = c && c.torrentServer;
                if (!ts || !ts.url || ts.external) continue;
                try { set.add(new URL(ts.url).origin); } catch (e) { }
            }
            savedOrigins = { at: Date.now(), set };
        }
        return savedOrigins.set;
    }

    function isPrivileged(req) {
        const s = access().session(req);
        return isHome(req) || !!(s && s.role === 'admin');
    }

    /** Адрес, по которому серверу можно сходить ради этого запроса; иначе GuardError. */
    async function checkUpstream(req, url) {
        const { url: u, ips } = await resolveTarget(url);
        if (ips.some(isForbiddenTarget)) throw new GuardError('Адрес запрещён', 403, 'forbidden_target');
        if (!ips.some(isInternalTarget) || isPrivileged(req) || trustedTorrServers().has(u.origin)) return u.href;
        throw new GuardError('Адрес домашней сети: сохраните TorrServer из дома или под администратором', 403, 'forbidden_target');
    }

    return {
        addressOf, rateLimit, isHome, isPrivileged, canUseClient, clientGate, checkUpstream,
        forgetTorrServers() { savedOrigins.at = 0; }
    };
}

module.exports = { createGuardService, corsOptions, securityHeaders, isTrustedOrigin, isTrustedHost, GuardError };
