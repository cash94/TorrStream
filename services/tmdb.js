const fs = require('fs');
const path = require('path');
const { Readable, Transform } = require('stream');
const { pipeline } = require('stream/promises');
const { DEFAULTS: API_PROXY_DEFAULTS } = require('./api-proxy.js');

const TMDB_BASIC_URL = 'https://cash94.github.io/msx/cache/tmdbCache.json';
// Зеркало TMDB API, ключ к нему и адрес архива деталей приходят из
// apiproxy.json (services/api-proxy.js) и читаются в момент запроса, а не при
// создании сервиса: конфиг догружается уже после него.

function createTmdbService(ctx) {
    const { tmdbCache, tmdbDetailCache, config, repos } = ctx;
    const { APP_DIR } = config;
    const apiProxy = ctx.services.apiProxy;

    // ---- Форматирование элемента TMDB (извлечено из роута /api/tmdb/item) ----
    function formatTmdbItem(data, type, id) {
        return {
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
            genres: data.genres?.map(g => ({ id: g.id, name: g.name })),
            production_companies: data.production_companies?.map(c => ({ id: c.id, name: c.name, logo_path: c.logo_path })),
            production_countries: data.production_countries?.map(c => ({ iso_3166_1: c.iso_3166_1, name: c.name })),
            spoken_languages: data.spoken_languages?.map(l => ({ iso_639_1: l.iso_639_1, name: l.name })),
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
    }

    // ---- Чтение из кэша (RAM → БД) ----
    //
    // Прогрева RAM при старте больше нет. Прежде loadBasicToRAM и
    // loadDetailsToRAM читали и разбирали все 10 029 файлов (120 МБ) в LRU на
    // 5000 и 1000 записей — то есть большая часть прочитанного вытеснялась
    // тут же. Теперь промах идёт в БД по первичному ключу, а LRU наполняется
    // по факту обращений.

    function getFromCache(mediaType, id) {
        const key = `${mediaType}_${id}`;
        if (tmdbCache.has(key)) {
            return tmdbCache.get(key);
        }
        try {
            const data = repos.tmdbBasic.get(mediaType, id);
            if (data) {
                tmdbCache.set(key, data);
                return data;
            }
        } catch (e) {
            console.error(`Ошибка чтения кэша TMDB ${key}:`, e.message);
        }
        return null;
    }

    /**
     * Детали отдаются сырым текстом, а не разобранным объектом: единственный
     * потребитель — routes/tmdb.js — передаёт их прямо в res.type('json').send(),
     * так что разбор и обратная сериализация не нужны совсем. В LRU тоже
     * лежит текст.
     */
    function getDetailPayload(mediaType, id) {
        const key = `${mediaType}_${id}`;
        if (tmdbDetailCache.has(key)) {
            return tmdbDetailCache.get(key);
        }
        try {
            const payload = repos.tmdbDetails.getRaw(mediaType, id);
            if (payload !== null) {
                tmdbDetailCache.set(key, payload);
                return payload;
            }
        } catch (e) {
            console.error(`Ошибка чтения кэша деталей TMDB ${key}:`, e.message);
        }
        return null;
    }

    // ---- Запись в кэш (RAM + БД) ----
    function saveToCache(mediaType, id, data) {
        const key = `${mediaType}_${id}`;
        tmdbCache.set(key, data);
        try {
            repos.tmdbBasic.set(mediaType, id, data);
            //console.log(`💾 Сохранен кэш TMDB (RAM + БД): ${mediaType}/${id}`);
        } catch (e) {
            console.error(`Ошибка сохранения кэша TMDB ${key}:`, e.message);
        }
    }

    function saveDetailToCache(mediaType, id, data) {
        const key = `${mediaType}_${id}`;
        const payload = JSON.stringify(data);
        tmdbDetailCache.set(key, payload);
        try {
            repos.tmdbDetails.set(mediaType, id, payload);
        } catch (e) {
            console.error(`Ошибка сохранения кэша деталей TMDB ${key}:`, e.message);
        }
    }

    // ---- Загрузка и импорт архивов ----

    // Принудительное обновление архивов при старте: TMDB_CACHE_REFRESH=1
    const FORCE_REFRESH_ON_START = process.env.TMDB_CACHE_REFRESH === '1';
    // Таймаут ПРОСТОЯ, а не общий: архив деталей ~37 МБ, и на медленном
    // канале честная загрузка идёт дольше любого разумного общего лимита
    const ARCHIVE_IDLE_TIMEOUT_MS = 60 * 1000;

    /**
     * Скачивает архив (условным запросом по ETag/Last-Modified) и импортирует
     * его в БД в отдельном потоке (workers/tmdb-import.js).
     *
     * Прежде это происходило при КАЖДОМ старте сервера: полная загрузка,
     * распаковка тысяч файлов на диск и синхронный импорт в основном потоке.
     */
    async function downloadAndImport(url, tempName, importerName, label, { force = FORCE_REFRESH_ON_START } = {}) {
        const metaKey = `archive:${tempName}`;
        const state = JSON.parse(repos.meta.get(metaKey) || '{}');
        const hasRows = importerName === 'tmdbCache'
            ? ctx.db.tableCount('tmdb_basic') > 0
            : ctx.db.tableCount('tmdb_details') > 0;

        // Кэш уже в БД — архив не качаем вовсе. Недостающие записи TMDB
        // догружаются по одной при обращении (/api/tmdb/item, /details),
        // а полное обновление — только принудительно (force /
        // TMDB_CACHE_REFRESH=1 / POST /api/tmdb/cache/refresh).
        if (hasRows && !force) {
            console.log(`⏭️  ${label}: уже есть в БД, загрузка пропущена`);
            return { success: true, skipped: true };
        }

        // ETag и Last-Modified принадлежат тому хосту, который их выдал. После
        // смены зеркала в apiproxy.json слать их новому нельзя: If-Modified-Since
        // с датой старого архива легко даёт 304, и данные нового зеркала не
        // скачались бы никогда. Состояния прежних версий адреса не хранили —
        // они относятся к адресу по умолчанию.
        const previousUrl = state.url || (importerName === 'tmdbCache' ? TMDB_BASIC_URL : API_PROXY_DEFAULTS.tmdbDetails[0]);
        const sameSource = previousUrl === url;
        const headers = {};
        if (hasRows && sameSource && state.etag) headers['If-None-Match'] = state.etag;
        if (hasRows && sameSource && state.lastModified) headers['If-Modified-Since'] = state.lastModified;

        console.log(`📥 Проверка ZIP-архива ${label}...`);
        const controller = new AbortController();
        let idleTimer = null;
        const armIdle = () => {
            clearTimeout(idleTimer);
            idleTimer = setTimeout(() => controller.abort(new Error('Таймаут загрузки (нет данных 60 с)')), ARCHIVE_IDLE_TIMEOUT_MS);
        };
        armIdle();
        let response;
        try {
            response = await fetch(url, { headers, signal: controller.signal });
        } catch (e) {
            clearTimeout(idleTimer);
            throw e;
        }
        if (response.status === 304 || !response.ok) clearTimeout(idleTimer);
        if (response.status === 304) {
            repos.meta.set(metaKey, JSON.stringify({ ...state, checkedAt: Date.now() }));
            console.log(`✅ ${label}: без изменений`);
            return { success: true, notModified: true };
        }
        if (!response.ok) throw new Error(`Ошибка HTTP ${response.status}`);

        const tempZip = path.join(APP_DIR, `${tempName}.zip`);
        try {
            const idleWatch = new Transform({
                transform(chunk, enc, cb) { armIdle(); cb(null, chunk); }
            });
            try {
                await pipeline(Readable.fromWeb(response.body), idleWatch, fs.createWriteStream(tempZip));
            } finally {
                clearTimeout(idleTimer);
            }
            console.log(`📦 Импорт ${label} в фоновом потоке...`);
            const result = await ctx.workers.tmdbImport.run({ type: 'importZip', importer: importerName, zipPath: tempZip });
            if (!result.ok) {
                throw new Error(`Импорт ${label} не сошёлся: ${result.applied}/${result.planned} строк, ошибок ${result.failed}`);
            }
            // Записи в LRU могли устареть после импорта
            if (importerName === 'tmdbCache') tmdbCache.clear(); else tmdbDetailCache.clear();
            repos.meta.set(metaKey, JSON.stringify({
                url,
                etag: response.headers.get('etag'),
                lastModified: response.headers.get('last-modified'),
                checkedAt: Date.now()
            }));
            console.log(`✅ ${label}: в БД записано ${result.applied} записей за ${result.ms} мс${result.failed ? `, не разобрано ${result.failed}` : ''}`);
            return { success: true, rows: result.applied };
        } finally {
            fs.promises.unlink(tempZip).catch(() => { });
        }
    }

    // Остатки прерванной загрузки (сервер остановили посреди скачивания) и
    // каталоги распаковки прежних версий
    for (const name of ['tmdbCache', 'tmdbCacheDetails']) {
        fs.promises.unlink(path.join(APP_DIR, `${name}.zip`)).catch(() => { });
        fs.promises.rm(path.join(APP_DIR, `${name}.unpack`), { recursive: true, force: true }).catch(() => { });
    }

    // Не запускаем второй импорт того же архива, пока идёт первый
    const archiveRuns = new Map();
    function runArchive(key, fn) {
        if (!archiveRuns.has(key)) {
            archiveRuns.set(key, fn().finally(() => archiveRuns.delete(key)));
        }
        return archiveRuns.get(key);
    }

    async function downloadAndExtractCache(options) {
        return runArchive('basic', () => downloadAndImport(TMDB_BASIC_URL, 'tmdbCache', 'tmdbCache', 'TMDB кэша', options));
    }

    async function downloadAndExtractCacheDetails(options) {
        // Адреса архива по порядку: следующий — только если предыдущий не
        // отдал. Балансировать 37-мегабайтный архив смысла нет, а качать его
        // с нескольких зеркал сразу — тем более.
        return runArchive('details', async () => {
            const urls = apiProxy.tmdbDetailsUrls();
            let lastError = null;
            for (let i = 0; i < urls.length; i++) {
                try {
                    return await downloadAndImport(urls[i], 'tmdbCacheDetails', 'tmdbCacheDetails', 'TMDB кэша деталей', options);
                } catch (e) {
                    lastError = e;
                    if (i < urls.length - 1) {
                        console.warn(`⚠️ Архив деталей ${urls[i]}: ${e.message} — пробуем следующий адрес`);
                    }
                }
            }
            throw lastError;
        });
    }

    // ---- Кэширование TMDB данных для каталога ----
    async function cacheCatalogData(catalogName, catalogData) {
        const items = catalogData.items || [];
        const defaultType = catalogName.includes('tv') ? 'tv' : 'movie';

        // Раньше здесь на каждый элемент каталога шла отдельная проверка
        // getFromCache, то есть отдельное обращение к диску. Теперь наличие
        // проверяется по двум множествам, набранным одним запросом на тип.
        const known = { movie: null, tv: null };
        const isKnown = (mediaType, id) => {
            if (known[mediaType] === null) known[mediaType] = repos.tmdbBasic.existingIds(mediaType);
            return known[mediaType].has(String(id));
        };

        const toCache = items.filter(item => {
            if (!item.id) return false;
            return !isKnown(item.media_type || defaultType, item.id);
        });

        console.log(`🔄 Кэширование ${toCache.length} из ${items.length} элементов для ${catalogName}`);
        const BATCH_SIZE = 10;
        const DELAY_BETWEEN_BATCHES = 200;
        let cached = 0, failed = 0;

        for (let i = 0; i < toCache.length; i += BATCH_SIZE) {
            const batch = toCache.slice(i, i + BATCH_SIZE);
            const results = await Promise.allSettled(batch.map(async (item) => {
                const mediaType = item.media_type || defaultType;
                // Через зеркала: в balance эта пачка сама разойдётся между ними,
                // а прежний голый fetch к тому же был без таймаута
                const response = await apiProxy.tmdbGet(`${mediaType === 'tv' ? 'tv' : 'movie'}/${item.id}?language=ru-RU`);
                if (!response.ok) throw new Error(`HTTP ${response.status}`);
                const data = await response.json();
                const formattedItem = formatTmdbItem(data, mediaType, item.id);
                saveToCache(mediaType, item.id, formattedItem);
                return true;
            }));
            cached += results.filter(r => r.status === 'fulfilled').length;
            failed += results.filter(r => r.status === 'rejected').length;
            if (i + BATCH_SIZE < toCache.length) {
                await new Promise(resolve => setTimeout(resolve, DELAY_BETWEEN_BATCHES));
            }
        }
        return { success: true, catalog: catalogName, total: items.length, cached, failed, skipped: items.length - toCache.length };
    }

    return {
        // Геттер, а не значение: routes/tmdb.js читает tmdb.TMDB_API_KEY на
        // каждом запросе, и так получает ключ уже из загруженного конфига
        get TMDB_API_KEY() { return apiProxy.tmdbApiKey(); },
        formatTmdbItem,
        getFromCache,
        getDetailPayload,
        saveToCache,
        saveDetailToCache,
        downloadAndExtractCache,
        downloadAndExtractCacheDetails,
        cacheCatalogData
    };
}

module.exports = { createTmdbService };
