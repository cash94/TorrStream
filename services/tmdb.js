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
        const entry = getDetailEntry(mediaType, id);
        return entry ? entry.payload : null;
    }

    /** { payload, cachedAt } или null. В LRU лежит та же пара — дата нужна для обновления. */
    function getDetailEntry(mediaType, id) {
        const key = `${mediaType}_${id}`;
        if (tmdbDetailCache.has(key)) {
            return tmdbDetailCache.get(key);
        }
        try {
            const entry = repos.tmdbDetails.getEntry(mediaType, id);
            if (entry !== null) {
                tmdbDetailCache.set(key, entry);
                return entry;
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
        tmdbDetailCache.set(key, { payload, cachedAt: Date.now() });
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

    // ---- Детали: запрос к TMDB, обновление, синхронизация ----

    // Детали старше этого срока открытие карточки обновляет в фоне, а
    // синхронизация (syncDetails) перезапрашивает. Тот же горизонт, что у
    // базового кэша (TMDB_BASIC_TTL в lib/repositories.js).
    const DETAILS_TTL_MS = 7 * 24 * 60 * 60 * 1000;

    /** Ответ TMDB → формат /api/tmdb/details (прежде жил прямо в роуте). */
    function enrichDetails(data, type) {
        return {
            ...data,
            type: type,
            // Логотип названия для баннера главной (home.js). null — у TMDB нет;
            // у записей, сохранённых до появления поля, его нет вовсе — клиент
            // тогда спрашивает /api/tmdb/logo.
            logo: pickLogo(data.images?.logos),
            // Возрастной рейтинг для карточки-«сцены»; сырые списки по странам не храним
            certification: pickCertification(data, type),
            release_dates: undefined,
            content_ratings: undefined,
            title: type === 'tv' ? data.name : data.title,
            original_title: type === 'tv' ? data.original_name : data.original_title,
            release_date: type === 'tv' ? data.first_air_date : data.release_date,
            seasons: type === 'tv' ? data.seasons?.map(season => ({
                id: season.id, season_number: season.season_number,
                episode_count: season.episode_count, air_date: season.air_date,
                poster_path: season.poster_path, name: season.name, overview: season.overview
            })) : undefined,
            cast: data.credits?.cast?.slice(0, 20).map(person => ({
                id: person.id, name: person.name, character: person.character,
                profile_path: person.profile_path, order: person.order
            })),
            crew: {
                directors: data.credits?.crew?.filter(p => p.job === 'Director').map(p => ({
                    id: p.id, name: p.name, profile_path: p.profile_path
                })),
                writers: data.credits?.crew?.filter(p => p.job === 'Writer' || p.job === 'Screenplay').map(p => ({
                    id: p.id, name: p.name, job: p.job, profile_path: p.profile_path
                }))
            },
            videos: data.videos?.results?.filter(v => v.site === 'YouTube').map(v => ({
                key: v.key, name: v.name, type: v.type, official: v.official
            })),
            images: {
                posters: data.images?.posters?.slice(0, 10).map(img => ({
                    file_path: img.file_path, width: img.width, height: img.height, iso_639_1: img.iso_639_1
                })),
                backdrops: data.images?.backdrops?.slice(0, 10).map(img => ({
                    file_path: img.file_path, width: img.width, height: img.height
                }))
            },
            similar: data.similar?.results?.slice(0, 12).map(item => ({
                id: item.id, title: type === 'tv' ? item.name : item.title,
                poster_path: item.poster_path,
                release_date: type === 'tv' ? item.first_air_date : item.release_date,
                vote_average: item.vote_average
            })),
            recommendations: data.recommendations?.results?.slice(0, 12).map(item => ({
                id: item.id, title: type === 'tv' ? item.name : item.title,
                poster_path: item.poster_path,
                release_date: type === 'tv' ? item.first_air_date : item.release_date,
                vote_average: item.vote_average
            }))
        };
    }

    // Один запрос на запись, сколько бы потребителей её ни ждало: открытие
    // карточки и синхронизация могут попросить одно и то же одновременно
    const detailsInFlight = new Map();

    /**
     * Запрашивает детали у TMDB и кладёт в кэш (RAM + БД).
     * @returns {Promise<object|null>} обогащённые детали; null — TMDB ответил 404
     */
    function fetchAndSaveDetails(type, id) {
        const key = `${type}_${id}`;
        if (detailsInFlight.has(key)) return detailsInFlight.get(key);
        const run = (async () => {
            const endpoint = type === 'tv' ? 'tv' : 'movie';
            const response = await apiProxy.tmdbGet(
                `${endpoint}/${id}?language=ru-RU&append_to_response=credits,videos,images,similar,recommendations,${endpoint === 'tv' ? 'content_ratings' : 'release_dates'}&include_image_language=ru,en,null`);
            if (response.status === 404) return null;
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            const enriched = enrichDetails(await response.json(), type);
            saveDetailToCache(type, id, enriched);
            return enriched;
        })().finally(() => detailsInFlight.delete(key));
        detailsInFlight.set(key, run);
        return run;
    }

    function isDetailStale(cachedAt) {
        return Date.now() - (cachedAt || 0) >= DETAILS_TTL_MS;
    }

    /**
     * Устаревшие детали — перезапросить в фоне. Вызывающий отдаёт клиенту то,
     * что уже есть: ждать TMDB ради карточки, которая и так открылась, незачем.
     */
    function refreshDetailsInBackground(type, id) {
        fetchAndSaveDetails(type, id).catch(e => {
            console.warn(`⚠️ Фоновое обновление деталей ${type}/${id}: ${e.message}`);
        });
    }

    /** Все уникальные {type, id} из загруженных каталогов. */
    function catalogDetailIds() {
        const catalogs = ctx.services.catalogs;
        const seen = new Set();
        const list = [];
        if (!catalogs) return list;
        for (const name of Object.keys(catalogs.CATALOG_SOURCES)) {
            const data = catalogs.getData(name);
            if (!data) continue;
            const defaultType = /tv|series/.test(name) ? 'tv' : 'movie';
            for (const item of data.items || []) {
                if (!item || !item.id) continue;
                const type = item.media_type === 'tv' ? 'tv' : (item.media_type === 'movie' ? 'movie' : defaultType);
                const key = `${type}_${item.id}`;
                if (seen.has(key)) continue;
                seen.add(key);
                list.push({ type, id: String(item.id) });
            }
        }
        return list;
    }

    const SYNC_CONCURRENCY = 4;
    const SYNC_PAUSE_MS = 150;
    let syncState = null;   // текущая или последняя синхронизация — для GET /api/tmdb/details/sync

    /**
     * Приводит кэш деталей в соответствие со списком.
     *
     * options:
     *   scope   'catalogs' — элементы каталогов; 'all' — ещё и всё из базового
     *           кэша (как делал прежний sync_tmdb_details.sh по папке tmdbCache)
     *   refresh true — перезапрашивать и устаревшие (старше DETAILS_TTL_MS);
     *           false — только добавить недостающие
     *
     * Запускается одна за раз: повторный вызов возвращает идущую.
     */
    function syncDetails({ scope = 'catalogs', refresh = false } = {}) {
        if (syncState && syncState.running) return syncState.promise;

        const state = {
            running: true, scope, refresh,
            startedAt: Date.now(), finishedAt: null,
            total: 0, planned: 0, done: 0, added: 0, updated: 0, missing: 0, failed: 0,
            error: null, promise: null
        };
        syncState = state;

        state.promise = (async () => {
            let list = catalogDetailIds();
            if (scope === 'all') {
                const seen = new Set(list.map(x => `${x.type}_${x.id}`));
                for (const x of repos.tmdbBasic.allIds()) {
                    const type = x.type === 'tv' ? 'tv' : 'movie';
                    const key = `${type}_${x.id}`;
                    if (!seen.has(key)) { seen.add(key); list.push({ type, id: String(x.id) }); }
                }
            }
            state.total = list.length;

            const ages = repos.tmdbDetails.ages();
            const queue = [];
            for (const x of list) {
                const key = `${x.type}_${x.id}`;
                if (!ages.has(key)) queue.push({ ...x, isNew: true });
                else if (refresh && isDetailStale(ages.get(key))) queue.push({ ...x, isNew: false });
            }
            state.planned = queue.length;
            console.log(`🔄 Синхронизация деталей TMDB (${scope}${refresh ? ', с обновлением' : ''}): ` +
                `всего ${list.length}, к запросу ${queue.length}`);

            let next = 0;
            const lane = async () => {
                while (next < queue.length) {
                    const x = queue[next++];
                    try {
                        const r = await fetchAndSaveDetails(x.type, x.id);
                        if (r === null) state.missing++;
                        else if (x.isNew) state.added++;
                        else state.updated++;
                    } catch (e) {
                        state.failed++;
                    }
                    state.done++;
                    if (state.done % 200 === 0) {
                        console.log(`   … детали: ${state.done}/${queue.length} (новых ${state.added}, обновлено ${state.updated}, ошибок ${state.failed})`);
                    }
                    // Пауза — чтобы синхронизация не забивала зеркало и не мешала
                    // запросам от людей, идущим через те же зеркала
                    await new Promise(resolve => setTimeout(resolve, SYNC_PAUSE_MS));
                }
            };
            await Promise.all(Array.from({ length: SYNC_CONCURRENCY }, lane));
            console.log(`✅ Детали TMDB: новых ${state.added}, обновлено ${state.updated}, ` +
                `нет в TMDB ${state.missing}, ошибок ${state.failed}`);
        })().catch(e => {
            state.error = e.message;
            console.error('❌ Синхронизация деталей TMDB:', e.message);
        }).finally(() => {
            state.running = false;
            state.finishedAt = Date.now();
        });
        return state.promise;
    }

    function getSyncState() {
        if (!syncState) return { running: false, never: true };
        const { promise, ...rest } = syncState;
        return rest;
    }

    /**
     * Архив деталей в том же формате, что читает импорт (workers/tmdb-import.js):
     * zip с файлами movie_123.json / tv_456.json. Собирается в воркере —
     * сжатие тысяч записей заняло бы основной поток на секунды.
     */
    async function exportDetailsArchive(zipPath) {
        return ctx.workers.tmdbImport.run({ type: 'exportZip', table: 'tmdb_details', zipPath });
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
        getDetailEntry,
        isDetailStale,
        fetchAndSaveDetails,
        refreshDetailsInBackground,
        syncDetails,
        getSyncState,
        exportDetailsArchive,
        saveToCache,
        saveDetailToCache,
        downloadAndExtractCache,
        downloadAndExtractCacheDetails,
        cacheCatalogData
    };
}

// ==================== Логотип названия ====================
//
// Баннер главной (home.js) показывает вместо текста названия логотип — картинку
// из images.logos TMDB. Выбор один на всех: подборки, детали, /api/tmdb/logo и
// модули берут логотип отсюда, чтобы у одного фильма он везде был одинаковым.
const LOGO_LANGS = ['ru', 'en', null];

/**
 * Лучший логотип: язык по LOGO_LANGS (русский, английский, без языка), внутри
 * языка — PNG раньше SVG (SVG не каждое зеркало картинок отдаёт с верным
 * типом), затем по голосам TMDB.
 * @returns {{file_path: string, aspect_ratio: number|null, lang: string}|null}
 */
function pickLogo(logos) {
    if (!Array.isArray(logos) || !logos.length) return null;
    for (const lang of LOGO_LANGS) {
        const list = logos.filter(l => l && l.file_path && (l.iso_639_1 || null) === lang);
        if (!list.length) continue;
        list.sort((a, b) => {
            const svgA = /\.svg$/i.test(a.file_path) ? 1 : 0;
            const svgB = /\.svg$/i.test(b.file_path) ? 1 : 0;
            if (svgA !== svgB) return svgA - svgB;
            return (b.vote_average || 0) - (a.vote_average || 0) || (b.width || 0) - (a.width || 0);
        });
        const l = list[0];
        return { file_path: l.file_path, aspect_ratio: l.aspect_ratio || null, lang: lang || '' };
    }
    return null;
}

// ==================== Возрастной рейтинг ====================
//
// Плашка «16+» в карточке-«сцене». Российский рейтинг, если TMDB его знает,
// иначе американский («R», «TV-MA») — как есть, без пересчёта в возраст.
const CERT_COUNTRIES = ['RU', 'US'];

/**
 * Рейтинг из ответа TMDB с release_dates (фильм) или content_ratings (сериал).
 * @returns {{country: string, value: string}|null} null — ни для одной страны нет
 */
function pickCertification(data, type) {
    const list = type === 'tv' ? data?.content_ratings?.results : data?.release_dates?.results;
    if (!Array.isArray(list)) return null;
    for (const country of CERT_COUNTRIES) {
        const entry = list.find(r => r && r.iso_3166_1 === country);
        if (!entry) continue;
        let value = '';
        if (type === 'tv') value = entry.rating || '';
        else {
            // Релизов в стране несколько (премьера, кино, цифровой) — первый с рейтингом
            const dates = Array.isArray(entry.release_dates) ? entry.release_dates : [];
            const withCert = dates.find(d => d && String(d.certification || '').trim());
            value = withCert ? withCert.certification : '';
        }
        value = String(value).trim();
        if (value) return { country, value };
    }
    return null;
}

module.exports = { createTmdbService, pickLogo, pickCertification };
