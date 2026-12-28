/**
 * «Студии»: готовые подборки Netflix, HBO, Disney+ и других.
 *
 * Раз в сутки сервер сам собирает подборки студии (services/studios-list.js),
 * склеивает без повторов и кладёт в БД (таблица catalogs, строка studio_<id>).
 * Телевизору остаётся один запрос за готовым списком — и сеть TMDB для него не
 * нужна. Подборка не загрузилась — остаётся вчерашняя, повтор через полчаса.
 */
const crypto = require('crypto');
const { STUDIOS } = require('./studios-list.js');

const DAY_MS = 24 * 60 * 60 * 1000;
const RETRY_MS = 30 * 60 * 1000;
// После старта сервер занят каталогами и первыми запросами телевизоров
const STARTUP_DELAY_MS = 20 * 1000;
// Пауза между запросами к TMDB: 68 подборок за раз зеркалу ни к чему
const REQUEST_GAP_MS = 150;

const rowName = (id) => 'studio_' + id;
const today = () => new Date().toISOString().slice(0, 10);
const sleep = (ms) => new Promise((resolve) => { const t = setTimeout(resolve, ms); if (t.unref) t.unref(); });

function createStudiosService(ctx, { gapMs = REQUEST_GAP_MS } = {}) {
    const store = ctx.repos.catalogs;
    const byId = new Map(STUDIOS.map((s) => [s.id, s]));
    let timer = null;
    let stopped = false;
    let running = null;

    async function loadSource(src) {
        const params = {};
        for (const k of Object.keys(src.params)) params[k] = src.params[k] === 'today' ? today() : src.params[k];
        return (await ctx.tmdbDiscover(src.type, params, 1)).items;
    }

    /** Собрать студию. true — все подборки ответили. */
    async function build(studio) {
        const items = [];
        const seen = new Set();
        let failed = 0;
        for (const src of studio.sources) {
            if (stopped) return false;
            try {
                for (const it of await loadSource(src)) {
                    const key = it.media_type + '_' + it.id;
                    if (!it.id || seen.has(key)) continue;
                    seen.add(key);
                    items.push(it);
                }
            } catch (e) {
                failed++;
            }
            await sleep(gapMs);
        }
        if (stopped || !items.length) return false;
        // Неполный список не затирает полный вчерашний
        if (failed && store.get(rowName(studio.id))) return false;
        const payload = JSON.stringify(items);
        store.upsertIfChanged(rowName(studio.id), payload, crypto.createHash('sha1').update(payload).digest('hex'), items.length);
        return failed === 0;
    }

    const isFresh = (studio) => {
        const row = store.get(rowName(studio.id));
        return !!row && Date.now() - row.checked_at < DAY_MS;
    };

    async function refresh() {
        let left = 0;
        for (const studio of STUDIOS) {
            if (stopped) return;
            if (isFresh(studio)) continue;
            if (!await build(studio)) left++;
        }
        if (left) console.warn(`⚠️ Студии: не обновлено ${left} из ${STUDIOS.length}, повтор через полчаса`);
        else console.log('🎞️ Студии обновлены');
        schedule(left ? RETRY_MS : nextDelay());
    }

    function nextDelay() {
        const oldest = Math.min(...STUDIOS.map((s) => { const r = store.get(rowName(s.id)); return r ? r.checked_at : 0; }));
        return Math.max(60 * 1000, oldest + DAY_MS - Date.now());
    }

    function schedule(ms) {
        if (stopped) return;
        clearTimeout(timer);
        timer = setTimeout(() => {
            running = refresh().catch((e) => { console.error('❌ Студии:', e.message); schedule(RETRY_MS); });
        }, ms);
        if (timer.unref) timer.unref();
    }

    /** Плитки ряда: без фильтров TMDB, их телевизору знать незачем */
    function list() {
        return STUDIOS.map(({ sources, ...tile }) => tile);
    }

    /** { etag, updatedAt, payload } — payload уже строка JSON; null — ещё не собрано */
    function get(id) {
        const studio = byId.get(id);
        const row = studio && store.get(rowName(id));
        return row ? { etag: row.etag, updatedAt: row.checked_at, payload: row.payload } : null;
    }

    return {
        list, get,
        has: (id) => byId.has(id),
        start() { schedule(STUDIOS.every(isFresh) ? nextDelay() : STARTUP_DELAY_MS); },
        stop() { stopped = true; clearTimeout(timer); },
        // для проверок
        refresh, idle: () => running
    };
}

module.exports = { createStudiosService };
