/** Сервер представляется во всех своих запросах. Только для сборки на Rust */
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const { startServer } = require('./helpers.js');

test('User-Agent исходящих запросов', { skip: !process.env.TORRSTREAM_BIN }, async (t) => {
    const seen = {};
    const srv = http.createServer((q, r) => {
        const name = q.url.split('/')[1].split('?')[0];
        (seen[name] = seen[name] || []).push(q.headers['user-agent']);
        if (name === 'conf') return r.end(JSON.stringify({ tmdbMode: 'failover', tmdb: [{ api: `${base}/tmdb`, key: '0123456789abcdef0123456789abcdef' }] }));
        if (name === 'tmdb') {
            r.setHeader('content-type', 'application/json');
            return r.end(JSON.stringify({ page: 1, total_pages: 1, total_results: 1, results: [{ id: 603, title: 'Матрица', media_type: 'movie' }] }));
        }
        r.statusCode = 404;
        r.end();
    }).listen(0, '127.0.0.1');
    await new Promise((ok) => srv.on('listening', ok));
    const base = `http://127.0.0.1:${srv.address().port}`;
    const s = await startServer({ API_PROXY_CONFIG_URL: `${base}/conf`, TORRSTREAM_UPDATE_URL: `${base}/update`, NO_PROXY: '127.0.0.1' });
    t.after(async () => { await s.stop(); srv.close(); });

    const setup = await s.rq('POST', '/api/admin/setup', { body: { login: 'boss', password: 'secret12' } });
    const headers = { Cookie: [].concat(setup.headers['set-cookie'] || []).map((c) => c.split(';')[0]).join('; ') };
    for (let i = 0; i < 40; i++) {
        if ((await s.rq('GET', '/api/apiproxy/status')).json.source === 'apiproxy.json') break;
        await new Promise((ok) => setTimeout(ok, 100));
    }
    assert.equal((await s.rq('GET', '/api/tmdb/search?query=matrix')).status, 200);
    await s.rq('GET', `/hls/stream?tracks=1&vod=1&clientId=a&duration=60&url=${encodeURIComponent(base + '/video')}`, { headers });
    await s.rq('POST', '/api/admin/update/check', { headers, body: {} });

    assert.deepEqual(Object.keys(seen).sort(), ['conf', 'tmdb', 'update', 'video']);
    for (const k in seen) for (const ua of seen[k]) assert.equal(ua, 'TorrStream Server', k);
});
