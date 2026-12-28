// База и модули стенда. Пароли и токены — только для этого стенда.
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const root = path.join(__dirname, '..', '..');
const { openDatabase } = require(path.join(root, 'lib', 'db.js'));
const TOKENS = { admin: 'a'.repeat(64), mama: 'b'.repeat(64) };
const PASSWORD = 'stend-test-1';
const sha = (t) => crypto.createHash('sha256').update(t).digest('hex');
module.exports = function seed(home, stub) {
  for (const d of ['hls', 'cache', 'modules', 'public']) fs.mkdirSync(path.join(home, d), { recursive: true });
  fs.mkdirSync(path.join(home, 'public', 'js'));
  fs.writeFileSync(path.join(home, 'public', 'index.html'), '<!doctype html><title>стенд</title>');
  fs.writeFileSync(path.join(home, 'public', 'login.html'), '<!doctype html><title>вход</title>');
  fs.writeFileSync(path.join(home, 'public', 'js', 'catalog-worker.js'), 'var worker = 1;\n');
  fs.writeFileSync(path.join(home, 'public', 'favicon.ico'), 'ico');
  const own = openDatabase(path.join(home, 't.db')), db = own.db;
  const now = Date.now(), H = 3600e3;
  const run = (sql, ...p) => db.prepare(sql).run(...p);
  const scrypt = (pw) => { const salt = Buffer.alloc(16, 7); return `scrypt$16384$8$1$${salt.toString('hex')}$${crypto.scryptSync(pw, salt, 32, { N: 16384, r: 8, p: 1 }).toString('hex')}`; };
  for (const [k, v] of [['apiproxy', JSON.stringify({ tmdb: [{ api: `http://127.0.0.1:${stub}`, key: 'stend-key-1234', weight: 1 }], tmdbApiKey: 'stend-key-0000', tmdbMode: 'failover', tmdbDetails: ['http://127.0.0.1:1/x.json'], tmdbImages: ['img.example'], skipApi: 'skip.example', loadedAt: 1 })], ['client_id_secret', '1'.repeat(64)]])
    run('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)', k, v);
  ['admin', 'mama'].forEach((l, i) => {
    run('INSERT INTO clients (client_id, first_seen, last_seen, user_agent, ip, torrent_server) VALUES (?, ?, ?, ?, ?, ?)', `acc_${l}`, 1700000000000, now, 'TV', '192.168.1.5', JSON.stringify({ url: 'http://192.168.1.9:8090', authEnabled: true, login: 'u', password: 'p' }));
    run('INSERT INTO users (user_id, login, login_lc, password_hash, recovery_hash, data_id, created_at, last_login, role) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', i + 1, l, l, scrypt(PASSWORD), sha('RECOVERY' + i), `acc_${l}`, 1700000000000, 1700000000000, i ? 'user' : 'admin');
    run('INSERT INTO sessions (token_hash, user_id, created_at, last_seen, user_agent) VALUES (?, ?, ?, ?, ?)', sha(TOKENS[l]), i + 1, 1700000000000, now, 'Mozilla <b>TV</b>');
  });
  run('INSERT INTO clients (client_id, first_seen, last_seen, user_agent, ip) VALUES (?, ?, ?, ?, ?)', 'dev1', 1700000000000, 1700000000001, 'Старый <img src=x> телевизор с очень длинным названием браузера', '10.0.0.7');
  for (const c of ['dev1', 'acc_mama']) {
    [['1001', 'movie', 'Дюна', '/d.jpg', 5], ['2001', 'tv', 'Тьма', null, 9], ['1002', 'movie', 'Без постера', '', 7]].forEach(([id, t, n, p, h]) => run('INSERT INTO history VALUES (?, ?, ?, ?, ?, ?)', c, id, t, n, p, now - h * H));
    run('INSERT INTO timecodes VALUES (?, ?, ?, ?, ?, ?)', c, 'hash1hash1', '1', 61.5, 7200, now - 5 * H);
    run('INSERT INTO media_timecodes VALUES (?, ?, ?, ?, ?, ?, ?)', c, 'tv:2001:1:3', 300, 2400, 'hash2hash2', '3', now - 9 * H);
    run('INSERT INTO timecode_links VALUES (?, ?, ?, ?, ?)', c, 'hash2hash2', '3', 'tv:2001:1:3', now - 9 * H);
    run('INSERT INTO media_prefs VALUES (?, ?, ?, ?, ?, ?)', c, 'hash1hash1', '1', 2, null, now - 5 * H);
    run('INSERT INTO media_prefs VALUES (?, ?, ?, ?, ?, ?)', c, 'hash1hash1', '2', 0, 4, now - 6 * H);
  }
  run('INSERT INTO traffic VALUES (?, ?, ?, ?)', 'dev1', '2026-11', 4e9, now);
  run('INSERT INTO traffic VALUES (?, ?, ?, ?)', 'acc_mama', '2026-11', 1536, now);
  run('INSERT INTO traffic VALUES (?, ?, ?, ?)', 'dev1', '2026-10', 5, now);
  run('INSERT INTO file_info VALUES (?, ?, ?, ?)', 'hash1hash1', '1', JSON.stringify({ success: true, duration: 7200.5, audio: [] }), now);
  run('INSERT INTO probe_cache VALUES (?, ?, ?)', 'ts:hash2hash2:3', JSON.stringify({
    format: { duration: '2400.040000', bit_rate: '8000000', size: '2400000000' }, streams: [
      { codec_type: 'video', codec_name: 'hevc', width: 3840, height: 2160, color_transfer: 'smpte2084', side_data_list: [{ side_data_type: 'DOVI configuration record', dv_profile: 8, dv_level: 6, dv_bl_signal_compatibility_id: 1 }] },
      { codec_type: 'audio', codec_name: 'eac3', channels: 6, sample_rate: '48000', bit_rate: '640000', tags: { language: 'rus', title: 'Дубляж' }, disposition: { default: 1 } }, { codec_type: 'audio', codec_name: 'aac', channels: 2 },
      { codec_type: 'subtitle', codec_name: 'subrip', tags: { language: 'eng' }, disposition: { forced: 1 } }]
  }), now);
  run('INSERT INTO trailers VALUES (?, ?, ?, ?, ?)', 'movie', '1001', 'a'.repeat(32), 'Трейлер', now);
  run('INSERT INTO trailers VALUES (?, ?, ?, ?, ?)', 'movie', '1002', null, null, now - 48 * H);
  const items = JSON.stringify({ title: 'К', items: [{ num_index: 0, id: 11, media_type: 'movie', title: 'Фильм «11»' }, { num_index: 1, id: 12, title: 'Два' }, { num_index: 2, id: 13, title: 'Три' }], all_index: 3 });
  for (const n of ['movie', 'tv', 'cartoons_tv', 'cartoons', 'anime', 'quadhd', 'legends', 'kp_popular', 'kp_pop_movies', 'kp_pop_series', 'kp_reality', 'kp_top250', 'kp_top250_tv', 'kp_family', 'kp_comics', 'kp_love'])
    run('INSERT INTO catalogs VALUES (?, ?, ?, ?, ?, ?, ?)', n, items, 'etag-' + n, 3, Buffer.byteLength(items), 1700000000000, now);
  // Все студии свежие — фоновая сборка стенду не мешает
  for (const s of require(path.join(root, 'services', 'studios-list.js')).STUDIOS)
    run('INSERT INTO catalogs VALUES (?, ?, ?, ?, ?, ?, ?)', 'studio_' + s.id, '[{"id":1,"media_type":"tv","title":"Т"}]', 'studio-etag', 1, 40, 1700000000000, now);
  [['buffer_stall', 'buffer_stall|x', 'TCL P725'], ['buffer_stall', 'buffer_stall|x', 'TCL P725'], ['playback_failed', 'playback_failed|DEC', 'Xiaomi']].forEach(([k, s, d], i) =>
    run('INSERT INTO diagnostics (received_at, client_id, kind, signature, device, app_version, payload) VALUES (?, ?, ?, ?, ?, ?, ?)', now - i * H, 'dev1', k, s, d, '1.1.52', JSON.stringify({ kind: k, reason: 'r', media: { title: 'Дюна' }, error: { message: 'm' } })));
  run('INSERT INTO module_data VALUES (?, ?, ?, ?)', 'probe', 'a:1', '{"n":1}', 1700000000000);
  own.close();
  const reg = {};
  for (const [name, dir] of Object.entries({ 'user-ratings': process.env.MODULES_DIR, 'skip-intro': process.env.MODULES_DIR, 'rutube-proxy': process.env.MODULES_DIR, probe: path.join(__dirname, 'modules') })) {
    const from = dir && path.join(dir, name, 'module.js');
    if (!from || !fs.existsSync(from)) continue;
    const code = fs.readFileSync(from, 'utf8'), version = (code.match(/version\s*:\s*['"]([^'"]+)['"]/) || [])[1];
    fs.mkdirSync(path.join(home, 'modules', name));
    fs.writeFileSync(path.join(home, 'modules', name, 'module.js'), code);
    reg[name] = { name, sourceUrl: 'https://example.org/' + name, sha256: sha(version), codeSha256: sha(code), installedAt: 1700000000000, version };
  }
  fs.writeFileSync(path.join(home, 'modules', 'registry.json'), JSON.stringify(reg));
};
module.exports.TOKENS = TOKENS;
module.exports.PASSWORD = PASSWORD;
