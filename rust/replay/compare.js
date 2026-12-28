// Быстрая сверка: один и тот же список запросов к Node и к сборке на Rust.
// node compare.js <сборка> [часть имени случая]
const { spawn } = require('child_process'), http = require('http'), fs = require('fs'), path = require('path');
const [, , build, only] = process.argv;
const cases = fs.readFileSync(path.join(__dirname, 'inputs.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
const PORTS = { node: 4290, rust: 4291 };
const send = (port, c) => new Promise((ok) => {
  const h = Object.assign({}, c.headers);
  if (c.body !== undefined) h['content-length'] = Buffer.byteLength(c.body);
  const r = http.request({ host: '127.0.0.1', port, method: c.method, path: c.path, headers: h, timeout: 15000 }, (res) => {
    const b = []; res.on('data', (d) => b.push(d)); res.on('end', () => ok({ status: res.statusCode, headers: res.headers, body: Buffer.concat(b).toString('utf8') })); res.on('error', () => ok({ status: 'обрыв' }));
  });
  r.on('timeout', () => r.destroy(new Error('нет ответа'))); r.on('error', (e) => ok({ status: e.message })); r.end(c.body);
});
// Время, порты стенда, случайные id — заведомо разные
const mask = (s) => s.replace(/"refreshIn":\d+/g, 'REFRESH').replace(/20\d\d-\d\d-\d\dT[\d:.]+Z/g, 'ISO').replace(/\b1[78]\d{11}\b/g, 'T').replace(/127\.0\.0\.1:\d+/g, 'STUB').replace(/ts-replay(\\\\|\/)\d+/g, 'HOME').replace(/\b[0-9a-f]{32}\b/g, 'HEX32').replace(/\bd[0-9a-f]{32}\b/g, 'dHEX');
const SKIP = new Set(['date', 'connection', 'keep-alive', 'transfer-encoding', 'content-length', 'etag', 'last-modified']);
const shown = (h) => Object.keys(h).filter((k) => !SKIP.has(k)).sort().map((k) => k + ': ' + mask(String(h[k]))).join('\n') + (h.etag ? '\n+etag' : '');
(async () => {
  const kids = Object.entries(PORTS).map(([k, p]) => spawn(process.execPath, [path.join(__dirname, 'run.js'), k === 'node' ? 'node' : build, String(p)], { stdio: ['ignore', fs.openSync(path.join(require('os').tmpdir(), `replay-${k}.log`), 'w'), 'inherit'] }));
  const up = async (p) => { for (let i = 0; i < 120; i++) { if ((await send(p, { method: 'GET', path: '/api/probe/text', headers: {} })).status === 200) return; await new Promise((r) => setTimeout(r, 150)); } throw new Error('порт ' + p + ' не ответил'); };
  let bad = 0;
  try {
    await Promise.all(Object.values(PORTS).map(up));
    for (const c of cases) {
      const [a, b] = await Promise.all([send(PORTS.node, c), send(PORTS.rust, c)]);
      if (only && !c.name.includes(only)) continue;
      const d = [];
      if (a.status !== b.status) d.push(`код: ${a.status} → ${b.status}`);
      const [ha, hb] = [shown(a.headers || {}), shown(b.headers || {})];
      if (ha !== hb) d.push('заголовки:\n   - ' + ha.split('\n').filter((x) => !hb.split('\n').includes(x)).join(' | ') + '\n   + ' + hb.split('\n').filter((x) => !ha.split('\n').includes(x)).join(' | '));
      const [ba, bb] = [mask(a.body || ''), mask(b.body || '')];
      if (ba !== bb) { let i = 0; while (ba[i] === bb[i]) i++; i = Math.max(0, i - 60); d.push('тело:\n   - ' + ba.slice(i, i + 260) + '\n   + ' + bb.slice(i, i + 260)); }
      if (d.length) { bad++; console.log(`✗ ${c.name} ${c.method} ${c.path}\n  ${d.join('\n  ')}`); }
    }
    // Ответы, где значения свои у каждого сервера: сверяем состав полей и типы
    const A = { authorization: 'Bearer ' + 'a'.repeat(64) };
    const tree = (x) => x === null ? 'null' : Array.isArray(x) ? '[' + (x.length ? tree(x[0]) : '') + ']' : typeof x === 'object' ? '{' + Object.keys(x).map((k) => k + ':' + tree(x[k])).join(',') + '}' : typeof x;
    const vars = {};
    const steps = [
      ...['/status', '/api/status/load', '/api/status/quick', '/api/admin/update', '/api/admin/hls-cache', '/api/admin/cleanup', '/api/admin/online', '/api/clients', '/api/apiproxy/status'].map((p) => ['GET', p]),
      ['POST', '/api/admin/cleanup', {}], ['POST', '/api/admin/hls-cache', { mb: '32' }], ['POST', '/api/admin/hls-cache', { mb: -1 }], ['POST', '/api/admin/update/check', {}], ['POST', '/api/admin/update/install', {}], ['POST', '/api/admin/update/rollback', {}], ['POST', '/api/admin/update/settings', { auto: true }],
      ['POST', '/api/admin/users', { login: 'papa', password: 'stend-test-2' }], ['POST', '/api/account/register', { login: 'son', password: 'stend-test-3', clientId: 'dev1' }, 'son'], ['GET', '/api/account/me', null, 'use:son'], ['POST', '/api/account/recover/check', { code: '$code' }], ['POST', '/api/account/recover/reset', { code: '$code', password: 'stend-test-4' }, 'son2'],
      ['GET', '/api/account/me', null, 'use:son'], ['POST', '/api/account/login', { login: 'SON', password: 'stend-test-4' }, 'son3'], ['POST', '/api/account/logout', {}, 'use:son3'], ['GET', '/api/account/me', null, 'use:son3'], ['POST', '/api/admin/users/3', { role: 'admin', password: 'stend-test-5' }], ['DELETE', '/api/admin/users/3'], ['GET', '/api/admin/users'], ['GET', '/api/modules/available'], ['DELETE', '/api/modules/probe'], ['GET', '/api/modules'], ['GET', '/api/search-sign?q=x'], ['GET', '/api/client/config', null, 'out']
    ];
    for (const [method, p, body, tag = ''] of steps) {
      const r = await Promise.all(Object.entries(PORTS).map(async ([k, port]) => {
        const v = vars[k] = vars[k] || {};
        const h = tag.startsWith('use:') ? { authorization: 'Bearer ' + v[tag.slice(4)] } : tag === 'out' ? { 'x-forwarded-for': '8.8.8.8' } : tag ? {} : Object.assign({}, A);
        if (body) h['content-type'] = 'application/json';
        const x = await send(port, { method, path: p, headers: h, body: body ? JSON.stringify(body).replace('$code', v.code || '') : undefined });
        let j = null; try { j = JSON.parse(x.body); } catch (e) { }
        if (j && j.token && tag) v[tag] = j.token;
        if (j && j.recoveryCode) v.code = j.recoveryCode;
        return x.status + ' ' + (j ? tree(j) + (j.error && typeof j.error === 'string' ? ' ' + j.error : '') : x.body) + (x.headers && x.headers['set-cookie'] ? ' cookie:' + String(x.headers['set-cookie']).replace(/[0-9a-f]{64}/, 'TOKEN') : '');
      }));
      if (r[0] !== r[1]) { bad++; console.log(`✗ состав ${method} ${p}\n   - ${r[0]}\n   + ${r[1]}`); }
      cases.push(p);
    }
    console.log(`Совпало ${cases.length - bad} из ${cases.length}`);
  } finally { kids.forEach((k) => spawn('taskkill', ['/T', '/F', '/PID', String(k.pid)], { stdio: 'ignore' }).on('error', () => k.kill())); }
  process.exitCode = bad ? 1 : 0;
})();
