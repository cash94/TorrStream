const path = require('path');
const { Worker } = require('worker_threads');
const { LRUCache } = require('./lru-cache.js');
const { createJsonStore } = require('./storage.js');
const config = require('./config.js');

class WorkerPool {
    constructor(workerPath, maxWorkers = 4, workerData = null) {
        this.workerPath = workerPath;
        this.maxWorkers = maxWorkers;
        this.workerData = workerData;
        this.workers = [];
        this.taskQueue = [];
        this.activeWorkers = new Set();
    }
    getWorker() {
        for (const worker of this.workers) {
            if (!this.activeWorkers.has(worker)) {
                this.activeWorkers.add(worker);
                return worker;
            }
        }
        if (this.workers.length < this.maxWorkers) {
            const worker = new Worker(this.workerPath, this.workerData ? { workerData: this.workerData } : undefined);
            this.workers.push(worker);
            this.activeWorkers.add(worker);
            worker.on('message', () => { this.activeWorkers.delete(worker); this.processQueue(); });
            worker.on('error', () => { this.activeWorkers.delete(worker); this.processQueue(); });
            return worker;
        }
        return null;
    }
    processQueue() {
        if (this.taskQueue.length === 0) return;
        const worker = this.getWorker();
        if (!worker) return;
        const { task, resolve, reject } = this.taskQueue.shift();
        const messageHandler = (result) => {
            worker.removeListener('message', messageHandler);
            worker.removeListener('error', errorHandler);
            result.success ? resolve(result) : reject(new Error(result.error));
        };
        const errorHandler = (error) => {
            worker.removeListener('message', messageHandler);
            worker.removeListener('error', errorHandler);
            reject(error);
        };
        worker.once('message', messageHandler);
        worker.once('error', errorHandler);
        worker.postMessage(task);
    }
    run(task) {
        return new Promise((resolve, reject) => {
            this.taskQueue.push({ task, resolve, reject });
            this.processQueue();
        });
    }
    destroy() {
        for (const worker of this.workers) worker.terminate();
        this.workers = [];
        this.activeWorkers.clear();
    }
}

function formatBytes(bytes) {
    if (bytes === 0 || !bytes) return '0 B';
    const k = 1024;
    const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
}

function createContext() {
    const {
        APP_DIR, CACHE_DIR, CATALOG_DIR, FILE_INFO_CACHE_DIR, CLIENTS_DIR,
        TIMECODES_DIR, AUDIO_PREFS_DIR, HISTORY_DIR, SYNC_DIR,
        TMDB_CACHE_DIR, TMDB_DETAIL_CACHE_DIR, TRAFFIC_DIR, SUBTITLE_PREFS_DIR
    } = config;

    const DAY = 24 * 60 * 60 * 1000;

    const ctx = {
        config,
        dirs: {
            APP_DIR, CACHE_DIR, CATALOG_DIR, FILE_INFO_CACHE_DIR, CLIENTS_DIR,
            TIMECODES_DIR, AUDIO_PREFS_DIR, HISTORY_DIR, SYNC_DIR,
            TMDB_CACHE_DIR, TMDB_DETAIL_CACHE_DIR, TRAFFIC_DIR, SUBTITLE_PREFS_DIR
        },
        // HLS_DIR вычисляется в server.js (зависит от RAM-диска) и присваивается позже
        HLS_DIR: null,

        // ---- Общее состояние (Maps / Sets) ----
        activeStreams: new Map(),
        catalogsCache: new Map(),
        newStream: new Map(),
        operationQueue: new Map(),
        clientsRegistry: new Map(),
        dirtyClients: new Set(),
        timecodeIndex: new Map(),
        trafficMemoryCache: new Map(),

        // ---- LRU кэши ----
        ffprobeCache: new LRUCache(500, DAY),
        audioStreamsCache: new LRUCache(500, DAY),
        tmdbCache: new LRUCache(5000),
        tmdbDetailCache: new LRUCache(1000),

        // ---- Хранилища на диске ----
        stores: {
            clientStore: createJsonStore(CLIENTS_DIR, { label: 'clients' }),
            timecodeStore: createJsonStore(TIMECODES_DIR, { label: 'timecodes' }),
            fileInfoStore: createJsonStore(FILE_INFO_CACHE_DIR, { label: 'fileInfo' }),
            audioPrefStore: createJsonStore(AUDIO_PREFS_DIR, { label: 'audioPrefs' }),
            subtitlePrefStore: createJsonStore(SUBTITLE_PREFS_DIR, { label: 'subtitlePrefs' }),
            historyStore: createJsonStore(HISTORY_DIR, { label: 'history' })
        },

        // ---- Worker pools ----
        workers: {
            json: new WorkerPool(path.join(__dirname, '..', 'workers', 'json-processor.js'), 4),
            gzip: new WorkerPool(path.join(__dirname, '..', 'workers', 'gzip-processor.js'), 2),
            ffprobe: new WorkerPool(path.join(__dirname, '..', 'workers', 'ffprobe-processor.js'), 4, {
                ffprobePath: config.FFPROBE_PATH
            })
        },

        // ---- Сервисы и middleware (заполняются при инициализации) ----
        services: {},
        middleware: {},

        // ---- Helpers ----
        formatBytes,
        destroyWorkers() {
            this.workers.json.destroy();
            this.workers.gzip.destroy();
            this.workers.ffprobe.destroy();
        }
    };

    return ctx;
}

module.exports = { createContext };