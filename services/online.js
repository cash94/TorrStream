const { clientAddress } = require('../lib/net-address.js');

/**
 * Кто сейчас обращается к API (экран «Онлайн» в админке).
 *
 * Только в памяти: устройство — это адрес и браузер, а если оно называет свой
 * clientId, то ещё и он. Запросы того же устройства без clientId считаются
 * ему же, иначе один телевизор был бы виден дважды.
 */
const MINUTE = 60 * 1000;
const WINDOW_MIN = 5;
const TIMELINE_MIN = 60;
const MAX_DEVICES = 3000;
const DENIED = [401, 403, 429];

function createOnlineService(ctx) {
    const devices = new Map();   // ключ → устройство
    const latest = new Map();    // адрес и браузер → ключ последнего устройства
    let timeline = [];           // { m, requests, clients }

    const plain = (s) => (s ? String(s).replace(/[<>"'`&]/g, '') : s);
    const minute = (t) => Math.floor(t / MINUTE);

    function prune(now) {
        for (const [key, d] of devices) if (now - d.lastSeen > WINDOW_MIN * MINUTE) devices.delete(key);
        // Поток выдуманных адресов и браузеров память не займёт
        if (devices.size >= MAX_DEVICES) {
            [...devices].sort((a, b) => a[1].lastSeen - b[1].lastSeen)
                .slice(0, devices.size - MAX_DEVICES * 0.9).forEach(([key]) => devices.delete(key));
        }
        for (const [base, key] of latest) if (!devices.has(key)) latest.delete(base);
    }

    function record({ ip, userAgent, clientId, login, path, status }, now = Date.now()) {
        const m = minute(now), denied = DENIED.includes(status);
        const base = ip + '|' + userAgent;
        // Чужой clientId в отклонённом запросе устройство не называет
        const id = denied ? null : clientId;
        let key = id ? base + '|' + id : latest.get(base) || base;
        let d = devices.get(key);
        if (!d && id && devices.has(base)) { d = devices.get(base); devices.delete(base); devices.set(key, d); }
        if (!d) {
            if (devices.size >= MAX_DEVICES) prune(now);
            d = { ip, userAgent, clientId: null, login: null, marks: [], minute: 0 };
            devices.set(key, d);
        }
        latest.set(base, key);
        if (id) d.clientId = id;
        if (login) d.login = login;
        d.lastSeen = now;
        d.path = path;
        let mark = d.marks[d.marks.length - 1];
        if (!mark || mark.m !== m) {
            d.marks = d.marks.filter((x) => x.m >= m - WINDOW_MIN);
            d.marks.push(mark = { m, requests: 0, denied: 0 });
        }
        mark.requests++;
        if (denied) mark.denied++;

        let t = timeline[timeline.length - 1];
        if (!t || t.m !== m) {
            timeline = timeline.filter((x) => x.m > m - TIMELINE_MIN);
            timeline.push(t = { m, requests: 0, clients: 0 });
        }
        t.requests++;
        if (!denied && d.minute !== m) { d.minute = m; t.clients++; }
    }

    function middleware(req, res, next) {
        const path = req.path;
        const p = path.toLowerCase();
        // server/streams опрашивает приложение-сервер на самом устройстве
        if (p.indexOf('/api/') !== 0 || p === '/api/server/streams') return next();
        const given = (req.query && req.query.clientId) || (req.body && req.body.clientId);
        res.once('close', () => {
            const s = ctx.services.access.session(req);
            // Сама админка — не клиент
            if (req.headers['x-torrstream-admin'] && s && s.role === 'admin') return;
            record({
                ip: clientAddress(req).ip || 'unknown',
                userAgent: String(req.headers['user-agent'] || 'unknown').slice(0, 200),
                clientId: given && given === req.clientId ? given : null,
                login: s ? s.login : null, path: path.slice(0, 120), status: res.statusCode
            });
        });
        next();
    }

    function state(now = Date.now()) {
        prune(now);
        const from = minute(now) - WINDOW_MIN;
        const list = [...devices.values()].map((d) => {
            const marks = d.marks.filter((x) => x.m >= from);
            const sum = (k) => marks.reduce((n, x) => n + x[k], 0);
            return {
                clientId: d.clientId, login: d.login, ip: plain(d.ip), userAgent: plain(d.userAgent), lastSeen: d.lastSeen,
                path: plain(d.path), requests: sum('requests'), denied: sum('denied')
            };
        }).sort((a, b) => b.lastSeen - a.lastSeen);
        const last = minute(now), byMinute = new Map(timeline.map((t) => [t.m, t]));
        return {
            windowMinutes: WINDOW_MIN,
            // Кому во всём отказали, тот не онлайн, а стучится
            online: list.filter((d) => d.requests > d.denied).length,
            refused: list.filter((d) => d.requests <= d.denied).length,
            requests: list.reduce((n, d) => n + d.requests, 0),
            timeline: Array.from({ length: TIMELINE_MIN }, (_, i) => {
                const m = last - TIMELINE_MIN + 1 + i, t = byMinute.get(m);
                return { at: m * MINUTE, clients: t ? t.clients : 0, requests: t ? t.requests : 0 };
            }),
            clients: list
        };
    }

    return { middleware, record, state };
}

module.exports = { createOnlineService };
