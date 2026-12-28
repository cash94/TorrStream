/** Регресс дыр, найденных в 1.0.74: каждая должна оставаться закрытой. */
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const crypto = require('crypto');
const { startServer } = require('./helpers.js');

const WAN = '203.0.113.9', LAN = '192.168.1.50';
const bearer = (token, extra) => Object.assign({ Authorization: 'Bearer ' + token }, extra);
const TS = { url: 'http://10.0.0.5:8090', authEnabled: true, login: 'ts', password: 'TESTPASS' };

test('безопасность API', async (t) => {
    const s = await startServer();
    const { rq } = s;
    const seen = [];
    const sink = http.createServer((q, r) => { seen.push(q.headers.authorization || null); r.end('secret'); }).listen(0, '127.0.0.1');
    await new Promise((r) => sink.on('listening', r));
    const sinkUrl = 'http://127.0.0.1:' + sink.address().port;
    t.after(async () => { sink.close(); await s.stop(); });
    let admin, bob;

    await t.test('код первого администратора не подобрать', async () => {
        const codes = [];
        for (let i = 0; i < 14; i++) codes.push((await rq('POST', '/api/admin/setup', { from: '198.51.100.1', body: { login: 'evil', password: 'secret12', code: 'AAAAAAA' + (i % 10) } })).status);
        assert.deepEqual(codes.slice(0, 10), Array(10).fill(403));
        assert.deepEqual(codes.slice(10), Array(4).fill(429));
    });

    await t.test('чужая страница и чужой домен не создают администратора из дома', async () => {
        const body = { login: 'evil', password: 'secret12' };
        for (const headers of [{ Origin: 'https://evil.example' }, { Origin: 'null' }]) {
            assert.equal((await rq('POST', '/api/admin/setup', { from: LAN, headers, body })).status, 403);
        }
        const direct = await rq('POST', '/api/admin/setup', { headers: { Host: 'evil.example' }, body });
        assert.equal(direct.status, 403);
    });

    await t.test('CORS: чужому сайту дома не отвечаем, своим — да', async () => {
        const pre = (from, Origin, ua) => rq('OPTIONS', '/api/history', { from, headers: Object.assign({ Origin, 'Access-Control-Request-Method': 'GET', 'Access-Control-Request-Headers': 'authorization' }, ua ? { 'User-Agent': ua } : {}) });
        assert.equal((await pre(LAN, 'https://evil.example')).headers['access-control-allow-origin'], undefined);
        assert.equal((await pre(LAN, 'null')).headers['access-control-allow-origin'], undefined);
        const wan = await pre(WAN, 'https://evil.example');
        assert.equal(wan.headers['access-control-allow-origin'], '*');
        assert.equal(wan.headers['access-control-allow-credentials'], undefined);
        const tizen = await pre(LAN, 'null', 'Mozilla/5.0 (SMART-TV; Linux; Tizen 5.5)');
        assert.equal(tizen.headers['access-control-allow-origin'], 'null');
        const mirror = await pre(LAN, 'https://cash94.github.io');
        assert.equal(mirror.headers['access-control-allow-credentials'], 'true');
        const msx = await rq('GET', '/msx/start.json', { from: LAN, headers: { Origin: 'http://msx.benzac.de' } });
        assert.equal(msx.headers['access-control-allow-origin'], '*');
    });

    await t.test('первый администратор из дома — без кода', async () => {
        const r = await rq('POST', '/api/admin/setup', { from: LAN, body: { login: 'boss', password: 'secret12' } });
        assert.equal(r.status, 200, r.text);
        admin = r.json.token;
    });

    await t.test('данные учётки — только с её входом', async () => {
        const reg = await rq('POST', '/api/account/register', { from: LAN, body: { login: 'victim', password: 'secret12' } });
        const { token, dataId } = reg.json;
        const q = '?clientId=' + dataId;
        assert.equal((await rq('POST', '/api/client/config', { from: LAN, headers: bearer(token), body: Object.assign({ clientId: dataId }, TS) })).status, 200);
        assert.equal((await rq('POST', '/api/history/add' + q, { from: LAN, headers: bearer(token), body: { tmdbId: 603, title: 'Matrix', mediaType: 'movie' } })).status, 200);
        // хозяин — по токену и по cookie
        assert.equal((await rq('GET', '/api/client/config' + q, { from: WAN, headers: bearer(token) })).json.config.password, 'TESTPASS');
        assert.equal((await rq('GET', '/api/client/config' + q, { from: WAN, headers: { Cookie: 'ts_auth=' + token } })).json.config.password, 'TESTPASS');
        // администратор
        assert.equal((await rq('GET', '/api/client/config' + q, { headers: bearer(admin) })).status, 200);
        // посторонний: без входа, с чужим входом, из дома, через тело
        const other = (await rq('POST', '/api/account/register', { from: LAN, body: { login: 'other', password: 'secret12' } })).json;
        for (const opts of [{ from: WAN }, { from: LAN }, { from: WAN, headers: bearer(other.token) }]) {
            for (const p of ['/api/client/config', '/API/client/config', '/api/history', '/api/timecode/list']) {
                assert.equal((await rq('GET', p + q, opts)).status, 403, p);
            }
        }
        assert.equal((await rq('POST', '/api/timecode/save?clientId=' + other.dataId, { from: WAN, headers: bearer(other.token), body: { clientId: dataId, hash: 'h', fileId: '1', timecode: 5 } })).status, 403);
        assert.equal((await rq('POST', '/api/sync/create', { from: WAN, body: { code: '7777', clientId: dataId } })).status, 403);
        // регистрация с чужим clientId ничего не уносит
        const thief = (await rq('POST', '/api/account/register', { from: WAN, body: { login: 'mallory', password: 'secret12', clientId: dataId } })).json;
        assert.ok(thief.token);
        assert.equal((await rq('GET', '/api/history?clientId=' + thief.dataId, { headers: bearer(thief.token) })).json.total, 0);
        assert.equal((await rq('GET', '/api/client/config?clientId=' + thief.dataId, { headers: bearer(thief.token) })).json.hasSavedConfig, false);
    });

    await t.test('устройство без учётки работает, при регистрации данные переезжают', async () => {
        const cfg = await rq('GET', '/api/client/config', { from: '198.51.100.20', headers: { 'User-Agent': 'TV' } });
        const id = cfg.json.clientId;
        assert.match(id, /^d[0-9a-f]{32}$/);
        await rq('POST', '/api/client/config', { from: '198.51.100.20', body: Object.assign({ clientId: id }, TS, { url: 'http://ts.example:8090' }) });
        await rq('POST', '/api/history/add?clientId=' + id, { from: '198.51.100.20', body: { tmdbId: 1, title: 'A', mediaType: 'movie' } });
        assert.equal((await rq('GET', '/api/client/config?clientId=' + id, { from: '198.51.100.20' })).json.config.password, 'TESTPASS');
        const r = (await rq('POST', '/api/account/register', { from: '198.51.100.20', body: { login: 'tvowner', password: 'secret12', clientId: id } })).json;
        assert.equal((await rq('GET', '/api/history?clientId=' + r.dataId, { headers: bearer(r.token) })).json.total, 1);
        assert.equal((await rq('GET', '/api/client/config?clientId=' + r.dataId, { headers: bearer(r.token) })).json.config.password, 'TESTPASS');
    });

    await t.test('clientId не вычислить по IP и браузеру, перебор упирается в лимит', async () => {
        const ua = 'SomeTV/1.0', lang = 'ru-RU';
        const mine = (await rq('GET', '/api/client/config', { from: '192.168.1.77', headers: { 'User-Agent': ua, 'Accept-Language': lang } })).json.clientId;
        const guess = crypto.createHash('md5').update(`192.168.1.77-${ua}-${lang}`).digest('hex');
        assert.notEqual(mine, guess);
        const again = (await rq('GET', '/api/client/config', { from: '192.168.1.77', headers: { 'User-Agent': ua, 'Accept-Language': lang } })).json.clientId;
        assert.equal(again, mine);
        const codes = [];
        for (let i = 0; i < 70; i++) codes.push((await rq('GET', '/api/client/config?clientId=' + crypto.randomBytes(16).toString('hex'), { from: '198.51.100.30' })).status);
        assert.equal(codes.filter((c) => c === 200).length, 60);
        assert.equal(codes.filter((c) => c === 429).length, 10);
    });

    await t.test('код синхронизации: работает, но не перебирается', async () => {
        await rq('POST', '/api/client/config', { from: LAN, body: Object.assign({ clientId: 'devicesync1' }, TS) });
        await rq('POST', '/api/sync/create', { from: LAN, body: { code: '4321', clientId: 'devicesync1' } });
        const codes = [];
        for (let i = 0; i < 14; i++) codes.push((await rq('POST', '/api/sync/verify', { from: '198.51.100.40', body: { code: String(1000 + i) } })).status);
        assert.deepEqual(codes.slice(10), Array(4).fill(429));
        const ok = await rq('POST', '/api/sync/verify', { from: '198.51.100.41', body: { code: '4321' } });
        assert.equal(ok.json.clientId, 'devicesync1');
    });

    await t.test('вход: лимит не обойти подменой X-Forwarded-For', async () => {
        const codes = [];
        for (let i = 0; i < 14; i++) codes.push((await rq('POST', '/api/account/login', { from: `10.9.8.${i}, 198.51.100.7`, body: { login: 'boss', password: 'wrong' + i } })).status);
        assert.deepEqual(codes, [...Array(10).fill(401), ...Array(4).fill(429)]);
        // удачные входы лимит не тратят
        for (let i = 0; i < 12; i++) assert.equal((await rq('POST', '/api/account/login', { from: '198.51.100.8', body: { login: 'boss', password: 'secret12' } })).status, 200);
    });

    await t.test('внутренние адреса закрыты запросам снаружи, вход никому не пересылается', async () => {
        const measure = (url, o) => rq('GET', '/api/speedtest/measure-torrserver?url=' + encodeURIComponent(url), o);
        assert.equal((await measure(sinkUrl, { from: WAN })).status, 403);
        assert.equal((await measure('http://[::ffff:127.0.0.1]:' + sink.address().port, { from: WAN })).status, 403);
        assert.equal((await measure('http://169.254.169.254/latest', { headers: bearer(admin) })).status, 403);
        assert.equal((await measure('file:///etc/passwd', { from: LAN })).status, 400);
        assert.equal(seen.length, 0);
        assert.equal((await rq('GET', '/hls/stream?url=' + encodeURIComponent(sinkUrl + '/x.mkv'), { from: WAN })).status, 403);
        assert.equal((await rq('GET', '/video-info?url=' + encodeURIComponent(sinkUrl + '/x.mkv'), { from: WAN })).status, 403);
        // сохранить внутренний адрес снаружи можно, но серверу он ничего не открывает
        await rq('POST', '/api/client/config', { from: WAN, body: { clientId: 'wanclient1', url: sinkUrl } });
        assert.equal((await measure(sinkUrl, { from: WAN })).status, 403);
        assert.equal((await rq('GET', '/api/file/info?hash=abc&fileId=1&clientId=wanclient1', { from: WAN })).status, 403);
        assert.equal(seen.length, 0);
        // дома — работает, но без токена TorrStream
        const home = await measure(sinkUrl, { from: LAN, headers: bearer(admin) });
        assert.equal(home.json.bytesReceived, 6);
        assert.deepEqual(seen, [null]);
        // адрес, сохранённый из дома, доступен и снаружи
        await rq('POST', '/api/client/config', { from: LAN, body: { clientId: 'homeclient1', url: sinkUrl } });
        assert.equal((await measure(sinkUrl, { from: WAN })).status, 200);
    });

    await t.test('тяжёлые и битые запросы', async () => {
        const ids = Array.from({ length: 100000 }, (_, i) => i + 1);
        const t0 = Date.now();
        const big = rq('POST', '/api/timecode/batch', { from: LAN, body: { hash: 'h', fileIds: ids, clientId: 'x1' } });
        await big;
        assert.ok(Date.now() - t0 < 1000, 'пакет таймкодов: ' + (Date.now() - t0) + ' мс');
        assert.equal((await rq('GET', '/api/history', { from: LAN, headers: { Cookie: 'x=%E0%A4%A; ts_auth=%E0%A4%A' } })).status, 200);
        assert.equal((await rq('GET', '/api/catalog/constructor')).status, 404);
        assert.equal((await rq('POST', '/api/catalog/constructor/update')).status, 404);
        assert.equal((await rq('GET', '/api/history?clientId=a&clientId=b', { from: LAN })).status, 400);
        assert.equal((await rq('GET', '/hls/stream?url=%25E0%25A4', { from: LAN })).status, 400);
    });

    await t.test('разметка не попадает в список клиентов', async () => {
        await rq('GET', '/api/history', { from: '<img src=x onerror=alert(1)>', headers: { 'User-Agent': '<script>alert(1)</script>' } });
        const r = await rq('GET', '/api/clients', { headers: bearer(admin) });
        assert.equal(r.status, 200);
        assert.doesNotMatch(r.text, /<(img|script)/);
        assert.equal((await rq('POST', '/api/client/config', { from: LAN, body: { clientId: 'xssclient', url: 'http://a/<img src=x>' } })).status, 400);
    });

    await t.test('модули: имя, https и папка', async () => {
        const install = (name, url) => rq('POST', '/api/modules/install', { headers: bearer(admin), body: { name, url } });
        assert.match((await install('../escaped', 'https://example.com/m.js')).json.error, /имя/);
        assert.match((await install('good', sinkUrl + '/m.js')).json.error, /https/);
        assert.equal((await rq('DELETE', '/api/modules/..%2Fhls', { headers: bearer(admin) })).status, 500);
        assert.ok(require('fs').existsSync(require('path').join(s.home, 'hls')));
    });

    await t.test('заголовки', async () => {
        const r = await rq('GET', '/api/version');
        assert.equal(r.headers['x-content-type-options'], 'nosniff');
        assert.equal(r.headers['x-powered-by'], undefined);
        const p = await rq('GET', '/potate');
        assert.equal(p.headers['x-frame-options'], 'DENY');
        assert.match(p.headers['content-security-policy'], /script-src 'self';.*frame-ancestors 'none'/);
        assert.doesNotMatch(p.headers['content-security-policy'], /unsafe/);
        assert.doesNotMatch(p.text, /<script>|\son\w+=|style=/);
        assert.doesNotMatch((await rq('GET', '/potate/app.js')).text, /innerHTML|insertAdjacentHTML|document\.write|eval\(/);
    });

    await t.test('вход включён: регистр пути не обходит проверку', async () => {
        assert.equal((await rq('POST', '/api/admin/settings', { headers: bearer(admin), body: { authEnabled: true, allowLan: true } })).status, 200);
        for (const p of ['/api/history', '/API/history', '/Api/client/config', '/HLS/stream?url=x', '/VIDEO-INFO?url=x', '/Status', '/api/HISTORY/']) {
            assert.equal((await rq('GET', p, { from: WAN })).status, 401, p);
        }
        // домашний адрес за своим прокси, но пришёл снаружи
        assert.equal((await rq('GET', '/api/history', { from: WAN + ', 172.18.0.1' })).status, 401);
        assert.equal((await rq('GET', '/api/history', { from: LAN })).status, 200);
        assert.equal((await rq('GET', '/api/history', { from: LAN, headers: { Origin: 'https://evil.example' } })).status, 401);
        assert.equal((await rq('GET', '/api/version', { from: WAN })).status, 200);
        await rq('POST', '/api/admin/users', { headers: bearer(admin), body: { login: 'bob', password: 'secret12' } });
        bob = (await rq('POST', '/api/account/login', { from: WAN, body: { login: 'bob', password: 'secret12' } })).json;
        assert.equal((await rq('GET', '/api/history?clientId=' + bob.dataId, { from: WAN, headers: bearer(bob.token) })).status, 200);
        assert.equal((await rq('GET', '/api/admin/users', { from: WAN, headers: bearer(bob.token) })).status, 403);
    });

    await t.test('доверенные прокси', async () => {
        const save = (list) => rq('POST', '/api/admin/settings', { headers: bearer(admin), body: { trustedProxies: list } });
        assert.equal((await save(['не адрес'])).status, 400);
        assert.equal((await save(['198.51.100.200'])).status, 200);
        const codes = new Set();
        for (let i = 0; i < 12; i++) codes.add((await rq('POST', '/api/account/login', { from: `203.0.113.${100 + i}, 198.51.100.200`, body: { login: 'nobody1', password: 'x' } })).status);
        assert.deepEqual([...codes], [401]);
        assert.equal((await rq('GET', '/api/admin/state', { from: WAN })).json.trustedProxies, undefined);
    });
});
