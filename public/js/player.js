// Функции плеера

// Переменные для хранения информации о сериях
let currentEpisodeFiles = [];
let currentEpisodeIndex = 0;
let currentTorrentHash = null;

// Переменные для таймкода
let timecodeSaveInterval = null;
let currentTimecodeData = {
  hash: null,
  fileId: null,
  timecode: 0,
  duration: 0
};

// Переменные для скрытия элементов
let mouseIdleTimer = null;
const IDLE_TIMEOUT = 3000; // 3 секунды

// Скрываем кнопку серий по умолчанию
document.addEventListener('DOMContentLoaded', () => {
  const episodesBtn = document.getElementById('episodes-btn');
  if (episodesBtn) {
    episodesBtn.style.display = 'none';
  }
  
  // Скрываем кнопки переключения серий по умолчанию
  const prevBtn = document.getElementById('prev-episode-btn');
  const nextBtn = document.getElementById('next-episode-btn');
  if (prevBtn) prevBtn.style.display = 'none';
  if (nextBtn) nextBtn.style.display = 'none';
});

// НОВАЯ ФУНКЦИЯ: Обновление видимости кнопок переключения серий
function updateEpisodeButtons() {
  const prevBtn = document.getElementById('prev-episode-btn');
  const nextBtn = document.getElementById('next-episode-btn');
  
  if (!prevBtn || !nextBtn) return;
  
  if (currentEpisodeFiles.length > 0) {
    // Показываем кнопки только если есть серии
    prevBtn.style.display = 'flex';
    nextBtn.style.display = 'flex';
    
    // Делаем кнопки активными/неактивными в зависимости от текущей серии
    if (currentEpisodeIndex === 0) {
      prevBtn.style.opacity = '0.3';
      prevBtn.style.pointerEvents = 'none';
    } else {
      prevBtn.style.opacity = '1';
      prevBtn.style.pointerEvents = 'auto';
    }
    
    if (currentEpisodeIndex === currentEpisodeFiles.length - 1) {
      nextBtn.style.opacity = '0.3';
      nextBtn.style.pointerEvents = 'none';
    } else {
      nextBtn.style.opacity = '1';
      nextBtn.style.pointerEvents = 'auto';
    }
  } else {
    // Скрываем кнопки если нет серий
    prevBtn.style.display = 'none';
    nextBtn.style.display = 'none';
  }
}

// НОВАЯ ФУНКЦИЯ: Обновление названия текущего воспроизводимого файла
function updatePlayerTitle(title) {
  const titleElement = document.getElementById('player-title');
  if (!titleElement) return;
  
  if (title) {
    titleElement.textContent = title;
    titleElement.classList.remove('hidden');
  } else {
    titleElement.classList.add('hidden');
  }
}

// НОВАЯ ФУНКЦИЯ: Получение названия файла по hash и fileId
async function getFileNameByHash(hash, fileId) {
  if (!hash || !fileId) return null;
  
  // Ищем торрент в текущем списке
  const torrent = AppState.torrents.find(t => t.hash && t.hash.toLowerCase() === hash.toLowerCase());
  
  if (!torrent) {
    console.log('⚠️ Торрент не найден для получения названия');
    return null;
  }
  
  // Получаем список файлов
  let files = [];
  if (torrent.file_stats && Array.isArray(torrent.file_stats)) {
    files = torrent.file_stats;
  } else if (torrent.data) {
    try {
      const data = JSON.parse(torrent.data);
      if (data.TorrServer && data.TorrServer.Files) {
        files = data.TorrServer.Files;
      }
    } catch (e) {
      console.error('Ошибка парсинга data:', e);
    }
  }
  
  // Ищем нужный файл
  const file = files.find(f => f.id == fileId);
  if (file) {
    // Извлекаем имя файла из пути
    const fileName = file.path.split('/').pop() || `Файл ${fileId}`;
    return fileName;
  }
  
  return null;
}

// НОВАЯ ФУНКЦИЯ: Сброс таймера бездействия мыши
function resetMouseIdleTimer() {
  const playerScreen = document.getElementById('player-screen');
  const playerOverlay = document.getElementById('player-overlay');
  const controlsContainer = document.getElementById('controls-container');
  const bufferStats = document.getElementById('buffer-stats');
  const playerHint = document.getElementById('player-hint');
  const toggleBufferBtn = document.getElementById('toggle-buffer-btn');
  const exitPlayerBtn = document.getElementById('exit-player-btn');
  const episodesBtn = document.getElementById('episodes-btn');
  const episodesPanel = document.getElementById('episodes-panel');
  const prevBtn = document.getElementById('prev-episode-btn');
  const nextBtn = document.getElementById('next-episode-btn');
  const playerTitle = document.getElementById('player-title');
  
  if (!playerScreen || playerScreen.style.display !== 'block') return;
  
  // Показываем элементы
  if (playerOverlay) playerOverlay.classList.add('touch-active');
  
  // Показываем все элементы управления
  const controlElements = [
    controlsContainer, bufferStats, playerHint, 
    toggleBufferBtn, exitPlayerBtn, episodesBtn,
    prevBtn, nextBtn, playerTitle  // Добавлено playerTitle
  ];
  
  controlElements.forEach(el => {
    if (el) {
      el.classList.remove('idle-hidden');
      el.style.opacity = '1';
      el.style.pointerEvents = 'auto';
    }
  });
  
  // Если панель серий открыта, оставляем её видимой
  if (episodesPanel && !episodesPanel.classList.contains('hidden')) {
    episodesPanel.style.opacity = '1';
    episodesPanel.style.pointerEvents = 'auto';
  }
  
  // Сбрасываем предыдущий таймер
  if (mouseIdleTimer) {
    clearTimeout(mouseIdleTimer);
  }
  
  // Устанавливаем новый таймер
  mouseIdleTimer = setTimeout(() => {
    if (playerScreen.style.display === 'block') {
      // Скрываем элементы, кроме панели серий если она открыта
      if (playerOverlay) playerOverlay.classList.remove('touch-active');
      
      controlElements.forEach(el => {
        if (el) {
          el.classList.add('idle-hidden');
          el.style.opacity = '0';
          el.style.pointerEvents = 'none';
        }
      });
      
      // Панель серий скрываем только если она закрыта
      if (episodesPanel && episodesPanel.classList.contains('hidden')) {
        episodesPanel.style.opacity = '0';
        episodesPanel.style.pointerEvents = 'none';
      }
    }
  }, IDLE_TIMEOUT);
}

// НОВАЯ ФУНКЦИЯ: Переключение на следующую серию
function nextEpisode() {
  console.log('➡️ Попытка переключения на следующую серию');
  console.log('Текущий индекс:', currentEpisodeIndex);
  console.log('Всего серий:', currentEpisodeFiles.length);
  
  if (currentEpisodeFiles.length === 0 || currentEpisodeIndex === undefined) {
    console.log('❌ Нет данных о сериях');
    return;
  }
  
  const nextIndex = currentEpisodeIndex + 1;
  if (nextIndex < currentEpisodeFiles.length) {
    const nextFile = currentEpisodeFiles[nextIndex];
    console.log(`✅ Переключаемся на серию ${nextIndex + 1}, fileId: ${nextFile.id}`);
    switchToEpisode(nextIndex, nextFile.id);
  } else {
    console.log('⚠️ Это последняя серия');
  }
}

// НОВАЯ ФУНКЦИЯ: Переключение на предыдущую серию
function prevEpisode() {
  console.log('⬅️ Попытка переключения на предыдущую серию');
  console.log('Текущий индекс:', currentEpisodeIndex);
  console.log('Всего серий:', currentEpisodeFiles.length);
  
  if (currentEpisodeFiles.length === 0 || currentEpisodeIndex === undefined) {
    console.log('❌ Нет данных о сериях');
    return;
  }
  
  const prevIndex = currentEpisodeIndex - 1;
  if (prevIndex >= 0) {
    const prevFile = currentEpisodeFiles[prevIndex];
    console.log(`✅ Переключаемся на серию ${prevIndex + 1}, fileId: ${prevFile.id}`);
    switchToEpisode(prevIndex, prevFile.id);
  } else {
    console.log('⚠️ Это первая серия');
  }
}

function showPlayerLoading(message = 'Перемотка...', targetTime = null) {
  const overlay = document.getElementById('loading-player-overlay');
  const playerOverlay = document.getElementById('player-overlay');
  const loadingTime = document.getElementById('loading-time');
  
  overlay.classList.add('active');
  playerOverlay.classList.add('loading');
  
  if (targetTime !== null && !isNaN(targetTime)) {
    loadingTime.textContent = formatTime(targetTime);
    loadingTime.style.display = 'block';
  } else {
    loadingTime.style.display = 'none';
  }
  
  document.querySelector('.loading-player-text').textContent = message;
}

function hidePlayerLoading() {
  document.getElementById('loading-player-overlay').classList.remove('active');
  document.getElementById('player-overlay').classList.remove('loading');
}

function updateTimeDisplay() {
  const currentTimeSpan = document.getElementById('current-time');
  const durationSpan = document.getElementById('duration-time');
  const seekSlider = document.getElementById('seek-slider');
  const videoPlayer = document.getElementById('video-player');
  
  if (AppState.isSliderDragging && AppState.previewTime !== null) {
    currentTimeSpan.textContent = formatTime(AppState.previewTime);
  } else {
    const absoluteTime = videoPlayer.currentTime + AppState.seekOffset;
    currentTimeSpan.textContent = formatTime(absoluteTime);
    
    // Обновляем текущий таймкод для сохранения
    if (currentTimecodeData.hash && currentTimecodeData.fileId) {
      currentTimecodeData.timecode = absoluteTime;
    }
  }
  
  const totalDuration = AppState.originalDuration || AppState.expectedDuration || videoPlayer.duration;
  durationSpan.textContent = formatTime(totalDuration);
  
  // Обновляем длительность в данных таймкода
  if (totalDuration && isFinite(totalDuration) && totalDuration > 0) {
    currentTimecodeData.duration = totalDuration;
  }
}

function updatePlayPauseButton() {
  const btn = document.getElementById('play-pause-btn');
  const videoPlayer = document.getElementById('video-player');
  btn.textContent = videoPlayer.paused ? '▶️' : '⏸️';
}

function updateMuteButton() {
  const btn = document.getElementById('mute-btn');
  const videoPlayer = document.getElementById('video-player');
  btn.textContent = videoPlayer.muted ? '🔇' : '🔊';
  btn.classList.toggle('muted', videoPlayer.muted);
}

function updateBufferDisplay() {
  const bufferStats = document.getElementById('buffer-stats');
  const videoPlayer = document.getElementById('video-player');
  
  if (AppState.bufferHidden) {
    bufferStats.classList.add('hidden');
    return;
  }
  bufferStats.classList.remove('hidden');
  
  if (videoPlayer.buffered && videoPlayer.buffered.length > 0) {
    const buffered = videoPlayer.buffered.end(videoPlayer.buffered.length - 1);
    const totalDuration = AppState.originalDuration || AppState.expectedDuration || videoPlayer.duration;
    
    if (totalDuration && totalDuration > 0) {
      const absoluteBuffered = buffered + AppState.seekOffset;
      const percent = Math.min(100, (absoluteBuffered / totalDuration * 100).toFixed(0));
      
      bufferStats.innerText = `⬇️ буфер: ${percent}% (${formatTime(absoluteBuffered)} / ${formatTime(totalDuration)})`;
    }
  } else {
    bufferStats.innerText = '⬇️ буфер: 0%';
  }
}

function forceUpdateDuration(duration, origDur = null, offset = 0) {
  const videoPlayer = document.getElementById('video-player');
  const durationSpan = document.getElementById('duration-time');
  const seekSlider = document.getElementById('seek-slider');
  
  if (!duration || !isFinite(duration) || duration <= 0) return;
  
  console.log(`⏱️ Устанавливаем: отрезок=${formatTime(duration)}, полная=${origDur ? formatTime(origDur) : 'N/A'}, offset=${offset.toFixed(2)}s`);
  
  AppState.expectedDuration = duration;
  AppState.originalDuration = origDur;
  AppState.seekOffset = offset;
  
  videoPlayer.dataset.expectedDuration = duration;
  videoPlayer.dataset.originalDuration = origDur;
  videoPlayer.dataset.seekOffset = offset;
  
  durationSpan.textContent = formatTime(origDur || duration);
  seekSlider.max = origDur || duration;
  
  // Обновляем длительность в данных таймкода
  currentTimecodeData.duration = origDur || duration;
  
  updateTimeDisplay();
}

function destroyHls() {
  hidePlayerLoading();
  if (AppState.hls) {
    AppState.expectedDuration = null;
    AppState.originalDuration = null;
    AppState.seekOffset = 0;
    AppState.lastSuccessfulSeek = 0;
    delete document.getElementById('video-player').dataset.expectedDuration;
    delete document.getElementById('video-player').dataset.originalDuration;
    delete document.getElementById('video-player').dataset.seekOffset;
    AppState.hls.destroy();
    AppState.hls = null;
  }
  AppState.isPlaying = false;
}

async function checkPlaylistExists(playlistUrl, maxAttempts = 60) {
  console.log(`🔍 Начинаем проверку плейлиста: ${playlistUrl}`);
  
  for (let i = 0; i < maxAttempts; i++) {
    try {
      const response = await fetch(playlistUrl, { method: 'HEAD' });
      if (response.ok) {
        console.log(`✅ Плейлист готов после ${i + 1} попыток (${(i + 1) * 500}ms)`);
        return true;
      } else {
        console.log(`⚠️ Плейлист еще не готов, статус: ${response.status}`);
      }
    } catch (e) {
      console.log(`⏳ Попытка ${i + 1}/${maxAttempts}: плейлист не доступен, ошибка: ${e.message}`);
    }
    
    if (i % 10 === 0) {
      const seconds = ((i + 1) * 0.5).toFixed(0);
      showPlayerLoading(`Ожидание плейлиста... ${seconds}с`, AppState.previewTime);
    }
    
    await new Promise(r => setTimeout(r, 500));
  }
  
  console.error(`❌ Плейлист не появился после ${maxAttempts} попыток (${maxAttempts * 0.5} секунд)`);
  return false;
}

function reloadHlsPlaylist(playlistUrl) {
  return new Promise((resolve, reject) => {
    if (!AppState.hls || !Hls.isSupported()) {
      reject(new Error('HLS не инициализирован'));
      return;
    }
    
    console.log('🔄 Перезагрузка плейлиста:', playlistUrl);
    
    let manifestParsed = false;
    let loadError = null;
    
    const onManifestParsed = () => {
      manifestParsed = true;
      AppState.hls.off(Hls.Events.MANIFEST_PARSED, onManifestParsed);
      AppState.hls.off(Hls.Events.ERROR, onError);
      console.log('✅ Новый плейлист загружен');
      resolve();
    };
    
    const onError = (event, data) => {
      console.error('HLS ошибка при загрузке:', data);
      if (data.fatal && !manifestParsed) {
        loadError = new Error(data.details || 'Ошибка загрузки плейлиста');
        AppState.hls.off(Hls.Events.MANIFEST_PARSED, onManifestParsed);
        AppState.hls.off(Hls.Events.ERROR, onError);
        reject(loadError);
      }
    };
    
    AppState.hls.on(Hls.Events.MANIFEST_PARSED, onManifestParsed);
    AppState.hls.on(Hls.Events.ERROR, onError);
    
    try {
      AppState.hls.loadSource(playlistUrl);
    } catch (e) {
      reject(e);
    }
    
    setTimeout(() => {
      if (!manifestParsed && !loadError) {
        AppState.hls.off(Hls.Events.MANIFEST_PARSED, onManifestParsed);
        AppState.hls.off(Hls.Events.ERROR, onError);
        reject(new Error('Таймаут загрузки плейлиста'));
      }
    }, 15000);
  });
}

// НОВАЯ ФУНКЦИЯ: Сохранение таймкода на сервер
async function saveTimecodeToServer() {
  if (!currentTimecodeData.hash || !currentTimecodeData.fileId) return;
  
  // Не сохраняем если таймкод 0 или близок к 0 (начало видео)
  if (currentTimecodeData.timecode < 5) return;
  
  // Не сохраняем если таймкод близок к концу (меньше 10 секунд до конца)
  if (currentTimecodeData.duration > 0 && 
      currentTimecodeData.timecode > currentTimecodeData.duration - 10) return;
  
  try {
    const response = await fetch(`${SERVER_URL}/api/timecode/save`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        hash: currentTimecodeData.hash,
        fileId: currentTimecodeData.fileId,
        timecode: currentTimecodeData.timecode,
        duration: currentTimecodeData.duration
      })
    });
    
    if (response.ok) {
      console.log(`💾 Таймкод сохранен: ${formatTime(currentTimecodeData.timecode)}`);
    }
  } catch (error) {
    console.error('Ошибка сохранения таймкода:', error);
  }
}

// НОВАЯ ФУНКЦИЯ: Загрузка таймкода с сервера
async function loadTimecodeFromServer(hash, fileId) {
  if (!hash || !fileId) return 0;
  
  try {
    const response = await fetch(`${SERVER_URL}/api/timecode/get?hash=${hash}&fileId=${fileId}`);
    if (response.ok) {
      const data = await response.json();
      if (data.success && data.timecode > 0) {
        console.log(`⏱️ Загружен сохраненный таймкод: ${formatTime(data.timecode)}`);
        return data.timecode;
      }
    }
  } catch (error) {
    console.error('Ошибка загрузки таймкода:', error);
  }
  return 0;
}

// НОВАЯ ФУНКЦИЯ: Очистка данных таймкода
function clearTimecodeData() {
  currentTimecodeData = {
    hash: null,
    fileId: null,
    timecode: 0,
    duration: 0
  };
}

// НОВАЯ ФУНКЦИЯ: Запуск интервала сохранения таймкода
function startTimecodeSaving() {
  if (timecodeSaveInterval) {
    clearInterval(timecodeSaveInterval);
  }
  
  // Сохраняем каждые 10 секунд
  timecodeSaveInterval = setInterval(() => {
    saveTimecodeToServer();
  }, 10000);
}

// НОВАЯ ФУНКЦИЯ: Остановка интервала сохранения таймкода
function stopTimecodeSaving() {
  if (timecodeSaveInterval) {
    clearInterval(timecodeSaveInterval);
    timecodeSaveInterval = null;
  }
}

// Обновленная функция перемотки с блокировкой интерфейса
async function seekStream(absoluteSeekTime, source = 'user') {
  if (!AppState.currentStreamId || !AppState.videoUrl) {
    console.warn('⚠️ Нет активного потока для перемотки');
    return false;
  }
  
  const videoPlayer = document.getElementById('video-player');
  const totalDuration = AppState.originalDuration || AppState.expectedDuration || 0;
  
  if (absoluteSeekTime < 0) absoluteSeekTime = 0;
  if (totalDuration > 0 && absoluteSeekTime >= totalDuration - 1) {
    console.log('⚠️ Попытка перемотки за конец видео');
    return false;
  }
  
  AppState.seekQueue.push(absoluteSeekTime);
  
  if (AppState.isSeeking) {
    console.log(`⏳ В очереди: ${formatTime(absoluteSeekTime)}`);
    return false;
  }
  
  if (source === 'slider' && AppState.seekTimeout) {
    clearTimeout(AppState.seekTimeout);
  }
  
  return new Promise((resolve) => {
    const executeSeek = async () => {
      const targetTime = AppState.seekQueue[AppState.seekQueue.length - 1];
      AppState.seekQueue = [];
      
      if (targetTime === undefined) {
        hidePlayerLoading();
        resolve(false);
        return;
      }
      
      const wasPlaying = !videoPlayer.paused;
      
      // Сначала закрываем панель серий если открыта
      const episodesPanel = document.getElementById('episodes-panel');
      const episodesBtn = document.getElementById('episodes-btn');
      if (episodesPanel && !episodesPanel.classList.contains('hidden')) {
        episodesPanel.classList.add('hidden');
        episodesBtn.classList.remove('active');
      }
      
      // Показываем оверлей загрузки и блокируем интерфейс
      document.getElementById('playback-overlay').classList.add('active');
      document.querySelector('.playback-text').textContent = `Перемотка на ${formatTime(targetTime)}...`;
      
      // Блокируем кнопки управления
      const controlBtns = document.querySelectorAll('.control-btn');
      controlBtns.forEach(btn => {
        btn.style.pointerEvents = 'none';
        btn.style.opacity = '0.5';
      });
      
      if (wasPlaying) {
        videoPlayer.pause();
        updatePlayPauseButton();
      }
      
      AppState.isSeeking = true;
      
      console.log(`🔍 SEEK: ${formatTime(targetTime)}`);
      
      try {
        const seekResponse = await fetch(`${SERVER_URL}/hls/stream/seek`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ 
            streamId: AppState.currentStreamId, 
            seekTime: targetTime 
          })
        });
        
        if (!seekResponse.ok) {
          throw new Error(`HTTP ${seekResponse.status}`);
        }
        
        const seekData = await seekResponse.json();
        
        if (!seekData.success) {
          throw new Error(seekData.error || 'Ошибка перемотки');
        }
        
        console.log('✅ Ответ сервера:', seekData);
        
        AppState.expectedDuration = seekData.duration;
        AppState.originalDuration = seekData.originalDuration;
        AppState.seekOffset = seekData.seekOffset;
        AppState.currentStreamId = seekData.streamId;
        AppState.lastSuccessfulSeek = targetTime;
        
        videoPlayer.dataset.expectedDuration = AppState.expectedDuration;
        videoPlayer.dataset.originalDuration = AppState.originalDuration;
        videoPlayer.dataset.seekOffset = AppState.seekOffset;
        
        document.querySelector('.playback-text').textContent = 'Загрузка потока...';
        
        const playlistReady = await checkPlaylistExists(seekData.playlistUrl, 60);
        
        if (!playlistReady) {
          throw new Error('Таймаут ожидания плейлиста');
        }
        
        document.querySelector('.playback-text').textContent = 'Загрузка видео...';
        
        await reloadHlsPlaylist(seekData.playlistUrl);
        
        const onMetaData = () => {
          console.log(`📦 Метаданные загружены`);
          videoPlayer.currentTime = 0;
          
          if (wasPlaying) {
            videoPlayer.play().catch(err => {
              console.log('🔇 Автоплей после перемотки заблокирован');
              videoPlayer.muted = true;
              videoPlayer.play().catch(() => {});
              updateMuteButton();
            });
          }
          
          forceUpdateDuration(AppState.expectedDuration, AppState.originalDuration, AppState.seekOffset);
          
          // Скрываем оверлей и разблокируем интерфейс
          document.getElementById('playback-overlay').classList.remove('active');
          document.querySelector('.playback-text').textContent = 'Воспроизведение...';
          
          controlBtns.forEach(btn => {
            btn.style.pointerEvents = 'auto';
            btn.style.opacity = '1';
          });
          
          hidePlayerLoading();
          
          videoPlayer.removeEventListener('loadedmetadata', onMetaData);
        };
        
        videoPlayer.addEventListener('loadedmetadata', onMetaData, { once: true });
        
        setTimeout(() => {
          if (document.getElementById('loading-player-overlay').classList.contains('active')) {
            console.log('⚠️ Таймаут загрузки метаданных');
            hidePlayerLoading();
            if (wasPlaying) {
              videoPlayer.play().catch(() => {});
            }
          }
        }, 10000);
        
        resolve(true);
        
      } catch (error) {
        console.error('❌ Ошибка перемотки:', error);
        
        document.querySelector('.playback-text').textContent = 'Ошибка перемотки!';
        
        setTimeout(() => {
          // Скрываем оверлей и разблокируем интерфейс
          document.getElementById('playback-overlay').classList.remove('active');
          document.querySelector('.playback-text').textContent = 'Воспроизведение...';
          
          controlBtns.forEach(btn => {
            btn.style.pointerEvents = 'auto';
            btn.style.opacity = '1';
          });
        }, 2000);
        
        if (wasPlaying) {
          setTimeout(() => {
            videoPlayer.play().catch(() => {});
          }, 1000);
        }
        
        if (error.message.includes('не найден') || error.message.includes('404') || error.message.includes('Таймаут')) {
          console.log('🔄 Пробуем создать поток заново...');
          await startHLSPlayback(AppState.videoUrl, targetTime, false);
        }
        
        resolve(false);
      } finally {
        AppState.isSeeking = false;
      }
    };
    
    if (source === 'slider') {
      if (AppState.seekTimeout) clearTimeout(AppState.seekTimeout);
      AppState.seekTimeout = setTimeout(executeSeek, 300);
    } else {
      executeSeek();
    }
  });
}

// Функция для загрузки информации о сериях
async function loadEpisodesInfo(hash, currentFileId = null) {
  console.log('🔍 Загрузка информации о сериях для hash:', hash, 'fileId:', currentFileId);
  
  if (!hash || !AppState.currentTorrserverUrl) {
    console.log('❌ Нет hash или URL сервера');
    return;
  }
  
  try {
    // Ищем торрент в текущем списке
    let torrent = AppState.torrents.find(t => t.hash && t.hash.toLowerCase() === hash.toLowerCase());
    
    console.log('📦 Найден торрент:', torrent ? torrent.title : 'не найден');
    
    if (!torrent) {
      console.log('⚠️ Торрент не найден в списке, пробуем обновить список');
      await refreshTorrentsList();
      // Пробуем найти снова после обновления
      torrent = AppState.torrents.find(t => t.hash && t.hash.toLowerCase() === hash.toLowerCase());
      if (!torrent) {
        console.log('❌ Торрент всё ещё не найден');
        return;
      }
    }
    
    let files = [];
    
    // Получаем список файлов из разных источников
    if (torrent.file_stats && Array.isArray(torrent.file_stats)) {
      console.log('📁 Используем file_stats, найдено файлов:', torrent.file_stats.length);
      files = torrent.file_stats;
    } else if (torrent.data) {
      try {
        const data = JSON.parse(torrent.data);
        if (data.TorrServer && data.TorrServer.Files) {
          console.log('📁 Используем data.TorrServer.Files, найдено файлов:', data.TorrServer.Files.length);
          files = data.TorrServer.Files;
        }
      } catch (e) {
        console.error('Ошибка парсинга data:', e);
      }
    }
    
    // Фильтруем только видеофайлы
    const videoFiles = files.filter(file => {
      const name = file.path.toLowerCase();
      return name.endsWith('.mp4') || name.endsWith('.mkv') || name.endsWith('.avi') || 
             name.endsWith('.mov') || name.endsWith('.webm') || name.endsWith('.m4v');
    });
    
    console.log('🎬 Видеофайлов найдено:', videoFiles.length);
    
    if (videoFiles.length > 0) {
      currentEpisodeFiles = videoFiles;
      currentTorrentHash = hash;
      
      // Определяем текущий индекс по переданному fileId или URL
      if (currentFileId) {
        // Если передан конкретный fileId, используем его
        currentEpisodeIndex = videoFiles.findIndex(f => f.id == currentFileId);
        console.log('📍 Текущая серия по fileId:', currentEpisodeIndex + 1);
      } else if (AppState.videoUrl) {
        // Иначе пытаемся определить по URL
        const match = AppState.videoUrl.match(/\/(\d+)$/);
        if (match && match[1]) {
          currentEpisodeIndex = videoFiles.findIndex(f => f.id == match[1]);
          console.log('📍 Текущая серия по URL:', currentEpisodeIndex + 1);
        }
      }
      
      // Если индекс не найден, используем первую серию
      if (currentEpisodeIndex === -1 || currentEpisodeIndex === undefined) {
        currentEpisodeIndex = 0;
        console.log('📍 Индекс не найден, используем первую серию');
      }
      
      renderEpisodesList();
      
      // Показываем кнопку серий и обновляем кнопки переключения
      const episodesBtn = document.getElementById('episodes-btn');
      if (episodesBtn) {
        episodesBtn.style.display = 'flex';
      }
      
      // Обновляем состояние кнопок переключения серий
      updateEpisodeButtons();
    } else {
      console.log('❌ Видеофайлы не найдены');
      // Скрываем кнопку серий если нет видеофайлов
      const episodesBtn = document.getElementById('episodes-btn');
      if (episodesBtn) {
        episodesBtn.style.display = 'none';
      }
      // Скрываем кнопки переключения
      updateEpisodeButtons();
    }
  } catch (error) {
    console.error('Ошибка загрузки серий:', error);
  }
}

// Функция для отрисовки списка серий
function renderEpisodesList() {
  const episodesList = document.getElementById('episodes-list');
  if (!episodesList) return;
  
  if (currentEpisodeFiles.length === 0) {
    episodesList.innerHTML = '<div class="search-result-empty">Нет доступных серий</div>';
    return;
  }
  
  let html = '';
  
  // Добавляем информацию о текущей серии
  html += `
    <div class="current-episode-info">
      <span class="current-episode-badge">Текущая</span>
      <span>Серия ${currentEpisodeIndex + 1} из ${currentEpisodeFiles.length}</span>
    </div>
  `;
  
  currentEpisodeFiles.forEach((file, index) => {
    const fileName = file.path.split('/').pop() || `Серия ${index + 1}`;
    const isActive = index === currentEpisodeIndex;
    const fileSize = formatBytes(file.length);
    
    // Пытаемся извлечь номер серии из названия
    let episodeNumber = index + 1;
    const episodeMatch = fileName.match(/[eE](\d+)|(\d+)[\s._-]*[серия]/);
    if (episodeMatch) {
      episodeNumber = episodeMatch[1] || episodeMatch[2];
    }
    
    html += `
      <div class="episode-item ${isActive ? 'active' : ''}" data-index="${index}" data-file-id="${file.id}">
        <div class="episode-number">${episodeNumber}</div>
        <div class="episode-info">
          <div class="episode-title">${escapeHtml(fileName.substring(0, 40))}${fileName.length > 40 ? '...' : ''}</div>
          <div class="episode-duration">${fileSize}</div>
        </div>
        <button class="episode-play" title="Воспроизвести">▶</button>
      </div>
    `;
  });
  
  episodesList.innerHTML = html;
  
  // Добавляем обработчики
  episodesList.querySelectorAll('.episode-item').forEach(item => {
    const index = parseInt(item.dataset.index);
    const fileId = item.dataset.fileId;
    
    // Клик по элементу (переключение серии)
    item.addEventListener('click', (e) => {
      // Игнорируем клик по кнопке play
      if (e.target.classList.contains('episode-play')) return;
      switchToEpisode(index, fileId);
    });
    
    // Клик по кнопке play
    item.querySelector('.episode-play').addEventListener('click', (e) => {
      e.stopPropagation();
      switchToEpisode(index, fileId);
    });
  });
}

// Функция переключения на другую серию
async function switchToEpisode(index, fileId) {
  console.log(`🔄 Переключение на серию ${index + 1}, fileId: ${fileId}`);
  console.log('Текущий hash:', currentTorrentHash);
  
  if (!currentTorrentHash || !AppState.currentTorrserverUrl) {
    console.error('❌ Нет hash или URL сервера');
    return;
  }
  
  // Не переключаемся на текущую серию
  if (index === currentEpisodeIndex) {
    console.log('⚠️ Это уже текущая серия');
    toggleEpisodesPanel();
    return;
  }
  
  // Сохраняем таймкод перед переключением
  await saveTimecodeToServer();
  
  // Сначала закрываем панель серий
  const episodesPanel = document.getElementById('episodes-panel');
  const episodesBtn = document.getElementById('episodes-btn');
  if (episodesPanel) {
    episodesPanel.classList.add('hidden');
    episodesBtn.classList.remove('active');
  }
  
  // Показываем оверлей загрузки и блокируем интерфейс
  document.getElementById('playback-overlay').classList.add('active');
  document.querySelector('.playback-text').textContent = `Переключение на серию ${index + 1}...`;
  
  // Блокируем кнопки управления
  const controlBtns = document.querySelectorAll('.control-btn');
  controlBtns.forEach(btn => {
    btn.style.pointerEvents = 'none';
    btn.style.opacity = '0.5';
  });
  
  try {
    const playUrl = `${AppState.currentTorrserverUrl}/play/${currentTorrentHash}/${fileId}`;
    
    // Обновляем текущий индекс
    currentEpisodeIndex = index;
    console.log('✅ Новый индекс серии:', currentEpisodeIndex);
    
    // Обновляем URL в AppState
    AppState.videoUrl = playUrl;
    
    // Останавливаем текущий HLS поток
    if (AppState.currentStreamId) {
      await fetch(`${SERVER_URL}/hls/stop/${AppState.currentStreamId}`, { method: 'POST' });
      AppState.currentStreamId = null;
    }
    
    destroyHls();
    
    // Запускаем новый поток
    await startHLSPlayback(playUrl, null, lastPlaybackFromSearch);
    // Обновляем название для новой серии
    const fileName = await getFileNameByHash(currentTorrentHash, fileId);
    if (fileName && AppState.currentDetailItem) {
      updatePlayerTitle(`${AppState.currentDetailItem.title} - ${fileName}`);
    }
    
    // Обновляем список серий
    renderEpisodesList();
    
    // Обновляем состояние кнопок переключения
    updateEpisodeButtons();
    
  } catch (error) {
    console.error('❌ Ошибка переключения серии:', error);
    alert('Ошибка при переключении серии');
  } finally {
    // Скрываем оверлей и разблокируем интерфейс
    document.getElementById('playback-overlay').classList.remove('active');
    document.querySelector('.playback-text').textContent = 'Воспроизведение...';
    
    // Разблокируем кнопки управления
    controlBtns.forEach(btn => {
      btn.style.pointerEvents = 'auto';
      btn.style.opacity = '1';
    });
    
    hidePlayerLoading();
  }
}

// Функция для открытия/закрытия панели серий
function toggleEpisodesPanel() {
  const panel = document.getElementById('episodes-panel');
  const btn = document.getElementById('episodes-btn');
  
  if (!panel || !btn) return;
  
  if (panel.classList.contains('hidden')) {
    // Загружаем информацию о сериях перед открытием
    if (AppState.currentDetailItem) {
      loadEpisodesInfo(AppState.currentDetailItem.hash);
    }
    panel.classList.remove('hidden');
    btn.classList.add('active');
  } else {
    panel.classList.add('hidden');
    btn.classList.remove('active');
  }
}

// Настройка обработчиков для кнопки серий
function setupEpisodesButton() {
  console.log('🔄 Настройка кнопки серий...');
  
  const episodesBtn = document.getElementById('episodes-btn');
  const closeEpisodesBtn = document.getElementById('close-episodes');
  const episodesPanel = document.getElementById('episodes-panel');
  
  console.log('📊 Элементы:', { 
    episodesBtn: !!episodesBtn, 
    closeEpisodesBtn: !!closeEpisodesBtn, 
    episodesPanel: !!episodesPanel 
  });
  
  if (!episodesBtn || !closeEpisodesBtn || !episodesPanel) {
    console.error('❌ Не найдены элементы для кнопки серий');
    return;
  }
  
  episodesBtn.addEventListener('click', (e) => {
    console.log('👆 Нажата кнопка серий');
    e.stopPropagation();
    toggleEpisodesPanel();
    resetMouseIdleTimer();
  });
  
  closeEpisodesBtn.addEventListener('click', () => {
    console.log('👆 Нажата кнопка закрытия');
    episodesPanel.classList.add('hidden');
    episodesBtn.classList.remove('active');
    resetMouseIdleTimer();
  });
  
  // Закрытие панели при клике вне её
  document.addEventListener('click', (e) => {
    if (!episodesPanel.contains(e.target) && !episodesBtn.contains(e.target)) {
      episodesPanel.classList.add('hidden');
      episodesBtn.classList.remove('active');
    }
    resetMouseIdleTimer();
  });
  
  console.log('✅ Кнопка серий настроена');
}

// Обновленная функция startHLSPlayback с параметром fromSearch и episodeIndex
async function startHLSPlayback(originalUrl, initialSeek = null, fromSearch = false, episodeIndex = null, audioTrack = null) {
  if (!originalUrl || !originalUrl.trim()) {
    alert('Ошибка: URL не указан');
    return false;
  }
  
  console.log('🎬 Запуск HLS для URL:', originalUrl);
  console.log('🔍 Из поиска:', fromSearch);
  console.log('📺 Индекс серии:', episodeIndex);
  console.log('🎵 Аудиодорожка:', audioTrack);
  
  // Устанавливаем флаг, откуда было начато воспроизведение
  lastPlaybackFromSearch = fromSearch;
  
  // Парсим URL для получения hash и fileId
  const match = originalUrl.match(/\/play\/([a-fA-F0-9]+)\/(\d+)/);
  if (match) {
    currentTimecodeData.hash = match[1];
    currentTimecodeData.fileId = match[2];
    currentTimecodeData.timecode = 0;
    
    // Загружаем информацию о файле (аудиодорожки)
    const fileInfo = await loadFileInfo(currentTimecodeData.hash, currentTimecodeData.fileId);
    if (fileInfo && fileInfo.audio) {
      currentAudioTracks = fileInfo.audio;
      // Если передана конкретная аудиодорожка, используем её, иначе первую
      currentAudioTrack = audioTrack !== null ? audioTrack : 0;
      console.log('🎵 Загружено аудиодорожек:', currentAudioTracks.length);
    }
      // Загружаем предпочтение аудиодорожки
    const savedAudioTrack = await loadAudioPreference(currentTimecodeData.hash, currentTimecodeData.fileId);
      
    // Если есть сохраненное предпочтение, используем его, иначе первую дорожку
    if (savedAudioTrack !== null && savedAudioTrack < currentAudioTracks.length) {
      currentAudioTrack = savedAudioTrack;
      // Если переданная audioTrack отличается от сохраненной, обновляем её
      if (audioTrack !== savedAudioTrack) {
        audioTrack = savedAudioTrack;
      }
      console.log(`🎵 Используем сохраненное предпочтение: дорожка ${currentAudioTrack}`);
    } else {
      currentAudioTrack = audioTrack !== null ? audioTrack : 0;
    }
      
    console.log('🎵 Загружено аудиодорожек:', currentAudioTracks.length);
    
    // Загружаем сохраненный таймкод
    const savedTimecode = await loadTimecodeFromServer(currentTimecodeData.hash, currentTimecodeData.fileId);
    if (savedTimecode > 0 && !initialSeek) {
      initialSeek = savedTimecode;
      console.log(`⏱️ Будем использовать сохраненный таймкод: ${formatTime(savedTimecode)}`);
    }
    
    // Получаем и отображаем название файла
    const fileName = await getFileNameByHash(currentTimecodeData.hash, currentTimecodeData.fileId);
    if (fileName) {
      if (AppState.currentDetailItem && AppState.currentDetailItem.title) {
        updatePlayerTitle(`${AppState.currentDetailItem.title} - ${fileName}`);
      } else {
        updatePlayerTitle(fileName);
      }
    } else if (AppState.currentDetailItem && AppState.currentDetailItem.title) {
      updatePlayerTitle(AppState.currentDetailItem.title);
    }
  }
  
  // Если есть текущий торрент, загружаем информацию о сериях
  if (AppState.currentDetailItem) {
    console.log('📂 Загружаем информацию о сериях для:', AppState.currentDetailItem.title);
    
    const currentFileId = episodeIndex !== null && currentEpisodeFiles[episodeIndex] 
      ? currentEpisodeFiles[episodeIndex].id 
      : (match ? match[2] : null);
    
    setTimeout(() => {
      loadEpisodesInfo(AppState.currentDetailItem.hash, currentFileId);
    }, 1000);
  }
  
  try {
    const seekParam = initialSeek && initialSeek > 0 ? `&start=${initialSeek.toFixed(2)}` : '';
    const audioParam = audioTrack !== null ? `&audio=${audioTrack}` : '';
    const response = await fetch(`${SERVER_URL}/hls/stream?url=${encodeURIComponent(originalUrl)}${seekParam}${audioParam}`);
    
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }
    
    const data = await response.json();
    
    if (!data.success) throw new Error(data.error || 'Ошибка создания потока');
    
    console.log('📦 Данные потока:', data);
    console.log('👤 Client ID:', data.clientId);
    console.log('🎵 Используемая аудиодорожка:', data.audioTrack);
    
    AppState.currentStreamId = data.streamId;
    AppState.videoUrl = originalUrl;
    
    AppState.expectedDuration = data.duration;
    AppState.originalDuration = data.originalDuration || data.duration;
    AppState.seekOffset = data.seekOffset || initialSeek || 0;
    AppState.lastSuccessfulSeek = AppState.seekOffset;
    
    console.log(`📊 Длительность: полная=${formatTime(AppState.originalDuration)}, offset=${AppState.seekOffset.toFixed(2)}s`);
    
    AppState.currentScreen = 'player';
    
    // Скрываем все другие экраны
    document.getElementById('config-screen').style.display = 'none';
    document.getElementById('torrserver-section').style.display = 'none';
    document.getElementById('detail-view').style.display = 'none';
    document.getElementById('player-screen').style.display = 'block';
    
    // 👇 ВАЖНО: СБРАСЫВАЕМ ФОКУС ПЕРЕД ЗАПУСКОМ ПЛЕЕРА
    // Убираем фокус со всех элементов
    document.querySelectorAll('.focused').forEach(el => {
      el.classList.remove('focused');
    });
    
    // Скрываем элементы управления (они должны быть скрыты по умолчанию)
    const controlsContainer = document.getElementById('controls-container');
    if (controlsContainer) {
      controlsContainer.classList.add('idle-hidden');
    }
    
    // Сбрасываем индекс фокуса в глобальной переменной
    if (typeof currentFocusIndex !== 'undefined') {
      currentFocusIndex = 0;
    }
    
    // Обновляем список фокусируемых элементов (он будет пустым, т.к. элементы скрыты)
    if (typeof updateFocusableElements === 'function') {
      updateFocusableElements();
    }
    
    destroyHls();
    
    const videoPlayer = document.getElementById('video-player');
    
    if (Hls.isSupported()) {
      AppState.hls = new Hls({
        maxBufferSize: 100 * 1024 * 1024,
        maxBufferLength: 60,
        liveSyncDuration: 30,
        startPosition: 0,
        fragLoadPolicy: {
          default: {
            maxTimeToFirstByteMs: 15000,
            maxLoadTimeMs: 30000
          }
        }
      });
      
      AppState.hls.loadSource(data.playlistUrl);
      AppState.hls.attachMedia(videoPlayer);
      
      AppState.hls.on(Hls.Events.MANIFEST_PARSED, () => {
        console.log('📜 Манифест распарсен');
        
        forceUpdateDuration(AppState.expectedDuration, AppState.originalDuration, AppState.seekOffset);
        videoPlayer.currentTime = 0;
        
        if (!document.getElementById('playback-overlay').classList.contains('active')) {
          videoPlayer.play().catch((err) => {
            console.log('🔇 Автоплей заблокирован');
            videoPlayer.muted = true;
            videoPlayer.play().catch(() => {});
            updateMuteButton();
          });
        }
        
        AppState.isPlaying = true;
        startTimecodeSaving();
        resetMouseIdleTimer();
      });
      
      AppState.hls.on(Hls.Events.ERROR, (event, data) => {
        console.error('❌ HLS ошибка:', data);
        if (data.fatal) {
          showPlayerLoading('Перемотка!');
          setTimeout(hidePlayerLoading, 5000);
        }
      });
      
    } else if (videoPlayer.canPlayType('application/vnd.apple.mpegurl')) {
      videoPlayer.src = data.playlistUrl;
      videoPlayer.addEventListener('loadedmetadata', () => {
        forceUpdateDuration(AppState.expectedDuration, AppState.originalDuration, AppState.seekOffset);
        videoPlayer.currentTime = 0;
        
        if (!document.getElementById('playback-overlay').classList.contains('active')) {
          videoPlayer.play().catch((err) => {
            videoPlayer.muted = true;
            videoPlayer.play().catch(() => {});
            updateMuteButton();
          });
        }
        
        startTimecodeSaving();
        resetMouseIdleTimer();
      }, { once: true });
      AppState.isPlaying = true;
    } else {
      throw new Error('Ваш браузер не поддерживает HLS');
    }
    
    const playerHint = document.getElementById('player-hint');
    playerHint.style.opacity = '1';
    if (AppState.hintTimeout) clearTimeout(AppState.hintTimeout);
    AppState.hintTimeout = setTimeout(() => { playerHint.style.opacity = '0'; }, 4000);
    
    return true;
  } catch (error) {
    console.error('❌ Ошибка:', error);
    alert('Ошибка воспроизведения: ' + error.message);
    return false;
  }
}

// Обновленная функция выхода из плеера
function showDetailView() {
  // Сохраняем таймкод перед выходом
  saveTimecodeToServer().then(() => {
    // Останавливаем интервал сохранения
    stopTimecodeSaving();
    
    // После сохранения таймкода, обновляем прогресс в текущей карточке
    if (AppState.currentDetailItem) {
      console.log('🔄 Обновляем прогресс в текущей карточке:', AppState.currentDetailItem.title);
      
      // Обновляем прогресс в детальном просмотре
      updateDetailProgress(AppState.currentDetailItem);
    }
  });
  
  // Сбрасываем информацию о сериях
  currentEpisodeFiles = [];
  currentEpisodeIndex = 0;
  currentTorrentHash = null;

  // Скрываем название
  updatePlayerTitle(null);
  
  // Очищаем данные таймкода
  clearTimecodeData();
  
  // Скрываем панель серий если открыта
  const episodesPanel = document.getElementById('episodes-panel');
  const episodesBtn = document.getElementById('episodes-btn');
  if (episodesPanel) {
    episodesPanel.classList.add('hidden');
    episodesBtn.classList.remove('active');
  }
  
  // Скрываем кнопки
  if (episodesBtn) {
    episodesBtn.style.display = 'none';
  }
  
  // Скрываем кнопки переключения серий
  const prevBtn = document.getElementById('prev-episode-btn');
  const nextBtn = document.getElementById('next-episode-btn');
  if (prevBtn) prevBtn.style.display = 'none';
  if (nextBtn) nextBtn.style.display = 'none';
  
  AppState.currentScreen = 'detail';
  const videoPlayer = document.getElementById('video-player');
  videoPlayer.pause();
  videoPlayer.removeAttribute('src');
  videoPlayer.load();
  destroyHls();
  hidePlayerLoading();
  
  if (AppState.currentStreamId) {
    fetch(`${SERVER_URL}/hls/stop/${AppState.currentStreamId}`, { method: 'POST' }).catch(() => {});
    AppState.currentStreamId = null;
  }
  
  // Скрываем плеер
  document.getElementById('player-screen').style.display = 'none';
  
  // Показываем секцию торрентов
  document.getElementById('config-screen').style.display = 'none';
  document.getElementById('torrserver-section').style.display = 'block';
  
  setTimeout(() => {
    if (typeof updateFocusableElements === 'function' && typeof setFocus === 'function') {
      updateFocusableElements();
      
      // Пробуем восстановить фокус на последнем выбранном торренте
      if (lastSelectedTorrentHash) {
        const index = AppState.torrents.findIndex(t => t.hash === lastSelectedTorrentHash);
        if (index !== -1) {
          setFocus(index);
        } else {
          setFocus(Math.min(lastSelectedTorrentIndex, focusableElements.length - 1));
        }
      } else {
        setFocus(0);
      }
    }
  }, 500);
  
  // Обновляем список торрентов в фоне (для обновления карточек в сетке)
  refreshTorrentsList().then(() => {
    console.log('🔄 Список торрентов обновлен после выхода из плеера');
    
    // Очищаем кэш прогресса для текущего торрента
    if (AppState.currentDetailItem && AppState.currentDetailItem.hash) {
      const cacheKey = AppState.currentDetailItem.hash;
      if (progressCache.has(cacheKey)) {
        progressCache.delete(cacheKey);
        console.log('🗑️ Кэш прогресса очищен для', cacheKey);
      }
    }
  }).catch(error => {
    console.error('❌ Ошибка обновления списка:', error);
  });
  
  // Открываем карточку только если воспроизведение было из поиска
  if (lastPlaybackFromSearch && lastAddedTorrentHash) {
    console.log('📂 Открываем карточку торрента из поиска:', lastAddedTorrentHash);
    
    // Даем небольшую задержку для обновления списка
    setTimeout(() => {
      const found = showDetailByHash(lastAddedTorrentHash);
      if (!found) {
        console.log('⚠️ Торрент не найден по hash, пробуем обновить список еще раз');
        // Если не нашли, обновляем список и пробуем снова
        refreshTorrentsList().then(() => {
          showDetailByHash(lastAddedTorrentHash);
        });
      }
    }, 500);
    
    // Сбрасываем флаг после использования
    lastPlaybackFromSearch = false;
  } else {
    console.log('📂 Возврат к исходной карточке (не из поиска)');
    // Если не из поиска, возвращаемся в ту карточку, откуда было воспроизведение
    if (AppState.currentDetailItem) {
      // Показываем детальный просмотр с текущим торрентом
      const detailView = document.getElementById('detail-view');
      detailView.style.display = 'block';
      
      // Обновляем прогресс в карточке (на случай, если он изменился)
      updateDetailProgress(AppState.currentDetailItem);
    } else {
      // Если по какой-то причине нет текущего торрента, просто скрываем детальный просмотр
      document.getElementById('detail-view').style.display = 'none';
    }
  }
}

// НОВАЯ ФУНКЦИЯ: Обновление прогресса в детальном просмотре
async function updateDetailProgress(torrent) {
  if (!torrent || !torrent.hash) return;
  
  console.log('🔄 Обновление прогресса для:', torrent.title);
  
  // Очищаем кэш для этого торрента
  const cacheKey = torrent.hash;
  if (progressCache.has(cacheKey)) {
    progressCache.delete(cacheKey);
  }
  
  // Удаляем ВСЕ старые блоки прогресса (не только с id='detail-progress')
  const oldProgresses = document.querySelectorAll('#detail-progress, .detail-progress');
  oldProgresses.forEach(el => {
    console.log('🗑️ Удаляем старый блок прогресса');
    el.remove();
  });
  
  // Загружаем новый прогресс
  const progress = await loadProgressForTorrent(torrent);
  
  if (!progress) {
    console.log('📭 Нет прогресса для отображения');
    return;
  }
  
  const detailHeader = document.querySelector('.detail-header');
  if (!detailHeader) return;
  
  const progressDiv = document.createElement('div');
  progressDiv.id = 'detail-progress';
  progressDiv.className = 'detail-progress';
  progressDiv.dataset.hash = torrent.hash;
  
  const timeStr = formatTime(progress.timecode);
  const totalStr = progress.duration ? formatTime(progress.duration) : '??:??';
  
  if (progress.isSeries) {
    const episodeNum = progress.episodeIndex + 1;
    progressDiv.innerHTML = `
      <div class="detail-progress-content">
        <div class="detail-progress-info">
          <span class="detail-progress-label">Продолжить просмотр:</span>
          <span class="detail-progress-episode">📺 Серия ${episodeNum}</span>
          <span class="detail-progress-time">⏱️ ${timeStr} / ${totalStr}</span>
        </div>
        <button class="detail-progress-btn" data-hash="${progress.hash}" data-file-id="${progress.fileId}" data-timecode="${progress.timecode}" data-episode-index="${progress.episodeIndex}">
          ▶ Продолжить с ${timeStr}
        </button>
      </div>
    `;
  } else {
    progressDiv.innerHTML = `
      <div class="detail-progress-content">
        <div class="detail-progress-info">
          <span class="detail-progress-label">Продолжить просмотр:</span>
          <span class="detail-progress-time">⏱️ ${timeStr} / ${totalStr}</span>
        </div>
        <button class="detail-progress-btn" data-hash="${progress.hash}" data-file-id="${progress.fileId}" data-timecode="${progress.timecode}" data-episode-index="0">
          ▶ Продолжить с ${timeStr}
        </button>
      </div>
    `;
  }
  
  const progressBtn = progressDiv.querySelector('.detail-progress-btn');
  progressBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    const hash = progress.hash;
    const fileId = progress.fileId;
    const timecode = progress.timecode;
    const episodeIndex = parseInt(progressBtn.dataset.episodeIndex || 0);
    
    const playUrl = `${AppState.currentTorrserverUrl}/play/${hash}/${fileId}`;
    
    document.getElementById('playback-overlay').classList.add('active');
    document.getElementById('detail-view').style.pointerEvents = 'none';
    
    startHLSPlayback(playUrl, timecode, false, episodeIndex).then(() => {
      document.getElementById('playback-overlay').classList.remove('active');
      document.getElementById('detail-view').style.pointerEvents = 'auto';
    }).catch(() => {
      document.getElementById('playback-overlay').classList.remove('active');
      document.getElementById('detail-view').style.pointerEvents = 'auto';
    });
  });
  
  // Убеждаемся, что вставляем только один раз
  const existingProgress = document.getElementById('detail-progress');
  if (existingProgress) {
    existingProgress.remove();
  }
  
  detailHeader.parentNode.insertBefore(progressDiv, detailHeader.nextSibling);
  console.log('✅ Прогресс обновлен в карточке');
}

// Переменные для хранения информации об аудиодорожках
let currentAudioTracks = [];
let currentAudioTrack = 0;
let currentFileInfo = null;

// НОВАЯ ФУНКЦИЯ: Загрузка информации о файле
async function loadFileInfo(hash, fileId) {
  try {
    const response = await fetch(`${SERVER_URL}/api/file/info?hash=${hash}&fileId=${fileId}`);
    if (response.ok) {
      const data = await response.json();
      return data;
    }
  } catch (error) {
    console.error('Ошибка загрузки информации о файле:', error);
  }
  return null;
}

// НОВАЯ ФУНКЦИЯ: Отображение списка аудиодорожек
function renderAudioTracks() {
  const audioList = document.getElementById('audio-list');
  if (!audioList) return;
  
  if (!currentAudioTracks || currentAudioTracks.length === 0) {
    audioList.innerHTML = '<div class="search-result-empty">Нет аудиодорожек</div>';
    return;
  }
  
  let html = '';
  
  currentAudioTracks.forEach((track, index) => {
    const isActive = index === currentAudioTrack;
    const language = track.language || 'unknown';
    const channels = track.channels ? `${track.channels} ch` : '';
    const codec = track.codec || '';
    
    html += `
      <div class="audio-item ${isActive ? 'active' : ''}" data-track-index="${index}">
        <div class="audio-icon">🔊</div>
        <div class="audio-info">
          <div class="audio-title">${escapeHtml(track.title || `Дорожка ${index + 1}`)}</div>
          <div class="audio-details">
            <span class="audio-language">${language.toUpperCase()}</span>
            ${channels ? `<span class="audio-channels">${channels}</span>` : ''}
            ${codec ? `<span class="audio-codec">${codec}</span>` : ''}
          </div>
        </div>
        <div class="audio-check">✓</div>
      </div>
    `;
  });
  
  audioList.innerHTML = html;
  
  // Добавляем обработчики
  audioList.querySelectorAll('.audio-item').forEach(item => {
    item.addEventListener('click', () => {
      const trackIndex = parseInt(item.dataset.trackIndex);
      switchAudioTrack(trackIndex);
    });
  });
}

// НОВАЯ ФУНКЦИЯ: Переключение аудиодорожки
async function switchAudioTrack(trackIndex) {
  if (trackIndex === currentAudioTrack) {
    toggleAudioPanel();
    return;
  }
  
  console.log(`🔊 Переключение на аудиодорожку ${trackIndex}`);
  
  // Сохраняем текущий таймкод
  await saveTimecodeToServer();
  
  // Сохраняем предпочтение аудиодорожки
  if (currentTimecodeData.hash && currentTimecodeData.fileId) {
    await saveAudioPreference(currentTimecodeData.hash, currentTimecodeData.fileId, trackIndex);
  }
  
  // Закрываем панель
  const audioPanel = document.getElementById('audio-panel');
  const audioBtn = document.getElementById('audio-btn');
  if (audioPanel) {
    audioPanel.classList.add('hidden');
    audioBtn.classList.remove('active');
  }
  
  // Получаем текущее время
  const videoPlayer = document.getElementById('video-player');
  const currentTime = videoPlayer.currentTime + AppState.seekOffset;
  
  // Показываем оверлей загрузки
  document.getElementById('playback-overlay').classList.add('active');
  document.querySelector('.playback-text').textContent = `Переключение аудиодорожки...`;
  
  try {
    // Формируем URL с параметром аудиодорожки
    const parsed = AppState.videoUrl.match(/\/play\/([a-fA-F0-9]+)\/(\d+)/);
    if (!parsed) return;
    
    const hash = parsed[1];
    const fileId = parsed[2];
    const playUrl = `${AppState.currentTorrserverUrl}/play/${hash}/${fileId}`;
    
    // Останавливаем текущий поток
    if (AppState.currentStreamId) {
      await fetch(`${SERVER_URL}/hls/stop/${AppState.currentStreamId}`, { method: 'POST' });
      AppState.currentStreamId = null;
    }
    
    destroyHls();
    
    // Запускаем новый поток с выбранной аудиодорожкой и текущим временем
    await startHLSPlayback(playUrl, currentTime, lastPlaybackFromSearch, currentEpisodeIndex, trackIndex);
    
    // Обновляем текущую дорожку
    currentAudioTrack = trackIndex;
    
    // Обновляем отображение
    renderAudioTracks();
    
  } catch (error) {
    console.error('❌ Ошибка переключения аудиодорожки:', error);
    alert('Ошибка при переключении аудиодорожки');
  } finally {
    document.getElementById('playback-overlay').classList.remove('active');
    document.querySelector('.playback-text').textContent = 'Воспроизведение...';
  }
}

// НОВАЯ ФУНКЦИЯ: Открытие/закрытие панели аудиодорожек
function toggleAudioPanel() {
  const panel = document.getElementById('audio-panel');
  const btn = document.getElementById('audio-btn');
  const episodesPanel = document.getElementById('episodes-panel');
  const episodesBtn = document.getElementById('episodes-btn');
  
  if (!panel || !btn) return;
  
  if (panel.classList.contains('hidden')) {
    // Закрываем панель серий если открыта
    if (episodesPanel && !episodesPanel.classList.contains('hidden')) {
      episodesPanel.classList.add('hidden');
      episodesBtn.classList.remove('active');
    }
    
    panel.classList.remove('hidden');
    btn.classList.add('active');
    renderAudioTracks();
  } else {
    panel.classList.add('hidden');
    btn.classList.remove('active');
  }
}

// НОВАЯ ФУНКЦИЯ: Настройка кнопки аудиодорожек
function setupAudioButton() {
  console.log('🔄 Настройка кнопки аудиодорожек...');
  
  const audioBtn = document.getElementById('audio-btn');
  const closeAudioBtn = document.getElementById('close-audio');
  const audioPanel = document.getElementById('audio-panel');
  
  if (!audioBtn || !closeAudioBtn || !audioPanel) {
    console.error('❌ Не найдены элементы для кнопки аудиодорожек');
    return;
  }
  
  audioBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    toggleAudioPanel();
    resetMouseIdleTimer();
  });
  
  closeAudioBtn.addEventListener('click', () => {
    audioPanel.classList.add('hidden');
    audioBtn.classList.remove('active');
    resetMouseIdleTimer();
  });
  
  // Закрытие панели при клике вне её
  document.addEventListener('click', (e) => {
    if (!audioPanel.contains(e.target) && !audioBtn.contains(e.target)) {
      audioPanel.classList.add('hidden');
      audioBtn.classList.remove('active');
    }
  });
  
  console.log('✅ Кнопка аудиодорожек настроена');
}



// НОВАЯ ФУНКЦИЯ: Сохранение предпочтения аудиодорожки
async function saveAudioPreference(hash, fileId, audioTrack) {
  try {
    const response = await fetch(`${SERVER_URL}/api/audio/pref/save`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ hash, fileId, audioTrack })
    });
    
    if (response.ok) {
      console.log(`🎵 Предпочтение аудиодорожки сохранено: ${audioTrack}`);
    }
  } catch (error) {
    console.error('Ошибка сохранения предпочтения аудиодорожки:', error);
  }
}

// НОВАЯ ФУНКЦИЯ: Загрузка предпочтения аудиодорожки
async function loadAudioPreference(hash, fileId) {
  try {
    const response = await fetch(`${SERVER_URL}/api/audio/pref/get?hash=${hash}&fileId=${fileId}`);
    if (response.ok) {
      const data = await response.json();
      if (data.success && data.audioTrack !== null) {
        console.log(`🎵 Загружено предпочтение аудиодорожки: ${data.audioTrack}`);
        return data.audioTrack;
      }
    }
  } catch (error) {
    console.error('Ошибка загрузки предпочтения аудиодорожки:', error);
  }
  return null;
}

// Делаем функции доступными глобально
window.showDetailView = showDetailView;
window.setupEpisodesButton = setupEpisodesButton;
window.nextEpisode = nextEpisode;
window.prevEpisode = prevEpisode;
