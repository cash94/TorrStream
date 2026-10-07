/**
 * Учётные записи: логин и пароль, общие на все устройства человека история,
 * таймкоды, выбор дорожек и настройки TorrServer.
 *
 * Как устроено. Данные по-прежнему лежат по client_id, а у учётки есть свой
 * идентификатор данных data_id. Устройство после входа работает под ним как
 * под своим clientId — тот же приём, что у синхронизации по коду, только
 * постоянный. Поэтому ни одна из таблиц данных и ни один маршрут не меняются,
 * а нативная часть Android (каналы, «Продолжить просмотр», плеер) подхватывает
 * учётку сама: она читает clientId из localStorage страницы.
 *
 * При регистрации и входе данные устройства вливаются в учётку (побеждает
 * более свежая запись), а сами остаются под прежним clientId устройства — после
 * выхода оно к ним и возвращается.
 *
 * Пароль хранится только хешем (scrypt с солью). Показать забытый пароль
 * нельзя, поэтому код восстановления даёт задать новый. На устройстве лежит не
 * пароль, а токен сессии; в БД — его sha256.
 *
 * Роли (v5): 'admin' — админка /potate и управление доступом, 'user' — сам
 * TorrStream. Первого администратора создают в админке (adminSetup); когда
 * включён вход по паролю (services/access.js), регистрироваться самим нельзя —
 * учётные записи заводит администратор.
 */

const crypto = require('crypto');

const LOGIN_RE = /^[A-Za-z0-9]{3,32}$/;
const PASSWORD_MIN = 6;
const PASSWORD_MAX = 128;

// Код восстановления: 8 знаков без похожих друг на друга (0/O, 1/I),
// 32 символа = 5 бит на знак, 2^40 вариантов. Показывается как XXXX-XXXX.
const RECOVERY_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const RECOVERY_LEN = 8;

const ROLES = ['admin', 'user'];

// scrypt: N=2^14 — ~50 мс на вход на обычном процессоре; память ~16 МБ.
const SCRYPT = { N: 16384, r: 8, p: 1, keyLen: 64 };

// Попытки входа/восстановления — с одного IP за окно; регистрации — отдельно.
const ATTEMPT_WINDOW_MS = 10 * 60 * 1000;
const ATTEMPT_LIMIT = 10;
const REGISTER_WINDOW_MS = 60 * 60 * 1000;
const REGISTER_LIMIT = 5;

// last_seen сессии двигаем не чаще раза в час — проверка /me идёт на каждом
// старте приложения, писать БД на каждый не нужно.
const SESSION_TOUCH_MS = 60 * 60 * 1000;

function sha256(text) {
    return crypto.createHash('sha256').update(text).digest('hex');
}

function scryptAsync(password, salt) {
    return new Promise((resolve, reject) => {
        crypto.scrypt(password, salt, SCRYPT.keyLen, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p }, (err, key) => {
            if (err) reject(err); else resolve(key);
        });
    });
}

/** Строка вида scrypt$N$r$p$соль$хеш — параметры хранятся рядом, чтобы их можно было поднять позже. */
async function hashPassword(password) {
    const salt = crypto.randomBytes(16);
    const key = await scryptAsync(password, salt);
    return ['scrypt', SCRYPT.N, SCRYPT.r, SCRYPT.p, salt.toString('hex'), key.toString('hex')].join('$');
}

async function verifyPassword(password, stored) {
    const parts = String(stored || '').split('$');
    if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
    const [, N, r, p, saltHex, keyHex] = parts;
    const expected = Buffer.from(keyHex, 'hex');
    const key = await new Promise((resolve, reject) => {
        crypto.scrypt(password, Buffer.from(saltHex, 'hex'), expected.length,
            { N: Number(N), r: Number(r), p: Number(p) },
            (err, k) => { if (err) reject(err); else resolve(k); });
    });
    return key.length === expected.length && crypto.timingSafeEqual(key, expected);
}

function generateRecoveryCode() {
    const bytes = crypto.randomBytes(RECOVERY_LEN);
    let code = '';
    for (let i = 0; i < RECOVERY_LEN; i++) code += RECOVERY_ALPHABET[bytes[i] % RECOVERY_ALPHABET.length];
    return code.slice(0, 4) + '-' + code.slice(4);
}

/** Код как его ввели — с дефисом или без, в любом регистре, с пробелами. */
function normalizeRecoveryCode(code) {
    return String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function createAttemptLimiter(windowMs, limit) {
    const hits = new Map();
    return {
        /** true — можно; false — исчерпан лимит. Каждая проверка считается попыткой. */
        take(key) {
            const now = Date.now();
            let h = hits.get(key);
            if (!h || now > h.resetAt) {
                h = { count: 0, resetAt: now + windowMs };
                hits.set(key, h);
            }
            h.count++;
            return h.count <= limit;
        },
        retryAfterSec(key) {
            const h = hits.get(key);
            return h ? Math.max(1, Math.ceil((h.resetAt - Date.now()) / 1000)) : 0;
        },
        purge() {
            const now = Date.now();
            for (const [k, h] of hits) if (now > h.resetAt) hits.delete(k);
        }
    };
}

class AccountError extends Error {
    constructor(code, message, status) {
        super(message);
        this.code = code;
        this.status = status || 400;
    }
}

function createAccountsService(ctx) {
    const { repos } = ctx;
    const attempts = createAttemptLimiter(ATTEMPT_WINDOW_MS, ATTEMPT_LIMIT);
    const registrations = createAttemptLimiter(REGISTER_WINDOW_MS, REGISTER_LIMIT);
    const purgeInterval = setInterval(() => { attempts.purge(); registrations.purge(); }, ATTEMPT_WINDOW_MS);

    function checkLimit(limiter, ip) {
        if (!limiter.take(ip)) {
            const err = new AccountError('too_many', 'Слишком много попыток. Попробуйте позже.', 429);
            err.retryAfter = limiter.retryAfterSec(ip);
            throw err;
        }
    }

    function validateLogin(login) {
        if (!LOGIN_RE.test(String(login || ''))) {
            throw new AccountError('bad_login', 'Логин: от 3 до 32 латинских букв и цифр');
        }
    }

    function validatePassword(password) {
        const p = String(password || '');
        if (p.length < PASSWORD_MIN || p.length > PASSWORD_MAX) {
            throw new AccountError('bad_password', `Пароль: от ${PASSWORD_MIN} до ${PASSWORD_MAX} символов`);
        }
    }

    /**
     * Настройки TorrServer переезжают в учётку, только если у неё своих нет:
     * учётка — общая, и чужое устройство не должно молча перезаписать адрес.
     */
    function adoptTorrentServer(fromId, toId) {
        const clients = ctx.services.clients;
        if (!clients || !fromId || fromId === toId) return;
        const from = clients.getClientFromCache(fromId);
        if (!from || !from.torrentServer || !from.torrentServer.url) return;
        const to = clients.getClientFromCache(toId) || { firstSeen: Date.now() };
        if (to.torrentServer && to.torrentServer.url) return;
        to.torrentServer = Object.assign({}, from.torrentServer);
        to.lastSeen = Date.now();
        clients.saveClientToCache(toId, to);
    }

    /** Данные устройства — в учётку. Ошибка слияния вход не срывает. */
    function bringDeviceData(deviceId, dataId) {
        if (!deviceId || deviceId === dataId) return;
        try {
            repos.accountData.merge(deviceId, dataId);
            adoptTorrentServer(deviceId, dataId);
        } catch (e) {
            console.error('[accounts] Слияние данных устройства не удалось:', e.message);
        }
    }

    function openSession(user, userAgent) {
        const token = crypto.randomBytes(32).toString('hex');
        repos.sessions.create(sha256(token), user.user_id, userAgent ? String(userAgent).slice(0, 200) : null);
        repos.users.touchLogin(user.user_id);
        return token;
    }

    /** Новая учётка: { user, recoveryCode }. Логин и пароль уже проверены. */
    async function createUserRecord(login, password, role) {
        const loginLc = login.toLowerCase();
        if (repos.users.byLogin(loginLc)) {
            throw new AccountError('login_taken', 'Этот логин уже занят', 409);
        }

        const passwordHash = await hashPassword(password);
        // Свой идентификатор данных, а не clientId устройства: иначе две
        // учётки, заведённые с одного устройства, делили бы одни данные
        const dataId = 'u' + crypto.randomBytes(16).toString('hex');

        // Код восстановления уникален (UNIQUE); совпадение при 2^40 вариантов
        // практически невозможно, но на всякий случай — пара повторов
        let recoveryCode = null;
        let userId = null;
        for (let i = 0; i < 3 && userId === null; i++) {
            recoveryCode = generateRecoveryCode();
            userId = repos.users.create({
                login, loginLc, passwordHash,
                recoveryHash: sha256(normalizeRecoveryCode(recoveryCode)),
                dataId, role: role || 'user'
            });
            // null — UNIQUE: либо логин заняли за время хеширования, либо код
            if (userId === null && repos.users.byLogin(loginLc)) {
                throw new AccountError('login_taken', 'Этот логин уже занят', 409);
            }
        }
        if (userId === null) throw new AccountError('internal', 'Не удалось создать учётную запись', 500);
        return { user: repos.users.byId(userId), recoveryCode };
    }

    /** Включён вход по паролю — регистрироваться самим нельзя. */
    function registrationOpen() {
        const access = ctx.services.access;
        return !(access && access.settings().authEnabled);
    }

    async function register({ login, password, clientId, ip, userAgent }) {
        if (!registrationOpen()) {
            throw new AccountError('registration_closed', 'Регистрация закрыта: учётные записи создаёт администратор', 403);
        }
        validateLogin(login);
        validatePassword(password);
        checkLimit(registrations, ip);
        const { user, recoveryCode } = await createUserRecord(login, password, 'user');
        const dataId = user.data_id;
        bringDeviceData(clientId, dataId);
        const token = openSession(user, userAgent);
        console.log(`👤 Зарегистрирован пользователь ${login}`);
        return { token, login: user.login, dataId, recoveryCode };
    }

    async function login({ login, password, clientId, ip, userAgent }) {
        checkLimit(attempts, ip);
        const user = LOGIN_RE.test(String(login || '')) ? repos.users.byLogin(login.toLowerCase()) : null;
        // Одинаковый ответ на «нет логина» и «не тот пароль» — по ответу не
        // перебрать, какие логины существуют. Хеш считаем и для несуществующего
        // логина, чтобы время ответа это тоже не выдавало.
        const ok = user
            ? await verifyPassword(String(password || ''), user.password_hash)
            : (await hashPassword(String(password || '')), false);
        if (!ok) throw new AccountError('bad_credentials', 'Неверный логин или пароль', 401);

        bringDeviceData(clientId, user.data_id);
        const token = openSession(user, userAgent);
        return { token, login: user.login, dataId: user.data_id, role: user.role || 'user' };
    }

    /**
     * Проверка токена: при старте приложения и на каждом защищённом запросе
     * (services/access.js). null — сессии нет (вышли, сменили пароль, удалили).
     */
    function me(token) {
        if (!token || !/^[a-f0-9]{64}$/i.test(String(token))) return null;
        const hash = sha256(String(token));
        const s = repos.sessions.get(hash);
        if (!s) return null;
        if (!s.lastSeen || Date.now() - s.lastSeen > SESSION_TOUCH_MS) repos.sessions.touch(hash);
        return { userId: s.userId, login: s.login, dataId: s.dataId, role: s.role };
    }

    // ------------------------------------------------------------ админка

    function hasAdmin() {
        return repos.users.countAdmins() > 0;
    }

    /**
     * Первый администратор. Только пока администратора нет; не с самого
     * сервера и не из домашней сети — ещё и по коду из журнала сервера
     * (services/access.js): иначе на открытом сервере его мог бы занять
     * первый, кто откроет /potate.
     */
    async function adminSetup({ login, password, ip, userAgent }) {
        if (hasAdmin()) throw new AccountError('admin_exists', 'Администратор уже создан — войдите', 409);
        validateLogin(login);
        validatePassword(password);
        checkLimit(attempts, ip);
        const { user, recoveryCode } = await createUserRecord(login, password, 'admin');
        const token = openSession(user, userAgent);
        console.log(`👑 Создан администратор ${user.login}`);
        return { token, login: user.login, role: 'admin', dataId: user.data_id, recoveryCode };
    }

    function listUsers() {
        return { users: repos.users.list() };
    }

    function checkRole(role) {
        if (ROLES.indexOf(role) === -1) throw new AccountError('bad_role', 'Роль: admin или user');
    }

    async function adminCreateUser({ login, password, role }) {
        validateLogin(login);
        validatePassword(password);
        checkRole(role || 'user');
        const { user, recoveryCode } = await createUserRecord(login, password, role || 'user');
        console.log(`👤 Администратор создал пользователя ${user.login} (${user.role})`);
        return { userId: user.user_id, login: user.login, role: user.role, recoveryCode };
    }

    /** Роль и/или новый пароль. Последнего администратора понизить нельзя. */
    async function adminUpdateUser(userId, { role, password }) {
        const user = repos.users.byId(userId);
        if (!user) throw new AccountError('not_found', 'Пользователь не найден', 404);
        if (role !== undefined) {
            checkRole(role);
            if (user.role === 'admin' && role !== 'admin' && repos.users.countAdmins() <= 1) {
                throw new AccountError('last_admin', 'Это единственный администратор — его роль не изменить', 409);
            }
            repos.users.setRole(userId, role);
        }
        if (password !== undefined) {
            validatePassword(password);
            repos.users.setPassword(userId, await hashPassword(password));
            // Новый пароль — старые входы этого пользователя закрываются
            repos.sessions.deleteByUser(userId);
        }
        return { userId, login: user.login, role: role !== undefined ? role : user.role };
    }

    function adminDeleteUser(userId, actingUserId) {
        const user = repos.users.byId(userId);
        if (!user) throw new AccountError('not_found', 'Пользователь не найден', 404);
        if (userId === actingUserId) throw new AccountError('self_delete', 'Нельзя удалить самого себя', 409);
        if (user.role === 'admin' && repos.users.countAdmins() <= 1) {
            throw new AccountError('last_admin', 'Это единственный администратор — его нельзя удалить', 409);
        }
        repos.users.delete(userId);
        console.log(`🗑️ Удалён пользователь ${user.login}`);
        return { userId };
    }

    function logout(token) {
        if (!token) return false;
        return repos.sessions.delete(sha256(String(token)));
    }

    /** Шаг 1 восстановления: код верный — показываем, чей он. */
    function recoverCheck({ code, ip }) {
        checkLimit(attempts, ip);
        const norm = normalizeRecoveryCode(code);
        const user = norm.length === RECOVERY_LEN ? repos.users.byRecovery(sha256(norm)) : null;
        if (!user) throw new AccountError('bad_code', 'Неверный код восстановления', 404);
        return { login: user.login };
    }

    /**
     * Шаг 2: новый пароль. Все прежние сессии учётки закрываются — если
     * пароль восстанавливают, старым устройствам доверять больше не стоит.
     * Устройство, на котором восстанавливали, сразу входит.
     */
    async function recoverReset({ code, password, clientId, ip, userAgent }) {
        validatePassword(password);
        checkLimit(attempts, ip);
        const norm = normalizeRecoveryCode(code);
        const user = norm.length === RECOVERY_LEN ? repos.users.byRecovery(sha256(norm)) : null;
        if (!user) throw new AccountError('bad_code', 'Неверный код восстановления', 404);

        repos.users.setPassword(user.user_id, await hashPassword(password));
        repos.sessions.deleteByUser(user.user_id);
        bringDeviceData(clientId, user.data_id);
        const token = openSession(user, userAgent);
        console.log(`🔑 Пароль восстановлен: ${user.login}`);
        return { token, login: user.login, dataId: user.data_id };
    }

    return {
        register,
        login,
        me,
        logout,
        recoverCheck,
        recoverReset,
        registrationOpen,
        hasAdmin,
        adminSetup,
        listUsers,
        adminCreateUser,
        adminUpdateUser,
        adminDeleteUser,
        stop() { clearInterval(purgeInterval); }
    };
}

module.exports = {
    createAccountsService,
    AccountError,
    // для тестов
    _internals: { hashPassword, verifyPassword, generateRecoveryCode, normalizeRecoveryCode }
};
