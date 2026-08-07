const fs = require('fs');
const path = require('path');
const https = require('https');
const http = require('http');
const { exec } = require('child_process');
const AdmZip = require('adm-zip');

const TMDB_API_KEY = '064ea5b59beec7eccb3fe99059d58a50';
const TMDB_BASIC_URL = 'https://cash94.github.io/msx/cache/tmdbCache.json';
const TMDB_DETAILS_URL = 'http://vidaa.hnar.online/cachedetails.json';

function createTmdbService(ctx) {
    const { tmdbCache, tmdbDetailCache, config, formatBytes } = ctx;
    const { TMDB_CACHE_DIR, TMDB_DETAIL_CACHE_DIR, APP_DIR } = config;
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

    // ---- Чтение из кэша (RAM → диск) ----
    function getFromCache(mediaType, id) {
        const key = `${mediaType}_${id}`;
        if (tmdbCache.has(key)) {
            console.log(`📦 Используем кэш из RAM для TMDB: ${mediaType}/${id}`);
            return tmdbCache.get(key);
        }
        const cachePath = path.join(TMDB_CACHE_DIR, `${key}.json`);
        try {
            if (fs.existsSync(cachePath)) {
                const data = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
                const cacheAge = Date.now() - (data.timestamp || 0);
                const MAX_CACHE_AGE = 7 * 24 * 60 * 60 * 1000;
                if (cacheAge < MAX_CACHE_AGE) {
                    console.log(`📦 Используем кэш с диска для TMDB: ${mediaType}/${id}`);
                    tmdbCache.set(key, data.data || data);
                    return data.data || data;
                }
            }
        } catch (e) {
            console.error(`Ошибка чтения кэша TMDB ${key}:`, e.message);
        }
        return null;
    }

    function getFromCacheDetail(mediaType, id) {
        const key = `${mediaType}_${id}`;
        if (tmdbDetailCache.has(key)) {
            console.log(`📦 Используем детали из RAM для TMDB: ${mediaType}/${id}`);
            return tmdbDetailCache.get(key);
        }
        const cachePath = path.join(TMDB_DETAIL_CACHE_DIR, `${key}.json`);
        try {
            if (fs.existsSync(cachePath)) {
                const data = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
                console.log(`📦 Используем детали с диска для TMDB: ${mediaType}/${id}`);
                tmdbDetailCache.set(key, data);
                return data;
            }
        } catch (e) {
            console.error(`Ошибка чтения кэша TMDB ${key}:`, e.message);
        }
        return null;
    }

    // ---- Запись в кэш (RAM + диск) ----
    function saveToCache(mediaType, id, data) {
        const key = `${mediaType}_${id}`;
        tmdbCache.set(key, data);
        const cachePath = path.join(TMDB_CACHE_DIR, `${key}.json`);
        const tempPath = cachePath + '.tmp';
        const cacheData = { data, timestamp: Date.now(), mediaType, id };
        try {
            fs.writeFileSync(tempPath, JSON.stringify(cacheData, null, 2));
            fs.renameSync(tempPath, cachePath);
            console.log(`💾 Сохранен кэш TMDB (RAM + диск): ${mediaType}/${id}`);
        } catch (e) {
            console.error(`Ошибка сохранения кэша TMDB ${key}:`, e.message);
        }
    }

    // ---- Загрузка TMDB кэша в RAM (чанками по 100 файлов) ----
    async function loadBasicToRAM() {
        try {
            if (!fs.existsSync(TMDB_CACHE_DIR)) return;
            const files = await fs.promises.readdir(TMDB_CACHE_DIR);
            const jsonFiles = files.filter(f => f.endsWith('.json'));
            const CHUNK_SIZE = 100;
            let loaded = 0;
            for (let i = 0; i < jsonFiles.length; i += CHUNK_SIZE) {
                const chunk = jsonFiles.slice(i, i + CHUNK_SIZE);
                await Promise.all(chunk.map(async (file) => {
                    try {
                        const filePath = path.join(TMDB_CACHE_DIR, file);
                        const content = await fs.promises.readFile(filePath, 'utf8');
                        const data = JSON.parse(content);
                        const key = file.replace('.json', '');
                        tmdbCache.set(key, data.data || data);
                        loaded++;
                    } catch (e) { }
                }));
                await new Promise(resolve => setImmediate(resolve));
            }
            console.log(`   ✅ TMDB базовый кэш: загружено ${loaded} записей`);
        } catch (e) {
            console.error('   ❌ Ошибка загрузки TMDB базового кэша:', e.message);
        }
    }

    async function loadDetailsToRAM() {
        try {
            if (!fs.existsSync(TMDB_DETAIL_CACHE_DIR)) return;
            const files = await fs.promises.readdir(TMDB_DETAIL_CACHE_DIR);
            const jsonFiles = files.filter(f => f.endsWith('.json'));
            const CHUNK_SIZE = 100;
            let loaded = 0;
            for (let i = 0; i < jsonFiles.length; i += CHUNK_SIZE) {
                const chunk = jsonFiles.slice(i, i + CHUNK_SIZE);
                await Promise.all(chunk.map(async (file) => {
                    try {
                        const filePath = path.join(TMDB_DETAIL_CACHE_DIR, file);
                        const content = await fs.promises.readFile(filePath, 'utf8');
                        const data = JSON.parse(content);
                        const key = file.replace('.json', '');
                        tmdbDetailCache.set(key, data);
                        loaded++;
                    } catch (e) { }
                }));
                await new Promise(resolve => setImmediate(resolve));
            }
            console.log(`   ✅ TMDB детальный кэш: загружено ${loaded} записей`);
        } catch (e) {
            console.error('   ❌ Ошибка загрузки TMDB детального кэша:', e.message);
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

    // ---- Скачивание и распаковка архивов TMDB ----
    async function downloadAndExtractCache() {
        const tempZip = path.join(APP_DIR, 'tmdbCache.zip');
        console.log('📥 Скачивание ZIP-архива TMDB кэша...');
        return new Promise((resolve, reject) => {
            const protocol = TMDB_BASIC_URL.startsWith('https') ? https : http;
            const req = protocol.get(TMDB_BASIC_URL, (res) => {
                if (res.statusCode !== 200) {
                    reject(new Error(`Ошибка HTTP ${res.statusCode}`));
                    return;
                }
                const fileStream = fs.createWriteStream(tempZip);
                res.pipe(fileStream);
                fileStream.on('finish', async () => {
                    fileStream.close();
                    console.log('📦 Распаковка ZIP...');
                    try {
                        await extractZipAsync(tempZip, TMDB_CACHE_DIR);
                        try { fs.unlinkSync(tempZip); } catch (e) { }
                        console.log(`✅ ZIP распакован в ${TMDB_CACHE_DIR}`);
                        await loadBasicToRAM();
                        resolve({ success: true });
                    } catch (err) {
                        reject(new Error(`Ошибка распаковки: ${err.message}`));
                    }
                });
                fileStream.on('error', reject);
            });
            req.on('error', reject);
            req.setTimeout(60000, () => { req.destroy(); reject(new Error('Таймаут загрузки')); });
        });
    }

    async function downloadAndExtractCacheDetails() {
        const tempZip = path.join(APP_DIR, 'tmdbCacheDetails.zip');
        console.log('📥 Скачивание ZIP-архива TMDB кэша деталей...');
        return new Promise((resolve, reject) => {
            const protocol = TMDB_DETAILS_URL.startsWith('https') ? https : http;
            const req = protocol.get(TMDB_DETAILS_URL, (res) => {
                if (res.statusCode !== 200) {
                    reject(new Error(`Ошибка HTTP ${res.statusCode}`));
                    return;
                }
                const fileStream = fs.createWriteStream(tempZip);
                res.pipe(fileStream);
                fileStream.on('finish', async () => {
                    fileStream.close();
                    console.log('📦 Распаковка ZIP деталей...');
                    try {
                        await extractZipAsync(tempZip, TMDB_DETAIL_CACHE_DIR);
                        try { fs.unlinkSync(tempZip); } catch (e) { }
                        console.log(`✅ ZIP деталей распакован в ${TMDB_DETAIL_CACHE_DIR}`);
                        await loadDetailsToRAM();
                        resolve({ success: true });
                    } catch (err) {
                        reject(new Error(`Ошибка распаковки: ${err.message}`));
                    }
                });
                fileStream.on('error', reject);
            });
            req.on('error', reject);
            req.setTimeout(60000, () => { req.destroy(); reject(new Error('Таймаут загрузки')); });
        });
    }

    // ---- Кэширование TMDB данных для каталога ----
    async function cacheCatalogData(catalogName, catalogData) {
        const items = catalogData.items || [];
        const toCache = items.filter(item => {
            if (!item.id) return false;
            const mediaType = item.media_type || (catalogName.includes('tv') ? 'tv' : 'movie');
            return !getFromCache(mediaType, item.id);
        });

        console.log(`🔄 Кэширование ${toCache.length} из ${items.length} элементов для ${catalogName}`);
        const BATCH_SIZE = 10;
        const DELAY_BETWEEN_BATCHES = 200;
        let cached = 0, failed = 0;

        for (let i = 0; i < toCache.length; i += BATCH_SIZE) {
            const batch = toCache.slice(i, i + BATCH_SIZE);
            const results = await Promise.allSettled(batch.map(async (item) => {
                const mediaType = item.media_type || (catalogName.includes('tv') ? 'tv' : 'movie');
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
        getFromCacheDetail,
        saveToCache,
        loadBasicToRAM,
        loadDetailsToRAM,
        downloadAndExtractCache,
        downloadAndExtractCacheDetails,
        cacheCatalogData
    };
}

module.exports = { createTmdbService };