/** «Студии»: сборка из подборок, частичный сбой, ответ API. Сеть не нужна. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');
const { openDatabase } = require('../lib/db.js');
const { createRepositories } = require('../lib/repositories.js');
const { createStudiosService } = require('../services/studios.js');
const { createStudiosRoutes } = require('../routes/studios.js');
const { STUDIOS } = require('../services/studios-list.js');
const { tmdbDiscoverSchema } = require('../lib/validation.js');

test('список: 9 студий, 68 подборок, фильтры проходят белый список', () => {
    assert.equal(STUDIOS.length, 9);
    let n = 0;
    for (const s of STUDIOS) for (const src of s.sources) {
        n++;
        assert.deepEqual(tmdbDiscoverSchema.parse(Object.assign({ type: src.type }, src.params)), Object.assign({ type: src.type }, src.params));
    }
    assert.equal(n, 68);
});

test('сборка, сбой зеркала и ответы', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-studios-'));
    const db = openDatabase(path.join(dir, 't.db'));
    let calls = 0, fail = () => false;
    const ctx = {
        repos: createRepositories(db), services: {},
        tmdbDiscover: async (type, params) => {
            const n = ++calls;
            for (const v of Object.values(params)) assert.notEqual(v, 'today');
            if (fail(n)) throw new Error('зеркало молчит');
            // 1 — общий для всех подборок, второй — свой
            return { items: [{ id: 1, media_type: type, title: 'Общий' }, { id: 1000 + n, media_type: type, title: 'Свой' }] };
        }
    };
    const studios = ctx.services.studios = createStudiosService(ctx, { gapMs: 0 });
    const app = express();
    app.use('/api', createStudiosRoutes(ctx));
    const srv = app.listen(0, '127.0.0.1');
    await new Promise((r) => srv.on('listening', r));
    const get = (p, h) => fetch(`http://127.0.0.1:${srv.address().port}/api/${p}`, { headers: h || {} });
    t.after(() => { studios.stop(); srv.close(); db.close(); fs.rmSync(dir, { recursive: true, force: true }); });

    assert.equal((await get('studios/netflix')).status, 503);
    assert.equal((await get('studios/constructor')).status, 404);

    await studios.refresh();
    assert.equal(calls, 68);
    const tiles = (await (await get('studios')).json()).tiles;
    assert.equal(tiles.length, 9);
    assert.equal(tiles[0].sources, undefined);
    const r = await get('studios/netflix');
    const body = await r.json();
    assert.equal(body.success, true);
    // 11 своих + общий фильм и общий сериал, без повторов
    assert.equal(body.items.length, 13);
    assert.equal((await get('studios/netflix', { 'If-None-Match': r.headers.get('etag') })).status, 304);

    // сутки не прошли — запросов нет
    await studios.refresh();
    assert.equal(calls, 68);

    // прошли, но часть подборок не ответила — остаётся вчерашний полный список
    db.db.exec("UPDATE catalogs SET checked_at = 1 WHERE name = 'studio_netflix'");
    fail = (n) => n % 3 === 0;
    await studios.refresh();
    assert.equal(calls, 79);
    assert.deepEqual((await (await get('studios/netflix')).json()).items, body.items);
});
