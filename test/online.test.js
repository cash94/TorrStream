const test = require('node:test');
const assert = require('node:assert');
const { startServer } = require('./helpers.js');

test('онлайн: одно устройство — одна строка, админка не считается, отказы отдельно', async (t) => {
    const s = await startServer();
    t.after(() => s.stop());
    const TV = { 'User-Agent': 'Mozilla/5.0 (SMART-TV; Tizen 6.5)' }, PC = { 'User-Agent': 'Windows Chrome/142' };
    const made = await s.rq('POST', '/api/admin/setup', { body: { login: 'boss', password: 'secret12' } });
    const admin = { Authorization: 'Bearer ' + made.json.token, 'X-TorrStream-Admin': '1' };
    const online = async () => (await s.rq('GET', '/api/admin/online', { headers: admin })).json;

    assert.equal((await s.rq('GET', '/api/admin/online')).status, 401);
    await s.rq('GET', '/api/version', { from: '192.168.1.5', headers: TV });
    await s.rq('GET', '/api/history?clientId=tvclient1', { from: '192.168.1.5', headers: TV });
    await s.rq('GET', '/api/version', { from: '192.168.1.5', headers: TV });
    await s.rq('GET', '/API/Version', { from: '192.168.1.6', headers: Object.assign({ 'X-TorrStream-Admin': '1' }, PC) });
    await s.rq('GET', '/js/none.js', { from: '192.168.1.7', headers: TV });
    await s.rq('GET', '/api/clients', { from: '198.51.100.9', headers: { 'User-Agent': '<b>bot' } });

    const d = await online();
    const by = (ip) => d.clients.filter((c) => c.ip === ip);
    assert.deepEqual(by('192.168.1.5').map((c) => [c.clientId, c.requests, c.denied]), [['tvclient1', 3, 0]]);
    assert.equal(by('192.168.1.6').length, 1, 'пометка админки без входа не прячет');
    assert.equal(by('192.168.1.7').length, 0, 'файлы приложения не API');
    assert.deepEqual(by('198.51.100.9').map((c) => [c.userAgent, c.requests, c.denied]), [['bbot', 1, 1]]);
    assert.equal(d.refused >= 1, true);
    assert.equal(d.timeline.length, 60);
    assert.equal(d.timeline.reduce((n, x) => n + x.requests, 0), d.requests);
    if (process.env.TORRSTREAM_BIN) {
        const light = (await s.rq('GET', '/api/admin/online?list=0', { headers: admin })).json;
        assert.deepEqual([light.online, light.timeline.length, light.clients], [d.online, 60, undefined], 'число и график без списка');
    }
    const again = await online();
    assert.equal(again.requests, d.requests, 'запросы админки не считаются');
});
