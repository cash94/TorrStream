const { Router } = require('express');
const { catalogNameSchema, validate } = require('../lib/validation');
const asyncHandler = require('../lib/async-handler.js');

function createCatalogsRoutes(ctx) {
    const router = Router();
    const catalogs = ctx.services.catalogs;
    const tmdb = ctx.services.tmdb;

    // Кэширование TMDB для каталога — фоном: это сотни запросов к зеркалу,
    // держать ради них HTTP-ответ открытым нельзя
    function cacheTmdbInBackground(names) {
        (async () => {
            for (const name of names) {
                const data = catalogs.getData(name);
                if (!data) continue;
                try {
                    const result = await tmdb.cacheCatalogData(name, data);
                    console.log(`📊 Результат кэширования для ${name}:`, result);
                } catch (err) {
                    console.error(`❌ Ошибка кэширования для ${name}:`, err.message);
                }
            }
            // Детали для новых элементов каталога — тем же заходом
            catalogs.syncCatalogDetails();
        })();
    }

    // GET /api/catalogs
    router.get('/catalogs', (req, res) => {
        const info = catalogs.getInfo();
        const catalogsList = Object.entries(info)
            .filter(([, i]) => i.exists)
            .map(([name, i]) => ({
                id: name,
                name: catalogs.getDisplayName(name),
                file: `${name}.json`,
                size: i.size,
                sizeFormatted: i.sizeFormatted,
                lastModified: i.lastModified,
                lastModifiedISO: i.lastModifiedISO
            }));
        res.json({ success: true, catalogs: catalogsList });
    });

    // GET /api/catalog/:name — готовый ответ из памяти, ETag/304, gzip
    router.get('/catalog/:name', validate(catalogNameSchema, 'params'), (req, res) => {
        const { name } = req.validated;
        if (!catalogs.CATALOG_SOURCES[name]) return res.status(404).json({ success: false, error: 'Каталог не найден' });
        const entry = catalogs.getEntry(name);
        if (!entry) return res.status(404).json({ success: false, error: 'Файл каталога не найден' });

        res.setHeader('ETag', entry.etag);
        res.setHeader('Last-Modified', new Date(entry.updatedAt).toUTCString());
        res.setHeader('Cache-Control', 'no-cache');
        res.setHeader('Vary', 'Accept-Encoding');
        if (req.headers['if-none-match'] === entry.etag) return res.status(304).end();

        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        // compression() не трогает ответ с уже выставленным Content-Encoding
        if (/\bgzip\b/.test(req.headers['accept-encoding'] || '')) {
            res.setHeader('Content-Encoding', 'gzip');
            res.setHeader('Content-Length', entry.gzip.length);
            return res.end(entry.gzip);
        }
        res.setHeader('Content-Length', entry.body.length);
        res.end(entry.body);
    });

    // GET /api/catalog/:name/items
    router.get('/catalog/:name/items', validate(catalogNameSchema, 'params'), (req, res) => {
        const { name } = req.validated;
        if (!catalogs.CATALOG_SOURCES[name]) return res.status(404).json({ success: false, error: 'Каталог не найден' });
        const jsonData = catalogs.getData(name);
        if (!jsonData) return res.status(404).json({ success: false, error: 'Файл каталога не найден' });
        const allItems = jsonData.items || [];
        const totalItems = jsonData.all_index || allItems.length;
        const fromIndex = Math.max(0, parseInt(req.query.from, 10) || 0);
        const limitCount = Math.min(500, Math.max(1, parseInt(req.query.limit, 10) || 50));
        const items = allItems.slice(fromIndex, fromIndex + limitCount);
        const itemsWithIndex = items.map((item, idx) =>
            item.num_index === undefined ? { ...item, num_index: fromIndex + idx } : item);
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
        if (!catalogs.CATALOG_SOURCES[name]) return res.status(404).json({ success: false, error: 'Каталог не найден' });
        if (!catalogs.getEntry(name)) return res.status(404).json({ success: false, error: 'Файл каталога не найден' });
        const item = catalogs.getItem(name, req.params.id);
        if (!item) return res.status(404).json({ success: false, error: 'Элемент не найден' });
        res.json({ success: true, item });
    });

    // POST /api/catalog/:name/update
    router.post('/catalog/:name/update', validate(catalogNameSchema, 'params'), asyncHandler(async (req, res) => {
        const { name } = req.validated;
        if (!catalogs.CATALOG_SOURCES[name]) {
            return res.status(404).json({ success: false, error: 'Каталог не найден' });
        }
        // force — только администратору (кнопка «Обновить» в админке): у
        // остальных повтор чаще раза в 15 минут не качает каталог заново
        const wantsForce = req.query.force === '1' || (req.body && req.body.force === true);
        const s = wantsForce && ctx.services.access ? ctx.services.access.session(req) : null;
        const force = !!(s && s.role === 'admin');
        try {
            const { changed, skipped, retryInSec } = await catalogs.requestUpdate(name, { force });
            if (changed) cacheTmdbInBackground([name]);
            res.json(skipped
                ? { success: true, changed: false, skipped: true, retryInSec, message: `Каталог ${name} недавно проверялся` }
                : { success: true, changed, message: `Каталог ${name} успешно обновлен` });
        } catch (error) {
            console.error(`Ошибка обновления каталога ${name}:`, error.message);
            res.status(500).json({ success: false, error: error.message });
        }
    }));

    // POST /api/catalogs/update-all — только админка: перезагрузка всех
    // каталогов разом, открытой её оставлять нельзя
    router.post('/catalogs/update-all', ctx.middleware.requireAdmin, asyncHandler(async (req, res) => {
        try {
            const results = await catalogs.updateAll();
            cacheTmdbInBackground(results.changed);
            // tmdbCache раньше содержал итоги кэширования; теперь оно идёт фоном
            res.json({ success: true, results, tmdbCache: { background: true, catalogs: results.changed } });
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
