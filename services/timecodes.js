// Ключ фильма/серии TMDB: movie:<id> | tv:<id>:<сезон>:<серия> (см. media_timecodes в lib/db.js)
const MEDIA_KEY_RE = /^(movie:\d{1,10}|tv:\d{1,10}:\d{1,4}:\d{1,5})$/;

function createTimecodesService(ctx) {
    const { repos } = ctx;

    // Рукописного индекса clientId -> Set<ключ> здесь больше нет: он
    // существовал только потому, что по каталогу файлов нельзя фильтровать.
    // Его заменил WHERE client_id = ? по индексу idx_timecodes_client.

    /*
     * Таймкод по фильму / серии TMDB.
     *
     * Свой таймкод у каждой раздачи (hash + fileId) остаётся как был — по нему
     * работают старые клиенты и прогресс серий. Сверху — общий таймкод фильма
     * или серии (media_key): его пишет любое сохранение по файлу, про который
     * известно, что в нём за фильм, а читает любая раздача того же фильма.
     * Посмотрел 20 минут в 4K — открыл 1080p, и она продолжает с 20-й минуты.
     *
     * Что в файле, сообщает клиент (mediaKey в запросе) — сервер запоминает
     * связь (timecode_links) и дальше узнаёт файл и без подсказки: так в общий
     * таймкод попадают и сохранения нативного плеера Android, который шлёт
     * только hash и fileId.
     */
    function mediaKeyFor(clientId, hash, fileId, mediaKey) {
        if (mediaKey && MEDIA_KEY_RE.test(mediaKey)) {
            if (repos.timecodes.linkedKey(clientId, hash, fileId) !== mediaKey) {
                repos.timecodes.link(clientId, hash, fileId, mediaKey);
            }
            // И при уже известной связи: так чинятся записи, связанные до этой
            // правки, — следующее открытие карточки или списка файлов
            adoptOwnTimecode(clientId, hash, fileId, mediaKey);
            return mediaKey;
        }
        return repos.timecodes.linkedKey(clientId, hash, fileId);
    }

    /*
     * Клиент назвал фильм/серию файла, а свой таймкод файла свежее общего —
     * переносим его в общий (то же, что сделало бы saveTimecode при связи). Типичный путь: фильм из поиска. Раздача только что добавлена,
     * список её файлов клиент ещё не получил и ключа не знает, так что все
     * сохранения нативного плеера шли без связи и общий таймкод не писали.
     * Связь приходила позже (карточка, «Мои торренты») — а «Продолжить
     * просмотр» на главной (getResume) читает только общий и оставался без
     * позиции, пока фильм не досмотрят ещё раз.
     */
    function adoptOwnTimecode(clientId, hash, fileId, mediaKey) {
        const own = repos.timecodes.get(clientId, hash, fileId);
        if (!own || !(own.timecode > 0)) return;
        const shared = repos.timecodes.mediaGet(clientId, mediaKey);
        if (shared && (shared.timestamp || 0) >= (own.timestamp || 0)) return;
        repos.timecodes.mediaSave(clientId, mediaKey, own.timecode, own.duration, hash, fileId, own.timestamp);
    }

    /**
     * Таймкод файла: свой или общий по фильму/серии — какой свежее. Общий
     * отдаётся в той же форме, что и свой ({timecode, duration, timestamp}),
     * так что клиенту без разницы, откуда он.
     */
    function getTimecode(clientId, hash, fileId, mediaKey) {
        const own = repos.timecodes.get(clientId, hash, fileId);
        const key = mediaKeyFor(clientId, hash, fileId, mediaKey);
        if (!key) return own;
        const shared = repos.timecodes.mediaGet(clientId, key);
        if (!shared) return own;
        if (own && (own.timestamp || 0) >= (shared.timestamp || 0)) return own;
        return {
            clientId, hash, fileId: String(fileId),
            timecode: shared.timecode, duration: shared.duration, timestamp: shared.timestamp,
            // Откуда взят: другая раздача того же фильма
            from: { hash: shared.hash, fileId: shared.fileId }
        };
    }

    function saveTimecode(clientId, hash, fileId, timecode, duration, mediaKey) {
        repos.timecodes.save(clientId, hash, fileId, timecode, duration);
        const key = mediaKeyFor(clientId, hash, fileId, mediaKey);
        if (key) repos.timecodes.mediaSave(clientId, key, timecode, duration, hash, fileId);
    }

    /**
     * Удаление — и общего таймкода, если он записан с этого же файла: иначе
     * удалённый таймкод тут же «вернулся» бы из общего. Записанный с другой
     * раздачи не трогаем — это другой просмотр.
     */
    function deleteTimecode(clientId, hash, fileId) {
        repos.timecodes.delete(clientId, hash, fileId);
        const key = repos.timecodes.linkedKey(clientId, hash, fileId);
        if (!key) return;
        const shared = repos.timecodes.mediaGet(clientId, key);
        if (shared && shared.hash === hash && String(shared.fileId) === String(fileId)) {
            repos.timecodes.mediaDelete(clientId, key);
        }
    }

    /**
     * Где остановились в фильме или сериале — для кнопки «Продолжить» на
     * главной (ряд «Продолжить просмотр», routes/history.js): раздача, файл,
     * позиция; у сериала — последняя открытая серия. null — общего таймкода нет
     * (смотрели до 1.0.56 или раздача не была сопоставлена с фильмом).
     */
    function getResume(clientId, mediaType, tmdbId) {
        if (!/^\d{1,10}$/.test(String(tmdbId))) return null;
        const m = repos.timecodes.mediaLatest(clientId, mediaType === 'tv' ? 'tv' : 'movie', String(tmdbId));
        if (!m || !m.hash || !(m.timecode > 0)) return null;
        const out = { hash: m.hash, fileId: m.fileId, timecode: m.timecode, duration: m.duration || 0, updatedAt: m.timestamp };
        const ep = /^tv:\d+:(\d+):(\d+)$/.exec(m.mediaKey);
        if (ep) { out.season = Number(ep[1]); out.episode = Number(ep[2]); }
        return out;
    }

    function deleteClientTimecodes(clientId) {
        return repos.timecodes.deleteByClient(clientId);
    }

    function getClientTimecodes(clientId) {
        return repos.timecodes.listByClient(clientId);
    }

    return {
        getTimecode,
        saveTimecode,
        deleteTimecode,
        getResume,
        deleteClientTimecodes,
        getClientTimecodes
    };
}

module.exports = { createTimecodesService, MEDIA_KEY_RE };
