const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { promisify } = require('util');

const gzipAsync = promisify(zlib.gzip);

// Без прототипа: имя каталога приходит из адреса, и constructor — не каталог
const CATALOG_SOURCES = {
    __proto__: null,
    movie: 'https://cash94.github.io/releases/movies_id.json',
    tv: 'https://cash94.github.io/releases/tv_id.json',
    cartoons_tv: 'https://cash94.github.io/releases/cartoons_tv_id.json',
    cartoons: 'https://cash94.github.io/releases/cartoons_id.json',
    anime: 'https://cash94.github.io/releases/anime_id.json',
    quadhd: 'https://cash94.github.io/releases/4k_id.json',
    legends: 'https://cash94.github.io/releases/legends_id.json',
    // Подборки Кинопоиска. Собирает тот же парсер (releases/kp.go), формат тот
    // же, поэтому и путь тот же: сюда попадают только крупные подборки, где
    // элементов больше пятидесяти. Мелкие остаются рядами главной и приходят
    // из модуля kinopoisk-collections.
    kp_popular: 'https://cash94.github.io/releases/kp_popular_id.json',
    kp_pop_movies: 'https://cash94.github.io/releases/kp_pop_movies_id.json',
    kp_pop_series: 'https://cash94.github.io/releases/kp_pop_series_id.json',
    kp_reality: 'https://cash94.github.io/releases/kp_reality_id.json',
    kp_top250: 'https://cash94.github.io/releases/kp_top250_id.json',
    kp_top250_tv: 'https://cash94.github.io/releases/kp_top250_tv_id.json',
    kp_family: 'https://cash94.github.io/releases/kp_family_id.json',
    kp_comics: 'https://cash94.github.io/releases/kp_comics_id.json',
    kp_love: 'https://cash94.github.io/releases/kp_love_id.json'
};

const CATALOG_DISPLAY_NAMES = {
    __proto__: null,
    movie: '🎬 Фильмы',
    tv: '📺 Сериалы',
    cartoons: '🦊 Мультфильмы',
    cartoons_tv: '🐼 Мультсериалы',
    anime: '🌸 Аниме',
    quadhd: '🎞️ QuadHD (4K)',
    legends: '🏆 Легенды',
    kp_popular: '🔥 Кинопоиск · Популярное',
    kp_pop_movies: '🔥 Кинопоиск · Популярные фильмы',
    kp_pop_series: '🔥 Кинопоиск · Популярные сериалы',
    kp_reality: 'Реалити шоу',
    kp_top250: '⭐ Кинопоиск · Топ 250 фильмов',
    kp_top250_tv: '⭐ Кинопоиск · Топ 250 сериалов',
    kp_family: '👨‍👩‍👧 Кинопоиск · Семейное',
    kp_comics: '🦸 Кинопоиск · Комиксы',
    kp_love: '💗 Кинопоиск · Про любовь'
};

// Сколько каталогов качаем одновременно
const UPDATE_CONCURRENCY = 3;
const UPDATE_INTERVAL_MS = 6 * 60 * 60 * 1000;
// Актуализация деталей после старта — не сразу: сервер в это время и так
// занят (каталоги, архивы, первые запросы телевизоров)
const DETAILS_SYNC_STARTUP_DELAY_MS = 2 * 60 * 1000;

/**
 * Каталоги релизов.
 *
 * Хранятся в БД (таблица catalogs, одна строка на каталог) — прежде это были
 * pretty-print JSON-файлы в CATALOG_DIR. В памяти для каждого каталога лежит
 * уже готовый ответ /api/catalog/:name: сырой Buffer и его gzip-версия. Так
 * запрос больше не сериализует мегабайтный объект и не сжимает его заново, а
 * клиент с актуальным ETag получает 304.
 *
 * Массив items разбирается лениво и только для /items и /item/:id.
 */
function createCatalogsService(ctx) {
    const { repos, formatBytes, config } = ctx;
    const tmdb = ctx.services.tmdb;

    // name -> { etag, updatedAt, checkedAt, itemCount, size, body, gzip, data, byId }
    const entries = new Map();
    let updating = null;

    function getDisplayName(name) {
        return CATALOG_DISPLAY_NAMES[name] || name;
    }

    async function buildEntry(name, row) {
        const body = Buffer.from(
            `{"success":true,"name":${JSON.stringify(name)},"displayName":${JSON.stringify(getDisplayName(name))},` +
            `"data":${row.payload},"itemsCount":${row.item_count || 0},"lastModified":${row.updated_at}}`
        );
        const gzip = await gzipAsync(body);
        return {
            etag: `"${row.etag}"`,
            rawEtag: row.etag,
            updatedAt: row.updated_at,
            checkedAt: row.checked_at,
            itemCount: row.item_count || 0,
            size: row.size || Buffer.byteLength(row.payload),
            body, gzip,
            payload: row.payload,
            data: null,
            byId: null
        };
    }

    async function loadFromDb(name) {
        const row = repos.catalogs.get(name);
        if (!row) { entries.delete(name); return null; }
        const entry = await buildEntry(name, row);
        entries.set(name, entry);
        return entry;
    }

    function getEntry(name) {
        return entries.get(name) || null;
    }

    /** Разобранный каталог (лениво). */
    function getData(name) {
        const entry = entries.get(name);
        if (!entry) return null;
        if (!entry.data) {
            entry.data = JSON.parse(entry.payload);
            entry.byId = new Map();
            for (const item of entry.data.items || []) {
                if (item && item.id !== undefined) entry.byId.set(String(item.id), item);
            }
        }
        return entry.data;
    }

    function getItem(name, id) {
        if (!getData(name)) return null;
        return entries.get(name).byId.get(String(id)) || null;
    }

    // Совместимость со старым API сервиса
    function getFromRAM(name) {
        return getData(name);
    }

    function getInfo() {
        const catalogs = {};
        for (const name of Object.keys(CATALOG_SOURCES)) {
            const entry = entries.get(name);
            catalogs[name] = entry ? {
                exists: true,
                size: entry.size,
                sizeFormatted: formatBytes(entry.size),
                lastModified: entry.updatedAt,
                lastModifiedISO: new Date(entry.updatedAt).toISOString(),
                itemCount: entry.itemCount
            } : { exists: false };
        }
        return catalogs;
    }

    /**
     * Скачивает один каталог в воркере и сохраняет, если он изменился.
     * @returns {Promise<{changed: boolean}>}
     */
    // ---- Защита от лавины обновлений ----
    //
    // Обновление каталога запрашивает и само приложение: открыл категорию, а
    // она старше 6 часов (catalog.js: checkAndUpdateCatalogIfNeeded). Сотня
    // устройств, открывших устаревший каталог разом, — сотня загрузок с
    // зеркала, а намеренно — способ положить сервер. Поэтому:
    //  - один каталог качается в один момент только раз: остальные запросы
    //    ждут ту же загрузку (updateOne);
    //  - после попытки (удачной или нет) новая — не раньше UPDATE_COOLDOWN_MS,
    //    а запросы в эту паузу сразу получают текущий каталог (requestUpdate).
    //    Администратор может обновить без паузы (force).
    const UPDATE_COOLDOWN_MS = 15 * 60 * 1000;
    const updatingOne = new Map();     // имя → промис идущей загрузки
    const lastAttempt = new Map();  // имя → время начала последней загрузки

    function updateOne(name) {
        const running = updatingOne.get(name);
        if (running) return running;
        lastAttempt.set(name, Date.now());
        const task = fetchOne(name).finally(() => updatingOne.delete(name));
        updatingOne.set(name, task);
        return task;
    }

    /**
     * Обновление по запросу клиента. { changed, skipped } — skipped: каталог
     * проверяли меньше UPDATE_COOLDOWN_MS назад, загрузки не было.
     */
    function requestUpdate(name, { force = false } = {}) {
        if (!force && !updatingOne.has(name)) {
            const since = Date.now() - (lastAttempt.get(name) || 0);
            if (since < UPDATE_COOLDOWN_MS) {
                return Promise.resolve({ changed: false, skipped: true, retryInSec: Math.ceil((UPDATE_COOLDOWN_MS - since) / 1000) });
            }
        }
        return updateOne(name);
    }

    async function fetchOne(name) {
        const url = CATALOG_SOURCES[name];
        if (!url) throw new Error(`Неизвестный каталог: ${name}`);
        console.log(`📥 Загрузка каталога: ${url}`);
        const result = await ctx.workers.catalog.run({ type: 'fetch', url });
        const changed = repos.catalogs.upsertIfChanged(name, result.payload, result.etag, result.itemCount);
        if (changed || !entries.has(name)) {
            await loadFromDb(name);
            console.log(`✅ Каталог ${name}: ${result.itemCount} элементов${changed ? '' : ' (без изменений)'}`);
        } else {
            entries.get(name).checkedAt = Date.now();
            console.log(`✅ Каталог ${name} не изменился`);
        }
        return { changed };
    }

    // Совместимость: прежняя сигнатура (url, outputPath) → по имени файла
    async function downloadAndExtractGzip(url, outputPath) {
        const name = Object.keys(CATALOG_SOURCES).find(n => CATALOG_SOURCES[n] === url)
            || path.basename(String(outputPath || ''), '.json');
        return updateOne(name);
    }

    async function runUpdateAll() {
        console.log('🔄 Начало обновления каталогов...');
        const results = { success: [], failed: [], changed: [] };
        const names = Object.keys(CATALOG_SOURCES);
        let next = 0;
        async function lane() {
            while (next < names.length) {
                const name = names[next++];
                try {
                    const { changed } = await updateOne(name);
                    results.success.push(name);
                    if (changed) results.changed.push(name);
                } catch (error) {
                    console.error(`❌ Ошибка загрузки каталога ${name}:`, error.message);
                    results.failed.push({ name, error: error.message });
                }
            }
        }
        await Promise.all(Array.from({ length: UPDATE_CONCURRENCY }, lane));
        console.log(`📊 Результат обновления каталогов: +${results.success.length} (изменилось ${results.changed.length}), -${results.failed.length}`);
        return results;
    }

    /** Не запускает второе обновление, пока идёт первое. */
    function updateAll() {
        if (!updating) {
            updating = runUpdateAll().finally(() => { updating = null; });
        }
        return updating;
    }

    function loadToRAM(name) {
        return loadFromDb(name);
    }

    /**
     * Разовый перенос из CATALOG_DIR (JSON-файлы прежних версий) в БД.
     * Каталог удаляется, только если перенеслись все файлы.
     */
    async function migrateLegacyDir() {
        const dir = config.CATALOG_DIR;
        let files;
        try {
            files = (await fs.promises.readdir(dir)).filter(f => f.endsWith('.json'));
        } catch (e) {
            return; // каталога нет — мигрировать нечего
        }
        let failed = 0;
        for (const file of files) {
            const name = file.slice(0, -5);
            if (!CATALOG_SOURCES[name]) continue;
            try {
                const r = await ctx.workers.catalog.run({ type: 'file', path: path.join(dir, file) });
                repos.catalogs.upsertIfChanged(name, r.payload, r.etag, r.itemCount, Math.floor(r.mtimeMs));
            } catch (e) {
                failed++;
                console.error(`❌ Миграция каталога ${file}:`, e.message);
            }
        }
        if (failed === 0) {
            await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => { });
            console.log(`📥 Каталоги перенесены из ${dir} в БД (${files.length} файлов)`);
        }
    }

    async function initialize() {
        await migrateLegacyDir();

        console.log('🧠 Загружаем каталоги из БД...');
        await Promise.all(Object.keys(CATALOG_SOURCES).map(loadFromDb));

        const missing = Object.keys(CATALOG_SOURCES).filter(name => !entries.has(name));
        if (missing.length > 0) {
            console.log(`📦 Отсутствуют каталоги: ${missing.join(', ')}`);
            await updateAll();
        } else {
            console.log('✅ Все каталоги загружены');
        }

        tmdb.downloadAndExtractCache().catch(e => console.error('❌ Фоновое обновление TMDB кэша не удалось:', e.message));
        // Актуализация деталей — только после архива: на пустой БД она иначе
        // пошла бы за всеми тысячами карточек по одной, хотя архив привезёт их разом
        tmdb.downloadAndExtractCacheDetails()
            .catch(e => console.error('❌ Фоновое обновление TMDB деталей не удалось:', e.message))
            .then(() => { startupSyncTimer = setTimeout(syncCatalogDetails, DETAILS_SYNC_STARTUP_DELAY_MS); });
    }

    /**
     * Детали для каждого элемента каталогов: чего нет в кэше — догружается.
     * Устаревшие здесь не перезапрашиваются — это тысячи тяжёлых запросов к
     * зеркалу с каждой установки. Их освежает открытие карточки (фоном, см.
     * /api/tmdb/details) и архив с сервера-источника (tools/sync_tmdb_details.sh).
     */
    function syncCatalogDetails() {
        startupSyncTimer = null;
        // Ни архив, ни что-либо ещё не наполнило таблицу — поштучно не тянем
        if (ctx.db.tableCount('tmdb_details') === 0) return;
        tmdb.syncDetails({ scope: 'catalogs', refresh: false });
    }

    let startupSyncTimer = null;

    const updateInterval = setInterval(() => {
        console.log('⏰ Запланированное обновление каталогов (каждые 6 часов)');
        updateAll()
            .then(results => { if (results && results.changed.length) syncCatalogDetails(); })
            .catch(e => console.error('❌ Обновление каталогов:', e.message));
    }, UPDATE_INTERVAL_MS);

    return {
        CATALOG_SOURCES,
        getDisplayName,
        getInfo,
        getEntry,
        getData,
        getItem,
        getFromRAM,
        loadToRAM,
        updateOne,
        requestUpdate,
        updateAll,
        initialize,
        downloadAndExtractGzip,
        syncCatalogDetails,
        stop() {
            clearInterval(updateInterval);
            if (startupSyncTimer) clearTimeout(startupSyncTimer);
        }
    };
}

module.exports = { createCatalogsService };
