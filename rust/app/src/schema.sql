CREATE TABLE IF NOT EXISTS clients (
  client_id       TEXT PRIMARY KEY,
  first_seen      INTEGER,
  last_seen       INTEGER,
  user_agent      TEXT,
  ip              TEXT,
  accept_language TEXT,
  torrent_server  TEXT,
  auth_enabled    INTEGER DEFAULT 0
);

-- FOREIGN KEY здесь — запас на будущее: эндпоинта удаления клиента в API нет,
-- так что ON DELETE CASCADE пока ни разу не срабатывает. Обратная сторона в том,
-- что при foreign_keys=ON запись для незнакомого client_id падает, а клиенты
-- пишутся отложенно (флаш раз в 60 с в services/clients.js). Поэтому
-- репозитории перед записью делают INSERT OR IGNORE в clients.
CREATE TABLE IF NOT EXISTS timecodes (
  client_id  TEXT NOT NULL,
  hash       TEXT NOT NULL,
  file_id    TEXT NOT NULL,
  timecode   REAL,
  duration   REAL,
  updated_at INTEGER,
  PRIMARY KEY (client_id, hash, file_id),
  FOREIGN KEY (client_id) REFERENCES clients(client_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS media_prefs (
  client_id      TEXT NOT NULL,
  hash           TEXT NOT NULL,
  file_id        TEXT NOT NULL,
  audio_track    INTEGER,
  subtitle_track INTEGER,
  updated_at     INTEGER,
  PRIMARY KEY (client_id, hash, file_id),
  FOREIGN KEY (client_id) REFERENCES clients(client_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS history (
  client_id   TEXT NOT NULL,
  tmdb_id     TEXT NOT NULL,
  media_type  TEXT NOT NULL,
  title       TEXT,
  poster_path TEXT,
  watched_at  INTEGER,
  PRIMARY KEY (client_id, tmdb_id, media_type),
  FOREIGN KEY (client_id) REFERENCES clients(client_id) ON DELETE CASCADE
);

-- Время последнего изменения истории, по клиенту. Отдельно от watched_at:
-- routes/history.js отдаёт lastUpdated наружу, и после удаления записи он
-- должен сдвигаться, а MAX(watched_at) в этом случае показал бы время
-- предыдущего просмотра — для синхронизации это разные вещи.
CREATE TABLE IF NOT EXISTS history_meta (
  client_id    TEXT PRIMARY KEY,
  last_updated INTEGER,
  FOREIGN KEY (client_id) REFERENCES clients(client_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS traffic (
  client_id    TEXT NOT NULL,
  month        TEXT NOT NULL,
  bytes        INTEGER DEFAULT 0,
  last_updated INTEGER,
  PRIMARY KEY (client_id, month)
);

CREATE TABLE IF NOT EXISTS sync_codes (
  code       TEXT PRIMARY KEY,
  client_id  TEXT,
  created_at INTEGER,
  expires_at INTEGER
);

CREATE TABLE IF NOT EXISTS file_info (
  hash      TEXT NOT NULL,
  file_id   TEXT NOT NULL,
  payload   TEXT NOT NULL,
  cached_at INTEGER,
  PRIMARY KEY (hash, file_id)
);

CREATE TABLE IF NOT EXISTS tmdb_basic (
  media_type TEXT NOT NULL,
  tmdb_id    TEXT NOT NULL,
  payload    TEXT NOT NULL,
  cached_at  INTEGER,
  PRIMARY KEY (media_type, tmdb_id)
);

CREATE TABLE IF NOT EXISTS tmdb_details (
  media_type TEXT NOT NULL,
  tmdb_id    TEXT NOT NULL,
  payload    TEXT NOT NULL,
  cached_at  INTEGER,
  PRIMARY KEY (media_type, tmdb_id)
);

-- Кэш полной пробы ffprobe (v3). Прежде на одно включение приходилось три
-- пробы по сети (одна в /api/file/info и две в /hls/stream), а их результат
-- жил только в памяти и пропадал при перезапуске. Теперь проба одна, и по
-- торрент-файлу (ключ ts:<hash>:<fileId>) она переживает перезапуск: содержимое
-- раздачи не меняется.
CREATE TABLE IF NOT EXISTS probe_cache (
  key       TEXT PRIMARY KEY,
  payload   TEXT NOT NULL,
  cached_at INTEGER
);

-- Каталоги релизов (v2). Одна строка на каталог: данные приходят и отдаются
-- целиком, выборок по полям нет, поэтому payload — готовый JSON-текст.
-- etag — sha1 содержимого: updated_at двигается только при реальном
-- изменении, и клиент не перекачивает каталог каждые 6 часов впустую.
CREATE TABLE IF NOT EXISTS catalogs (
  name       TEXT PRIMARY KEY,
  payload    TEXT NOT NULL,
  etag       TEXT NOT NULL,
  item_count INTEGER,
  size       INTEGER,
  updated_at INTEGER,
  checked_at INTEGER
);

-- Учётные записи (v4). role (v5): 'admin' — вход в админку /potate и
-- управление доступом, 'user' — только сам TorrStream. Колонку в старую БД
-- добавляет migrate() ниже: CREATE TABLE IF NOT EXISTS существующую таблицу
-- не меняет. Данные пользователя лежат не здесь, а в тех же
-- таблицах по client_id: у учётки свой идентификатор данных data_id, и
-- устройство после входа работает под ним как под своим clientId (так же
-- устроена синхронизация по коду). Таблицы timecodes/history/... от этого не
-- меняются, а нативная часть Android берёт clientId из localStorage страницы.
--
-- login — как ввёл человек, login_lc — для уникальности без учёта регистра.
-- password_hash — scrypt с солью (services/accounts.js); сам пароль нигде не
-- хранится, поэтому восстановление даёт задать новый, а не показывает старый.
-- recovery_hash — sha256 кода восстановления: по нему ищем учётку, код
-- высокоэнтропийный, соль не нужна.
CREATE TABLE IF NOT EXISTS users (
  user_id       INTEGER PRIMARY KEY AUTOINCREMENT,
  login         TEXT NOT NULL,
  login_lc      TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  recovery_hash TEXT NOT NULL UNIQUE,
  data_id       TEXT NOT NULL UNIQUE,
  created_at    INTEGER,
  last_login    INTEGER,
  role          TEXT NOT NULL DEFAULT 'user'
);

-- Сессии: на устройстве лежит случайный токен, здесь — его sha256. Утечка БД
-- не даёт войти чужими токенами. Выход удаляет строку, смена пароля — все
-- сессии учётки.
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id    INTEGER NOT NULL,
  created_at INTEGER,
  last_seen  INTEGER,
  user_agent TEXT,
  FOREIGN KEY (user_id) REFERENCES users(user_id) ON DELETE CASCADE
);

-- Трейлеры RuTube (v6): какой ролик нашёлся для фильма. Поиск трейлера — это
-- запрос к поиску RuTube и до трёх play/options на сравнение качества; с
-- готовым id ролика остаётся один play/options. Храним id, а не ссылку на
-- плейлист: в той токен (guids), она со временем перестаёт открываться.
-- video_id NULL — искали и не нашли (такая запись живёт недолго, routes/trailers.js).
CREATE TABLE IF NOT EXISTS trailers (
  media_type TEXT NOT NULL,
  tmdb_id    TEXT NOT NULL,
  video_id   TEXT,
  title      TEXT,
  cached_at  INTEGER,
  PRIMARY KEY (media_type, tmdb_id)
);

-- Таймкоды по фильму / серии TMDB (v7). Один и тот же фильм бывает в разных
-- раздачах (4K, 1080p, другая озвучка), и таймкод по hash+file_id у каждой
-- свой: начал в 4K, переключился на 1080p — и смотри сначала. Здесь — общий
-- таймкод самого фильма или серии, по ключу media_key:
--   movie:<tmdb_id>  |  tv:<tmdb_id>:<сезон>:<серия>
-- hash/file_id — откуда он записан последним (для отладки и админки).
CREATE TABLE IF NOT EXISTS media_timecodes (
  client_id  TEXT NOT NULL,
  media_key  TEXT NOT NULL,
  timecode   REAL,
  duration   REAL,
  hash       TEXT,
  file_id    TEXT,
  updated_at INTEGER,
  PRIMARY KEY (client_id, media_key),
  FOREIGN KEY (client_id) REFERENCES clients(client_id) ON DELETE CASCADE
);

-- Какой фильм / серия лежит в файле раздачи (v7). Сообщает клиент, когда
-- открывает список файлов (он знает id TMDB и разбирает серии); дальше любое
-- сохранение по этой раздаче — в том числе из нативного плеера Android,
-- который шлёт только hash и file_id, — попадает и в media_timecodes. По
-- клиенту, а не общая на сервер: чужая ошибочная связь не должна сбивать
-- чужие таймкоды.
CREATE TABLE IF NOT EXISTS timecode_links (
  client_id  TEXT NOT NULL,
  hash       TEXT NOT NULL,
  file_id    TEXT NOT NULL,
  media_key  TEXT NOT NULL,
  updated_at INTEGER,
  PRIMARY KEY (client_id, hash, file_id),
  FOREIGN KEY (client_id) REFERENCES clients(client_id) ON DELETE CASCADE
);

-- Диагностика воспроизведения с устройств (v8): встроенный плеер Android
-- шлёт отчёт, когда ExoPlayer не справился с файлом и откатился (программный
-- декодер, PCM, libVLC) или сдался совсем. Отчёт целиком — JSON в payload;
-- колонками только то, по чему идут выборки и группировка в админке.
-- signature — «что сломалось» без устройства (вид, код ошибки, кодек):
-- одинаковые сбои на разных устройствах складываются в одну строку сводки.
CREATE TABLE IF NOT EXISTS diagnostics (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  received_at INTEGER NOT NULL,
  client_id   TEXT,
  kind        TEXT NOT NULL,
  signature   TEXT NOT NULL,
  device      TEXT,
  app_version TEXT,
  payload     TEXT NOT NULL
);

-- Мелкие служебные значения: ETag/Last-Modified архивов TMDB и т.п.
CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT
);

-- v9: данные модулей (module-loader.js → ctx.db). Ключ-значение, у каждого
-- модуля своё пространство; value — JSON. Выборка по префиксу ключа идёт
-- диапазоном по первичному ключу (module, key), отдельный индекс не нужен.
CREATE TABLE IF NOT EXISTS module_data (
  module     TEXT NOT NULL,
  key        TEXT NOT NULL,
  value      TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (module, key)
);

-- Сколько устройств каждой платформы заходило в час: у самих устройств хранится
-- только последнее обращение, прошлые часы по нему не восстановить.
-- hour — номер часа от 1970 года, строки старше двух суток удаляются.
CREATE TABLE IF NOT EXISTS visits (
  hour     INTEGER NOT NULL,
  platform TEXT NOT NULL,
  devices  INTEGER NOT NULL,
  PRIMARY KEY (hour, platform)
);

-- Избранное учёток; у гостей оно только на устройстве
CREATE TABLE IF NOT EXISTS favorites (
  client_id    TEXT NOT NULL,
  tmdb_id      TEXT NOT NULL,
  media_type   TEXT NOT NULL,
  title        TEXT,
  poster_path  TEXT,
  vote_average REAL,
  release_date TEXT,
  added_at     INTEGER,
  PRIMARY KEY (client_id, tmdb_id, media_type),
  FOREIGN KEY (client_id) REFERENCES clients(client_id) ON DELETE CASCADE
);

-- Просмотры гостей для «В тренде за неделю»: сколько раз за день, без того, кто смотрел
CREATE TABLE IF NOT EXISTS popular_views (
  day         INTEGER NOT NULL,
  media_type  TEXT NOT NULL,
  tmdb_id     TEXT NOT NULL,
  title       TEXT,
  poster_path TEXT,
  views       INTEGER NOT NULL,
  PRIMARY KEY (day, media_type, tmdb_id)
);

CREATE INDEX IF NOT EXISTS idx_timecodes_client ON timecodes(client_id);
CREATE INDEX IF NOT EXISTS idx_prefs_client     ON media_prefs(client_id);
CREATE INDEX IF NOT EXISTS idx_media_tc_client  ON media_timecodes(client_id);
CREATE INDEX IF NOT EXISTS idx_history_watched  ON history(client_id, watched_at DESC);
CREATE INDEX IF NOT EXISTS idx_traffic_month    ON traffic(month);
CREATE INDEX IF NOT EXISTS idx_sync_expires     ON sync_codes(expires_at);
CREATE INDEX IF NOT EXISTS idx_sessions_user    ON sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_diag_signature  ON diagnostics(signature);
CREATE INDEX IF NOT EXISTS idx_diag_received   ON diagnostics(received_at);
