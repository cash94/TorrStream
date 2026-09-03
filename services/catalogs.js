const fs = require('fs');
const path = require('path');
const https = require('https');
const http = require('http');

const CATALOG_SOURCES = {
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
    kp_top250: 'https://cash94.github.io/releases/kp_top250_id.json',
    kp_top250_tv: 'https://cash94.github.io/releases/kp_top250_tv_id.json',
    kp_family: 'https://cash94.github.io/releases/kp_family_id.json',
    kp_comics: 'https://cash94.github.io/releases/kp_comics_id.json',
    kp_love: 'https://cash94.github.io/releases/kp_love_id.json'
};

const CATALOG_DISPLAY_NAMES = {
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
    kp_top250: '⭐ Кинопоиск · Топ 250 фильмов',
    kp_top250_tv: '⭐ Кинопоиск · Топ 250 сериалов',
    kp_family: '👨‍👩‍👧 Кинопоиск · Семейное',
    kp_comics: '🦸 Кинопоиск · Комиксы',
    kp_love: '💗 Кинопоиск · Про любовь'
};

function createCatalogsService(ctx) {
    const { catalogsCache, config, formatBytes } = ctx;
    const { CATALOG_DIR } = config;
    const tmdb = ctx.services.tmdb;

    function getDisplayName(name) {
        return CATALOG_DISPLAY_NAMES[name] || name;
    }

    function getInfo() {
        const catalogs = {};
        for (const name of Object.keys(CATALOG_SOURCES)) {
            const filePath = path.join(CATALOG_DIR, `${name}.json`);
            try {
                if (fs.existsSync(filePath)) {
                    const stats = fs.statSync(filePath);
                    let itemCount = null;
                    const cached = catalogsCache.get(name);
                    if (cached) {
                        itemCount = cached.items ? cached.items.length : (Array.isArray(cached) ? cached.length : null);
                    }
                    catalogs[name] = {
                        exists: true,
                        size: stats.size,
                        sizeFormatted: formatBytes(stats.size),
                        lastModified: stats.mtimeMs,
                        lastModifiedISO: new Date(stats.mtimeMs).toISOString(),
                        itemCount
                    };
                } else {
                    catalogs[name] = { exists: false };
                }
            } catch (error) {
                catalogs[name] = { exists: false, error: error.message };
            }
        }
        return catalogs;
    }

    async function downloadAndExtractGzip(url, outputPath) {
        return new Promise((resolve, reject) => {
            console.log(`📥 Загрузка каталога: ${url}`);
            const protocol = url.startsWith('https') ? https : http;
            const request = protocol.get(url, (response) => {
                if (response.statusCode !== 200) {
                    reject(new Error(`HTTP ${response.statusCode}: ${response.statusMessage}`));
                    return;
                }
                const tempPath = outputPath + '.gz';
                const fileStream = fs.createWriteStream(tempPath);
                response.pipe(fileStream);
                fileStream.on('finish', async () => {
                    fileStream.close();
                    console.log(`📦 Файл загружен, распаковка через Worker Thread...`);
                    try {
                        await ctx.workers.gzip.run({
                            type: 'gunzip',
                            inputPath: tempPath,
                            outputPath: outputPath
                        });
                        try { fs.unlinkSync(tempPath); } catch (e) { }
                        console.log(`✅ Каталог распакован и сохранен: ${outputPath}`);
                        await formatJsonFile(outputPath);
                        resolve(outputPath);
                    } catch (err) {
                        reject(new Error(`Ошибка распаковки gzip: ${err.message}`));
                    }
                });
                fileStream.on('error', reject);
            });
            request.on('error', reject);
            request.setTimeout(30000, () => {
                request.destroy();
                reject(new Error('Таймаут загрузки'));
            });
        });
    }

    async function formatJsonFile(filePath) {
        try {
            console.log(`📝 Форматирование JSON: ${filePath}`);
            const content = fs.readFileSync(filePath, 'utf8');
            const result = await ctx.workers.json.run({
                type: 'parseAndClean',
                content: content
            });
            if (result.success) {
                if (result.data.items && Array.isArray(result.data.items)) {
                    console.log(`   Добавлено all_index: ${result.data.all_index}`);
                    console.log(`   Добавлено num_index для ${result.itemCount} элементов`);
                }
                const formatted = JSON.stringify(result.data, null, 2);
                fs.writeFileSync(filePath, formatted, 'utf8');
                console.log(`✅ JSON отформатирован: ${filePath}`);
                return filePath;
            } else {
                throw new Error(result.error);
            }
        } catch (error) {
            console.error(`❌ Ошибка форматирования JSON: ${error.message}`);
            throw error;
        }
    }

    function loadToRAM(name) {
        const filePath = path.join(CATALOG_DIR, `${name}.json`);
        try {
            if (fs.existsSync(filePath)) {
                const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
                catalogsCache.set(name, data);
                console.log(`🧠 Каталог ${name} загружен в RAM (${data.items ? data.items.length : 0} элементов)`);
            }
        } catch (e) {
            console.error(`❌ Ошибка загрузки каталога ${name} в RAM:`, e.message);
        }
    }

    function getFromRAM(name) {
        if (catalogsCache.has(name)) return catalogsCache.get(name);
        loadToRAM(name);
        return catalogsCache.get(name) || null;
    }

    async function updateAll() {
        console.log('🔄 Начало обновления каталогов...');
        const results = { success: [], failed: [] };
        for (const [name, url] of Object.entries(CATALOG_SOURCES)) {
            const outputPath = path.join(CATALOG_DIR, `${name}.json`);
            try {
                await downloadAndExtractGzip(url, outputPath);
                results.success.push(name);
            } catch (error) {
                console.error(`❌ Ошибка загрузки каталога ${name}:`, error.message);
                results.failed.push({ name, error: error.message });
            }
        }
        console.log(`📊 Результат обновления каталогов: +${results.success.length}, -${results.failed.length}`);
        console.log('🔄 Обновление каталогов в RAM...');
        for (const name of results.success) {
            loadToRAM(name);
        }
        return results;
    }

    async function initialize() {
        console.log('🔍 Проверка наличия каталогов...');
        const existingFiles = fs.readdirSync(CATALOG_DIR);
        const requiredFiles = Object.keys(CATALOG_SOURCES).map(name => `${name}.json`);
        const missingFiles = requiredFiles.filter(file => !existingFiles.includes(file));

        if (missingFiles.length > 0) {
            console.log(`📦 Отсутствуют файлы: ${missingFiles.join(', ')}`);
            console.log('🚀 Начинаем первоначальную загрузку каталогов...');
            await updateAll();
        } else {
            console.log('✅ Все каталоги уже загружены');
        }

        console.log('🧠 Загружаем каталоги в оперативную память...');
        for (const name of Object.keys(CATALOG_SOURCES)) {
            loadToRAM(name);
        }

        tmdb.downloadAndExtractCache().catch(e => console.error('❌ Фоновое обновление TMDB кэша не удалось:', e.message));
        tmdb.downloadAndExtractCacheDetails().catch(e => console.error('❌ Фоновое обновление TMDB деталей не удалось:', e.message));
    }

    // Периодическое обновление каждые 6 часов
    const updateInterval = setInterval(async () => {
        console.log('⏰ Запланированное обновление каталогов (каждые 6 часов)');
        await updateAll();
    }, 6 * 60 * 60 * 1000);

    return {
        CATALOG_SOURCES,
        getDisplayName,
        getInfo,
        getFromRAM,
        loadToRAM,
        updateAll,
        initialize,
        downloadAndExtractGzip,
        stop() { clearInterval(updateInterval); }
    };
}

module.exports = { createCatalogsService };