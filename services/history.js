var fs = require('fs');
var path = require('path');

var DAY_MS = 86400000;
var RETRY_MS = 60000;

/**
 * История просмотров.
 *
 * Прежде это был массив до 100 элементов в одном JSON-файле на клиента:
 * добавление означало прочитать файл, найти дубль через findIndex, splice,
 * unshift, обрезать до 100 и записать файл целиком. Теперь каждый элемент —
 * строка, дубли снимает первичный ключ (client_id, tmdb_id, media_type),
 * порядок даёт ORDER BY watched_at DESC, а обрезку — один DELETE.
 *
 * Контракт наружу сохранён: getClientHistory отдаёт { history, lastUpdated },
 * элементы содержат те же поля, включая watchedAt.
 */
function createHistoryService(ctx) {
    const { repos } = ctx;
    var popular = null;
    var popularTimer;

    function startPopular(appDir) {
        var cachePath = path.join(appDir, 'popular-weekly.json');
        var tempPath = cachePath + '.' + process.pid + '.tmp';
        try {
            var cached = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
            if (cached && Array.isArray(cached.items) && Number.isFinite(cached.updatedAt)) popular = cached;
        } catch (error) {
            if (error.code !== 'ENOENT') console.warn('Кэш популярных просмотров:', error.message);
        }

        function refresh() {
            var now = Date.now();
            // 03:00 по Москве соответствует полуночи UTC.
            var dayStart = Math.floor(now / DAY_MS) * DAY_MS;
            var delay = dayStart + DAY_MS - now;
            if (!popular || popular.updatedAt < dayStart || popular.updatedAt > now) {
                try {
                    var items = ctx.db.db.prepare([
                        'SELECT CAST(tmdb_id AS INTEGER) AS id, media_type,',
                        "MAX(NULLIF(title, '')) AS title, MAX(NULLIF(poster_path, '')) AS poster_path",
                        'FROM history WHERE watched_at BETWEEN ? AND ?',
                        "AND media_type IN ('movie', 'tv')",
                        'GROUP BY media_type, tmdb_id',
                        'ORDER BY COUNT(*) DESC, media_type, tmdb_id LIMIT 20'
                    ].join(' ')).all(now - 7 * DAY_MS, now);
                    var snapshot = { items: items.map(function (item) {
                        return {
                            id: item.id,
                            media_type: item.media_type,
                            title: item.title,
                            name: item.title,
                            poster_path: item.poster_path
                        };
                    }), updatedAt: now };
                    fs.writeFileSync(tempPath, JSON.stringify(snapshot));
                    fs.renameSync(tempPath, cachePath);
                    popular = snapshot;
                } catch (error) {
                    console.warn('Обновление популярных просмотров:', error.message);
                    delay = Math.min(delay, RETRY_MS);
                }
            }
            popularTimer = setTimeout(refresh, delay);
            popularTimer.unref();
        }
        refresh();
    }

    function stopPopular() {
        clearTimeout(popularTimer);
    }

    function getPopular() {
        if (!popular) return null;
        var now = Date.now();
        return {
            success: true,
            items: popular.items,
            refreshIn: DAY_MS - now % DAY_MS,
            stale: popular.updatedAt < Math.floor(now / DAY_MS) * DAY_MS
        };
    }

    function getClientHistory(clientId) {
        return repos.history.get(clientId);
    }

    function saveClientHistory(clientId, historyData) {
        const items = historyData.history || [];
        if (repos.history.replace(clientId, items)) {
            console.log(`💾 История сохранена для клиента ${clientId}: ${items.length} записей`);
        }
    }

    function addToHistory(clientId, tmdbId, title, mediaType, posterPath = null) {
        if (!tmdbId || !title) {
            console.error('Невозможно добавить в историю: отсутствует tmdbId или title');
            return false;
        }
        repos.history.add(clientId, {
            tmdbId: String(tmdbId), title, mediaType, posterPath,
            timestamp: Date.now()
        });
        console.log(`📝 Добавлено в историю (${clientId}): ${title} (${mediaType})`);
        return true;
    }

    function removeFromHistory(clientId, tmdbId, mediaType) {
        if (repos.history.remove(clientId, tmdbId, mediaType)) {
            console.log(`🗑️ Удалено из истории (${clientId}): tmdbId=${tmdbId}, mediaType=${mediaType}`);
            return true;
        }
        return false;
    }

    function clearClientHistory(clientId) {
        repos.history.replace(clientId, []);
        console.log(`🧹 История клиента ${clientId} очищена`);
        return true;
    }

    // Прежде обходила весь каталог истории с параллельным чтением файлов;
    // теперь три запроса. Async сохранён — вызывающий код её ожидает.
    async function getHistoryStats() {
        return repos.history.stats();
    }

    return {
        getClientHistory,
        saveClientHistory,
        addToHistory,
        removeFromHistory,
        clearClientHistory,
        getHistoryStats: getHistoryStats,
        startPopular: startPopular,
        stopPopular: stopPopular,
        getPopular: getPopular
    };
}

module.exports = { createHistoryService };
