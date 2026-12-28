// Запуск сервера для записи и сверки: node run.js node|<путь к сборке> [порт]
// Каждый старт — своя чистая папка с одинаковыми данными, сеть закрыта.
const fs = require('fs'), os = require('os'), path = require('path');
const [, , what, port] = process.argv;
(async () => {
  if (what === 'node') require('./offline.js');
  const home = path.join(os.tmpdir(), 'ts-replay', String(port || process.env.PORT));
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  process.env.MODULES_DIR = process.env.MODULES_DIR || '';
  const stub = await require('./tmdb.js')();
  require('./seed.js')(home, stub);
  const env = {
    PORT: String(port || process.env.PORT), TORRSTREAM_HOME: home, TORRSTREAM_DB: path.join(home, 't.db'), TORRSTREAM_PUBLIC: path.join(home, 'public'), HLS_DIR: path.join(home, 'hls'), HLS_RAM_MB: '16',
    TORRSERVER_PATH: path.join(home, 'none.exe'), FFMPEG_PATH: path.join(home, 'none.exe'), FFPROBE_PATH: path.join(home, 'none.exe'), PATH: path.join(home, 'nobin'), TORRSTREAM_OFFLINE: '1', TORRSTREAM_NODE: ''
  };
  if (what === 'node') {
    Object.assign(process.env, env);
    for (const k of Object.keys(process.env)) if (k.toUpperCase() === 'PATH') process.env[k] = env.PATH;
    process.argv = [process.argv[0], path.join(__dirname, '..', '..', 'server.js')];
    require('../../lib/public-dir.js').resolvePublicDir = () => env.TORRSTREAM_PUBLIC;
    require('../../server.js');
  } else {
    const e = {};
    for (const k of Object.keys(process.env)) if (k.toUpperCase() !== 'PATH') e[k] = process.env[k];
    const child = require('child_process').spawn(what, [], { stdio: 'inherit', env: Object.assign(e, env) });
    child.on('exit', (c) => process.exit(c || 0));
    for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => child.kill());
  }
})();
