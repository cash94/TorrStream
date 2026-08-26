/**
 * Учёт трафика по клиентам и месяцам.
 *
 * Накопление в памяти со сбросом раз в минуту сохранено — трафик прибавляется
 * на каждый отданный чанк, и писать это в БД сразу незачем. Изменилось другое:
 * прежний сброс читал файл, прибавлял в JS и перезаписывал, так что два
 * одновременных сброса теряли инкремент. Теперь прибавление выполняет сам SQL
 * (ON CONFLICT DO UPDATE SET bytes = bytes + excluded.bytes), и потерять его
 * нельзя.
 *
 * Три функции чтения раньше делали readdir с разбором всех файлов; теперь это
 * три запроса.
 */
function createTrafficService(ctx) {
    const { repos } = ctx;

    const trafficMemoryCache = new Map();
    let trafficFlushTimer = null;

    function getCurrentMonthKey() {
        const now = new Date();
        return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
    }

    function addClientTraffic(clientId, bytes) {
        if (!clientId || bytes <= 0) return;
        const monthKey = getCurrentMonthKey();
        const cacheKey = `${clientId}_${monthKey}`;
        const current = trafficMemoryCache.get(cacheKey) || 0;
        trafficMemoryCache.set(cacheKey, current + bytes);

        if (!trafficFlushTimer) {
            trafficFlushTimer = setTimeout(flushTrafficToDisk, 60000);
        }
    }

    function splitCacheKey(key) {
        const i = key.lastIndexOf('_');
        return { clientId: key.substring(0, i), month: key.substring(i + 1) };
    }

    async function flushTrafficToDisk() {
        trafficFlushTimer = null;
        if (trafficMemoryCache.size === 0) return;

        const cacheSnapshot = new Map(trafficMemoryCache);
        trafficMemoryCache.clear();

        const entries = [];
        for (const [key, bytes] of cacheSnapshot.entries()) {
            const { clientId, month } = splitCacheKey(key);
            entries.push({ clientId, month, bytes });
        }

        try {
            repos.traffic.increment(entries);
        } catch (e) {
            // Возвращаем несохранённое в аккумулятор, чтобы не потерять счёт
            // до следующего сброса.
            for (const [key, bytes] of cacheSnapshot.entries()) {
                trafficMemoryCache.set(key, (trafficMemoryCache.get(key) || 0) + bytes);
            }
            console.error('Ошибка сохранения трафика:', e.message);
        }
    }

    async function getMonths() {
        const monthsSet = new Set(repos.traffic.months());
        for (const key of trafficMemoryCache.keys()) {
            monthsSet.add(splitCacheKey(key).month);
        }
        return Array.from(monthsSet).sort().reverse();
    }

    async function getClientsTraffic(monthKey) {
        const trafficData = repos.traffic.byMonth(monthKey);
        for (const [key, bytes] of trafficMemoryCache.entries()) {
            const { clientId, month } = splitCacheKey(key);
            if (month === monthKey) {
                trafficData[clientId] = (trafficData[clientId] || 0) + bytes;
            }
        }
        return trafficData;
    }

    async function getClientTrafficHistory(clientId) {
        const history = repos.traffic.byClient(clientId);
        for (const [key, bytes] of trafficMemoryCache.entries()) {
            const parts = splitCacheKey(key);
            if (parts.clientId === clientId) {
                history[parts.month] = (history[parts.month] || 0) + bytes;
            }
        }
        return history;
    }

    return {
        addClientTraffic,
        flushTrafficToDisk,
        getCurrentMonthKey,
        getMonths,
        getClientsTraffic,
        getClientTrafficHistory
    };
}

module.exports = { createTrafficService };
