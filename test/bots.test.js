const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const { startServer } = require('./helpers.js');

test('роботы: отказ, без новых устройств, очистка разовых', { skip: !process.env.TORRSTREAM_BIN && 'только сервер на Rust' }, async (t) => {
    const s = await startServer({ TORRSTREAM_OFFLINE: '1' });
    t.after(() => s.stop());
    const made = await s.rq('POST', '/api/admin/setup', { body: { login: 'boss', password: 'secret12' } });
    const admin = { Authorization: 'Bearer ' + made.json.token, 'X-TorrStream-Admin': '1' };
    const CHROME = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/142.0.0.0 Safari/537.36';
    let n = 0;
    // Каждый запрос — с нового адреса: код ответа и появилось ли устройство
    const come = async (p, ua, method, opts) => {
        const from = '198.51.100.' + (++n);
        const r = await s.rq(method || 'GET', p, Object.assign({ from, headers: ua ? { 'User-Agent': ua } : {} }, opts));
        const list = (await s.rq('GET', '/api/clients?q=' + from, { headers: admin })).json.clients;
        return [r.status, list.some((c) => c.ip === from)];
    };

    for (const p of ['/.env', '/.git/config', '/wp-login.php', '/blog/wp-admin/', '/vendor/phpunit/x']) assert.deepEqual(await come(p, CHROME), [403, false], p);
    for (const ua of ['Mozilla/5.0 (compatible; CensysInspect/1.1)', 'Mozilla/5.0 zgrab/0.x', 'GPTBot/1.2']) {
        assert.deepEqual(await come('/', ua), [403, false], ua);
        assert.deepEqual(await come('/api/version', ua), [403, false], ua);
    }
    for (const ua of [CHROME, '', 'curl/8.5', 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)']) {
        const [status, saved] = await come('/', ua);
        assert.notEqual(status, 403, 'главная открыта: ' + ua);
        assert.equal(saved, false, 'главная устройства не создаёт: ' + ua);
    }
    assert.deepEqual(await come('/robots.txt', CHROME), [404, false]);
    assert.deepEqual(await come('/api/none', CHROME), [404, false]);
    assert.deepEqual(await come('/', CHROME, 'POST'), [404, false]);

    for (const ua of [CHROME, 'okhttp/3.12.13', 'VLC/3.0.20 LibVLC/3.0.20', 'Mozilla/5.0 (Linux; Android 11; CUBOT P40) Chrome/120.0', '']) assert.deepEqual(await come('/api/version', ua), [200, true], 'зритель: ' + ua);
    const film = { tmdbId: '603', mediaType: 'movie', title: 'Кино' };
    assert.deepEqual(await come('/api/history/add', CHROME, 'POST', { body: film }), [200, true], 'первый же запрос сохраняет историю');
    const viewer = '198.51.100.' + n;
    assert.equal((await s.rq('GET', '/api/history', { from: viewer, headers: { 'User-Agent': CHROME } })).json.total, 1);
    assert.equal((await s.rq('GET', '/api/version', { headers: { 'User-Agent': 'GPTBot/1.2' } })).status, 200, 'домашние программы не трогаем');

    const db = new (require('node:sqlite').DatabaseSync)(path.join(s.home, 'test.db'));
    const now = Date.now(), DAY = 86400000;
    const add = (id, first, last, ts) => db.prepare('INSERT INTO clients (client_id, first_seen, last_seen, user_agent, torrent_server) VALUES (?, ?, ?, ?, ?)').run(id, now - first, now - last, CHROME, ts || null);
    add('once', 3 * DAY, 3 * DAY);
    add('fresh', DAY / 2, DAY / 2);
    add('regular', 9 * DAY, 3 * DAY);
    add('server', 3 * DAY, 3 * DAY, '{"url":"http://192.168.1.2:8090"}');
    add('watched', 3 * DAY, 3 * DAY);
    db.prepare('INSERT INTO history (client_id, tmdb_id, media_type, title, watched_at) VALUES (?, ?, ?, ?, ?)').run('watched', '1', 'movie', 'Кино', now - 3 * DAY);
    add('traffic', 3 * DAY, 3 * DAY);
    db.prepare('INSERT INTO traffic (client_id, month, bytes) VALUES (?, ?, ?)').run('traffic', '2026-12', 5);
    const done = (await s.rq('POST', '/api/admin/cleanup', { headers: admin })).json.last;
    const left = db.prepare('SELECT client_id FROM clients WHERE length(client_id) < 10 ORDER BY 1').all().map((r) => r.client_id);
    db.close();
    assert.deepEqual([done.ok, done.clients, left], [true, 1, ['fresh', 'regular', 'server', 'traffic', 'watched']]);
});
