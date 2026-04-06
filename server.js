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
    ffprobe: 'C:\\Vidaa\\ffmpeg\\ffprobe.exe'
  },
  mac: {
    ffmpeg: '/opt/Vidaa/ffmpeg/ffmpeg',
    ffprobe: '/opt/Vidaa/ffmpeg/ffprobe'
  },
  linux: {
    ffmpeg: '/opt/Vidaa/ffmpeg/ffmpeg',
    ffprobe: '/opt/Vidaa/ffmpeg/ffprobe'
  }
};

// Выбираем нужные пути
let FFMPEG_PATH, FFPROBE_PATH;

if (isWindows) {
  FFMPEG_PATH = FFMPEG_PATHS.windows.ffmpeg;
  FFPROBE_PATH = FFMPEG_PATHS.windows.ffprobe;
} else if (isMac) {
  FFMPEG_PATH = FFMPEG_PATHS.mac.ffmpeg;
  FFPROBE_PATH = FFMPEG_PATHS.mac.ffprobe;
} else {
  FFMPEG_PATH = FFMPEG_PATHS.linux.ffmpeg;
  FFPROBE_PATH = FFMPEG_PATHS.linux.ffprobe;
}

console.log(`📹 FFmpeg путь: ${FFMPEG_PATH}`);
console.log(`📹 FFprobe путь: ${FFPROBE_PATH}`);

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
const HLS_DIR = path.join(APP_DIR, 'hls');
const CATALOG_DIR = path.join(APP_DIR, 'catalog');
const CLIENTS_FILE = path.join(APP_DIR, 'clients.json');
const CONFIG_FILE = path.join(APP_DIR, 'config.json');
const TIMECODES_FILE = path.join(APP_DIR, 'timecodes.json');
const FILE_INFO_CACHE_FILE = path.join(APP_DIR, 'file_info_cache.json');
const AUDIO_PREFS_FILE = path.join(APP_DIR, 'audio_prefs.json');

// Создаем основные директории при запуске
if (!fs.existsSync(APP_DIR)) fs.mkdirSync(APP_DIR, { recursive: true });
if (!fs.existsSync(CACHE_DIR)) fs.mkdirSync(CACHE_DIR, { recursive: true });
if (!fs.existsSync(HLS_DIR)) fs.mkdirSync(HLS_DIR, { recursive: true });
if (!fs.existsSync(CATALOG_DIR)) fs.mkdirSync(CATALOG_DIR, { recursive: true });

// Загружаем сохраненных клиентов
let savedClients = {};
if (fs.existsSync(CLIENTS_FILE)) {
  try {
    savedClients = JSON.parse(fs.readFileSync(CLIENTS_FILE, 'utf8'));
    console.log(`👥 Загружено ${Object.keys(savedClients).length} сохраненных клиентов`);
  } catch (e) {
    console.error('Ошибка загрузки клиентов:', e);
    savedClients = {};
  }
}

// Загружаем конфигурацию
let savedConfig = {};
if (fs.existsSync(CONFIG_FILE)) {
  try {
    savedConfig = {};
    console.log(`⚙️ Загружена сохраненная конфигурация`);
  } catch (e) {
    console.error('Ошибка загрузки конфигурации:', e);
    savedConfig = {};
  }
}

// Загружаем сохраненные таймкоды
let savedTimecodes = {};
if (fs.existsSync(TIMECODES_FILE)) {
  try {
    savedTimecodes = JSON.parse(fs.readFileSync(TIMECODES_FILE, 'utf8'));
    console.log(`⏱️ Загружено ${Object.keys(savedTimecodes).length} сохраненных таймкодов`);
  } catch (e) {
    console.error('Ошибка загрузки таймкодов:', e);
    savedTimecodes = {};
  }
}

// Загружаем кэш информации о файлах
let fileInfoCache = {};
if (fs.existsSync(FILE_INFO_CACHE_FILE)) {
  try {
    fileInfoCache = JSON.parse(fs.readFileSync(FILE_INFO_CACHE_FILE, 'utf8'));
    console.log(`📁 Загружено ${Object.keys(fileInfoCache).length} записей кэша файлов`);
  } catch (e) {
    console.error('Ошибка загрузки кэша файлов:', e);
    fileInfoCache = {};
  }
}

// Загружаем сохраненные предпочтения аудиодорожек
let audioPrefs = {};
if (fs.existsSync(AUDIO_PREFS_FILE)) {
  try {
    audioPrefs = JSON.parse(fs.readFileSync(AUDIO_PREFS_FILE, 'utf8'));
    console.log(`🎵 Загружено ${Object.keys(audioPrefs).length} предпочтений аудиодорожек`);
  } catch (e) {
    console.error('Ошибка загрузки предпочтений аудиодорожек:', e);
    audioPrefs = {};
  }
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
    anime: '🌸 Аниме'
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
          lastModifiedISO: stats.toISOString(),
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
      const gunzip = zlib.createGunzip();
      const fileStream = fs.createWriteStream(outputPath);
      response.pipe(gunzip).pipe(fileStream);
      fileStream.on('finish', () => {
        fileStream.close();
        console.log(`✅ Каталог распакован и сохранен: ${outputPath}`);
        formatJsonFile(outputPath)
          .then(() => resolve(outputPath))
          .catch(err => reject(err));
      });
      gunzip.on('error', (err) => {
        reject(new Error(`Ошибка распаковки gzip: ${err.message}`));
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
function formatJsonFile(filePath) {
  return new Promise((resolve, reject) => {
    try {
      console.log(`📝 Форматирование JSON: ${filePath}`);
      const content = fs.readFileSync(filePath, 'utf8');
      const data = JSON.parse(content);
      const cleanedData = cleanJsonKeys(data);

      // Проверяем, добавились ли индексы
      if (cleanedData.items && Array.isArray(cleanedData.items)) {
        console.log(`   Добавлено all_index: ${cleanedData.all_index}`);
        console.log(`   Добавлено num_index для ${cleanedData.items.length} элементов`);
      }

      const formatted = JSON.stringify(cleanedData, null, 2);
      fs.writeFileSync(filePath, formatted, 'utf8');
      console.log(`✅ JSON отформатирован: ${filePath}`);
      resolve(filePath);
    } catch (error) {
      console.error(`❌ Ошибка форматирования JSON: ${error.message}`);
      reject(error);
    }
  });
}

// Рекурсивная очистка ключей от пробелов и добавление индексов
function cleanJsonKeys(obj) {
  if (Array.isArray(obj)) {
    return obj.map(item => cleanJsonKeys(item));
  } else if (obj !== null && typeof obj === 'object') {
    const cleaned = {};

    // Проверяем, есть ли у объекта свойство items (для корневого объекта каталога)
    if (obj.items && Array.isArray(obj.items)) {
      // Добавляем общее количество элементов
      cleaned.all_index = obj.items.length;

      // Обрабатываем каждый элемент в items
      cleaned.items = obj.items.map((item, index) => {
        // Создаем новый объект с добавленным num_index
        const itemWithIndex = {
          num_index: index,
          ...item
        };

        // Рекурсивно очищаем ключи внутри элемента
        return cleanJsonKeys(itemWithIndex);
      });

      // Копируем остальные свойства объекта (если есть)
      for (const [key, value] of Object.entries(obj)) {
        if (key !== 'items') {
          cleaned[key.trim()] = cleanJsonKeys(value);
        }
      }
    } else {
      // Если нет items, просто очищаем ключи как обычно
      for (const [key, value] of Object.entries(obj)) {
        // Если значение - объект или массив, рекурсивно обрабатываем
        if (value !== null && typeof value === 'object') {
          cleaned[key.trim()] = cleanJsonKeys(value);
        } else {
          cleaned[key.trim()] = value;
        }
      }
    }

    return cleaned;
  }
  return obj;
}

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
  return results;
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
  }
}

// Функция сохранения клиентов
function saveClients() {
  try {
    const now = Date.now();
    const thirtyDays = 30 * 24 * 60 * 60 * 1000;

    Object.keys(savedClients).forEach(clientId => {
      if (now - savedClients[clientId].lastSeen > thirtyDays) {
        delete savedClients[clientId];
      }
    });

    fs.writeFileSync(CLIENTS_FILE, JSON.stringify(savedClients, null, 2));
    console.log(`💾 Сохранено ${Object.keys(savedClients).length} клиентов`);
  } catch (e) {
    console.error('Ошибка сохранения клиентов:', e);
  }
}

// Функция сохранения конфигурации
function saveConfig(config) {
  try {
    savedConfig = {};
    fs.writeFileSync(CONFIG_FILE, JSON.stringify(savedConfig, null, 2));
    console.log(`⚙️ Конфигурация сохранена`);
  } catch (e) {
    console.error('Ошибка сохранения конфигурации:', e);
  }
}

// Функция сохранения таймкодов
function saveTimecodes() {
  try {
    const now = Date.now();
    const thirtyDays = 30 * 24 * 60 * 60 * 1000;

    Object.keys(savedTimecodes).forEach(key => {
      if (now - savedTimecodes[key].timestamp > thirtyDays) {
        delete savedTimecodes[key];
      }
    });

    fs.writeFileSync(TIMECODES_FILE, JSON.stringify(savedTimecodes, null, 2));
    console.log(`⏱️ Сохранено ${Object.keys(savedTimecodes).length} таймкодов`);
  } catch (e) {
    console.error('Ошибка сохранения таймкодов:', e);
  }
}

// Функция сохранения кэша файлов
function saveFileInfoCache() {
  try {
    fs.writeFileSync(FILE_INFO_CACHE_FILE, JSON.stringify(fileInfoCache, null, 2));
    console.log(`💾 Сохранено ${Object.keys(fileInfoCache).length} записей кэша файлов`);
  } catch (e) {
    console.error('Ошибка сохранения кэша файлов:', e);
  }
}

// Функция сохранения предпочтений аудиодорожек
function saveAudioPrefs() {
  try {
    fs.writeFileSync(AUDIO_PREFS_FILE, JSON.stringify(audioPrefs, null, 2));
    console.log(`💾 Сохранено ${Object.keys(audioPrefs).length} предпочтений аудиодорожек`);
  } catch (e) {
    console.error('Ошибка сохранения предпочтений аудиодорожек:', e);
  }
}

// Функция получения ключа для таймкода
function getTimecodeKey(clientId, hash, fileId) {
  return `${clientId}_${hash}_${fileId}`;
}

// Функция сохранения таймкода
function saveTimecode(clientId, hash, fileId, timecode, duration) {
  const key = getTimecodeKey(clientId, hash, fileId);
  savedTimecodes[key] = {
    clientId,
    hash,
    fileId,
    timecode,
    duration,
    timestamp: Date.now()
  };

  if (Math.random() < 0.1) {
    saveTimecodes();
  }
}

// Функция получения таймкода
function getTimecode(clientId, hash, fileId) {
  const key = getTimecodeKey(clientId, hash, fileId);
  return savedTimecodes[key] || null;
}

// Генерация или получение clientId
function getClientId(req) {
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

  if (!savedClients[clientId]) {
    savedClients[clientId] = {
      firstSeen: Date.now(),
      userAgent,
      ip,
      acceptLanguage,
      lastSeen: Date.now(),
      torrentServer: null,
      authEnabled: false
    };
    console.log(`🆕 Новый клиент: ${clientId} (IP: ${ip})`);
  } else {
    savedClients[clientId].lastSeen = Date.now();
    savedClients[clientId].ip = ip;
  }

  if (Math.random() < 0.1) {
    saveClients();
  }

  return clientId;
}

console.log(`📁 Директория приложения: ${APP_DIR}`);
console.log(`📁 HLS директория: ${HLS_DIR}`);
console.log(`⏱️ Таймкоды сохраняются в: ${TIMECODES_FILE}`);
console.log(`📁 Кэш файлов сохраняется в: ${FILE_INFO_CACHE_FILE}`);
console.log(`🎵 Предпочтения аудио сохраняются в: ${AUDIO_PREFS_FILE}`);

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
    if (!process || process.killed) {
      resolve();
      return;
    }

    console.log(`[${streamId}] Завершение процесса FFmpeg...`);

    let forceKillTimeout = setTimeout(() => {
      if (!process.killed) {
        console.log(`[${streamId}] Принудительное завершение FFmpeg (SIGKILL)`);
        process.kill('SIGKILL');
      }
    }, 3000);

    process.once('exit', () => {
      clearTimeout(forceKillTimeout);
      console.log(`[${streamId}] Процесс FFmpeg завершен`);
      resolve();
    });

    process.once('error', () => {
      clearTimeout(forceKillTimeout);
      resolve();
    });

    process.kill('SIGTERM');
  });
}

// Очистка старых потоков
setInterval(() => {
  const now = Date.now();

  // Очистка активных потоков по таймауту
  for (const [streamId, stream] of activeStreams.entries()) {
    const lastActivity = stream.lastActivity || stream.startTime;
    const inactiveTime = now - lastActivity;

    // Если поток неактивен более 2 минут - убиваем
    if (inactiveTime > 2 * 60 * 1000) {
      console.log(`🧹 [${streamId}] Автоочистка неактивного потока (неактивен ${Math.floor(inactiveTime / 1000)}с)`);

      if (stream.process && !stream.process.killed) {
        stream.process.kill('SIGTERM');
      }

      // Удаляем директорию
      if (stream.outputDir && fs.existsSync(stream.outputDir)) {
        fs.rm(stream.outputDir, { recursive: true, force: true }, () => { });
      }

      activeStreams.delete(streamId);
    }
  }

  // Очистка старых директорий на диске
  if (fs.existsSync(HLS_DIR)) {
    fs.readdir(HLS_DIR, (err, files) => {
      if (err) return;
      files.forEach(file => {
        const filePath = path.join(HLS_DIR, file);
        fs.stat(filePath, (err, stats) => {
          if (err) return;
          // Удаляем если старше 10 минут (вдруг остались)
          if (now - stats.mtimeMs > 10 * 60 * 1000) {
            fs.rm(filePath, { recursive: true, force: true }, () => { });
          }
        });
      });
    });
  }
}, 30000); // Каждые 30 секунд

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

// Получение прямого URL для стриминга YouTube видео
async function getYoutubeStreamUrl(url, quality = 'best') {
  return new Promise((resolve, reject) => {
    const format = quality === 'audio' ? 'bestaudio' :
      quality === 'worst' ? 'worst' : 'best';

    const ytdlp = fs.existsSync(YT_DLP_PATH)
      ? spawn(YT_DLP_PATH, ['-g', '-f', format, '--no-playlist', url])
      : spawn('yt-dlp', ['-g', '-f', format, '--no-playlist', url]);

    let output = '';
    let error = '';

    ytdlp.stdout.on('data', (data) => {
      output += data.toString();
    });

    ytdlp.stderr.on('data', (data) => {
      error += data.toString();
    });

    ytdlp.on('close', (code) => {
      if (code !== 0) {
        reject(new Error(`yt-dlp error: ${error}`));
        return;
      }

      const urls = output.trim().split('\n');
      const streamUrl = urls[0];

      if (!streamUrl) {
        reject(new Error('No stream URL found'));
        return;
      }

      resolve({
        url: streamUrl,
        isAudioOnly: quality === 'audio' || urls.length === 1 && streamUrl.includes('audio'),
        hasSeparateAudio: urls.length > 1
      });
    });

    ytdlp.on('error', (err) => {
      reject(new Error(`Failed to run yt-dlp: ${err.message}`));
    });

    setTimeout(() => {
      ytdlp.kill('SIGKILL');
      reject(new Error('yt-dlp timeout getting stream URL'));
    }, 15000);
  });
}

// Создание HLS потока для YouTube видео
async function createYoutubeHLSStream(youtubeUrl, streamId, startTime = null, quality = 'best') {
  const outputDir = path.join(HLS_DIR, streamId);
  const playlistPath = path.join(outputDir, 'playlist.m3u8');
  const initPath = path.join(outputDir, 'init.mp4');
  const segmentPath = path.join(outputDir, 'segment%d.mp4');

  let streamData;
  try {
    streamData = await getYoutubeStreamUrl(youtubeUrl, quality);
    console.log(`[${streamId}] 🔗 Получен URL стрима: ${streamData.url.substring(0, 100)}...`);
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
    '-analyzeduration', '32M',
    '-probesize', '64M',
    '-readrate', '1.20',
    '-fflags', '+genpts',
    '-i', streamData.url
  );

  if (streamData.hasSeparateAudio && streamData.audioUrl) {
    ffmpegArgs.push('-i', streamData.audioUrl);
  }

  ffmpegArgs.push(
    '-map', '0:v:0',
    '-map', streamData.hasSeparateAudio ? '1:a:0' : '0:a:0',
    '-map', '-0:s',
    '-map_metadata', '-1',
    '-map_chapters', '-1',
    '-threads', '0',
    '-codec:v:0', 'libx264',
    '-preset', 'veryfast',
    '-crf', '23',
    '-maxrate', '4M',
    '-bufsize', '8M',
    '-pix_fmt', 'yuv420p',
    '-codec:a:0', 'aac',
    '-ac', '2',
    '-ab', '128000',
    '-start_at_zero',
    '-copyts',
    '-avoid_negative_ts', 'disabled',
    '-max_muxing_queue_size', '2048',
    '-f', 'hls',
    '-max_delay', '5000000',
    '-hls_time', '2',
    '-hls_init_time', '1',
    '-hls_segment_type', 'fmp4',
    '-hls_fmp4_init_filename', 'init.mp4',
    '-start_number', '0',
    '-hls_segment_filename', segmentPath,
    '-hls_playlist_type', 'event',
    '-hls_list_size', '0',
    '-hls_flags', 'delete_segments+program_date_time+temp_file',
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
    }, 30000);

    ffmpeg.stderr.on('data', data => {
      const output = data.toString();
      ffmpegError += output;

      if (output.includes('Error') || output.includes('error')) {
        console.error(`[${streamId}] FFmpeg ошибка:`, output);
      }

      if (!playlistCreated && fs.existsSync(playlistPath)) {
        playlistCreated = true;
        clearTimeout(processTimeout);

        console.log(`[${streamId}] Плейлист создан, продолжаем в фоне`);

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
            codec: 'h264'
          },
          duration: null,
          originalDuration: null,
          seekOffset: startTime || 0,
          quality: quality,
          isYoutube: true,
          timeout: null
        };

        activeStreams.set(streamId, streamInfo);

        resolve({
          success: true,
          streamId,
          playlistUrl: `/hls/${streamId}/playlist.m3u8`,
          type: 'hls',
          videoInfo: {
            codec: 'h264'
          },
          duration: null,
          originalDuration: null,
          seekOffset: startTime || 0,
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

// Сохраняем данные каждые 5 минут
setInterval(saveClients, 5 * 60 * 1000);
setInterval(saveTimecodes, 5 * 60 * 1000);
setInterval(saveFileInfoCache, 5 * 60 * 1000);
setInterval(saveAudioPrefs, 5 * 60 * 1000);
setInterval(async () => {
  console.log('⏰ Запланированное обновление каталогов (каждые 6 часов)');
  await updateAllCatalogs();
}, 6 * 60 * 60 * 1000);

app.use(cors({ origin: ['http://localhost:3000', 'http://127.0.0.1:3000', '*'], credentials: true }));
app.use((req, res, next) => {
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
app.use(express.static('public'));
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

  if (!CATALOG_SOURCES[name]) {
    return res.status(404).json({
      success: false,
      error: 'Каталог не найден'
    });
  }

  const filePath = path.join(CATALOG_DIR, `${name}.json`);

  if (!fs.existsSync(filePath)) {
    return res.status(404).json({
      success: false,
      error: 'Файл каталога не найден'
    });
  }

  try {
    const data = fs.readFileSync(filePath, 'utf8');
    const jsonData = JSON.parse(data);

    res.json({
      success: true,
      name: name,
      displayName: getCatalogDisplayName(name),
      data: jsonData,
      itemsCount: jsonData.items ? jsonData.items.length : 0,
      lastModified: fs.statSync(filePath).mtimeMs
    });
  } catch (error) {
    console.error(`Ошибка чтения каталога ${name}:`, error);
    res.status(500).json({
      success: false,
      error: 'Ошибка чтения каталога'
    });
  }
});

// Получить элементы каталога с поддержкой пагинации
app.get('/api/catalog/:name/items', (req, res) => {
  const { name } = req.params;
  const { from = 0, limit = 50 } = req.query;

  if (!CATALOG_SOURCES[name]) {
    return res.status(404).json({
      success: false,
      error: 'Каталог не найден'
    });
  }

  const filePath = path.join(CATALOG_DIR, `${name}.json`);

  if (!fs.existsSync(filePath)) {
    return res.status(404).json({
      success: false,
      error: 'Файл каталога не найден'
    });
  }

  try {
    const data = fs.readFileSync(filePath, 'utf8');
    const jsonData = JSON.parse(data);

    const allItems = jsonData.items || [];
    const totalItems = jsonData.all_index || allItems.length;

    // Преобразуем параметры в числа
    const fromIndex = parseInt(from, 10);
    const limitCount = parseInt(limit, 10);

    // Получаем запрошенный диапазон
    const items = allItems.slice(fromIndex, fromIndex + limitCount);

    // Добавляем num_index каждому элементу (если его нет)
    const itemsWithIndex = items.map((item, idx) => {
      if (item.num_index === undefined) {
        return {
          ...item,
          num_index: fromIndex + idx
        };
      }
      return item;
    });

    res.json({
      success: true,
      items: itemsWithIndex,
      pagination: {
        from: fromIndex,
        limit: limitCount,
        returned: items.length,
        total: totalItems,
        hasMore: fromIndex + items.length < totalItems
      }
    });

  } catch (error) {
    console.error(`Ошибка чтения каталога ${name}:`, error);
    res.status(500).json({
      success: false,
      error: 'Ошибка чтения каталога'
    });
  }
});

// Получить элемент каталога по ID
app.get('/api/catalog/:name/item/:id', (req, res) => {
  const { name, id } = req.params;

  if (!CATALOG_SOURCES[name]) {
    return res.status(404).json({
      success: false,
      error: 'Каталог не найден'
    });
  }

  const filePath = path.join(CATALOG_DIR, `${name}.json`);

  if (!fs.existsSync(filePath)) {
    return res.status(404).json({
      success: false,
      error: 'Файл каталога не найден'
    });
  }

  try {
    const data = fs.readFileSync(filePath, 'utf8');
    const jsonData = JSON.parse(data);

    const item = (jsonData.items || []).find(item => item.id == id);

    if (!item) {
      return res.status(404).json({
        success: false,
        error: 'Элемент не найден'
      });
    }

    res.json({
      success: true,
      item
    });
  } catch (error) {
    console.error(`Ошибка чтения каталога ${name}:`, error);
    res.status(500).json({
      success: false,
      error: 'Ошибка чтения каталога'
    });
  }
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
    res.json({
      success: true,
      results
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
    const ffpUrl = `${torrServerUrl}/ffp/${hash}/${fileId}`;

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

function parseTorrentUrl(url) {
  const match = url.match(/\/play\/([a-fA-F0-9]+)\/(\d+)/);
  if (match) {
    return {
      hash: match[1],
      fileId: match[2]
    };
  }
  return null;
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

function detectVideoCodec(inputUrl) {
  return new Promise((resolve) => {
    if (fs.existsSync(FFPROBE_PATH)) {
      const ffprobe = spawn(FFPROBE_PATH, ['-v', 'quiet', '-print_format', 'json', '-show_streams', '-select_streams', 'v:0', inputUrl]);
      let output = '';
      ffprobe.stdout.on('data', data => output += data.toString());
      ffprobe.on('close', (code) => {
        if (code === 0 && output) {
          try {
            const info = JSON.parse(output);
            const stream = info.streams[0];
            resolve({ codec: stream.codec_name, tag: stream.codec_tag_string, width: stream.width, height: stream.height, bitrate: stream.bit_rate });
          } catch { resolve({ codec: 'h264' }); }
        } else { resolve({ codec: 'h264' }); }
      });
    } else {
      const ffprobe = spawn('ffprobe', ['-v', 'quiet', '-print_format', 'json', '-show_streams', '-select_streams', 'v:0', inputUrl]);
      let output = '';
      ffprobe.stdout.on('data', data => output += data.toString());
      ffprobe.on('close', (code) => {
        if (code === 0 && output) {
          try {
            const info = JSON.parse(output);
            const stream = info.streams[0];
            resolve({ codec: stream.codec_name, tag: stream.codec_tag_string, width: stream.width, height: stream.height, bitrate: stream.bit_rate });
          } catch { resolve({ codec: 'h264' }); }
        } else { resolve({ codec: 'h264' }); }
      });
    }
  });
}


async function createHLSStream(inputUrl, streamId, startTime = null, torrServerUrl = null, audioTrack = null, isSeek = false) {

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
  const playlistPath = path.join(outputDir, 'playlist.m3u8');
  const initPath = path.join(outputDir, 'init.mp4');
  const segmentPath = path.join(outputDir, 'segment%d.mp4');

  const parsed = parseTorrentUrl(inputUrl);
  const hash = parsed ? parsed.hash : null;
  const fileId = parsed ? parsed.fileId : null;

  // Управление директорией
  if (isSeek) {
    // При seek операция: старая директория уже удалена в функции seek
    // Просто создаем новую чистую директорию
    console.log(`[${streamId}] Seek операция, создаем новую директорию: ${outputDir}`);
    try {
      // Убеждаемся, что директории нет (на всякий случай)
      await fs.promises.rm(outputDir, { recursive: true, force: true });
    } catch (err) {
      // Игнорируем ошибки
    }
    // Создаем новую директорию
    await fs.promises.mkdir(outputDir, { recursive: true });
  } else {
    // Обычное создание потока (не seek)
    // Проверяем, существует ли директория
    let dirExists = false;
    try {
      await fs.promises.access(outputDir);
      dirExists = true;
    } catch (err) {
      dirExists = false;
    }

    if (dirExists) {
      console.log(`[${streamId}] Очистка существующей директории: ${outputDir}`);
      await cleanupStreamDir(streamId, outputDir);
    }

    // Создаем директорию
    await fs.promises.mkdir(outputDir, { recursive: true });
  }

  const seekInfo = startTime ? ` (начало с ${startTime.toFixed(2)}s)` : '';
  console.log(`[${streamId}] Создание HLS потока для: ${inputUrl}${seekInfo} аудиодорожка: ${audioTrack !== null ? audioTrack : 'по умолчанию'}`);

  // Проверяем наличие информации в кэше
  let cachedInfo = null;
  let videoInfo = { codec: 'h264' };
  let duration = null;

  if (hash && fileId) {
    const cacheKey = `${hash}_${fileId}`;
    cachedInfo = fileInfoCache[cacheKey];

    if (cachedInfo) {
      console.log(`[${streamId}] 📦 Используем кэшированную информацию для ${hash}/${fileId}`);

      // Извлекаем информацию о видео из кэша
      if (cachedInfo.data.video) {
        videoInfo = {
          codec: cachedInfo.data.video.codec || 'h264',
          width: cachedInfo.data.video.width,
          height: cachedInfo.data.video.height,
          bitrate: cachedInfo.data.video.bit_rate
        };
      }

      duration = cachedInfo.data.duration;
      console.log(`[${streamId}] Длительность из кэша: ${duration ? duration.toFixed(2) + 's' : 'неизвестна'}`);
    }
  }

  // Если нет в кэше, получаем через ffprobe/ffp
  if (!cachedInfo) {
    console.log(`[${streamId}] 🔍 Информация не найдена в кэше, запрашиваем через ffprobe/ffp`);

    const videoInfoPromise = detectVideoCodec(inputUrl).catch(() => ({ codec: 'h264' }));
    const durationPromise = getVideoDuration(inputUrl, torrServerUrl, hash, fileId);

    const [fetchedVideoInfo, fetchedDuration] = await Promise.all([
      videoInfoPromise,
      durationPromise
    ]);

    videoInfo = fetchedVideoInfo;
    duration = fetchedDuration;

    // Сохраняем в кэш, если есть hash и fileId
    if (hash && fileId && duration) {
      const cacheKey = `${hash}_${fileId}`;

      // Создаем структуру данных для кэша
      const cacheData = {
        data: {
          success: true,
          duration: duration,
          video: {
            codec: videoInfo.codec,
            width: videoInfo.width,
            height: videoInfo.height,
            bit_rate: videoInfo.bitrate || 0
          },
          audio: [] // Здесь можно добавить аудиоинформацию, если нужно
        },
        timestamp: Date.now()
      };

      fileInfoCache[cacheKey] = cacheData;
      console.log(`[${streamId}] 💾 Сохранена информация в кэш для ${hash}/${fileId}`);

      // Периодически сохраняем кэш
      if (Math.random() < 0.1) {
        saveFileInfoCache();
      }
    }
  }

  const adjustedDuration = (duration && startTime) ? Math.max(0, duration - startTime) : duration;
  console.log(`[${streamId}] Итоговая длительность: ${adjustedDuration ? adjustedDuration.toFixed(2) + 's' : 'неизвестна'}`);

  // Определяем параметры для FFmpeg на основе кодека
  let bsf = '', vtag = '';
  switch (videoInfo.codec) {
    case 'hevc': case 'h265': case 'hevc_cuvid': bsf = 'hevc_mp4toannexb'; vtag = 'hvc1'; break;
    case 'av1': bsf = 'av1_mp4toannexb'; vtag = 'av01'; break;
    case 'vp9': bsf = 'vp9_superframe'; vtag = 'vp09'; break;
    case 'h264': case 'h264_cuvid': default: bsf = 'h264_mp4toannexb'; vtag = 'avc1'; break;
  }

  const ffmpegArgs = [];

  if (startTime && startTime > 0) {
    ffmpegArgs.push('-ss', startTime.toFixed(3));
  }

  ffmpegArgs.push(
    '-analyzeduration', '500000',
    '-probesize', '1000000',
    '-readrate', '1.07',
    '-fflags', '+genpts+igndts',
    '-i', inputUrl
  );

  ffmpegArgs.push('-map', '0:v:0');

  if (audioTrack !== null) {
    ffmpegArgs.push('-map', `0:a:${audioTrack}`);
  } else {
    ffmpegArgs.push('-map', '0:a:0');
  }

  ffmpegArgs.push('-map', '-0:s');

  ffmpegArgs.push(
    '-map_metadata', '-1',
    '-map_chapters', '-1',
    '-threads', '0',
    '-codec:v:0', 'copy',
    '-tag:v:0', vtag,
    '-bsf:v', bsf,
    '-codec:a:0', 'aac',
    '-ac', '2',
    '-ab', '256000',
    '-start_at_zero',
    '-copyts',
    '-avoid_negative_ts', 'disabled',
    '-max_muxing_queue_size', '2048',
    '-f', 'hls',
    '-max_delay', '5000000',
    '-hls_time', '2',
    '-hls_init_time', '1',
    '-hls_segment_type', 'fmp4',
    '-hls_fmp4_init_filename', 'init.mp4',
    '-start_number', '0',
    '-hls_segment_filename', segmentPath,
    '-hls_playlist_type', 'event',
    '-hls_list_size', '0',
    '-hls_flags', 'delete_segments+program_date_time+temp_file',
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
    }, 30000);

    ffmpeg.stderr.on('data', data => {
      const output = data.toString();
      ffmpegError += output;

      if (output.includes('Error') || output.includes('error')) {
        console.error(`[${streamId}] FFmpeg ошибка:`, output);
      }

      if (!playlistCreated && fs.existsSync(playlistPath)) {
        playlistCreated = true;
        clearTimeout(processTimeout);

        console.log(`[${streamId}] Плейлист создан, продолжаем в фоне`);

        const streamInfo = {
          id: streamId,
          process: ffmpeg,
          url: inputUrl,
          outputDir,
          playlistPath,
          initPath,
          startTime: Date.now(),
          lastActivity: Date.now(),
          clients: new Set(),
          videoInfo,
          duration: adjustedDuration,
          originalDuration: duration,
          seekOffset: startTime || 0,
          audioTrack: audioTrack,
          timeout: null
        };

        activeStreams.set(streamId, streamInfo);

        resolve({
          success: true,
          streamId,
          playlistUrl: `/hls/${streamId}/playlist.m3u8`,
          type: 'hls',
          videoInfo,
          duration: adjustedDuration,
          originalDuration: duration,
          seekOffset: startTime || 0,
          audioTrack: audioTrack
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
app.get('/api/client/config', (req, res) => {
  const clientId = getClientId(req);
  const clientConfig = savedClients[clientId]?.torrentServer || {};

  const config = {
    url: clientConfig.url || '',
    authEnabled: clientConfig.authEnabled || false,
    login: clientConfig.login || '',
    password: clientConfig.password ? '***' : '',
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
  const clientId = getClientId(req);
  const { url, authEnabled, login, password } = req.body;

  if (!savedClients[clientId]) {
    savedClients[clientId] = { firstSeen: Date.now() };
  }

  savedClients[clientId].torrentServer = {
    url: url || '',
    authEnabled: authEnabled || false,
    login: login || '',
    ...(password ? { password } : {})
  };

  savedClients[clientId].lastSeen = Date.now();

  saveConfig({ torrentServer: savedClients[clientId].torrentServer });
  saveClients();

  res.json({
    success: true,
    clientId,
    message: 'Конфигурация сохранена'
  });
});

app.delete('/api/client/config', (req, res) => {
  const clientId = getClientId(req);

  if (savedClients[clientId]) {
    delete savedClients[clientId].torrentServer;
    saveClients();
  }

  res.json({
    success: true,
    message: 'Конфигурация удалена'
  });
});

app.get('/api/client/stats', (req, res) => {
  const clientId = getClientId(req);

  const client = savedClients[clientId] || {
    firstSeen: Date.now(),
    lastSeen: Date.now()
  };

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

  const clientsList = Object.entries(savedClients).map(([id, data]) => ({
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

app.post('/api/timecode/save', (req, res) => {
  const clientId = getClientId(req);
  const { hash, fileId, timecode, duration } = req.body;

  if (!hash || !fileId || timecode === undefined) {
    return res.status(400).json({ error: 'Требуется hash, fileId и timecode' });
  }

  saveTimecode(clientId, hash, fileId, timecode, duration);

  res.json({
    success: true,
    message: 'Таймкод сохранен'
  });
});

app.get('/api/timecode/get', (req, res) => {
  const clientId = getClientId(req);
  const { hash, fileId } = req.query;

  if (!hash || !fileId) {
    return res.status(400).json({ error: 'Требуется hash и fileId' });
  }

  const timecodeData = getTimecode(clientId, hash, fileId);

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

  const key = getTimecodeKey(clientId, hash, fileId);
  if (savedTimecodes[key]) {
    delete savedTimecodes[key];
    saveTimecodes();
  }

  res.json({
    success: true,
    message: 'Таймкод удален'
  });
});

app.get('/api/timecode/list', (req, res) => {
  const clientId = getClientId(req);

  const clientTimecodes = Object.entries(savedTimecodes)
    .filter(([_, data]) => data.clientId === clientId)
    .map(([key, data]) => ({
      key,
      hash: data.hash,
      fileId: data.fileId,
      timecode: data.timecode,
      duration: data.duration,
      timestamp: data.timestamp
    }));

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

  const key = `${clientId}_${hash}_${fileId}`;
  audioPrefs[key] = {
    clientId,
    hash,
    fileId,
    audioTrack,
    timestamp: Date.now()
  };

  if (Math.random() < 0.1) {
    saveAudioPrefs();
  }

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

  const key = `${clientId}_${hash}_${fileId}`;
  const pref = audioPrefs[key];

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

  const key = `${clientId}_${hash}_${fileId}`;
  if (audioPrefs[key]) {
    delete audioPrefs[key];
    saveAudioPrefs();
  }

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

  const cacheKey = `${hash}_${fileId}`;

  if (fileInfoCache[cacheKey]) {
    const cached = fileInfoCache[cacheKey];
    //if (Date.now() - cached.timestamp < 7 * 24 * 60 * 60 * 1000) {
    console.log(`📦 Используем кэшированную информацию для ${hash}/${fileId}`);
    return res.json(cached.data);
    // }
  }

  try {
    const torrServerUrl = savedClients[clientId]?.torrentServer?.url;
    if (!torrServerUrl) {
      return res.status(400).json({ error: 'TorrServer URL не найден' });
    }

    const fileUrl = `${torrServerUrl}/play/${hash}/${fileId}`;

    console.log(`🔍 Запрос информации о файле через ffprobe: ${fileUrl}`);

    const ffprobe = spawn(FFPROBE_PATH, [
      '-v', 'quiet',
      '-print_format', 'json',
      '-show_format',
      '-show_streams',
      fileUrl
    ]);

    let output = '';
    let errorOutput = '';

    ffprobe.stdout.on('data', (data) => {
      output += data.toString();
    });

    ffprobe.stderr.on('data', (data) => {
      errorOutput += data.toString();
    });

    ffprobe.on('close', (code) => {
      if (code !== 0) {
        console.error(`ffprobe error (${code}):`, errorOutput);
        return res.status(500).json({ error: 'Ошибка анализа файла' });
      }

      try {
        const info = JSON.parse(output);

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

        // Добавляем получение субтитров
        const subtitleStreams = streams.filter(s => s.codec_type === 'subtitle').map((stream, index) => ({
          index: index,
          codec: stream.codec_name,
          language: stream.tags?.language || 'unknown',
          title: stream.tags?.title || `Субтитры ${index + 1}`,
          default: stream.disposition?.default === 1,
          forced: stream.disposition?.forced === 1,
          format: stream.codec_name // формат субтитров (srt, ass, etc)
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
          subtitles: subtitleStreams // добавляем субтитры в ответ
        };

        fileInfoCache[cacheKey] = {
          data: responseData,
          timestamp: Date.now()
        };

        res.json(responseData);

      } catch (e) {
        console.error('Ошибка парсинга ffprobe output:', e);
        res.status(500).json({ error: 'Ошибка обработки данных' });
      }
    });

  } catch (error) {
    console.error('Ошибка получения информации о файле:', error);
    res.status(500).json({ error: error.message });
  }
});

app.get('/hls/stream', async (req, res) => {
  const videoUrl = req.query.url;
  const seekParam = req.query.start || req.query.seek || req.query.t;
  const audioTrack = req.query.audio ? parseInt(req.query.audio) : null;
  const clientId = getClientId(req);

  if (!videoUrl) return res.status(400).json({ error: 'URL не указан' });
  const decodedUrl = decodeURIComponent(videoUrl);

  try { new URL(decodedUrl); } catch (e) { return res.status(400).json({ error: 'Некорректный URL' }); }

  const ffmpegAvailable = await checkFfmpeg();
  if (!ffmpegAvailable) return res.status(500).json({ error: 'FFmpeg не установлен' });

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
    const torrServerUrl = savedClients[clientId]?.torrentServer?.url || null;
    const result = await createHLSStream(decodedUrl, streamId, startTime, torrServerUrl, audioTrack);
    result.clientId = clientId;
    result.audioTrack = audioTrack;
    res.json(result);
  } catch (error) {
    console.error('Ошибка создания потока:', error);
    res.status(500).json({ error: error.message });
  }
});

app.post('/hls/stream/seek', async (req, res) => {
  const { streamId, seekTime } = req.body;
  const clientId = getClientId(req);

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
    const oldOutputDir = oldStream.outputDir;

    console.log(`[${clientId}] [SEEK] Текущих клиентов: ${clients.size}, аудиодорожка: ${audioTrack}`);

    // Останавливаем старый процесс FFmpeg
    if (oldStream.process && !oldStream.process.killed) {
      await killFfmpegProcess(oldStream.process, streamId);
    }

    // Удаляем старый поток из активных
    activeStreams.delete(streamId);

    // Полностью очищаем старую директорию (синхронно, дожидаемся завершения)
    if (oldOutputDir) {
      console.log(`[${clientId}] [SEEK] Очистка старой директории: ${oldOutputDir}`);
      await cleanupStreamDir(streamId, oldOutputDir).catch(err => {
        console.error(`[${streamId}] Ошибка очистки старой директории:`, err);
      });
    }

    try {
      console.log(`[${clientId}] [SEEK] Создание нового потока ${streamId} с seek на ${seekTime.toFixed(2)}s`);

      const torrServerUrl = savedClients[clientId]?.torrentServer?.url || null;

      // Передаем флаг isSeek = true, чтобы createHLSStream не трогал директорию
      const result = await createHLSStream(videoUrl, streamId, seekTime, torrServerUrl, audioTrack, true);

      const newStream = activeStreams.get(streamId);
      if (newStream) {
        clients.forEach(client => newStream.clients.add(client));
        console.log(`[${clientId}] [SEEK] Перенесено ${newStream.clients.size} клиентов`);
      }

      res.json({
        success: true,
        streamId: streamId,
        playlistUrl: `/hls/${streamId}/playlist.m3u8`,
        duration: result.duration,
        originalDuration: result.originalDuration,
        seekOffset: seekTime,
        audioTrack: audioTrack,
        clientId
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

app.get('/hls/:streamId/:file', (req, res) => {
  const { streamId, file } = req.params;
  const stream = activeStreams.get(streamId);
  if (stream) {
    stream.lastActivity = Date.now();
  }
  const clientId = getClientId(req);
  const filePath = path.join(HLS_DIR, streamId, file);

  if (!filePath.startsWith(HLS_DIR)) {
    return res.status(403).json({ error: 'Доступ запрещен' });
  }

  fs.access(filePath, fs.constants.F_OK, (err) => {
    if (err) {
      console.log(`[${clientId}] [${streamId}] Файл не найден: ${file}`);
      return res.status(404).json({ error: 'Файл не найден' });
    }

    const stream = activeStreams.get(streamId);

    if (stream && file.endsWith('.m3u8')) {
      if (!stream.clients.has(clientId)) {
        console.log(`[${clientId}] [${streamId}] Новый клиент подключился`);
        stream.clients.add(clientId);

        if (stream.timeout) {
          clearTimeout(stream.timeout);
          stream.timeout = null;
        }
      }

      req.on('close', () => {
        setTimeout(() => {
          if (stream && stream.clients.has(clientId)) {
            setTimeout(() => {
              if (stream && stream.clients.has(clientId)) {
                stream.clients.delete(clientId);
                console.log(`[${clientId}] [${streamId}] Клиент отключился, осталось: ${stream.clients.size}`);

                if (stream.clients.size === 0) {
                  console.log(`[${streamId}] Нет клиентов, остановка через 5с`);
                  if (stream.timeout) clearTimeout(stream.timeout);
                  stream.timeout = setTimeout(() => {
                    const currentStream = activeStreams.get(streamId);
                    if (currentStream && currentStream.clients.size === 0) {
                      console.log(`[${streamId}] Останавливаем FFmpeg`);
                      if (currentStream.process && !currentStream.process.killed) {
                        currentStream.process.kill('SIGTERM');
                      }
                      activeStreams.delete(streamId);
                      cleanupStreamDir(streamId, currentStream.outputDir);
                    }
                  }, 5000);
                }
              }
            }, 2000);
          }
        }, 1000);
      });
    }

    if (file.endsWith('.m3u8')) {
      res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
      res.setHeader('Pragma', 'no-cache');
      res.setHeader('Expires', '0');
    } else if (file.endsWith('.mp4')) {
      res.setHeader('Content-Type', 'video/mp4');
      res.setHeader('Cache-Control', 'public, max-age=60');
    }

    res.sendFile(filePath);
  });
});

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

    if (stream.process && !stream.process.killed) {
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

// Эндпоинт для удаления старых сегментов HLS
app.post('/hls/cleanup-segments/:streamId', (req, res) => {
  const { streamId } = req.params;
  const { keepFromSegment } = req.body; // Номер сегмента, начиная с которого оставляем

  console.log(`🧹 Очистка сегментов для потока ${streamId}, оставляем с сегмента ${keepFromSegment}`);

  const streamDir = path.join(HLS_DIR, streamId);

  if (!fs.existsSync(streamDir)) {
    return res.status(404).json({ error: 'Директория потока не найдена' });
  }

  try {
    // Читаем все файлы в директории потока
    const files = fs.readdirSync(streamDir);

    // Фильтруем сегменты (файлы segment*.mp4)
    const segmentFiles = files.filter(file => file.startsWith('segment') && file.endsWith('.mp4'));

    // Парсим номера сегментов из имен файлов (segment0.mp4, segment1.mp4, ...)
    const segments = segmentFiles.map(file => {
      const match = file.match(/segment(\d+)\.mp4/);
      return match ? { file, number: parseInt(match[1], 10) } : null;
    }).filter(s => s !== null);

    // Сортируем по номеру
    segments.sort((a, b) => a.number - b.number);

    // Определяем, какие сегменты удалить (номер < keepFromSegment)
    const toDelete = segments.filter(s => s.number < keepFromSegment);

    console.log(`📊 Найдено сегментов: ${segments.length}, к удалению: ${toDelete.length} (сегменты с номерами < ${keepFromSegment})`);

    // Удаляем старые сегменты
    let deletedCount = 0;
    for (const seg of toDelete) {
      const filePath = path.join(streamDir, seg.file);
      try {
        fs.unlinkSync(filePath);
        console.log(`✅ Удален сегмент: ${seg.file}`);
        deletedCount++;
      } catch (err) {
        console.error(`❌ Ошибка удаления ${seg.file}:`, err.message);
      }
    }

    // Также можно обновить плейлист, чтобы удалить ссылки на старые сегменты
    //const playlistPath = path.join(streamDir, 'playlist.m3u8');
    //if (fs.existsSync(playlistPath)) {
    //try {
    //let playlist = fs.readFileSync(playlistPath, 'utf8');
    //const lines = playlist.split('\n');

    // Фильтруем строки, удаляя ссылки на удаленные сегменты
    //const filteredLines = lines.filter(line => {
    // Проверяем, не является ли строка ссылкой на удаленный сегмент
    //const match = line.match(/segment(\d+)\.mp4/);
    //if (match) {
    //const segNumber = parseInt(match[1], 10);
    //return segNumber >= keepFromSegment;
    //}
    //return true; // Оставляем остальные строки (комментарии, теги и т.д.)
    //});

    // Записываем обновленный плейлист
    //fs.writeFileSync(playlistPath, filteredLines.join('\n'));
    //console.log(`📝 Плейлист обновлен, удалены ссылки на ${toDelete.length} сегментов`);
    //} catch (err) {
    //console.error(`❌ Ошибка обновления плейлиста:`, err.message);
    //}
    //}

    res.json({
      success: true,
      streamId,
      keepFromSegment,
      deleted: deletedCount,
      remaining: segments.length - deletedCount,
      message: `Удалено ${deletedCount} старых сегментов`
    });

  } catch (error) {
    console.error(`❌ Ошибка очистки сегментов:`, error);
    res.status(500).json({
      success: false,
      error: error.message
    });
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

  if (!query) {
    return res.status(400).json({ error: 'Требуется параметр query' });
  }

  try {
    const TMDB_API_KEY = '064ea5b59beec7eccb3fe99059d58a50';
    const TMDB_API_URL = 'https://nmapi.duckdns.org';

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

  if (!id) {
    return res.status(400).json({ error: 'Требуется параметр id' });
  }

  try {
    const TMDB_API_KEY = '064ea5b59beec7eccb3fe99059d58a50';
    const TMDB_API_URL = 'https://nmapi.duckdns.org';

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

  if (!id) {
    return res.status(400).json({ error: 'Требуется параметр id' });
  }

  try {
    const TMDB_API_KEY = '064ea5b59beec7eccb3fe99059d58a50';
    const TMDB_API_URL = 'https://nmapi.duckdns.org';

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
      // Для фильмов
      runtime: type === 'movie' ? data.runtime : null,
      // Для сериалов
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
      // Добавляем IMDB ID если есть
      imdb_id: data.imdb_id || null,
      // Добавляем ссылки для дополнительных запросов
      links: {
        details: `/api/tmdb/details?id=${id}&type=${type}`,
        credits: `/api/tmdb/credits?id=${id}&type=${type}`,
        videos: `/api/tmdb/videos?id=${id}&type=${type}`,
        images: `/api/tmdb/images?id=${id}&type=${type}`,
        similar: `/api/tmdb/similar?id=${id}&type=${type}`,
        recommendations: `/api/tmdb/recommendations?id=${id}&type=${type}`
      }
    };

    res.json(formattedItem);
  } catch (error) {
    console.error('❌ Ошибка TMDB прокси (item):', error);
    res.status(500).json({
      error: 'Ошибка при запросе к TMDB',
      details: error.message
    });
  }
});

// Вспомогательная функция для извлечения hash
function extractHashFromMagnet(magnet) {
  if (!magnet) return null;
  const match = magnet.match(/xt=urn:btih:([a-fA-F0-9]{40})/i);
  if (match && match[1]) {
    return match[1].toLowerCase();
  }
  const altMatch = magnet.match(/[a-fA-F0-9]{40}/);
  if (altMatch) {
    return altMatch[0].toLowerCase();
  }
  return null;
}

app.get('/status', async (req, res) => {
  const ffmpegAvailable = await checkFfmpeg();
  const streams = Array.from(activeStreams.entries()).map(([id, s]) => ({
    id,
    clients: s.clients.size,
    uptime: Date.now() - s.startTime,
    url: s.url.substring(0, 50) + (s.url.length > 50 ? '...' : ''),
    duration: s.duration,
    originalDuration: s.originalDuration,
    seekOffset: s.seekOffset,
    audioTrack: s.audioTrack,
    ffmpegRunning: s.process && !s.process.killed
  }));

  res.json({
    status: 'running',
    streamsCount: activeStreams.size,
    ffmpeg: ffmpegAvailable ? 'available' : 'not found',
    clientsCount: Object.keys(savedClients).length,
    streams
  });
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


async function startServer() {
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
  await initializeCatalogs();

  app.listen(PORT, () => {
    console.log(`\n🚀 Сервер запущен на порту ${PORT}`);
    console.log(`🌐 http://localhost:${PORT}`);
    console.log(`📁 Файлы сохраняются в: ${APP_DIR}`);
    console.log(`📁 Каталоги сохраняются в: ${CATALOG_DIR}`);

    // Показываем информацию о загруженных каталогах
    const catalogsInfo = getCatalogsInfo();
    const loadedCatalogs = Object.entries(catalogsInfo)
      .filter(([_, info]) => info.exists)
      .map(([name, info]) => `${name} (${info.sizeFormatted})`);

    if (loadedCatalogs.length > 0) {
      console.log(`📚 Загруженные каталоги: ${loadedCatalogs.join(', ')}`);
    }
    console.log(`👥 Сохраненных клиентов: ${Object.keys(savedClients).length}`);
    console.log(`⏱️ Сохраненных таймкодов: ${Object.keys(savedTimecodes).length}`);
    console.log(`📁 Записей в кэше файлов: ${Object.keys(fileInfoCache).length}`);
    console.log(`🎵 Предпочтений аудио: ${Object.keys(audioPrefs).length}`);
    console.log(`📺 Media Station X: http://localhost:${PORT}/ (автоопределение)`);
    console.log(`📹 HLS: http://localhost:${PORT}/hls/stream?url=ВАШ_URL[&start=123.45][&audio=0]`);
    console.log(`🎥 YouTube: http://localhost:${PORT}/hls/youtube?url=YOUTUBE_URL[&start=123.45][&quality=best]`);
  });
}

startServer();
