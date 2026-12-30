const test = require('node:test');
const assert = require('node:assert');
const { startServer } = require('./helpers.js');

const skip = !process.env.TORRSTREAM_BIN && 'только сервер на Rust';
const H1 = 'a'.repeat(40), H2 = 'b'.repeat(40);
const bearer = (t) => ({ Authorization: 'Bearer ' + t });
const film = (id, at, more) => Object.assign({ tmdbId: String(id), mediaType: 'movie', title: 'Фильм ' + id, posterPath: '/p' + id + '.jpg', at }, more);

test('гость забирает свои данные одним запросом', { skip }, async (t) => {
    const s = await startServer();
    t.after(() => s.stop());
    const id = 'dguest1', q = '?clientId=' + id;
    const post = (p, body) => s.rq('POST', p + q, { body });
    await post('/api/history/add', { tmdbId: 98, title: 'Гладиатор', mediaType: 'movie', posterPath: '/g.jpg' });
    await post('/api/timecode/save', { clientId: id, hash: H1, fileId: 1, timecode: 600, duration: 7200, mediaKey: 'movie:98' });
    await post('/api/audio/pref/save', { hash: H1, fileId: 1, audioTrack: 2 });
    await post('/api/client/config', { clientId: id, url: 'http://192.168.1.5:8090', login: 'u', password: 'p', authEnabled: true });

    const d = (await s.rq('GET', '/api/user-data' + q)).json;
    assert.equal(d.success, true);
    assert.deepEqual([d.history[0].tmdbId, d.history[0].title, d.history[0].posterPath], ['98', 'Гладиатор', '/g.jpg']);
    assert.ok(d.history[0].at > 0 && d.now >= d.history[0].at);
    assert.deepEqual([d.timecodes[0].hash, d.timecodes[0].fileId, d.timecodes[0].timecode, d.timecodes[0].mediaKey], [H1, '1', 600, 'movie:98']);
    assert.deepEqual([d.media[0].mediaKey, d.media[0].timecode], ['movie:98', 600]);
    assert.deepEqual([d.prefs[0].audioTrack, d.prefs[0].subtitleTrack], [2, null]);
    assert.deepEqual(d.favorites, []);
    assert.deepEqual([d.torrserver.url, d.torrserver.password], ['http://192.168.1.5:8090', 'p']);

    const part = (await s.rq('GET', '/api/user-data' + q + '&want=favorites')).json;
    assert.deepEqual(Object.keys(part).sort(), ['clientId', 'favorites', 'now', 'success']);
    assert.equal((await s.rq('GET', '/api/user-data')).status, 400, 'без clientId не отдаём');
    assert.equal((await s.rq('POST', '/api/user-data/sync' + q, { body: { favorites: [film(1, 1)] } })).status, 401, 'гость на сервер не пишет');
});

test('учётка: слияние, удаления и чужие данные', { skip }, async (t) => {
    const s = await startServer();
    t.after(() => s.stop());
    const reg = async (login) => (await s.rq('POST', '/api/account/register', { body: { login, password: 'secret12' } })).json;
    const a = await reg('first'), b = await reg('second');
    const sync = async (body, u) => (await s.rq('POST', '/api/user-data/sync', { body, headers: bearer((u || a).token) })).json;
    const all = 'history,timecodes,media,prefs,favorites', now = Date.now();

    let d = await sync({
        want: all, history: [film(1, now - 5000), film(2, now - 9000)], favorites: [film(1, now - 5000, { voteAverage: 7.5, releaseDate: '2000-05-05' }), film(2, now - 4000)],
        timecodes: [{ hash: H1, fileId: '1', timecode: 100, duration: 1000, mediaKey: 'movie:1', at: now - 5000 }],
        media: [{ mediaKey: 'movie:1', timecode: 100, duration: 1000, hash: H1, fileId: '1', at: now - 5000 }],
        prefs: [{ hash: H1, fileId: '1', audioTrack: 1, subtitleTrack: null, at: now - 5000 }]
    });
    assert.deepEqual([d.history.length, d.timecodes.length, d.media.length, d.prefs.length], [2, 1, 1, 1]);
    assert.deepEqual(d.favorites.map((x) => x.tmdbId), ['2', '1'], 'новые первыми');
    assert.deepEqual([d.favorites[1].voteAverage, d.favorites[1].releaseDate], [7.5, '2000-05-05']);

    // Второе устройство со старыми данными свежее не затирает
    d = await sync({ want: all, timecodes: [{ hash: H1, fileId: '1', timecode: 5, at: now - 8000 }], media: [{ mediaKey: 'movie:1', timecode: 900, duration: 1000, hash: H2, fileId: '3', at: now }] });
    assert.equal(d.timecodes[0].timecode, 100);
    assert.deepEqual([d.media[0].timecode, d.media[0].hash], [900, H2]);

    d = await sync({ want: all, since: now - 1000 });
    assert.deepEqual([d.timecodes.length, d.prefs.length, d.media.length, d.history.length], [0, 0, 1, 2], 'since режет только таймкоды и дорожки');

    // Удалили и добавили снова позже — остаётся; удаление без времени пропускается
    d = await sync({ want: 'favorites', removed: { favorites: [film(1, now - 1000), film(2, now - 4500), { tmdbId: '2', mediaType: 'movie' }] } });
    assert.deepEqual(d.favorites.map((x) => x.tmdbId), ['2']);
    assert.equal(d.history, undefined, 'лишнего не присылаем');

    // Очистка истории целиком не трогает то, что посмотрели после неё
    d = await sync({ want: 'history', removed: { history: now - 6000 } });
    assert.deepEqual(d.history.map((x) => x.tmdbId), ['1']);

    // Спешащие часы и мусор
    d = await sync({ want: 'favorites', favorites: [film(5, now + 9e9), { tmdbId: 'x' }, 7, null, film(6, now, { mediaType: 'song' })] });
    assert.deepEqual(d.favorites.map((x) => x.tmdbId), ['5', '2']);
    assert.ok(d.favorites[0].at < Date.now() + 1000);

    // Обычные маршруты видят то же
    const h = (await s.rq('GET', '/api/history?clientId=' + a.dataId, { headers: bearer(a.token) })).json.history;
    assert.deepEqual([h[0].tmdbId, h[0].resume.timecode], ['1', 900]);

    // Чужая учётка
    assert.deepEqual((await sync({ want: 'favorites' }, b)).favorites, []);
    assert.equal((await s.rq('GET', '/api/user-data?clientId=' + a.dataId)).status, 403);
    assert.equal((await s.rq('GET', '/api/user-data?clientId=' + a.dataId, { headers: bearer(b.token) })).status, 403);
    assert.equal((await s.rq('GET', '/api/user-data?clientId=' + a.dataId, { headers: bearer(a.token) })).status, 200);

    // Временные записи не остаются
    assert.equal((await s.rq('GET', '/api/user-data?clientId=tmp0')).json.history.length, 0);
});

test('просмотр гостя считается без устройства', { skip }, async (t) => {
    const s = await startServer();
    t.after(() => s.stop());
    const made = await s.rq('POST', '/api/admin/setup', { body: { login: 'boss', password: 'secret12' } });
    const devices = async () => (await s.rq('GET', '/api/clients', { headers: Object.assign({ 'X-TorrStream-Admin': '1' }, bearer(made.json.token)) })).json.clients;
    const from = '203.0.113.9', headers = { 'User-Agent': 'Mozilla/5.0 (Linux; Android 11; TV) Chrome/120.0' };
    const view = (body) => s.rq('POST', '/api/history/view', { body, from, headers });
    const before = (await devices()).length;
    assert.equal((await view({ tmdbId: 98, mediaType: 'movie', title: 'Гладиатор', posterPath: '/g.jpg' })).status, 200);
    assert.equal((await view({ tmdbId: 98, mediaType: 'movie', title: 'Гладиатор', posterPath: 'http://evil/x.jpg' })).status, 400, 'постер — только путь TMDB');
    assert.equal((await devices()).length, before, 'счётчик устройство не заводит');
    await s.rq('GET', '/api/client/config?clientId=dguest9', { from, headers });
    assert.ok((await devices()).some((c) => c.id === 'dguest9'), 'гость виден по запуску приложения');
});
