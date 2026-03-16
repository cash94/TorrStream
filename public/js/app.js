// Инициализация приложения и обработчики событий

document.addEventListener('DOMContentLoaded', () => {
  init();
});

let checkServerTimeout = null;

async function init() {
  // Получаем ссылки на DOM элементы
  const seekSlider = document.getElementById('seek-slider');
  const volumeSlider = document.getElementById('volume-slider');
  const playPauseBtn = document.getElementById('play-pause-btn');
  const muteBtn = document.getElementById('mute-btn');
  const toggleBufferBtn = document.getElementById('toggle-buffer-btn');
  const exitPlayerBtn = document.getElementById('exit-player-btn');
  const overlay = document.getElementById('player-overlay');
  const videoPlayer = document.getElementById('video-player');
  const playerHint = document.getElementById('player-hint');
  
  // Инициализация значений
  seekSlider.value = 0;
  seekSlider.max = 100;
  volumeSlider.value = 1;
  
  // Загружаем сохраненную конфигурацию клиента
  await loadClientConfig();
  
  // Настройка обработчиков событий для плеера
  
  // Слайдер перемотки
  seekSlider.addEventListener('mousedown', () => {
    AppState.isSliderDragging = true;
    AppState.suppressTimeUpdate = true;
    resetMouseIdleTimer(); // Сброс таймера при взаимодействии
  });

  seekSlider.addEventListener('touchstart', () => {
    AppState.isSliderDragging = true;
    AppState.suppressTimeUpdate = true;
    resetMouseIdleTimer(); // Сброс таймера при взаимодействии
  });

  seekSlider.addEventListener('input', (e) => {
    const newPreviewTime = parseFloat(e.target.value);
    if (isFinite(newPreviewTime)) {
      AppState.previewTime = newPreviewTime;
      document.getElementById('current-time').textContent = formatTime(AppState.previewTime);
      
      if (AppState.isSeeking || document.getElementById('loading-player-overlay').classList.contains('active')) {
        document.getElementById('loading-time').textContent = formatTime(AppState.previewTime);
      }
    }
    resetMouseIdleTimer(); // Сброс таймера при взаимодействии
  });

  seekSlider.addEventListener('change', async (e) => {
    const targetAbsoluteTime = parseFloat(e.target.value);
    
    AppState.isSliderDragging = false;
    AppState.previewTime = null;
    
    setTimeout(() => {
      AppState.suppressTimeUpdate = false;
    }, 100);
    
    if (!isFinite(targetAbsoluteTime) || targetAbsoluteTime < 0) return;
    
    console.log(`🎚️ Seek to: ${formatTime(targetAbsoluteTime)}`);
    
    if (!AppState.hls) {
      videoPlayer.currentTime = targetAbsoluteTime - AppState.seekOffset;
      updateTimeDisplay();
      resetMouseIdleTimer();
      return;
    }
    
    // Блокируем кнопки управления до завершения перемотки
    const controlBtns = document.querySelectorAll('.control-btn');
    controlBtns.forEach(btn => {
      btn.style.pointerEvents = 'none';
      btn.style.opacity = '0.5';
    });
    
    await seekStream(targetAbsoluteTime, 'slider');
    
    // Кнопки разблокируются в функции seekStream после завершения
    resetMouseIdleTimer();
  });

  seekSlider.addEventListener('mouseup', () => {
    setTimeout(() => {
      if (!AppState.isSliderDragging) return;
      AppState.isSliderDragging = false;
      AppState.previewTime = null;
      AppState.suppressTimeUpdate = false;
      updateTimeDisplay();
    }, 200);
    resetMouseIdleTimer(); // Сброс таймера при взаимодействии
  });

  seekSlider.addEventListener('touchend', () => {
    setTimeout(() => {
      if (!AppState.isSliderDragging) return;
      AppState.isSliderDragging = false;
      AppState.previewTime = null;
      AppState.suppressTimeUpdate = false;
      updateTimeDisplay();
    }, 200);
    resetMouseIdleTimer(); // Сброс таймера при взаимодействии
  });

  // Кнопки управления
  playPauseBtn.addEventListener('click', (e) => {
    if (AppState.isSeeking || document.getElementById('loading-player-overlay').classList.contains('active')) {
      e.preventDefault();
      return;
    }
    
    if (videoPlayer.paused) {
      videoPlayer.play().then(updatePlayPauseButton).catch(() => {});
    } else {
      videoPlayer.pause();
      updatePlayPauseButton();
    }
    resetMouseIdleTimer(); // Сброс таймера при клике
  });

  muteBtn.addEventListener('click', () => {
    if (AppState.isSeeking || document.getElementById('loading-player-overlay').classList.contains('active')) return;
    videoPlayer.muted = !videoPlayer.muted;
    updateMuteButton();
    resetMouseIdleTimer(); // Сброс таймера при клике
  });

  volumeSlider.addEventListener('input', (e) => {
    if (AppState.isSeeking || document.getElementById('loading-player-overlay').classList.contains('active')) return;
    const vol = parseFloat(e.target.value);
    videoPlayer.volume = vol;
    if (vol > 0 && videoPlayer.muted) {
      videoPlayer.muted = false;
      updateMuteButton();
    }
    resetMouseIdleTimer(); // Сброс таймера при взаимодействии
  });

  // Кнопка выхода из плеера
  exitPlayerBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    showDetailView();
    resetMouseIdleTimer(); // Сброс таймера при клике
  });

   // НАСТРОЙКА КНОПКИ СЕРИЙ
  setupEpisodesButton();
  
  // НАСТРОЙКА КНОПКИ АУДИОДОРОЖЕК
  setupAudioButton();

  // Кнопки переключения серий
  const prevEpisodeBtn = document.getElementById('prev-episode-btn');
  const nextEpisodeBtn = document.getElementById('next-episode-btn');
  
  if (prevEpisodeBtn) {
    prevEpisodeBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      prevEpisode();
      resetMouseIdleTimer();
    });
  }
  
  if (nextEpisodeBtn) {
    nextEpisodeBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      nextEpisode();
      resetMouseIdleTimer();
    });
  }

  // События видео
  videoPlayer.addEventListener('volumechange', () => {
    volumeSlider.value = videoPlayer.volume;
    updateMuteButton();
    resetMouseIdleTimer(); // Сброс таймера при изменении
  });

  videoPlayer.addEventListener('timeupdate', () => {
    if (AppState.isSliderDragging || AppState.suppressTimeUpdate) {
      return;
    }
    
    const totalDuration = AppState.originalDuration || AppState.expectedDuration || videoPlayer.duration;
    
    if (totalDuration && isFinite(totalDuration) && totalDuration > 0) {
      seekSlider.max = totalDuration;
      
      const absoluteTime = videoPlayer.currentTime + AppState.seekOffset;
      seekSlider.value = Math.min(absoluteTime, totalDuration);
      
      updateTimeDisplay();
    }
  });

  videoPlayer.addEventListener('loadedmetadata', () => {
    console.log('📊 loadedmetadata:', videoPlayer.duration);
    
    if (AppState.expectedDuration) {
      forceUpdateDuration(AppState.expectedDuration, AppState.originalDuration, AppState.seekOffset);
    }
    resetMouseIdleTimer(); // Сброс таймера при загрузке
  });

  videoPlayer.addEventListener('progress', updateBufferDisplay);
  
  videoPlayer.addEventListener('ended', () => {
    console.log('🏁 Видео закончилось');
    updatePlayPauseButton();
    resetMouseIdleTimer(); // Сброс таймера при окончании
  });

  // Периодическое обновление буфера
  setInterval(() => {
    if (AppState.currentScreen === 'player' && !AppState.bufferHidden) updateBufferDisplay();
  }, 500);

  // Кнопка скрытия буфера
  toggleBufferBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    AppState.bufferHidden = !AppState.bufferHidden;
    toggleBufferBtn.style.opacity = AppState.bufferHidden ? '0.6' : '1';
    toggleBufferBtn.title = AppState.bufferHidden ? 'показать буфер' : 'скрыть буфер';
    if (!AppState.bufferHidden) updateBufferDisplay();
    else document.getElementById('buffer-stats').classList.add('hidden');
    resetMouseIdleTimer(); // Сброс таймера при клике
  });

  // Управление отображением контролов
  function showControls() {
    overlay.classList.add('touch-active');
    clearTimeout(overlay.timer);
    overlay.timer = setTimeout(() => {
      if (!overlay.matches(':hover')) overlay.classList.remove('touch-active');
    }, 3000);
  }
  
  overlay.addEventListener('mousemove', (e) => {
    showControls();
    resetMouseIdleTimer(); // Сброс таймера при движении мыши
  });
  
  overlay.addEventListener('touchstart', (e) => {
    showControls();
    resetMouseIdleTimer(); // Сброс таймера при касании
    if (e.touches.length === 1) e.preventDefault();
  }, { passive: false });
  
  let lastTap = 0;
  overlay.addEventListener('touchend', (e) => {
    const currentTime = Date.now();
    if (currentTime - lastTap < 300) {
      if (overlay.classList.contains('touch-active')) overlay.classList.remove('touch-active');
      else showControls();
    } else showControls();
    lastTap = currentTime;
    resetMouseIdleTimer(); // Сброс таймера при касании
  });

    // Навигация
  document.getElementById('settings-btn').addEventListener('click', () => {
    document.getElementById('torrserver-section').style.display = 'none';
    document.getElementById('config-screen').style.display = 'flex';
    AppState.currentScreen = 'config';
    // 👇 Сбрасываем фокус на первый элемент
    setTimeout(() => {
      updateFocusableElements();
      setFocus(0);
    }, 300);
  });
  
  document.getElementById('back-from-detail').addEventListener('click', () => {
    document.getElementById('detail-view').style.display = 'none';
    // 👇 Возвращаем возможность взаимодействия с основным контентом
  const mainContainer = document.getElementById('main-container');
  if (mainContainer) {
    mainContainer.style.pointerEvents = 'auto';
  }
    document.getElementById('torrserver-section').style.display = 'block';
    AppState.currentScreen = 'torrents';
     // Восстанавливаем фокус
  setTimeout(() => {
    if (typeof updateFocusableElements === 'function') {
      updateFocusableElements();
      
      if (lastSelectedTorrentHash) {
        const index = AppState.torrents.findIndex(t => t.hash === lastSelectedTorrentHash);
        if (index !== -1) {
          setFocus(index);
          console.log('🔄 Возврат к торренту по hash:', lastSelectedTorrentHash);
        } else {
          setFocus(Math.min(lastSelectedTorrentIndex, focusableElements.length - 1));
        }
      } else {
        setFocus(0);
      }
    }
  }, 300);
  });

  // Поиск торрентов
  const searchInput = document.getElementById('search-query');
  const searchBtn = document.getElementById('search-btn');
  const closeSearchBtn = document.getElementById('close-search');
  const tabTorrents = document.getElementById('tab-torrents');
  const tabSearch = document.getElementById('tab-search');
  
  if (searchBtn) {
    searchBtn.addEventListener('click', () => {
      const query = searchInput ? searchInput.value.trim() : '';
      searchTorrents(query);
    });
  }
  
  if (searchInput) {
    searchInput.addEventListener('keypress', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        const query = searchInput.value.trim();
        searchTorrents(query);
      }
    });
  }
  
  // Крестик для закрытия результатов поиска (только скрываем, не очищаем)
  if (closeSearchBtn) {
    closeSearchBtn.addEventListener('click', () => {
      hideSearchResults();
    });
  }
  
  if (tabTorrents) {
    tabTorrents.addEventListener('click', () => {
      hideSearchResults();
    });
  }
  
  if (tabSearch) {
    tabSearch.addEventListener('click', () => {
      if (searchResults.length > 0) {
        showSearchResults();
      } else if (searchInput && searchInput.value.trim()) {
        searchTorrents(searchInput.value.trim());
      }
    });
  }

  // Инициализация фильтров поиска
  const sortBy = document.getElementById('sort-by');
  const filterQuality = document.getElementById('filter-quality');
  const filterTracker = document.getElementById('filter-tracker');
  const filterYear = document.getElementById('filter-year');
  const resetFiltersBtn = document.getElementById('reset-filters');
  
  if (sortBy) {
    sortBy.addEventListener('change', (e) => {
      currentSort = e.target.value;
      applyFiltersAndSort();
    });
  }
  
  if (filterQuality) {
    filterQuality.addEventListener('change', (e) => {
      currentQualityFilter = e.target.value;
      applyFiltersAndSort();
    });
  }
  
  if (filterTracker) {
    filterTracker.addEventListener('change', (e) => {
      currentTrackerFilter = e.target.value;
      applyFiltersAndSort();
    });
  }
  
  if (filterYear) {
    filterYear.addEventListener('input', (e) => {
      currentYearFilter = e.target.value;
      applyFiltersAndSort();
    });
  }
  
  if (resetFiltersBtn) {
    resetFiltersBtn.addEventListener('click', resetFilters);
  }

  // Автоматическая проверка при вводе URL
  const torrserverUrl = document.getElementById('torrserver-url');
  if (torrserverUrl) {
    torrserverUrl.addEventListener('input', (e) => {
      // Очищаем предыдущий таймаут
      if (checkServerTimeout) {
        clearTimeout(checkServerTimeout);
      }
      
      // Устанавливаем новый таймаут на 1 секунду после остановки ввода
      checkServerTimeout = setTimeout(() => {
        checkServer(true); // true - загружать торренты после проверки
      }, 1000);
    });
  }

  // Аутентификация
  document.getElementById('auth-checkbox').addEventListener('change', (e) => {
    AppState.authEnabled = e.target.checked;
    if (AppState.authEnabled) {
      document.getElementById('auth-fields').classList.add('visible');
    } else {
      document.getElementById('auth-fields').classList.remove('visible');
    }
    
    // При изменении auth, перепроверяем сервер
    if (checkServerTimeout) {
      clearTimeout(checkServerTimeout);
    }
    checkServerTimeout = setTimeout(() => {
      checkServer(true);
    }, 500);
  });

  // При изменении логина/пароля, перепроверяем сервер
  document.getElementById('auth-login').addEventListener('input', () => {
    if (checkServerTimeout) {
      clearTimeout(checkServerTimeout);
    }
    checkServerTimeout = setTimeout(() => {
      checkServer(true);
    }, 1000);
  });
  
  document.getElementById('auth-password').addEventListener('input', () => {
    if (checkServerTimeout) {
      clearTimeout(checkServerTimeout);
    }
    checkServerTimeout = setTimeout(() => {
      checkServer(true);
    }, 1000);
  });

  // Обработчики для автоматического скрытия элементов в плеере
  const playerScreen = document.getElementById('player-screen');
  if (playerScreen) {
    playerScreen.addEventListener('mousemove', resetMouseIdleTimer);
    playerScreen.addEventListener('mousedown', resetMouseIdleTimer);
    playerScreen.addEventListener('mouseenter', resetMouseIdleTimer);
  }
  
  // Добавляем обработчики для элементов управления
  const controls = document.querySelectorAll('.control-btn, #seek-slider, #volume-slider');
  controls.forEach(control => {
    control.addEventListener('mouseenter', resetMouseIdleTimer);
    control.addEventListener('mousedown', resetMouseIdleTimer);
  });

  // Обработка beforeunload
  window.addEventListener('beforeunload', () => {
    if (AppState.currentStreamId) {
      navigator.sendBeacon(`${SERVER_URL}/hls/stop/${AppState.currentStreamId}`);
    }
  });

  // ============ СЕНСОРНОЕ УПРАВЛЕНИЕ ============
  
  // Переменные для отслеживания касаний
  let touchTarget = null;
  let touchStartX = 0;
  let touchStartY = 0;
  let touchStartTime = 0;
  let touchMoved = false;
  
  // Добавляем обработчики для всех кнопок, чтобы они работали
  function setupTouchButtons() {
    // Все кликабельные элементы
    const clickableElements = document.querySelectorAll(
      'button, .control-btn, .play-btn, .torrent-card, .file-item, ' +
      '.search-result-item, .back-btn, .settings-btn, .view-tab, ' +
      '#play-pause-btn, #mute-btn, #prev-episode-btn, #next-episode-btn, ' +
      '#episodes-btn, #audio-btn, #exit-player-btn, #toggle-buffer-btn, ' +
      '.episode-item, .audio-item, .close-panel-btn, .filter-select, ' +
      '.filter-reset-btn, .progress-continue-btn, .detail-progress-btn'
    );
    
    clickableElements.forEach(el => {
      // Убираем старые обработчики
      el.removeEventListener('touchstart', handleTouchStart);
      el.removeEventListener('touchend', handleTouchEnd);
      el.removeEventListener('touchcancel', handleTouchCancel);
      
      // Добавляем новые
      el.addEventListener('touchstart', handleTouchStart, { passive: true });
      el.addEventListener('touchend', handleTouchEnd, { passive: true });
      el.addEventListener('touchcancel', handleTouchCancel, { passive: true });
    });
  }
  
  // Обработчик начала касания
  function handleTouchStart(e) {
    // Запоминаем целевой элемент
    touchTarget = e.target;
    touchStartX = e.touches[0].clientX;
    touchStartY = e.touches[0].clientY;
    touchStartTime = Date.now();
    touchMoved = false;
    
    // Добавляем визуальный эффект нажатия
    if (touchTarget.closest('button') || touchTarget.closest('.control-btn')) {
      touchTarget.classList.add('touch-active');
    }
  }
  
  // Обработчик окончания касания
  function handleTouchEnd(e) {
    if (!touchStartX) return;
    
    const deltaX = e.changedTouches[0].clientX - touchStartX;
    const deltaY = e.changedTouches[0].clientY - touchStartY;
    const deltaTime = Date.now() - touchStartTime;
    
    // Убираем визуальный эффект
    if (touchTarget) {
      touchTarget.classList.remove('touch-active');
    }
    
    // Если это было быстрое касание без движения (тап)
    if (!touchMoved && deltaTime < 300 && Math.abs(deltaX) < 10 && Math.abs(deltaY) < 10) {
      // Если это элемент, который должен обрабатывать клики
      if (touchTarget && (
        touchTarget.closest('button') ||
        touchTarget.closest('.control-btn') ||
        touchTarget.closest('.play-btn') ||
        touchTarget.closest('.torrent-card') ||
        touchTarget.closest('.file-item') ||
        touchTarget.closest('.search-result-item') ||
        touchTarget.closest('.episode-item') ||
        touchTarget.closest('.audio-item')
      )) {
        // Эмулируем клик
        e.preventDefault();
        touchTarget.click();
      }
    }
    
    touchStartX = 0;
    touchStartY = 0;
  }
  
  // Обработчик отмены касания
  function handleTouchCancel(e) {
    if (touchTarget) {
      touchTarget.classList.remove('touch-active');
    }
    touchStartX = 0;
    touchStartY = 0;
  }
  
  // Специальные обработчики для ползунков
  seekSlider.addEventListener('touchstart', (e) => {
    e.stopPropagation();
    AppState.isSliderDragging = true;
    AppState.suppressTimeUpdate = true;
  }, { passive: true });
  
  seekSlider.addEventListener('touchmove', (e) => {
    e.stopPropagation();
    // Позволяем ползунку работать
  }, { passive: true });
  
  seekSlider.addEventListener('touchend', (e) => {
    e.stopPropagation();
    AppState.isSliderDragging = false;
    setTimeout(() => {
      AppState.suppressTimeUpdate = false;
    }, 100);
  }, { passive: true });
  
  volumeSlider.addEventListener('touchstart', (e) => {
    e.stopPropagation();
  }, { passive: true });
  
  volumeSlider.addEventListener('touchmove', (e) => {
    e.stopPropagation();
  }, { passive: true });
  
  volumeSlider.addEventListener('touchend', (e) => {
    e.stopPropagation();
  }, { passive: true });
  
  // Вызываем setup при загрузке и при изменении DOM
  setupTouchButtons();
  
  // Обновляем при изменении экрана
  const observer = new MutationObserver(() => {
    setupTouchButtons();
  });
  
  observer.observe(document.body, {
    childList: true,
    subtree: true
  });

  // Если есть сохраненный URL, автоматически проверяем сервер
  setTimeout(() => {
    const savedUrl = document.getElementById('torrserver-url').value;
    if (savedUrl) {
      checkServer(true);
    }
  }, 1000);
  
  console.log('🎬 VideoLoop инициализирован');
  if (AppState.clientId) {
    console.log('👤 Client ID:', AppState.clientId);
  }
   // Автоматическое обновление списка торрентов каждые 30 секунд
  let autoRefreshInterval = null;
  
  function startAutoRefresh() {
    if (autoRefreshInterval) {
      clearInterval(autoRefreshInterval);
    }
    
    autoRefreshInterval = setInterval(() => {
    // Обновляем только если мы в разделе торрентов и не в других режимах
    if (document.getElementById('torrserver-section').style.display === 'block' && 
        AppState.currentScreen !== 'player' && 
        AppState.currentScreen !== 'detail' &&
        AppState.currentScreen !== 'search') {  // 👈 Добавлено
      console.log('🔄 Автоматическое обновление списка торрентов');
      loadTorrents();
    }
  }, 300000); // 300 секунд
}

  
  function stopAutoRefresh() {
    if (autoRefreshInterval) {
      clearInterval(autoRefreshInterval);
      autoRefreshInterval = null;
    }
  }
  
  // Запускаем автообновление при загрузке
  startAutoRefresh();
  
  // Останавливаем автообновление при переходе в плеер
  const originalStartHLSPlayback = startHLSPlayback;
  window.startHLSPlayback = function(...args) {
    stopAutoRefresh();
    return originalStartHLSPlayback.apply(this, args);
  };
  
  // Возобновляем автообновление при выходе из плеера
  const originalShowDetailView = showDetailView;
  window.showDetailView = function(...args) {
    const result = originalShowDetailView.apply(this, args);
    startAutoRefresh();
    return result;
  };
  
  // ============ УПРАВЛЕНИЕ С ПУЛЬТА ============
  
  // Переменные для фокуса
  let focusableElements = [];
  let currentFocusIndex = 0;
  let lastSelectedTorrentHash = null; // добавляем для запоминания последнего торрента
  let lastSelectedTorrentIndex = 0;    // добавляем для запоминания индекса
  
    // Функция сбора фокусируемых элементов
  function updateFocusableElements() {
    const screen = AppState.currentScreen;
    if (screen === 'torrents') {
      // Сначала все карточки торрентов
      const cards = Array.from(document.querySelectorAll('.torrent-card'));
      // Потом остальные элементы управления
      const controls = Array.from(document.querySelectorAll(
        '.view-tab, #search-query, .settings-btn'
      ));
      
      focusableElements = [...cards, ...controls];
    }
    const episodesPanel = document.getElementById('episodes-panel');
    const audioPanel = document.getElementById('audio-panel');
    
    // Если открыта панель серий, фокусируемся на ней
    if (episodesPanel && !episodesPanel.classList.contains('hidden')) {
      focusableElements = Array.from(document.querySelectorAll(
        '.episode-item, .close-panel-btn'
      ));
    }
    // Если открыта панель аудио, фокусируемся на ней
    else if (audioPanel && !audioPanel.classList.contains('hidden')) {
      focusableElements = Array.from(document.querySelectorAll(
        '.audio-item, .close-panel-btn'
      ));
    }
    else if (screen === 'player') {
      // Проверяем, видимы ли элементы управления
      const controlsContainer = document.getElementById('controls-container');
      const controlsVisible = !controlsContainer.classList.contains('idle-hidden');
      
      if (controlsVisible) {
        // Если элементы видимы - собираем их
        const seekSlider = document.getElementById('seek-slider');
        //const timeDisplay = document.getElementById('time-display');
        const volumeContainer = document.querySelector('.volume-container');
        
        // Строка с кнопками
        const buttons = Array.from(document.querySelectorAll(
          '#prev-episode-btn, #play-pause-btn, #next-episode-btn, ' +
          '#audio-btn, #episodes-btn, #mute-btn'
        )).filter(el => el.offsetParent !== null);
        
        focusableElements = [
          //timeDisplay,
          seekSlider,
          ...buttons,
          volumeContainer
        ].filter(el => el && el.offsetParent !== null);
        
        console.log('🎯 Плеер элементы:', focusableElements.map(el => el.id || el.className));
      } else {
        focusableElements = [];
      }
    } else if (screen === 'detail') {
      // Сначала кнопка "Продолжить", потом файлы, потом кнопка назад
      const progressElements = Array.from(document.querySelectorAll(
        '.detail-progress, .detail-progress-btn'
      ));
      const fileElements = Array.from(document.querySelectorAll('.file-item'));
      const backButton = Array.from(document.querySelectorAll('.back-btn'));
      
      focusableElements = [...progressElements, ...fileElements, ...backButton];
      
      console.log('🎯 Порядок в detail:', {
        progress: progressElements.length,
        files: fileElements.length,
        back: backButton.length
      });
    } else if (screen === 'torrents') {
      // 👇 Группируем элементы по строкам
      const searchInput = document.getElementById('search-query');
      const settingsBtn = document.getElementById('settings-btn');
      const tabTorrents = document.getElementById('tab-torrents');
      const tabSearch = document.getElementById('tab-search');
      
      // Все карточки торрентов
      const cards = Array.from(document.querySelectorAll('.torrent-card'));
      
      // Строка 1: поиск и настройки (только 2 элемента)
      const row1 = [searchInput, settingsBtn].filter(el => el && el.offsetParent !== null);
      
      // Строка 2: вкладки (только 2 элемента)
      const row2 = [tabTorrents, tabSearch].filter(el => el && el.offsetParent !== null);
      
      // Строки 3-N: карточки (по 8 в строке)
      const rows = [];
      for (let i = 0; i < cards.length; i += 8) {
        rows.push(cards.slice(i, i + 8));
      }
      
      // Сохраняем информацию о строках для навигации
      window.torrentRows = {
        row1,
        row2,
        cardRows: rows,
        allCards: cards
      };
      
      // Общий список для фокуса (все элементы подряд)
      focusableElements = [...row1, ...row2, ...cards];
      
      console.log('🎯 Элементы torrents:', {
        row1: row1.map(el => el.id),
        row2: row2.map(el => el.id),
        cards: cards.length,
        total: focusableElements.length
      });
    } else if (screen === 'search') {
      focusableElements = Array.from(document.querySelectorAll(
        '.search-result-item, .filter-select, .filter-input, ' +
        '.filter-reset-btn, .close-search-btn'
      ));
    } else if (screen === 'config') {
      // 👇 Элементы на экране настроек
      focusableElements = Array.from(document.querySelectorAll(
        '#torrserver-url, #auth-checkbox, #auth-login, #auth-password, .settings-btn'
      )).filter(el => {
        const style = window.getComputedStyle(el);
        return style.display !== 'none' && 
               style.visibility !== 'hidden' && 
               style.opacity !== '0' &&
               el.offsetParent !== null;
      });
      
      console.log('🎯 Элементы config:', focusableElements.map(el => el.id || el.className));
    } else {
      focusableElements = [];
    }
    
    // Фильтруем скрытые элементы
    focusableElements = focusableElements.filter(el => {
      if (!el) return false;
      const style = window.getComputedStyle(el);
      return style.display !== 'none' && 
             style.visibility !== 'hidden' && 
             style.opacity !== '0' &&
             el.offsetParent !== null;
    });
    
    // Сбрасываем индекс если вышел за пределы
    if (currentFocusIndex >= focusableElements.length) {
      currentFocusIndex = 0;
    }
    
    console.log(`🎯 Найдено ${focusableElements.length} фокусируемых элементов на экране ${screen}`);
  }
  
  // Функция установки фокуса
  function setFocus(index) {
    // Убираем фокус со всех
    document.querySelectorAll('.focused').forEach(el => {
      el.classList.remove('focused');
    });
    
    if (focusableElements.length === 0) return;
    
    // Нормализуем индекс
    if (index < 0) index = focusableElements.length - 1;
    if (index >= focusableElements.length) index = 0;
    
    currentFocusIndex = index;
    const element = focusableElements[currentFocusIndex];
    
    // Сохраняем информацию о выбранном торренте
    if (AppState.currentScreen === 'torrents') {
      if (element.classList.contains('torrent-card')) {
        const torrent = AppState.torrents[currentFocusIndex];
        if (torrent && torrent.hash) {
          lastSelectedTorrentHash = torrent.hash;
          lastSelectedTorrentIndex = currentFocusIndex;
        }
      }
    }
    
    // Добавляем класс фокуса
    element.classList.add('focused');
    
    // Специальная обработка для разных элементов
    if (element.id === 'search-query') {
      if (document.activeElement && document.activeElement.tagName === 'INPUT') {
        document.activeElement.blur();
      }
    } else if (element.id === 'torrserver-url' || 
               element.id === 'auth-login' || 
               element.id === 'auth-password') {
      // Для полей ввода на экране config не ставим фокус автоматически
      // чтобы можно было навигироваться стрелками
      if (document.activeElement && document.activeElement.tagName === 'INPUT') {
        document.activeElement.blur();
      }
    } else {
      if (document.activeElement && document.activeElement.tagName === 'INPUT') {
        document.activeElement.blur();
      }
    }
    
    // Прокручиваем к элементу
    element.scrollIntoView({
      behavior: 'smooth',
      block: 'center',
      inline: 'center'
    });
    
    console.log(`🎯 Фокус на элементе:`, element);
  }
  
    // Переменные для обработки зажатой клавиши
  let seekInterval = null;
  let seekDirection = null;
  const SEEK_DELAY = 100; // Задержка между перемотками в мс
  const SEEK_STEP = 5; // Шаг перемотки в секундах

    // Функция навигации
  function navigate(direction) {
    // Если текущий фокус на поисковой строке и мы нажимаем вниз
    const activeElement = document.activeElement;
    if (activeElement && activeElement.id === 'search-query') {
      if (direction === 'down') {
        activeElement.blur();
        updateFocusableElements();
        const firstCardIndex = focusableElements.findIndex(el => 
          el.classList.contains('torrent-card')
        );
        setFocus(firstCardIndex !== -1 ? firstCardIndex : 0);
        return;
      }
      return;
    }
    
    if (focusableElements.length === 0) {
      updateFocusableElements();
      return;
    }
    
    const currentElement = focusableElements[currentFocusIndex];
    
    // ===== СПЕЦИАЛЬНАЯ НАВИГАЦИЯ ДЛЯ ЭКРАНА ТОРРЕНТОВ =====
    if (AppState.currentScreen === 'torrents') {
      const searchInput = document.getElementById('search-query');
      const settingsBtn = document.getElementById('settings-btn');
      const tabTorrents = document.getElementById('tab-torrents');
      const tabSearch = document.getElementById('tab-search');
      const cards = window.torrentRows?.allCards || [];
      
      // Определяем, где находится текущий элемент
      const isSearch = currentElement === searchInput;
      const isSettings = currentElement === settingsBtn;
      const isTabTorrents = currentElement === tabTorrents;
      const isTabSearch = currentElement === tabSearch;
      const isCard = cards.includes(currentElement);
      
      // Находим индекс текущей карточки если она есть
      const cardIndex = isCard ? cards.indexOf(currentElement) : -1;
      const cardsPerRow = 8;
      
      switch(direction) {
        case 'up':
          if (isCard) {
            // Если карточка в первой строке (индекс < 8)
            if (cardIndex < cardsPerRow) {
              // Переходим на вкладки
              setFocus(focusableElements.indexOf(tabTorrents));
            } else {
              // Переходим на карточку выше
              const newIndex = cardIndex - cardsPerRow;
              setFocus(focusableElements.indexOf(cards[newIndex]));
            }
          } else if (isTabTorrents || isTabSearch) {
            // С вкладок вверх - на поиск
            setFocus(focusableElements.indexOf(searchInput));
          } else if (isSearch || isSettings) {
            // С поиска или настроек вверх - ничего (остаемся)
          }
          break;
          
        case 'down':
          if (isSearch || isSettings) {
            // С поиска или настроек вниз - на первую вкладку
            setFocus(focusableElements.indexOf(tabTorrents));
          } else if (isTabTorrents || isTabSearch) {
            // С вкладок вниз - на первую карточку
            if (cards.length > 0) {
              setFocus(focusableElements.indexOf(cards[0]));
            }
          } else if (isCard) {
            // На карточке - вниз, если есть карточки ниже
            if (cardIndex + cardsPerRow < cards.length) {
              const newIndex = cardIndex + cardsPerRow;
              setFocus(focusableElements.indexOf(cards[newIndex]));
            }
            // Если нет карточек ниже - остаемся
          }
          break;
          
        case 'left':
          if (isSearch) {
            // Поиск влево - ничего (первый элемент)
          } else if (isSettings) {
            // Настройки влево - на поиск
            setFocus(focusableElements.indexOf(searchInput));
          } else if (isTabTorrents) {
            // Мои торренты влево - ничего (первый)
          } else if (isTabSearch) {
            // Результаты поиска влево - на Мои торренты
            setFocus(focusableElements.indexOf(tabTorrents));
          } else if (isCard && cardIndex > 0 && cardIndex % cardsPerRow !== 0) {
            // Карточка не первая в строке - влево
            setFocus(focusableElements.indexOf(cards[cardIndex - 1]));
          }
          break;
          
        case 'right':
          if (isSearch) {
            // Поиск вправо - на настройки
            setFocus(focusableElements.indexOf(settingsBtn));
          } else if (isSettings) {
            // Настройки вправо - ничего (последний)
          } else if (isTabTorrents) {
            // Мои торренты вправо - на Результаты поиска
            setFocus(focusableElements.indexOf(tabSearch));
          } else if (isTabSearch) {
            // Результаты поиска вправо - ничего (последний)
          } else if (isCard && cardIndex < cards.length - 1 && (cardIndex + 1) % cardsPerRow !== 0) {
            // Карточка не последняя в строке - вправо
            setFocus(focusableElements.indexOf(cards[cardIndex + 1]));
          }
          break;
      }
      return;
    }
    
    // Специальная навигация для плеера
    if (AppState.currentScreen === 'player') {
      // Проверяем, видимы ли элементы управления
      const controlsContainer = document.getElementById('controls-container');
      const controlsVisible = !controlsContainer.classList.contains('idle-hidden');
      
      if (!controlsVisible) {
        return;
      }
      
      // Получаем текущий элемент в фокусе для плеера
      const playerCurrentElement = focusableElements[currentFocusIndex];
      
      // Если текущий элемент - ползунок
      if (playerCurrentElement && playerCurrentElement.id === 'seek-slider') {
        if (direction === 'left' || direction === 'right') {
          // Обработка перемотки будет в основном обработчике
          return;
        }
        
        // Стрелки вверх/вниз - перемещение фокуса
        if (direction === 'up') {
          // Перемещаемся на кнопки
          const firstButtonIndex = focusableElements.findIndex(el => 
            ['prev-episode-btn', 'play-pause-btn', 'next-episode-btn', 
             'audio-btn', 'episodes-btn', 'mute-btn'].includes(el.id)
          );
          if (firstButtonIndex !== -1) {
            setFocus(firstButtonIndex);
          }
          return;
        }
        if (direction === 'down') {
          // Перемещаемся на громкость
          const volumeIndex = focusableElements.findIndex(el => 
            el.classList.contains('volume-container') || el.id === 'volume-slider'
          );
          if (volumeIndex !== -1) {
            setFocus(volumeIndex);
          }
          return;
        }
      }
      
      // Обычная навигация по списку для плеера
      const columns = 1;
      
      switch(direction) {
        case 'up':
          setFocus(currentFocusIndex - columns);
          break;
        case 'down':
          setFocus(currentFocusIndex + columns);
          break;
        case 'left':
          setFocus(currentFocusIndex - 1);
          break;
        case 'right':
          setFocus(currentFocusIndex + 1);
          break;
      }
      return;
    }
    
    // Обычная навигация для остальных экранов
    const columns = 1;
    
    switch(direction) {
      case 'up':
        setFocus(currentFocusIndex - columns);
        break;
      case 'down':
        setFocus(currentFocusIndex + columns);
        break;
      case 'left':
        setFocus(currentFocusIndex - 1);
        break;
      case 'right':
        setFocus(currentFocusIndex + 1);
        break;
    }
  }

  // Функция остановки перемотки
  function stopSeeking() {
    if (seekInterval) {
      clearInterval(seekInterval);
      seekInterval = null;
      seekDirection = null;
      hidePlayerLoading();
    }
  }
  
      // Обработчик отпускания клавиши
  document.addEventListener('keyup', (e) => {
    const key = e.keyCode;
    
    // Если отпустили стрелку влево или вправо, останавливаем перемотку
    if (isKeyPressed('LEFT', key) || isKeyPressed('RIGHT', key)) {
      stopSeeking();
    }
  });
      // Обработчик клавиш пульта
  document.addEventListener('keydown', (e) => {
    const key = e.keyCode;
    const activeElement = document.activeElement;

        // ===== СПЕЦИАЛЬНАЯ ОБРАБОТКА ДЛЯ ЭКРАНА ТОРРЕНТОВ =====
    if (AppState.currentScreen === 'torrents') {
      const searchInput = document.getElementById('search-query');
      const isSearchFocused = document.querySelector('.focused') === searchInput;
      
      // Навигация стрелками работает всегда
      if (isKeyPressed('UP', key) || isKeyPressed('DOWN', key) || 
          isKeyPressed('LEFT', key) || isKeyPressed('RIGHT', key)) {
        e.preventDefault();
        navigate(keyToDirection(key));
        return;
      }
      
      // OK - специальная обработка
      if (isKeyPressed('OK', key)) {
        e.preventDefault();
        
        const focused = document.querySelector('.focused');
        
        if (focused) {
          if (focused.id === 'search-query') {
            // Если фокус на поиске и мы не в режиме ввода текста - входим в режим ввода
            if (document.activeElement !== focused) {
              focused.focus();
              // Убираем синюю рамку (она заменяется курсором)
              focused.classList.remove('focused');
            }
            // Если уже в режиме ввода - ничего не делаем, ждем Enter для поиска
          } else if (focused.id === 'settings-btn') {
            // Кнопка настроек
            focused.click();
          } else if (focused.id === 'tab-torrents' || focused.id === 'tab-search') {
            // Вкладки
            focused.click();
          } else if (focused.classList.contains('torrent-card')) {
            // Карточка торрента
            focused.click();
          }
        }
        return;
      }
      
      // Остальные клавиши игнорируем
      return;
    }
    
    // Если фокус на поисковой строке
    if (activeElement && activeElement.id === 'search-query') {
      // Для стрелки вниз - выходим из поля поиска
      if (isKeyPressed('DOWN', key)) {
        e.preventDefault();
        navigate('down');
        return;
      }
      // Для остальных стрелок - позволяем полю ввода работать
      if (isKeyPressed('UP', key) || isKeyPressed('LEFT', key) || isKeyPressed('RIGHT', key)) {
        return;
      }
      // Для OK/Enter - выполняем поиск и убираем фокус
      if (isKeyPressed('OK', key)) {
        e.preventDefault();
        document.getElementById('search-btn')?.click();
        // Убираем фокус с поля ввода
        activeElement.blur();
        // Обновляем список фокусируемых элементов
        updateFocusableElements();
        // Находим индекс поля поиска в списке и устанавливаем фокус на него
        const searchIndex = focusableElements.findIndex(el => el.id === 'search-query');
        if (searchIndex !== -1) {
          setFocus(searchIndex);
        }
        return;
      }
    }
    
    // ===== СПЕЦИАЛЬНАЯ ОБРАБОТКА ДЛЯ ЭКРАНА CONFIG =====
    if (AppState.currentScreen === 'config') {
      // Проверяем, находится ли фокус на поле ввода
      const isInputFocused = activeElement && (
        activeElement.id === 'torrserver-url' ||
        activeElement.id === 'auth-login' ||
        activeElement.id === 'auth-password'
      );
      
      // Если фокус на поле ввода
      if (isInputFocused) {
        if (isKeyPressed('OK', key)) {
          e.preventDefault();
          
          // Убираем фокус с поля ввода
          activeElement.blur();
          
          // Обновляем список фокусируемых элементов
          updateFocusableElements();
          
          // Находим индекс текущего поля в списке
          const currentIndex = focusableElements.findIndex(el => el.id === activeElement.id);
          
          // Перемещаем фокус на следующий элемент
          if (currentIndex !== -1 && currentIndex < focusableElements.length - 1) {
            setFocus(currentIndex + 1);
          } else {
            setFocus(0);
          }
          return;
        }
        
        // Для всех остальных клавиш - позволяем стандартное поведение (ввод текста)
        return;
      }
      
      // Если фокус не на поле ввода - работаем с навигацией
      updateFocusableElements();
      
      if (isKeyPressed('UP', key)) {
        e.preventDefault();
        setFocus(currentFocusIndex - 1);
        return;
      }
      if (isKeyPressed('DOWN', key)) {
        e.preventDefault();
        setFocus(currentFocusIndex + 1);
        return;
      }
      if (isKeyPressed('LEFT', key)) {
        e.preventDefault();
        setFocus(currentFocusIndex - 1);
        return;
      }
      if (isKeyPressed('RIGHT', key)) {
        e.preventDefault();
        setFocus(currentFocusIndex + 1);
        return;
      }
      if (isKeyPressed('OK', key)) {
        e.preventDefault();
        const focused = document.querySelector('.focused');
        if (focused) {
          // Если это поле ввода - устанавливаем фокус для ввода
          if (focused.id === 'torrserver-url' || 
              focused.id === 'auth-login' || 
              focused.id === 'auth-password') {
            focused.focus();
          } else {
            focused.click();
          }
        }
        return;
      }
    }

    // Игнорируем если ввод в текстовое поле
    if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA') {
      return;
    }
    
    // Обновляем список фокусируемых элементов
    updateFocusableElements();
    
         // ===== СПЕЦИАЛЬНАЯ ОБРАБОТКА ДЛЯ ПЛЕЕРА =====
    if (AppState.currentScreen === 'player') {
      // Проверяем, видимы ли элементы управления
      const controlsContainer = document.getElementById('controls-container');
      const controlsVisible = !controlsContainer.classList.contains('idle-hidden');
      
      // OK - активация выбранного элемента ИЛИ показать/скрыть элементы
      if (isKeyPressed('OK', key)) {
        e.preventDefault();
        
        const focused = document.querySelector('.focused');
        
        // Если есть элемент в фокусе - активируем его
        if (focused) {
          console.log('🎯 OK на элементе:', focused.id || focused.className);
          
          if (focused.id === 'play-pause-btn') {
            if (videoPlayer.paused) {
              videoPlayer.play();
            } else {
              videoPlayer.pause();
            }
            updatePlayPauseButton();
          } else if (focused.id === 'mute-btn') {
            videoPlayer.muted = !videoPlayer.muted;
            updateMuteButton();
          } else if (focused.id === 'prev-episode-btn') {
            if (typeof prevEpisode === 'function') prevEpisode();
          } else if (focused.id === 'next-episode-btn') {
            if (typeof nextEpisode === 'function') nextEpisode();
          } else if (focused.id === 'episodes-btn') {
            document.getElementById('episodes-btn')?.click();
          } else if (focused.id === 'audio-btn') {
            document.getElementById('audio-btn')?.click();
          } else if (focused.id === 'exit-player-btn') {
            showDetailView();
          } else if (focused.id === 'toggle-buffer-btn') {
            toggleBufferBtn?.click();
          } else if (focused.id === 'seek-slider') {
            // Для ползунка OK ничего не делает - перемотка уже произошла стрелками
            // Просто показываем текущее время
            const currentTime = parseFloat(focused.value);
            showPlayerLoading(`⏱️ ${formatTime(currentTime)}`);
            setTimeout(hidePlayerLoading, 1000);
          } else {
            focused.click();
          }
          
          resetMouseIdleTimer();
          return;
        }
        
        // Если нет фокуса - показываем или скрываем панель
        if (controlsVisible) {
          // Скрываем элементы
          controlsContainer.classList.add('idle-hidden');
          document.getElementById('buffer-stats')?.classList.add('idle-hidden');
          document.getElementById('player-hint')?.classList.add('idle-hidden');
          document.getElementById('toggle-buffer-btn')?.classList.add('idle-hidden');
          document.getElementById('exit-player-btn')?.classList.add('idle-hidden');
          document.getElementById('episodes-btn')?.classList.add('idle-hidden');
          document.getElementById('prev-episode-btn')?.classList.add('idle-hidden');
          document.getElementById('next-episode-btn')?.classList.add('idle-hidden');
          document.getElementById('audio-btn')?.classList.add('idle-hidden');
          document.getElementById('player-title')?.classList.add('idle-hidden');
          
          // Убираем фокус
          document.querySelectorAll('.focused').forEach(el => {
            el.classList.remove('focused');
          });
          currentFocusIndex = 0;
          
          if (mouseIdleTimer) {
            clearTimeout(mouseIdleTimer);
            mouseIdleTimer = null;
          }
        } else {
          // Показываем элементы
          controlsContainer.classList.remove('idle-hidden');
          document.getElementById('buffer-stats')?.classList.remove('idle-hidden');
          document.getElementById('player-hint')?.classList.remove('idle-hidden');
          document.getElementById('toggle-buffer-btn')?.classList.remove('idle-hidden');
          document.getElementById('exit-player-btn')?.classList.remove('idle-hidden');
          document.getElementById('episodes-btn')?.classList.remove('idle-hidden');
          document.getElementById('prev-episode-btn')?.classList.remove('idle-hidden');
          document.getElementById('next-episode-btn')?.classList.remove('idle-hidden');
          document.getElementById('audio-btn')?.classList.remove('idle-hidden');
          document.getElementById('player-title')?.classList.remove('idle-hidden');
          
          // Обновляем фокус через небольшую задержку
          setTimeout(() => {
            updateFocusableElements();
            const playPauseIndex = focusableElements.findIndex(el => el.id === 'play-pause-btn');
            if (playPauseIndex !== -1) {
              setFocus(playPauseIndex);
            } else {
              setFocus(0);
            }
          }, 100);
          
          resetMouseIdleTimer();
        }
        return;
      }
      
      // Навигация работает ТОЛЬКО если элементы управления видимы
      if (controlsVisible) {
        // Обновляем список фокусируемых элементов
        updateFocusableElements();
        
        // Стрелки - навигация по элементам управления
        if (isKeyPressed('UP', key)) {
          e.preventDefault();
          navigate('up', e);
          resetMouseIdleTimer();
          return;
        }
        if (isKeyPressed('DOWN', key)) {
          e.preventDefault();
          navigate('down', e);
          resetMouseIdleTimer();
          return;
        }
        if (isKeyPressed('LEFT', key)) {
          e.preventDefault();
          navigate('left', e);
          resetMouseIdleTimer();
          return;
        }
        if (isKeyPressed('RIGHT', key)) {
          e.preventDefault();
          navigate('right', e);
          resetMouseIdleTimer();
          return;
        }
      }
      
      // ===== КНОПКИ, КОТОРЫЕ РАБОТАЮТ ВСЕГДА =====
      
      // Play/Pause - работают всегда (даже без видимой панели)
      if (isKeyPressed('PLAY', key) || isKeyPressed('PAUSE', key) || isKeyPressed('PLAY_PAUSE', key)) {
        e.preventDefault();
        if (videoPlayer.paused) {
          videoPlayer.play();
        } else {
          videoPlayer.pause();
        }
        resetMouseIdleTimer();
        return;
      }
      
      // Громкость - работает всегда
      if (isKeyPressed('VOL_UP', key)) {
        e.preventDefault();
        const newVolume = Math.min(1, videoPlayer.volume + 0.1);
        videoPlayer.volume = newVolume;
        volumeSlider.value = newVolume;
        resetMouseIdleTimer();
        return;
      }
      if (isKeyPressed('VOL_DOWN', key)) {
        e.preventDefault();
        const newVolume = Math.max(0, videoPlayer.volume - 0.1);
        videoPlayer.volume = newVolume;
        volumeSlider.value = newVolume;
        resetMouseIdleTimer();
        return;
      }
      if (isKeyPressed('MUTE', key)) {
        e.preventDefault();
        videoPlayer.muted = !videoPlayer.muted;
        updateMuteButton();
        resetMouseIdleTimer();
        return;
      }
      
      // Цветные кнопки - работают всегда
      if (isKeyPressed('RED', key)) {
        e.preventDefault();
        document.getElementById('audio-btn')?.click();
        resetMouseIdleTimer();
        return;
      }
      if (isKeyPressed('GREEN', key)) {
        e.preventDefault();
        document.getElementById('episodes-btn')?.click();
        resetMouseIdleTimer();
        return;
      }
      if (isKeyPressed('YELLOW', key)) {
        e.preventDefault();
        toggleBufferBtn?.click();
        resetMouseIdleTimer();
        return;
      }
      if (isKeyPressed('BLUE', key)) {
        e.preventDefault();
        exitPlayerBtn?.click();
        resetMouseIdleTimer();
        return;
      }
      
      // Back - работает всегда
      if (isKeyPressed('BACK', key) || isKeyPressed('EXIT', key)) {
        e.preventDefault();
        showDetailView();
        return;
      }
      
      // Fast Forward / Rewind - работают всегда
      if (isKeyPressed('FF', key)) {
        e.preventDefault();
        videoPlayer.currentTime = Math.min(videoPlayer.duration, videoPlayer.currentTime + 30);
        resetMouseIdleTimer();
        return;
      }
      if (isKeyPressed('REW', key)) {
        e.preventDefault();
        videoPlayer.currentTime = Math.max(0, videoPlayer.currentTime - 30);
        resetMouseIdleTimer();
        return;
      }
      
      // Если элементы скрыты и нажата любая другая клавиша - игнорируем
      if (!controlsVisible) {
        return;
      }
    }
    
    // ===== ОБРАБОТКА ДЛЯ ОСТАЛЬНЫХ ЭКРАНОВ =====
    
    // Стрелки - навигация
    if (isKeyPressed('UP', key)) {
      e.preventDefault();
      navigate('up');
    }
    else if (isKeyPressed('DOWN', key)) {
      e.preventDefault();
      navigate('down');
    }
    else if (isKeyPressed('LEFT', key)) {
      e.preventDefault();
      navigate('left');
    }
    else if (isKeyPressed('RIGHT', key)) {
      e.preventDefault();
      navigate('right');
    }
    
    // OK/Enter - активация элемента
    else if (isKeyPressed('OK', key)) {
      e.preventDefault();
      
      const focused = document.querySelector('.focused');
      if (focused) {
        // Специальная обработка для .file-item
        if (focused.classList.contains('file-item')) {
          const playBtn = focused.querySelector('.play-btn');
          if (playBtn) {
            playBtn.click();
          } else {
            focused.click();
          }
        } else {
          focused.click();
        }
      } else if (focusableElements.length > 0) {
        focusableElements[0].click();
      }
    }
    
    // Назад/Выход
    else if (isKeyPressed('BACK', key) || isKeyPressed('EXIT', key)) {
      e.preventDefault();
      
      if (AppState.currentScreen === 'detail') {
        document.getElementById('back-from-detail')?.click();
      } else if (AppState.currentScreen === 'torrents' || AppState.currentScreen === 'search') {
        document.getElementById('settings-btn')?.click();
      }
    }
    
    // Play/Pause (только не в плеере)
    else if (!controlsVisible && (isKeyPressed('PLAY', key) || isKeyPressed('PAUSE', key) || isKeyPressed('PLAY_PAUSE', key))) {
      // Игнорируем вне плеера
    }
    
    // Инфо
    else if (isKeyPressed('INFO', key)) {
      e.preventDefault();
      console.log('ℹ️ Информация:', {
        screen: AppState.currentScreen,
        platform: AppState.platform,
        focusIndex: currentFocusIndex,
        focusableCount: focusableElements.length
      });
    }
  });

// Вспомогательная функция для преобразования кода клавиши в направление
  function keyToDirection(keyCode) {
    if (isKeyPressed('UP', keyCode)) return 'up';
    if (isKeyPressed('DOWN', keyCode)) return 'down';
    if (isKeyPressed('LEFT', keyCode)) return 'left';
    if (isKeyPressed('RIGHT', keyCode)) return 'right';
    return null;
  }

  
} // <-- ЭТО ПРАВИЛЬНАЯ ЗАКРЫВАЮЩАЯ СКОБКА ФУНКЦИИ init()

  // Обновляем фокус при смене экрана
  const originalShowDetail = showDetail;
  window.showDetail = function(...args) {
    const result = originalShowDetail.apply(this, args);
    setTimeout(() => {
      updateFocusableElements();
      setFocus(0);
    }, 300);
    return result;
  };
  
  // Первоначальная настройка
  setTimeout(() => {
    updateFocusableElements();
    setFocus(0);
  }, 1000);
