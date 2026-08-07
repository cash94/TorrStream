const { Router } = require('express');
const { catalogNameSchema, validate } = require('../lib/validation');
const asyncHandler = require('../lib/async-handler.js');

function createCatalogsRoutes(ctx) {
    const router = Router();
    const catalogs = ctx.services.catalogs;
    const tmdb = ctx.services.tmdb;

    // GET /api/catalogs
    router.get('/catalogs', (req, res) => {
        try {
            const catalogsList = [];
            Object.keys(catalogs.CATALOG_SOURCES).forEach(name => {
                const filePath = require('path').join(ctx.config.CATALOG_DIR, `${name}.json`);
                if (require('fs').existsSync(filePath)) {
                    const stats = require('fs').statSync(filePath);
                    catalogsList.push({
                        id: name,
                        name: catalogs.getDisplayName(name),
                        file: `${name}.json`,
                        size: stats.size,
                        sizeFormatted: ctx.formatBytes(stats.size),
                        lastModified: stats.mtimeMs,
                        lastModifiedISO: new Date(stats.mtimeMs).toISOString()
                    });
                }
            });
            res.json({ success: true, catalogs: catalogsList });
        } catch (error) {
            console.error('Ошибка в /api/catalogs:', error);
            res.status(500).json({ success: false, error: 'Внутренняя ошибка сервера' });
        }
    });

    // GET /api/catalog/:name
    router.get('/catalog/:name', validate(catalogNameSchema, 'params'), (req, res) => {
        const { name } = req.validated;
        if (!catalogs.CATALOG_SOURCES[name]) return res.status(404).json({ success: false, error: 'Каталог не найден' });
        const jsonData = catalogs.getFromRAM(name);
        if (!jsonData) return res.status(404).json({ success: false, error: 'Файл каталога не найден' });
        const filePath = require('path').join(ctx.config.CATALOG_DIR, `${name}.json`);
        let mtimeMs = Date.now();
        try { mtimeMs = require('fs').statSync(filePath).mtimeMs; } catch (e) { }
        res.json({
            success: true,
            name: name,
            displayName: catalogs.getDisplayName(name),
            data: jsonData,
            itemsCount: jsonData.items ? jsonData.items.length : 0,
            lastModified: mtimeMs
        });
    });

    // GET /api/catalog/:name/items
    router.get('/catalog/:name/items', validate(catalogNameSchema, 'params'), (req, res) => {
        const { name } = req.validated;
        const { from = 0, limit = 50 } = req.query;
        if (!catalogs.CATALOG_SOURCES[name]) return res.status(404).json({ success: false, error: 'Каталог не найден' });
        const jsonData = catalogs.getFromRAM(name);
        if (!jsonData) return res.status(404).json({ success: false, error: 'Файл каталога не найден' });
        const allItems = jsonData.items || [];
        const totalItems = jsonData.all_index || allItems.length;
        const fromIndex = parseInt(from, 10);
        const limitCount = parseInt(limit, 10);
        const items = allItems.slice(fromIndex, fromIndex + limitCount);
        const itemsWithIndex = items.map((item, idx) => {
            if (item.num_index === undefined) return { ...item, num_index: fromIndex + idx };
            return item;
        });
        res.json({
            success: true,
            items: itemsWithIndex,
            pagination: {
                from: fromIndex, limit: limitCount, returned: items.length,
                total: totalItems, hasMore: fromIndex + items.length < totalItems
            }
        });
    });

    // GET /api/catalog/:name/item/:id
    router.get('/catalog/:name/item/:id', validate(catalogNameSchema, 'params'), (req, res) => {
        const { name } = req.validated;
        const { id } = req.params;
        if (!catalogs.CATALOG_SOURCES[name]) return res.status(404).json({ success: false, error: 'Каталог не найден' });
        const jsonData = catalogs.getFromRAM(name);
        if (!jsonData) return res.status(404).json({ success: false, error: 'Файл каталога не найден' });
        const item = (jsonData.items || []).find(item => item.id == id);
        if (!item) return res.status(404).json({ success: false, error: 'Элемент не найден' });
        res.json({ success: true, item });
    });

    // POST /api/catalog/:name/update
    router.post('/catalog/:name/update', validate(catalogNameSchema, 'params'), asyncHandler(async (req, res) => {
        const { name } = req.validated;
        if (!catalogs.CATALOG_SOURCES[name]) {
            return res.status(404).json({ success: false, error: 'Каталог не найден' });
        }
        const url = catalogs.CATALOG_SOURCES[name];
        const outputPath = require('path').join(ctx.config.CATALOG_DIR, `${name}.json`);
        try {
            await catalogs.downloadAndExtractGzip(url, outputPath);
            catalogs.loadToRAM(name);
            // Кэширование TMDB данных в фоне
            const catalogData = catalogs.getFromRAM(name);
            if (catalogData) {
                tmdb.cacheCatalogData(name, catalogData).then(result => {
                    console.log(`📊 Результат кэширования для ${name}:`, result);
                }).catch(err => {
                    console.error(`❌ Ошибка кэширования для ${name}:`, err);
                });
            }
            res.json({ success: true, message: `Каталог ${name} успешно обновлен` });
        } catch (error) {
            console.error(`Ошибка обновления каталога ${name}:`, error);
            res.status(500).json({ success: false, error: error.message });
        }
    }));

    // POST /api/catalogs/update-all
    router.post('/catalogs/update-all', asyncHandler(async (req, res) => {
        try {
            const results = await catalogs.updateAll();
            const cacheResults = [];
            for (const name of Object.keys(catalogs.CATALOG_SOURCES)) {
                if (results.success.includes(name)) {
                    const catalogData = catalogs.getFromRAM(name);
                    if (catalogData) {
                        const cacheResult = await tmdb.cacheCatalogData(name, catalogData);
                        cacheResults.push(cacheResult);
                        await new Promise(resolve => setTimeout(resolve, 500));
                    }
                }
            }
            res.json({ success: true, results, tmdbCache: cacheResults });
        } catch (error) {
            console.error('Ошибка обновления каталогов:', error);
            res.status(500).json({ success: false, error: error.message });
        }
    }));

    // GET /api/catalogs/status
    router.get('/catalogs/status', (req, res) => {
        const catalogsInfo = catalogs.getInfo();
        const loadedCatalogs = Object.entries(catalogsInfo)
            .filter(([_, info]) => info.exists)
            .map(([name, info]) => ({
                name,
                displayName: catalogs.getDisplayName(name),
                size: info.size,
                sizeFormatted: info.sizeFormatted,
                lastModified: info.lastModified,
                lastModifiedISO: info.lastModifiedISO,
                itemCount: info.itemCount
            }));
        const missingCatalogs = Object.keys(catalogs.CATALOG_SOURCES)
            .filter(name => !catalogsInfo[name]?.exists)
            .map(name => ({ name, displayName: catalogs.getDisplayName(name) }));
        res.json({
            success: true,
            loaded: loadedCatalogs,
            missing: missingCatalogs,
            totalLoaded: loadedCatalogs.length,
            totalMissing: missingCatalogs.length
        });
    });

    return router;
}

module.exports = { createCatalogsRoutes };