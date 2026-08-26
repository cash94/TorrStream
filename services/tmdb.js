const fs = require('fs');
const path = require('path');
const https = require('https');
const http = require('http');
const { exec } = require('child_process');
const AdmZip = require('adm-zip');
const { importDirectory } = require('../lib/import-json.js');

const TMDB_API_KEY = '064ea5b59beec7eccb3fe99059d58a50';
const TMDB_BASIC_URL = 'https://cash94.github.io/msx/cache/tmdbCache.json';
const TMDB_DETAILS_URL = 'http://vidaa.hnar.online/cachedetails.json';

function createTmdbService(ctx) {
    const { tmdbCache, tmdbDetailCache, config, repos, db } = ctx;
    const { APP_DIR } = config;
    const { isWindows } = config;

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
            console.log(`📦 Используем кэш из RAM для TMDB: ${mediaType}/${id}`);
            return tmdbCache.get(key);
        }
        try {
            const data = repos.tmdbBasic.get(mediaType, id);
            if (data) {
                console.log(`📦 Используем кэш из БД для TMDB: ${mediaType}/${id}`);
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
            console.log(`📦 Используем детали из RAM для TMDB: ${mediaType}/${id}`);
            return tmdbDetailCache.get(key);
        }
        try {
            const payload = repos.tmdbDetails.getRaw(mediaType, id);
            if (payload !== null) {
                console.log(`📦 Используем детали из БД для TMDB: ${mediaType}/${id}`);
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
            console.log(`💾 Сохранено в кэш деталей (RAM + БД): ${mediaType}/${id}`);
        } catch (e) {
            console.error(`Ошибка сохранения кэша деталей TMDB ${key}:`, e.message);
        }
    }

    // ---- Распаковка ZIP ----
    function extractZipAsync(zipPath, extractTo) {
        return new Promise((resolve, reject) => {
            let command;
            if (isWindows) {
                command = `tar -xf "${zipPath}" -C "${extractTo}"`;
            } else {
                command = `unzip -o "${zipPath}" -d "${extractTo}"`;
            }
            exec(command, { timeout: 60000 }, (error) => {
                if (error) {
                    console.warn('⚠️ Системная утилита не найдена, используем AdmZip...');
                    try {
                        const zip = new AdmZip(zipPath);
                        zip.extractAllTo(extractTo, true);
                        resolve();
                    } catch (e) {
                        reject(new Error(`Ошибка распаковки: ${e.message}`));
                    }
                    return;
                }
                resolve();
            });
        });
    }

    /**
     * Скачивает архив, распаковывает во временный каталог, импортирует в БД и
     * временный каталог удаляет. Раньше распаковка шла прямо в рабочий
     * каталог кэша и оставляла там тысячи файлов.
     */
    function downloadAndImport(url, tempName, importerName, label) {
        const tempZip = path.join(APP_DIR, `${tempName}.zip`);
        const tempDir = path.join(APP_DIR, `${tempName}.unpack`);

        console.log(`📥 Скачивание ZIP-архива ${label}...`);
        return new Promise((resolve, reject) => {
            const protocol = url.startsWith('https') ? https : http;
            const req = protocol.get(url, (res) => {
                if (res.statusCode !== 200) {
                    reject(new Error(`Ошибка HTTP ${res.statusCode}`));
                    return;
                }
                const fileStream = fs.createWriteStream(tempZip);
                res.pipe(fileStream);
                fileStream.on('finish', async () => {
                    fileStream.close();
                    console.log(`📦 Распаковка ZIP ${label}...`);
                    try {
                        fs.rmSync(tempDir, { recursive: true, force: true });
                        fs.mkdirSync(tempDir, { recursive: true });
                        await extractZipAsync(tempZip, tempDir);
                        try { fs.unlinkSync(tempZip); } catch (e) { }

                        const result = importDirectory(db, importerName, tempDir);
                        // При неуспехе каталог остаётся — убираем его сами,
                        // это временная распаковка, а не рабочие данные.
                        fs.rmSync(tempDir, { recursive: true, force: true });

                        if (!result.ok) {
                            reject(new Error(`Импорт ${label} не сошёлся: ${result.applied}/${result.planned} строк, ошибок ${result.failed}`));
                            return;
                        }
                        console.log(`✅ ${label}: в БД записано ${result.applied} записей`);
                        resolve({ success: true, rows: result.applied });
                    } catch (err) {
                        fs.rmSync(tempDir, { recursive: true, force: true });
                        reject(new Error(`Ошибка распаковки: ${err.message}`));
                    }
                });
                fileStream.on('error', reject);
            });
            req.on('error', reject);
            req.setTimeout(60000, () => { req.destroy(); reject(new Error('Таймаут загрузки')); });
        });
    }

    async function downloadAndExtractCache() {
        return downloadAndImport(TMDB_BASIC_URL, 'tmdbCache', 'tmdbCache', 'TMDB кэша');
    }

    async function downloadAndExtractCacheDetails() {
        return downloadAndImport(TMDB_DETAILS_URL, 'tmdbCacheDetails', 'tmdbCacheDetails', 'TMDB кэша деталей');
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
                const url = `http://tsapi.hnar.online/${mediaType === 'tv' ? 'tv' : 'movie'}/${item.id}?api_key=${TMDB_API_KEY}&language=ru-RU`;
                const response = await fetch(url);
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
        TMDB_API_KEY,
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
