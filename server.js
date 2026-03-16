const express = require('express');
const cors = require('cors');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const https = require('https');
const http = require('http');
const os = require('os');

const app = express();
const PORT = process.env.PORT || 3000;

// Определяем платформу
const isWindows = process.platform === 'win32';
console.log(`🖥️  Платформа: ${isWindows ? 'Windows' : 'Linux/Unix'}`);

// Пути к FFmpeg в зависимости от платформы
const FFMPEG_PATHS = {
  windows: {
    ffmpeg: 'C:\\Vidaa\\ffmpeg\\ffmpeg.exe',
    ffprobe: 'C:\\Vidaa\\ffmpeg\\ffprobe.exe'
  },
  linux: {
    ffmpeg: '/opt/Vidaa/ffmpeg/ffmpeg',
    ffprobe: '/opt/Vidaa/ffmpeg/ffprobe'
  }
};

// Выбираем нужные пути
const FFMPEG_PATH = isWindows ? FFMPEG_PATHS.windows.ffmpeg : FFMPEG_PATHS.linux.ffmpeg;
const FFPROBE_PATH = isWindows ? FFMPEG_PATHS.windows.ffprobe : FFMPEG_PATHS.linux.ffprobe;

console.log(`📹 FFmpeg путь: ${FFMPEG_PATH}`);
console.log(`📹 FFprobe путь: ${FFPROBE_PATH}`);

// Используем домашний каталог пользователя
const HOME_DIR = os.homedir();
const APP_DIR = path.join(HOME_DIR, '.videoloop-server');
const CACHE_DIR = path.join(APP_DIR, 'cache');
const HLS_DIR = path.join(APP_DIR, 'hls');
const CLIENTS_FILE = path.join(APP_DIR, 'clients.json');
const CONFIG_FILE = path.join(APP_DIR, 'config.json');
const TIMECODES_FILE = path.join(APP_DIR, 'timecodes.json');
const FILE_INFO_CACHE_FILE = path.join(APP_DIR, 'file_info_cache.json');
const AUDIO_PREFS_FILE = path.join(APP_DIR, 'audio_prefs.json');

// Создаем основные директории при запуске
if (!fs.existsSync(APP_DIR)) fs.mkdirSync(APP_DIR, { recursive: true });
if (!fs.existsSync(CACHE_DIR)) fs.mkdirSync(CACHE_DIR, { recursive: true });
if (!fs.existsSync(HLS_DIR)) fs.mkdirSync(HLS_DIR, { recursive: true });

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
  
  operationQueue.set(streamId, result.catch(() => {}));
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
  fs.readdir(HLS_DIR, (err, files) => {
    if (err) return;
    files.forEach(file => {
      const filePath = path.join(HLS_DIR, file);
      fs.stat(filePath, (err, stats) => {
        if (err) return;
        if (now - stats.mtimeMs > 3600000) {
          fs.rm(filePath, { recursive: true, force: true }, () => {});
        }
      });
    });
  });
}, 3600000);

// Сохраняем данные каждые 5 минут
setInterval(saveClients, 5 * 60 * 1000);
setInterval(saveTimecodes, 5 * 60 * 1000);
setInterval(saveFileInfoCache, 5 * 60 * 1000);
setInterval(saveAudioPrefs, 5 * 60 * 1000);

app.use(cors({ origin: ['http://localhost:3000', 'http://127.0.0.1:3000', '*'], credentials: true }));
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Origin, X-Requested-With, Content-Type, Accept, Range');
  res.setHeader('Access-Control-Expose-Headers', 'Content-Length, Content-Range, X-Content-Duration');
  
  // Обработка preflight запросов
  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }
  
  next();
});
app.use(express.json());
app.use(express.static('public'));
app.use('/hls', express.static(HLS_DIR));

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

async function createHLSStream(inputUrl, streamId, startTime = null, torrServerUrl = null, audioTrack = null) {
  const outputDir = path.join(HLS_DIR, streamId);
  const playlistPath = path.join(outputDir, 'playlist.m3u8');
  const initPath = path.join(outputDir, 'init.mp4');
  const segmentPath = path.join(outputDir, 'segment%d.mp4');
  
  const parsed = parseTorrentUrl(inputUrl);
  const hash = parsed ? parsed.hash : null;
  const fileId = parsed ? parsed.fileId : null;
  
  if (fs.existsSync(outputDir)) {
    await cleanupStreamDir(streamId, outputDir);
  }
  fs.mkdirSync(outputDir, { recursive: true });
  
  const seekInfo = startTime ? ` (начало с ${startTime.toFixed(2)}s)` : '';
  console.log(`[${streamId}] Создание HLS потока для: ${inputUrl}${seekInfo} аудиодорожка: ${audioTrack !== null ? audioTrack : 'по умолчанию'}`);
  
  const videoInfoPromise = detectVideoCodec(inputUrl).catch(() => ({ codec: 'h264' }));
  const durationPromise = getVideoDuration(inputUrl, torrServerUrl, hash, fileId);
  
  const [videoInfo, duration] = await Promise.all([
    videoInfoPromise,
    durationPromise
  ]);
  
  const adjustedDuration = (duration && startTime) ? Math.max(0, duration - startTime) : duration;
  console.log(`[${streamId}] Длительность: ${adjustedDuration ? adjustedDuration.toFixed(2) + 's' : 'неизвестна'}`);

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
    '-analyzeduration', '32M', 
    '-probesize', '64M',
    '-re',
    '-fflags', '+genpts',
    '-i', inputUrl
  );
  
  if (startTime && startTime > 0) {
    ffmpegArgs.push('-ss', startTime.toFixed(3));
  }
  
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
    '-hls_time', '10',
    '-hls_init_time', '1',
    '-hls_segment_type', 'fmp4',
    '-hls_fmp4_init_filename', 'init.mp4',
    '-start_number', '0', 
    '-hls_segment_filename', segmentPath,
    '-hls_list_size', '10',
    '-hls_delete_threshold', '5',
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

// ============ ФУНКЦИЯ ОПРЕДЕЛЕНИЯ MEDIA STATION X ============
function isMediaStationX(req) {
  const userAgent = req.headers['user-agent'] || '';
  const accept = req.headers['accept'] || '';
  
  // Media Station X обычно имеет характерный User-Agent
  return userAgent.includes('MediaStationX') || 
         userAgent.includes('MSX') ||
         accept.includes('application/x.msx') ||
         req.query.source === 'msx';
}

// ============ КОРНЕВОЙ ПУТЬ С ОПРЕДЕЛЕНИЕМ КЛИЕНТА ============
app.get('/', (req, res) => {
    const protocol = req.protocol;
    const host = req.get('host');
    const baseUrl = `${protocol}://${host}`;
    
    res.sendFile(path.join(__dirname, 'public', 'index.html'));
});


// Тот же JSON для прямого пути /msx/start.json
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

// Иконка для MSX
app.get('/msx/icon.png', (req, res) => {
  res.redirect('https://img.icons8.com/color/96/000000/movie.png');
});

// API эндпоинты (остаются без изменений)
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
    if (Date.now() - cached.timestamp < 7 * 24 * 60 * 60 * 1000) {
      console.log(`📦 Используем кэшированную информацию для ${hash}/${fileId}`);
      return res.json(cached.data);
    }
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
          audio: audioStreams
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
    
    console.log(`[${clientId}] [SEEK] Текущих клиентов: ${clients.size}, аудиодорожка: ${audioTrack}`);
    
    if (oldStream.process && !oldStream.process.killed) {
      await killFfmpegProcess(oldStream.process, streamId);
    }
    
    activeStreams.delete(streamId);
    
    cleanupStreamDir(streamId, oldStream.outputDir).catch(err => {
      console.error(`[${streamId}] Ошибка очистки:`, err);
    });
    
    try {
      console.log(`[${clientId}] [SEEK] Создание нового потока ${streamId} с seek на ${seekTime.toFixed(2)}s`);
      
      const torrServerUrl = savedClients[clientId]?.torrentServer?.url || null;
      const result = await createHLSStream(videoUrl, streamId, seekTime, torrServerUrl, audioTrack);
      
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

    //res.setHeader('Access-Control-Allow-Origin', '*');
    //res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    //res.setHeader('Access-Control-Allow-Headers', 'Origin, X-Requested-With, Content-Type, Accept, Range');
    //res.setHeader('Access-Control-Expose-Headers', 'Content-Length, Content-Range, X-Content-Duration');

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

// ============ MSX ЭНДПОИНТЫ ============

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

// Вспомогательная функция для форматирования байт
function formatBytes(bytes) {
  if (bytes === 0 || !bytes) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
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

async function startServer() {
  console.log('🔍 Проверка FFmpeg...');
  const ffmpegAvailable = await checkFfmpeg();
  if (!ffmpegAvailable) {
    console.log('\n⚠️  FFmpeg не найден!');
    if (isWindows) {
      console.log('Установите FFmpeg в C:\\Vidaa\\ffmpeg\\ или добавьте в PATH');
    } else {
      console.log('Установите FFmpeg: sudo apt install ffmpeg (для Ubuntu/Debian)');
      console.log('или: sudo yum install ffmpeg (для CentOS/RHEL)');
      console.log('или поместите ffmpeg в /opt/Vidaa/ffmpeg/');
    }
  } else {
    console.log('✅ FFmpeg найден');
  }
  
  app.listen(PORT, () => {
    console.log(`\n🚀 Сервер запущен на порту ${PORT}`);
    console.log(`🌐 http://localhost:${PORT}`);
    console.log(`📁 Файлы сохраняются в: ${APP_DIR}`);
    console.log(`👥 Сохраненных клиентов: ${Object.keys(savedClients).length}`);
    console.log(`⏱️ Сохраненных таймкодов: ${Object.keys(savedTimecodes).length}`);
    console.log(`📁 Записей в кэше файлов: ${Object.keys(fileInfoCache).length}`);
    console.log(`🎵 Предпочтений аудио: ${Object.keys(audioPrefs).length}`);
    console.log(`📺 Media Station X: http://localhost:${PORT}/ (автоопределение)`);
    console.log(`📹 HLS: http://localhost:${PORT}/hls/stream?url=ВАШ_URL[&start=123.45][&audio=0]`);
  });
}

startServer();
