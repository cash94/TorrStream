const version = 'TorrStream.1.0.39';
const express = require('express');
const cors = require('cors');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const https = require('https');
const http = require('http');
const os = require('os');
const windowsPause = require('./windows-pause.js');
const AdmZip = require('adm-zip');
const compression = require('compression');
const { Worker } = require('worker_threads');
const { LRUCache } = require('./lib/lru-cache.js');
const { createJsonStore, isValidKey } = require('./lib/storage.js');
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
  fileInfoSchema,
  youtubeStreamSchema
} = require('./lib/validation.js');

const { createContext } = require('./lib/context.js');
const requireAdmin = require('./middleware/require-admin.js');
const errorHandler = require('./middleware/error-handler.js');
const createClientIdMiddleware = require('./middleware/client-id.js');
const { createClientsService } = require('./services/clients.js');
const { createHistoryService } = require('./services/history.js');
const { createHistoryRoutes } = require('./routes/history.js');
const { createClientsRoutes } = require('./routes/clients.js');
const { createTimecodesService } = require('./services/timecodes.js');
const { createMediaPrefsService } = require('./services/media-prefs.js');
const { createSyncService } = require('./services/sync.js');
const { createTimecodeRoutes } = require('./routes/timecodes.js');
const { createMediaPrefsRoutes } = require('./routes/media-prefs.js');
const { createSyncRoutes } = require('./routes/sync.js');
const { createTrafficService } = require('./services/traffic.js');
const { createTrafficTracker } = require('./middleware/traffic-tracker.js');
const { createTrafficRoutes } = require('./routes/traffic.js');
const { createTmdbService } = require('./services/tmdb.js');
const { createCatalogsService } = require('./services/catalogs.js');
const { createCatalogsRoutes } = require('./routes/catalogs.js');
const { createTmdbRoutes } = require('./routes/tmdb.js');
const { createBinariesService } = require('./services/binaries.js');
const { createStatusService } = require('./services/status.js');
const { createStatusRoutes } = require('./routes/status.js');
const { createFileInfoService } = require('./services/file-info.js');
const { createFileInfoRoutes } = require('./routes/file-info.js');
const { createSpeedtestRoutes } = require('./routes/speedtest.js');
const { createProxyRoutes } = require('./routes/proxy.js');
const { createMsxRoutes } = require('./routes/msx.js');
const { createHlsService } = require('./services/hls.js');
const { createYoutubeService } = require('./services/youtube.js');
const { createHlsRoutes } = require('./routes/hls.js');
const { createYoutubeRoutes } = require('./routes/youtube.js');


// ============ ПУЛ WORKER THREADS ============
class WorkerPool {
  constructor(workerPath, maxWorkers = 4, workerData = null) {
    this.workerPath = workerPath;
    this.maxWorkers = maxWorkers;
    this.workerData = workerData;
    this.workers = [];
    this.taskQueue = [];
    this.activeWorkers = new Set();
  }

  getWorker() {
    for (const worker of this.workers) {
      if (!this.activeWorkers.has(worker)) {
        this.activeWorkers.add(worker);
        return worker;
      }
    }
    if (this.workers.length < this.maxWorkers) {
      const worker = new Worker(this.workerPath, this.workerData ? { workerData: this.workerData } : undefined);
      this.workers.push(worker);
      this.activeWorkers.add(worker);
      worker.on('message', () => {
        this.activeWorkers.delete(worker);
        this.processQueue();
      });
      worker.on('error', () => {
        this.activeWorkers.delete(worker);
        this.processQueue();
      });
      return worker;
    }
    return null;
  }

  processQueue() {
    if (this.taskQueue.length === 0) return;
    const worker = this.getWorker();
    if (!worker) return;
    const { task, resolve, reject } = this.taskQueue.shift();
    const messageHandler = (result) => {
      worker.removeListener('message', messageHandler);
      worker.removeListener('error', errorHandler);
      if (result.success) {
        resolve(result);
      } else {
        reject(new Error(result.error));
      }
    };
    const errorHandler = (error) => {
      worker.removeListener('message', messageHandler);
      worker.removeListener('error', errorHandler);
      reject(error);
    };
    worker.once('message', messageHandler);
    worker.once('error', errorHandler);
    worker.postMessage(task);
  }

  run(task) {
    return new Promise((resolve, reject) => {
      this.taskQueue.push({ task, resolve, reject });
      this.processQueue();
    });
  }

  destroy() {
    for (const worker of this.workers) {
      worker.terminate();
    }
    this.workers = [];
    this.activeWorkers.clear();
  }
}

// Создаем пулы воркеров
const jsonWorkerPool = new WorkerPool(path.join(__dirname, 'workers/json-processor.js'), 4);
const gzipWorkerPool = new WorkerPool(path.join(__dirname, 'workers/gzip-processor.js'), 2);
// Путь к ffprobe передаём через workerData, чтобы не дублировать его в воркере
const ffprobeWorkerPool = new WorkerPool(path.join(__dirname, 'workers/ffprobe-processor.js'), 4, {
  ffprobePath: config.FFPROBE_PATH
});

console.log('✅ Worker pools инициализированы');

const app = express();
const asyncHandler = fn => (req, res, next) =>
  Promise.resolve(fn(req, res, next)).catch(next);
const PORT = process.env.PORT || 3000;

// Платформа и пути к бинарникам — из lib/config.js (переопределяются через env)
const { isWindows, isMac } = config;

console.log(`🖥️  Платформа: ${isWindows ? 'Windows' : (isMac ? 'macOS' : 'Linux/Unix')}`);

const { FFMPEG_PATH, FFPROBE_PATH, PSSUSPEND_PATH, YT_DLP_PATH } = config;

if (isWindows && PSSUSPEND_PATH) {
  windowsPause.setPath(PSSUSPEND_PATH);
  console.log('✅ Windows pause/resume готов');
}

console.log(`📹 FFmpeg путь: ${FFMPEG_PATH}`);
console.log(`📹 FFprobe путь: ${FFPROBE_PATH}`);
if (PSSUSPEND_PATH) {
  console.log(`PsSuspend путь: ${PSSUSPEND_PATH}`);
}

// Рабочие директории — из lib/config.js
const {
  APP_DIR, CACHE_DIR, CATALOG_DIR, FILE_INFO_CACHE_DIR, CLIENTS_DIR,
  TIMECODES_DIR, AUDIO_PREFS_DIR, HISTORY_DIR, SYNC_DIR,
  TMDB_CACHE_DIR, TMDB_DETAIL_CACHE_DIR, TRAFFIC_DIR, SUBTITLE_PREFS_DIR
} = config;

async function createMacOsRamDisk() {
  const RAMDISK_NAME = 'VidaaRAMDisk';
  const RAMDISK_PATH = `/Volumes/${RAMDISK_NAME}`;

  // Проверяем, существует ли уже RAM-диск
  if (fs.existsSync(RAMDISK_PATH)) {
    console.log(`⚡ RAM-диск уже существует: ${RAMDISK_PATH}`);
    return RAMDISK_PATH;
  }

  // Пробуем использовать готовый скрипт, если он существует
  const scriptPath = '/opt/Vidaa/create-ramdisk.sh';
  if (fs.existsSync(scriptPath)) {
    try {
      console.log(`🔧 Запуск скрипта создания RAM-диска: ${scriptPath}`);
      const { execSync } = require('child_process');
      execSync(`bash "${scriptPath}"`, { stdio: 'ignore', timeout: 10000 });

      // Проверяем, создался ли RAM-диск
      if (fs.existsSync(RAMDISK_PATH)) {
        console.log(`✅ RAM-диск создан через скрипт: ${RAMDISK_PATH}`);
        return RAMDISK_PATH;
      }
    } catch (e) {
      console.warn(`⚠️ Скрипт создания RAM-диска не сработал: ${e.message}`);
    }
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
    // Пытаемся создать RAM-диск автоматически
    console.log('🔍 RAM-диск не найден, пытаемся создать автоматически...');
    createMacOsRamDisk().then(ramPath => {
      if (ramPath && fs.existsSync(ramPath)) {
        HLS_DIR = ramPath;
        console.log(`⚡ HLS переключен на RAM-диск: ${HLS_DIR}`);
      } else {
        console.log(`💾 Не удалось создать RAM-диск, HLS использует обычный диск: ${HLS_DIR}`);
      }
    }).catch(e => {
      console.error(`❌ Ошибка создания RAM-диска: ${e.message}`);
    });

    // По умолчанию используем обычную папку (пока RAM-диск создается в фоне)
    HLS_DIR = path.join(APP_DIR, 'hls');
    console.log(`💾 Временно используется: ${HLS_DIR}`);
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

// Создаем основные директории при запуске
if (!fs.existsSync(APP_DIR)) fs.mkdirSync(APP_DIR, { recursive: true });
if (!fs.existsSync(CACHE_DIR)) fs.mkdirSync(CACHE_DIR, { recursive: true });
if (!fs.existsSync(HLS_DIR)) fs.mkdirSync(HLS_DIR, { recursive: true });
if (!fs.existsSync(CATALOG_DIR)) fs.mkdirSync(CATALOG_DIR, { recursive: true });
if (!fs.existsSync(FILE_INFO_CACHE_DIR)) fs.mkdirSync(FILE_INFO_CACHE_DIR, { recursive: true });
if (!fs.existsSync(CLIENTS_DIR)) fs.mkdirSync(CLIENTS_DIR, { recursive: true });
if (!fs.existsSync(TIMECODES_DIR)) fs.mkdirSync(TIMECODES_DIR, { recursive: true });
if (!fs.existsSync(AUDIO_PREFS_DIR)) fs.mkdirSync(AUDIO_PREFS_DIR, { recursive: true });
if (!fs.existsSync(HISTORY_DIR)) fs.mkdirSync(HISTORY_DIR, { recursive: true });
if (!fs.existsSync(SYNC_DIR)) fs.mkdirSync(SYNC_DIR, { recursive: true });
if (!fs.existsSync(TMDB_CACHE_DIR)) fs.mkdirSync(TMDB_CACHE_DIR, { recursive: true });
if (!fs.existsSync(TMDB_DETAIL_CACHE_DIR)) fs.mkdirSync(TMDB_DETAIL_CACHE_DIR, { recursive: true });
if (!fs.existsSync(TRAFFIC_DIR)) fs.mkdirSync(TRAFFIC_DIR, { recursive: true });
if (!fs.existsSync(SUBTITLE_PREFS_DIR)) fs.mkdirSync(SUBTITLE_PREFS_DIR, { recursive: true });
// ---- Контекст и сервисы ----
const ctx = createContext();
ctx.HLS_DIR = HLS_DIR;
ctx.version = version;
ctx.services.clients = createClientsService(ctx);
ctx.services.history = createHistoryService(ctx);
ctx.services.timecodes = createTimecodesService(ctx);
ctx.services.mediaPrefs = createMediaPrefsService(ctx);
ctx.services.sync = createSyncService(ctx);
ctx.services.traffic = createTrafficService(ctx);
ctx.services.tmdb = createTmdbService(ctx);
ctx.services.catalogs = createCatalogsService(ctx);
ctx.services.binaries = createBinariesService(ctx);
ctx.services.status = createStatusService(ctx);
ctx.services.fileInfo = createFileInfoService(ctx);
ctx.services.youtube = createYoutubeService(ctx);
ctx.services.hls = createHlsService(ctx);



ctx.middleware.requireAdmin = requireAdmin;
ctx.middleware.errorHandler = errorHandler;

const newStream = new Map();

// Кэши с ограничением размера и эвакуцией (lib/lru-cache.js),
// чтобы память не росла бесконечно с числом уникальных URL
const FFPROBE_CACHE_TTL = 24 * 60 * 60 * 1000; // 24 часа
const AUDIO_STREAMS_CACHE_TTL = 24 * 60 * 60 * 1000; // 24 часа
const ffprobeCache = new LRUCache(500, FFPROBE_CACHE_TTL);
const audioStreamsCache = new LRUCache(500, AUDIO_STREAMS_CACHE_TTL);

// ============ ХРАНИЛИЩА НА ДИСКЕ (lib/storage.js) ============
const clientStore = createJsonStore(CLIENTS_DIR, { label: 'clients' });
const timecodeStore = createJsonStore(TIMECODES_DIR, { label: 'timecodes' });
const fileInfoStore = createJsonStore(FILE_INFO_CACHE_DIR, { label: 'fileInfo' });
const audioPrefStore = createJsonStore(AUDIO_PREFS_DIR, { label: 'audioPrefs' });
const subtitlePrefStore = createJsonStore(SUBTITLE_PREFS_DIR, { label: 'subtitlePrefs' });
const historyStore = createJsonStore(HISTORY_DIR, { label: 'history' });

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
console.log(`📁 Таймкоды сохраняются в: ${TIMECODES_DIR}`);
console.log(`📁 Кэш файлов сохраняется в: ${FILE_INFO_CACHE_DIR}`);
console.log(`📁 Предпочтения аудио сохраняются в: ${AUDIO_PREFS_DIR}`);

// Очередь операций для каждого streamId
const operationQueue = new Map();

app.use(cors({
  origin: true,
  credentials: true,
  methods: 'GET, POST, PUT, DELETE, OPTIONS',
  allowedHeaders: 'Origin, X-Requested-With, Content-Type, Accept, Range, X-Admin-Token',
  exposedHeaders: 'Content-Length, Content-Range, X-Content-Duration'
}));

app.use((req, res, next) => {
  req.clientId = req.clientId;
  next();
});

app.use(express.json({ limit: '1mb' }));
app.use(createClientIdMiddleware(ctx));
app.use(compression());
app.use('/api', createHistoryRoutes(ctx));
app.use('/api', createClientsRoutes(ctx));
app.use('/api', createTimecodeRoutes(ctx));
app.use('/api', createMediaPrefsRoutes(ctx));
app.use('/api', createSyncRoutes(ctx));
app.use('/api', createTrafficRoutes(ctx));
app.use('/api', createCatalogsRoutes(ctx));
app.use('/api', createTmdbRoutes(ctx));
app.use(createStatusRoutes(ctx));
app.use('/api', createFileInfoRoutes(ctx));
app.use('/api/speedtest', createSpeedtestRoutes(ctx));
app.use(createMsxRoutes(ctx));
app.use(createProxyRoutes(ctx));
app.use('/', createHlsRoutes(ctx));
app.use('/', createYoutubeRoutes(ctx));
app.use(express.static('public'));
app.use('/hls', createTrafficTracker(ctx));

app.use('/hls', express.static(HLS_DIR));

// ============ ОСТАЛЬНЫЕ ЭНДПОИНТЫ ============

const activeStreams = new Map();

app.use((err, req, res, next) => {
  console.error(`❌ [${req.method} ${req.originalUrl}] Unhandled error:`, err);
  if (res.headersSent) return next(err);
  res.status(err.status || 500).json({
    success: false,
    error: err.message || 'Внутренняя ошибка сервера'
  });
});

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

process.on('exit', () => {
  ctx.services.clients.flushDirtyClients();
  ctx.services.traffic.flushTrafficToDisk();
  stopTorrServer();
  // Очищаем пулы воркеров
  jsonWorkerPool.destroy();
  gzipWorkerPool.destroy();
  ffprobeWorkerPool.destroy();
});

process.on('SIGINT', () => {
  ctx.services.clients.flushDirtyClients();
  ctx.services.traffic.flushTrafficToDisk();
  stopTorrServer();
  jsonWorkerPool.destroy();
  gzipWorkerPool.destroy();
  ffprobeWorkerPool.destroy();
  process.exit(0);
});

process.on('SIGTERM', () => {
  ctx.services.clients.flushDirtyClients();
  ctx.services.traffic.flushTrafficToDisk();
  stopTorrServer();
  jsonWorkerPool.destroy();
  gzipWorkerPool.destroy();
  ffprobeWorkerPool.destroy();
  process.exit(0);
});

const ModuleLoader = require('./module-loader.js');

const moduleLoader = new ModuleLoader({
  modulesDir: path.join(APP_DIR, 'modules'),
  registryUrl: 'https://cash94.github.io/registry.json',
  checkInterval: 30 * 60 * 1000,
  useSandbox: true
});

app.use(errorHandler);

async function startServer() {
  console.log(`📁 Каталоги сохраняются в: ${CATALOG_DIR}`);

  // Показываем информацию о загруженных каталогах
  const catalogsInfo = ctx.services.catalogs.getInfo();
  const loadedCatalogs = Object.entries(catalogsInfo)
    .filter(([_, info]) => info.exists)
    .map(([name, info]) => `${name} (${info.sizeFormatted})`);

  if (loadedCatalogs.length > 0) {
    console.log(`📚 Загруженные каталоги: ${loadedCatalogs.join(', ')}`);
  }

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

  console.log('🔍 Проверка yt-dlp...');
  const ytdlpAvailable = await ctx.services.binaries.checkYtDlp()
  if (!ytdlpAvailable) {
    console.log('\n⚠️  yt-dlp не найден!');
    console.log('📥 Установите yt-dlp:');
    if (isWindows) {
      console.log('  1. Скачайте yt-dlp.exe с https://github.com/yt-dlp/yt-dlp/releases');
      console.log(`  2. Поместите в папку: ${path.dirname(FFMPEG_PATH)}`);
    } else if (isMac) {
      console.log('  brew install yt-dlp');
      console.log('  или скачайте с https://github.com/yt-dlp/yt-dlp/releases');
      console.log(`  и поместите в папку: ${path.dirname(FFMPEG_PATH)}`);
    } else {
      console.log('  sudo curl -L https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp -o /usr/local/bin/yt-dlp');
      console.log('  sudo chmod a+rx /usr/local/bin/yt-dlp');
      console.log('  или поместите в папку /opt/Vidaa/ffmpeg/');
    }
    console.log('  YouTube функции будут недоступны до установки yt-dlp');
  } else {
    console.log('✅ yt-dlp найден');
  }

  // Инициализация каталогов
  ctx.services.catalogs.initialize();

  app.listen(PORT, () => {

    // Получаем реальный IP адрес
    const localIp = ctx.services.status.getLocalIpAddress()
    console.log(`\n🚀 TorrStream запущен на порту ${PORT}`);
    console.log(`🔒 Убедитесь, что порт ${PORT} открыт в брандмауэре`);
    console.log(`🌐 Адрес TorrStream в сети: http://${localIp}:${PORT}`);
    console.log(`📺 Вводить в приложении TorrStream или MSX на TV: http://${localIp}:${PORT}`);
    //console.log(`📺 Вводить в приложении MSX на TV: http://${localIp}:${PORT}`);
    // Дополнительная информация для пользователя
    //console.log(`💡 Для доступа с других устройств в сети используйте: http://${localIp}:${PORT}`);
    moduleLoader.attach(app, {
      APP_DIR, CACHE_DIR, HLS_DIR, version,
      activeStreams, formatBytes, getClientId: (req) => ctx.services.clients.getClientId(req), getLocalIpAddress: ctx.services.status.getLocalIpAddress
    });
    startTorrServerIfExists();
    console.log(`version: ${version}`);
  });
}

startServer();
