const { Router } = require('express');
const asyncHandler = require('../lib/async-handler.js');
const fs = require('fs');
const path = require('path');

function createStatusRoutes(ctx) {
    const router = Router();
    const status = ctx.services.status;
    const binaries = ctx.services.binaries;
    const clients = ctx.services.clients;
    const catalogs = ctx.services.catalogs;
    const { activeStreams, config } = ctx;
    const { CATALOG_DIR } = config;

    // GET /status
    router.get('/status', asyncHandler(async (req, res) => {
        const ffmpegAvailable = await binaries.checkFfmpeg();
        const streams = Array.from(activeStreams.entries()).map(([id, s]) => ({
            id,
            clientId: s.clientId,
            uptime: Date.now() - s.startTime,
            url: s.url,
            duration: s.duration,
            originalDuration: s.originalDuration,
            seekOffset: s.seekOffset,
            audioTrack: s.audioTrack,
            ffmpegRunning: s.process && !s.process.killed
        }));
        const allClients = clients.getAllClients();
        const clientsCount = Object.keys(allClients).length;
        res.json({
            status: 'running',
            streamsCount: activeStreams.size,
            ffmpeg: ffmpegAvailable ? 'available' : 'not found',
            clientsCount: clientsCount,
            streams
        });
    }));

    // GET /api/status/load
    router.get('/api/status/load', asyncHandler(async (req, res) => {
        const stats = status.getStorageStats();
        const processLoad = status.getProcessLoad();
        const systemInfo = status.getSystemInfo();

        const activeStreamsInfo = {
            count: activeStreams.size,
            streams: Array.from(activeStreams.entries()).map(([id, stream]) => ({
                id,
                clientId: stream.clientId,
                uptime: Date.now() - stream.startTime,
                duration: stream.duration,
                seekOffset: stream.seekOffset,
                clients: stream.clients.size,
                isYoutube: stream.isYoutube || false,
                isPaused: stream.isPaused || false
            }))
        };

        const allClients = clients.getAllClients();
        const clientsInfo = {
            total: Object.keys(allClients).length,
            active: Array.from(activeStreams.values()).reduce((acc, stream) => {
                stream.clients.forEach(client => acc.add(client));
                return acc;
            }, new Set()).size,
            details: Object.entries(allClients).slice(0, 20).map(([id, data]) => ({
                id: id.substring(0, 8) + '...',
                firstSeen: new Date(data.firstSeen).toLocaleString(),
                lastSeen: new Date(data.lastSeen).toLocaleString(),
                hasConfig: !!data.torrentServer
            }))
        };

        const CATALOG_SOURCES = catalogs.CATALOG_SOURCES;

        res.json({
            success: true,
            timestamp: Date.now(),
            timestampFormatted: new Date().toLocaleString(),
            process: {
                pid: process.pid, title: process.title,
                cpu: processLoad.cpu, memory: processLoad.memory, uptime: processLoad.uptime
            },
            system: systemInfo,
            storage: {
                catalog: { path: CATALOG_DIR, ...stats.catalog },
                hls: { path: ctx.HLS_DIR, ...stats.hls },
                cache: { path: config.CACHE_DIR, ...stats.cache },
                // Шесть разделов ниже переехали в БД. Ключи и fileCount на
                // месте, чтобы не ломать внешнюю админку, а path и size убраны:
                // путь у всех шести был бы один и тот же — сам файл БД, —
                // а размера у строки в таблице не существует. И то и другое
                // теперь выводится один раз в разделе database.
                fileInfoCache: stats.fileInfoCache,
                clients: stats.clients,
                timecodes: stats.timecodes,
                audioPrefs: stats.audioPrefs,
                history: stats.history,
                sync: stats.sync,
                database: { path: config.DB_PATH, ...stats.database },
                total: stats.total
            },
            streams: activeStreamsInfo,
            clients: clientsInfo,
            diagnostics: {
                ffmpegAvailable: await binaries.checkFfmpeg(),
                ytdlpAvailable: await binaries.checkYtDlp(),
                activeStreamsCount: activeStreams.size,
                totalCatalogsLoaded: Object.keys(CATALOG_SOURCES).filter(name =>
                    fs.existsSync(path.join(CATALOG_DIR, `${name}.json`))).length,
                totalCatalogsCount: Object.keys(CATALOG_SOURCES).length
            }
        });
    }));

    // GET /api/status/quick
    router.get('/api/status/quick', asyncHandler(async (req, res) => {
        const os = require('os');
        const processLoad = status.getProcessLoad();
        const systemInfo = status.getSystemInfo();
        res.json({
            success: true,
            timestamp: Date.now(),
            cpu: {
                percent: processLoad.cpu.totalPercent,
                userPercent: processLoad.cpu.userPercent,
                systemPercent: processLoad.cpu.systemPercent
            },
            memory: {
                process: {
                    used: processLoad.memory.rssFormatted,
                    heapUsed: processLoad.memory.heapUsedFormatted,
                    percent: ((processLoad.memory.rss / os.totalmem()) * 100).toFixed(2)
                },
                system: {
                    total: systemInfo.memory.totalFormatted,
                    used: systemInfo.memory.usedFormatted,
                    free: systemInfo.memory.freeFormatted,
                    percent: systemInfo.memory.usagePercent
                }
            },
            uptime: processLoad.uptime.formatted,
            streams: activeStreams.size,
            clients: Object.keys(clients.getAllClients()).length
        });
    }));

    return router;
}

module.exports = { createStatusRoutes };
