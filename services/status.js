const os = require('os');
const fs = require('fs');
const path = require('path');

function createStatusService(ctx) {
    const { config, formatBytes, activeStreams } = ctx;
    const { CATALOG_DIR, CACHE_DIR } = config;
    // HLS_DIR в config отсутствует: он зависит от RAM-диска, вычисляется в
    // server.js и присваивается в ctx уже после createContext. Прежний код
    // забирал его из config и всегда получал undefined, из-за чего раздел hls
    // в /api/status молча показывал нули. Читаем через ctx на момент вызова.

    let storageStatsCache = {
        catalog: { size: 0, sizeFormatted: '0 B', fileCount: 0 },
        hls: { size: 0, sizeFormatted: '0 B', fileCount: 0 },
        cache: { size: 0, sizeFormatted: '0 B', fileCount: 0 },
        fileInfoCache: { fileCount: 0 },
        clients: { fileCount: 0 },
        timecodes: { fileCount: 0 },
        audioPrefs: { fileCount: 0 },
        history: { fileCount: 0 },
        sync: { fileCount: 0 },
        database: { size: 0, sizeFormatted: '0 B' },
        total: { size: 0, sizeFormatted: '0 B' }
    };

    function formatUptime(seconds) {
        const days = Math.floor(seconds / 86400);
        const hours = Math.floor((seconds % 86400) / 3600);
        const minutes = Math.floor((seconds % 3600) / 60);
        const secs = Math.floor(seconds % 60);
        const parts = [];
        if (days > 0) parts.push(`${days}д`);
        if (hours > 0) parts.push(`${hours}ч`);
        if (minutes > 0) parts.push(`${minutes}м`);
        if (secs > 0 || parts.length === 0) parts.push(`${secs}с`);
        return parts.join(' ');
    }

    function getProcessLoad() {
        const cpuUsage = process.cpuUsage();
        const memoryUsage = process.memoryUsage();
        const uptime = process.uptime();
        const cpuUserPercent = (cpuUsage.user / 1000000 / uptime) * 100;
        const cpuSystemPercent = (cpuUsage.system / 1000000 / uptime) * 100;
        return {
            cpu: {
                user: cpuUsage.user,
                system: cpuUsage.system,
                userPercent: Math.min(cpuUserPercent.toFixed(2), 100),
                systemPercent: Math.min(cpuSystemPercent.toFixed(2), 100),
                totalPercent: Math.min((cpuUserPercent + cpuSystemPercent).toFixed(2), 100)
            },
            memory: {
                rss: memoryUsage.rss,
                heapTotal: memoryUsage.heapTotal,
                heapUsed: memoryUsage.heapUsed,
                external: memoryUsage.external,
                arrayBuffers: memoryUsage.arrayBuffers,
                rssFormatted: formatBytes(memoryUsage.rss),
                heapTotalFormatted: formatBytes(memoryUsage.heapTotal),
                heapUsedFormatted: formatBytes(memoryUsage.heapUsed),
                externalFormatted: formatBytes(memoryUsage.external),
                arrayBuffersFormatted: formatBytes(memoryUsage.arrayBuffers)
            },
            uptime: {
                seconds: uptime,
                formatted: formatUptime(uptime)
            }
        };
    }

    function getSystemInfo() {
        const totalMem = os.totalmem();
        const freeMem = os.freemem();
        const usedMem = totalMem - freeMem;
        const loadAvg = os.loadavg();
        const cpus = os.cpus();
        return {
            platform: process.platform,
            arch: process.arch,
            nodeVersion: process.version,
            hostname: os.hostname(),
            cpus: {
                count: cpus.length,
                model: cpus[0]?.model || 'Unknown',
                speed: `${cpus[0]?.speed || 0} MHz`,
                loadAverage: {
                    '1min': loadAvg[0].toFixed(2),
                    '5min': loadAvg[1].toFixed(2),
                    '15min': loadAvg[2].toFixed(2)
                }
            },
            memory: {
                total: totalMem,
                free: freeMem,
                used: usedMem,
                totalFormatted: formatBytes(totalMem),
                freeFormatted: formatBytes(freeMem),
                usedFormatted: formatBytes(usedMem),
                usagePercent: ((usedMem / totalMem) * 100).toFixed(2)
            }
        };
    }

    async function getDirectorySize(dirPath) {
        if (!fs.existsSync(dirPath)) return 0;
        try {
            const files = await fs.promises.readdir(dirPath, { withFileTypes: true });
            const fileStats = [];
            const dirPaths = [];
            for (const file of files) {
                const filePath = path.join(dirPath, file.name);
                if (file.isDirectory()) {
                    dirPaths.push(filePath);
                } else {
                    fileStats.push(fs.promises.stat(filePath).then(s => s.size).catch(() => 0));
                }
            }
            const [fileSizes, dirSizes] = await Promise.all([
                Promise.all(fileStats),
                Promise.all(dirPaths.map(p => getDirectorySize(p)))
            ]);
            return fileSizes.reduce((a, b) => a + b, 0) + dirSizes.reduce((a, b) => a + b, 0);
        } catch (err) {
            return 0;
        }
    }

    /**
     * Шесть из девяти прежних разделов статистики были каталогами с JSON-файлами
     * и переехали в БД. Ключи сохранены, чтобы не ломать внешнюю админку, и
     * fileCount теперь число строк в таблице (COUNT(*) по первичному ключу,
     * дёшево). Размера у этих разделов больше нет вовсе: у строки в общей
     * таблице своего размера не существует, и прежний 0 B был выдуманным
     * числом. Реальный размер один на всех и лежит в ключе database. Каталоги
     * catalog, hls и cache считаются по-прежнему обходом файлов — они и
     * остались файлами.
     */
    const DB_SECTIONS = {
        fileInfoCache: 'file_info',
        clients: 'clients',
        timecodes: 'timecodes',
        audioPrefs: 'media_prefs',
        history: 'history',
        sync: 'sync_codes'
    };

    async function updateStorageStatsInBackground() {
        try {
            async function getStats(dirPath) {
                if (!fs.existsSync(dirPath)) return { size: 0, count: 0 };
                try {
                    const files = await fs.promises.readdir(dirPath, { withFileTypes: true });
                    let size = 0;
                    let count = 0;
                    for (const file of files) {
                        count++;
                        if (file.isFile()) {
                            try {
                                const stat = await fs.promises.stat(path.join(dirPath, file.name));
                                size += stat.size;
                            } catch (e) { }
                        } else if (file.isDirectory()) {
                            const subStats = await getDirectorySize(path.join(dirPath, file.name));
                            size += subStats;
                        }
                    }
                    return { size, count };
                } catch (e) {
                    return { size: 0, count: 0 };
                }
            }

            const [catalog, hls, cache] = await Promise.all([
                getStats(CATALOG_DIR), getStats(ctx.HLS_DIR), getStats(CACHE_DIR)
            ]);

            const dbSize = ctx.db.fileSize();
            const stats = {
                catalog: { size: catalog.size, sizeFormatted: formatBytes(catalog.size), fileCount: catalog.count },
                hls: { size: hls.size, sizeFormatted: formatBytes(hls.size), fileCount: hls.count },
                cache: { size: cache.size, sizeFormatted: formatBytes(cache.size), fileCount: cache.count }
            };
            for (const [key, table] of Object.entries(DB_SECTIONS)) {
                stats[key] = { fileCount: ctx.db.tableCount(table) };
            }
            stats.database = { size: dbSize, sizeFormatted: formatBytes(dbSize) };

            const totalSize = catalog.size + hls.size + cache.size + dbSize;
            stats.total = { size: totalSize, sizeFormatted: formatBytes(totalSize) };

            storageStatsCache = stats;
        } catch (err) {
            console.error('Ошибка фонового обновления статистики диска:', err);
        }
    }

    function getLocalIpAddress() {
        const networkInterfaces = os.networkInterfaces();
        let ipAddress = 'localhost';
        for (const interfaceName in networkInterfaces) {
            const interfaces = networkInterfaces[interfaceName];
            for (const iface of interfaces) {
                if (iface.internal || iface.family !== 'IPv4') continue;
                if (interfaceName.toLowerCase().includes('docker') ||
                    interfaceName.toLowerCase().includes('vbox') ||
                    interfaceName.toLowerCase().includes('vmware') ||
                    interfaceName.toLowerCase().includes('vpn')) continue;
                ipAddress = iface.address;
                break;
            }
            if (ipAddress !== 'localhost') break;
        }
        return ipAddress;
    }

    // Фоновое обновление каждые 60 секунд + один раз при старте
    const statsInterval = setInterval(updateStorageStatsInBackground, 60 * 1000);
    const statsInitTimeout = setTimeout(updateStorageStatsInBackground, 5000);

    return {
        getProcessLoad,
        getSystemInfo,
        getDirectorySize,
        getStorageStats: () => storageStatsCache,
        updateStorageStatsInBackground,
        getLocalIpAddress,
        stop() {
            clearInterval(statsInterval);
            clearTimeout(statsInitTimeout);
        }
    };
}

module.exports = { createStatusService };