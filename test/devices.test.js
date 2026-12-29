const test = require('node:test');
const assert = require('node:assert');
const { startServer } = require('./helpers.js');

test('устройства: страницы, группы, поиск и сводка', { skip: !process.env.TORRSTREAM_BIN && 'только сервер на Rust' }, async (t) => {
    const s = await startServer();
    t.after(() => s.stop());
    const made = await s.rq('POST', '/api/admin/setup', { body: { login: 'boss', password: 'secret12' } });
    const admin = { Authorization: 'Bearer ' + made.json.token, 'X-TorrStream-Admin': '1' };
    const get = async (p) => (await s.rq('GET', p, { headers: admin })).json;
    const UA = ['okhttp/3.12.13', 'Mozilla/5.0 (Linux; Android 11; BRAVIA) Chrome/120.0 Safari/537.36', 'Mozilla/5.0 (Linux; Android 14; Pixel 7) Chrome/130.0 Mobile Safari/537.36'];
    const come = (ip, ua) => s.rq('GET', '/api/version', { from: ip, headers: { 'User-Agent': ua } });
    for (let i = 0; i < 45; i++) await come('198.51.100.' + i, UA[i % 3]);
    await come('203.0.113.1', 'Mozilla/5.0 (Windows NT 10.0) Chrome/130.0 Safari/537.36');
    await come('203.0.113.2', 'TorrStream Server');

    for (const p of ['/api/clients', '/api/admin/devices/groups', '/api/admin/devices/accounts', '/api/admin/devices/summary']) assert.equal((await s.rq('GET', p)).status, 401, p);

    const g = await get('/api/admin/devices/groups');
    const android = g.groups.find((x) => x.kind === 'android');
    assert.deepEqual([android.name, android.count, android.ips], ['Android', 45, 45], 'приложение, приставка и телефон — одна группа');
    assert.equal(g.groups.find((x) => x.kind === 'windows:Chrome').client.ip, '203.0.113.1', 'одиночка приходит сразу');

    const ids = new Set();
    for (const [page, n] of [[0, 20], [1, 20], [2, 5], [3, 0]]) {
        const d = await get('/api/clients?kind=android&page=' + page);
        assert.equal(d.clients.length, n);
        d.clients.forEach((c) => ids.add(c.id));
    }
    assert.equal(ids.size, 45, 'страницы не повторяются и ничего не теряют');
    assert.equal((await get('/api/clients')).clients.length, 20, 'целиком список не отдаётся');
    assert.deepEqual((await get('/api/admin/devices/groups?q=PIXEL')).groups.map((x) => [x.kind, x.count]), [['android', 15]]);
    assert.equal((await get('/api/clients?q=' + encodeURIComponent('Компьютер'))).clients.length >= 1, true, 'поиск по названию');
    assert.equal((await get('/api/clients?q=%25')).clients.length, 0, 'процент — просто знак');

    const sum = await get('/api/admin/devices/summary');
    assert.deepEqual(sum.platforms[0], { id: 'android', name: 'Android', total: 45, day: 45 });
    assert.equal(sum.platforms.some((p) => p.id === 'server'), false, 'другой сервер — не зритель');
    assert.equal(sum.day, sum.platforms.reduce((n, p) => n + p.day, 0));

    assert.equal(sum.hours.length, 24, 'пустые часы тоже приходят');
    assert.equal(sum.hours[23].at, Math.floor(Date.now() / 3600000) * 3600000);

    const a = await get('/api/admin/devices/accounts');
    assert.deepEqual([a.total, a.accounts[0].login, a.accounts[0].total], [1, 'boss', 1]);
});
