/**
 * Доменные репозитории над SQLite.
 *
 * Заменяют шесть обезличенных createJsonStore из lib/context.js. Публичные
 * контракты сервисов при этом не меняются: репозитории отдают те же объекты,
 * что раньше лежали в JSON-файлах (clientId/hash/fileId/timestamp и прочее),
 * поэтому ни один файл в routes/ переписывать не пришлось.
 *
 * Все выражения готовятся один раз при создании и переиспользуются.
 *
 * Про clients и внешние ключи. Записи в timecodes, media_prefs и history
 * ссылаются на clients по FK, а клиенты пишутся отложенно (флаш раз в 60 с в
 * services/clients.js). Поэтому перед такой записью выполняется
 * INSERT OR IGNORE в clients: без него таймкод от только что появившегося
 * клиента упал бы по FK и потерялся. В данных, кстати, уже есть осиротевшие
 * client_id — заглушки нужны и для них.
 *
 * Про clients и REPLACE. Обновление клиента идёт только через
 * ON CONFLICT DO UPDATE. INSERT OR REPLACE здесь недопустим: это DELETE+INSERT,
 * он спускает ON DELETE CASCADE и стирает все таймкоды, предпочтения и историю
 * клиента — на флаше раз в минуту это была бы непрерывная потеря данных.
 */

const MAX_HISTORY = 100;
const TMDB_BASIC_TTL = 7 * 24 * 60 * 60 * 1000;

function createRepositories(handle) {
  const { db, transaction } = handle;
  const q = (sql) => db.prepare(sql);

  // Общая на все репозитории страховка внешнего ключа.
  const ensureClientRow = q('INSERT OR IGNORE INTO clients (client_id) VALUES (?)');

  // ---------------------------------------------------------------- clients

  const S = {
    clientGet: q('SELECT * FROM clients WHERE client_id = ?'),
    clientAll: q('SELECT * FROM clients'),
    clientDelete: q('DELETE FROM clients WHERE client_id = ?'),
    clientUpsert: q(`INSERT INTO clients
        (client_id, first_seen, last_seen, user_agent, ip, accept_language, torrent_server, auth_enabled)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(client_id) DO UPDATE SET
        first_seen      = excluded.first_seen,
        last_seen       = excluded.last_seen,
        user_agent      = excluded.user_agent,
        ip              = excluded.ip,
        accept_language = excluded.accept_language,
        torrent_server  = excluded.torrent_server,
        auth_enabled    = excluded.auth_enabled`),

    tcGet: q('SELECT * FROM timecodes WHERE client_id = ? AND hash = ? AND file_id = ?'),
    tcByClient: q('SELECT * FROM timecodes WHERE client_id = ?'),
    tcSave: q(`INSERT INTO timecodes (client_id, hash, file_id, timecode, duration, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(client_id, hash, file_id) DO UPDATE SET
        timecode = excluded.timecode, duration = excluded.duration, updated_at = excluded.updated_at`),
    tcDelete: q('DELETE FROM timecodes WHERE client_id = ? AND hash = ? AND file_id = ?'),
    tcDeleteClient: q('DELETE FROM timecodes WHERE client_id = ?'),

    // Таймкод по фильму/серии TMDB и связь файла раздачи с ним (v7, lib/db.js)
    mtGet: q('SELECT * FROM media_timecodes WHERE client_id = ? AND media_key = ?'),
    mtSave: q(`INSERT INTO media_timecodes (client_id, media_key, timecode, duration, hash, file_id, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(client_id, media_key) DO UPDATE SET
        timecode = excluded.timecode, duration = excluded.duration,
        hash = excluded.hash, file_id = excluded.file_id, updated_at = excluded.updated_at`),
    // Последняя просмотренная серия сериала: ключи tv:<id>:<s>:<e> по префиксу
    mtLatestByPrefix: q(`SELECT * FROM media_timecodes WHERE client_id = ? AND media_key LIKE ?
      ORDER BY updated_at DESC LIMIT 1`),
    mtDelete: q('DELETE FROM media_timecodes WHERE client_id = ? AND media_key = ?'),
    mtDeleteClient: q('DELETE FROM media_timecodes WHERE client_id = ?'),
    lnkGet: q('SELECT media_key FROM timecode_links WHERE client_id = ? AND hash = ? AND file_id = ?'),
    lnkSet: q(`INSERT INTO timecode_links (client_id, hash, file_id, media_key, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(client_id, hash, file_id) DO UPDATE SET
        media_key = excluded.media_key, updated_at = excluded.updated_at`),
    lnkDeleteClient: q('DELETE FROM timecode_links WHERE client_id = ?'),

    prefGet: q('SELECT * FROM media_prefs WHERE client_id = ? AND hash = ? AND file_id = ?'),
    // Последний выбор по раздаче — для серий, где своей настройки ещё нет.
    // Идёт по префиксу первичного ключа (client_id, hash).
    prefLatestAudio: q(`SELECT file_id, audio_track FROM media_prefs
      WHERE client_id = ? AND hash = ? AND audio_track IS NOT NULL
      ORDER BY updated_at DESC LIMIT 1`),
    prefLatestSubtitle: q(`SELECT file_id, subtitle_track FROM media_prefs
      WHERE client_id = ? AND hash = ? AND subtitle_track IS NOT NULL
      ORDER BY updated_at DESC LIMIT 1`),
    prefSaveAudio: q(`INSERT INTO media_prefs (client_id, hash, file_id, audio_track, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(client_id, hash, file_id) DO UPDATE SET
        audio_track = excluded.audio_track, updated_at = excluded.updated_at`),
    prefSaveSubtitle: q(`INSERT INTO media_prefs (client_id, hash, file_id, subtitle_track, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(client_id, hash, file_id) DO UPDATE SET
        subtitle_track = excluded.subtitle_track, updated_at = excluded.updated_at`),
    prefClearAudio: q('UPDATE media_prefs SET audio_track = NULL WHERE client_id = ? AND hash = ? AND file_id = ? AND audio_track IS NOT NULL'),
    prefClearAudioByClient: q('UPDATE media_prefs SET audio_track = NULL WHERE client_id = ? AND audio_track IS NOT NULL'),
    prefClearSubtitleByClient: q('UPDATE media_prefs SET subtitle_track = NULL WHERE client_id = ? AND subtitle_track IS NOT NULL'),
    prefDropEmpty: q('DELETE FROM media_prefs WHERE audio_track IS NULL AND subtitle_track IS NULL'),

    // rowid DESC — тайбрейкер к watched_at. Два добавления в одну миллисекунду
    // дают одинаковый watched_at, и порядок между ними иначе не определён:
    // SQLite вернул бы их в порядке вставки, то есть старое сверху. Прежняя
    // реализация делала unshift, и новое всегда оказывалось первым — rowid
    // это воспроизводит.
    histByClient: q('SELECT * FROM history WHERE client_id = ? ORDER BY watched_at DESC, rowid DESC'),
    histUpsert: q(`INSERT INTO history (client_id, tmdb_id, media_type, title, poster_path, watched_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(client_id, tmdb_id, media_type) DO UPDATE SET
        title = excluded.title, poster_path = excluded.poster_path, watched_at = excluded.watched_at`),
    histDeleteOne: q('DELETE FROM history WHERE client_id = ? AND tmdb_id = ? AND media_type = ?'),
    histDeleteClient: q('DELETE FROM history WHERE client_id = ?'),
    histTrim: q(`DELETE FROM history WHERE client_id = ? AND rowid NOT IN (
      SELECT rowid FROM history WHERE client_id = ? ORDER BY watched_at DESC, rowid DESC LIMIT ${MAX_HISTORY})`),
    histMetaGet: q('SELECT last_updated FROM history_meta WHERE client_id = ?'),
    histMetaSet: q('INSERT OR REPLACE INTO history_meta (client_id, last_updated) VALUES (?, ?)'),
    histStatsCounts: q('SELECT client_id, COUNT(*) AS total FROM history GROUP BY client_id'),
    histStatsMeta: q('SELECT client_id, last_updated FROM history_meta'),
    // rowid протаскивается наружу под именем rid: у производной таблицы
    // (подзапроса) своего rowid нет, он есть только у настоящей — иначе
    // внешний ORDER BY падает с "no such column: rowid".
    histStatsRecent: q(`SELECT client_id, tmdb_id, media_type, title, watched_at FROM (
        SELECT *, rowid AS rid, ROW_NUMBER() OVER (PARTITION BY client_id ORDER BY watched_at DESC, rowid DESC) AS rn FROM history
      ) WHERE rn <= 5 ORDER BY client_id, watched_at DESC, rid DESC`),

    fiGet: q('SELECT payload FROM file_info WHERE hash = ? AND file_id = ?'),
    fiSet: q('INSERT OR REPLACE INTO file_info (hash, file_id, payload, cached_at) VALUES (?, ?, ?, ?)'),

    trAdd: q(`INSERT INTO traffic (client_id, month, bytes, last_updated) VALUES (?, ?, ?, ?)
      ON CONFLICT(client_id, month) DO UPDATE SET
        bytes = bytes + excluded.bytes, last_updated = excluded.last_updated`),
    trMonths: q('SELECT DISTINCT month FROM traffic ORDER BY month DESC'),
    trByMonth: q('SELECT client_id, bytes FROM traffic WHERE month = ?'),
    trByClient: q('SELECT month, bytes FROM traffic WHERE client_id = ?'),

    syncGet: q('SELECT * FROM sync_codes WHERE code = ?'),
    syncInsert: q('INSERT OR IGNORE INTO sync_codes (code, client_id, created_at, expires_at) VALUES (?, ?, ?, ?)'),
    syncDelete: q('DELETE FROM sync_codes WHERE code = ?'),
    syncPurge: q('DELETE FROM sync_codes WHERE expires_at IS NOT NULL AND expires_at < ?'),

    tbGet: q('SELECT payload, cached_at FROM tmdb_basic WHERE media_type = ? AND tmdb_id = ?'),
    tbSet: q('INSERT OR REPLACE INTO tmdb_basic (media_type, tmdb_id, payload, cached_at) VALUES (?, ?, ?, ?)'),
    tbIds: q('SELECT tmdb_id FROM tmdb_basic WHERE media_type = ? AND cached_at > ?'),

    tdGet: q('SELECT payload, cached_at FROM tmdb_details WHERE media_type = ? AND tmdb_id = ?'),
    tdAges: q('SELECT media_type, tmdb_id, cached_at FROM tmdb_details'),
    tbAllIds: q('SELECT media_type, tmdb_id FROM tmdb_basic'),
    tdSet: q('INSERT OR REPLACE INTO tmdb_details (media_type, tmdb_id, payload, cached_at) VALUES (?, ?, ?, ?)'),

    tlGet: q('SELECT video_id, title, cached_at FROM trailers WHERE media_type = ? AND tmdb_id = ?'),
    tlSet: q('INSERT OR REPLACE INTO trailers (media_type, tmdb_id, video_id, title, cached_at) VALUES (?, ?, ?, ?, ?)'),
    tlDelete: q('DELETE FROM trailers WHERE media_type = ? AND tmdb_id = ?'),

    userByLogin: q('SELECT * FROM users WHERE login_lc = ?'),
    userById: q('SELECT * FROM users WHERE user_id = ?'),
    userByDataId: q('SELECT user_id FROM users WHERE data_id = ?'),
    userByRecovery: q('SELECT * FROM users WHERE recovery_hash = ?'),
    userInsert: q(`INSERT INTO users (login, login_lc, password_hash, recovery_hash, data_id, created_at, last_login, role)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`),
    userList: q('SELECT user_id, login, role, created_at, last_login FROM users ORDER BY login_lc'),
    userListData: q('SELECT user_id, login, role, data_id, last_login FROM users'),
    userSetRole: q('UPDATE users SET role = ? WHERE user_id = ?'),
    userDelete: q('DELETE FROM users WHERE user_id = ?'),
    userCountAdmins: q("SELECT COUNT(*) AS n FROM users WHERE role = 'admin'"),
    userSetPassword: q('UPDATE users SET password_hash = ? WHERE user_id = ?'),
    userTouchLogin: q('UPDATE users SET last_login = ? WHERE user_id = ?'),

    sessInsert: q('INSERT INTO sessions (token_hash, user_id, created_at, last_seen, user_agent) VALUES (?, ?, ?, ?, ?)'),
    sessGet: q(`SELECT s.token_hash, s.user_id, s.last_seen, u.login, u.data_id, u.role
      FROM sessions s JOIN users u ON u.user_id = s.user_id WHERE s.token_hash = ?`),
    sessTouch: q('UPDATE sessions SET last_seen = ? WHERE token_hash = ?'),
    sessDelete: q('DELETE FROM sessions WHERE token_hash = ?'),
    sessDeleteUser: q('DELETE FROM sessions WHERE user_id = ?'),
    sessListAll: q('SELECT user_id, created_at, last_seen, user_agent FROM sessions ORDER BY last_seen DESC'),

    // Слияние данных устройства в учётку: копия строк from -> to, при
    // совпадении ключа побеждает более свежая запись. Строки устройства не
    // трогаются — после выхода оно возвращается к своим данным.
    mergeTimecodes: q(`INSERT INTO timecodes (client_id, hash, file_id, timecode, duration, updated_at)
      SELECT ?, hash, file_id, timecode, duration, updated_at FROM timecodes WHERE client_id = ?
      ON CONFLICT(client_id, hash, file_id) DO UPDATE SET
        timecode = excluded.timecode, duration = excluded.duration, updated_at = excluded.updated_at
      WHERE COALESCE(excluded.updated_at, 0) > COALESCE(timecodes.updated_at, 0)`),
    mergeMediaTimecodes: q(`INSERT INTO media_timecodes (client_id, media_key, timecode, duration, hash, file_id, updated_at)
      SELECT ?, media_key, timecode, duration, hash, file_id, updated_at FROM media_timecodes WHERE client_id = ?
      ON CONFLICT(client_id, media_key) DO UPDATE SET
        timecode = excluded.timecode, duration = excluded.duration,
        hash = excluded.hash, file_id = excluded.file_id, updated_at = excluded.updated_at
      WHERE COALESCE(excluded.updated_at, 0) > COALESCE(media_timecodes.updated_at, 0)`),
    mergeLinks: q(`INSERT INTO timecode_links (client_id, hash, file_id, media_key, updated_at)
      SELECT ?, hash, file_id, media_key, updated_at FROM timecode_links WHERE client_id = ?
      ON CONFLICT(client_id, hash, file_id) DO UPDATE SET
        media_key = excluded.media_key, updated_at = excluded.updated_at
      WHERE COALESCE(excluded.updated_at, 0) > COALESCE(timecode_links.updated_at, 0)`),
    mergePrefs: q(`INSERT INTO media_prefs (client_id, hash, file_id, audio_track, subtitle_track, updated_at)
      SELECT ?, hash, file_id, audio_track, subtitle_track, updated_at FROM media_prefs WHERE client_id = ?
      ON CONFLICT(client_id, hash, file_id) DO UPDATE SET
        audio_track = COALESCE(excluded.audio_track, media_prefs.audio_track),
        subtitle_track = COALESCE(excluded.subtitle_track, media_prefs.subtitle_track),
        updated_at = excluded.updated_at
      WHERE COALESCE(excluded.updated_at, 0) > COALESCE(media_prefs.updated_at, 0)`),
    mergeHistory: q(`INSERT INTO history (client_id, tmdb_id, media_type, title, poster_path, watched_at)
      SELECT ?, tmdb_id, media_type, title, poster_path, watched_at FROM history WHERE client_id = ?
      ON CONFLICT(client_id, tmdb_id, media_type) DO UPDATE SET
        title = excluded.title, poster_path = excluded.poster_path, watched_at = excluded.watched_at
      WHERE COALESCE(excluded.watched_at, 0) > COALESCE(history.watched_at, 0)`)
  };

  // Порядок ключей повторяет прежние JSON-файлы клиентов — объект уходит
  // наружу через /api/status и админку.
  function rowToClient(r) {
    return {
      firstSeen: r.first_seen,
      userAgent: r.user_agent,
      ip: r.ip,
      acceptLanguage: r.accept_language,
      lastSeen: r.last_seen,
      torrentServer: r.torrent_server === null ? null : safeParse(r.torrent_server),
      authEnabled: r.auth_enabled === 1
    };
  }

  function safeParse(text) {
    try {
      return JSON.parse(text);
    } catch (e) {
      return null;
    }
  }

  const clients = {
    ensure(clientId) {
      ensureClientRow.run(clientId);
    },
    get(clientId) {
      const row = S.clientGet.get(clientId);
      return row ? rowToClient(row) : null;
    },
    upsert(clientId, data) {
      S.clientUpsert.run(
        clientId,
        data.firstSeen ?? null,
        data.lastSeen ?? null,
        data.userAgent ?? null,
        data.ip ?? null,
        data.acceptLanguage ?? null,
        data.torrentServer == null ? null : JSON.stringify(data.torrentServer),
        data.authEnabled ? 1 : 0
      );
      return true;
    },
    delete(clientId) {
      return S.clientDelete.run(clientId).changes > 0;
    },
    /** Все клиенты как объект {clientId: data} — форма прежнего entries(). */
    all() {
      const out = {};
      for (const row of S.clientAll.all()) out[row.client_id] = rowToClient(row);
      return out;
    }
  };

  // -------------------------------------------------------------- timecodes

  function rowToTimecode(r) {
    return {
      clientId: r.client_id,
      hash: r.hash,
      fileId: r.file_id,
      timecode: r.timecode,
      duration: r.duration,
      timestamp: r.updated_at
    };
  }

  function rowToMedia(r) {
    return { mediaKey: r.media_key, hash: r.hash, fileId: r.file_id, timecode: r.timecode, duration: r.duration, timestamp: r.updated_at };
  }

  const timecodes = {
    get(clientId, hash, fileId) {
      const row = S.tcGet.get(clientId, hash, String(fileId));
      return row ? rowToTimecode(row) : null;
    },
    save(clientId, hash, fileId, timecode, duration) {
      transaction(() => {
        ensureClientRow.run(clientId);
        S.tcSave.run(clientId, hash, String(fileId), timecode, duration ?? null, Date.now());
      });
      return true;
    },
    delete(clientId, hash, fileId) {
      return S.tcDelete.run(clientId, hash, String(fileId)).changes > 0;
    },
    deleteByClient(clientId) {
      return transaction(() => {
        S.mtDeleteClient.run(clientId);
        S.lnkDeleteClient.run(clientId);
        return S.tcDeleteClient.run(clientId).changes;
      });
    },
    /** Заменяет прежний рукописный индекс clientId -> Set<ключ>. */
    listByClient(clientId) {
      return S.tcByClient.all(clientId).map(rowToTimecode);
    },

    // --- по фильму / серии TMDB (media_key, см. lib/db.js) ---

    /** Файл раздачи → фильм/серия; связь запоминается по клиенту */
    link(clientId, hash, fileId, mediaKey) {
      transaction(() => {
        ensureClientRow.run(clientId);
        S.lnkSet.run(clientId, hash, String(fileId), mediaKey, Date.now());
      });
    },
    linkedKey(clientId, hash, fileId) {
      const row = S.lnkGet.get(clientId, hash, String(fileId));
      return row ? row.media_key : null;
    },
    mediaGet(clientId, mediaKey) {
      const r = S.mtGet.get(clientId, mediaKey);
      return r ? rowToMedia(r) : null;
    },
    /** Последний общий таймкод фильма или любой серии сериала */
    mediaLatest(clientId, mediaType, tmdbId) {
      const r = mediaType === 'tv'
        ? S.mtLatestByPrefix.get(clientId, `tv:${tmdbId}:%`)
        : S.mtGet.get(clientId, `movie:${tmdbId}`);
      return r ? rowToMedia(r) : null;
    },
    /** updatedAt — когда записан сам таймкод (перенос старого своего в общий); по умолчанию сейчас */
    mediaSave(clientId, mediaKey, timecode, duration, hash, fileId, updatedAt) {
      transaction(() => {
        ensureClientRow.run(clientId);
        S.mtSave.run(clientId, mediaKey, timecode, duration ?? null, hash, String(fileId), updatedAt || Date.now());
      });
    },
    mediaDelete(clientId, mediaKey) {
      return S.mtDelete.run(clientId, mediaKey).changes > 0;
    }
  };

  // ------------------------------------------------------------ mediaPrefs
  //
  // audioPrefs и subtitlePrefs жили в двух каталогах, но описывают один и тот
  // же файл, поэтому слиты в одну строку. Отсюда два следствия:
  //  - сохранение одной дорожки не должно трогать вторую колонку (UPSERT
  //    обновляет только свою);
  //  - удаление одной дорожки не удаляет строку, а обнуляет колонку; строка
  //    уходит лишь когда пусты обе.

  const mediaPrefs = {
    // Обе дорожки за одно чтение: getAudio и getSubtitle выполняют один и тот
    // же prefGet с теми же параметрами, то есть на пару HTTP-запросов клиента
    // приходилось два одинаковых обращения к одной строке.
    get(clientId, hash, fileId) {
      const r = S.prefGet.get(clientId, hash, String(fileId));
      if (!r) return null;
      return {
        clientId: r.client_id,
        hash: r.hash,
        fileId: r.file_id,
        audioTrack: r.audio_track,
        subtitleTrack: r.subtitle_track,
        timestamp: r.updated_at
      };
    },
    /** Последние выбранные по раздаче дорожки: { audio, subtitle }, каждая — { fileId, track } или null. */
    getLatestForHash(clientId, hash) {
      const a = S.prefLatestAudio.get(clientId, hash);
      const s = S.prefLatestSubtitle.get(clientId, hash);
      return {
        audio: a ? { fileId: a.file_id, track: a.audio_track } : null,
        subtitle: s ? { fileId: s.file_id, track: s.subtitle_track } : null
      };
    },
    getAudio(clientId, hash, fileId) {
      const r = S.prefGet.get(clientId, hash, String(fileId));
      if (!r || r.audio_track === null) return null;
      return { clientId: r.client_id, hash: r.hash, fileId: r.file_id, audioTrack: r.audio_track, timestamp: r.updated_at };
    },
    saveAudio(clientId, hash, fileId, audioTrack) {
      transaction(() => {
        ensureClientRow.run(clientId);
        S.prefSaveAudio.run(clientId, hash, String(fileId), audioTrack, Date.now());
      });
      return true;
    },
    deleteAudio(clientId, hash, fileId) {
      return transaction(() => {
        const changed = S.prefClearAudio.run(clientId, hash, String(fileId)).changes;
        S.prefDropEmpty.run();
        return changed > 0;
      });
    },
    deleteAudioByClient(clientId) {
      return transaction(() => {
        const changed = S.prefClearAudioByClient.run(clientId).changes;
        S.prefDropEmpty.run();
        return changed;
      });
    },
    getSubtitle(clientId, hash, fileId) {
      const r = S.prefGet.get(clientId, hash, String(fileId));
      if (!r || r.subtitle_track === null) return null;
      return { clientId: r.client_id, hash: r.hash, fileId: r.file_id, subtitleTrack: r.subtitle_track, timestamp: r.updated_at };
    },
    saveSubtitle(clientId, hash, fileId, subtitleTrack) {
      transaction(() => {
        ensureClientRow.run(clientId);
        S.prefSaveSubtitle.run(clientId, hash, String(fileId), subtitleTrack, Date.now());
      });
      return true;
    },
    deleteSubtitleByClient(clientId) {
      return transaction(() => {
        const changed = S.prefClearSubtitleByClient.run(clientId).changes;
        S.prefDropEmpty.run();
        return changed;
      });
    }
  };

  // ---------------------------------------------------------------- history
  //
  // watchedAt не хранится: он всегда равен ISO(timestamp) — проверено на всех
  // 77 существующих записях, — поэтому восстанавливается на чтении.

  function rowToHistoryItem(r) {
    return {
      tmdbId: r.tmdb_id,
      title: r.title,
      mediaType: r.media_type,
      posterPath: r.poster_path,
      timestamp: r.watched_at,
      watchedAt: r.watched_at === null ? null : new Date(r.watched_at).toISOString()
    };
  }

  const history = {
    get(clientId) {
      const rows = S.histByClient.all(clientId);
      const meta = S.histMetaGet.get(clientId);
      return {
        history: rows.map(rowToHistoryItem),
        lastUpdated: meta ? meta.last_updated : Date.now()
      };
    },
    /**
     * Добавляет один тайтл. Прежняя реализация читала весь список,
     * искала дубль через findIndex, splice + unshift и писала файл целиком;
     * здесь это одна вставка с обновлением по конфликту плюс обрезка до 100.
     */
    add(clientId, item) {
      transaction(() => {
        ensureClientRow.run(clientId);
        S.histUpsert.run(
          clientId, String(item.tmdbId), item.mediaType,
          item.title ?? null, item.posterPath ?? null, item.timestamp
        );
        S.histTrim.run(clientId, clientId);
        S.histMetaSet.run(clientId, item.timestamp);
      });
      return true;
    },
    remove(clientId, tmdbId, mediaType) {
      return transaction(() => {
        const changed = S.histDeleteOne.run(clientId, String(tmdbId), mediaType).changes;
        if (changed > 0) {
          ensureClientRow.run(clientId);
          S.histMetaSet.run(clientId, Date.now());
        }
        return changed > 0;
      });
    },
    /** Полная замена списка — используется при очистке и прямом сохранении. */
    replace(clientId, items) {
      transaction(() => {
        ensureClientRow.run(clientId);
        S.histDeleteClient.run(clientId);
        for (const it of items.slice(0, MAX_HISTORY)) {
          if (!it || it.tmdbId === undefined) continue;
          S.histUpsert.run(
            clientId, String(it.tmdbId), it.mediaType || 'movie',
            it.title ?? null, it.posterPath ?? null, it.timestamp ?? Date.now()
          );
        }
        S.histMetaSet.run(clientId, Date.now());
      });
      return true;
    },
    /** Прежде читала весь каталог истории; теперь три запроса. */
    stats() {
      const out = {};
      for (const r of S.histStatsCounts.all()) {
        out[r.client_id] = { totalWatched: r.total, lastUpdated: undefined, recentWatched: [] };
      }
      for (const r of S.histStatsMeta.all()) {
        if (out[r.client_id]) out[r.client_id].lastUpdated = r.last_updated;
      }
      for (const r of S.histStatsRecent.all()) {
        if (!out[r.client_id]) continue;
        out[r.client_id].recentWatched.push({
          tmdbId: r.tmdb_id,
          title: r.title,
          mediaType: r.media_type,
          watchedAt: r.watched_at === null ? null : new Date(r.watched_at).toISOString()
        });
      }
      return out;
    }
  };

  // -------------------------------------------------------------- fileInfo

  const fileInfo = {
    get(hash, fileId) {
      const row = S.fiGet.get(hash, String(fileId));
      return row ? safeParse(row.payload) : null;
    },
    set(hash, fileId, data) {
      S.fiSet.run(hash, String(fileId), JSON.stringify(data), Date.now());
      return true;
    }
  };

  // --------------------------------------------------------------- traffic

  const traffic = {
    /**
     * Прибавляет байты пачкой. Прежний флаш читал файл, прибавлял и
     * перезаписывал — при двух одновременных флашах инкремент терялся.
     * Здесь прибавление идёт внутри SQL.
     */
    increment(entries) {
      if (entries.length === 0) return;
      const now = Date.now();
      transaction(() => {
        for (const e of entries) S.trAdd.run(e.clientId, e.month, e.bytes, now);
      });
    },
    months() {
      return S.trMonths.all().map((r) => r.month);
    },
    byMonth(month) {
      const out = {};
      for (const r of S.trByMonth.all(month)) out[r.client_id] = r.bytes;
      return out;
    },
    byClient(clientId) {
      const out = {};
      for (const r of S.trByClient.all(clientId)) out[r.month] = r.bytes;
      return out;
    }
  };

  // ------------------------------------------------------------ syncCodes

  const syncCodes = {
    /** false, если код уже занят — прежний признак { error: 'exists' }. */
    create(code, clientId, ttlMs) {
      const now = Date.now();
      return S.syncInsert.run(String(code), clientId, now, now + ttlMs).changes > 0;
    },
    get(code) {
      return S.syncGet.get(String(code)) || null;
    },
    delete(code) {
      return S.syncDelete.run(String(code)).changes > 0;
    },
    /**
     * Чинит живой баг: прежде удаление висело на setTimeout, который умирал
     * вместе с процессом, и просроченные коды оставались навсегда.
     */
    purgeExpired(now = Date.now()) {
      return S.syncPurge.run(now).changes;
    }
  };

  // ------------------------------------------------------------- tmdb

  const tmdbBasic = {
    /** null и по промаху, и по истечении семидневного TTL — как раньше. */
    get(mediaType, id) {
      const row = S.tbGet.get(mediaType, String(id));
      if (!row) return null;
      if (Date.now() - (row.cached_at || 0) >= TMDB_BASIC_TTL) return null;
      return safeParse(row.payload);
    },
    set(mediaType, id, data) {
      S.tbSet.run(mediaType, String(id), JSON.stringify(data), Date.now());
      return true;
    },
    /**
     * Один запрос вместо поштучной проверки наличия в cacheCatalogData.
     * TTL учитывается тем же условием, что и в get(): просроченная запись не
     * должна считаться существующей, иначе она никогда не обновится.
     */
    existingIds(mediaType) {
      const set = new Set();
      for (const r of S.tbIds.all(mediaType, Date.now() - TMDB_BASIC_TTL)) set.add(r.tmdb_id);
      return set;
    },
    /** Все записи без оглядки на TTL — список «что вообще видели» для синхронизации деталей. */
    allIds() {
      return S.tbAllIds.all().map(r => ({ type: r.media_type, id: r.tmdb_id }));
    },
    upsertMany(mediaType, entries) {
      const now = Date.now();
      transaction(() => {
        for (const e of entries) S.tbSet.run(mediaType, String(e.id), JSON.stringify(e.data), now);
      });
    }
  };

  /** Найденные трейлеры RuTube: тип + id TMDB → id ролика (null — не нашли) */
  const trailers = {
    get(mediaType, id) {
      const row = S.tlGet.get(mediaType, String(id));
      return row ? { videoId: row.video_id || null, title: row.title || null, cachedAt: row.cached_at || 0 } : null;
    },
    set(mediaType, id, videoId, title) {
      S.tlSet.run(mediaType, String(id), videoId || null, title || null, Date.now());
    },
    remove(mediaType, id) {
      S.tlDelete.run(mediaType, String(id));
    }
  };

  const tmdbDetails = {
    /**
     * Отдаёт сырой текст, а не разобранный объект: routes/tmdb.js передаёт его
     * в res.type('json').send() напрямую, минуя разбор и обратную сериализацию.
     */
    getRaw(mediaType, id) {
      const row = S.tdGet.get(mediaType, String(id));
      return row ? row.payload : null;
    },
    /** То же, что getRaw, плюс время записи — по нему решается, не пора ли обновить. */
    getEntry(mediaType, id) {
      const row = S.tdGet.get(mediaType, String(id));
      return row ? { payload: row.payload, cachedAt: row.cached_at || 0 } : null;
    },
    /** Map «movie_123» → cached_at по всей таблице: одним запросом для синхронизации. */
    ages() {
      const map = new Map();
      for (const r of S.tdAges.all()) map.set(`${r.media_type}_${r.tmdb_id}`, r.cached_at || 0);
      return map;
    },
    get(mediaType, id) {
      const raw = this.getRaw(mediaType, id);
      return raw === null ? null : safeParse(raw);
    },
    set(mediaType, id, data) {
      const payload = typeof data === 'string' ? data : JSON.stringify(data);
      S.tdSet.run(mediaType, String(id), payload, Date.now());
      return true;
    }
  };

  // ------------------------------------------------------------ probe_cache

  const P = {
    get: q('SELECT payload, cached_at FROM probe_cache WHERE key = ?'),
    set: q(`INSERT INTO probe_cache (key, payload, cached_at) VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET payload = excluded.payload, cached_at = excluded.cached_at`),
    delete: q('DELETE FROM probe_cache WHERE key = ?'),
    prune: q('DELETE FROM probe_cache WHERE cached_at < ?')
  };

  const probes = {
    /** @returns {{payload: string, cachedAt: number}|null} сырой JSON пробы */
    getRaw(key) {
      const row = P.get.get(key);
      return row ? { payload: row.payload, cachedAt: row.cached_at } : null;
    },
    set(key, payload) {
      P.set.run(key, payload, Date.now());
    },
    delete(key) {
      P.delete.run(key);
    },
    /** Чистка проб по URL (не по торрент-хэшу): они привязаны к адресу. */
    pruneOlderThan(ms) {
      return P.prune.run(Date.now() - ms).changes;
    }
  };

  // --------------------------------------------------------------- catalogs

  const C = {
    get: q('SELECT name, payload, etag, item_count, size, updated_at, checked_at FROM catalogs WHERE name = ?'),
    list: q('SELECT name, etag, item_count, size, updated_at, checked_at FROM catalogs'),
    etag: q('SELECT etag FROM catalogs WHERE name = ?'),
    touch: q('UPDATE catalogs SET checked_at = ? WHERE name = ?'),
    upsert: q(`INSERT INTO catalogs (name, payload, etag, item_count, size, updated_at, checked_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(name) DO UPDATE SET
        payload = excluded.payload, etag = excluded.etag, item_count = excluded.item_count,
        size = excluded.size, updated_at = excluded.updated_at, checked_at = excluded.checked_at`),
    // Очистка старого (services/cleanup.js). Строки без даты — с ранних версий,
    // их возраст неизвестен: считаем старыми
    cleanTimecodes: q('DELETE FROM timecodes WHERE COALESCE(updated_at, 0) < ?'),
    cleanPrefs: q('DELETE FROM media_prefs WHERE COALESCE(updated_at, 0) < ?'),
    cleanMediaTimecodes: q('DELETE FROM media_timecodes WHERE COALESCE(updated_at, 0) < ?'),
    cleanLinks: q('DELETE FROM timecode_links WHERE COALESCE(updated_at, 0) < ?'),
    // Клиент неактивен, если старше срока всё: визит, таймкоды, дорожки
    // (старые к этому моменту уже удалены — остались только свежие) и
    // история. Данные учёток (data_id) не трогаем никогда: учётка живёт, пока
    // её не удалит администратор
    staleClients: q(`SELECT c.client_id FROM clients c
      WHERE COALESCE(c.last_seen, c.first_seen, 0) < ?
        AND c.client_id NOT IN (SELECT data_id FROM users)
        AND NOT EXISTS (SELECT 1 FROM timecodes t WHERE t.client_id = c.client_id)
        AND NOT EXISTS (SELECT 1 FROM media_timecodes mt WHERE mt.client_id = c.client_id)
        AND NOT EXISTS (SELECT 1 FROM media_prefs m WHERE m.client_id = c.client_id)
        AND NOT EXISTS (SELECT 1 FROM history h WHERE h.client_id = c.client_id AND COALESCE(h.watched_at, 0) >= ?)`),
    metaGet: q('SELECT value FROM meta WHERE key = ?'),
    metaSet: q('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
  };

  const catalogs = {
    get(name) {
      return C.get.get(name) || null;
    },
    list() {
      return C.list.all();
    },
    /**
     * Записывает каталог, только если содержимое изменилось.
     * @param {number} [updatedAt] время изменения (для миграции — mtime файла)
     * @returns {boolean} true, если данные поменялись
     */
    upsertIfChanged(name, payload, etag, itemCount, updatedAt) {
      const now = Date.now();
      const row = C.etag.get(name);
      if (row && row.etag === etag) {
        C.touch.run(now, name);
        return false;
      }
      C.upsert.run(name, payload, etag, itemCount ?? null, Buffer.byteLength(payload), updatedAt || now, now);
      return true;
    }
  };

  const meta = {
    get(key) {
      const row = C.metaGet.get(key);
      return row ? row.value : null;
    },
    set(key, value) {
      C.metaSet.run(key, value == null ? null : String(value));
    }
  };

  // ----------------------------------------------------------- module_data
  //
  // Хранилище модулей (module-loader.js оборачивает его в ctx.db модуля и
  // проверяет ключи, размеры и лимиты). Префикс — диапазон [prefix, prefix+U+FFFF):
  // так выборка идёт по первичному ключу, а LIKE с экранированием не нужен.

  const MD = {
    get: q('SELECT value, updated_at FROM module_data WHERE module = ? AND key = ?'),
    set: q(`INSERT INTO module_data (module, key, value, updated_at) VALUES (?, ?, ?, ?)
      ON CONFLICT(module, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`),
    add: q('INSERT OR IGNORE INTO module_data (module, key, value, updated_at) VALUES (?, ?, ?, ?)'),
    del: q('DELETE FROM module_data WHERE module = ? AND key = ?'),
    list: q(`SELECT key, value, updated_at FROM module_data
      WHERE module = ? AND key >= ? AND key < ? ORDER BY key LIMIT ? OFFSET ?`),
    count: q('SELECT COUNT(*) AS n FROM module_data WHERE module = ? AND key >= ? AND key < ?'),
    countAll: q('SELECT COUNT(*) AS n FROM module_data WHERE module = ?')
  };
  const prefixEnd = (prefix) => prefix + '\uffff';

  const moduleData = {
    /** { value, updatedAt } или null; value — текст JSON как есть */
    get(module, key) {
      const row = MD.get.get(module, key);
      return row ? { value: row.value, updatedAt: row.updated_at } : null;
    },
    set(module, key, value) {
      MD.set.run(module, key, value, Date.now());
    },
    /** Записать, только если ключа ещё нет. true — записано */
    add(module, key, value) {
      return MD.add.run(module, key, value, Date.now()).changes > 0;
    },
    /** true — ключ был и удалён */
    delete(module, key) {
      return MD.del.run(module, key).changes > 0;
    },
    list(module, prefix, limit, offset) {
      return MD.list.all(module, prefix, prefixEnd(prefix), limit, offset)
        .map((r) => ({ key: r.key, value: r.value, updatedAt: r.updated_at }));
    },
    count(module, prefix) {
      return MD.count.get(module, prefix, prefixEnd(prefix)).n;
    },
    countAll(module) {
      return MD.countAll.get(module).n;
    },
    transaction
  };

  // ------------------------------------------------------------- accounts

  const users = {
    byLogin(loginLc) {
      return S.userByLogin.get(loginLc) || null;
    },
    byId(userId) {
      return S.userById.get(userId) || null;
    },
    /** Учётка, которой принадлежат данные под этим clientId, или null */
    byDataId(dataId) {
      return S.userByDataId.get(dataId) || null;
    },
    byRecovery(recoveryHash) {
      return S.userByRecovery.get(recoveryHash) || null;
    },
    /** null, если логин или код восстановления уже заняты (UNIQUE). */
    create({ login, loginLc, passwordHash, recoveryHash, dataId, role }) {
      const now = Date.now();
      try {
        const r = S.userInsert.run(login, loginLc, passwordHash, recoveryHash, dataId, now, now, role || 'user');
        return Number(r.lastInsertRowid);
      } catch (e) {
        if (/UNIQUE/i.test(e.message)) return null;
        throw e;
      }
    },
    setPassword(userId, passwordHash) {
      S.userSetPassword.run(passwordHash, userId);
    },
    touchLogin(userId) {
      S.userTouchLogin.run(Date.now(), userId);
    },
    /**
     * Для админки, вкладка «Клиенты»: с data_id — по нему строка клиента
     * относится к учётке (устройство после входа работает под ним).
     */
    listWithData() {
      return S.userListData.all().map((u) => ({
        userId: u.user_id, login: u.login, role: u.role || 'user', dataId: u.data_id, lastLogin: u.last_login
      }));
    },
    /** Для админки: без хешей пароля и кода восстановления. */
    list() {
      return S.userList.all().map((u) => ({
        userId: u.user_id, login: u.login, role: u.role || 'user',
        createdAt: u.created_at, lastLogin: u.last_login
      }));
    },
    setRole(userId, role) {
      return S.userSetRole.run(role, userId).changes > 0;
    },
    /** Сессии удаляются каскадом (FK); данные под data_id остаются. */
    delete(userId) {
      return S.userDelete.run(userId).changes > 0;
    },
    countAdmins() {
      return S.userCountAdmins.get().n;
    }
  };

  const sessions = {
    create(tokenHash, userId, userAgent) {
      const now = Date.now();
      S.sessInsert.run(tokenHash, userId, now, now, userAgent ?? null);
    },
    /** { userId, login, dataId } или null. */
    get(tokenHash) {
      const r = S.sessGet.get(tokenHash);
      return r ? { userId: r.user_id, login: r.login, dataId: r.data_id, role: r.role || 'user', lastSeen: r.last_seen } : null;
    },
    touch(tokenHash) {
      S.sessTouch.run(Date.now(), tokenHash);
    },
    delete(tokenHash) {
      return S.sessDelete.run(tokenHash).changes > 0;
    },
    deleteByUser(userId) {
      return S.sessDeleteUser.run(userId).changes;
    },
    /** Все сессии — устройства учёток для админки, свежие первыми */
    listAll() {
      return S.sessListAll.all().map((r) => ({
        userId: r.user_id, createdAt: r.created_at, lastSeen: r.last_seen, userAgent: r.user_agent || null
      }));
    }
  };

  const accountData = {
    /**
     * Вливает таймкоды, дорожки и историю устройства fromId в учётку toId.
     * Одна транзакция: при сбое учётка остаётся как была.
     */
    merge(fromId, toId) {
      if (!fromId || !toId || fromId === toId) return;
      transaction(() => {
        ensureClientRow.run(toId);
        S.mergeTimecodes.run(toId, fromId);
        S.mergeMediaTimecodes.run(toId, fromId);
        S.mergeLinks.run(toId, fromId);
        S.mergePrefs.run(toId, fromId);
        const moved = S.mergeHistory.run(toId, fromId).changes;
        if (moved > 0) {
          S.histTrim.run(toId, toId);
          S.histMetaSet.run(toId, Date.now());
        }
      });
    }
  };

  // ------------------------------------------------------------- очистка

  const maintenance = {
    /**
     * Удаляет таймкоды и запомненные дорожки старше cutoff и неактивных
     * клиентов (их история уходит каскадом). file_info и кэши не трогает.
     * @returns {{ timecodes: number, prefs: number, clientIds: string[] }}
     */
    cleanup(cutoff) {
      return transaction(() => {
        const tc = C.cleanTimecodes.run(cutoff).changes + C.cleanMediaTimecodes.run(cutoff).changes;
        C.cleanLinks.run(cutoff);
        const mp = C.cleanPrefs.run(cutoff).changes;
        const ids = C.staleClients.all(cutoff, cutoff).map((r) => r.client_id);
        for (const id of ids) S.clientDelete.run(id);
        return { timecodes: tc, prefs: mp, clientIds: ids };
      });
    }
  };

  return { clients, timecodes, mediaPrefs, history, fileInfo, traffic, syncCodes, tmdbBasic, tmdbDetails, trailers, catalogs, meta, probes, users, sessions, accountData, maintenance, moduleData };
}

module.exports = { createRepositories, MAX_HISTORY };
