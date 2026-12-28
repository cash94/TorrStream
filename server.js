const version = 'TorrStream.1.0.75';
// `TorrStream --version` — проверка новой сборки перед заменой (services/updater.js)
if (process.argv.includes('--version')) { console.log(version); process.exit(0); }
const express = require('express');
const cors = require('cors');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const windowsPause = require('./windows-pause.js');
const compression = require('compression');
const { importLegacyDirectories } = require('./lib/import-json.js');
const config = require('./lib/config.js');
const {
  validate,
  catalogNameSchema,
  tmdbSearchSchema,
  tmdbIdSchema,
  tmdbSeasonSchema,
  clientIdSchema,
  clientConfigSchema,
  historyAddSchema,
  historyRemoveSchema,
  timecodeSaveSchema,
  timecodeGetSchema,
  audioPrefSchema,
  subtitlePrefSchema,
  syncCreateSchema,
  syncVerifySchema,
  hlsStreamSchema,
  hlsSeekSchema,
  streamPauseResumeSchema,
  fileInfoSchema
} = require('./lib/validation.js');

const { createContext } = require('./lib/context.js');
const errorHandler = require('./middleware/error-handler.js');
const createClientIdMiddleware = require('./middleware/client-id.js');
const { createProbeService } = require('./services/probe.js');
const { createClientsService } = require('./services/clients.js');
const { createHistoryService } = require('./services/history.js');
const { createSmartHubService } = require('./services/smarthub.js');
const { createHistoryRoutes } = require('./routes/history.js');
const { createSmartHubRoutes } = require('./routes/smarthub.js');
const { createClientsRoutes } = require('./routes/clients.js');
const { createTimecodesService } = require('./services/timecodes.js');
const { createMediaPrefsService } = require('./services/media-prefs.js');
const { createSyncService } = require('./services/sync.js');
const { createAccountsService } = require('./services/accounts.js');
const { createAccessService } = require('./services/access.js');
const { createGuardService, corsOptions, securityHeaders } = require('./services/guard.js');
const { createOnlineService } = require('./services/online.js');
const { createCleanupService } = require('./services/cleanup.js');
const { createTimecodeRoutes } = require('./routes/timecodes.js');
const { createMediaPrefsRoutes } = require('./routes/media-prefs.js');
const { createSyncRoutes } = require('./routes/sync.js');
const { createAccountsRoutes } = require('./routes/accounts.js');
const { createAdminRoutes } = require('./routes/admin.js');
const { createTrafficService } = require('./services/traffic.js');
const { createTrafficTracker } = require('./middleware/traffic-tracker.js');
const { createTrafficRoutes } = require('./routes/traffic.js');
const { createApiProxyService } = require('./services/api-proxy.js');
const { createTmdbService } = require('./services/tmdb.js');
const { createCatalogsService } = require('./services/catalogs.js');
const { createCatalogsRoutes } = require('./routes/catalogs.js');
const { createDiagnosticsService } = require('./services/diagnostics.js');
const { createDiagnosticsRoutes } = require('./routes/diagnostics.js');
const { createTmdbRoutes } = require('./routes/tmdb.js');
const { createStudiosService } = require('./services/studios.js');
const { createStudiosRoutes } = require('./routes/studios.js');
const { createTrailerRoutes } = require('./routes/trailers.js');
const { createSearchSignRoutes } = require('./routes/search-sign.js');
const { createBinariesService } = require('./services/binaries.js');
const { createHlsStore, resolveLimitMb } = require('./lib/hls-store.js');
const { createStatusService } = require('./services/status.js');
const { createStatusRoutes } = require('./routes/status.js');
const { createFileInfoService } = require('./services/file-info.js');
const { createFileInfoRoutes } = require('./routes/file-info.js');
const { createApiProxyRoutes } = require('./routes/api-proxy.js');
const { createSpeedtestRoutes } = require('./routes/speedtest.js');
const { createAdminUiRoutes } = require('./routes/admin-ui.js');
const { createProxyRoutes } = require('./routes/proxy.js');
const { resolvePublicDir } = require('./lib/public-dir.js');
const { createMsxRoutes } = require('./routes/msx.js');
const { createHlsService } = require('./services/hls.js');
const { createUpdaterService } = require('./services/updater.js');
const { createHlsRoutes } = require('./routes/hls.js');


// Пулы воркеров, кэши и общее состояние живут в ctx (lib/context.js).
// Прежде здесь была вторая копия WorkerPool, трёх пулов, ffprobe-кэшей и Map
// потоков — не использовались или затеняли поля ctx (модули получали пустой
// activeStreams вместо настоящего).

const app = express();
const PORT = process.env.PORT || 3000;

// Платформа и пути к бинарникам — из lib/config.js (переопределяются через env)
const { isWindows, isMac } = config;

console.log(`🖥️  Платформа: ${isWindows ? 'Windows' : (isMac ? 'macOS' : 'Linux/Unix')}`);

const { FFMPEG_PATH, FFPROBE_PATH, PSSUSPEND_PATH } = config;

if (isWindows && PSSUSPEND_PATH) {
  windowsPause.setPath(PSSUSPEND_PATH);
  console.log('✅ Windows pause/resume готов');
}

console.log(`📹 FFmpeg путь: ${FFMPEG_PATH}`);
console.log(`📹 FFprobe путь: ${FFPROBE_PATH}`);
if (PSSUSPEND_PATH) {
  console.log(`PsSuspend путь: ${PSSUSPEND_PATH}`);
}

// Рабочие директории — из lib/config.js.
// Каталогов с JSON-файлами больше нет: их содержимое переехало в одну БД
// (config.DB_PATH), а сама она создаётся в lib/db.js.
const { APP_DIR, CACHE_DIR } = config;

/**
 * Пытается создать RAM-диск на macOS готовым скриптом. Синхронно и до старта:
 * прежде это делалось в фоне после того, как HLS_DIR уже был отдан в ctx и
 * express.static, так что переключение на RAM-диск ни на что не влияло.
 */
function createMacOsRamDisk() {
  const RAMDISK_PATH = '/Volumes/VidaaRAMDisk';
  const scriptPath = '/opt/Vidaa/create-ramdisk.sh';
  if (!fs.existsSync(scriptPath)) return null;
  try {
    console.log(`🔧 Запуск скрипта создания RAM-диска: ${scriptPath}`);
    const { execFileSync } = require('child_process');
    execFileSync('bash', [scriptPath], { stdio: 'ignore', timeout: 10000 });
    if (fs.existsSync(RAMDISK_PATH)) {
      console.log(`✅ RAM-диск создан через скрипт: ${RAMDISK_PATH}`);
      return RAMDISK_PATH;
    }
  } catch (e) {
    console.warn(`⚠️ Скрипт создания RAM-диска не сработал: ${e.message}`);
  }
  return null;
}

let HLS_DIR;

if (process.env.HLS_DIR) {
  HLS_DIR = process.env.HLS_DIR;
  console.log(`⚙️ HLS директория из env (HLS_DIR): ${HLS_DIR}`);
} else if (isWindows) {
  // Windows: проверяем RAM-диск на R:
  const ramDiskPath = 'R:\\TorrStreamHLS';
  if (fs.existsSync('R:\\')) {
    if (!fs.existsSync(ramDiskPath)) {
      fs.mkdirSync(ramDiskPath, { recursive: true });
    }
    HLS_DIR = ramDiskPath;
    console.log(`⚡ HLS использует RAM-диск: ${HLS_DIR}`);
  } else {
    HLS_DIR = path.join(APP_DIR, 'hls');
    console.log(`💾 RAM-диск не найден, HLS использует обычный диск: ${HLS_DIR}`);
  }
} else if (isMac) {
  // macOS: проверяем /Volumes/VidaaRAMDisk
  const macRamDiskPath = '/Volumes/VidaaRAMDisk';

  if (fs.existsSync(macRamDiskPath)) {
    HLS_DIR = macRamDiskPath;
    console.log(`⚡ HLS использует RAM-диск: ${HLS_DIR}`);
  } else {
    console.log('🔍 RAM-диск не найден, пытаемся создать автоматически...');
    const ramPath = createMacOsRamDisk();
    if (ramPath) {
      HLS_DIR = ramPath;
      console.log(`⚡ HLS использует RAM-диск: ${HLS_DIR}`);
    } else {
      HLS_DIR = path.join(APP_DIR, 'hls');
      console.log(`💾 Не удалось создать RAM-диск, HLS использует обычный диск: ${HLS_DIR}`);
    }
  }
} else {
  // Linux: используем tmpfs если примонтирован, иначе обычную папку
  const linuxTmpfsPath = '/mnt/hls-ram';
  if (fs.existsSync(linuxTmpfsPath)) {
    HLS_DIR = linuxTmpfsPath;
    console.log(`⚡ HLS использует tmpfs: ${HLS_DIR}`);
  } else {
    HLS_DIR = path.join(APP_DIR, 'hls');
    console.log(`💾 tmpfs не найден, HLS использует обычный диск: ${HLS_DIR}`);
  }
}

// Создаем основные директории при запуске.
// CACHE_DIR сам сервер не использует, но отдаёт модулям как dirs.cache
// (module-loader.js), поэтому остаётся.
if (!fs.existsSync(APP_DIR)) fs.mkdirSync(APP_DIR, { recursive: true });
if (!fs.existsSync(CACHE_DIR)) fs.mkdirSync(CACHE_DIR, { recursive: true });
if (!fs.existsSync(HLS_DIR)) fs.mkdirSync(HLS_DIR, { recursive: true });
// ---- Контекст и сервисы ----
const ctx = createContext();
ctx.HLS_DIR = HLS_DIR;
// Сегменты HLS — в памяти процесса, при нехватке места — в HLS_DIR (см.
// lib/hls-store.js). Размер: HLS_RAM_MB, иначе настройка админки, иначе авто
ctx.hlsStore = createHlsStore({ dir: HLS_DIR, limitBytes: hlsRamLimitMb() * 1048576 });
ctx.version = version;
// Проба нужна и file-info, и hls — создаётся раньше них
ctx.services.probe = createProbeService(ctx);
ctx.services.clients = createClientsService(ctx);
ctx.services.history = createHistoryService(ctx);
ctx.services.smarthub = createSmartHubService(ctx);
ctx.services.timecodes = createTimecodesService(ctx);
ctx.services.mediaPrefs = createMediaPrefsService(ctx);
ctx.services.sync = createSyncService(ctx);
ctx.services.accounts = createAccountsService(ctx);
// Вход по паролю (включается в админке) — после учёток: сессии берёт у них
ctx.services.access = createAccessService(ctx);
// Чужие данные, адреса домашней сети, лимиты запросов
ctx.services.guard = createGuardService(ctx);
// Очистка старых таймкодов, дорожек и неактивных клиентов (30 дней)
ctx.services.cleanup = createCleanupService(ctx);
ctx.services.online = createOnlineService(ctx);
ctx.services.traffic = createTrafficService(ctx);
ctx.services.diagnostics = createDiagnosticsService(ctx);
// Адреса зеркал TMDB (apiproxy.json) — раньше tmdb, который их читает
ctx.services.apiProxy = createApiProxyService(ctx);
ctx.services.tmdb = createTmdbService(ctx);
ctx.services.catalogs = createCatalogsService(ctx);
// Подборки ряда «Студии» — раз в сутки в фоне
ctx.services.studios = createStudiosService(ctx);
ctx.services.binaries = createBinariesService(ctx);
ctx.services.status = createStatusService(ctx);
ctx.services.fileInfo = createFileInfoService(ctx);
ctx.services.hls = createHlsService(ctx);
// Обновление сервера из админки (вкладка «Система»)
ctx.services.updater = createUpdaterService(ctx);



// Админские маршруты — по входу администратора (services/access.js); прежний
// общий для всех серверов токен x-admin-token больше не принимается
ctx.middleware.requireAdmin = ctx.services.access.requireAdmin;
ctx.middleware.errorHandler = errorHandler;

// ============ ВСПОМОГАТЕЛЬНЫЕ ФУНКЦИИ (ПЕРЕНЕСЕНЫ В НАЧАЛО) ============

// Вспомогательная функция для форматирования байт
function formatBytes(bytes) {
  if (bytes === 0 || !bytes) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
}

console.log(`📁 Директория приложения: ${APP_DIR}`);
console.log(`📁 HLS директория: ${HLS_DIR}`);
// Таймкоды, кэш файлов и предпочтения аудио печатались тремя отдельными
// строками, пока у каждого был свой каталог. Теперь адрес у них общий.
console.log(`🗄️ База данных: ${config.DB_PATH}`);

app.disable('x-powered-by');
// Модули добавляют маршруты после errorHandler: их ошибки отдаёт сам Express,
// и без этого клиент видел бы стек с путями на диске
app.set('env', 'production');
app.use(securityHeaders);
// Каким сайтам отвечать — services/guard.js
app.use(cors(corsOptions));

app.use(express.json({ limit: '1mb' }));
app.use(createClientIdMiddleware(ctx));
app.use(ctx.services.online.middleware);
// Вход по паролю: до всех маршрутов и раздачи /hls. Выключен в админке —
// пропускает всё, как раньше
app.use(ctx.services.access.gate);
app.use(ctx.services.guard.clientGate);
app.use(compression());
app.use('/api', createHistoryRoutes(ctx));
app.use('/api', createClientsRoutes(ctx));
app.use('/api', createTimecodeRoutes(ctx));
app.use('/api', createMediaPrefsRoutes(ctx));
app.use('/api', createSyncRoutes(ctx));
app.use('/api', createAccountsRoutes(ctx));
app.use('/api', createAdminRoutes(ctx));
app.use('/api', createTrafficRoutes(ctx));
app.use('/api', createDiagnosticsRoutes(ctx));
app.use('/api', createCatalogsRoutes(ctx));
app.use('/api', createTmdbRoutes(ctx));
app.use('/api', createStudiosRoutes(ctx));
app.use('/api', createSmartHubRoutes(ctx));
app.use('/api', createTrailerRoutes(ctx));
app.use('/api', createSearchSignRoutes(ctx));
app.use(createStatusRoutes(ctx));
app.use('/api', createFileInfoRoutes(ctx));
app.use('/api', createApiProxyRoutes(ctx));
app.use('/api/speedtest', createSpeedtestRoutes(ctx));
app.use(createMsxRoutes(ctx));
app.use(createAdminUiRoutes());
app.use(createProxyRoutes(ctx));
app.use('/', createHlsRoutes(ctx));
// Путь считается, а не берётся относительным: относительный 'public' разрешался
// от рабочего каталога процесса, и стоило запустить сервер из другого места
// (автозапуск, служба, ярлык) — раздача отваливалась. См. lib/public-dir.js.
app.use(express.static(resolvePublicDir()));
app.use('/hls', createTrafficTracker(ctx));

app.use('/hls', ctx.hlsStore.serve);
app.use('/hls', express.static(HLS_DIR));


// ============ АВТОЗАПУСК TORRSERVER (ЕСЛИ СУЩЕСТВУЕТ) ============
const TORRSERVER_PATH = config.TORRSERVER_PATH;
let torrServerProcess = null;

function startTorrServerIfExists() {
  if (!isWindows) return;

  if (!fs.existsSync(TORRSERVER_PATH)) {
    console.log(`ℹ️ TorrServer не найден по пути: ${TORRSERVER_PATH}`);
    return;
  }

  try {

    torrServerProcess = spawn(TORRSERVER_PATH, [], {
      detached: true,
      stdio: 'ignore',
      windowsHide: false
    });

    const localIp = ctx.services.status.getLocalIpAddress()
    torrServerProcess.unref();
    console.log(`✅ TorrServer запущен на порту: 8090`);
    console.log(`🔒 Убедитесь, что порт 8090 открыт в брандмауэре`);
    console.log(`🌐 Адрес TorrServer в сети: : http://${localIp}:8090`);


  } catch (error) {
    console.error(`❌ Ошибка запуска TorrServer: ${error.message}`);
  }
}

// Остановка при завершении
function stopTorrServer() {
  if (torrServerProcess && !torrServerProcess.killed) {
    torrServerProcess.kill('SIGTERM');
  }
}

/**
 * Общее завершение для exit/SIGINT/SIGTERM: раньше три обработчика повторяли
 * один и тот же список, и добавить в него закрытие БД пришлось бы трижды.
 *
 * Порядок важен: сначала сбрасываем накопленное в памяти (клиенты и трафик
 * пишутся отложенно), потом закрываем соединение с БД — иначе несброшенные
 * байты трафика и последние отметки last_seen потерялись бы.
 */
let isShutDown = false;
function shutdown() {
  // exit срабатывает и после SIGINT/SIGTERM — второй проход не нужен
  if (isShutDown) return;
  isShutDown = true;
  ctx.services.clients.flushDirtyClients();
  ctx.services.traffic.flushTrafficToDisk();
  ctx.services.sync.stop();
  ctx.services.accounts.stop();
  ctx.services.status.stop();
  ctx.services.catalogs.stop();
  ctx.services.studios.stop();
  ctx.services.clients.stop();
  ctx.services.smarthub.stop();
  ctx.services.updater.stop();
  // Останавливает таймеры очистки и убивает активные ffmpeg: иначе они
  // переживали сервер и продолжали писать сегменты
  ctx.services.hls.stop();
  try {
    ctx.services.history.stopPopular();
    ctx.db.close();
  } catch (e) {
    console.error('Ошибка закрытия БД:', e.message);
  }
  stopTorrServer();
  ctx.destroyWorkers();
}

process.on('exit', shutdown);

process.on('SIGINT', () => {
  shutdown();
  process.exit(0);
});

process.on('SIGTERM', () => {
  shutdown();
  process.exit(0);
});

const ModuleLoader = require('./module-loader.js');

const moduleLoader = new ModuleLoader({
  modulesDir: path.join(APP_DIR, 'modules'),
  registryUrl: 'https://cash94.github.io/registry.json',
  checkInterval: 30 * 60 * 1000,
  useSandbox: true,
  requireAdmin: ctx.middleware.requireAdmin
});

app.use(errorHandler);

/** Лимит кэша HLS в памяти, МБ: переменная HLS_RAM_MB, затем админка, затем авто */
function hlsRamLimitMb() {
  const setting = process.env.HLS_RAM_MB !== undefined ? process.env.HLS_RAM_MB : ctx.repos.meta.get('hls_ram_mb');
  return resolveLimitMb(setting, require('os').totalmem());
}
ctx.hlsRamLimitMb = hlsRamLimitMb;

async function startServer() {
  // Приёмник сегментов от ffmpeg — до первого потока
  const ingest = await ctx.hlsStore.startIngest();
  const ramMb = ctx.hlsStore.limitBytes / 1048576;
  if (ingest && ramMb > 0) console.log(`⚡ HLS: кэш в памяти до ${ramMb} МБ, сверх него — ${HLS_DIR}`);
  else console.log(`💾 HLS: кэш в памяти выключен, сегменты пишутся в ${HLS_DIR}`);

  // Миграция старых JSON-каталогов в БД. Идемпотентна: после успешного импорта
  // каталогов уже нет, и шаг просто пропускается. Обязательно до
  // catalogs.initialize() — тот запускает фоновую загрузку TMDB-архивов,
  // которые пишут в те же таблицы.
  try {
    importLegacyDirectories(ctx.db, config);
  } catch (e) {
    console.error('❌ Миграция JSON → SQLite не удалась:', e.message);
  }

  // Конфиг зеркал качается параллельно с проверкой ffmpeg, а ждём его
  // только перед catalogs.initialize(): тот может сразу пойти за архивом
  // деталей TMDB, и адрес архива к этому моменту должен быть уже из конфига.
  // load() не бросает и ограничен 5 с — старт он не сорвёт.
  ctx.services.history.startPopular(APP_DIR);
  const apiProxyReady = ctx.services.apiProxy.load();

  console.log('🔍 Проверка FFmpeg...');
  const ffmpegAvailable = await ctx.services.binaries.checkFfmpeg()
  if (!ffmpegAvailable) {
    console.log('\n⚠️  FFmpeg не найден!');
    if (isWindows) {
      console.log('Установите FFmpeg в C:\\Vidaa\\ffmpeg\\ или добавьте в PATH');
    } else if (isMac) {
      console.log('Установите FFmpeg: brew install ffmpeg');
      console.log('или поместите ffmpeg в /opt/Vidaa/ffmpeg/');
    } else {
      console.log('Установите FFmpeg: sudo apt install ffmpeg (для Ubuntu/Debian)');
      console.log('или: sudo yum install ffmpeg (для CentOS/RHEL)');
      console.log('или поместите ffmpeg в /opt/Vidaa/ffmpeg/');
    }
  } else {
    console.log('✅ FFmpeg найден');
  }

  await apiProxyReady;
  // Дальше конфиг перечитывается сам — раз в 6 часов и при отказе всех зеркал
  ctx.services.apiProxy.startAutoReload();

  // Инициализация каталогов (из БД; сеть — только если чего-то нет).
  // Не ждём: первичная загрузка не должна задерживать старт HTTP-сервера.
  ctx.services.catalogs.initialize().then(() => {
    const loadedCatalogs = Object.entries(ctx.services.catalogs.getInfo())
      .filter(([_, info]) => info.exists)
      .map(([name, info]) => `${name} (${info.sizeFormatted})`);
    if (loadedCatalogs.length > 0) {
      console.log(`📚 Загруженные каталоги: ${loadedCatalogs.join(', ')}`);
    }
  }).catch(e => console.error('❌ Инициализация каталогов:', e.message));

  let listenTries = 0;
  const listen = () => app.listen(PORT, onListening).on('error', (e) => {
    if (e.code === 'EADDRINUSE' && ++listenTries <= 20) {
      if (listenTries === 1) console.log(`⏳ Порт ${PORT} занят — жду, пока освободится...`);
      setTimeout(listen, 1000);
      return;
    }
    console.error(`❌ Не удалось занять порт ${PORT}: ${e.message}`);
    process.exit(1);
  });
  listen();

  function onListening() {

    // Получаем реальный IP адрес
    const localIp = ctx.services.status.getLocalIpAddress()
    console.log(`\n🚀 TorrStream запущен на порту ${PORT}`);
    // Нет администратора — код для его создания в /potate (виден только тут)
    ctx.services.access.refreshSetupCode();
    ctx.services.cleanup.start();
    ctx.services.studios.start();
    console.log(`🔒 Убедитесь, что порт ${PORT} открыт в брандмауэре`);
    console.log(`🌐 Адрес TorrStream в сети: http://${localIp}:${PORT}`);
    console.log(`📺 Вводить в приложении TorrStream или MSX на TV: http://${localIp}:${PORT}`);
    //console.log(`📺 Вводить в приложении MSX на TV: http://${localIp}:${PORT}`);
    // Дополнительная информация для пользователя
    //console.log(`💡 Для доступа с других устройств в сети используйте: http://${localIp}:${PORT}`);
    moduleLoader.attach(app, {
      APP_DIR, CACHE_DIR, HLS_DIR, version,
      activeStreams: ctx.activeStreams, formatBytes, getClientId: (req) => ctx.services.clients.getClientId(req), getLocalIpAddress: ctx.services.status.getLocalIpAddress,
      tmdbGet: (pathAndQuery) => ctx.services.apiProxy.tmdbGet(pathAndQuery),
      // ctx.db и ctx.auth модулей (module-loader.js)
      moduleData: ctx.repos.moduleData,
      session: (req) => ctx.services.access.session(req)
    });
    startTorrServerIfExists();
    console.log(`version: ${version}`);
  }
}

startServer();
