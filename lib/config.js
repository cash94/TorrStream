/**
 * Централизованная конфигурация TorrStream.
 * Все значения можно переопределить переменными окружения.
 */
const path = require('path');
const os = require('os');

const isWindows = process.platform === 'win32';
const isMac = process.platform === 'darwin';

// Папка с бинарниками по умолчанию
const DEFAULT_BIN_DIR = process.env.VIDAA_BIN_DIR ||
  (isWindows ? 'C:\\Vidaa\\ffmpeg' : '/opt/Vidaa/ffmpeg');

function bin(name) {
  return path.join(DEFAULT_BIN_DIR, isWindows ? `${name}.exe` : name);
}

const FFMPEG_PATH = process.env.FFMPEG_PATH || bin('ffmpeg');
const FFPROBE_PATH = process.env.FFPROBE_PATH || bin('ffprobe');
const PSSUSPEND_PATH = isWindows
  ? (process.env.PSSUSPEND_PATH || bin('pssuspend'))
  : null;
const YT_DLP_PATH = process.env.YT_DLP_PATH || bin('yt-dlp');
const TORRSERVER_PATH = process.env.TORRSERVER_PATH ||
  (isWindows ? 'C:\\Vidaa\\TorrServer-windows-amd64.exe' : '/opt/Vidaa/TorrServer');

// Рабочая директория приложения
const APP_DIR = process.env.TORRSTREAM_HOME || path.join(os.homedir(), '.videoloop-server');

module.exports = {
  isWindows,
  isMac,
  FFMPEG_PATH,
  FFPROBE_PATH,
  PSSUSPEND_PATH,
  YT_DLP_PATH,
  TORRSERVER_PATH,
  APP_DIR,
  // Единая БД вместо десяти каталогов с JSON-файлами
  DB_PATH: process.env.TORRSTREAM_DB || path.join(APP_DIR, 'videoloop.db'),
  // Живые директории: сервер в них пишет.
  // CACHE_DIR сам сервер не использует — он отдаётся модулям как dirs.cache.
  CACHE_DIR: path.join(APP_DIR, 'cache'),
  CATALOG_DIR: path.join(APP_DIR, 'catalog'),
  // Ниже — каталоги прежнего JSON-хранилища. Сервер в них больше не пишет и
  // не создаёт их; пути нужны только импортёру (lib/import-json.js), который
  // ищет их при старте, переносит содержимое в БД и удаляет. Убрать можно,
  // когда миграция станет неактуальной.
  FILE_INFO_CACHE_DIR: path.join(APP_DIR, 'fileInfoCache'),
  CLIENTS_DIR: path.join(APP_DIR, 'clients'),
  TIMECODES_DIR: path.join(APP_DIR, 'timecodes'),
  AUDIO_PREFS_DIR: path.join(APP_DIR, 'audioPrefs'),
  HISTORY_DIR: path.join(APP_DIR, 'history'),
  SYNC_DIR: path.join(APP_DIR, 'sync'),
  TMDB_CACHE_DIR: path.join(APP_DIR, 'tmdbCache'),
  TMDB_DETAIL_CACHE_DIR: path.join(APP_DIR, 'tmdbCacheDetails'),
  TRAFFIC_DIR: path.join(APP_DIR, 'traffic'),
  SUBTITLE_PREFS_DIR: path.join(APP_DIR, 'subtitlePrefs')
};
