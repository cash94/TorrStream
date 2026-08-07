const fs = require('fs');
const path = require('path');

function createHistoryService(ctx) {
    const { stores, dirs } = ctx;
    const { historyStore } = stores;
    const { HISTORY_DIR } = dirs;

    function getClientHistory(clientId) {
        const data = historyStore.get(clientId);
        if (data) {
            if (!data.history) data.history = [];
            return data;
        }
        return { history: [], lastUpdated: Date.now() };
    }

    function saveClientHistory(clientId, historyData) {
        const dataToSave = {
            history: historyData.history || [],
            lastUpdated: Date.now()
        };
        if (historyStore.set(clientId, dataToSave)) {
            console.log(`💾 История сохранена для клиента ${clientId}: ${dataToSave.history.length} записей`);
        }
    }

    function addToHistory(clientId, tmdbId, title, mediaType, posterPath = null) {
        if (!tmdbId || !title) {
            console.error('Невозможно добавить в историю: отсутствует tmdbId или title');
            return false;
        }
        const historyData = getClientHistory(clientId);
        let historyList = historyData.history || [];

        const existingIndex = historyList.findIndex(item =>
            item.tmdbId === String(tmdbId) && item.mediaType === mediaType
        );

        const newEntry = {
            tmdbId: String(tmdbId), title, mediaType, posterPath,
            timestamp: Date.now(), watchedAt: new Date().toISOString()
        };

        if (existingIndex !== -1) historyList.splice(existingIndex, 1);
        historyList.unshift(newEntry);
        if (historyList.length > 100) historyList = historyList.slice(0, 100);

        saveClientHistory(clientId, { history: historyList });
        console.log(`📝 Добавлено в историю (${clientId}): ${title} (${mediaType})`);
        return true;
    }

    function removeFromHistory(clientId, tmdbId, mediaType) {
        const historyData = getClientHistory(clientId);
        let historyList = historyData.history || [];
        const newHistory = historyList.filter(item =>
            !(item.tmdbId === String(tmdbId) && item.mediaType === mediaType)
        );
        if (newHistory.length !== historyList.length) {
            saveClientHistory(clientId, { history: newHistory });
            console.log(`🗑️ Удалено из истории (${clientId}): tmdbId=${tmdbId}, mediaType=${mediaType}`);
            return true;
        }
        return false;
    }

    function clearClientHistory(clientId) {
        saveClientHistory(clientId, { history: [] });
        console.log(`🧹 История клиента ${clientId} очищена`);
        return true;
    }

    // Асинхронная статистика для админки (fs.promises, параллельное чтение)
    async function getHistoryStats() {
        const historyStats = {};
        const files = await fs.promises.readdir(HISTORY_DIR);
        const jsonFiles = files.filter(f => f.endsWith('.json'));

        await Promise.all(jsonFiles.map(async (file) => {
            const clientId = file.replace('.json', '');
            try {
                const content = await fs.promises.readFile(path.join(HISTORY_DIR, file), 'utf8');
                const data = JSON.parse(content);
                const historyList = data.history || [];
                historyStats[clientId] = {
                    totalWatched: historyList.length,
                    lastUpdated: data.lastUpdated,
                    recentWatched: historyList.slice(0, 5).map(item => ({
                        tmdbId: item.tmdbId, title: item.title,
                        mediaType: item.mediaType, watchedAt: item.watchedAt
                    }))
                };
            } catch (e) { /* игнорируем битые файлы */ }
        }));

        return historyStats;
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