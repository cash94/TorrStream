const fs = require('fs');
const path = require('path');

function createTrafficService(ctx) {
    const { dirs } = ctx;
    const { TRAFFIC_DIR } = dirs;
    const clients = ctx.services.clients;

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

    async function flushTrafficToDisk() {
        trafficFlushTimer = null;
        if (trafficMemoryCache.size === 0) return;

        const cacheSnapshot = new Map(trafficMemoryCache);
        trafficMemoryCache.clear();

        const grouped = {};
        for (const [key, bytes] of cacheSnapshot.entries()) {
            const lastUnderscore = key.lastIndexOf('_');
            const clientId = key.substring(0, lastUnderscore);
            const monthKey = key.substring(lastUnderscore + 1);
            if (!grouped[clientId]) grouped[clientId] = {};
            grouped[clientId][monthKey] = (grouped[clientId][monthKey] || 0) + bytes;
        }

        const writePromises = [];
        for (const [clientId, months] of Object.entries(grouped)) {
            for (const [monthKey, bytes] of Object.entries(months)) {
                writePromises.push((async () => {
                    const fileName = `traffic-${clientId}-${monthKey}.json`;
                    const filePath = path.join(TRAFFIC_DIR, fileName);
                    const tempPath = filePath + '.tmp';

                    let diskData = { bytes: 0 };
                    try {
                        const content = await fs.promises.readFile(filePath, 'utf8').catch(() => null);
                        if (content) {
                            const existing = JSON.parse(content);
                            diskData.bytes = existing.bytes || 0;
                        }
                    } catch (e) { }

                    diskData.bytes += bytes;
                    diskData.lastUpdated = Date.now();
                    diskData.clientId = clientId;
                    diskData.month = monthKey;

                    try {
                        await fs.promises.writeFile(tempPath, JSON.stringify(diskData, null, 2));
                        await fs.promises.rename(tempPath, filePath);
                    } catch (e) {
                        console.error(`Ошибка сохранения файла трафика ${fileName}:`, e);
                    }
                })());
            }
        }

        await Promise.all(writePromises);
    }

    async function getMonths() {
        const files = await fs.promises.readdir(TRAFFIC_DIR);
        const monthsSet = new Set();
        for (const file of files) {
            if (file.startsWith('traffic-') && file.endsWith('.json')) {
                const match = file.match(/-(\d{4}-\d{2}).json$/);
                if (match) monthsSet.add(match[1]);
            }
        }
        for (const key of trafficMemoryCache.keys()) {
            const lastUnderscore = key.lastIndexOf('_');
            monthsSet.add(key.substring(lastUnderscore + 1));
        }
        return Array.from(monthsSet).sort().reverse();
    }

    async function getClientsTraffic(monthKey) {
        const suffix = `-${monthKey}.json`;
        let trafficData = {};

        const files = await fs.promises.readdir(TRAFFIC_DIR);
        const matchingFiles = files.filter(f => f.startsWith('traffic-') && f.endsWith(suffix));

        await Promise.all(matchingFiles.map(async (file) => {
            const clientId = file.replace('traffic-', '').replace(suffix, '');
            try {
                const content = await fs.promises.readFile(path.join(TRAFFIC_DIR, file), 'utf8');
                const data = JSON.parse(content);
                trafficData[clientId] = data.bytes || 0;
            } catch (e) { }
        }));

        for (const [key, bytes] of trafficMemoryCache.entries()) {
            const lastUnderscore = key.lastIndexOf('_');
            const mKey = key.substring(lastUnderscore + 1);
            const cId = key.substring(0, lastUnderscore);
            if (mKey === monthKey) {
                trafficData[cId] = (trafficData[cId] || 0) + bytes;
            }
        }

        return trafficData;
    }

    async function getClientTrafficHistory(clientId) {
        const prefix = `traffic-${clientId}-`;
        const suffix = `.json`;
        let history = {};

        const files = await fs.promises.readdir(TRAFFIC_DIR);
        const matchingFiles = files.filter(f => f.startsWith(prefix) && f.endsWith(suffix));

        await Promise.all(matchingFiles.map(async (file) => {
            const monthKey = file.replace(prefix, '').replace(suffix, '');
            try {
                const content = await fs.promises.readFile(path.join(TRAFFIC_DIR, file), 'utf8');
                const data = JSON.parse(content);
                history[monthKey] = data.bytes || 0;
            } catch (e) { }
        }));

        for (const [key, bytes] of trafficMemoryCache.entries()) {
            const lastUnderscore = key.lastIndexOf('_');
            const mKey = key.substring(lastUnderscore + 1);
            const cId = key.substring(0, lastUnderscore);
            if (cId === clientId) {
                history[mKey] = (history[mKey] || 0) + bytes;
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
        getClientTrafficHistory,
        trafficMemoryCache
    };
}

module.exports = { createTrafficService };