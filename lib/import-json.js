/**
 * Импорт JSON-файлов в SQLite.
 *
 * Используется дважды:
 *   1. одноразовая миграция старых каталогов ~/.videoloop-server/* при старте;
 *   2. регулярный приём TMDB-архивов (services/tmdb.js распаковывает во
 *      временный каталог и отдаёт его сюда).
 *
 * Каталог удаляется только после сверки: число применённых строк должно
 * совпасть с числом запланированных, и ни один файл не должен упасть при
 * разборе. Иначе каталог остаётся на месте, а импорт помечается неуспешным —
 * данные не теряются даже при частично битом кэше.
 *
 * Файлы читаются и вставляются по одному внутри одной транзакции, а не
 * собираются в массив: у tmdbCacheDetails 5056 файлов на 120 МБ, и
 * предварительная раскладка их в память дала бы бессмысленный скачок RSS.
 */

const fs = require('fs');
const path = require('path');

/**
 * Разбирает имя вида `<left>_<right>`, где right — последний сегмент.
 * Для fileInfoCache: `<hash40>_<fileId>`.
 */
function splitLast(name) {
  const i = name.lastIndexOf('_');
  if (i <= 0) return null;
  return [name.slice(0, i), name.slice(i + 1)];
}

/**
 * Разбирает имя вида `<mediaType>_<id>` — mediaType это movie|tv, без
 * подчёркиваний, поэтому режем по первому.
 */
function splitFirst(name) {
  const i = name.indexOf('_');
  if (i <= 0) return null;
  return [name.slice(0, i), name.slice(i + 1)];
}

// Описания импортёров. rows() возвращает массив массивов параметров под sql,
// либо пустой массив, если файл нужно пропустить.
//
// needsClient: перед вставкой строк добавить INSERT OR IGNORE в clients.
// В данных есть осиротевшие client_id (таймкоды и предпочтения от клиентов,
// чьи файлы в clients/ уже удалены, плюс служебный android-check). При
// foreign_keys=ON без этого вся транзакция откатилась бы.
const IMPORTERS = {
  clients: {
    dirKey: 'CLIENTS_DIR',
    table: 'clients',
    // Именно ON CONFLICT DO UPDATE, а не INSERT OR REPLACE. REPLACE — это
    // DELETE+INSERT, и он спускает ON DELETE CASCADE: проверено, такая вставка
    // молча уносит все таймкоды, предпочтения и историю клиента. К моменту
    // импорта строки клиентов уже могут существовать заглушками (см.
    // needsClient ниже), так что путь конфликта здесь рабочий, а не редкий.
    sql: `INSERT INTO clients
            (client_id, first_seen, last_seen, user_agent, ip, accept_language, torrent_server, auth_enabled)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(client_id) DO UPDATE SET
            first_seen      = excluded.first_seen,
            last_seen       = excluded.last_seen,
            user_agent      = excluded.user_agent,
            ip              = excluded.ip,
            accept_language = excluded.accept_language,
            torrent_server  = excluded.torrent_server,
            auth_enabled    = excluded.auth_enabled`,
    rows: (j, base) => [[
      base, j.firstSeen ?? null, j.lastSeen ?? null, j.userAgent ?? null,
      j.ip ?? null, j.acceptLanguage ?? null,
      // У части клиентов это объект {url, authEnabled, login, password},
      // у остальных null. Храним как JSON-текст.
      j.torrentServer == null ? null : JSON.stringify(j.torrentServer),
      j.authEnabled ? 1 : 0
    ]]
  },

  timecodes: {
    dirKey: 'TIMECODES_DIR',
    table: 'timecodes',
    needsClient: (row) => row[0],
    sql: `INSERT OR REPLACE INTO timecodes
            (client_id, hash, file_id, timecode, duration, updated_at)
          VALUES (?, ?, ?, ?, ?, ?)`,
    rows: (j) => {
      if (!j.clientId || !j.hash || j.fileId === undefined) return [];
      return [[j.clientId, j.hash, String(j.fileId), j.timecode ?? null, j.duration ?? null, j.timestamp ?? null]];
    }
  },

  // audioPrefs и subtitlePrefs сливаются в одну таблицу media_prefs, причём
  // по 8 из 9 ключей они пересекаются. Поэтому не INSERT OR REPLACE (он
  // затёр бы audio_track нулём при импорте субтитров), а UPSERT, который
  // трогает только свою колонку.
  audioPrefs: {
    dirKey: 'AUDIO_PREFS_DIR',
    table: 'media_prefs',
    needsClient: (row) => row[0],
    sql: `INSERT INTO media_prefs (client_id, hash, file_id, audio_track, updated_at)
          VALUES (?, ?, ?, ?, ?)
          ON CONFLICT(client_id, hash, file_id) DO UPDATE SET
            audio_track = excluded.audio_track,
            updated_at  = MAX(COALESCE(media_prefs.updated_at, 0), COALESCE(excluded.updated_at, 0))`,
    rows: (j) => {
      if (!j.clientId || !j.hash || j.fileId === undefined) return [];
      return [[j.clientId, j.hash, String(j.fileId), j.audioTrack ?? null, j.timestamp ?? null]];
    }
  },

  subtitlePrefs: {
    dirKey: 'SUBTITLE_PREFS_DIR',
    table: 'media_prefs',
    needsClient: (row) => row[0],
    sql: `INSERT INTO media_prefs (client_id, hash, file_id, subtitle_track, updated_at)
          VALUES (?, ?, ?, ?, ?)
          ON CONFLICT(client_id, hash, file_id) DO UPDATE SET
            subtitle_track = excluded.subtitle_track,
            updated_at     = MAX(COALESCE(media_prefs.updated_at, 0), COALESCE(excluded.updated_at, 0))`,
    rows: (j) => {
      if (!j.clientId || !j.hash || j.fileId === undefined) return [];
      return [[j.clientId, j.hash, String(j.fileId), j.subtitleTrack ?? null, j.timestamp ?? null]];
    }
  },

  // Один файл — массив до 100 элементов, каждый становится строкой.
  // watchedAt не храним: во всех записях он ровно равен ISO(timestamp),
  // так что восстанавливается на чтении.
  history: {
    dirKey: 'HISTORY_DIR',
    table: 'history',
    needsClient: (row) => row[0],
    sql: `INSERT OR REPLACE INTO history
            (client_id, tmdb_id, media_type, title, poster_path, watched_at)
          VALUES (?, ?, ?, ?, ?, ?)`,
    rows: (j, base) => {
      const items = Array.isArray(j.history) ? j.history : [];
      const seen = new Set();
      const out = [];
      for (const it of items) {
        if (!it || it.tmdbId === undefined) continue;
        const tmdbId = String(it.tmdbId);
        const mediaType = it.mediaType || 'movie';
        // Внутри одного файла могли накопиться дубли — в БД у них один
        // первичный ключ, и второй INSERT OR REPLACE не увеличил бы счётчик,
        // из-за чего сверка ложно не сошлась бы. Отбрасываем заранее.
        const key = `${tmdbId}|${mediaType}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push([base, tmdbId, mediaType, it.title ?? null, it.posterPath ?? null, it.timestamp ?? null]);
      }
      return out;
    },
    // lastUpdated живёт в отдельной таблице — переносим его вместе с историей.
    after: (handle, j, base) => {
      handle.db
        .prepare('INSERT OR REPLACE INTO history_meta (client_id, last_updated) VALUES (?, ?)')
        .run(base, j.lastUpdated ?? null);
    }
  },

  traffic: {
    dirKey: 'TRAFFIC_DIR',
    table: 'traffic',
    sql: `INSERT INTO traffic (client_id, month, bytes, last_updated)
          VALUES (?, ?, ?, ?)
          ON CONFLICT(client_id, month) DO UPDATE SET
            bytes        = bytes + excluded.bytes,
            last_updated = MAX(COALESCE(traffic.last_updated, 0), COALESCE(excluded.last_updated, 0))`,
    rows: (j) => {
      if (!j.clientId || !j.month) return [];
      return [[j.clientId, j.month, j.bytes || 0, j.lastUpdated ?? null]];
    }
  },

  sync: {
    dirKey: 'SYNC_DIR',
    table: 'sync_codes',
    sql: `INSERT OR REPLACE INTO sync_codes (code, client_id, created_at, expires_at)
          VALUES (?, ?, ?, ?)`,
    rows: (j, base) => [[String(j.code ?? base), j.clientId ?? null, j.createdAt ?? null, j.expiresAt ?? null]]
  },

  fileInfoCache: {
    dirKey: 'FILE_INFO_CACHE_DIR',
    table: 'file_info',
    accept: (base) => base.includes('_'),
    sql: `INSERT OR REPLACE INTO file_info (hash, file_id, payload, cached_at)
          VALUES (?, ?, ?, ?)`,
    rows: (j, base) => {
      const parts = splitLast(base);
      if (!parts) return [];
      const payload = j.data !== undefined ? j.data : j;
      return [[parts[0], parts[1], JSON.stringify(payload), j.timestamp ?? null]];
    }
  },

  // Обёртка {data, timestamp} разворачивается: getFromCache отдавал
  // data.data, значит в payload кладём именно внутренний объект.
  //
  // accept отсекает посторонние файлы: в tmdbCache/ рядом с записями кэша
  // лежит нулевой tmdbCache.json — остаток скачивания архива. Без фильтра
  // он падал на разборе и портил сверку.
  tmdbCache: {
    dirKey: 'TMDB_CACHE_DIR',
    table: 'tmdb_basic',
    accept: (base) => /^(movie|tv)_\d+$/.test(base),
    sql: `INSERT OR REPLACE INTO tmdb_basic (media_type, tmdb_id, payload, cached_at)
          VALUES (?, ?, ?, ?)`,
    rows: (j, base) => {
      const parts = splitFirst(base);
      if (!parts) return [];
      const payload = j.data !== undefined ? j.data : j;
      return [[parts[0], parts[1], JSON.stringify(payload), j.timestamp ?? null]];
    }
  },

  // Детали лежат сырым объектом TMDB, без обёртки и без timestamp.
  // Храним минифицированный JSON: routes/tmdb.js отдавал их через res.json(),
  // то есть уже без отступов, — так ответ остаётся байт-в-байт прежним,
  // а БД выходит примерно на 8% меньше.
  tmdbCacheDetails: {
    dirKey: 'TMDB_DETAIL_CACHE_DIR',
    table: 'tmdb_details',
    accept: (base) => /^(movie|tv)_\d+$/.test(base),
    sql: `INSERT OR REPLACE INTO tmdb_details (media_type, tmdb_id, payload, cached_at)
          VALUES (?, ?, ?, ?)`,
    rows: (j, base, now) => {
      const parts = splitFirst(base);
      if (!parts) return [];
      return [[parts[0], parts[1], JSON.stringify(j), now]];
    }
  }
};

/**
 * Импортирует один каталог.
 *
 * @param {object} handle    результат openDatabase()
 * @param {string} name      ключ из IMPORTERS
 * @param {string} dir       откуда читать
 * @param {object} [options] { removeOnSuccess = true, quiet = false }
 * @returns {{ ok: boolean, skipped?: boolean, files: number, failed: number, planned: number, applied: number, ms: number }}
 */
function importDirectory(handle, name, dir, options = {}) {
  const { removeOnSuccess = true, quiet = false } = options;
  const spec = IMPORTERS[name];
  if (!spec) throw new Error(`Неизвестный импортёр: ${name}`);

  if (!dir || !fs.existsSync(dir)) {
    return { ok: true, skipped: true, files: 0, failed: 0, planned: 0, applied: 0, ms: 0 };
  }

  const started = process.hrtime.bigint();
  const all = fs.readdirSync(dir).filter((f) => f.endsWith('.json'));
  // Посторонние файлы (артефакты скачивания и прочее) отбрасываем до разбора,
  // иначе они пошли бы в счётчик ошибок и заблокировали удаление каталога.
  const files = spec.accept ? all.filter((f) => spec.accept(f.slice(0, -5))) : all;
  const ignored = all.length - files.length;

  // Пустой каталог — считаем успехом: импортировать нечего, каталог убираем.
  if (files.length === 0) {
    if (removeOnSuccess) removeDirectory(dir);
    return { ok: true, files: 0, failed: 0, planned: 0, applied: 0, ms: 0 };
  }

  const now = Date.now();
  const insert = handle.db.prepare(spec.sql);
  const ensureClient = spec.needsClient
    ? handle.db.prepare('INSERT OR IGNORE INTO clients (client_id) VALUES (?)')
    : null;

  let planned = 0;
  let applied = 0;
  let failed = 0;
  const errors = [];

  try {
    handle.transaction(() => {
      let processed = 0;
      for (const file of files) {
        const base = file.slice(0, -5);
        let rows;
        let parsed;
        try {
          const text = fs.readFileSync(path.join(dir, file), 'utf8');
          parsed = JSON.parse(text);
          rows = spec.rows(parsed, base, now);
        } catch (e) {
          failed++;
          if (errors.length < 5) errors.push(`${file}: ${e.message}`);
          continue;
        }
        for (const row of rows) {
          planned++;
          if (ensureClient) {
            const clientId = spec.needsClient(row);
            if (clientId) ensureClient.run(clientId);
          }
          applied += insert.run(...row).changes;
        }
        // Побочная запись, не участвующая в сверке строк (history_meta).
        if (spec.after) {
          if (ensureClient) ensureClient.run(base);
          spec.after(handle, parsed, base);
        }
        processed++;
        if (!quiet && files.length > 2000 && processed % 2000 === 0) {
          console.log(`   … ${processed}/${files.length}`);
        }
      }
    });
  } catch (e) {
    const ms = Number(process.hrtime.bigint() - started) / 1e6;
    console.error(`❌ Импорт ${name}: транзакция откатилась — ${e.message}`);
    return { ok: false, files: files.length, failed, planned, applied: 0, ms, error: e.message };
  }

  const ms = Number(process.hrtime.bigint() - started) / 1e6;
  const ok = failed === 0 && applied === planned;

  if (!quiet) {
    const stamp = ok ? '✅' : '⚠️';
    const skipNote = ignored ? `, пропущено посторонних ${ignored}` : '';
    console.log(`${stamp} ${name}: файлов ${files.length}, строк ${applied}/${planned}${skipNote}, ${ms.toFixed(0)} мс`);
  }
  if (failed > 0) {
    console.error(`   не разобрано файлов: ${failed}${errors.length ? ' — ' + errors.join('; ') : ''}`);
  }
  if (applied !== planned) {
    console.error(`   сверка не сошлась: применено ${applied}, ожидалось ${planned} — каталог оставлен`);
  }

  if (ok && removeOnSuccess) removeDirectory(dir);
  return { ok, files: files.length, failed, planned, applied, ms };
}

function removeDirectory(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch (e) {
    console.error(`⚠️ Не удалось удалить ${dir}: ${e.message}`);
  }
}

/**
 * Одноразовая миграция всех старых каталогов. Идемпотентна: уже импортированных
 * (то есть удалённых) каталогов просто нет, и они пропускаются.
 *
 * clients идёт первым намеренно — остальные таблицы ссылаются на него по
 * внешнему ключу.
 */
function importLegacyDirectories(handle, config) {
  const order = [
    'clients', 'timecodes', 'audioPrefs', 'subtitlePrefs', 'history',
    'traffic', 'sync', 'fileInfoCache', 'tmdbCache', 'tmdbCacheDetails'
  ];

  const pending = order.filter((name) => {
    const dir = config[IMPORTERS[name].dirKey];
    return dir && fs.existsSync(dir);
  });

  if (pending.length === 0) return { migrated: false, results: {} };

  console.log(`📥 Миграция JSON → SQLite: ${pending.length} каталог(ов)`);
  const started = process.hrtime.bigint();
  const results = {};
  let allOk = true;

  for (const name of pending) {
    const result = importDirectory(handle, name, config[IMPORTERS[name].dirKey]);
    results[name] = result;
    if (!result.ok) allOk = false;
  }

  const ms = Number(process.hrtime.bigint() - started) / 1e6;
  const totalRows = Object.values(results).reduce((sum, r) => sum + r.applied, 0);
  console.log(`📥 Миграция завершена: ${totalRows} строк за ${(ms / 1000).toFixed(1)} с, БД ${(handle.fileSize() / 1048576).toFixed(1)} МБ`);
  if (!allOk) {
    console.error('⚠️ Часть каталогов импортирована не полностью и оставлена на диске — см. сообщения выше');
  }

  return { migrated: true, ok: allOk, results };
}

module.exports = { importDirectory, importLegacyDirectories, IMPORTERS };
