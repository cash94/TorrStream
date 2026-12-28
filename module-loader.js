// module-loader.js — Менеджер модулей-расширений
const fs = require('fs');
const path = require('path');
const https = require('https');
const crypto = require('crypto');
const vm = require('vm');

// ==================== ХРАНИЛИЩЕ МОДУЛЕЙ (ctx.db) ====================
//
// Песочнице не дают fs: модуль не может ни писать файлы, ни открыть свою БД.
// Вместо этого — ключ-значение в общей БД сервера (таблица module_data), у
// каждого модуля своё пространство. Пределы — чтобы ошибка модуля (запись в
// цикле) не раздула БД сервера.
const MODULE_DB_KEY_MAX = 200;              // символов в ключе
const MODULE_DB_VALUE_MAX = 64 * 1024;      // байт JSON на одно значение
const MODULE_DB_MAX_ROWS = 100000;          // записей на модуль
const MODULE_DB_LIST_MAX = 1000;            // записей за один list()

// Имя модуля становится папкой на диске
const MODULE_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;
const MODULE_MAX_BYTES = 5 * 1024 * 1024;
const MAX_REDIRECTS = 5;

class ModuleLoader {
    constructor(options = {}) {
        this.modulesDir = options.modulesDir || path.join(require('os').homedir(), '.videoloop-server', 'modules');
        this.registryUrl = options.registryUrl || 'https://raw.githubusercontent.com/ваш-аккаунт/torrstream-modules/main/registry.json';
        this.rawBaseUrl = options.rawBaseUrl || 'https://raw.githubusercontent.com/ваш-аккаунт/torrstream-modules/main';
        this.checkInterval = options.checkInterval || 30 * 60 * 1000; // 30 мин
        this.useSandbox = options.useSandbox !== false; // vm-песочница по умолчанию
        this.autoInstall = options.autoInstall !== false;
        this.requireAdmin = options.requireAdmin || null;

        this.loaded = new Map();   // name → { instance, meta, routes }
        this.context = null;       // общий контекст для модулей
        this.app = null;
        this._checkTimer = null;

        if (!fs.existsSync(this.modulesDir)) {
            fs.mkdirSync(this.modulesDir, { recursive: true });
        }
    }

    // ==================== ИНИЦИАЛИЗАЦИЯ ====================

    /**
     * Привязка к Express app + общий контекст
     */
    attach(app, context) {
        this.app = app;
        this.context = context;
        this._registerManagementRoutes();
        this._loadInstalledModules();
        this._startAutoUpdate();
        setTimeout(() => this.checkForUpdates(), 3000);
        console.log('🧩 ModuleLoader инициализирован');
    }

    // ==================== ЗАГРУЗКА С GITHUB ====================

    /** Папка модуля; имя с «..» или слешем — ошибка */
    _moduleDir(name) {
        if (!MODULE_NAME_RE.test(String(name))) throw new Error('Недопустимое имя модуля');
        return path.join(this.modulesDir, name);
    }

    // Код модуля исполняется на сервере, поэтому только https: по http его
    // подменил бы любой по дороге
    _httpGet(url, redirects = 0) {
        return new Promise((resolve, reject) => {
            if (!/^https:\/\//i.test(String(url))) return reject(new Error('Нужен адрес https://'));
            if (redirects > MAX_REDIRECTS) return reject(new Error('Слишком много перенаправлений'));
            const req = https.get(url, { timeout: 15000 }, (res) => {
                // Редиректы
                if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
                    res.resume();
                    let next;
                    try { next = new URL(res.headers.location, url).href; } catch (e) { return reject(e); }
                    return this._httpGet(next, redirects + 1).then(resolve, reject);
                }
                if (res.statusCode !== 200) {
                    res.resume();
                    return reject(new Error(`HTTP ${res.statusCode}`));
                }
                // Копим буферы, а не строку. Прежнее `data += chunk` склеивало
                // куски по отдельности переведёнными в UTF-8, и символ,
                // попавший на границу куска, превращался в «кракозябру»: файл
                // приезжал длиннее оригинала, а его sha256 зависел от разбивки
                // на куски. У модулей с русскими комментариями это случается
                // почти всегда — они больше размера куска.
                const chunks = [];
                let size = 0;
                res.on('data', (c) => {
                    size += c.length;
                    if (size > MODULE_MAX_BYTES) return req.destroy(new Error('Файл слишком большой'));
                    chunks.push(c);
                });
                res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
            });
            req.on('error', reject);
            req.on('timeout', () => { req.destroy(); reject(new Error('Timeout')); });
        });
    }

    /**
     * Скачать реестр модулей с GitHub
     */
    async fetchRemoteRegistry() {
        const raw = await this._httpGet(this.registryUrl);
        return JSON.parse(raw);
    }

    /**
     * Скачать и установить модуль
     */
    async installModule(name, sourceUrl, expectedSha256, expectedCodeSha256) {
        const modDir = this._moduleDir(name);
        console.log(`📦 Установка модуля: ${name}`);

        const code = await this._httpGet(sourceUrl);
        const version = this._extractVersion(code);

        // ★ Метка версии. ВНИМАНИЕ: sha256 в реестре считается от строки
        // ВЕРСИИ, а не от кода, — это маркер обновления, а не проверка
        // целостности: подменённый код с той же версией её пройдёт. Менять
        // смысл поля нельзя без правки генератора реестра (все установки
        // перестали бы сходиться), поэтому оно оставлено как есть.
        if (expectedSha256) {
            const actual = crypto.createHash('sha256').update(version).digest('hex');
            if (actual !== expectedSha256) {
                throw new Error(`Хэш версии не совпадает для ${name}: ожидался ${expectedSha256}, получен ${actual}`);
            }
        }

        // ★ Настоящая проверка целостности — по хэшу кода (codeSha256 в реестре).
        // Пока генератор реестра его не публикует, проверка пропускается.
        if (expectedCodeSha256) {
            const actualCode = crypto.createHash('sha256').update(code).digest('hex');
            if (actualCode !== expectedCodeSha256) {
                throw new Error(`Хэш кода не совпадает для ${name}: ожидался ${expectedCodeSha256}, получен ${actualCode}`);
            }
            console.log(`   ✅ SHA-256 кода проверен`);
        }

        if (!fs.existsSync(modDir)) fs.mkdirSync(modDir, { recursive: true });

        // Атомарная запись
        const tmpPath = path.join(modDir, 'module.js.tmp');
        const finalPath = path.join(modDir, 'module.js');
        fs.writeFileSync(tmpPath, code, 'utf8');
        fs.renameSync(tmpPath, finalPath);

        // Метаданные
        const meta = {
            name,
            sourceUrl,
            sha256: crypto.createHash('sha256').update(version).digest('hex'),
            codeSha256: crypto.createHash('sha256').update(code).digest('hex'),
            installedAt: Date.now(),
            version: this._extractVersion(code)
        };
        fs.writeFileSync(path.join(modDir, 'meta.json'), JSON.stringify(meta, null, 2));

        // Обновляем реестр
        this._updateRegistry(name, meta);

        console.log(`   ✅ Модуль ${name} установлен (v${meta.version})`);
        return meta;
    }

    _extractVersion(code) {
        const m = code.match(/version\s*:\s*['"]([^'"]+)['"]/);
        return m ? m[1] : '0.0.0';
    }

    _updateRegistry(name, meta) {
        const regPath = path.join(this.modulesDir, 'registry.json');
        let registry = {};
        try { registry = JSON.parse(fs.readFileSync(regPath, 'utf8')); } catch (e) { }
        registry[name] = meta;
        fs.writeFileSync(regPath, JSON.stringify(registry, null, 2));
    }

    _getRegistry() {
        try {
            return JSON.parse(fs.readFileSync(path.join(this.modulesDir, 'registry.json'), 'utf8'));
        } catch (e) { return {}; }
    }

    // ==================== ВКЛЮЧЕНИЕ И ВЫКЛЮЧЕНИЕ ====================
    //
    // Выключенный модуль остаётся установленным, но не загружается. Удалять
    // нельзя: автоустановка из реестра (checkForUpdates) через полчаса вернула
    // бы его обратно. Список — отдельным файлом, а не полем в registry.json:
    // установка новой версии переписывает запись реестра целиком.

    _disabledPath() {
        return path.join(this.modulesDir, 'disabled.json');
    }

    _getDisabled() {
        try {
            const list = JSON.parse(fs.readFileSync(this._disabledPath(), 'utf8'));
            return new Set(Array.isArray(list) ? list : []);
        } catch (e) { return new Set(); }
    }

    isDisabled(name) {
        return this._getDisabled().has(name);
    }

    /** Включить (enabled = true) или выключить модуль — сразу и после перезапуска */
    setEnabled(name, enabled) {
        if (!this._getRegistry()[name]) throw new Error(`Модуль не установлен: ${name}`);
        const disabled = this._getDisabled();
        if (enabled) disabled.delete(name); else disabled.add(name);
        fs.writeFileSync(this._disabledPath(), JSON.stringify(Array.from(disabled), null, 2));
        if (enabled) {
            if (!this.loaded.has(name)) this.loadModule(name);
        } else {
            this.unloadModule(name);
        }
        console.log(`🧩 Модуль ${name} ${enabled ? 'включён' : 'выключен'}`);
    }

    // ==================== ЗАГРУЗКА И ВЫПОЛНЕНИЕ ====================

    /**
     * Загрузить и выполнить модуль
     */
    loadModule(name) {
        const modDir = this._moduleDir(name);
        const modPath = path.join(modDir, 'module.js');

        if (!fs.existsSync(modPath)) {
            throw new Error(`Модуль не найден: ${name}`);
        }

        // Если уже загружен — сначала выгружаем
        if (this.loaded.has(name)) {
            this.unloadModule(name);
        }

        const code = fs.readFileSync(modPath, 'utf8');
        let moduleExports;

        if (this.useSandbox) {
            moduleExports = this._executeSandboxed(code, name);
        } else {
            moduleExports = this._executeNative(code, modPath);
        }

        // Валидация интерфейса
        if (!moduleExports || typeof moduleExports.init !== 'function') {
            throw new Error(`Модуль ${name} не экспортирует init()`);
        }

        const meta = this._getRegistry()[name] || { name, version: '0.0.0' };

        // ★ Вызываем init с контекстом.
        //
        // Маршруты, которые модуль повесит на app, запоминаем: Express только
        // добавляет слои в стек и не умеет их снимать. Без этого перезагрузка
        // модуля не заменяет его, а кладёт вторую копию ПОД первой — отвечать
        // продолжает старый код (стек обходится по порядку), а его замыкания,
        // кэши и таймеры остаются жить. Тридцатиминутная проверка обновлений
        // повторяет это на каждой новой версии.
        //
        // Слои определяем срезом стека: init выполняется синхронно, поэтому
        // всё, что появилось между двумя замерами, принадлежит модулю.
        // Маршрут, зарегистрированный отложенно (из setTimeout), сюда не
        // попадёт — такие модули по-прежнему требуют перезапуска сервера.
        const router = this._getAppRouter();
        const stackBefore = router ? router.stack.length : 0;

        const instance = moduleExports.init(this.app, this._buildModuleContext(name));

        const layers = router ? router.stack.slice(stackBefore) : [];

        this.loaded.set(name, {
            instance,
            meta,
            exports: moduleExports,
            layers,
            loadedAt: Date.now()
        });

        console.log(`🧩 Модуль загружен: ${name} v${meta.version}`);
        return true;
    }

    /**
     * Выполнение в vm-песочнице (без доступа к require, process, fs напрямую)
     */
    //
    // ВАЖНО: node:vm — не граница безопасности. Любой объект хост-реалма,
    // переданный внутрь (Buffer, Promise, fetch, console...), даёт доступ к
    // хостовому Function: `Buffer.constructor.constructor('return process')()`.
    // Песочница защищает от случайных ошибок модуля, а не от злонамеренного
    // кода — доверие к модулям держится на источнике (реестр) и codeSha256.
    _executeSandboxed(code, name) {
        const sandbox = {
            module: { exports: {} },
            exports: {},
            console: this._createScopedConsole(name),
            setTimeout, clearTimeout, setInterval, clearInterval,
            // Разрешённые глобалы
            JSON, Math, Date, RegExp, Promise, Buffer,
            URL, URLSearchParams, TextEncoder, TextDecoder,
            // Контролируемый fetch (только через прокси сервера)
            fetch: this.context.safeFetch || global.fetch,
        };
        sandbox.module.exports = sandbox.exports;

        const context = vm.createContext(sandbox, {
            name: `module:${name}`,
            codeGeneration: { strings: false, wasm: false } // запрет eval/new Function
        });

        const script = new vm.Script(code, { filename: `${name}/module.js`, timeout: 5000 });
        script.runInContext(context, { timeout: 5000 });

        return sandbox.module.exports;
    }

    /**
     * Нативное выполнение (полный доступ к Node.js — только для доверенных модулей)
     */
    _executeNative(code, modPath) {
        // Очищаем кэш require для горячей перезагрузки
        delete require.cache[require.resolve(modPath)];
        return require(modPath);
    }

    /**
     * Стек маршрутов Express. В 4.x это app._router (создаётся лениво, к моменту
     * attach уже есть), в 5.x — app.router. Обращаться к app.router на 4.x
     * нельзя: там это геттер, который бросает предупреждение об устаревании.
     */
    _getAppRouter() {
        if (!this.app) return null;
        if (this.app._router && Array.isArray(this.app._router.stack)) return this.app._router;
        try {
            if (this.app.router && Array.isArray(this.app.router.stack)) return this.app.router;
        } catch (e) { /* Express 4: геттер-заглушка */ }
        return null;
    }

    _createScopedConsole(name) {
        const prefix = `[${name}]`;
        return {
            log: (...args) => console.log(prefix, ...args),
            warn: (...args) => console.warn(prefix, ...args),
            error: (...args) => console.error(prefix, ...args),
            info: (...args) => console.info(prefix, ...args),
        };
    }

    /**
     * Контекст, доступный модулям через init(app, ctx)
     */
    _buildModuleContext(name) {
        const ctx = this.context || {};
        return {
            // Директории
            dirs: {
                app: ctx.APP_DIR,
                cache: ctx.CACHE_DIR,
                hls: ctx.HLS_DIR,
                modules: this.modulesDir,
                // Персональная директория модуля
                own: path.join(this.modulesDir, name, 'data'),
            },
            // Утилиты сервера
            utils: {
                formatBytes: ctx.formatBytes,
                getClientId: ctx.getClientId,
                getLocalIpAddress: ctx.getLocalIpAddress,
            },
            // Состояние
            state: {
                activeStreams: ctx.activeStreams,
                version: ctx.version,
            },
            // HTTP-хелпер (с таймаутом и обработкой ошибок)
            httpGet: (url) => this._httpGet(url),
            // GET к TMDB через зеркала сервера (apiproxy.json): список, ключ и
            // переключение при отказе — как у собственных маршрутов /api/tmdb/*.
            // Путь без хоста и api_key: 'find/tt0432348?external_source=imdb_id'.
            // Без него модули зашивали себе зеркало, и когда оно умирало,
            // умирали вместе с ним (kinopoisk-collections и tsapi.hnar.online).
            tmdbGet: typeof ctx.tmdbGet === 'function' ? ctx.tmdbGet : null,
            // Хранилище модуля в БД сервера (см. _createModuleDb) — null на
            // сервере без таблицы module_data (до 1.0.66)
            db: this._createModuleDb(name),
            // Кто вошёл: ctx.auth.user(req) → { id, login, role } или null.
            // Сессия — та же, что у сервера (cookie ts_auth или Bearer)
            auth: {
                user: (req) => {
                    const s = typeof ctx.session === 'function' ? ctx.session(req) : null;
                    return s ? { id: s.userId, login: s.login, role: s.role || 'user' } : null;
                }
            },
            // Логгер
            log: this._createScopedConsole(name),
            // Регистрация cleanup-хуков
            onDestroy: (fn) => {
                const entry = this.loaded.get(name);
                if (entry) {
                    entry._destroyHooks = entry._destroyHooks || [];
                    entry._destroyHooks.push(fn);
                }
            },
        };
    }

    /**
     * ctx.db модуля: ключ-значение в БД сервера, значения — JSON.
     *
     *   get(key)            → значение или null
     *   set(key, value)     → записать (заменить)
     *   add(key, value)     → записать, только если ключа нет: true/false.
     *                         Для «один раз» (голос, отметка): проверка и запись
     *                         одним запросом, без гонки двух запросов
     *   delete(key)         → true, если ключ был
     *   list(prefix, {limit, offset}) → [{ key, value, updatedAt }] по ключу
     *   count(prefix)       → сколько ключей с префиксом
     *   transaction(fn)     → fn() целиком или ничего (fn синхронная)
     *
     * Все вызовы синхронные (node:sqlite). Ошибка проверки — исключение.
     */
    _createModuleDb(name) {
        const store = this.context && this.context.moduleData;
        if (!store) return null;

        const checkKey = (key) => {
            if (typeof key !== 'string' || !key || key.length > MODULE_DB_KEY_MAX) {
                throw new Error(`ctx.db: ключ — строка от 1 до ${MODULE_DB_KEY_MAX} символов`);
            }
            return key;
        };
        const encode = (value) => {
            if (value === undefined) throw new Error('ctx.db: значение undefined');
            const text = JSON.stringify(value);
            if (Buffer.byteLength(text) > MODULE_DB_VALUE_MAX) {
                throw new Error(`ctx.db: значение больше ${MODULE_DB_VALUE_MAX / 1024} КБ`);
            }
            return text;
        };
        const decode = (text) => {
            try { return JSON.parse(text); } catch (e) { return null; }
        };
        const checkRoom = () => {
            if (store.countAll(name) >= MODULE_DB_MAX_ROWS) {
                throw new Error(`ctx.db: у модуля уже ${MODULE_DB_MAX_ROWS} записей`);
            }
        };

        return {
            get(key) {
                const row = store.get(name, checkKey(key));
                return row ? decode(row.value) : null;
            },
            set(key, value) {
                checkKey(key);
                const text = encode(value);
                if (!store.get(name, key)) checkRoom();
                store.set(name, key, text);
            },
            add(key, value) {
                checkKey(key);
                const text = encode(value);
                if (store.get(name, key)) return false;
                checkRoom();
                return store.add(name, key, text);
            },
            delete(key) {
                return store.delete(name, checkKey(key));
            },
            list(prefix, opts) {
                prefix = typeof prefix === 'string' ? prefix : '';
                const limit = Math.max(1, Math.min(MODULE_DB_LIST_MAX, parseInt(opts && opts.limit, 10) || 100));
                const offset = Math.max(0, parseInt(opts && opts.offset, 10) || 0);
                return store.list(name, prefix, limit, offset)
                    .map((r) => ({ key: r.key, value: decode(r.value), updatedAt: r.updatedAt }));
            },
            count(prefix) {
                return store.count(name, typeof prefix === 'string' ? prefix : '');
            },
            transaction(fn) {
                if (typeof fn !== 'function') throw new Error('ctx.db.transaction: нужна функция');
                return store.transaction(fn);
            }
        };
    }

    // ==================== ВЫГРУЗКА ====================

    unloadModule(name) {
        const entry = this.loaded.get(name);
        if (!entry) return false;

        // Хуки очистки
        if (entry._destroyHooks) {
            for (const fn of entry._destroyHooks) {
                try { fn(); } catch (e) { console.error(`[${name}] destroy hook error:`, e); }
            }
        }

        // destroy() модуля
        if (entry.exports && typeof entry.exports.destroy === 'function') {
            try { entry.exports.destroy(); } catch (e) {
                console.error(`[${name}] destroy() error:`, e);
            }
        }

        // Снимаем маршруты модуля со стека Express — иначе выгруженный код
        // продолжает отвечать (см. комментарий в loadModule)
        if (entry.layers && entry.layers.length) {
            const router = this._getAppRouter();
            if (router) {
                const before = router.stack.length;
                router.stack = router.stack.filter((layer) => entry.layers.indexOf(layer) === -1);
                const removed = before - router.stack.length;
                if (removed) console.log(`   ↩️ Снято маршрутов ${name}: ${removed}`);
            }
        }

        this.loaded.delete(name);
        console.log(`🧩 Модуль выгружен: ${name}`);
        return true;
    }

    async removeModule(name) {
        const modDir = this._moduleDir(name);
        this.unloadModule(name);
        if (fs.existsSync(modDir)) {
            fs.rmSync(modDir, { recursive: true, force: true });
        }
        // Убираем из реестра
        const regPath = path.join(this.modulesDir, 'registry.json');
        try {
            const registry = JSON.parse(fs.readFileSync(regPath, 'utf8'));
            delete registry[name];
            fs.writeFileSync(regPath, JSON.stringify(registry, null, 2));
        } catch (e) { }
        console.log(`🗑️ Модуль удалён: ${name}`);
    }

    // ==================== АВТООБНОВЛЕНИЕ ====================

    _startAutoUpdate() {
        this._checkTimer = setInterval(() => this.checkForUpdates(), this.checkInterval);
    }

    async checkForUpdates() {
        try {
            const remote = await this.fetchRemoteRegistry();
            const local = this._getRegistry();
            const remoteModules = remote.modules || {};

            // ★ АВТОУСТАНОВКА новых модулей
            if (this.autoInstall !== false) {
                for (const [name, meta] of Object.entries(remoteModules)) {
                    if (!local[name] && meta.url) {
                        console.log(`🆕 Автоустановка нового модуля: ${name}`);
                        try {
                            await this.installModule(name, meta.url, meta.sha256, meta.codeSha256);
                            this.loadModule(name);
                        } catch (e) {
                            console.error(`   ❌ Ошибка автоустановки ${name}:`, e.message);
                        }
                    }
                }
            }

            // ★ ОБНОВЛЕНИЕ установленных (изменился sha256)
            const updates = [];
            for (const [name, remoteMeta] of Object.entries(remoteModules)) {
                const localMeta = local[name];
                if (!localMeta) continue;
                if (remoteMeta.sha256 && remoteMeta.sha256 !== localMeta.sha256) {
                    updates.push({ name, ...remoteMeta });
                }
            }

            for (const upd of updates) {
                console.log(`🔄 Обновление модуля: ${upd.name}`);
                try {
                    await this.installModule(upd.name, upd.url, upd.sha256, upd.codeSha256);
                    // Выключенный обновляем на диске, но не запускаем
                    if (!this.isDisabled(upd.name)) this.loadModule(upd.name);
                } catch (e) {
                    console.error(`   ❌ Ошибка обновления ${upd.name}:`, e.message);
                }
            }
        } catch (e) {
            console.warn('⚠️ Проверка обновлений модулей не удалась:', e.message);
        }
    }

    // ==================== ЗАГРУЗКА ВСЕХ УСТАНОВЛЕННЫХ ====================

    _loadInstalledModules() {
        const registry = this._getRegistry();
        const disabled = this._getDisabled();
        for (const name of Object.keys(registry)) {
            if (disabled.has(name)) {
                console.log(`🧩 Модуль выключен в админке, не загружаем: ${name}`);
                continue;
            }
            try {
                this.loadModule(name);
            } catch (e) {
                console.error(`❌ Ошибка загрузки модуля ${name}:`, e.message);
            }
        }
    }

    // ==================== API УПРАВЛЕНИЯ ====================

    _registerManagementRoutes() {
        // Только администратор сервера (services/access.js). Прежний общий
        // x-admin-token был одинаков у всех серверов, а установка модуля —
        // это запуск чужого кода; без проверки маршруты закрыты совсем
        const adminAuth = this.requireAdmin || ((req, res) => res.status(403).json({ error: 'Доступ запрещён' }));

        // Список установленных модулей — все, и включённые, и выключенные
        // (раньше только загруженные: выключенный пропал бы из списка)
        this.app.get('/api/modules', adminAuth, (req, res) => {
            const registry = this._getRegistry();
            const disabled = this._getDisabled();
            const list = Object.keys(registry).map((name) => {
                const meta = registry[name] || {};
                const entry = this.loaded.get(name);
                return {
                    name,
                    version: (entry && entry.meta.version) || meta.version || '0.0.0',
                    enabled: !disabled.has(name),
                    loaded: !!entry,
                    loadedAt: entry ? entry.loadedAt : null,
                    installedAt: meta.installedAt || null,
                    sourceUrl: meta.sourceUrl || null,
                };
            });
            res.json({ success: true, modules: list });
        });

        // Включить / выключить модуль (админка → «Модули»)
        this.app.post('/api/modules/:name/enable', adminAuth, (req, res) => {
            try {
                this.setEnabled(req.params.name, true);
                res.json({ success: true });
            } catch (e) {
                res.status(400).json({ error: e.message });
            }
        });
        this.app.post('/api/modules/:name/disable', adminAuth, (req, res) => {
            try {
                this.setEnabled(req.params.name, false);
                res.json({ success: true });
            } catch (e) {
                res.status(400).json({ error: e.message });
            }
        });

        // Доступные модули (с GitHub)
        this.app.get('/api/modules/available', adminAuth, async (req, res) => {
            try {
                const remote = await this.fetchRemoteRegistry();
                res.json({ success: true, modules: remote.modules || {} });
            } catch (e) {
                res.status(500).json({ error: e.message });
            }
        });

        // Установить модуль
        this.app.post('/api/modules/install', adminAuth, async (req, res) => {
            const { name, url, sha256, codeSha256 } = req.body || {};
            if (!name || !url) return res.status(400).json({ error: 'name и url обязательны' });
            try {
                const meta = await this.installModule(name, url, sha256, codeSha256);
                this.loadModule(name);
                res.json({ success: true, meta });
            } catch (e) {
                res.status(500).json({ error: e.message });
            }
        });

        // Перезагрузить модуль
        this.app.post('/api/modules/:name/reload', adminAuth, (req, res) => {
            try {
                if (!this._getRegistry()[req.params.name]) throw new Error('Модуль не установлен');
                if (this.isDisabled(req.params.name)) throw new Error('Модуль выключен — сначала включите');
                this.loadModule(req.params.name);
                res.json({ success: true });
            } catch (e) {
                res.status(500).json({ error: e.message });
            }
        });

        // Удалить модуль
        this.app.delete('/api/modules/:name', adminAuth, async (req, res) => {
            try {
                await this.removeModule(req.params.name);
                res.json({ success: true });
            } catch (e) {
                res.status(500).json({ error: e.message });
            }
        });

        // Проверить обновления
        this.app.post('/api/modules/check-updates', adminAuth, async (req, res) => {
            try {
                await this.checkForUpdates();
                res.json({ success: true });
            } catch (e) {
                res.status(500).json({ error: e.message });
            }
        });
    }

    // ==================== CLEANUP ====================

    destroy() {
        if (this._checkTimer) clearInterval(this._checkTimer);
        for (const name of this.loaded.keys()) {
            this.unloadModule(name);
        }
    }
}

module.exports = ModuleLoader;