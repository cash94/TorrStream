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
        getHistoryStats
    };
}

module.exports = { createHistoryService };
