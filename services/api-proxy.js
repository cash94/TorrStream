/**
 * Адреса внешних зеркал, которые раньше были зашиты в код.
 *
 * Конфиг лежит на GitHub (по умолчанию https://cash94.github.io/apiproxy.json)
 * и читается один раз при старте:
 *
 *   {
 *     "tmdb": [
 *       { "api": "http://tsapi.hnar.online",  "key": "064ea5b59beec7eccb3fe99059d58a50" },
 *       { "api": "https://другое-зеркало.ru/3", "key": "ключ-для-него" }
 *     ],
 *     "tmdbDetails": [
 *       "http://vidaa.hnar.online/cachedetails.json"
 *     ]
 *   }
 *
 * tmdb        — зеркала TMDB API. api — база, к ней дописываются пути вида
 *               movie/123, search/tv; key уходит этому зеркалу в api_key;
 *               weight (необязательно, 1–100) — доля запросов в режиме balance.
 * tmdbMode    — как распределять запросы между зеркалами:
 *                 "failover" (по умолчанию) — всегда в первое живое, при
 *                            отказе в следующее;
 *                 "balance"  — по очереди с учётом weight, при отказе в
 *                            следующее; нагрузка делится между зеркалами;
 *                 "race"     — одновременно во все живые, берётся первый
 *                            годный ответ, остальные отменяются. Быстрее
 *                            всего, но каждое зеркало получает каждый запрос.
 * tmdbDetails — адреса архива детальных карточек. Архив ~37 МБ, поэтому его
 *               не балансируем и не гоняем наперегонки: всегда по порядку,
 *               следующий — только если предыдущий не отдал.
 * tmdbImages  — зеркала картинок TMDB (постеры, кадры, фоны) для КЛИЕНТА:
 *               хосты без схемы, например "tsimg.hnar.online" или
 *               "proxy.vokino.pro/image". Схему клиент подставляет по протоколу
 *               страницы. Картинку клиент берёт с зеркала, выбранного по её
 *               пути (одна и та же — всегда с одного хоста, чтобы работал
 *               HTTP-кэш), при ошибке загрузки — со следующего.
 * skipApi     — хост API диапазонов заставок и титров для клиента, так же без
 *               схемы: "tsskip.torrstream.online". Клиент дописывает /v2/media.
 * subsApi     — хост прокси онлайн-субтитров (TheSubtitleDB, OpenSubtitles;
 *               конфиг nginx — tools/nginx/tssubs.torrstream.online.conf),
 *               без схемы: "tssubs.torrstream.online". Пусто или нет поля —
 *               плеер ходит к ним напрямую; прокси не ответил — тоже напрямую.
 *
 * Клиентская часть (tmdbImages, skipApi, subsApi) отдаётся телевизорам через
 * /api/client-config — смена зеркала картинок не требует выкладки фронта.
 *
 * Конфиг перечитывается раз в 6 часов и сразу, если отказали все зеркала TMDB
 * (не чаще раза в 10 минут), — менять зеркала можно без перезапуска.
 *
 * Плоская форма тоже понимается — одно зеркало и общий ключ:
 *
 *   { "tmdbApi": "...", "tmdbApiKey": "...", "tmdbDetails": "..." }
 *
 * Зеркало без своего key берёт общий tmdbApiKey, а без него — ключ по
 * умолчанию. Переменная окружения TMDB_API_KEY, если задана, главнее всего:
 * это явная ручная настройка на конкретной машине.
 *
 * Порядок источников: конфиг с GitHub → последняя удачная копия из БД →
 * значения по умолчанию. Копия в БД нужна, чтобы недоступный GitHub при
 * старте не откатывал зеркала к зашитым в код.
 *
 * Поле, которое не прошло проверку, не трогаем — остаётся прежнее значение.
 * Испорченный конфиг не должен оставить сервер без TMDB.
 */

const CONFIG_URL = process.env.API_PROXY_CONFIG_URL || 'https://cash94.github.io/apiproxy.json';
const LOAD_TIMEOUT_MS = 5000;
const META_KEY = 'apiproxy';

// Без таймаута зависшее зеркало держало запрос клиента бесконечно
const TMDB_FETCH_TIMEOUT_MS = 10000;
// Сколько не беспокоить отказавшее зеркало. Без этого каждый запрос сначала
// ждал бы 10 с таймаута на мёртвом первом зеркале и только потом шёл дальше.
const MIRROR_COOLDOWN_MS = 5 * 60 * 1000;

// Плановое перечитывание конфига и внеплановое — когда легли все зеркала
const RELOAD_INTERVAL_MS = 6 * 60 * 60 * 1000;
const EMERGENCY_RELOAD_GAP_MS = 10 * 60 * 1000;

const MODES = ['failover', 'balance', 'race'];

const DEFAULTS = Object.freeze({
    tmdb: Object.freeze([Object.freeze({ api: 'http://tsapi.hnar.online', key: null, weight: 1 })]),
    tmdbApiKey: '064ea5b59beec7eccb3fe99059d58a50',
    tmdbMode: 'failover',
    tmdbDetails: Object.freeze(['http://vidaa.hnar.online/cachedetails.json']),
    // Тот же список, что был зашит в public/js/catalog.js
    tmdbImages: Object.freeze([
        'tsimg.hnar.online',
        'nl.imagetmdb.com',
        'mocha.stull.xyz',
        'proxy.vokino.pro/image',
        'nmtmdb.duckdns.org'
    ]),
    skipApi: 'tsskip.torrstream.online',
    // Прокси онлайн-субтитров: по умолчанию нет — напрямую
    subsApi: ''
});

const ENV_API_KEY = process.env.TMDB_API_KEY || null;

function parseHttpUrl(value) {
    if (typeof value !== 'string' || !value.trim()) return null;
    try {
        const u = new URL(value.trim());
        return (u.protocol === 'http:' || u.protocol === 'https:') ? u : null;
    } catch (e) {
        return null;
    }
}

// База API: без хвостового «/», чтобы `${base}/movie/1` не давал «//movie»
function normalizeBase(value) {
    const u = parseHttpUrl(value);
    return u ? u.href.replace(/\/+$/, '') : null;
}

function normalizeFileUrl(value) {
    const u = parseHttpUrl(value);
    return u ? u.href : null;
}

// Набор символов узкий: из конфига в query-строку не должно попасть ни «&»,
// ни пробела. Длину не фиксируем на 32 — ключи v3 такие, но зеркалу может
// понадобиться свой формат.
function normalizeApiKey(value) {
    if (typeof value !== 'string') return null;
    const key = value.trim();
    return /^[A-Za-z0-9._-]{8,200}$/.test(key) ? key : null;
}

// Хост с необязательным путём, без схемы: «tsimg.hnar.online»,
// «proxy.vokino.pro/image». Схему, если её всё же написали, отрезаем — её
// выбирает клиент по протоколу страницы, иначе на https-странице картинки с
// http-зеркала браузер заблокировал бы как смешанный контент.
function normalizeHostPath(value) {
    if (typeof value !== 'string') return null;
    const v = value.trim().replace(/^https?:\/\//i, '').replace(/^\/\//, '').replace(/\/+$/, '');
    return /^[A-Za-z0-9.-]+(:\d{1,5})?(\/[A-Za-z0-9._~\/-]*)?$/.test(v) ? v : null;
}

// В лог ключ целиком не пишем
function maskKey(key) {
    if (!key) return '—';
    return key.length > 8 ? key.slice(0, 4) + '…' + key.slice(-4) : '…';
}

/**
 * Разбор конфига в каноническую форму { tmdb, tmdbApiKey, tmdbDetails }.
 * В value попадают только прошедшие проверку поля; всё отброшенное —
 * в warnings, чтобы в логе было видно, что именно и почему.
 */
function parseConfig(raw) {
    const value = {};
    const warnings = [];
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return { value, warnings: ['конфиг не является JSON-объектом'] };
    }

    if (raw.tmdbApiKey !== undefined) {
        const key = normalizeApiKey(raw.tmdbApiKey);
        if (key) value.tmdbApiKey = key;
        else warnings.push('tmdbApiKey: недопустимый ключ');
    }

    // Зеркала API: список или плоская форма из одного
    let entries = null;
    if (raw.tmdb !== undefined) {
        if (Array.isArray(raw.tmdb)) entries = raw.tmdb;
        else warnings.push('tmdb: ожидается список зеркал');
    } else if (raw.tmdbApi !== undefined) {
        entries = [{ api: raw.tmdbApi }];
    }
    if (entries) {
        const mirrors = [];
        entries.forEach((entry, i) => {
            const n = i + 1;
            const apiRaw = typeof entry === 'string' ? entry : entry && entry.api;
            const api = normalizeBase(apiRaw);
            if (!api) {
                warnings.push(`tmdb #${n}: адрес не похож на http(s), зеркало пропущено`);
                return;
            }
            if (mirrors.some(m => m.api === api)) return;
            let key = null;
            let weight = 1;
            if (entry && typeof entry === 'object') {
                if (entry.key !== undefined) {
                    key = normalizeApiKey(entry.key);
                    if (!key) warnings.push(`tmdb #${n} (${api}): недопустимый ключ, берётся общий`);
                }
                if (entry.weight !== undefined) {
                    const w = Number(entry.weight);
                    if (Number.isInteger(w) && w >= 1 && w <= 100) weight = w;
                    else warnings.push(`tmdb #${n} (${api}): weight должен быть целым от 1 до 100, взят 1`);
                }
            }
            mirrors.push({ api, key, weight });
        });
        if (mirrors.length > 0) value.tmdb = mirrors;
        else warnings.push('tmdb: ни одного пригодного зеркала');
    }

    if (raw.tmdbMode !== undefined) {
        const mode = typeof raw.tmdbMode === 'string' ? raw.tmdbMode.trim().toLowerCase() : '';
        if (MODES.includes(mode)) value.tmdbMode = mode;
        else warnings.push(`tmdbMode: «${raw.tmdbMode}» — ожидается ${MODES.join(' / ')}`);
    }

    // Архив деталей: строка или список
    if (raw.tmdbDetails !== undefined) {
        const list = Array.isArray(raw.tmdbDetails) ? raw.tmdbDetails : [raw.tmdbDetails];
        const urls = [];
        list.forEach((item, i) => {
            const url = normalizeFileUrl(item);
            if (!url) warnings.push(`tmdbDetails #${i + 1}: адрес не похож на http(s), пропущен`);
            else if (!urls.includes(url)) urls.push(url);
        });
        if (urls.length > 0) value.tmdbDetails = urls;
    }

    // Зеркала картинок для клиента: строка или список хостов
    if (raw.tmdbImages !== undefined) {
        const list = Array.isArray(raw.tmdbImages) ? raw.tmdbImages : [raw.tmdbImages];
        const hosts = [];
        list.forEach((item, i) => {
            const host = normalizeHostPath(item);
            if (!host) warnings.push(`tmdbImages #${i + 1}: «${item}» не похоже на хост, пропущен`);
            else if (!hosts.includes(host)) hosts.push(host);
        });
        if (hosts.length > 0) value.tmdbImages = hosts;
    }

    if (raw.skipApi !== undefined) {
        const host = normalizeHostPath(raw.skipApi);
        if (host) value.skipApi = host;
        else warnings.push(`skipApi: «${raw.skipApi}» не похоже на хост`);
    }

    // Пустая строка — явно выключить прокси субтитров
    if (raw.subsApi !== undefined) {
        const empty = raw.subsApi === '' || raw.subsApi === null;
        const host = empty ? '' : normalizeHostPath(raw.subsApi);
        if (host !== null) value.subsApi = host;
        else warnings.push(`subsApi: «${raw.subsApi}» не похоже на хост`);
    }

    return { value, warnings };
}

// Отказ зеркала, а не ответ по существу: 404 — это «такого фильма нет», его
// другое зеркало не исправит. А 401/403 — скорее всего ключ не подходит
// именно этому зеркалу, 429 — упёрлись в его лимит, 5xx — оно лежит.
function isMirrorFailure(status) {
    return status >= 500 || status === 401 || status === 403 || status === 429;
}

function createApiProxyService(ctx) {
    const { repos } = ctx;

    function readSaved() {
        try {
            return parseConfig(JSON.parse(repos.meta.get(META_KEY) || 'null')).value;
        } catch (e) {
            return {};
        }
    }

    const saved = readSaved();
    let current = { ...DEFAULTS, ...saved };
    let source = Object.keys(saved).length > 0 ? 'сохранённая копия' : 'значения по умолчанию';

    // Здоровье зеркал: api → { downUntil, reason }. Только в памяти — после
    // перезапуска каждое зеркало снова получает шанс.
    const health = new Map();

    function keyFor(mirror) {
        return ENV_API_KEY || mirror.key || current.tmdbApiKey;
    }

    function describeMirrors() {
        const showWeight = current.tmdbMode === 'balance';
        return current.tmdb.map(m => `${m.api} (ключ ${maskKey(keyFor(m))}${showWeight ? ', вес ' + m.weight : ''})`).join(', ');
    }

    let loadedAt = null;      // последняя удачная загрузка конфига
    let checkedAt = null;     // последняя попытка
    let lastError = null;     // причина последней неудачи, null если удачно
    let loggedSignature = null;
    let loading = null;
    let lastEmergencyAt = 0;
    let reloadTimer = null;

    function signature() {
        return JSON.stringify(current);
    }

    function logCurrent() {
        const envNote = ENV_API_KEY ? ' — ключ из TMDB_API_KEY для всех' : '';
        console.log(`🌐 Зеркала TMDB (${source}, режим ${current.tmdbMode}): ${describeMirrors()}${envNote}`);
        console.log(`🌐 Архив деталей TMDB: ${current.tmdbDetails.join(', ')}`);
        console.log(`🌐 Для клиента: картинки ${current.tmdbImages.join(', ')}; заставки ${current.skipApi}; субтитры ${current.subsApi || 'напрямую'}`);
    }

    /**
     * Загрузка конфига. Никогда не бросает: при любой ошибке остаётся то,
     * что было (сохранённое или значения по умолчанию).
     *
     * Состав зеркал пишется в лог при первой загрузке и потом только когда
     * он изменился — плановое перечитывание раз в 6 часов не засоряет лог.
     * Одновременные вызовы склеиваются в один запрос.
     */
    function load() {
        if (loading) return loading;
        loading = (async () => {
            checkedAt = Date.now();
            try {
                const response = await fetch(CONFIG_URL, {
                    signal: AbortSignal.timeout(LOAD_TIMEOUT_MS),
                    // GitHub Pages кэширует на 10 минут — нам нужна свежая версия
                    headers: { 'Cache-Control': 'no-cache' }
                });
                if (!response.ok) throw new Error(`HTTP ${response.status}`);
                const { value, warnings } = parseConfig(await response.json());
                for (const w of warnings) console.warn(`⚠️ apiproxy.json: ${w}`);
                if (Object.keys(value).length === 0) {
                    throw new Error('в конфиге нет ни одного пригодного значения');
                }
                current = { ...current, ...value };
                source = 'apiproxy.json';
                loadedAt = Date.now();
                lastError = null;
                repos.meta.set(META_KEY, JSON.stringify({ ...current, loadedAt }));
            } catch (e) {
                lastError = e && e.name === 'TimeoutError' ? `нет ответа за ${LOAD_TIMEOUT_MS / 1000} с` : (e && e.message);
                console.warn(`⚠️ Конфиг зеркал ${CONFIG_URL} не применён (${lastError}), используется: ${source}`);
            }
            const sig = signature();
            if (sig !== loggedSignature) {
                if (loggedSignature !== null) console.log('🔄 Конфиг зеркал изменился');
                loggedSignature = sig;
                logCurrent();
            }
            return get();
        })().finally(() => { loading = null; });
        return loading;
    }

    /** Плановое перечитывание. Таймер не держит процесс от завершения. */
    function startAutoReload() {
        if (reloadTimer) return;
        reloadTimer = setInterval(() => { load(); }, RELOAD_INTERVAL_MS);
        if (reloadTimer.unref) reloadTimer.unref();
    }

    function stopAutoReload() {
        if (reloadTimer) clearInterval(reloadTimer);
        reloadTimer = null;
    }

    /**
     * Все зеркала TMDB отказали: возможно, в конфиге уже есть новые. Не чаще
     * раза в 10 минут — лежащие зеркала иначе дёргали бы GitHub на каждый
     * запрос клиента.
     */
    function onAllMirrorsFailed() {
        const now = Date.now();
        if (now - lastEmergencyAt < EMERGENCY_RELOAD_GAP_MS) return;
        lastEmergencyAt = now;
        console.warn('⚠️ Все зеркала TMDB отказали — перечитываю конфиг зеркал');
        load();
    }

    function splitByHealth() {
        const now = Date.now();
        const up = [], down = [];
        for (const m of current.tmdb) {
            const h = health.get(m.api);
            (h && h.downUntil > now ? down : up).push(m);
        }
        return { up, down };
    }

    // Счётчик для balance. Взвешенный круговой обход: зеркало с weight 3
    // стоит первым в трёх запросах из (3 + сумма весов остальных).
    let rrCounter = 0;

    function rotateByWeight(mirrors) {
        if (mirrors.length < 2) return mirrors;
        const total = mirrors.reduce((sum, m) => sum + (m.weight || 1), 0);
        let slot = rrCounter++ % total;
        if (rrCounter >= Number.MAX_SAFE_INTEGER) rrCounter = 0;
        let start = 0;
        for (; start < mirrors.length; start++) {
            slot -= mirrors[start].weight || 1;
            if (slot < 0) break;
        }
        return mirrors.slice(start).concat(mirrors.slice(0, start));
    }

    // Порядок попыток. Живые идут первыми, отдыхающие — в самом конце: если
    // легли все, лучше всё-таки попробовать, чем сразу отказать.
    function orderedMirrors() {
        const { up, down } = splitByHealth();
        const head = current.tmdbMode === 'balance' ? rotateByWeight(up) : up;
        return head.concat(down);
    }

    function markDown(mirror, reason) {
        const wasUp = !(health.get(mirror.api)?.downUntil > Date.now());
        health.set(mirror.api, { downUntil: Date.now() + MIRROR_COOLDOWN_MS, reason });
        if (wasUp && current.tmdb.length > 1) {
            console.warn(`⚠️ Зеркало TMDB ${mirror.api}: ${reason} — отложено на ${MIRROR_COOLDOWN_MS / 60000} мин`);
        }
    }

    function markUp(mirror) {
        if (health.has(mirror.api)) {
            health.delete(mirror.api);
            if (current.tmdb.length > 1) console.log(`✅ Зеркало TMDB ${mirror.api} снова отвечает`);
        }
    }

    function buildUrl(mirror, pathAndQuery) {
        const path = String(pathAndQuery).replace(/^\/+/, '');
        const sep = path.includes('?') ? '&' : '?';
        return `${mirror.api}/${path}${sep}api_key=${encodeURIComponent(keyFor(mirror))}`;
    }

    /**
     * GET к TMDB через зеркала.
     *
     * @param {string} pathAndQuery путь и query БЕЗ api_key, например
     *   'search/movie?query=...&language=ru-RU' — ключ подставляется свой для
     *   каждого зеркала.
     * @returns {Promise<Response>} первый ответ, который не является отказом
     *   зеркала. Если отказали все — последний полученный ответ (как раньше
     *   возвращался единственный), а если не ответил никто — ошибка.
     */
    function failureReason(e) {
        return e && e.name === 'TimeoutError'
            ? `нет ответа за ${TMDB_FETCH_TIMEOUT_MS / 1000} с`
            : (e && e.message) || 'ошибка сети';
    }

    function discard(response) {
        if (response && response.body) response.body.cancel().catch(() => { });
    }

    async function tmdbGet(pathAndQuery) {
        let response;
        try {
            const { up, down } = splitByHealth();
            // Гонка имеет смысл от двух живых. Одно живое или ни одного —
            // обычный последовательный обход, отдыхающие в конце.
            response = (current.tmdbMode === 'race' && up.length >= 2)
                ? await raceGet(pathAndQuery, up, down)
                : await sequentialGet(pathAndQuery, orderedMirrors());
        } catch (e) {
            onAllMirrorsFailed();
            throw e;
        }
        // Вернулся отказ — значит, годного ответа не дал никто
        if (isMirrorFailure(response.status)) onAllMirrorsFailed();
        return response;
    }

    async function sequentialGet(pathAndQuery, mirrors) {
        let lastResponse = null;
        let lastError = null;
        for (const mirror of mirrors) {
            let response;
            try {
                response = await fetch(buildUrl(mirror, pathAndQuery), {
                    signal: AbortSignal.timeout(TMDB_FETCH_TIMEOUT_MS)
                });
            } catch (e) {
                lastError = e;
                markDown(mirror, failureReason(e));
                continue;
            }
            if (isMirrorFailure(response.status)) {
                markDown(mirror, `HTTP ${response.status}`);
                // Тело предыдущего отказа больше не нужно — освобождаем сокет
                discard(lastResponse);
                lastResponse = response;
                continue;
            }
            markUp(mirror);
            discard(lastResponse);
            return response;
        }
        if (lastResponse) return lastResponse;
        throw lastError || new Error('Нет ни одного зеркала TMDB');
    }

    /**
     * Одновременный запрос во все живые зеркала: побеждает первый годный
     * ответ, остальные запросы отменяются — и их отмена зеркала не «роняет»,
     * в здоровье записываются только настоящие отказы.
     *
     * Если годного ответа не дал никто, пробуем отдыхающие по очереди, а если
     * и они не помогли — отдаём последний отказ, как sequentialGet.
     */
    function raceGet(pathAndQuery, live, resting) {
        const controllers = live.map(() => new AbortController());
        return new Promise((resolve, reject) => {
            let pending = live.length;
            let settled = false;
            let lastResponse = null;
            let lastError = null;

            const finishWithoutWinner = () => {
                const fallback = resting.length > 0
                    ? sequentialGet(pathAndQuery, resting)
                    : (lastResponse ? Promise.resolve(lastResponse) : Promise.reject(lastError || new Error('Нет ни одного зеркала TMDB')));
                fallback.then(response => {
                    // Отдыхающие тоже отказали, а в гонке ответ был — возвращаем
                    // тот, что получили раньше, лишний отбрасываем
                    if (resting.length > 0 && isMirrorFailure(response.status) && lastResponse) {
                        discard(response);
                        resolve(lastResponse);
                    } else {
                        if (response !== lastResponse) discard(lastResponse);
                        resolve(response);
                    }
                }, e => {
                    if (lastResponse) resolve(lastResponse); else reject(e);
                });
            };

            live.forEach((mirror, i) => {
                fetch(buildUrl(mirror, pathAndQuery), {
                    signal: AbortSignal.any([controllers[i].signal, AbortSignal.timeout(TMDB_FETCH_TIMEOUT_MS)])
                }).then(response => {
                    if (settled) { discard(response); return; }
                    if (isMirrorFailure(response.status)) {
                        markDown(mirror, `HTTP ${response.status}`);
                        discard(lastResponse);
                        lastResponse = response;
                        return;
                    }
                    settled = true;
                    markUp(mirror);
                    discard(lastResponse);
                    controllers.forEach((c, j) => { if (j !== i) c.abort(); });
                    resolve(response);
                }, e => {
                    // Проигравших отменили мы сами — это не отказ зеркала
                    if (settled) return;
                    lastError = e;
                    markDown(mirror, failureReason(e));
                }).finally(() => {
                    pending--;
                    if (pending === 0 && !settled) {
                        settled = true;
                        finishWithoutWinner();
                    }
                });
            });
        });
    }

    /** Адреса архива детальных карточек по порядку предпочтения. */
    function tmdbDetailsUrls() {
        return current.tmdbDetails.slice();
    }

    /** Ключ первого зеркала — для кода, которому нужен просто «ключ TMDB». */
    function tmdbApiKey() {
        return keyFor(current.tmdb[0]);
    }

    function get() {
        const now = Date.now();
        return {
            source,
            configUrl: CONFIG_URL,
            tmdbMode: current.tmdbMode,
            tmdb: current.tmdb.map(m => {
                const h = health.get(m.api);
                return {
                    api: m.api,
                    key: maskKey(keyFor(m)),
                    weight: m.weight,
                    down: !!(h && h.downUntil > now),
                    downUntil: h && h.downUntil > now ? h.downUntil : null,
                    reason: h && h.downUntil > now ? h.reason : null
                };
            }),
            tmdbDetails: current.tmdbDetails.slice(),
            tmdbImages: current.tmdbImages.slice(),
            skipApi: current.skipApi,
            subsApi: current.subsApi,
            loadedAt,
            checkedAt,
            lastError
        };
    }

    /** Только то, что нужно телевизору: без ключей и серверных адресов. */
    function clientConfig() {
        return {
            tmdbImages: current.tmdbImages.slice(),
            skipApi: current.skipApi,
            subsApi: current.subsApi
        };
    }

    return { load, startAutoReload, stopAutoReload, tmdbGet, tmdbDetailsUrls, tmdbApiKey, get, clientConfig };
}

module.exports = { createApiProxyService, parseConfig, DEFAULTS };
