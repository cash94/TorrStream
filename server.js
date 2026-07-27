const version = 'TorrStream.1.0.36';
const express = require('express');
const cors = require('cors');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const https = require('https');
const http = require('http');
const os = require('os');
const zlib = require('zlib');
const windowsPause = require('./windows-pause.js');
const AdmZip = require('adm-zip');
const compression = require('compression');
const { Worker } = require('worker_threads');


// ============ ПУЛ WORKER THREADS ============
class WorkerPool {
  constructor(workerPath, maxWorkers = 4) {
    this.workerPath = workerPath;
    this.maxWorkers = maxWorkers;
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
      const worker = new Worker(this.workerPath);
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
const ffprobeWorkerPool = new WorkerPool(path.join(__dirname, 'workers/ffprobe-processor.js'), 4);

console.log('✅ Worker pools инициализированы');

const app = express();
const PORT = process.env.PORT || 3000;

// Определяем платформу
const isWindows = process.platform === 'win32';
const isMac = process.platform === 'darwin';

console.log(`🖥️  Платформа: ${isWindows ? 'Windows' : (isMac ? 'macOS' : 'Linux/Unix')}`);

// Пути к FFmpeg в зависимости от платформы
const FFMPEG_PATHS = {
  windows: {
    ffmpeg: 'C:\\Vidaa\\ffmpeg\\ffmpeg.exe',
    ffprobe: 'C:\\Vidaa\\ffmpeg\\ffprobe.exe',
    pssuspend: 'C:\\Vidaa\\ffmpeg\\pssuspend.exe'
  },
  mac: {
    ffmpeg: '/opt/Vidaa/ffmpeg/ffmpeg',
    ffprobe: '/opt/Vidaa/ffmpeg/ffprobe',
    pssuspend: null
  },
  linux: {
    ffmpeg: '/opt/Vidaa/ffmpeg/ffmpeg',
    ffprobe: '/opt/Vidaa/ffmpeg/ffprobe',
    pssuspend: null
  }
};

// Выбираем нужные пути
let FFMPEG_PATH, FFPROBE_PATH, PSSUSPEND_PATH;

if (isWindows) {
  FFMPEG_PATH = FFMPEG_PATHS.windows.ffmpeg;
  FFPROBE_PATH = FFMPEG_PATHS.windows.ffprobe;
  PSSUSPEND_PATH = FFMPEG_PATHS.windows.pssuspend;
} else if (isMac) {
  FFMPEG_PATH = FFMPEG_PATHS.mac.ffmpeg;
  FFPROBE_PATH = FFMPEG_PATHS.mac.ffprobe;
  PSSUSPEND_PATH = null;
} else {
  FFMPEG_PATH = FFMPEG_PATHS.linux.ffmpeg;
  FFPROBE_PATH = FFMPEG_PATHS.linux.ffprobe;
  PSSUSPEND_PATH = null;
}

if (isWindows && PSSUSPEND_PATH) {
  windowsPause.setPath(PSSUSPEND_PATH);
  console.log('✅ Windows pause/resume готов');
}

console.log(`📹 FFmpeg путь: ${FFMPEG_PATH}`);
console.log(`📹 FFprobe путь: ${FFPROBE_PATH}`);
if (PSSUSPEND_PATH) {
  console.log(`PsSuspend путь: ${PSSUSPEND_PATH}`);
}

// Путь к yt-dlp
let YT_DLP_PATH;
if (isWindows) {
  YT_DLP_PATH = path.join(path.dirname(FFMPEG_PATH), 'yt-dlp.exe');
} else if (isMac) {
  YT_DLP_PATH = path.join(path.dirname(FFMPEG_PATH), 'yt-dlp');
} else {
  YT_DLP_PATH = path.join(path.dirname(FFMPEG_PATH), 'yt-dlp');
}

// Используем домашний каталог пользователя
const HOME_DIR = os.homedir();
const APP_DIR = path.join(HOME_DIR, '.videoloop-server');
const CACHE_DIR = path.join(APP_DIR, 'cache');
//const HLS_DIR = path.join(APP_DIR, 'hls');
const CATALOG_DIR = path.join(APP_DIR, 'catalog');
const FILE_INFO_CACHE_DIR = path.join(APP_DIR, 'fileInfoCache');
const CLIENTS_DIR = path.join(APP_DIR, 'clients');
const TIMECODES_DIR = path.join(APP_DIR, 'timecodes');
const AUDIO_PREFS_DIR = path.join(APP_DIR, 'audioPrefs');
const HISTORY_DIR = path.join(APP_DIR, 'history');
const SYNC_DIR = path.join(APP_DIR, 'sync');
const TMDB_CACHE_DIR = path.join(APP_DIR, 'tmdbCache');
const TMDB_DETAIL_CACHE_DIR = path.join(APP_DIR, 'tmdbCacheDetails');
const TRAFFIC_DIR = path.join(APP_DIR, 'traffic');
const SUBTITLE_PREFS_DIR = path.join(APP_DIR, 'subtitlePrefs');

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

if (isWindows) {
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

const catalogsCache = new Map();
const tmdbCache = new Map();
const tmdbDetailCache = new Map();
const newStream = new Map();
const ffprobeCache = new Map();
const FFPROBE_CACHE_TTL = 10 * 60 * 144000; // 24 часа
const audioStreamsCache = new Map();
const AUDIO_STREAMS_CACHE_TTL = 10 * 60 * 144000; // 24 часа

// Функция получения клиента из кэша
function getClientFromCache(clientId) {
  const clientPath = path.join(CLIENTS_DIR, `${clientId}.json`);

  try {
    if (fs.existsSync(clientPath)) {
      const data = JSON.parse(fs.readFileSync(clientPath, 'utf8'));
      return data;
    }
  } catch (e) {
    console.error(`Ошибка чтения клиента ${clientId}:`, e.message);
  }
  return null;
}

// Функция сохранения клиента в кэш
function saveClientToCache(clientId, clientData) {
  const clientPath = path.join(CLIENTS_DIR, `${clientId}.json`);
  const tempPath = clientPath + '.tmp';

  try {
    fs.writeFileSync(tempPath, JSON.stringify(clientData, null, 2));
    fs.renameSync(tempPath, clientPath);
  } catch (e) {
    console.error(`Ошибка сохранения клиента ${clientId}:`, e.message);
  }
}

// Функция удаления клиента (если понадобится)
function deleteClientFromCache(clientId) {
  const clientPath = path.join(CLIENTS_DIR, `${clientId}.json`);
  try {
    if (fs.existsSync(clientPath)) {
      fs.unlinkSync(clientPath);
    }
  } catch (e) {
    console.error(`Ошибка удаления клиента ${clientId}:`, e.message);
  }
}

// Получить всех клиентов (для админки)
function getAllClients() {
  const clients = {};
  try {
    const files = fs.readdirSync(CLIENTS_DIR);
    for (const file of files) {
      if (file.endsWith('.json')) {
        const clientId = file.replace('.json', '');
        const clientData = getClientFromCache(clientId);
        if (clientData) {
          clients[clientId] = clientData;
        }
      }
    }
  } catch (e) {
    console.error('Ошибка чтения списка клиентов:', e);
  }
  return clients;
}

// Функция получения таймкода из кэша
function getTimecodeFromCache(clientId, hash, fileId) {
  const key = `${clientId}_${hash}_${fileId}`;
  const timecodePath = path.join(TIMECODES_DIR, `${key}.json`);

  try {
    if (fs.existsSync(timecodePath)) {
      const data = JSON.parse(fs.readFileSync(timecodePath, 'utf8'));
      return data;
    }
  } catch (e) {
    console.error(`Ошибка чтения таймкода ${key}:`, e.message);
  }
  return null;
}

// Функция сохранения таймкода в кэш
function saveTimecodeToCache(clientId, hash, fileId, timecode, duration) {
  const key = `${clientId}_${hash}_${fileId}`;
  const timecodePath = path.join(TIMECODES_DIR, `${key}.json`);
  const tempPath = timecodePath + '.tmp';

  const timecodeData = {
    clientId,
    hash,
    fileId,
    timecode,
    duration,
    timestamp: Date.now()
  };

  try {
    fs.writeFileSync(tempPath, JSON.stringify(timecodeData, null, 2));
    fs.renameSync(tempPath, timecodePath);
  } catch (e) {
    console.error(`Ошибка сохранения таймкода ${key}:`, e.message);
  }
}

// Функция удаления таймкода
function deleteTimecodeFromCache(clientId, hash, fileId) {
  const key = `${clientId}_${hash}_${fileId}`;
  const timecodePath = path.join(TIMECODES_DIR, `${key}.json`);
  try {
    if (fs.existsSync(timecodePath)) {
      fs.unlinkSync(timecodePath);
    }
  } catch (e) {
    console.error(`Ошибка удаления таймкода ${key}:`, e.message);
  }
}

// Получить все таймкоды клиента
function getClientTimecodesFromCache(clientId) {
  const timecodes = [];
  try {
    const files = fs.readdirSync(TIMECODES_DIR);
    for (const file of files) {
      if (file.endsWith('.json')) {
        const timecodeData = JSON.parse(fs.readFileSync(path.join(TIMECODES_DIR, file), 'utf8'));
        if (timecodeData.clientId === clientId) {
          timecodes.push(timecodeData);
        }
      }
    }
  } catch (e) {
    console.error('Ошибка чтения списка таймкодов:', e);
  }
  return timecodes;
}

// Функция получения информации из кэша
function getFileInfoFromCache(hash, fileId) {
  const cacheKey = `${hash}_${fileId}`;
  const cachePath = path.join(FILE_INFO_CACHE_DIR, `${cacheKey}.json`);

  try {
    if (fs.existsSync(cachePath)) {
      const data = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
      return data.data; // возвращаем только данные, без timestamp
    }
  } catch (e) {
    // Если файл поврежден - просто игнорируем
    console.error(`Ошибка чтения кэша ${cacheKey}:`, e.message);
  }
  return null;
}

// Функция сохранения информации в кэш
function saveFileInfoToCache(hash, fileId, data) {
  const cacheKey = `${hash}_${fileId}`;
  const cachePath = path.join(FILE_INFO_CACHE_DIR, `${cacheKey}.json`);
  const tempPath = cachePath + '.tmp';

  try {
    const cacheData = {
      data: data,
      timestamp: Date.now()
    };
    // Сначала пишем во временный файл
    fs.writeFileSync(tempPath, JSON.stringify(cacheData, null, 2));
    // Затем атомарно переименовываем
    fs.renameSync(tempPath, cachePath);
  } catch (e) {
    console.error(`Ошибка сохранения кэша ${cacheKey}:`, e.message);
  }
}

// Функция удаления из кэша (если понадобится)
function deleteFileInfoFromCache(hash, fileId) {
  const cacheKey = `${hash}_${fileId}`;
  const cachePath = path.join(FILE_INFO_CACHE_DIR, `${cacheKey}.json`);

  try {
    if (fs.existsSync(cachePath)) {
      fs.unlinkSync(cachePath);
      console.log(`🗑️ Удален кэш: ${cacheKey}`);
    }
  } catch (e) {
    console.error(`Ошибка удаления кэша ${cacheKey}:`, e.message);
  }
}

// Функция получения предпочтения аудио из кэша
function getAudioPrefFromCache(clientId, hash, fileId) {
  const key = `${clientId}_${hash}_${fileId}`;
  const audioPrefPath = path.join(AUDIO_PREFS_DIR, `${key}.json`);

  try {
    if (fs.existsSync(audioPrefPath)) {
      const data = JSON.parse(fs.readFileSync(audioPrefPath, 'utf8'));
      return data;
    }
  } catch (e) {
    console.error(`Ошибка чтения аудио предпочтения ${key}:`, e.message);
  }
  return null;
}

// Функция сохранения предпочтения аудио в кэш
function saveAudioPrefToCache(clientId, hash, fileId, audioTrack) {
  const key = `${clientId}_${hash}_${fileId}`;
  const audioPrefPath = path.join(AUDIO_PREFS_DIR, `${key}.json`);
  const tempPath = audioPrefPath + '.tmp';

  const audioPrefData = {
    clientId,
    hash,
    fileId,
    audioTrack,
    timestamp: Date.now()
  };

  try {
    fs.writeFileSync(tempPath, JSON.stringify(audioPrefData, null, 2));
    fs.renameSync(tempPath, audioPrefPath);
  } catch (e) {
    console.error(`Ошибка сохранения аудио предпочтения ${key}:`, e.message);
  }
}

// Функция удаления предпочтения аудио
function deleteAudioPrefFromCache(clientId, hash, fileId) {
  const key = `${clientId}_${hash}_${fileId}`;
  const audioPrefPath = path.join(AUDIO_PREFS_DIR, `${key}.json`);
  try {
    if (fs.existsSync(audioPrefPath)) {
      fs.unlinkSync(audioPrefPath);
    }
  } catch (e) {
    console.error(`Ошибка удаления аудио предпочтения ${key}:`, e.message);
  }
}

// Функция получения истории просмотра клиента
function getClientHistory(clientId) {
  const historyPath = path.join(HISTORY_DIR, `${clientId}.json`);

  try {
    if (fs.existsSync(historyPath)) {
      const data = JSON.parse(fs.readFileSync(historyPath, 'utf8'));
      // Убеждаемся, что структура правильная
      if (!data.history) data.history = [];
      return data;
    }
  } catch (e) {
    console.error(`Ошибка чтения истории клиента ${clientId}:`, e.message);
  }
  return { history: [], lastUpdated: Date.now() };
}

// Функция сохранения истории просмотра клиента
function saveClientHistory(clientId, historyData) {
  const historyPath = path.join(HISTORY_DIR, `${clientId}.json`);
  const tempPath = historyPath + '.tmp';

  const dataToSave = {
    history: historyData.history || [],
    lastUpdated: Date.now()
  };

  try {
    fs.writeFileSync(tempPath, JSON.stringify(dataToSave, null, 2));
    fs.renameSync(tempPath, historyPath);
    console.log(`💾 История сохранена для клиента ${clientId}: ${dataToSave.history.length} записей`);
  } catch (e) {
    console.error(`Ошибка сохранения истории клиента ${clientId}:`, e.message);
  }
}

// Функция добавления записи в историю
function addToHistory(clientId, tmdbId, title, mediaType, posterPath = null) {
  if (!tmdbId || !title) {
    console.error('Невозможно добавить в историю: отсутствует tmdbId или title');
    return false;
  }

  // Получаем текущую историю
  const historyData = getClientHistory(clientId);
  let historyList = historyData.history || [];

  // Проверяем, есть ли уже такая запись
  const existingIndex = historyList.findIndex(item =>
    item.tmdbId === String(tmdbId) && item.mediaType === mediaType
  );

  // Создаем новую запись
  const newEntry = {
    tmdbId: String(tmdbId),
    title: title,
    mediaType: mediaType,
    posterPath: posterPath,
    timestamp: Date.now(),
    watchedAt: new Date().toISOString()
  };

  // Если запись существует, удаляем её (чтобы переместить в начало)
  if (existingIndex !== -1) {
    historyList.splice(existingIndex, 1);
  }

  // Добавляем в начало списка
  historyList.unshift(newEntry);

  // Ограничиваем историю 100 записями
  if (historyList.length > 100) {
    historyList = historyList.slice(0, 100);
  }

  // Сохраняем
  saveClientHistory(clientId, { history: historyList });

  console.log(`📝 Добавлено в историю (${clientId}): ${title} (${mediaType})`);
  return true;
}

// Функция удаления записи из истории
function removeFromHistory(clientId, tmdbId, mediaType) {
  const historyData = getClientHistory(clientId);
  let historyList = historyData.history || [];

  const newHistory = historyList.filter(item =>
    !(item.tmdbId === String(tmdbId) && item.mediaType === mediaType)
  );

  if (newHistory.length !== historyList.length) {
    saveClientHistory(clientId, { history: newHistory });
    console.log(`🗑️ Удалено из истории (${clientId}): tmdbId=${tmdbId}, mediaType=${mediaType}`);
    return true;
  }

  return false;
}

// Функция очистки всей истории клиента
function clearClientHistory(clientId) {
  saveClientHistory(clientId, { history: [] });
  console.log(`🧹 История клиента ${clientId} очищена`);
  return true;
}

// Конфигурация каталогов для загрузки
const CATALOG_SOURCES = {
  movie: 'https://cash94.github.io/releases/movies_id.json',
  tv: 'https://cash94.github.io/releases/tv_id.json',
  cartoons_tv: 'https://cash94.github.io/releases/cartoons_tv_id.json',
  cartoons: 'https://cash94.github.io/releases/cartoons_id.json',
  anime: 'https://cash94.github.io/releases/anime_id.json',
  quadhd: 'https://cash94.github.io/releases/4k_id.json',
  legends: 'https://cash94.github.io/releases/legends_id.json'
};

// ============ ВСПОМОГАТЕЛЬНЫЕ ФУНКЦИИ (ПЕРЕНЕСЕНЫ В НАЧАЛО) ============

// Вспомогательная функция для форматирования байт
function formatBytes(bytes) {
  if (bytes === 0 || !bytes) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
}

// Вспомогательная функция для получения отображаемого имени каталога
function getCatalogDisplayName(name) {
  const names = {
    movie: '🎬 Фильмы',
    tv: '📺 Сериалы',
    cartoons: '🦊 Мультфильмы',
    cartoons_tv: '🐼 Мультсериалы',
    anime: '🌸 Аниме',
    quadhd: '🎞️ QuadHD (4K)',
    legends: '🏆 Легенды'
  };
  return names[name] || name;
}

// Функция для получения информации о каталогах
function getCatalogsInfo() {
  const catalogs = {};

  for (const name of Object.keys(CATALOG_SOURCES)) {
    const filePath = path.join(CATALOG_DIR, `${name}.json`);

    try {
      if (fs.existsSync(filePath)) {
        const stats = fs.statSync(filePath);
        const fileSize = stats.size;

        // Читаем первые несколько байт для определения количества элементов (опционально)
        let itemCount = null;
        try {
          const content = fs.readFileSync(filePath, 'utf8');
          const data = JSON.parse(content);
          itemCount = data.items ? data.items.length : (Array.isArray(data) ? data.length : null);
        } catch (e) {
          // Игнорируем ошибки парсинга для подсчета
        }

        catalogs[name] = {
          exists: true,
          size: fileSize,
          sizeFormatted: formatBytes(fileSize),
          lastModified: stats.mtimeMs,
          lastModifiedISO: new Date(stats.mtimeMs).toISOString(),
          itemCount
        };
      } else {
        catalogs[name] = {
          exists: false
        };
      }
    } catch (error) {
      catalogs[name] = {
        exists: false,
        error: error.message
      };
    }
  }

  return catalogs;
}

// Функция для загрузки и распаковки gzip файла
async function downloadAndExtractGzip(url, outputPath) {
  return new Promise((resolve, reject) => {
    console.log(`📥 Загрузка каталога: ${url}`);
    const protocol = url.startsWith('https') ? https : http;

    const request = protocol.get(url, (response) => {
      if (response.statusCode !== 200) {
        reject(new Error(`HTTP ${response.statusCode}: ${response.statusMessage}`));
        return;
      }

      const tempPath = outputPath + '.gz';
      const fileStream = fs.createWriteStream(tempPath);

      response.pipe(fileStream);

      fileStream.on('finish', async () => {
        fileStream.close();
        console.log(`📦 Файл загружен, распаковка через Worker Thread...`);

        try {
          await gzipWorkerPool.run({
            type: 'gunzip',
            inputPath: tempPath,
            outputPath: outputPath
          });

          // Удаляем временный gzip файл
          try { fs.unlinkSync(tempPath); } catch (e) { }

          console.log(`✅ Каталог распакован и сохранен: ${outputPath}`);

          await formatJsonFile(outputPath);
          resolve(outputPath);
        } catch (err) {
          reject(new Error(`Ошибка распаковки gzip: ${err.message}`));
        }
      });

      fileStream.on('error', reject);
    });

    request.on('error', reject);
    request.setTimeout(30000, () => {
      request.destroy();
      reject(new Error('Таймаут загрузки'));
    });
  });
}

// Функция для форматирования JSON файла
async function formatJsonFile(filePath) {
  try {
    console.log(`📝 Форматирование JSON: ${filePath}`);
    const content = fs.readFileSync(filePath, 'utf8');

    const result = await jsonWorkerPool.run({
      type: 'parseAndClean',
      content: content
    });

    if (result.success) {
      if (result.data.items && Array.isArray(result.data.items)) {
        console.log(`   Добавлено all_index: ${result.data.all_index}`);
        console.log(`   Добавлено num_index для ${result.itemCount} элементов`);
      }
      const formatted = JSON.stringify(result.data, null, 2);
      fs.writeFileSync(filePath, formatted, 'utf8');
      console.log(`✅ JSON отформатирован: ${filePath}`);
      return filePath;
    } else {
      throw new Error(result.error);
    }
  } catch (error) {
    console.error(`❌ Ошибка форматирования JSON: ${error.message}`);
    throw error;
  }
}

// Рекурсивная очистка ключей от пробелов и добавление индексов
// function cleanJsonKeys(obj) {
//   if (Array.isArray(obj)) {
//     return obj.map(item => cleanJsonKeys(item));
//   } else if (obj !== null && typeof obj === 'object') {
//     const cleaned = {};

//     // Проверяем, есть ли у объекта свойство items (для корневого объекта каталога)
//     if (obj.items && Array.isArray(obj.items)) {
//       // Добавляем общее количество элементов
//       cleaned.all_index = obj.items.length;

//       // Обрабатываем каждый элемент в items
//       cleaned.items = obj.items.map((item, index) => {
//         // Создаем новый объект с добавленным num_index
//         const itemWithIndex = {
//           num_index: index,
//           ...item
//         };

//         // Рекурсивно очищаем ключи внутри элемента
//         return cleanJsonKeys(itemWithIndex);
//       });

//       // Копируем остальные свойства объекта (если есть)
//       for (const [key, value] of Object.entries(obj)) {
//         if (key !== 'items') {
//           cleaned[key.trim()] = cleanJsonKeys(value);
//         }
//       }
//     } else {
//       // Если нет items, просто очищаем ключи как обычно
//       for (const [key, value] of Object.entries(obj)) {
//         // Если значение - объект или массив, рекурсивно обрабатываем
//         if (value !== null && typeof value === 'object') {
//           cleaned[key.trim()] = cleanJsonKeys(value);
//         } else {
//           cleaned[key.trim()] = value;
//         }
//       }
//     }

//     return cleaned;
//   }
//   return obj;
// }

// Функция для загрузки всех каталогов
async function updateAllCatalogs() {
  console.log('🔄 Начало обновления каталогов...');
  const results = {
    success: [],
    failed: []
  };

  for (const [name, url] of Object.entries(CATALOG_SOURCES)) {
    const outputPath = path.join(CATALOG_DIR, `${name}.json`);

    try {
      await downloadAndExtractGzip(url, outputPath);
      results.success.push(name);
    } catch (error) {
      console.error(`❌ Ошибка загрузки каталога ${name}:`, error.message);
      results.failed.push({ name, error: error.message });
    }
  }

  console.log(`📊 Результат обновления каталогов: +${results.success.length}, -${results.failed.length}`);
  console.log('🔄 Обновление каталогов в RAM...');
  for (const name of results.success) {
    loadCatalogToRAM(name);
  }
  return results;
}

function loadCatalogToRAM(name) {
  const filePath = path.join(CATALOG_DIR, `${name}.json`);
  try {
    if (fs.existsSync(filePath)) {
      const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      catalogsCache.set(name, data);
      console.log(`🧠 Каталог ${name} загружен в RAM (${data.items ? data.items.length : 0} элементов)`);
    }
  } catch (e) {
    console.error(`❌ Ошибка загрузки каталога ${name} в RAM:`, e.message);
  }
}

// Функция получения из кэша (с фолбэком на диск, если в RAM нет)
function getCatalogFromRAM(name) {
  if (catalogsCache.has(name)) {
    return catalogsCache.get(name);
  }
  // Если вдруг нет в RAM, пробуем загрузить
  loadCatalogToRAM(name);
  return catalogsCache.get(name) || null;
}

// Функция для проверки и загрузки каталогов при старте
async function initializeCatalogs() {
  console.log('🔍 Проверка наличия каталогов...');

  const existingFiles = fs.readdirSync(CATALOG_DIR);
  const requiredFiles = Object.keys(CATALOG_SOURCES).map(name => `${name}.json`);
  const missingFiles = requiredFiles.filter(file => !existingFiles.includes(file));

  if (missingFiles.length > 0) {
    console.log(`📦 Отсутствуют файлы: ${missingFiles.join(', ')}`);
    console.log('🚀 Начинаем первоначальную загрузку каталогов...');
    await updateAllCatalogs();
  } else {
    console.log('✅ Все каталоги уже загружены');
    // Даже если каталоги есть, можно проверить и дополнить кэш TMDB
    //console.log('🔄 Проверяем кэш TMDB...');
    //for (const name of Object.keys(CATALOG_SOURCES)) {
    //await cacheCatalogTmdbData(name);
    // Небольшая задержка между каталогами
    //await new Promise(resolve => setTimeout(resolve, 500));
    //}
  }

  console.log('🧠 Загружаем каталоги в оперативную память...');
  for (const name of Object.keys(CATALOG_SOURCES)) {
    loadCatalogToRAM(name);
  }

  // дополнить кэш TMDB
  console.log('🧠 Загружаем существующий TMDB кэш в RAM...');
  loadTmdbBasicToRAM();
  loadTmdbDetailsToRAM();

  // Запускаем фоновое скачивание и обновление архивов
  downloadAndExtractTmdbCache();
  downloadAndExtractTmdbCacheDetails();
}

// Загрузка только БАЗОВОГО кэша TMDB в RAM
async function loadTmdbBasicToRAM() {
  try {
    if (!fs.existsSync(TMDB_CACHE_DIR)) return;
    const files = await fs.promises.readdir(TMDB_CACHE_DIR);
    const jsonFiles = files.filter(f => f.endsWith('.json'));

    const CHUNK_SIZE = 100; // Обрабатываем по 100 файлов за раз
    let loaded = 0;

    for (let i = 0; i < jsonFiles.length; i += CHUNK_SIZE) {
      const chunk = jsonFiles.slice(i, i + CHUNK_SIZE);

      // Параллельно читаем чанк из 100 файлов
      await Promise.all(chunk.map(async (file) => {
        try {
          const filePath = path.join(TMDB_CACHE_DIR, file);
          const content = await fs.promises.readFile(filePath, 'utf8');
          const data = JSON.parse(content);
          const key = file.replace('.json', '');
          tmdbCache.set(key, data.data || data);
          loaded++;
        } catch (e) { /* Игнорируем битые файлы */ }
      }));

      // ⚡ КЛЮЧЕВОЙ МОМЕНТ: Отдаем управление Event Loop'у
      // Это позволяет серверу обрабатывать запросы между чанками!
      await new Promise(resolve => setImmediate(resolve));
    }

    console.log(`   ✅ TMDB базовый кэш: загружено ${loaded} записей`);
  } catch (e) {
    console.error('   ❌ Ошибка загрузки TMDB базового кэша:', e.message);
  }
}

// Загрузка только ДЕТАЛЬНОГО кэша TMDB в RAM (асинхронно, чанками)
async function loadTmdbDetailsToRAM() {
  try {
    if (!fs.existsSync(TMDB_DETAIL_CACHE_DIR)) return;
    const files = await fs.promises.readdir(TMDB_DETAIL_CACHE_DIR);
    const jsonFiles = files.filter(f => f.endsWith('.json'));

    const CHUNK_SIZE = 100;
    let loaded = 0;

    for (let i = 0; i < jsonFiles.length; i += CHUNK_SIZE) {
      const chunk = jsonFiles.slice(i, i + CHUNK_SIZE);

      await Promise.all(chunk.map(async (file) => {
        try {
          const filePath = path.join(TMDB_DETAIL_CACHE_DIR, file);
          const content = await fs.promises.readFile(filePath, 'utf8');
          const data = JSON.parse(content);
          const key = file.replace('.json', '');
          tmdbDetailCache.set(key, data);
          loaded++;
        } catch (e) { /* Игнорируем битые файлы */ }
      }));

      await new Promise(resolve => setImmediate(resolve));
    }

    console.log(`   ✅ TMDB детальный кэш: загружено ${loaded} записей`);
  } catch (e) {
    console.error('   ❌ Ошибка загрузки TMDB детального кэша:', e.message);
  }
}

// Загрузка всех TMDB файлов в оперативную память
function loadTmdbToRAM() {
  console.log('🧠 Загрузка TMDB кэша в оперативную память...');
  let loadedBase = 0;
  let loadedDetail = 0;

  // Загружаем базовый кэш
  try {
    if (fs.existsSync(TMDB_CACHE_DIR)) {
      const files = fs.readdirSync(TMDB_CACHE_DIR);
      for (const file of files) {
        if (file.endsWith('.json')) {
          const key = file.replace('.json', '');
          // Пропускаем, если уже в памяти
          if (tmdbCache.has(key)) continue;

          try {
            const filePath = path.join(TMDB_CACHE_DIR, file);
            const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
            tmdbCache.set(key, data.data || data);
            loadedBase++;
          } catch (e) { }
        }
      }
      console.log(`   ✅ TMDB базовый кэш: загружено ${loadedBase} новых записей (всего в RAM: ${tmdbCache.size})`);
    }
  } catch (e) {
    console.error('   ❌ Ошибка загрузки TMDB кэша:', e.message);
  }

  // Загружаем детальный кэш
  try {
    if (fs.existsSync(TMDB_DETAIL_CACHE_DIR)) {
      const files = fs.readdirSync(TMDB_DETAIL_CACHE_DIR);
      for (const file of files) {
        if (file.endsWith('.json')) {
          const key = file.replace('.json', '');
          // Пропускаем, если уже в памяти
          if (tmdbDetailCache.has(key)) continue;

          try {
            const filePath = path.join(TMDB_DETAIL_CACHE_DIR, file);
            const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
            tmdbDetailCache.set(key, data);
            loadedDetail++;
          } catch (e) { }
        }
      }
      console.log(`   ✅ TMDB детальный кэш: загружено ${loadedDetail} новых записей (всего в RAM: ${tmdbDetailCache.size})`);
    }
  } catch (e) {
    console.error('   ❌ Ошибка загрузки TMDB деталей:', e.message);
  }
}

// Сохранение одной записи TMDB в RAM (вызывается при новых запросах)
function saveTmdbToRAM(mediaType, id, data, isDetail = false) {
  const key = `${mediaType}_${id}`;
  if (isDetail) {
    tmdbDetailCache.set(key, data);
  } else {
    tmdbCache.set(key, data);
  }
}

// Получение из RAM
function getTmdbFromRAM(mediaType, id, isDetail = false) {
  const key = `${mediaType}_${id}`;
  if (isDetail) {
    return tmdbDetailCache.get(key) || null;
  }
  return tmdbCache.get(key) || null;
}

function extractZipAsync(zipPath, extractTo) {
  return new Promise((resolve, reject) => {
    const { exec } = require('child_process');

    let command;
    if (isWindows) {
      // Windows: используем tar (встроен в Windows 10+) или PowerShell
      // tar -xf "archive.zip" -C "destination"
      command = `tar -xf "${zipPath}" -C "${extractTo}"`;
    } else {
      // Linux/macOS: используем unzip
      command = `unzip -o "${zipPath}" -d "${extractTo}"`;
    }
    exec(command, { timeout: 60000 }, (error, stdout, stderr) => {
      if (error) {
        // Если системная утилита не найдена, fallback на AdmZip (синхронно, но с предупреждением)
        console.warn('⚠️ Системная утилита не найдена, используем AdmZip (может подвиснуть)...');
        try {
          const zip = new AdmZip(zipPath);
          zip.extractAllTo(extractTo, true);
          resolve();
        } catch (e) {
          reject(new Error(`Ошибка распаковки: ${e.message}`));
        }
        return;
      }
      resolve();
    });
  });
}

// Функция для загрузки и распаковки TMDB кэша
async function downloadAndExtractTmdbCache() {
  const ZIP_URL = 'https://cash94.github.io/msx/cache/tmdbCache.json';
  const tempZip = path.join(APP_DIR, 'tmdbCache.zip');
  console.log('📥 Скачивание ZIP-архива TMDB кэша...');

  return new Promise((resolve, reject) => {
    const protocol = ZIP_URL.startsWith('https') ? https : http;
    const req = protocol.get(ZIP_URL, (res) => {
      if (res.statusCode !== 200) {
        reject(new Error(`Ошибка HTTP ${res.statusCode}`));
        return;
      }

      const fileStream = fs.createWriteStream(tempZip);
      res.pipe(fileStream);

      fileStream.on('finish', async () => {
        fileStream.close();
        console.log('📦 Распаковка ZIP...');

        try {
          // Асинхронная распаковка через системную утилиту
          await extractZipAsync(tempZip, TMDB_CACHE_DIR);

          // Удаляем временный ZIP
          try { fs.unlinkSync(tempZip); } catch (e) { }

          console.log(`✅ ZIP распакован в ${TMDB_CACHE_DIR}`);

          // 🧠 Загружаем распакованные данные в RAM
          loadTmdbBasicToRAM();

          resolve({ success: true });
        } catch (err) {
          reject(new Error(`Ошибка распаковки: ${err.message}`));
        }
      });

      fileStream.on('error', reject);
    });

    req.on('error', reject);
    req.setTimeout(60000, () => {
      req.destroy();
      reject(new Error('Таймаут загрузки'));
    });
  });
}

// Функция для загрузки и распаковки TMDB кэша деталей (АСИНХРОННАЯ)
async function downloadAndExtractTmdbCacheDetails() {
  const ZIP_URL = 'http://vidaa.hnar.online/cachedetails.json';
  const tempZip = path.join(APP_DIR, 'tmdbCacheDetails.zip');
  console.log('📥 Скачивание ZIP-архива TMDB кэша деталей...');

  return new Promise((resolve, reject) => {
    const protocol = ZIP_URL.startsWith('https') ? https : http;
    const req = protocol.get(ZIP_URL, (res) => {
      if (res.statusCode !== 200) {
        reject(new Error(`Ошибка HTTP ${res.statusCode}`));
        return;
      }

      const fileStream = fs.createWriteStream(tempZip);
      res.pipe(fileStream);

      fileStream.on('finish', async () => {
        fileStream.close();
        console.log('📦 Распаковка ZIP деталей...');

        try {
          await extractZipAsync(tempZip, TMDB_DETAIL_CACHE_DIR);

          try { fs.unlinkSync(tempZip); } catch (e) { }

          console.log(`✅ ZIP деталей распакован в ${TMDB_DETAIL_CACHE_DIR}`);

          // 🧠 Перезагружаем RAM после распаковки деталей
          loadTmdbDetailsToRAM();

          resolve({ success: true });
        } catch (err) {
          reject(new Error(`Ошибка распаковки: ${err.message}`));
        }
      });

      fileStream.on('error', reject);
    });

    req.on('error', reject);
    req.setTimeout(60000, () => {
      req.destroy();
      reject(new Error('Таймаут загрузки'));
    });
  });
}

// Генерация или получение clientId
function getClientId(req) {
  // Проверяем наличие clientId в запросе (GET параметр или POST тело)
  let existingClientId = null;

  if (req.query && req.query.clientId) {
    existingClientId = req.query.clientId;
  } else if (req.body && req.body.clientId) {
    existingClientId = req.body.clientId;
  }

  // Если clientId найден, возвращаем его
  if (existingClientId) {
    return existingClientId;
  }

  const userAgent = req.headers['user-agent'] || 'unknown';

  let ip = req.headers['x-forwarded-for'] ||
    req.ip ||
    req.connection.remoteAddress ||
    'unknown';

  if (ip.includes(',')) {
    ip = ip.split(',')[0].trim();
  }

  ip = ip.replace(/^::ffff:/, '');

  const acceptLanguage = req.headers['accept-language'] || 'unknown';

  const clientData = `${ip}-${userAgent}-${acceptLanguage}`;
  const clientId = crypto.createHash('md5').update(clientData).digest('hex');

  // Пытаемся получить клиента из кэша
  let client = getClientFromCache(clientId);

  if (!client) {
    client = {
      firstSeen: Date.now(),
      userAgent,
      ip,
      acceptLanguage,
      lastSeen: Date.now(),
      torrentServer: null,
      authEnabled: false
    };
    console.log(`🆕 Новый клиент: ${clientId} (IP: ${ip})`);
    saveClientToCache(clientId, client);
  } else {
    // Обновляем существующего
    client.lastSeen = Date.now();
    client.ip = ip;
    saveClientToCache(clientId, client);
  }

  return clientId;
}

console.log(`📁 Директория приложения: ${APP_DIR}`);
console.log(`📁 HLS директория: ${HLS_DIR}`);
console.log(`📁 Таймкоды сохраняются в: ${TIMECODES_DIR}`);
console.log(`📁 Кэш файлов сохраняется в: ${FILE_INFO_CACHE_DIR}`);
console.log(`📁 Предпочтения аудио сохраняются в: ${AUDIO_PREFS_DIR}`);

// Очередь операций для каждого streamId
const operationQueue = new Map();

async function queueOperation(streamId, operation) {
  if (!operationQueue.has(streamId)) {
    operationQueue.set(streamId, Promise.resolve());
  }

  const queue = operationQueue.get(streamId);
  const result = queue.then(() => operation()).catch(err => {
    console.error(`[${streamId}] Ошибка в очереди:`, err);
    return Promise.reject(err);
  });

  operationQueue.set(streamId, result.catch(() => { }));
  return result;
}

function cleanupStreamDir(streamId, outputDir) {
  return new Promise((resolve) => {
    console.log(`[${streamId}] Очистка директории: ${outputDir}`);
    if (fs.existsSync(outputDir)) {
      fs.rm(outputDir, { recursive: true, force: true }, (err) => {
        if (err) console.error(`[${streamId}] Ошибка удаления:`, err);
        else console.log(`[${streamId}] Директория удалена`);
        resolve();
      });
    } else {
      resolve();
    }
  });
}

function killFfmpegProcess(process, streamId) {
  return new Promise((resolve) => {
    if (!process) return resolve();

    // 1. БУДИМ процесс, если он на паузе (SIGSTOP) в Linux
    if (!isWindows) {
      try { process.kill('SIGCONT'); } catch (e) { /* Игнорируем, если уже мертв */ }
    } else if (isWindows && windowsPause) {
      const stream = activeStreams.get(streamId);
      if (stream && stream.isPaused) {
        windowsPause.resume(process.pid).catch(() => { });
      }
    }

    console.log(`[${streamId}] Принудительное завершение FFmpeg (SIGKILL)`);
    try { process.kill('SIGKILL'); } catch (e) { }

    setTimeout(resolve, 100);
  });
}

// Очистка старых потоков
setInterval(() => {
  const now = Date.now();

  // Очистка активных потоков по таймауту
  for (const [streamId, stream] of activeStreams.entries()) {
    const lastActivity = stream.lastActivity || stream.startTime;
    const inactiveTime = now - lastActivity;

    // Если поток неактивен более 40 секунд - убиваем
    if (inactiveTime > 40 * 1000) {
      console.log(`🧹 [${streamId}] Автоочистка неактивного потока (неактивен ${Math.floor(inactiveTime / 1000)}с)`);

      if (stream.process) {
        killFfmpegProcess(stream.process, streamId);
      }

      // Удаляем директорию
      if (stream.outputDir) {
        fs.rm(stream.outputDir, { recursive: true, force: true }, (err) => {
          if (err) console.error(`❌ Ошибка удаления ${streamId}:`, err);
        });
      }

      activeStreams.delete(streamId);
    }
  }
}, 30000); // Каждые 30 секунд

// Очистка orphan-директорий (которые остались без потока в activeStreams)
setInterval(() => {
  if (!fs.existsSync(HLS_DIR)) return;
  const now = Date.now();
  fs.readdir(HLS_DIR, (err, files) => {
    if (err) return;
    files.forEach(file => {
      const filePath = path.join(HLS_DIR, file);
      try {
        const stat = fs.statSync(filePath);
        if (!stat.isDirectory()) return;
        const stream = activeStreams.get(file);

        // 🆕 Проверяем, не находится ли директория в процессе создания
        const isCreating = newStream.has(file);

        if (!stream && !isCreating) {
          console.log(`🧹 [${file}] Удаление orphan-директории`);
          fs.rm(filePath, { recursive: true, force: true }, () => { });
        } else if (!stream && isCreating) {
          console.log(`⏳ [${file}] Пропуск удаления: поток в процессе создания (newStream)`);
        }
        // Если есть в activeStreams, но неактивен более 40 секунд - тоже удаляем
        else {
          const lastActivity = stream.lastActivity || stream.startTime;
          const inactiveTime = now - lastActivity;

          if (inactiveTime > 40 * 1000) {
            console.log(`🧹 [${file}] Удаление неактивной директории (${Math.floor(inactiveTime / 1000)}с)`);

            if (stream.process) {
              killFfmpegProcess(stream.process, streamId); // ✅ Разбудит и убьет
            }
            activeStreams.delete(file);
            fs.rm(filePath, { recursive: true, force: true }, () => { });
          }
        }

      } catch (e) {
        // Игнорируем ошибки
      }
    });
  });
}, 30000);

// ============ ФУНКЦИИ ДЛЯ YOUTUBE (YT-DLP) ============

// Проверка наличия yt-dlp
function checkYtDlp() {
  return new Promise((resolve) => {
    if (fs.existsSync(YT_DLP_PATH)) {
      const ytdlp = spawn(YT_DLP_PATH, ['--version']);
      ytdlp.on('error', () => resolve(false));
      ytdlp.on('exit', (code) => resolve(code === 0));
      ytdlp.on('close', (code) => resolve(code === 0));
    } else {
      const ytdlp = spawn('yt-dlp', ['--version']);
      ytdlp.on('error', () => resolve(false));
      ytdlp.on('exit', (code) => resolve(code === 0));
    }
  });
}

// Получение прямого URL для стриминга YouTube видео (поддержка раздельных потоков)
async function getYoutubeStreamUrl(url, quality = 'best') {
  return new Promise((resolve, reject) => {
    // Используем автовыбор качества вместо фиксированного 'b'
    let format;
    if (quality === 'audio') {
      format = 'bestaudio';
    } else if (quality === 'worst') {
      format = 'worst';
    } else {
      // Автовыбор: лучшее видео до 1080p + лучшее аудио
      format = 'bestvideo[height<=1080]+bestaudio/best[height<=1080]';
    }

    // Используем -j для получения JSON со всеми данными
    const ytdlp = fs.existsSync(YT_DLP_PATH)
      ? spawn(YT_DLP_PATH, ['-j', '-f', format, '--no-playlist', url])
      : spawn('yt-dlp', ['-j', '-f', format, '--no-playlist', url]);

    let output = '';
    let error = '';

    ytdlp.stdout.on('data', (data) => {
      output += data.toString();
    });

    ytdlp.stderr.on('data', (data) => {
      error += data.toString();
      // Не фатальные предупреждения не считаем ошибкой
      if (!data.toString().includes('WARNING')) {
        console.error(`yt-dlp stderr: ${data}`);
      }
    });

    ytdlp.on('close', (code) => {
      if (code !== 0 && !output) {
        reject(new Error(`yt-dlp error: ${error}`));
        return;
      }

      try {
        const info = JSON.parse(output);

        // Определяем URL для стрима
        let streamUrl;
        let hasSeparateAudio = false;
        let audioUrl = null;

        // Проверяем, есть ли раздельные форматы (bestvideo+bestaudio)
        if (info.requested_formats && info.requested_formats.length > 1) {
          // Раздельные видео и аудио
          const videoFormat = info.requested_formats.find(f => f.vcodec !== 'none');
          const audioFormat = info.requested_formats.find(f => f.acodec !== 'none');

          if (videoFormat && audioFormat) {
            streamUrl = videoFormat.url;
            audioUrl = audioFormat.url;
            hasSeparateAudio = true;
            console.log(`[DEBUG] Раздельные потоки: видео ${videoFormat.height}p, аудио ${audioFormat.abr}kbps`);
          } else {
            streamUrl = info.url;
          }
        } else {
          // Объединённый поток
          streamUrl = info.url;
        }

        // Определяем реальное качество
        let actualQuality = 'unknown';
        if (info.requested_formats) {
          const videoFormat = info.requested_formats.find(f => f.vcodec !== 'none');
          if (videoFormat && videoFormat.height) {
            actualQuality = `${videoFormat.height}p`;
          }
        } else if (info.height) {
          actualQuality = `${info.height}p`;
        } else if (info.resolution) {
          actualQuality = info.resolution;
        }

        console.log(`[DEBUG] Выбранное качество: ${actualQuality}`);

        resolve({
          url: streamUrl,
          audioUrl: audioUrl,
          duration: info.duration,
          durationString: info.duration_string,
          resolution: actualQuality,
          hasSeparateAudio: hasSeparateAudio,
          isAudioOnly: quality === 'audio' || (info.acodec && !info.vcodec),
          formatInfo: {
            videoCodec: info.requested_formats?.[0]?.vcodec || info.vcodec,
            audioCodec: info.requested_formats?.[1]?.acodec || info.acodec,
            fps: info.requested_formats?.[0]?.fps || info.fps
          }
        });
      } catch (err) {
        reject(new Error(`Failed to parse JSON: ${err.message}`));
      }
    });

    ytdlp.on('error', (err) => {
      reject(new Error(`Failed to run yt-dlp: ${err.message}`));
    });

    setTimeout(() => {
      if (!ytdlp.killed) {
        ytdlp.kill('SIGKILL');
        reject(new Error('yt-dlp timeout getting stream URL'));
      }
    }, 30000); // Увеличил таймаут до 30 секунд
  });
}

// Создание HLS потока для YouTube видео (с поддержкой раздельных потоков)
async function createYoutubeHLSStream(youtubeUrl, streamId, startTime = null, quality = 'best') {
  const outputDir = path.join(HLS_DIR, streamId);
  const playlistPath = path.join(outputDir, 'playlist.m3u8');
  const initPath = path.join(outputDir, 'init.mp4');
  const segmentPath = path.join(outputDir, 'segment%d.mp4');

  let streamData;
  try {
    streamData = await getYoutubeStreamUrl(youtubeUrl, quality);
    console.log(`[${streamId}] 🔗 Получен URL стрима: ${streamData.url.substring(0, 100)}...`);
    if (streamData.hasSeparateAudio) {
      console.log(`[${streamId}] 🔗 Отдельный аудио поток: ${streamData.audioUrl.substring(0, 100)}...`);
    }
    console.log(`[${streamId}] 📊 Качество: ${streamData.resolution}, Длительность: ${streamData.durationString}`);
  } catch (err) {
    throw new Error(`Failed to get stream URL: ${err.message}`);
  }

  if (fs.existsSync(outputDir)) {
    await cleanupStreamDir(streamId, outputDir);
  }
  fs.mkdirSync(outputDir, { recursive: true });

  const seekInfo = startTime ? ` (начало с ${startTime.toFixed(2)}s)` : '';
  console.log(`[${streamId}] Создание HLS потока для YouTube: ${youtubeUrl}${seekInfo}`);

  const ffmpegArgs = [];

  if (startTime && startTime > 0) {
    ffmpegArgs.push('-ss', startTime.toFixed(3));
  }

  ffmpegArgs.push(
    '-analyzeduration', '2000000',
    '-probesize', '4000000',
    '-readrate', '1',
    '-fflags', '+genpts+igndts+discardcorrupt',
    '-reconnect', '1',
    '-reconnect_streamed', '1',
    '-reconnect_delay_max', '5'
  );

  // Добавляем видео вход
  ffmpegArgs.push('-i', streamData.url);

  // Если есть отдельный аудио поток, добавляем его
  if (streamData.hasSeparateAudio && streamData.audioUrl) {
    ffmpegArgs.push('-i', streamData.audioUrl);
  }

  // Маппинг потоков
  ffmpegArgs.push('-map', '0:v:0');

  if (streamData.hasSeparateAudio && streamData.audioUrl) {
    ffmpegArgs.push('-map', '1:a:0');
  } else {
    ffmpegArgs.push('-map', '0:a:0');
  }

  ffmpegArgs.push(
    '-map', '-0:s',
    '-map_metadata', '-1',
    '-map_chapters', '-1',
    '-threads', '0',
    '-codec:a:0', 'aac',
    '-ac', '2',
    '-ab', '128000',
    '-start_at_zero',
    '-copyts',
    '-avoid_negative_ts', 'disabled',
    '-max_muxing_queue_size', '128',
    '-f', 'hls',
    '-max_delay', '2000000',
    '-hls_time', '2',
    '-hls_init_time', '1',
    '-hls_segment_type', 'fmp4',
    '-hls_fmp4_init_filename', 'init.mp4',
    '-start_number', '0',
    '-hls_segment_filename', segmentPath,
    '-hls_playlist_type', 'event',
    '-hls_list_size', '0',
    '-hls_flags', 'program_date_time',
    '-hls_segment_options', 'movflags=+frag_discont',
    '-y', playlistPath
  );

  console.log(`[${streamId}] FFmpeg args:`, ffmpegArgs.join(' '));

  return new Promise((resolve, reject) => {
    let ffmpeg;
    if (fs.existsSync(FFMPEG_PATH)) {
      ffmpeg = spawn(FFMPEG_PATH, ffmpegArgs, { cwd: outputDir });
    } else {
      ffmpeg = spawn('ffmpeg', ffmpegArgs, { cwd: outputDir });
    }

    let ffmpegError = '';
    let playlistCreated = false;
    let processExited = false;

    const processTimeout = setTimeout(() => {
      if (!playlistCreated && !processExited) {
        console.error(`[${streamId}] Таймаут создания потока`);
        ffmpeg.kill('SIGKILL');
        reject(new Error('Timeout creating HLS stream'));
      }
    }, 60000); // Увеличил таймаут до 60 секунд

    ffmpeg.stderr.on('data', data => {
      const output = data.toString();
      ffmpegError += output;

      if (output.includes('Error') || output.includes('error')) {
        console.error(`[${streamId}] FFmpeg ошибка:`, output);
      }

      if (!playlistCreated && fs.existsSync(playlistPath)) {
        playlistCreated = true;
        clearTimeout(processTimeout);

        console.log(`[${streamId}] 📁 Плейлист создан, продолжаем в фоне`);

        const streamInfo = {
          id: streamId,
          process: ffmpeg,
          url: youtubeUrl,
          outputDir,
          playlistPath,
          initPath,
          startTime: Date.now(),
          lastActivity: Date.now(),
          clients: new Set(),
          videoInfo: {
            codec: 'h264',
            resolution: streamData.resolution,
            originalQuality: quality
          },
          duration: streamData.duration,
          originalDuration: streamData.duration,
          seekOffset: startTime || 0,
          quality: quality,
          actualQuality: streamData.resolution,
          isYoutube: true,
          hasSeparateAudio: streamData.hasSeparateAudio,
          timeout: null
        };

        activeStreams.set(streamId, streamInfo);

        resolve({
          success: true,
          streamId,
          playlistUrl: `/hls/${streamId}/playlist.m3u8`,
          type: 'hls',
          videoInfo: {
            codec: 'h264',
            resolution: streamData.resolution
          },
          duration: streamData.duration,
          originalDuration: streamData.duration,
          seekOffset: startTime || 0,
          actualQuality: streamData.resolution,
          isYoutube: true
        });
      }
    });

    ffmpeg.on('close', (code) => {
      processExited = true;
      clearTimeout(processTimeout);

      console.log(`[${streamId}] FFmpeg завершился с кодом ${code}`);

      const currentStream = activeStreams.get(streamId);
      if (currentStream && currentStream.process === ffmpeg) {
        activeStreams.delete(streamId);
      }

      if (!playlistCreated) {
        reject(new Error(`FFmpeg exited with code ${code}: ${ffmpegError}`));
      }
    });

    ffmpeg.on('error', (err) => {
      processExited = true;
      clearTimeout(processTimeout);

      console.error(`[${streamId}] FFmpeg процесс ошибка:`, err);

      const currentStream = activeStreams.get(streamId);
      if (currentStream && currentStream.process === ffmpeg) {
        activeStreams.delete(streamId);
      }

      if (!playlistCreated) {
        reject(err);
      }
    });
  });
}

// Функция получения данных TMDB из кэша
function getTmdbFromCache(mediaType, id) {
  const key = `${mediaType}_${id}`;

  // Сначала ищем в RAM (мгновенно!)
  if (tmdbCache.has(key)) {
    console.log(`📦 Используем кэш из RAM для TMDB: ${mediaType}/${id}`);
    return tmdbCache.get(key);
  }

  // Fallback: если в RAM нет, пробуем прочитать с диска
  const cachePath = path.join(TMDB_CACHE_DIR, `${key}.json`);
  try {
    if (fs.existsSync(cachePath)) {
      const data = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
      const cacheAge = Date.now() - (data.timestamp || 0);
      const MAX_CACHE_AGE = 7 * 24 * 60 * 60 * 1000;

      if (cacheAge < MAX_CACHE_AGE) {
        console.log(`📦 Используем кэш с диска для TMDB: ${mediaType}/${id}`);
        // Сохраняем в RAM для будущих запросов
        tmdbCache.set(key, data.data || data);
        return data.data || data;
      }
    }
  } catch (e) {
    console.error(`Ошибка чтения кэша TMDB ${key}:`, e.message);
  }
  return null;
}


// Функция получения данных TMDB из кэша
function getTmdbFromCacheDetail(mediaType, id) {
  const key = `${mediaType}_${id}`;

  // Сначала ищем в RAM
  if (tmdbDetailCache.has(key)) {
    console.log(`📦 Используем детали из RAM для TMDB: ${mediaType}/${id}`);
    return tmdbDetailCache.get(key);
  }

  // Fallback на диск
  const cachePath = path.join(TMDB_DETAIL_CACHE_DIR, `${key}.json`);
  try {
    if (fs.existsSync(cachePath)) {
      const data = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
      console.log(`📦 Используем детали с диска для TMDB: ${mediaType}/${id}`);
      // Сохраняем в RAM
      tmdbDetailCache.set(key, data);
      return data;
    }
  } catch (e) {
    console.error(`Ошибка чтения кэша TMDB ${key}:`, e.message);
  }
  return null;
}

// Функция сохранения данных TMDB в кэш
function saveTmdbToCache(mediaType, id, data) {
  const key = `${mediaType}_${id}`;

  // 1. Сохраняем в RAM (мгновенно)
  tmdbCache.set(key, data);

  // 2. Сохраняем на диск (асинхронно, не блокируя)
  const cachePath = path.join(TMDB_CACHE_DIR, `${key}.json`);
  const tempPath = cachePath + '.tmp';
  const cacheData = {
    data: data,
    timestamp: Date.now(),
    mediaType: mediaType,
    id: id
  };

  try {
    fs.writeFileSync(tempPath, JSON.stringify(cacheData, null, 2));
    fs.renameSync(tempPath, cachePath);
    console.log(`💾 Сохранен кэш TMDB (RAM + диск): ${mediaType}/${id}`);
  } catch (e) {
    console.error(`Ошибка сохранения кэша TMDB ${key}:`, e.message);
  }
}

// Функция для получения и сохранения всех данных из каталога
async function cacheCatalogTmdbData(catalogName) {
  const catalogPath = path.join(CATALOG_DIR, `${catalogName}.json`);
  if (!fs.existsSync(catalogPath)) return { success: false, error: 'Catalog not found' };

  const catalogData = JSON.parse(fs.readFileSync(catalogPath, 'utf8'));
  const items = catalogData.items || [];

  // Фильтруем только те, которых нет в кэше
  const toCache = items.filter(item => {
    if (!item.id) return false;
    const mediaType = item.media_type || (catalogName.includes('tv') ? 'tv' : 'movie');
    return !getTmdbFromCache(mediaType, item.id);
  });

  console.log(`🔄 Кэширование ${toCache.length} из ${items.length} элементов для ${catalogName}`);

  const BATCH_SIZE = 10; // 10 параллельных запросов
  const DELAY_BETWEEN_BATCHES = 200; // 200мс между пакетами
  let cached = 0, failed = 0;

  // Разбиваем на пакеты
  for (let i = 0; i < toCache.length; i += BATCH_SIZE) {
    const batch = toCache.slice(i, i + BATCH_SIZE);

    // Параллельно обрабатываем пакет
    const results = await Promise.allSettled(batch.map(async (item) => {
      const mediaType = item.media_type || (catalogName.includes('tv') ? 'tv' : 'movie');
      const TMDB_API_KEY = '064ea5b59beec7eccb3fe99059d58a50';
      const url = `http://tsapi.hnar.online/${mediaType === 'tv' ? 'tv' : 'movie'}/${item.id}?api_key=${TMDB_API_KEY}&language=ru-RU`;

      const response = await fetch(url);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const data = await response.json();

      const formattedItem = formatTmdbItem(data, mediaType, item.id);
      saveTmdbToCache(mediaType, item.id, formattedItem);
      return true;
    }));

    cached += results.filter(r => r.status === 'fulfilled').length;
    failed += results.filter(r => r.status === 'rejected').length;

    // Небольшая задержка между пакетами (не блокирующая!)
    if (i + BATCH_SIZE < toCache.length) {
      await new Promise(resolve => setTimeout(resolve, DELAY_BETWEEN_BATCHES));
    }
  }

  return { success: true, catalog: catalogName, total: items.length, cached, failed, skipped: items.length - toCache.length };
}

setInterval(async () => {
  console.log('⏰ Запланированное обновление каталогов (каждые 6 часов)');
  await updateAllCatalogs();
}, 6 * 60 * 60 * 1000);

// ============ УЧЕТ ТРАФИКА КЛИЕНТОВ ============
function getCurrentMonthKey() {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
}

const trafficMemoryCache = new Map();
let trafficFlushTimer = null;

function addClientTraffic(clientId, bytes) {
  if (!clientId || bytes <= 0) return;

  const monthKey = getCurrentMonthKey();
  const cacheKey = `${clientId}_${monthKey}`;

  const current = trafficMemoryCache.get(cacheKey) || 0;
  trafficMemoryCache.set(cacheKey, current + bytes);

  // Сбрасываем на диск раз в 60 секунд
  if (!trafficFlushTimer) {
    trafficFlushTimer = setTimeout(flushTrafficToDisk, 60000);
  }
}

async function flushTrafficToDisk() {
  trafficFlushTimer = null;
  if (trafficMemoryCache.size === 0) return;

  const cacheSnapshot = new Map(trafficMemoryCache);
  trafficMemoryCache.clear();

  const grouped = {};
  for (const [key, bytes] of cacheSnapshot.entries()) {
    const lastUnderscore = key.lastIndexOf('_');
    const clientId = key.substring(0, lastUnderscore);
    const monthKey = key.substring(lastUnderscore + 1);
    if (!grouped[clientId]) grouped[clientId] = {};
    grouped[clientId][monthKey] = (grouped[clientId][monthKey] || 0) + bytes;
  }

  // Параллельная запись всех файлов
  const writePromises = [];

  for (const [clientId, months] of Object.entries(grouped)) {
    for (const [monthKey, bytes] of Object.entries(months)) {
      writePromises.push((async () => {
        const fileName = `traffic-${clientId}-${monthKey}.json`;
        const filePath = path.join(TRAFFIC_DIR, fileName);
        const tempPath = filePath + '.tmp';

        let diskData = { bytes: 0 };
        try {
          const content = await fs.promises.readFile(filePath, 'utf8').catch(() => null);
          if (content) {
            const existing = JSON.parse(content);
            diskData.bytes = existing.bytes || 0;
          }
        } catch (e) { }

        diskData.bytes += bytes;
        diskData.lastUpdated = Date.now();
        diskData.clientId = clientId;
        diskData.month = monthKey;

        try {
          await fs.promises.writeFile(tempPath, JSON.stringify(diskData, null, 2));
          await fs.promises.rename(tempPath, filePath); // Асинхронно!
        } catch (e) {
          console.error(`Ошибка сохранения файла трафика ${fileName}:`, e);
        }
      })());
    }
  }

  await Promise.all(writePromises);
}

app.use(cors({ origin: ['http://localhost:3000', 'http://127.0.0.1:3000', '*'], credentials: true }));
app.use((req, res, next) => {
  req.clientId = getClientId(req);

  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Origin, X-Requested-With, Content-Type, Accept, Range');
  res.setHeader('Access-Control-Expose-Headers', 'Content-Length, Content-Range, X-Content-Duration');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }
  next();
});

app.use(express.json());
app.use(compression());

app.use('/api/speedtest', (req, res, next) => {
  res.setHeader('Content-Encoding', 'identity');
  // Отключаем compression для этого маршрута
  req.headers['accept-encoding'] = 'identity';
  next();
});

app.use(express.static('public'));
app.use('/hls', (req, res, next) => {
  // Пропускаем плейлисты - их не считаем
  if (req.path.endsWith('.m3u8')) {
    return next();
  }

  // Счётчик отправленных байт
  let bytesWritten = 0;
  const clientId = req.clientId;

  // Перехватываем res.write — сюда express.static пишет chunks файла
  const originalWrite = res.write;
  res.write = function (chunk, encoding, callback) {
    if (chunk) {
      bytesWritten += Buffer.isBuffer(chunk)
        ? chunk.length
        : Buffer.byteLength(chunk, encoding);
    }
    return originalWrite.call(this, chunk, encoding, callback);
  };

  // Перехватываем res.end — финальный chunk
  const originalEnd = res.end;
  res.end = function (chunk, encoding, callback) {
    if (chunk) {
      bytesWritten += Buffer.isBuffer(chunk)
        ? chunk.length
        : Buffer.byteLength(chunk, encoding);
    }
    return originalEnd.call(this, chunk, encoding, callback);
  };

  // После завершения ответа — добавляем трафик
  res.on('finish', () => {
    if (res.statusCode >= 200 && res.statusCode < 300 && bytesWritten > 0) {
      addClientTraffic(clientId, bytesWritten);
    }
  });

  next();
});

app.use('/hls', express.static(HLS_DIR));

// ============ ЭНДПОИНТЫ ДЛЯ КАТАЛОГОВ ============

// Получить список доступных каталогов
app.get('/api/catalogs', (req, res) => {
  try {
    const catalogs = [];

    Object.keys(CATALOG_SOURCES).forEach(name => {
      const filePath = path.join(CATALOG_DIR, `${name}.json`);
      if (fs.existsSync(filePath)) {
        const stats = fs.statSync(filePath);
        catalogs.push({
          id: name,
          name: getCatalogDisplayName(name),
          file: `${name}.json`,
          size: stats.size,
          sizeFormatted: formatBytes(stats.size),
          lastModified: stats.mtimeMs,
          lastModifiedISO: new Date(stats.mtimeMs).toISOString() // ИСПРАВЛЕНО
        });
      }
    });

    res.json({
      success: true,
      catalogs
    });
  } catch (error) {
    console.error('Ошибка в /api/catalogs:', error);
    res.status(500).json({
      success: false,
      error: 'Внутренняя ошибка сервера'
    });
  }
});

// Получить конкретный каталог по имени
app.get('/api/catalog/:name', (req, res) => {
  const { name } = req.params;
  if (!CATALOG_SOURCES[name]) return res.status(404).json({ success: false, error: 'Каталог не найден' });

  const jsonData = getCatalogFromRAM(name);
  if (!jsonData) return res.status(404).json({ success: false, error: 'Файл каталога не найден' });

  const filePath = path.join(CATALOG_DIR, `${name}.json`);
  let mtimeMs = Date.now();
  try { mtimeMs = fs.statSync(filePath).mtimeMs; } catch (e) { }

  res.json({
    success: true,
    name: name,
    displayName: getCatalogDisplayName(name),
    data: jsonData,
    itemsCount: jsonData.items ? jsonData.items.length : 0,
    lastModified: mtimeMs
  });
});

// Получить элементы каталога с поддержкой пагинации
app.get('/api/catalog/:name/items', (req, res) => {
  const { name } = req.params;
  const { from = 0, limit = 50 } = req.query;
  if (!CATALOG_SOURCES[name]) return res.status(404).json({ success: false, error: 'Каталог не найден' });

  const jsonData = getCatalogFromRAM(name); // ⚡ Мгновенно из RAM
  if (!jsonData) return res.status(404).json({ success: false, error: 'Файл каталога не найден' });

  const allItems = jsonData.items || [];
  const totalItems = jsonData.all_index || allItems.length;
  const fromIndex = parseInt(from, 10);
  const limitCount = parseInt(limit, 10);
  const items = allItems.slice(fromIndex, fromIndex + limitCount);

  const itemsWithIndex = items.map((item, idx) => {
    if (item.num_index === undefined) return { ...item, num_index: fromIndex + idx };
    return item;
  });

  res.json({
    success: true,
    items: itemsWithIndex,
    pagination: {
      from: fromIndex, limit: limitCount, returned: items.length,
      total: totalItems, hasMore: fromIndex + items.length < totalItems
    }
  });
});

// Получить элемент каталога по ID
app.get('/api/catalog/:name/item/:id', (req, res) => {
  const { name, id } = req.params;
  if (!CATALOG_SOURCES[name]) return res.status(404).json({ success: false, error: 'Каталог не найден' });

  const jsonData = getCatalogFromRAM(name); // ⚡ Мгновенно из RAM
  if (!jsonData) return res.status(404).json({ success: false, error: 'Файл каталога не найден' });

  const item = (jsonData.items || []).find(item => item.id == id);
  if (!item) return res.status(404).json({ success: false, error: 'Элемент не найден' });

  res.json({ success: true, item });
});

// Принудительное обновление каталога
app.post('/api/catalog/:name/update', async (req, res) => {
  const { name } = req.params;

  if (!CATALOG_SOURCES[name]) {
    return res.status(404).json({
      success: false,
      error: 'Каталог не найден'
    });
  }

  const url = CATALOG_SOURCES[name];
  const outputPath = path.join(CATALOG_DIR, `${name}.json`);

  try {
    await downloadAndExtractGzip(url, outputPath);

    // После успешного обновления каталога, запускаем кэширование TMDB данных
    // Запускаем асинхронно, не блокируя ответ
    cacheCatalogTmdbData(name).then(result => {
      console.log(`📊 Результат кэширования для ${name}:`, result);
    }).catch(err => {
      console.error(`❌ Ошибка кэширования для ${name}:`, err);
    });

    res.json({
      success: true,
      message: `Каталог ${name} успешно обновлен`
    });
  } catch (error) {
    console.error(`Ошибка обновления каталога ${name}:`, error);
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

// Обновить все каталоги
app.post('/api/catalogs/update-all', async (req, res) => {
  try {
    const results = await updateAllCatalogs();

    // После обновления всех каталогов, кэшируем TMDB данные для каждого
    const cacheResults = [];
    for (const name of Object.keys(CATALOG_SOURCES)) {
      if (results.success.includes(name)) {
        const cacheResult = await cacheCatalogTmdbData(name);
        cacheResults.push(cacheResult);
        // Небольшая задержка между каталогами
        await new Promise(resolve => setTimeout(resolve, 500));
      }
    }

    res.json({
      success: true,
      results,
      tmdbCache: cacheResults
    });
  } catch (error) {
    console.error('Ошибка обновления каталогов:', error);
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

// Получить информацию о статусе каталогов
app.get('/api/catalogs/status', (req, res) => {
  const catalogsInfo = getCatalogsInfo();

  const loadedCatalogs = Object.entries(catalogsInfo)
    .filter(([_, info]) => info.exists)
    .map(([name, info]) => ({
      name,
      displayName: getCatalogDisplayName(name),
      size: info.size,
      sizeFormatted: info.sizeFormatted,
      lastModified: info.lastModified,
      lastModifiedISO: info.lastModifiedISO,
      itemCount: info.itemCount
    }));

  const missingCatalogs = Object.keys(CATALOG_SOURCES)
    .filter(name => !catalogsInfo[name]?.exists)
    .map(name => ({
      name,
      displayName: getCatalogDisplayName(name)
    }));

  res.json({
    success: true,
    loaded: loadedCatalogs,
    missing: missingCatalogs,
    totalLoaded: loadedCatalogs.length,
    totalMissing: missingCatalogs.length
  });
});

// ============ ЭНДПОИНТЫ ДЛЯ ИСТОРИИ ============

// Получить историю просмотра клиента
app.get('/api/history', (req, res) => {
  const clientId = getClientId(req);
  const historyData = getClientHistory(clientId);

  res.json({
    success: true,
    clientId: clientId,
    history: historyData.history || [],
    total: (historyData.history || []).length,
    lastUpdated: historyData.lastUpdated,
    timestamp: Date.now()
  });
});

// Добавить запись в историю
app.post('/api/history/add', (req, res) => {
  const clientId = getClientId(req);
  const { tmdbId, title, mediaType, posterPath } = req.body;

  if (!tmdbId || !title || !mediaType) {
    return res.status(400).json({
      success: false,
      error: 'Требуется tmdbId, title и mediaType'
    });
  }

  const result = addToHistory(clientId, tmdbId, title, mediaType, posterPath || null);

  if (result) {
    res.json({
      success: true,
      message: 'Запись добавлена в историю',
      clientId: clientId
    });
  } else {
    res.status(500).json({
      success: false,
      error: 'Ошибка добавления в историю'
    });
  }
});

// Удалить запись из истории
app.delete('/api/history/remove', (req, res) => {
  const clientId = getClientId(req);
  const { tmdbId, mediaType } = req.body;

  if (!tmdbId || !mediaType) {
    return res.status(400).json({
      success: false,
      error: 'Требуется tmdbId и mediaType'
    });
  }

  const result = removeFromHistory(clientId, tmdbId, mediaType);

  if (result) {
    res.json({
      success: true,
      message: 'Запись удалена из истории',
      clientId: clientId
    });
  } else {
    res.json({
      success: true,
      message: 'Запись не найдена',
      clientId: clientId
    });
  }
});

// Очистить всю историю клиента
app.delete('/api/history/clear', (req, res) => {
  const clientId = getClientId(req);
  clearClientHistory(clientId);

  res.json({
    success: true,
    message: 'История очищена',
    clientId: clientId
  });
});

// Получить статистику истории (для админки)
app.get('/api/history/stats', (req, res) => {
  const auth = req.headers['x-admin-token'];
  if (auth !== 'videoloop-admin') {
    return res.status(403).json({ error: 'Доступ запрещен' });
  }

  const historyStats = {};

  try {
    const files = fs.readdirSync(HISTORY_DIR);
    for (const file of files) {
      if (file.endsWith('.json')) {
        const clientId = file.replace('.json', '');
        const data = JSON.parse(fs.readFileSync(path.join(HISTORY_DIR, file), 'utf8'));
        const historyList = data.history || [];
        historyStats[clientId] = {
          totalWatched: historyList.length,
          lastUpdated: data.lastUpdated,
          recentWatched: historyList.slice(0, 5).map(item => ({
            tmdbId: item.tmdbId,
            title: item.title,
            mediaType: item.mediaType,
            watchedAt: item.watchedAt
          }))
        };
      }
    }
  } catch (e) {
    console.error('Ошибка чтения статистики истории:', e);
  }

  res.json({
    success: true,
    stats: historyStats,
    totalClientsWithHistory: Object.keys(historyStats).length
  });
});

// Получить историю конкретного клиента (для админки)
app.get('/api/admin/history/:clientId', (req, res) => {
  const auth = req.headers['x-admin-token'];
  if (auth !== 'videoloop-admin') {
    return res.status(403).json({ error: 'Доступ запрещен' });
  }

  const { clientId } = req.params;
  const historyData = getClientHistory(clientId);

  res.json({
    success: true,
    clientId: clientId,
    history: historyData.history || [],
    total: (historyData.history || []).length,
    lastUpdated: historyData.lastUpdated
  });
});

// ============ ОСТАЛЬНЫЕ ЭНДПОИНТЫ ============

const activeStreams = new Map();

function checkFfmpeg() {
  return new Promise((resolve) => {
    if (fs.existsSync(FFMPEG_PATH)) {
      const ffmpeg = spawn(FFMPEG_PATH, ['-version']);
      ffmpeg.on('error', () => resolve(false));
      ffmpeg.on('exit', (code) => resolve(code === 0));
    } else {
      const ffmpeg = spawn('ffmpeg', ['-version']);
      ffmpeg.on('error', () => resolve(false));
      ffmpeg.on('exit', (code) => resolve(code === 0));
    }
  });
}

async function getDurationFromTorrServer(torrServerUrl, hash, fileId) {
  return new Promise((resolve) => {
    // Проверяем, нужно ли заменить URL для tsarea.tv
    let finalTorrServerUrl = torrServerUrl;
    if (torrServerUrl.includes('tsarea.tv')) {
      finalTorrServerUrl = 'http://amse3gr1.tsarea.tv:8880';
      console.log(`🔄 Заменён URL для tsarea.tv: ${finalTorrServerUrl}`);
    }

    const ffpUrl = `${finalTorrServerUrl}/ffp/${hash}/${fileId}`;

    console.log(`🔍 Запрос длительности через ffp: ${ffpUrl}`);

    const protocol = ffpUrl.startsWith('https') ? https : http;

    const request = protocol.get(ffpUrl, (response) => {
      let data = '';

      response.on('data', (chunk) => {
        data += chunk;
      });

      response.on('end', () => {
        try {
          const jsonData = JSON.parse(data);
          if (jsonData.format && jsonData.format.duration) {
            const duration = parseFloat(jsonData.format.duration);
            if (isFinite(duration) && duration > 0) {
              console.log(`✅ Длительность получена из ffp: ${duration}s`);
              resolve(duration);
            } else {
              resolve(null);
            }
          } else {
            resolve(null);
          }
        } catch (e) {
          console.error('Ошибка парсинга ответа ffp:', e);
          resolve(null);
        }
      });
    });

    request.on('error', (error) => {
      console.error('Ошибка запроса к ffp:', error);
      resolve(null);
    });

    request.setTimeout(10000, () => {
      request.destroy();
      console.error('Таймаут запроса к ffp');
      resolve(null);
    });
  });
}

async function getVideoDuration(inputUrl, torrServerUrl = null, hash = null, fileId = null) {
  const ffprobeDuration = await new Promise((resolve) => {
    if (fs.existsSync(FFPROBE_PATH)) {
      const ffprobe = spawn(FFPROBE_PATH, ['-v', 'quiet', '-print_format', 'json', '-show_format', '-i', inputUrl]);
      let output = '';
      ffprobe.stdout.on('data', data => output += data);
      ffprobe.on('close', (code) => {
        if (code === 0 && output) {
          try {
            const info = JSON.parse(output);
            const duration = parseFloat(info.format?.duration);
            resolve(isFinite(duration) && duration > 0 ? duration : null);
          } catch { resolve(null); }
        } else { resolve(null); }
      });
      ffprobe.on('error', () => resolve(null));
      setTimeout(() => { ffprobe.kill('SIGKILL'); resolve(null); }, 10000);
    } else {
      const ffprobe = spawn('ffprobe', ['-v', 'quiet', '-print_format', 'json', '-show_format', '-i', inputUrl]);
      let output = '';
      ffprobe.stdout.on('data', data => output += data);
      ffprobe.on('close', (code) => {
        if (code === 0 && output) {
          try {
            const info = JSON.parse(output);
            const duration = parseFloat(info.format?.duration);
            resolve(isFinite(duration) && duration > 0 ? duration : null);
          } catch { resolve(null); }
        } else { resolve(null); }
      });
      ffprobe.on('error', () => resolve(null));
      setTimeout(() => { ffprobe.kill('SIGKILL'); resolve(null); }, 10000);
    }
  });

  if (ffprobeDuration) {
    return ffprobeDuration;
  }

  if (torrServerUrl && hash && fileId) {
    console.log('⚠️ ffprobe не сработал, пробуем через ffp');
    return await getDurationFromTorrServer(torrServerUrl, hash, fileId);
  }

  return null;
}

// Функция для определения видеокодека
function detectVideoCodec(inputUrl) {
  return ffprobeWorkerPool.run({
    type: 'probeStreams',
    inputUrl: inputUrl,
    streamType: 'v:0'
  }).then(result => {
    if (result.success && result.data && result.data.streams && result.data.streams[0]) {
      const stream = result.data.streams[0];
      return {
        codec: stream.codec_name,
        tag: stream.codec_tag_string,
        width: stream.width,
        height: stream.height,
        bitrate: stream.bit_rate
      };
    }
    return { codec: 'h264' };
  }).catch(() => ({ codec: 'h264' }));
}

// Функция для выбора аудиодорожек на основе запроса клиента
async function getAudioStreamMapping(inputUrl, audioTrack, multiChannel) {
  if (!multiChannel) {
    // Обычный режим: берем указанную дорожку или первую
    return {
      mapArg: audioTrack !== null ? `0:a:${audioTrack}` : '0:a:0',
      codecArgs: [
        '-codec:a:0', 'aac',
        '-ac', '2',
        '-ab', '256000'
      ],
      selectedTrack: audioTrack !== null ? audioTrack : 0
    };
  }

  // Многоканальный режим: нужно проанализировать потоки и выбрать подходящий
  console.log('🔍 Анализ аудиопотоков для многоканального режима...');

  // Получаем информацию о всех аудиопотоках
  const audioStreams = await getAudioStreamsInfo(inputUrl);

  if (!audioStreams || audioStreams.length === 0) {
    console.log('⚠️ Аудиопотоки не найдены, используем обычный режим');
    return {
      mapArg: audioTrack !== null ? `0:a:${audioTrack}` : '0:a:0',
      codecArgs: [
        '-codec:a:0', 'aac',
        '-ac', '2',
        '-ab', '256000'
      ],
      selectedTrack: audioTrack !== null ? audioTrack : 0
    };
  }

  // Поддерживаемые кодеки для многоканального режима
  const supportedCodecs = ['ac3', 'eac3', 'aac'];

  // Если клиент запросил конкретную дорожку
  if (audioTrack !== null) {
    const requestedStream = audioStreams[audioTrack];
    const requestedCodec = requestedStream?.codec_name?.toLowerCase();

    if (requestedStream && supportedCodecs.includes(requestedCodec)) {
      // Запрошенная дорожка поддерживается
      console.log(`✅ Используем запрошенную дорожку ${audioTrack} (${requestedCodec}) в многоканальном режиме`);
      return {
        mapArg: `0:a:${audioTrack}`,
        codecArgs: ['-codec:a:0', 'copy'],
        selectedTrack: audioTrack
      };
    } else {
      // Запрошенная дорожка НЕ поддерживается - переключаемся в обычный режим
      console.log(`⚠️ Запрошенная дорожка ${audioTrack} (${requestedCodec || 'unknown'}) не поддерживается для многоканального режима. Переключаемся в обычный стереорежим.`);
      return {
        mapArg: `0:a:${audioTrack}`,
        codecArgs: [
          '-codec:a:0', 'aac',
          '-ac', '2',
          '-ab', '256000'
        ],
        selectedTrack: audioTrack
      };
    }
  }

  // Ищем ПЕРВУЮ подходящую дорожку (по порядку индексов от 0 и выше)
  let selectedOriginalIndex = null;
  let selectedStream = null;

  for (const stream of audioStreams) {
    const codec = stream.codec_name?.toLowerCase();
    if (supportedCodecs.includes(codec)) {
      selectedOriginalIndex = stream.originalIndex;
      selectedStream = stream;
      console.log(`✅ Выбрана первая подходящая дорожка ${selectedOriginalIndex} (${codec})`);
      break;
    } else {
      console.log(`❌ Дорожка ${stream.originalIndex} (${codec || 'unknown'}) пропущена (не поддерживается)`);
    }
  }

  if (selectedStream) {
    console.log(`🎵 Многоканальный режим: используем дорожку ${selectedOriginalIndex} с codec copy`);
    return {
      mapArg: `0:a:${selectedOriginalIndex}`,
      codecArgs: ['-codec:a:0', 'copy'],
      selectedTrack: selectedOriginalIndex
    };
  }

  // Если не нашли ни одной подходящей дорожки - переключаемся в обычный режим
  console.log('⚠️ Нет подходящих аудиодорожек для многоканального режима, используем обычный режим');
  return {
    mapArg: audioTrack !== null ? `0:a:${audioTrack}` : '0:a:0',
    codecArgs: [
      '-codec:a:0', 'aac',
      '-ac', '2',
      '-ab', '256000'
    ],
    selectedTrack: audioTrack !== null ? audioTrack : 0
  };
}

// Функция для получения информации об аудиопотоках
async function getAudioStreamsInfo(inputUrl) {
  const cacheKey = inputUrl;
  const cached = audioStreamsCache.get(cacheKey);
  if (cached && Date.now() - cached.timestamp < AUDIO_STREAMS_CACHE_TTL) {
    console.log(`📦 Используем кэш аудиопотоков для: ${inputUrl.substring(0, 50)}...`);
    return cached.data;
  }

  try {
    // ⚡ FFprobe через Worker Thread (не блокирует Event Loop!)
    const result = await ffprobeWorkerPool.run({
      type: 'probeStreams',
      inputUrl: inputUrl,
      streamType: 'a'
    });

    if (!result.success || !result.data) {
      console.log('⚠️ Не удалось получить информацию об аудиопотоках');
      return [];
    }

    const streams = result.data.streams || [];
    const audioStreams = streams.map((stream, idx) => ({
      originalIndex: idx,
      codec_name: stream.codec_name,
      channels: stream.channels,
      channel_layout: stream.channel_layout,
      sample_rate: stream.sample_rate,
      bit_rate: stream.bit_rate,
      language: stream.tags?.language || 'unknown'
    }));

    console.log(`📊 Найдено аудиопотоков: ${audioStreams.length}`);
    audioStreams.forEach(s => {
      console.log(`   - Дорожка ${s.originalIndex}: ${s.codec_name}, ${s.channels} каналов, язык: ${s.language}`);
    });

    // Сохраняем в кэш
    audioStreamsCache.set(cacheKey, { data: audioStreams, timestamp: Date.now() });
    console.log(`💾 Аудиопотоки сохранены в кэш для: ${inputUrl.substring(0, 50)}...`);

    return audioStreams;
  } catch (error) {
    console.error('Ошибка получения аудиопотоков:', error);
    return [];
  }
}

// Чтение TARGETDURATION из плейлиста для расчета буфера
function getTargetDurationFromPlaylist(playlistPath) {
  try {
    const content = fs.readFileSync(playlistPath, 'utf8');
    const match = content.match(/#EXT-X-TARGETDURATION:(\d+)/);
    if (match) {
      return parseInt(match[1], 10);
    }
  } catch (e) {
    console.error(`Ошибка чтения TARGETDURATION:`, e.message);
  }
  return 10; // fallback: 10 секунд
}

// ============ HLS MASTER PLAYLIST HELPERS (RFC 6381) ============

// Видео-кодеки по RFC 6381
function videoCodecRFC6381(name, profile, level) {
  name = (name || '').toLowerCase().trim();
  profile = (profile || '').toLowerCase().trim();
  level = parseInt(level) || 0;

  if (['h264', 'avc', 'avc1'].includes(name)) return hlsAVCString(profile, level);
  if (['hevc', 'h265', 'hev1', 'hvc1'].includes(name)) return hlsHEVCString(profile, level);
  if (['av1', 'av01'].includes(name)) return hlsAV1String(profile, level);
  if (['vp9', 'vp09'].includes(name)) return 'vp09.00.10.08';
  return '';
}

function hlsAVCString(profile, level) {
  let pfx = '4240';
  switch (profile) {
    case 'high': pfx = '6400'; break;
    case 'main': pfx = '4d40'; break;
    case 'baseline':
    case 'constrained baseline': pfx = '42e0'; break;
  }
  if (level <= 0) level = 31;
  return `avc1.${pfx}${level.toString(16).padStart(2, '0')}`;
}

function hlsHEVCString(profile, level) {
  let p = '1.4';
  if (['main 10', 'main10', 'rext'].includes(profile)) p = '2.4';
  if (level <= 0) level = 120;
  return `hvc1.${p}.L${level}.B0`;
}

function hlsAV1String(profile, level) {
  let prof = '0';
  if (profile === 'high') prof = '1';
  else if (profile === 'professional') prof = '2';
  if (level <= 0 || level > 31) level = 19;
  return `av01.${prof}.${level.toString().padStart(2, '0')}M.08`;
}

// Аудио-кодеки по RFC 6381
function audioCodecRFC6381(name, profile) {
  name = (name || '').toLowerCase().trim();
  profile = (profile || '').toUpperCase();

  if (['aac', 'mp4a'].includes(name)) {
    if (profile.includes('HE-AAC')) return 'mp4a.40.5';
    return 'mp4a.40.2';
  }
  if (name === 'ac3') return 'ac-3';
  if (name === 'eac3') return 'ec-3';
  if (name === 'mp3') return 'mp4a.40.34';
  if (name === 'opus') return 'Opus';
  if (name === 'flac') return 'fLaC';
  if (name === 'alac') return 'alac';
  if (name === 'truehd') return 'mlpa';
  if (['dts', 'dca'].includes(name)) {
    if (profile.includes('HD MA') || profile.includes('HD HRA') || profile.includes('DTS:X')) return 'dtsh';
    if (profile.includes('EXPRESS')) return 'dtse';
    return 'dtsc';
  }
  return '';
}

// VIDEO-RANGE (HDR/SDR) — важно чтобы TV включил HDR-режим
function videoRangeFromProbe(probe) {
  if (!probe || !probe.streams) return 'SDR';
  for (const s of probe.streams) {
    if (s.codec_type === 'video') {
      const transfer = (s.color_transfer || '').toLowerCase().trim();
      if (transfer === 'smpte2084') return 'PQ';
      if (transfer === 'arib-std-b67') return 'HLG';
      break;
    }
  }
  return 'SDR';
}

// FRAME-RATE (23.976, 24.000, 25.000, ...)
function frameRateFromProbe(probe) {
  if (!probe || !probe.streams) return '';
  for (const s of probe.streams) {
    if (s.codec_type === 'video') {
      const fr = s.avg_frame_rate || s.r_frame_rate || '';
      const fps = parseFrameRateFraction(fr);
      if (fps > 0) return fps.toFixed(3);
      break;
    }
  }
  return '';
}

function parseFrameRateFraction(fr) {
  fr = (fr || '').trim();
  if (!fr || fr === '0/0') return 0;
  if (fr.includes('/')) {
    const [numStr, denStr] = fr.split('/');
    const num = parseFloat(numStr);
    const den = parseFloat(denStr);
    if (!isNaN(num) && !isNaN(den) && den !== 0) return num / den;
  }
  return parseFloat(fr) || 0;
}

// Dolby Vision SUPPLEMENTAL-CODECS
function hlsSupplementalCodecs(probe) {
  const dovi = doviFromProbe(probe);
  if (!dovi.ok) return '';
  let brand = '';
  if (dovi.compat === 1) brand = 'db1p';      // HDR10 compatible
  else if (dovi.compat === 4) brand = 'db4h'; // HLG compatible
  else return '';

  const fourCc = dovi.codec === 'av1' ? 'dav1' : 'dvh1';
  const prof = dovi.profile.toString().padStart(2, '0');
  const level = dovi.level.toString().padStart(2, '0');
  return `${fourCc}.${prof}.${level}/${brand}`;
}

function doviFromProbe(probe) {
  if (!probe || !probe.streams) return { ok: false };
  for (const s of probe.streams) {
    if (s.codec_type === 'video') {
      const codec = (s.codec_name || '').toLowerCase();
      if (s.side_data_list) {
        for (const sd of s.side_data_list) {
          if (sd.side_data_type && sd.side_data_type.toUpperCase().includes('DOVI')) {
            return {
              profile: probeIntField(sd, 'dv_profile'),
              level: probeIntField(sd, 'dv_level'),
              compat: probeIntField(sd, 'dv_bl_signal_compatibility_id'),
              codec: codec,
              ok: true
            };
          }
        }
      }
      break;
    }
  }
  return { ok: false };
}

function probeIntField(obj, key) {
  const v = obj[key];
  if (typeof v === 'number') return Math.floor(v);
  if (typeof v === 'string') return parseInt(v) || 0;
  return 0;
}

// Оценка битрейта с запасом +10% (для BANDWIDTH)
function estimateBandwidth(probe) {
  if (!probe) return 5000000;
  if (probe.format && probe.format.bit_rate) {
    const br = parseInt(probe.format.bit_rate);
    if (!isNaN(br) && br > 0) return Math.floor(br * 1.1);
  }
  if (probe.streams && Array.isArray(probe.streams)) {
    let total = 0;
    for (const s of probe.streams) {
      if (s.bit_rate) {
        const br = parseInt(s.bit_rate);
        if (!isNaN(br) && br > 0) total += br;
      }
    }
    if (total > 0) return Math.floor(total * 1.1);
  }
  return 5000000;
}

// Получение сырых данных из ffprobe
function ffprobeJson(inputUrl) {
  const cacheKey = inputUrl;
  const cached = ffprobeCache.get(cacheKey);
  if (cached && Date.now() - cached.timestamp < FFPROBE_CACHE_TTL) {
    return Promise.resolve(cached.data);
  }

  return ffprobeWorkerPool.run({
    type: 'probe',
    inputUrl: inputUrl
  }).then(result => {
    if (result.success) {
      ffprobeCache.set(cacheKey, { data: result.data, timestamp: Date.now() });
      return result.data;
    }
    return null;
  }).catch(() => null);
}

// Получение информации о файле через Worker Thread
async function getFileInfoViaWorker(fileUrl) {
  return new Promise((resolve, reject) => {
    // Используем существующий ffprobeWorkerPool
    ffprobeWorkerPool.run({
      type: 'probe',
      inputUrl: fileUrl
    }).then(result => {
      if (!result || !result.success) {
        reject(new Error('FFprobe не смог проанализировать файл'));
        return;
      }

      try {
        const info = result.data;
        const format = info.format || {};
        const streams = info.streams || [];

        const videoStream = streams.find(s => s.codec_type === 'video');
        const audioStreams = streams.filter(s => s.codec_type === 'audio').map((stream, index) => ({
          index: index,
          codec: stream.codec_name,
          language: stream.tags?.language || 'unknown',
          title: stream.tags?.title || `Дорожка ${index + 1}`,
          channels: stream.channels,
          sample_rate: stream.sample_rate,
          bit_rate: stream.bit_rate,
          default: stream.disposition?.default === 1
        }));

        const subtitleStreams = streams.filter(s => s.codec_type === 'subtitle').map((stream, index) => ({
          index: index,
          codec: stream.codec_name,
          language: stream.tags?.language || 'unknown',
          title: stream.tags?.title || `Субтитры ${index + 1}`,
          default: stream.disposition?.default === 1,
          forced: stream.disposition?.forced === 1,
          format: stream.codec_name
        }));

        const responseData = {
          success: true,
          duration: parseFloat(format.duration) || 0,
          bit_rate: parseInt(format.bit_rate) || 0,
          size: parseInt(format.size) || 0,
          video: videoStream ? {
            codec: videoStream.codec_name,
            width: videoStream.width,
            height: videoStream.height,
            bit_rate: parseInt(videoStream.bit_rate) || 0
          } : null,
          audio: audioStreams,
          subtitles: subtitleStreams
        };

        resolve(responseData);
      } catch (e) {
        reject(new Error('Ошибка обработки данных ffprobe: ' + e.message));
      }
    }).catch(err => {
      reject(err);
    });
  });
}

// ============ ГЛАВНАЯ ФУНКЦИЯ: ПОСТРОЕНИЕ MASTER PLAYLIST ============
// audioMode: 'copy' = многоканальный (реальный кодек), 'aac' = AAC стерео
function buildMasterPlaylist(probe, mediaPlaylistName = 'stream_main.m3u8', audioMode = 'aac', label = 'Default', hasSubtitles = false, dv = false) {
  const lines = [];
  lines.push('#EXTM3U');
  lines.push('#EXT-X-VERSION:6');
  lines.push('#EXT-X-INDEPENDENT-SEGMENTS');

  if (hasSubtitles) {
    lines.push('#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="Subtitles",DEFAULT=YES,AUTOSELECT=YES,LANGUAGE="und",URI="stream_main_vtt.m3u8"');
  }

  let videoStream = null;
  let audioStream = null;
  if (probe && probe.streams) {
    for (const s of probe.streams) {
      if (s.codec_type === 'video' && !videoStream) videoStream = s;
      if (s.codec_type === 'audio' && !audioStream) audioStream = s;
    }
  }

  const bwBps = estimateBandwidth(probe);

  // Видео-кодек всегда из probe (мы делаем video copy)
  const videoCodecStr = videoStream
    ? videoCodecRFC6381(videoStream.codec_name, videoStream.profile, videoStream.level)
    : '';

  // если multiChannel=false → ВСЕГДА AAC
  let audioCodecStr;
  if (audioMode === 'copy' && audioStream) {
    audioCodecStr = audioCodecRFC6381(audioStream.codec_name, audioStream.profile);
  } else {
    audioCodecStr = 'mp4a.40.2'; // AAC-LC стерео
  }

  const supplementalCodecs = hlsSupplementalCodecs(probe);

  let codecs = '';
  if (dv) {
    codecs = [videoCodecStr, supplementalCodecs, audioCodecStr].filter(Boolean).join(',');
  } else {
    codecs = [videoCodecStr, audioCodecStr].filter(Boolean).join(',');
  }

  const videoRange = videoRangeFromProbe(probe);
  const frameRate = frameRateFromProbe(probe);

  const width = videoStream?.width || 1920;
  const height = videoStream?.height || 1080;

  // Формируем #EXT-X-STREAM-INF
  let streamLine = `#EXT-X-STREAM-INF:BANDWIDTH=${bwBps},AVERAGE-BANDWIDTH=${bwBps}`;
  if (videoRange && videoRange !== 'SDR') streamLine += `,VIDEO-RANGE=${videoRange}`;
  if (codecs) streamLine += `,CODECS="${codecs}"`;
  //if (supplementalCodecs) streamLine += `,SUPPLEMENTAL-CODECS="${supplementalCodecs}"`;
  if (width > 0 && height > 0) streamLine += `,RESOLUTION=${width}x${height}`;
  if (frameRate) streamLine += `,FRAME-RATE=${frameRate}`;
  if (hasSubtitles) streamLine += `,SUBTITLES="subs"`;
  streamLine += `,NAME="${label}"`;

  lines.push(streamLine);
  lines.push(mediaPlaylistName);

  return lines.join('\n') + '\n';
}


async function createHLSStream(inputUrl, streamId, startTime = null, torrServerUrl = null, audioTrack = null, isSeek = false, multiChannel = false, duration = null, clientId, subTrack = null, masterMeta = null, dv = false) {

  newStream.set(streamId, true);

  // Проверяем, является ли URL YouTube
  const youtubeRegex = /(youtube\.com|youtu\.be)/i;
  if (youtubeRegex.test(inputUrl)) {
    console.log(`[${streamId}] Обнаружен YouTube URL, перенаправление на YouTube обработчик`);
    const ytdlpAvailable = await checkYtDlp();
    if (!ytdlpAvailable) {
      throw new Error('yt-dlp не установлен для обработки YouTube ссылок');
    }
    return await createYoutubeHLSStream(inputUrl, streamId, startTime, 'best');
  }

  const outputDir = path.join(HLS_DIR, streamId);
  const playlistPath = path.join(outputDir, 'stream_main.m3u8');
  const initPath = path.join(outputDir, 'init.mp4');
  const segmentPath = path.join(outputDir, 'segment%d.mp4');
  let masterContent = masterMeta;

  // Предварительная загрузка аудио-маппинга (параллельно с dirSetup) ===
  const audioMappingPromise = getAudioStreamMapping(inputUrl, audioTrack, multiChannel);
  const probePromise = ffprobeJson(inputUrl).catch(() => null);

  // Управление директорией (как было ранее)
  const dirSetupPromise = (async () => {
    if (isSeek) {
      await fs.promises.rm(outputDir, { recursive: true, force: true }).catch(() => { });
    } else {
      await cleanupStreamDir(streamId, outputDir).catch(() => { });
    }
    await fs.promises.mkdir(outputDir, { recursive: true });
  })();

  // Ждем все операции параллельно
  const [_, audioMapping, probe] = await Promise.all([
    dirSetupPromise,
    audioMappingPromise,
    probePromise
  ]);

  console.log(`[${streamId}] ✅ Директория готова, аудио: дорожка ${audioMapping.selectedTrack}, режим: ${multiChannel ? 'copy' : 'aac'}`);
  const adjustedDuration = (duration && startTime) ? Math.max(0, duration - startTime) : duration;
  console.log(`[${streamId}] Итоговая длительность: ${adjustedDuration ? adjustedDuration.toFixed(2) + 's' : 'неизвестна'}`);

  const seekInfo = startTime ? `(начало с ${startTime.toFixed(2)}s)` : '';
  console.log(`[${streamId}] Создание HLS: ${inputUrl}${seekInfo}`);

  // Уменьшенные параметры FFmpeg для быстрого старта ===
  const ffmpegArgs = [];

  // Input seeking (до -i) - для скорости, но может начать с ближайшего ключевого кадра
  if (startTime && startTime > 0) {
    ffmpegArgs.push('-ss', startTime.toFixed(3));
  }

  ffmpegArgs.push(
    '-analyzeduration', '30000',
    '-probesize', '150000',
    '-fflags', '+nobuffer+genpts+discardcorrupt+fastseek',
    '-flags', '+low_delay',
    '-flush_packets', '1',
    '-reconnect', '1',
    '-reconnect_streamed', '1',
    '-reconnect_delay_max', '3',
    '-i', inputUrl
  );

  // Маппинг потоков
  ffmpegArgs.push('-map', '0:v:0');
  ffmpegArgs.push('-map', audioMapping.mapArg);

  // Если есть субтитры, мапим их
  if (subTrack !== null) {
    ffmpegArgs.push('-map', `0:s:${subTrack}`);
  }

  // Основные параметры кодирования
  ffmpegArgs.push(
    '-map_metadata', '-1',
    '-map_chapters', '-1',
    '-threads', '0',
    '-codec:v:0', 'copy',
    ...audioMapping.codecArgs,
    '-movflags', '+faststart',
    '-max_muxing_queue_size', '1024',
    '-max_delay', '0'
  );

  // Кодирование субтитров в WebVTT
  if (subTrack !== null) {
    ffmpegArgs.push('-c:s', 'webvtt');
  }

  // HLS параметры
  ffmpegArgs.push(
    '-f', 'hls',
    '-hls_time', '1',
    '-hls_init_time', '0.5',
    '-hls_segment_type', 'fmp4',
    '-hls_fmp4_init_filename', 'init.mp4',
    '-start_number', '0',
    '-hls_segment_filename', segmentPath,
    '-hls_playlist_type', 'event',
    '-hls_list_size', '0',
    '-hls_flags', 'discont_start+append_list+omit_endlist',
    '-hls_segment_options', 'movflags=+faststart+empty_moov+default_base_moof+skip_trailer+omit_tfhd_offset+frag_discont',
    '-master_pl_name', 'master.m3u8',
  );

  if (subTrack !== null) {
    ffmpegArgs.push(
      '-var_stream_map', 'v:0,a:0,s:0,name:main'
    );
  } else {
    ffmpegArgs.push(
      '-var_stream_map', 'v:0,a:0,name:main'
    );
  }

  ffmpegArgs.push(
    path.join(outputDir, 'stream_%v.m3u8')
  );

  console.log(`[${streamId}] FFmpeg args:`, ffmpegArgs.join(' '));

  return new Promise((resolve, reject) => {
    let ffmpeg;
    if (fs.existsSync(FFMPEG_PATH)) {
      ffmpeg = spawn(FFMPEG_PATH, ffmpegArgs, { cwd: outputDir });
    } else {
      ffmpeg = spawn('ffmpeg', ffmpegArgs, { cwd: outputDir });
    }

    let ffmpegError = '';
    let playlistCreated = false;
    let processExited = false;

    const processTimeout = setTimeout(() => {
      if (!playlistCreated && !processExited) {
        console.error(`[${streamId}] Таймаут создания потока`);
        newStream.delete(streamId);
        ffmpeg.kill('SIGKILL');
        reject(new Error('Timeout creating HLS stream'));
      }
    }, 30000);

    ffmpeg.stderr.on('data', async (data) => {
      const output = data.toString();

      // === ОТСЛЕЖИВАНИЕ СОЗДАНИЯ СЕГМЕНТОВ И УПРАВЛЕНИЕ БУФЕРОМ ===
      if (output.includes('Opening') && output.includes('.mp4')) {
        const stream = activeStreams.get(streamId);

        if (stream) {
          // Увеличиваем счетчик сегментов в памяти (БЕЗ чтения диска!)
          stream.segmentCount = (stream.segmentCount || 0) + 1;
          stream.lastActivity = Date.now();

          const currentCount = stream.segmentCount; // Используем счетчик из RAM

          // Логируем реже, чтобы не спамить в консоль (например, каждые 5 сегментов)
          if (currentCount % 5 === 0 || currentCount <= 3) {
            console.log(`[${streamId}] 📊 Сегмент #${currentCount} (в памяти)`);
          }

          if (currentCount >= (stream.maxSegments || 30) && !stream.isPaused) {
            console.log(`[${streamId}] ⏸️ Сегментов ${currentCount} >= ${stream.maxSegments}, ставим поток на паузу`);

            try {
              if (isWindows && windowsPause) {
                windowsPause.suspend(stream.process.pid).catch(() => { });
              } else {
                stream.process.kill('SIGSTOP');
              }
              stream.isPaused = true;
              console.log(`[${streamId}] ✅ Поток приостановлен`);
            } catch (err) {
              console.error(`[${streamId}] ❌ Ошибка приостановки:`, err.message);
            }
          }
        }
      }

      // Фильтр нефатальных ошибок
      const nonFatalErrors = [
        'End of file',
        'Read error',
        'Input/output error',
        'end of file',
        'Broken pipe',
        'Connection reset',
        'Not a valid DCA frame',
        'DSYNC check failed'
      ];

      const isNonFatal = nonFatalErrors.some(err => output.includes(err));

      if (isNonFatal) {
        console.log(`[${streamId}] Игнорируемая ошибка: ${output.trim()}`);
        return;
      }

      // Добавляем только фатальные ошибки в общую переменную
      ffmpegError += output;

      if (output.includes('Error') || output.includes('error')) {
        console.error(`[${streamId}] FFmpeg ошибка:`, output);
      }

      // === ПРОВЕРКА СОЗДАНИЯ ПЛЕЙЛИСТА ===
      if (!playlistCreated && fs.existsSync(playlistPath)) {
        playlistCreated = true;
        newStream.delete(streamId);
        clearTimeout(processTimeout);
        console.log(`[${streamId}] Плейлист создан, продолжаем в фоне`);

        // ============ ДИНАМИЧЕСКИЙ РАСЧЁТ БУФЕРА ============
        const targetDuration = getTargetDurationFromPlaylist(playlistPath);
        const BUFFER_TOTAL = 100;
        const BUFFER_PLAYER = 50;
        const maxSegments = Math.ceil(BUFFER_TOTAL / targetDuration);
        const minSegments = Math.ceil(BUFFER_PLAYER / targetDuration);
        console.log(`[${streamId}] 📊 TARGETDURATION=${targetDuration}с → maxSegments=${maxSegments}, minSegments=${minSegments}`);

        // ============ ГЕНЕРАЦИЯ MASTER PLAYLIST ============
        const masterPlaylistPath = path.join(outputDir, 'master.m3u8');

        try {
          // Определяем audioMode: 'copy' если multiChannel с реальным кодеком, иначе 'aac'
          const isAudioCopy = audioMapping.codecArgs.includes('copy');
          const audioMode = isAudioCopy ? 'copy' : 'aac';

          // Человекочитаемая метка качества
          const h = probe?.streams?.find(s => s.codec_type === 'video')?.height || 0;
          const label = h >= 2160 ? '4K UHD'
            : h >= 1080 ? 'Full HD'
              : h >= 720 ? 'HD'
                : h >= 480 ? 'SD'
                  : 'Default';

          if (!masterContent) {
            masterContent = buildMasterPlaylist(probe, 'stream_main.m3u8', audioMode, label, subTrack !== null, dv);
          }

          await fs.promises.writeFile(masterPlaylistPath, masterContent);

        } catch (e) {
          console.error(`[${streamId}] ❌ Ошибка создания master playlist:`, e.message);
          // Fallback на минимальный master
          try {
            await fs.promises.writeFile(masterPlaylistPath,
              `#EXTM3U\n#EXT-X-VERSION:6\n#EXT-X-STREAM-INF:BANDWIDTH=2500000,CODECS="avc1.640028,mp4a.40.2",RESOLUTION=1920x1080\nstream_main.m3u8\n`);
          } catch (_) { }
        }


        const streamInfo = {
          id: streamId,
          process: ffmpeg,
          url: inputUrl,
          outputDir,
          playlistPath,
          masterPlaylistPath,
          initPath,
          startTime: Date.now(),
          lastActivity: Date.now(),
          clients: new Set(),
          clientId: clientId,
          duration: adjustedDuration,
          originalDuration: duration,
          seekOffset: startTime || 0,
          audioTrack: audioMapping.selectedTrack,
          multiChannel: multiChannel,
          isPaused: false,
          clearPaused: false,
          timeout: null,
          segmentCount: 0,
          targetDuration: targetDuration,
          maxSegments: maxSegments,
          minSegments: minSegments,
          isBufferFull: false,
          masterMeta: masterContent,
          videoInfo: probe ? {
            width: probe.streams?.find(s => s.codec_type === 'video')?.width,
            height: probe.streams?.find(s => s.codec_type === 'video')?.height,
            codec: probe.streams?.find(s => s.codec_type === 'video')?.codec_name,
            bandwidth: estimateBandwidth(probe)
          } : null
        };
        activeStreams.set(streamId, streamInfo);

        resolve({
          success: true,
          streamId,
          playlistUrl: `/hls/${streamId}/master.m3u8`,
          mediaPlaylistUrl: `/hls/${streamId}/stream_main.m3u8`, // для отладки
          type: 'hls',
          duration: adjustedDuration,
          originalDuration: duration,
          seekOffset: startTime || 0,
          audioTrack: audioMapping.selectedTrack,
          multiChannel: multiChannel
        });
      }
    });

    ffmpeg.on('close', (code) => {
      console.log(`[${streamId}] FFmpeg завершился с кодом ${code}`);
      newStream.delete(streamId);
    });

    ffmpeg.on('error', (err) => {
      processExited = true;
      newStream.delete(streamId);
      clearTimeout(processTimeout);
      console.error(`[${streamId}] FFmpeg процесс ошибка:`, err);
      const currentStream = activeStreams.get(streamId);
      if (currentStream && currentStream.process === ffmpeg) {
        activeStreams.delete(streamId);
      }
      if (!playlistCreated) {
        reject(err);
      }
    });
  });
}

// ============ КОРНЕВОЙ ПУТЬ ============
app.get('/', async (req, res) => {
  try {
    const response = await fetch('https://cash94.github.io/msx/index.html');
    const html = await response.text();
    res.send(html);
  } catch (error) {
    res.sendFile(path.join(__dirname, 'public', 'index.html'));
  }
});

app.get('/catalog-worker.js', async (req, res) => {
  try {
    const response = await fetch('https://cash94.github.io/msx/js/catalog-worker.js');
    if (!response.ok) throw new Error('GitHub: HTTP ' + response.status);
    const code = await response.text();

    res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    res.send(code);
  } catch (error) {
    console.error('Worker proxy error:', error.message);
    res.status(502).send('// Worker unavailable');
  }
});

app.get('/torrents-worker.js', async (req, res) => {
  try {
    const response = await fetch('https://cash94.github.io/msx/js/torrents-worker.js');
    if (!response.ok) throw new Error('HTTP ' + response.status);
    const code = await response.text();
    res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    res.send(code);
  } catch (error) {
    console.error('Torrents worker proxy error:', error.message);
    res.status(502).send('// Worker unavailable');
  }
});

app.get('/potate', async (req, res) => {
  try {
    const response = await fetch('https://cash94.github.io/msx/potate.html');
    const html = await response.text();
    res.send(html);
  } catch (error) {
    res.sendFile(path.join(__dirname, 'public', 'index.html'));
  }
});

// MSX эндпоинты
app.get('/msx/start.json', (req, res) => {
  const protocol = req.protocol;
  const host = req.get('host');
  const baseUrl = `${protocol}://${host}`;

  res.json({
    name: "TorrStream",
    type: "list",
    headline: "TorrStream",
    version: "1.0.0",
    parameter: `content:${baseUrl}/msx/start.json`,
    action: "[settings:validate_links:0|home]",
    template: {
      type: "separate",
      layout: "0,0,2,3",
      color: "msx-glass"
    },
    items: [
      {
        image: `${baseUrl}/msx/icon.png`,
        label: "Запустить TorrStream",
        action: `link:${baseUrl}`
      }
    ]
  });
});

app.get('/msx/icon.png', (req, res) => {
  res.redirect('https://cash94.github.io/msx/favicon.ico');
});

// API эндпоинты (без изменений)

app.get('/api/version', (req, res) => {
  res.json({
    version: version
  });
});

app.get('/api/client/config', (req, res) => {
  const clientIdFromQuery = req.query.clientId;
  const clientId = clientIdFromQuery || getClientId(req);
  const client = getClientFromCache(clientId);
  const clientConfig = client?.torrentServer || {};

  const config = {
    url: clientConfig.url || '',
    authEnabled: clientConfig.authEnabled || false,
    login: clientConfig.login || '',
    password: clientConfig.password || '',
    hasPassword: !!(clientConfig.password)
  };

  const hasSavedConfig = !!(clientConfig.url);

  res.json({
    clientId,
    config,
    hasSavedConfig,
    timestamp: Date.now()
  });
});

app.post('/api/client/config', (req, res) => {
  //const clientId = getClientId(req);
  const { url, authEnabled, login, password, clientId } = req.body;

  let client = getClientFromCache(clientId);
  if (!client) {
    client = { firstSeen: Date.now() };
  }

  client.torrentServer = {
    url: url || '',
    authEnabled: authEnabled || false,
    login: login || '',
    ...(password ? { password } : {})
  };
  client.lastSeen = Date.now();

  saveClientToCache(clientId, client);

  res.json({
    success: true,
    clientId,
    message: 'Конфигурация сохранена'
  });
});

app.delete('/api/client/config', (req, res) => {
  const clientId = getClientId(req);

  // Проверяем, есть ли запрос на полное удаление клиента
  const deleteClientCompletely = req.query.deleteClient === 'true' || req.body?.deleteClient === true;

  let client = getClientFromCache(clientId);

  if (!client) {
    return res.status(404).json({
      success: false,
      error: 'Клиент не найден'
    });
  }

  if (deleteClientCompletely) {
    // Полное удаление клиента
    console.log(`🗑️ Удаление клиента ${clientId} и всех связанных данных...`);

    // Удаляем все связанные данные клиента
    try {
      // 1. Удаляем таймкоды клиента
      const timecodeFiles = fs.readdirSync(TIMECODES_DIR);
      let deletedTimecodes = 0;
      for (const file of timecodeFiles) {
        if (file.endsWith('.json')) {
          const filePath = path.join(TIMECODES_DIR, file);
          try {
            const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
            if (data.clientId === clientId) {
              fs.unlinkSync(filePath);
              deletedTimecodes++;
            }
          } catch (e) {
            // Игнорируем ошибки чтения
          }
        }
      }
      console.log(`   🗑️ Удалено таймкодов: ${deletedTimecodes}`);

      // 2. Удаляем предпочтения аудио клиента
      const audioPrefFiles = fs.readdirSync(AUDIO_PREFS_DIR);
      let deletedAudioPrefs = 0;
      for (const file of audioPrefFiles) {
        if (file.endsWith('.json')) {
          const filePath = path.join(AUDIO_PREFS_DIR, file);
          try {
            const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
            if (data.clientId === clientId) {
              fs.unlinkSync(filePath);
              deletedAudioPrefs++;
            }
          } catch (e) {
            // Игнорируем ошибки чтения
          }
        }
      }
      console.log(`   🗑️ Удалено аудио предпочтений: ${deletedAudioPrefs}`);

      // 3. Удаляем историю клиента
      const historyPath = path.join(HISTORY_DIR, `${clientId}.json`);
      if (fs.existsSync(historyPath)) {
        fs.unlinkSync(historyPath);
        console.log(`   🗑️ Удалена история клиента`);
      }

      // 4. Удаляем файл клиента
      deleteClientFromCache(clientId);
      console.log(`   🗑️ Удален профиль клиента`);

    } catch (error) {
      console.error(`Ошибка при удалении данных клиента ${clientId}:`, error);
    }

    res.json({
      success: true,
      message: `Клиент ${clientId} полностью удален вместе со всеми данными`
    });

  } else {
    // Только удаление конфигурации TorrServer (старое поведение)
    delete client.torrentServer;
    saveClientToCache(clientId, client);

    res.json({
      success: true,
      message: 'Конфигурация TorrServer удалена'
    });
  }
});

app.get('/api/client/stats', (req, res) => {
  const clientId = getClientId(req);

  let client = getClientFromCache(clientId);
  if (!client) {
    client = {
      firstSeen: Date.now(),
      lastSeen: Date.now()
    };
  }

  const streams = Array.from(activeStreams.entries())
    .filter(([_, stream]) => stream.clients.has(clientId))
    .map(([id, stream]) => ({
      id,
      started: stream.startTime,
      duration: stream.duration,
      seekOffset: stream.seekOffset,
      url: stream.url.substring(0, 50) + (stream.url.length > 50 ? '...' : '')
    }));

  res.json({
    clientId,
    firstSeen: client.firstSeen,
    lastSeen: client.lastSeen,
    activeStreams: streams.length,
    streams,
    config: client.torrentServer ? {
      hasConfig: true,
      url: client.torrentServer.url ? '***' : null
    } : { hasConfig: false }
  });
});

app.get('/api/clients', (req, res) => {
  const auth = req.headers['x-admin-token'];
  if (auth !== 'videoloop-admin') {
    return res.status(403).json({ error: 'Доступ запрещен' });
  }

  const allClients = getAllClients();
  const clientsList = Object.entries(allClients).map(([id, data]) => ({
    id,
    firstSeen: data.firstSeen,
    lastSeen: data.lastSeen,
    userAgent: data.userAgent?.substring(0, 50),
    ip: data.ip,
    hasConfig: !!data.torrentServer
  }));

  res.json({
    total: clientsList.length,
    clients: clientsList
  });
});

// ============ ЭНДПОИНТЫ ДЛЯ СИНХРОНИЗАЦИИ КЛИЕНТОВ ============

// Создание кода синхронизации
app.post('/api/sync/create', (req, res) => {
  const { code, clientId } = req.body;

  if (!code || !clientId) {
    return res.status(400).json({ error: 'Требуется code и clientId' });
  }

  const codeFilePath = path.join(SYNC_DIR, `${code}.json`);

  // Проверяем, не существует ли уже такой код
  if (fs.existsSync(codeFilePath)) {
    return res.status(409).json({ error: 'Код уже существует, попробуйте другой' });
  }

  const syncData = {
    code: code,
    clientId: clientId,
    createdAt: Date.now(),
    expiresAt: Date.now() + 5 * 60 * 1000 // 5 минут
  };

  try {
    fs.writeFileSync(codeFilePath, JSON.stringify(syncData, null, 2));
    console.log(`🔑 Создан код синхронизации: ${code} для клиента ${clientId}`);

    // Устанавливаем таймер на удаление через 5 минут
    setTimeout(() => {
      if (fs.existsSync(codeFilePath)) {
        fs.unlinkSync(codeFilePath);
        console.log(`🗑️ Код синхронизации ${code} удален по истечении времени`);
      }
    }, 5 * 60 * 1000);

    res.json({
      success: true,
      message: 'Код синхронизации создан',
      code: code,
      expiresIn: 5 * 60 * 1000
    });
  } catch (error) {
    console.error('Ошибка создания кода синхронизации:', error);
    res.status(500).json({ error: error.message });
  }
});

// Проверка кода синхронизации
app.post('/api/sync/verify', (req, res) => {
  const { code } = req.body;

  if (!code) {
    return res.status(400).json({ error: 'Требуется code' });
  }

  const codeFilePath = path.join(SYNC_DIR, `${code}.json`);

  if (!fs.existsSync(codeFilePath)) {
    return res.status(404).json({ error: 'Код не найден или истек' });
  }

  try {
    const syncData = JSON.parse(fs.readFileSync(codeFilePath, 'utf8'));

    // Проверяем, не истек ли код
    if (Date.now() > syncData.expiresAt) {
      fs.unlinkSync(codeFilePath);
      return res.status(410).json({ error: 'Код истек' });
    }

    console.log(`✅ Код синхронизации ${code} проверен, clientId: ${syncData.clientId}`);

    // Удаляем код после использования
    fs.unlinkSync(codeFilePath);
    console.log(`🗑️ Код синхронизации ${code} удален после использования`);

    res.json({
      success: true,
      clientId: syncData.clientId,
      message: 'Код подтвержден'
    });
  } catch (error) {
    console.error('Ошибка проверки кода синхронизации:', error);
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/timecode/save', (req, res) => {
  // Проверяем, передан ли clientId в query параметре
  //const clientIdFromQuery = req.query.clientId;
  //const clientId = clientIdFromQuery || getClientId(req);
  const { clientId, hash, fileId, timecode, duration } = req.body;

  if (!hash || !fileId || timecode === undefined) {
    return res.status(400).json({ error: 'Требуется hash, fileId и timecode' });
  }

  saveTimecodeToCache(clientId, hash, fileId, timecode, duration);

  res.json({
    success: true,
    message: 'Таймкод сохранен'
  });
});

app.get('/api/timecode/get', (req, res) => {
  // Проверяем, передан ли clientId в query параметре
  const clientIdFromQuery = req.query.clientId;
  const clientId = clientIdFromQuery || getClientId(req);
  const { hash, fileId } = req.query;

  if (!hash || !fileId) {
    return res.status(400).json({ error: 'Требуется hash и fileId' });
  }

  const timecodeData = getTimecodeFromCache(clientId, hash, fileId);

  if (timecodeData) {
    res.json({
      success: true,
      timecode: timecodeData.timecode,
      duration: timecodeData.duration,
      timestamp: timecodeData.timestamp
    });
  } else {
    res.json({
      success: true,
      timecode: 0,
      duration: null
    });
  }
});

app.delete('/api/timecode/delete', (req, res) => {
  const clientId = getClientId(req);
  const { hash, fileId } = req.body;

  if (!hash || !fileId) {
    return res.status(400).json({ error: 'Требуется hash и fileId' });
  }

  deleteTimecodeFromCache(clientId, hash, fileId);

  res.json({
    success: true,
    message: 'Таймкод удален'
  });
});

app.get('/api/timecode/list', (req, res) => {
  const clientId = getClientId(req);
  const clientTimecodes = getClientTimecodesFromCache(clientId);

  res.json({
    success: true,
    count: clientTimecodes.length,
    timecodes: clientTimecodes
  });
});

app.post('/api/audio/pref/save', (req, res) => {
  const clientId = getClientId(req);
  const { hash, fileId, audioTrack } = req.body;

  if (!hash || !fileId || audioTrack === undefined) {
    return res.status(400).json({ error: 'Требуется hash, fileId и audioTrack' });
  }

  saveAudioPrefToCache(clientId, hash, fileId, audioTrack);

  res.json({
    success: true,
    message: 'Предпочтение аудиодорожки сохранено'
  });
});

app.get('/api/audio/pref/get', (req, res) => {
  const clientId = getClientId(req);
  const { hash, fileId } = req.query;

  if (!hash || !fileId) {
    return res.status(400).json({ error: 'Требуется hash и fileId' });
  }

  const pref = getAudioPrefFromCache(clientId, hash, fileId);

  if (pref) {
    res.json({
      success: true,
      audioTrack: pref.audioTrack,
      timestamp: pref.timestamp
    });
  } else {
    res.json({
      success: true,
      audioTrack: null
    });
  }
});

app.delete('/api/audio/pref/delete', (req, res) => {
  const clientId = getClientId(req);
  const { hash, fileId } = req.body;

  if (!hash || !fileId) {
    return res.status(400).json({ error: 'Требуется hash и fileId' });
  }

  deleteAudioPrefFromCache(clientId, hash, fileId);

  res.json({
    success: true,
    message: 'Предпочтение аудиодорожки удалено'
  });
});

app.get('/api/file/info', async (req, res) => {
  const { hash, fileId } = req.query;
  const clientId = getClientId(req);

  if (!hash || !fileId) {
    return res.status(400).json({ error: 'Требуется hash и fileId' });
  }

  // Проверяем кэш
  const cachedData = getFileInfoFromCache(hash, fileId);
  if (cachedData) {
    console.log(`📦 Используем кэшированную информацию для ${hash}/${fileId}`);
    return res.json(cachedData);
  }

  try {
    const client = getClientFromCache(clientId);
    const torrServerUrl = client?.torrentServer?.url;
    if (!torrServerUrl) {
      return res.status(400).json({ error: 'TorrServer URL не найден' });
    }

    const fileUrl = `${torrServerUrl}/play/${hash}/${fileId}`;
    console.log(`🔍 Запрос информации о файле через Worker: ${fileUrl}`);

    const responseData = await getFileInfoViaWorker(fileUrl);

    // Сохраняем в кэш
    saveFileInfoToCache(hash, fileId, responseData);
    console.log(`💾 Сохранена информация в кэш для ${hash}/${fileId}`);

    res.json(responseData);

  } catch (error) {
    console.error('Ошибка получения информации о файле:', error.message);
    res.status(500).json({ error: error.message });
  }
});

// ============ SPEEDTEST ЭНДПОИНТЫ ============

// Генерация тестового файла для замера скорости (200 MB)
app.get('/api/speedtest/download/:id', (req, res) => {
  const testId = req.params.id;
  const TEST_SIZE = 200 * 1024 * 1024; // 200 MB

  console.log(`📊 SpeedTest: запрос тестового файла ${testId}, размер ${TEST_SIZE} байт`);

  res.setHeader('Content-Type', 'application/octet-stream');
  res.setHeader('Content-Length', TEST_SIZE);
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  res.setHeader('X-Test-Id', testId);

  const CHUNK_SIZE = 256 * 1024;
  let sent = 0;
  let isClientConnected = true;

  req.on('close', () => {
    isClientConnected = false;
    console.log(`📊 SpeedTest: клиент отключился ${testId}, отправлено ${sent} байт`);
  });

  function sendChunk() {
    if (!isClientConnected) return;

    const remaining = TEST_SIZE - sent;
    if (remaining <= 0) {
      console.log(`📊 SpeedTest: отправка завершена для ${testId}, всего ${sent} байт`);
      res.end();
      return;
    }

    const chunkSize = Math.min(CHUNK_SIZE, remaining);
    const buffer = Buffer.alloc(chunkSize);
    for (let i = 0; i < chunkSize; i++) {
      buffer[i] = (i & 0xFF);
    }

    const canContinue = res.write(buffer);
    sent += chunkSize;

    if (canContinue) {
      setImmediate(sendChunk);
    } else {
      res.once('drain', () => setImmediate(sendChunk));
    }
  }

  sendChunk();
});

// Эндпоинт для замера скорости между TorrServer и TorrStream (серверный замер)
app.get('/api/speedtest/measure-torrserver', async (req, res) => {
  const torrServerUrl = req.query.url;
  const TIMEOUT_MS = 20000; // 20 секунд
  const TEST_FILE_SIZE = 200 * 1024 * 1024; // 200 MB

  if (!torrServerUrl) {
    return res.status(400).json({ error: 'URL не указан' });
  }

  const cleanUrl = torrServerUrl.replace(/\/$/, '');
  const testUrl = `${cleanUrl}/download/200`;

  console.log(`📊 SpeedTest: серверный замер ${testUrl}`);

  const startTime = Date.now();
  let receivedLength = 0;
  let timedOut = false;

  const timeoutId = setTimeout(() => {
    timedOut = true;
    console.log(`⏱️ Таймаут 20 секунд, получено ${(receivedLength / (1024 * 1024)).toFixed(0)} MB`);
  }, TIMEOUT_MS);

  try {
    // Получаем заголовки авторизации из запроса клиента
    const authHeader = req.headers.authorization;
    const headers = {};

    if (authHeader) {
      headers['Authorization'] = authHeader;
    }

    const response = await fetch(testUrl, {
      method: 'GET',
      headers: headers
    });

    if (!response.ok) {
      clearTimeout(timeoutId);
      if (response.status === 401) {
        return res.status(401).json({ error: 'Ошибка авторизации TorrServer' });
      }
      return res.status(response.status).json({ error: `HTTP ${response.status}` });
    }

    const reader = response.body.getReader();

    while (!timedOut) {
      const result = await reader.read();
      if (result.done) break;
      receivedLength += result.value.length;
    }

    clearTimeout(timeoutId);

    const endTime = Date.now();
    const durationSec = (endTime - startTime) / 1000;

    let speedMbps = 0;
    let speedBps = 0;
    if (durationSec > 0 && receivedLength > 0) {
      speedBps = receivedLength / durationSec;
      speedMbps = (speedBps * 8) / (1024 * 1024);
    }

    console.log(`📊 SpeedTest: серверный замер завершен, скорость ${speedMbps.toFixed(2)} Mbps, получено ${(receivedLength / (1024 * 1024)).toFixed(0)} MB за ${durationSec.toFixed(1)}с`);

    res.json({
      success: true,
      speedMbps: speedMbps.toFixed(2) + ' Mbps',
      speedBytesPerSec: speedBps,
      durationMs: endTime - startTime,
      bytesReceived: receivedLength,
      timeoutReached: timedOut,
      testCompleted: receivedLength >= TEST_FILE_SIZE
    });

  } catch (error) {
    clearTimeout(timeoutId);
    console.error('❌ SpeedTest серверный замер ошибка:', error.message);
    res.status(500).json({ error: error.message });
  }
});

app.get('/hls/stream', async (req, res) => {
  const videoUrl = req.query.url;
  const seekParam = req.query.start || req.query.seek || req.query.t;
  const durationParam = req.query.duration || req.query.duration || req.query.duration;
  const audioTrack = req.query.audio ? parseInt(req.query.audio) : null;
  const multiChannel = req.query.multiChannel === 'true' || req.query.multiChannel === '1';
  const subTrack = req.query.sub && req.query.sub != -1 ? parseInt(req.query.sub) : null;
  const dv = req.query.dv === 'true';
  const clientId = getClientId(req);

  if (!videoUrl) return res.status(400).json({ error: 'URL не указан' });
  const decodedUrl = decodeURIComponent(videoUrl);

  try { new URL(decodedUrl); } catch (e) { return res.status(400).json({ error: 'Некорректный URL' }); }

  const ffmpegAvailable = await checkFfmpeg();
  if (!ffmpegAvailable) return res.status(500).json({ error: 'FFmpeg не установлен' });

  let duration = parseFloat(durationParam);

  let startTime = null;
  if (seekParam) {
    const parsed = parseFloat(seekParam);
    if (isFinite(parsed) && parsed >= 0) {
      startTime = parsed;
      console.log(`[${clientId}] 🔍 Seek запрошен: ${startTime.toFixed(2)}s`);
    }
  }

  const streamId = crypto.randomBytes(16).toString('hex');

  try {
    const client = getClientFromCache(clientId);
    const torrServerUrl = client?.torrentServer?.url || null;
    const result = await createHLSStream(decodedUrl, streamId, startTime, torrServerUrl, audioTrack, false, multiChannel, duration, clientId, subTrack, null, dv);
    result.clientId = clientId;
    result.audioTrack = audioTrack;
    result.multiChannel = multiChannel;
    res.json(result);
  } catch (error) {
    console.error('Ошибка создания потока:', error);
    res.status(500).json({ error: error.message });
  }
});

app.post('/hls/stream/seek', async (req, res) => {
  const { streamId, seekTime, duration, sub, dv } = req.body;
  const clientId = getClientId(req);
  const dvParam = dv === 'true';

  if (!streamId || seekTime === undefined || seekTime === null) {
    return res.status(400).json({ error: 'Требуется streamId и seekTime' });
  }

  console.log(`[${clientId}] [SEEK] Запрос перемотки для ${streamId} на ${seekTime.toFixed(2)}s`);

  await queueOperation(streamId, async () => {
    const oldStream = activeStreams.get(streamId);
    if (!oldStream) {
      throw new Error('Поток не найден');
    }

    const videoUrl = oldStream.url;
    const clients = new Set(oldStream.clients);
    const audioTrack = oldStream.audioTrack;
    const multiChannel = oldStream.multiChannel || false;
    const oldOutputDir = oldStream.outputDir;
    const subTrack = sub != -1 ? parseInt(sub) : null;
    const durationTime = parseFloat(duration);
    const masterMeta = oldStream.masterMeta;

    console.log(`[${clientId}] [SEEK] Текущих клиентов: ${clients.size}, аудиодорожка: ${audioTrack}, многоканальный: ${multiChannel}`);

    if (oldStream.process) {
      await killFfmpegProcess(oldStream.process, streamId);
    }

    activeStreams.delete(streamId);

    if (oldOutputDir) {
      console.log(`[${clientId}] [SEEK] Очистка старой директории: ${oldOutputDir}`);
      await cleanupStreamDir(streamId, oldOutputDir).catch(err => {
        console.error(`[${streamId}] Ошибка очистки старой директории:`, err);
      });
    }

    try {
      console.log(`[${clientId}] [SEEK] Создание нового потока ${streamId} с seek на ${seekTime.toFixed(2)}s`);

      const client = getClientFromCache(clientId);
      const torrServerUrl = client?.torrentServer?.url || null;

      const result = await createHLSStream(videoUrl, streamId, seekTime, torrServerUrl, audioTrack, true, multiChannel, durationTime, clientId, subTrack, masterMeta, dvParam);

      const newStream = activeStreams.get(streamId);
      if (newStream) {
        clients.forEach(client => newStream.clients.add(client));
        console.log(`[${clientId}] [SEEK] Перенесено ${newStream.clients.size} клиентов`);
      }

      res.json({
        success: true,
        streamId: streamId,
        playlistUrl: `/hls/${streamId}/master.m3u8`,
        duration: result.duration,
        originalDuration: result.originalDuration,
        seekOffset: seekTime,
        audioTrack: audioTrack,
        multiChannel: multiChannel,
        clientId,
        sub
      });

    } catch (error) {
      console.error('[SEEK] Ошибка создания нового потока:', error);
      throw error;
    }
  }).catch(error => {
    console.error('[SEEK] Ошибка в очереди:', error);
    if (!res.headersSent) {
      res.status(500).json({ error: 'Ошибка перемотки: ' + error.message });
    }
  });
});

// app.get('/hls/:streamId/:file', (req, res) => {
//   const { streamId, file } = req.params;
//   const stream = activeStreams.get(streamId);
//   if (stream) {
//     stream.lastActivity = Date.now();
//   }
//   const clientId = req.clientId || getClientId(req);
//   const filePath = path.join(HLS_DIR, streamId, file);

//   if (!filePath.startsWith(HLS_DIR)) {
//     return res.status(403).json({ error: 'Доступ запрещен' });
//   }

//   fs.access(filePath, fs.constants.F_OK, (err) => {
//     if (err) {
//       console.log(`[${clientId}] [${streamId}] Файл не найден: ${file}`);
//       return res.status(404).json({ error: 'Файл не найден' });
//     }

//     // ============ ТОЧНЫЙ УЧЕТ ТРАФИКА ============
//     // Считаем реальный размер файла на диске и добавляем в статистику
//     if (!file.endsWith('.m3u8')) {
//       try {
//         const stats = fs.statSync(filePath);
//         addClientTraffic(clientId, stats.size);
//       } catch (e) { /* Игнорируем ошибки чтения */ }
//     }

//     // const stream = activeStreams.get(streamId);
//     // if (stream && file.endsWith('.m3u8')) {
//     //   if (!stream.clients.has(clientId)) {
//     //     console.log(`[${clientId}] [${streamId}] Новый клиент подключился`);
//     //     stream.clients.add(clientId);
//     //     if (stream.timeout) {
//     //       clearTimeout(stream.timeout);
//     //       stream.timeout = null;
//     //     }
//     //   }

//     //   req.on('close', () => {
//     //     setTimeout(() => {
//     //       if (stream && stream.clients.has(clientId)) {
//     //         setTimeout(() => {
//     //           if (stream && stream.clients.has(clientId)) {
//     //             stream.clients.delete(clientId);
//     //             console.log(`[${clientId}] [${streamId}] Клиент отключился, осталось: ${stream.clients.size}`);
//     //             if (stream.clients.size === 0) {
//     //               console.log(`[${streamId}] Нет клиентов, остановка через 5с`);
//     //               if (stream.timeout) clearTimeout(stream.timeout);
//     //               stream.timeout = setTimeout(() => {
//     //                 const currentStream = activeStreams.get(streamId);
//     //                 if (currentStream && currentStream.clients.size === 0) {
//     //                   console.log(`[${streamId}] Останавливаем FFmpeg`);
//     //                   if (currentStream.process) {
//     //                     killFfmpegProcess(currentStream.process, streamId);
//     //                   }
//     //                   activeStreams.delete(streamId);
//     //                   cleanupStreamDir(streamId, currentStream.outputDir);
//     //                 }
//     //               }, 5000);
//     //             }
//     //           }
//     //         }, 2000);
//     //       }
//     //     }, 1000);
//     //   });
//     // }

//     if (file.endsWith('.m3u8')) {
//       res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
//       res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
//       res.setHeader('Pragma', 'no-cache');
//       res.setHeader('Expires', '0');
//     } else if (file.endsWith('.mp4')) {
//       res.setHeader('Content-Type', 'video/mp4');
//       res.setHeader('Cache-Control', 'public, max-age=60');
//     }

//     res.sendFile(filePath);
//   });
// });

app.get('/hls/status/:streamId', (req, res) => {
  const clientId = getClientId(req);
  const stream = activeStreams.get(req.params.streamId);

  if (stream) {
    let files = [];
    try {
      files = fs.existsSync(stream.outputDir) ? fs.readdirSync(stream.outputDir) : [];
    } catch (e) {
      console.error(`[${stream.id}] Ошибка чтения директории:`, e);
    }

    res.json({
      id: stream.id,
      url: stream.url,
      uptime: Date.now() - stream.startTime,
      clients: stream.clients.size,
      clientsList: Array.from(stream.clients),
      videoInfo: stream.videoInfo,
      duration: stream.duration,
      originalDuration: stream.originalDuration,
      seekOffset: stream.seekOffset,
      audioTrack: stream.audioTrack,
      filesCount: files.length,
      initExists: fs.existsSync(stream.initPath),
      playlistExists: fs.existsSync(stream.playlistPath),
      ffmpegRunning: stream.process && !stream.process.killed,
      hasClient: stream.clients.has(clientId)
    });
  } else {
    res.status(404).json({ error: 'Поток не найден' });
  }
});

app.post('/hls/stop/:streamId', async (req, res) => {
  const clientId = getClientId(req);
  const stream = activeStreams.get(req.params.streamId);

  if (stream) {
    if (stream.timeout) clearTimeout(stream.timeout);

    if (stream.process) { //&& !stream.process.killed) {
      await killFfmpegProcess(stream.process, stream.id);
    }

    activeStreams.delete(req.params.streamId);
    await cleanupStreamDir(req.params.streamId, stream.outputDir);

    console.log(`[${clientId}] Поток ${req.params.streamId} остановлен`);
    res.json({ success: true });
  } else {
    res.status(404).json({ error: 'Поток не найден' });
  }
});

// Эндпоинт для удаления старых сегментов HLS (Асинхронный + Калибровка RAM)
app.post('/hls/cleanup-segments/:streamId', async (req, res) => {
  const { streamId } = req.params;
  const { keepFromSegment } = req.body;

  // Валидация
  const keepFrom = parseInt(keepFromSegment, 10);
  if (isNaN(keepFrom) || keepFrom < 0) {
    return res.status(400).json({ success: false, error: 'Некорректное значение keepFromSegment' });
  }

  const streamDir = path.join(HLS_DIR, streamId);

  // Асинхронная проверка директории
  try {
    await fs.promises.access(streamDir);
  } catch (e) {
    return res.status(404).json({ error: 'Директория потока не найдена' });
  }

  try {
    // 1. Одно асинхронное чтение директории
    const files = await fs.promises.readdir(streamDir);
    const segments = files
      .filter(file => file.startsWith('segment') && file.endsWith('.mp4'))
      .map(file => {
        const match = file.match(/segment(\d+)\.mp4/);
        return match ? { file, number: parseInt(match[1], 10) } : null;
      })
      .filter(s => s !== null);

    segments.sort((a, b) => a.number - b.number);
    const currentCount = segments.length;
    const stream = activeStreams.get(streamId);

    // 2. Определяем, что нужно удалить
    const toDelete = segments.filter(s => s.number < keepFrom);

    // 3. Параллельное асинхронное удаление (не блокирует Event Loop!)
    const deletePromises = toDelete.map(seg => {
      const filePath = path.join(streamDir, seg.file);
      return fs.promises.unlink(filePath).catch(() => null); // Игнорируем ошибки удаления
    });

    const deleteResults = await Promise.all(deletePromises);
    const deletedCount = deleteResults.filter(r => r !== null).length;

    // Считаем остаток математически (без второго чтения диска!)
    const remainingSegments = currentCount - deletedCount;

    // === ВАША ЛОГИКА: ЖЕСТКАЯ СИНХРОНИЗАЦИЯ (КАЛИБРОВКА) ===
    if (stream) {
      // Приравниваем RAM к фактическому остатку на диске
      stream.segmentCount = remainingSegments;
      console.log(`📊 Синхронизация RAM: segmentCount установлен в ${remainingSegments} (было ~${currentCount}, удалено ${deletedCount})`);
    } else {
      console.log(`📊 Сегментов: было ${currentCount}, удалено ${deletedCount}, осталось ${remainingSegments}`);
    }

    // 4. Логика пробуждения потока, если буфер освободился
    if (remainingSegments <= (stream.minSegments || 15) && stream.isPaused) {
      console.log(`✅ Сегментов ${remainingSegments} <= ${stream.minSegments}, возобновляем поток`);

      let processAlive = false;
      try {
        if (stream.process) {
          process.kill(stream.process.pid, 0); // Проверка существования
          processAlive = true;
        }
      } catch (e) {
        console.log(`⚠️ Процесс FFmpeg мертв, сбрасываем флаги паузы`);
        stream.isPaused = false;
      }

      if (processAlive) {
        if (isWindows && windowsPause) {
          await windowsPause.resume(stream.process.pid).catch(() => { });
        } else {
          try { stream.process.kill('SIGCONT'); } catch (e) { }
        }
        stream.isPaused = false;
      }
    }

    res.json({
      success: true,
      streamId,
      keepFromSegment: keepFrom,
      deleted: deletedCount,
      remaining: remainingSegments,
      wasPaused: stream?.isPaused || false,
      message: `Удалено ${deletedCount} сегментов. Осталось: ${remainingSegments}`
    });
  } catch (error) {
    console.error(`❌ Ошибка очистки сегментов:`, error);
    res.status(500).json({ success: false, error: error.message });
  }
});

// ============ PAUSE/RESUME ЭНДПОИНТЫ ============
// Приостановка процесса FFmpeg
app.post('/api/stream/pause', async (req, res) => {
  const { streamId } = req.body;

  if (!streamId) {
    return res.status(400).json({ error: 'Требуется streamId' });
  }

  const stream = activeStreams.get(streamId);
  if (!stream) { // || !stream.process || stream.process.killed) {
    return res.status(404).json({ error: 'Поток не найден' });
  }

  // Windows не поддерживает SIGSTOP
  if (isWindows && windowsPause) {
    try {
      if (!stream.isPaused) {
        await windowsPause.suspend(stream.process.pid);
        stream.isPaused = true;
        console.log(`[${streamId}] FFmpeg приостановлен (SIGSTOP)`);
        return res.json({ success: true, message: 'Поток приостановлен (Windows)' });
      } else {
        stream.isPaused = true;
        console.log(`[${streamId}] FFmpeg приостановлен (SIGSTOP)`);
        return res.json({ success: true, message: 'Поток приостановлен (Windows)' });
      }
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  }

  try {
    if (!stream.isPaused) {
      stream.process.kill('SIGSTOP');
      stream.isPaused = true;
      console.log(`[${streamId}] FFmpeg приостановлен (SIGSTOP)`);
      res.json({ success: true, message: 'Поток приостановлен' });
    } else {
      stream.isPaused = true;
      console.log(`[${streamId}] FFmpeg приостановлен (SIGSTOP)`);
      res.json({ success: true, message: 'Поток приостановлен' });
    }
  } catch (err) {
    console.error(`[${streamId}] Ошибка приостановки:`, err);
    res.status(500).json({ error: err.message });
  }
});

// Возобновление процесса FFmpeg
app.post('/api/stream/resume', async (req, res) => {
  const { streamId } = req.body;

  if (!streamId) {
    return res.status(400).json({ error: 'Требуется streamId' });
  }

  const stream = activeStreams.get(streamId);
  if (!stream) {
    return res.status(404).json({ error: 'Поток не найден' });
  }

  // Windows не поддерживает SIGCONT
  if (isWindows && windowsPause) {
    try {
      if (stream.isPaused) {
        stream.isPaused = false;
        console.log(`[${streamId}] FFmpeg возобновлен (SIGCONT)`);
        return res.json({ success: true, message: 'Поток возобновлён (Windows)' });
      } else {
        await windowsPause.resume(stream.process.pid);
        stream.isPaused = false;
        console.log(`[${streamId}] FFmpeg возобновлен (SIGCONT)`);
        return res.json({ success: true, message: 'Поток возобновлён (Windows)' });
      }
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  }

  try {
    if (stream.isPaused) {
      stream.isPaused = false;
      console.log(`[${streamId}] FFmpeg возобновлен (SIGCONT)`);
      res.json({ success: true, message: 'Поток возобновлен' });
    } else {
      stream.process.kill('SIGCONT');
      stream.isPaused = false;
      console.log(`[${streamId}] FFmpeg возобновлен (SIGCONT)`);
      res.json({ success: true, message: 'Поток возобновлен' });
    }
  } catch (err) {
    console.error(`[${streamId}] Ошибка возобновления:`, err);
    res.status(500).json({ error: err.message });
  }
});

// Обновление активности потока (вызывается из плеера)
app.post('/hls/activity/:streamId', (req, res) => {
  const { streamId } = req.params;
  const stream = activeStreams.get(streamId);

  if (stream) {
    stream.lastActivity = Date.now();
    console.log(`💓 [${streamId}] Активность обновлена по запросу клиента`);
    res.json({ success: true, lastActivity: stream.lastActivity });
  } else {
    res.status(404).json({ success: false, error: 'Поток не найден' });
  }
});

app.get('/video-info', async (req, res) => {
  const videoUrl = req.query.url;
  const clientId = getClientId(req);

  if (!videoUrl) return res.status(400).json({ error: 'URL не указан' });
  const decodedUrl = decodeURIComponent(videoUrl);

  try {
    const [info, duration] = await Promise.all([
      detectVideoCodec(decodedUrl).catch(() => ({ codec: 'unknown' })),
      getVideoDuration(decodedUrl)
    ]);
    res.json({ ...info, duration });
  } catch (error) {
    console.error(`[${clientId}] Ошибка получения информации о видео:`, error);
    res.status(500).json({ error: error.message });
  }
});

app.get('/api/tmdb/search', async (req, res) => {
  const { query, year, type = 'movie' } = req.query;
  const protocol = req.protocol || (req.headers['x-forwarded-proto'] || 'http').split(',')[0];

  if (!query) {
    return res.status(400).json({ error: 'Требуется параметр query' });
  }

  try {
    const TMDB_API_KEY = '064ea5b59beec7eccb3fe99059d58a50';
    const TMDB_API_URL = `${protocol}://tsapi.hnar.online`;

    const endpoint = type === 'tv' ? 'tv' : 'movie';
    let url = `${TMDB_API_URL}/search/${endpoint}?api_key=${TMDB_API_KEY}&query=${encodeURIComponent(query)}&language=ru-RU`;

    if (year) {
      if (type === 'tv') {
        url += `&first_air_date_year=${year}`;
      } else {
        url += `&year=${year}`;
      }
    }

    console.log(`🔍 Прокси запрос к TMDB (${type}): ${url}`);

    const response = await fetch(url);
    const data = await response.json();

    res.json(data);
  } catch (error) {
    console.error('❌ Ошибка TMDB прокси:', error);
    res.status(500).json({ error: 'Ошибка при запросе к TMDB' });
  }
});

app.get('/api/tmdb/details', async (req, res) => {
  const { id, type = 'movie' } = req.query;
  const protocol = req.protocol || (req.headers['x-forwarded-proto'] || 'http').split(',')[0];

  if (!id) {
    return res.status(400).json({ error: 'Требуется параметр id' });
  }

  // Сначала проверяем кэш
  const cachedData = getTmdbFromCacheDetail(type, id);
  if (cachedData) {
    console.log(`📦 Возвращаем детали из кэша TMDB: ${type}/${id}`);
    return res.json(cachedData);
  }

  try {
    const TMDB_API_KEY = '064ea5b59beec7eccb3fe99059d58a50';
    const TMDB_API_URL = `${protocol}://tsapi.hnar.online`;

    const endpoint = type === 'tv' ? 'tv' : 'movie';
    const url = `${TMDB_API_URL}/${endpoint}/${id}?api_key=${TMDB_API_KEY}&language=ru-RU&append_to_response=credits,videos,images,similar,recommendations`;

    console.log(`🔍 Прокси запрос к TMDB (детали ${type}): ${url}`);

    const response = await fetch(url);

    if (!response.ok) {
      if (response.status === 404) {
        return res.status(404).json({ error: 'Контент не найден' });
      }
      throw new Error(`HTTP ${response.status}`);
    }

    const data = await response.json();

    // Добавляем дополнительные поля для удобства
    const enrichedData = {
      ...data,
      type: type,
      title: type === 'tv' ? data.name : data.title,
      original_title: type === 'tv' ? data.original_name : data.original_title,
      release_date: type === 'tv' ? data.first_air_date : data.release_date,
      // Форматируем информацию о сезонах для ТВ-шоу
      seasons: type === 'tv' ? data.seasons?.map(season => ({
        id: season.id,
        season_number: season.season_number,
        episode_count: season.episode_count,
        air_date: season.air_date,
        poster_path: season.poster_path,
        name: season.name,
        overview: season.overview
      })) : undefined,
      // Форматируем актерский состав
      cast: data.credits?.cast?.slice(0, 20).map(person => ({
        id: person.id,
        name: person.name,
        character: person.character,
        profile_path: person.profile_path,
        order: person.order
      })),
      // Форматируем съемочную группу (режиссеры, сценаристы)
      crew: {
        directors: data.credits?.crew?.filter(person => person.job === 'Director').map(person => ({
          id: person.id,
          name: person.name,
          profile_path: person.profile_path
        })),
        writers: data.credits?.crew?.filter(person => person.job === 'Writer' || person.job === 'Screenplay').map(person => ({
          id: person.id,
          name: person.name,
          job: person.job,
          profile_path: person.profile_path
        }))
      },
      // Трейлеры
      videos: data.videos?.results?.filter(video => video.site === 'YouTube').map(video => ({
        key: video.key,
        name: video.name,
        type: video.type,
        official: video.official
      })),
      // Постеры и бэкдропы
      images: {
        posters: data.images?.posters?.slice(0, 10).map(image => ({
          file_path: image.file_path,
          width: image.width,
          height: image.height,
          iso_639_1: image.iso_639_1
        })),
        backdrops: data.images?.backdrops?.slice(0, 10).map(image => ({
          file_path: image.file_path,
          width: image.width,
          height: image.height
        }))
      },
      // Похожие фильмы/шоу
      similar: data.similar?.results?.slice(0, 12).map(item => ({
        id: item.id,
        title: type === 'tv' ? item.name : item.title,
        poster_path: item.poster_path,
        release_date: type === 'tv' ? item.first_air_date : item.release_date,
        vote_average: item.vote_average
      })),
      // Рекомендации
      recommendations: data.recommendations?.results?.slice(0, 12).map(item => ({
        id: item.id,
        title: type === 'tv' ? item.name : item.title,
        poster_path: item.poster_path,
        release_date: type === 'tv' ? item.first_air_date : item.release_date,
        vote_average: item.vote_average
      }))
    };

    // ---- СОХРАНЯЕМ В КЭШ ----
    try {
      const key = `${type}_${id}`;

      // Сохраняем в RAM
      tmdbDetailCache.set(key, enrichedData);

      // Сохраняем на диск
      if (!fs.existsSync(TMDB_DETAIL_CACHE_DIR)) {
        fs.mkdirSync(TMDB_DETAIL_CACHE_DIR, { recursive: true });
      }
      const cacheFilename = `${type}_${id}.json`;
      const cacheFilePath = path.join(TMDB_DETAIL_CACHE_DIR, cacheFilename);
      fs.writeFileSync(cacheFilePath, JSON.stringify(enrichedData, null, 2), 'utf8');

      console.log(`💾 Сохранено в кэш деталей (RAM + диск): ${cacheFilePath}`);
    } catch (cacheError) {
      console.error('⚠️ Ошибка при сохранении в кэш:', cacheError.message);
    }

    res.json(enrichedData);
  } catch (error) {
    console.error('❌ Ошибка TMDB прокси (details):', error);
    res.status(500).json({
      error: 'Ошибка при запросе к TMDB',
      details: error.message
    });
  }
});

app.get('/api/tmdb/item', async (req, res) => {
  const { id, type = 'movie' } = req.query;
  const protocol = req.protocol || (req.headers['x-forwarded-proto'] || 'http').split(',')[0];

  if (!id) {
    return res.status(400).json({ error: 'Требуется параметр id' });
  }

  // Сначала проверяем кэш
  const cachedData = getTmdbFromCache(type, id);
  if (cachedData) {
    console.log(`📦 Возвращаем из кэша TMDB: ${type}/${id}`);
    return res.json(cachedData);
  }

  // Если нет в кэше, делаем реальный запрос
  try {
    const TMDB_API_KEY = '064ea5b59beec7eccb3fe99059d58a50';
    const TMDB_API_URL = `${protocol}://tsapi.hnar.online`;

    const endpoint = type === 'tv' ? 'tv' : 'movie';
    const url = `${TMDB_API_URL}/${endpoint}/${id}?api_key=${TMDB_API_KEY}&language=ru-RU`;

    console.log(`🔍 Прокси запрос к TMDB (item ${type}): ${url}`);

    const response = await fetch(url);

    if (!response.ok) {
      if (response.status === 404) {
        return res.status(404).json({ error: 'Контент не найден' });
      }
      throw new Error(`HTTP ${response.status}`);
    }

    const data = await response.json();

    // Форматируем ответ для удобства использования
    const formattedItem = {
      id: data.id,
      type: type,
      title: type === 'tv' ? data.name : data.title,
      original_title: type === 'tv' ? data.original_name : data.original_title,
      overview: data.overview,
      poster_path: data.poster_path,
      backdrop_path: data.backdrop_path,
      vote_average: data.vote_average,
      vote_count: data.vote_count,
      popularity: data.popularity,
      release_date: type === 'tv' ? data.first_air_date : data.release_date,
      runtime: type === 'movie' ? data.runtime : null,
      number_of_seasons: type === 'tv' ? data.number_of_seasons : null,
      number_of_episodes: type === 'tv' ? data.number_of_episodes : null,
      status: data.status,
      genres: data.genres?.map(genre => ({
        id: genre.id,
        name: genre.name
      })),
      production_companies: data.production_companies?.map(company => ({
        id: company.id,
        name: company.name,
        logo_path: company.logo_path
      })),
      production_countries: data.production_countries?.map(country => ({
        iso_3166_1: country.iso_3166_1,
        name: country.name
      })),
      spoken_languages: data.spoken_languages?.map(lang => ({
        iso_639_1: lang.iso_639_1,
        name: lang.name
      })),
      imdb_id: data.imdb_id || null,
      links: {
        details: `/api/tmdb/details?id=${id}&type=${type}`,
        credits: `/api/tmdb/credits?id=${id}&type=${type}`,
        videos: `/api/tmdb/videos?id=${id}&type=${type}`,
        images: `/api/tmdb/images?id=${id}&type=${type}`,
        similar: `/api/tmdb/similar?id=${id}&type=${type}`,
        recommendations: `/api/tmdb/recommendations?id=${id}&type=${type}`
      }
    };

    // Сохраняем в кэш
    saveTmdbToCache(type, id, formattedItem);

    res.json(formattedItem);
  } catch (error) {
    console.error('❌ Ошибка TMDB прокси (item):', error);
    res.status(500).json({
      error: 'Ошибка при запросе к TMDB',
      details: error.message
    });
  }
});

// Получить информацию о конкретном сезоне сериала
app.get('/api/tmdb/season', async (req, res) => {
  const { id, seasonNumber } = req.query;
  const protocol = req.protocol || (req.headers['x-forwarded-proto'] || 'http').split(',')[0];

  if (!id || !seasonNumber) {
    return res.status(400).json({ error: 'Требуется параметры id и seasonNumber' });
  }

  try {
    const TMDB_API_KEY = '064ea5b59beec7eccb3fe99059d58a50';
    const TMDB_API_URL = `${protocol}://tsapi.hnar.online`;

    const url = `${TMDB_API_URL}/tv/${id}/season/${seasonNumber}?api_key=${TMDB_API_KEY}&language=ru-RU`;

    console.log(`🔍 Прокси запрос к TMDB (сезон ${seasonNumber}): ${url}`);

    const response = await fetch(url);

    if (!response.ok) {
      if (response.status === 404) {
        return res.status(404).json({ error: 'Сезон не найден' });
      }
      throw new Error(`HTTP ${response.status}`);
    }

    const data = await response.json();

    // Форматируем информацию о сериях
    const formattedSeason = {
      id: data.id,
      seasonNumber: data.season_number,
      name: data.name,
      overview: data.overview,
      posterPath: data.poster_path,
      episodes: data.episodes?.map(episode => ({
        id: episode.id,
        episodeNumber: episode.episode_number,
        name: episode.name,
        overview: episode.overview,
        stillPath: episode.still_path, // Кадр из серии
        airDate: episode.air_date,
        runtime: episode.runtime,
        voteAverage: episode.vote_average
      })) || []
    };

    res.json(formattedSeason);
  } catch (error) {
    console.error('❌ Ошибка TMDB прокси (сезон):', error);
    res.status(500).json({
      error: 'Ошибка при запросе к TMDB',
      details: error.message
    });
  }
});

// Получить все сезоны сериала
app.get('/api/tmdb/seasons', async (req, res) => {
  const { id } = req.query;
  const protocol = req.protocol || (req.headers['x-forwarded-proto'] || 'http').split(',')[0];

  if (!id) {
    return res.status(400).json({ error: 'Требуется параметр id' });
  }

  try {
    const TMDB_API_KEY = '064ea5b59beec7eccb3fe99059d58a50';
    const TMDB_API_URL = `${protocol}://tsapi.hnar.online`;

    const url = `${TMDB_API_URL}/tv/${id}?api_key=${TMDB_API_KEY}&language=ru-RU`;

    console.log(`🔍 Прокси запрос к TMDB (все сезоны): ${url}`);

    const response = await fetch(url);

    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }

    const data = await response.json();

    const seasons = data.seasons?.map(season => ({
      id: season.id,
      seasonNumber: season.season_number,
      name: season.name,
      overview: season.overview,
      posterPath: season.poster_path,
      episodeCount: season.episode_count,
      airDate: season.air_date
    })) || [];

    res.json({
      success: true,
      tvId: data.id,
      tvName: data.name,
      seasons: seasons
    });
  } catch (error) {
    console.error('❌ Ошибка TMDB прокси (сезоны):', error);
    res.status(500).json({
      error: 'Ошибка при запросе к TMDB',
      details: error.message
    });
  }
});

// ============ СТАТИСТИКА ТРАФИКА ============

// 1. Получить список всех доступных месяцев
app.get('/api/traffic/months', (req, res) => {
  const auth = req.headers['x-admin-token'];
  if (auth !== 'videoloop-admin') return res.status(403).json({ error: 'Доступ запрещен' });

  try {
    const files = fs.readdirSync(TRAFFIC_DIR);
    const monthsSet = new Set();
    for (const file of files) {
      if (file.startsWith('traffic-') && file.endsWith('.json')) {
        const match = file.match(/-(\d{4}-\d{2})\.json$/);
        if (match) monthsSet.add(match[1]);
      }
    }
    // Добавляем месяцы из RAM, которые еще не на диске
    for (const key of trafficMemoryCache.keys()) {
      const lastUnderscore = key.lastIndexOf('_');
      monthsSet.add(key.substring(lastUnderscore + 1));
    }

    const months = Array.from(monthsSet).sort().reverse();
    res.json({ success: true, months });
  } catch (e) {
    res.json({ success: true, months: [] });
  }
});

// 2. Получить список всех клиентов и их трафик за конкретный месяц
app.get('/api/traffic/clients', (req, res) => {
  const auth = req.headers['x-admin-token'];
  if (auth !== 'videoloop-admin') return res.status(403).json({ error: 'Доступ запрещен' });

  const monthKey = req.query.month || getCurrentMonthKey();
  const suffix = `-${monthKey}.json`;

  let trafficData = {};
  try {
    const files = fs.readdirSync(TRAFFIC_DIR);
    for (const file of files) {
      if (file.startsWith('traffic-') && file.endsWith(suffix)) {
        const clientId = file.replace('traffic-', '').replace(suffix, '');
        try {
          const data = JSON.parse(fs.readFileSync(path.join(TRAFFIC_DIR, file), 'utf8'));
          trafficData[clientId] = data.bytes || 0;
        } catch (e) { }
      }
    }
  } catch (e) { }

  // Подтягиваем данные из RAM
  for (const [key, bytes] of trafficMemoryCache.entries()) {
    const lastUnderscore = key.lastIndexOf('_');
    const mKey = key.substring(lastUnderscore + 1);
    const cId = key.substring(0, lastUnderscore);
    if (mKey === monthKey) {
      trafficData[cId] = (trafficData[cId] || 0) + bytes;
    }
  }

  const enrichedData = Object.entries(trafficData).map(([cId, bytes]) => {
    const client = getClientFromCache(cId);
    return {
      clientId: cId,
      bytes: bytes,
      formatted: formatBytes(bytes),
      ip: client?.ip || 'unknown',
      userAgent: client?.userAgent ? client.userAgent.substring(0, 50) : 'unknown',
      lastSeen: client?.lastSeen || null
    };
  }).sort((a, b) => b.bytes - a.bytes);

  const totalBytes = Object.values(trafficData).reduce((a, b) => a + b, 0);

  res.json({
    success: true,
    month: monthKey,
    totalBytes: totalBytes,
    totalFormatted: formatBytes(totalBytes),
    clients: enrichedData
  });
});

// 3. Получить личную историю трафика конкретного клиента (по всем месяцам)
app.get('/api/traffic/client/:clientId', (req, res) => {
  const auth = req.headers['x-admin-token'];
  if (auth !== 'videoloop-admin') return res.status(403).json({ error: 'Доступ запрещен' });

  const { clientId } = req.params;
  const prefix = `traffic-${clientId}-`;
  const suffix = `.json`;

  let history = {};
  try {
    const files = fs.readdirSync(TRAFFIC_DIR);
    for (const file of files) {
      if (file.startsWith(prefix) && file.endsWith(suffix)) {
        const monthKey = file.replace(prefix, '').replace(suffix, '');
        try {
          const data = JSON.parse(fs.readFileSync(path.join(TRAFFIC_DIR, file), 'utf8'));
          history[monthKey] = data.bytes || 0;
        } catch (e) { }
      }
    }
  } catch (e) { }

  // Добавляем текущий месяц из RAM
  for (const [key, bytes] of trafficMemoryCache.entries()) {
    const lastUnderscore = key.lastIndexOf('_');
    const mKey = key.substring(lastUnderscore + 1);
    const cId = key.substring(0, lastUnderscore);
    if (cId === clientId) {
      history[mKey] = (history[mKey] || 0) + bytes;
    }
  }

  const months = Object.entries(history)
    .map(([month, bytes]) => ({ month, bytes, formatted: formatBytes(bytes) }))
    .sort((a, b) => b.month.localeCompare(a.month)); // Новые месяцы сверху

  const totalBytes = Object.values(history).reduce((a, b) => a + b, 0);
  const clientInfo = getClientFromCache(clientId);

  res.json({
    success: true,
    clientId: clientId,
    ip: clientInfo?.ip || 'unknown',
    userAgent: clientInfo?.userAgent || 'unknown',
    totalBytes: totalBytes,
    totalFormatted: formatBytes(totalBytes),
    history: months
  });
});


// ============ ЭНДПОИНТЫ ДЛЯ СУБТИТРОВ ============
function getSubtitlePrefFromCache(clientId, hash, fileId) {
  const key = `${clientId}_${hash}_${fileId}`;
  const subtitlePrefPath = path.join(SUBTITLE_PREFS_DIR, `${key}.json`);
  try {
    if (fs.existsSync(subtitlePrefPath)) {
      const data = JSON.parse(fs.readFileSync(subtitlePrefPath, 'utf8'));
      return data;
    }
  } catch (e) {
    console.error(`Ошибка чтения предпочтения субтитров ${key}:`, e.message);
  }
  return null;
}

function saveSubtitlePrefToCache(clientId, hash, fileId, subtitleTrack) {
  const key = `${clientId}_${hash}_${fileId}`;
  const subtitlePrefPath = path.join(SUBTITLE_PREFS_DIR, `${key}.json`);
  const tempPath = subtitlePrefPath + '.tmp';
  const subtitlePrefData = {
    clientId,
    hash,
    fileId,
    subtitleTrack,
    timestamp: Date.now()
  };
  try {
    fs.writeFileSync(tempPath, JSON.stringify(subtitlePrefData, null, 2));
    fs.renameSync(tempPath, subtitlePrefPath);
  } catch (e) {
    console.error(`Ошибка сохранения предпочтения субтитров ${key}:`, e.message);
  }
}

app.post('/api/subtitle/pref/save', (req, res) => {
  const clientId = getClientId(req);
  const { hash, fileId, subtitleTrack } = req.body;
  if (!hash || !fileId || subtitleTrack === undefined) {
    return res.status(400).json({ error: 'Требуется hash, fileId и subtitleTrack' });
  }
  saveSubtitlePrefToCache(clientId, hash, fileId, subtitleTrack);
  res.json({
    success: true,
    message: 'Предпочтение субтитров сохранено'
  });
});

app.get('/api/subtitle/pref/get', (req, res) => {
  const clientId = getClientId(req);
  const { hash, fileId } = req.query;
  if (!hash || !fileId) {
    return res.status(400).json({ error: 'Требуется hash и fileId' });
  }
  const pref = getSubtitlePrefFromCache(clientId, hash, fileId);
  if (pref) {
    res.json({
      success: true,
      subtitleTrack: pref.subtitleTrack,
      timestamp: pref.timestamp
    });
  } else {
    res.json({
      success: true,
      subtitleTrack: -1
    });
  }
});

app.get('/status', async (req, res) => {
  const ffmpegAvailable = await checkFfmpeg();
  const streams = Array.from(activeStreams.entries()).map(([id, s]) => ({
    id,
    clientId: s.clientId,
    uptime: Date.now() - s.startTime,
    url: s.url, // .substring(0, 50) + (s.url.length > 150 ? '...' : ''),
    duration: s.duration,
    originalDuration: s.originalDuration,
    seekOffset: s.seekOffset,
    audioTrack: s.audioTrack,
    ffmpegRunning: s.process && !s.process.killed
  }));

  const allClients = getAllClients();
  const clientsCount = Object.keys(allClients).length;

  res.json({
    status: 'running',
    streamsCount: activeStreams.size,
    ffmpeg: ffmpegAvailable ? 'available' : 'not found',
    clientsCount: clientsCount,
    streams
  });
});

// ============ МОНИТОРИНГ НАГРУЗКИ СЕРВЕРА ============

// Функция для получения размера директории рекурсивно
async function getDirectorySize(dirPath) {
  if (!fs.existsSync(dirPath)) return 0;

  try {
    const files = await fs.promises.readdir(dirPath, { withFileTypes: true });

    // Разделяем на файлы и директории
    const fileStats = [];
    const dirPaths = [];

    for (const file of files) {
      const filePath = path.join(dirPath, file.name);
      if (file.isDirectory()) {
        dirPaths.push(filePath);
      } else {
        fileStats.push(fs.promises.stat(filePath).then(s => s.size).catch(() => 0));
      }
    }

    // Параллельно получаем размеры файлов и рекурсивно обходим директории
    const [fileSizes, dirSizes] = await Promise.all([
      Promise.all(fileStats),
      Promise.all(dirPaths.map(p => getDirectorySize(p)))
    ]);

    return fileSizes.reduce((a, b) => a + b, 0) + dirSizes.reduce((a, b) => a + b, 0);
  } catch (err) {
    return 0;
  }
}

// Функция для получения информации о нагрузке на процесс
function getProcessLoad() {
  const cpuUsage = process.cpuUsage();
  const memoryUsage = process.memoryUsage();
  const uptime = process.uptime();

  // Получаем загрузку CPU в процентах (приблизительно)
  // Для точного измерения нужен интервал между замерами
  const cpuUserPercent = (cpuUsage.user / 1000000 / uptime) * 100;
  const cpuSystemPercent = (cpuUsage.system / 1000000 / uptime) * 100;

  return {
    cpu: {
      user: cpuUsage.user, // микросекунды
      system: cpuUsage.system, // микросекунды
      userPercent: Math.min(cpuUserPercent.toFixed(2), 100),
      systemPercent: Math.min(cpuSystemPercent.toFixed(2), 100),
      totalPercent: Math.min((cpuUserPercent + cpuSystemPercent).toFixed(2), 100)
    },
    memory: {
      rss: memoryUsage.rss, // Resident Set Size - реальная память
      heapTotal: memoryUsage.heapTotal,
      heapUsed: memoryUsage.heapUsed,
      external: memoryUsage.external,
      arrayBuffers: memoryUsage.arrayBuffers,
      rssFormatted: formatBytes(memoryUsage.rss),
      heapTotalFormatted: formatBytes(memoryUsage.heapTotal),
      heapUsedFormatted: formatBytes(memoryUsage.heapUsed),
      externalFormatted: formatBytes(memoryUsage.external),
      arrayBuffersFormatted: formatBytes(memoryUsage.arrayBuffers)
    },
    uptime: {
      seconds: uptime,
      formatted: formatUptime(uptime)
    }
  };
}

// Форматирование uptime
function formatUptime(seconds) {
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const secs = Math.floor(seconds % 60);

  const parts = [];
  if (days > 0) parts.push(`${days}д`);
  if (hours > 0) parts.push(`${hours}ч`);
  if (minutes > 0) parts.push(`${minutes}м`);
  if (secs > 0 || parts.length === 0) parts.push(`${secs}с`);

  return parts.join(' ');
}

// Получение системной информации (всего RAM, свободно)
function getSystemInfo() {
  const totalMem = os.totalmem();
  const freeMem = os.freemem();
  const usedMem = totalMem - freeMem;
  const loadAvg = os.loadavg();

  // Получаем информацию о CPU
  const cpus = os.cpus();
  const cpuCount = cpus.length;
  const cpuModel = cpus[0]?.model || 'Unknown';
  const cpuSpeed = cpus[0]?.speed || 0;

  return {
    platform: process.platform,
    arch: process.arch,
    nodeVersion: process.version,
    hostname: os.hostname(),
    cpus: {
      count: cpuCount,
      model: cpuModel,
      speed: `${cpuSpeed} MHz`,
      loadAverage: {
        '1min': loadAvg[0].toFixed(2),
        '5min': loadAvg[1].toFixed(2),
        '15min': loadAvg[2].toFixed(2)
      }
    },
    memory: {
      total: totalMem,
      free: freeMem,
      used: usedMem,
      totalFormatted: formatBytes(totalMem),
      freeFormatted: formatBytes(freeMem),
      usedFormatted: formatBytes(usedMem),
      usagePercent: ((usedMem / totalMem) * 100).toFixed(2)
    }
  };
}

// ============ ФОНОВЫЙ МОНИТОРИНГ ДИСКА ============
let storageStatsCache = {
  catalog: { size: 0, sizeFormatted: '0 B', fileCount: 0 },
  hls: { size: 0, sizeFormatted: '0 B', fileCount: 0 },
  cache: { size: 0, sizeFormatted: '0 B', fileCount: 0 },
  fileInfoCache: { size: 0, sizeFormatted: '0 B', fileCount: 0 },
  clients: { size: 0, sizeFormatted: '0 B', fileCount: 0 },
  timecodes: { size: 0, sizeFormatted: '0 B', fileCount: 0 },
  audioPrefs: { size: 0, sizeFormatted: '0 B', fileCount: 0 },
  history: { size: 0, sizeFormatted: '0 B', fileCount: 0 },
  sync: { size: 0, sizeFormatted: '0 B', fileCount: 0 },
  total: { size: 0, sizeFormatted: '0 B' }
};

async function updateStorageStatsInBackground() {
  try {
    // Быстрый подсчет файлов (без рекурсии, только корень папок, так как у вас плоская структура кэшей)
    async function getStats(dirPath) {
      if (!fs.existsSync(dirPath)) return { size: 0, count: 0 };
      try {
        const files = await fs.promises.readdir(dirPath, { withFileTypes: true });
        let size = 0;
        let count = 0;
        for (const file of files) {
          count++;
          if (file.isFile()) {
            try {
              const stat = await fs.promises.stat(path.join(dirPath, file.name));
              size += stat.size;
            } catch (e) { }
          } else if (file.isDirectory()) {
            // Для HLS и Catalog считаем рекурсивно, но асинхронно
            const subStats = await getDirectorySize(path.join(dirPath, file.name));
            size += subStats;
          }
        }
        return { size, count };
      } catch (e) {
        return { size: 0, count: 0 };
      }
    }

    const [catalog, hls, cache, fileInfoCache, clients, timecodes, audioPrefs, history, sync] = await Promise.all([
      getStats(CATALOG_DIR), getStats(HLS_DIR), getStats(CACHE_DIR),
      getStats(FILE_INFO_CACHE_DIR), getStats(CLIENTS_DIR), getStats(TIMECODES_DIR),
      getStats(AUDIO_PREFS_DIR), getStats(HISTORY_DIR), getStats(SYNC_DIR)
    ]);

    const totalSize = catalog.size + hls.size + cache.size + fileInfoCache.size +
      clients.size + timecodes.size + audioPrefs.size + history.size + sync.size;

    // Обновляем глобальный кэш
    storageStatsCache = {
      catalog: { size: catalog.size, sizeFormatted: formatBytes(catalog.size), fileCount: catalog.count },
      hls: { size: hls.size, sizeFormatted: formatBytes(hls.size), fileCount: hls.count },
      cache: { size: cache.size, sizeFormatted: formatBytes(cache.size), fileCount: cache.count },
      fileInfoCache: { size: fileInfoCache.size, sizeFormatted: formatBytes(fileInfoCache.size), fileCount: fileInfoCache.count },
      clients: { size: clients.size, sizeFormatted: formatBytes(clients.size), fileCount: clients.count },
      timecodes: { size: timecodes.size, sizeFormatted: formatBytes(timecodes.size), fileCount: timecodes.count },
      audioPrefs: { size: audioPrefs.size, sizeFormatted: formatBytes(audioPrefs.size), fileCount: audioPrefs.count },
      history: { size: history.size, sizeFormatted: formatBytes(history.size), fileCount: history.count },
      sync: { size: sync.size, sizeFormatted: formatBytes(sync.size), fileCount: sync.count },
      total: { size: totalSize, sizeFormatted: formatBytes(totalSize) }
    };
  } catch (err) {
    console.error('Ошибка фонового обновления статистики диска:', err);
  }
}

// Запускаем фоновое обновление каждые 60 секунд
setInterval(updateStorageStatsInBackground, 60 * 1000);
// И запускаем один раз при старте (не блокируя)
setTimeout(updateStorageStatsInBackground, 5000);

// Эндпоинт для получения нагрузки сервера
app.get('/api/status/load', async (req, res) => {
  try {
    // Берем готовые данные из фонового кэша (мгновенно!)
    const stats = storageStatsCache;

    const processLoad = getProcessLoad();
    const systemInfo = getSystemInfo();

    // Информация об активных потоках
    const activeStreamsInfo = {
      count: activeStreams.size,
      streams: Array.from(activeStreams.entries()).map(([id, stream]) => ({
        id,
        clientId: stream.clientId,
        uptime: Date.now() - stream.startTime,
        duration: stream.duration,
        seekOffset: stream.seekOffset,
        clients: stream.clients.size,
        isYoutube: stream.isYoutube || false,
        isPaused: stream.isPaused || false
      }))
    };

    // Информация о клиентах
    const allClients = getAllClients();
    const clientsInfo = {
      total: Object.keys(allClients).length,
      active: Array.from(activeStreams.values()).reduce((acc, stream) => {
        stream.clients.forEach(client => acc.add(client));
        return acc;
      }, new Set()).size,
      details: Object.entries(allClients).slice(0, 20).map(([id, data]) => ({
        id: id.substring(0, 8) + '...',
        firstSeen: new Date(data.firstSeen).toLocaleString(),
        lastSeen: new Date(data.lastSeen).toLocaleString(),
        hasConfig: !!data.torrentServer
      }))
    };

    res.json({
      success: true,
      timestamp: Date.now(),
      timestampFormatted: new Date().toLocaleString(),
      process: {
        pid: process.pid, title: process.title,
        cpu: processLoad.cpu, memory: processLoad.memory, uptime: processLoad.uptime
      },
      system: systemInfo,
      storage: {
        catalog: { path: CATALOG_DIR, ...stats.catalog },
        hls: { path: HLS_DIR, ...stats.hls },
        cache: { path: CACHE_DIR, ...stats.cache },
        fileInfoCache: { path: FILE_INFO_CACHE_DIR, ...stats.fileInfoCache },
        clients: { path: CLIENTS_DIR, ...stats.clients },
        timecodes: { path: TIMECODES_DIR, ...stats.timecodes },
        audioPrefs: { path: AUDIO_PREFS_DIR, ...stats.audioPrefs },
        history: { path: HISTORY_DIR, ...stats.history },
        sync: { path: SYNC_DIR, ...stats.sync },
        total: stats.total
      },
      streams: activeStreamsInfo,
      clients: clientsInfo,
      diagnostics: {
        ffmpegAvailable: await checkFfmpeg(),
        ytdlpAvailable: await checkYtDlp(),
        activeStreamsCount: activeStreams.size,
        totalCatalogsLoaded: Object.keys(CATALOG_SOURCES).filter(name => fs.existsSync(path.join(CATALOG_DIR, `${name}.json`))).length,
        totalCatalogsCount: Object.keys(CATALOG_SOURCES).length
      }
    });
  } catch (error) {
    console.error('Ошибка получения статуса нагрузки:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

// Упрощенный эндпоинт для быстрой проверки (без детальных размеров директорий)
app.get('/api/status/quick', async (req, res) => {
  try {
    const processLoad = getProcessLoad();
    const systemInfo = getSystemInfo();

    res.json({
      success: true,
      timestamp: Date.now(),
      cpu: {
        percent: processLoad.cpu.totalPercent,
        userPercent: processLoad.cpu.userPercent,
        systemPercent: processLoad.cpu.systemPercent
      },
      memory: {
        process: {
          used: processLoad.memory.rssFormatted,
          heapUsed: processLoad.memory.heapUsedFormatted,
          percent: ((processLoad.memory.rss / os.totalmem()) * 100).toFixed(2)
        },
        system: {
          total: systemInfo.memory.totalFormatted,
          used: systemInfo.memory.usedFormatted,
          free: systemInfo.memory.freeFormatted,
          percent: systemInfo.memory.usagePercent
        }
      },
      uptime: processLoad.uptime.formatted,
      streams: activeStreams.size,
      clients: Object.keys(getAllClients()).length
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ============ YOUTUBE (YT-DLP) ЭНДПОИНТЫ ============

// Проверка статуса yt-dlp
app.get('/api/youtube/status', async (req, res) => {
  const ytdlpAvailable = await checkYtDlp();
  const ytdlpPath = fs.existsSync(YT_DLP_PATH) ? YT_DLP_PATH :
    (await checkYtDlp() ? 'yt-dlp (in PATH)' : null);

  res.json({
    success: ytdlpAvailable,
    available: ytdlpAvailable,
    path: ytdlpPath,
    message: ytdlpAvailable ? 'yt-dlp доступен' : 'yt-dlp не найден'
  });
});

// Создание HLS потока для YouTube видео
app.get('/hls/youtube', async (req, res) => {
  const { url, start, quality = 'best' } = req.query;
  const clientId = getClientId(req);

  if (!url) {
    return res.status(400).json({ error: 'URL не указан' });
  }

  const youtubeRegex = /(youtube\.com|youtu\.be)/i;
  if (!youtubeRegex.test(url)) {
    return res.status(400).json({ error: 'Неверный YouTube URL' });
  }

  const decodedUrl = decodeURIComponent(url);

  const ytdlpAvailable = await checkYtDlp();
  if (!ytdlpAvailable) {
    return res.status(500).json({
      error: 'yt-dlp не установлен',
      install: 'Пожалуйста, установите yt-dlp в папку с FFmpeg'
    });
  }

  const ffmpegAvailable = await checkFfmpeg();
  if (!ffmpegAvailable) {
    return res.status(500).json({ error: 'FFmpeg не установлен' });
  }

  let startTime = null;
  if (start) {
    const parsed = parseFloat(start);
    if (isFinite(parsed) && parsed >= 0) {
      startTime = parsed;
      console.log(`[${clientId}] 🔍 YouTube seek запрошен: ${startTime.toFixed(2)}s`);
    }
  }

  const streamId = crypto.randomBytes(16).toString('hex');

  try {
    const result = await createYoutubeHLSStream(decodedUrl, streamId, startTime, quality);
    result.clientId = clientId;
    result.isYoutube = true;
    res.json(result);
  } catch (error) {
    console.error('Ошибка создания YouTube потока:', error);
    res.status(500).json({ error: error.message });
  }
});

// Функция для получения реального IP адреса в сети
function getLocalIpAddress() {
  const networkInterfaces = os.networkInterfaces();
  let ipAddress = 'localhost';

  for (const interfaceName in networkInterfaces) {
    const interfaces = networkInterfaces[interfaceName];

    for (const iface of interfaces) {
      // Пропускаем internal (loopback) и не IPv4 адреса
      if (iface.internal || iface.family !== 'IPv4') {
        continue;
      }

      // Пропускаем Docker, VMware, VirtualBox интерфейсы
      if (interfaceName.toLowerCase().includes('docker') ||
        interfaceName.toLowerCase().includes('vbox') ||
        interfaceName.toLowerCase().includes('vmware') ||
        interfaceName.toLowerCase().includes('vpn')) {
        continue;
      }

      // Приоритет: eth, en, wlan, Wi-Fi
      ipAddress = iface.address;
      break;
    }

    // Если нашли IP, выходим из внешнего цикла
    if (ipAddress !== 'localhost') {
      break;
    }
  }

  return ipAddress;
}

// ============ АВТОЗАПУСК TORRSERVER (ЕСЛИ СУЩЕСТВУЕТ) ============
const TORRSERVER_PATH = 'C:\\Vidaa\\TorrServer-windows-amd64.exe';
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

    const localIp = getLocalIpAddress();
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
  flushTrafficToDisk();
  stopTorrServer();
  // Очищаем пулы воркеров
  jsonWorkerPool.destroy();
  gzipWorkerPool.destroy();
  ffprobeWorkerPool.destroy();
});

process.on('SIGINT', () => {
  flushTrafficToDisk();
  stopTorrServer();
  jsonWorkerPool.destroy();
  gzipWorkerPool.destroy();
  ffprobeWorkerPool.destroy();
  process.exit(0);
});

process.on('SIGTERM', () => {
  flushTrafficToDisk();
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


async function startServer() {
  console.log(`📁 Каталоги сохраняются в: ${CATALOG_DIR}`);

  // Показываем информацию о загруженных каталогах
  const catalogsInfo = getCatalogsInfo();
  const loadedCatalogs = Object.entries(catalogsInfo)
    .filter(([_, info]) => info.exists)
    .map(([name, info]) => `${name} (${info.sizeFormatted})`);

  if (loadedCatalogs.length > 0) {
    console.log(`📚 Загруженные каталоги: ${loadedCatalogs.join(', ')}`);
  }

  console.log('🔍 Проверка FFmpeg...');
  const ffmpegAvailable = await checkFfmpeg();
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
  const ytdlpAvailable = await checkYtDlp();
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
  initializeCatalogs();

  app.listen(PORT, () => {

    // Получаем реальный IP адрес
    const localIp = getLocalIpAddress();
    console.log(`\n🚀 TorrStream запущен на порту ${PORT}`);
    console.log(`🔒 Убедитесь, что порт ${PORT} открыт в брандмауэре`);
    console.log(`🌐 Адрес TorrStream в сети: http://${localIp}:${PORT}`);
    console.log(`📺 Вводить в приложении TorrStream или MSX на TV: http://${localIp}:${PORT}`);
    //console.log(`📺 Вводить в приложении MSX на TV: http://${localIp}:${PORT}`);
    // Дополнительная информация для пользователя
    //console.log(`💡 Для доступа с других устройств в сети используйте: http://${localIp}:${PORT}`);
    moduleLoader.attach(app, {
      APP_DIR, CACHE_DIR, HLS_DIR, version,
      activeStreams, formatBytes, getClientId, getLocalIpAddress
    });
    startTorrServerIfExists();
    console.log(`version: ${version}`);
  });
}

startServer();
