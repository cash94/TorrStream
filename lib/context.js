const path = require('path');
const { Worker } = require('worker_threads');
const { LRUCache } = require('./lru-cache.js');
const { openDatabase } = require('./db.js');
const { createRepositories } = require('./repositories.js');
const { createFfprobe } = require('./ffprobe.js');
const config = require('./config.js');

/**
 * Пул воркеров: одна задача на воркер, ответ — одно сообщение.
 *
 * Прежняя версия вешала на воркер постоянный слушатель 'message' плюс
 * одноразовый на задачу, а упавший воркер ('error' → поток завершён) оставался
 * в списке: следующая задача уходила в мёртвый поток и ждала вечно.
 * Теперь воркер при ошибке/выходе удаляется, его задача отклоняется.
 */
class WorkerPool {
    constructor(workerPath, maxWorkers = 4, workerData = null) {
        this.workerPath = workerPath;
        this.maxWorkers = maxWorkers;
        this.workerData = workerData;
        this.idle = [];
        this.all = new Set();
        this.taskQueue = [];
        this.destroyed = false;
    }

    _spawn() {
        const worker = new Worker(this.workerPath, this.workerData ? { workerData: this.workerData } : undefined);
        worker.current = null;
        const fail = (err) => {
            this.all.delete(worker);
            this.idle = this.idle.filter(w => w !== worker);
            const task = worker.current;
            worker.current = null;
            if (task) task.reject(err);
            this._drain();
        };
        worker.on('message', (result) => {
            const task = worker.current;
            worker.current = null;
            if (task) {
                if (result && result.success) task.resolve(result);
                else task.reject(new Error((result && result.error) || 'Worker error'));
            }
            if (this.all.has(worker)) this.idle.push(worker);
            this._drain();
        });
        worker.on('error', fail);
        worker.on('exit', (code) => {
            if (this.all.has(worker)) fail(new Error(`Worker exited with code ${code}`));
        });
        this.all.add(worker);
        return worker;
    }

    _drain() {
        while (this.taskQueue.length > 0 && !this.destroyed) {
            let worker = this.idle.pop();
            if (!worker) {
                if (this.all.size >= this.maxWorkers) return;
                worker = this._spawn();
            }
            const task = this.taskQueue.shift();
            worker.current = task;
            try {
                worker.postMessage(task.payload, task.transfer || []);
            } catch (e) {
                worker.current = null;
                this.idle.push(worker);
                task.reject(e);
            }
        }
    }

    run(payload, transfer) {
        if (this.destroyed) return Promise.reject(new Error('WorkerPool destroyed'));
        return new Promise((resolve, reject) => {
            this.taskQueue.push({ payload, transfer, resolve, reject });
            this._drain();
        });
    }

    destroy() {
        this.destroyed = true;
        const workers = [...this.all];
        this.all.clear();
        this.idle = [];
        for (const worker of workers) worker.terminate();
        for (const task of this.taskQueue) task.reject(new Error('WorkerPool destroyed'));
        this.taskQueue = [];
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
    const { APP_DIR, CACHE_DIR, CATALOG_DIR } = config;

    const DAY = 24 * 60 * 60 * 1000;

    const database = openDatabase(config.DB_PATH);

    const ctx = {
        config,
        // Каталогов с JSON-файлами больше нет — остались только настоящие
        // директории. Пути к старым каталогам живут в config: они нужны
        // импортёру, который ищет их при старте и удаляет после переноса.
        dirs: { APP_DIR, CACHE_DIR, CATALOG_DIR },
        // HLS_DIR вычисляется в server.js (зависит от RAM-диска) и присваивается позже
        HLS_DIR: null,

        // ---- Общее состояние (Maps / Sets) ----
        activeStreams: new Map(),
        catalogsCache: new Map(),
        newStream: new Map(),
        operationQueue: new Map(),
        clientsRegistry: new Map(),
        dirtyClients: new Set(),

        // ---- LRU кэши ----
        // Кэш полных проб ffprobe в памяти (services/probe.js). Отдельного
        // кэша аудиодорожек больше нет: они считаются из той же пробы.
        ffprobeCache: new LRUCache(500, DAY),
        // Прежде 5000 и 1000, и оба забивались при старте прогоном всего
        // TMDB-кэша с диска — 120 МБ чтения на каждый запуск, из которых
        // большая часть тут же вытеснялась. Теперь промах идёт в БД, поэтому
        // кэшу достаточно быть небольшим и наполняться по факту обращений.
        tmdbCache: new LRUCache(500),
        tmdbDetailCache: new LRUCache(500),

        // ---- Хранилище: одна БД вместо десяти каталогов с JSON ----
        db: database,
        repos: createRepositories(database),

        // ---- Worker pools ----
        // ffprobe запускается напрямую (lib/ffprobe.js): spawn и так асинхронный,
        // отдельный поток ему не нужен.
        ffprobe: createFfprobe(config.FFPROBE_PATH),

        // ---- Worker pools ----
        // Только настоящая CPU/IO-работа: загрузка каталогов и импорт архивов
        // TMDB. Оба пишут в БД через собственное соединение (WAL).
        workers: {
            catalog: new WorkerPool(path.join(__dirname, '..', 'workers', 'catalog-fetch.js'), 3),
            tmdbImport: new WorkerPool(path.join(__dirname, '..', 'workers', 'tmdb-import.js'), 1, {
                dbPath: config.DB_PATH
            })
        },

        // ---- Сервисы и middleware (заполняются при инициализации) ----
        services: {},
        middleware: {},

        // ---- Helpers ----
        formatBytes,
        destroyWorkers() {
            for (const pool of Object.values(this.workers)) pool.destroy();
        }
    };

    return ctx;
}

module.exports = { createContext };