const { Router } = require('express');
const fs = require('fs');
const path = require('path');
const { pipeline } = require('stream/promises');
const { tmdbSearchSchema, tmdbIdSchema, tmdbSeasonSchema, tmdbPersonSchema, tmdbCollectionPartsSchema, tmdbCollectionSchema, tmdbDiscoverSchema, validate } = require('../lib/validation');
const asyncHandler = require('../lib/async-handler.js');
const { LRUCache } = require('../lib/lru-cache.js');
const { pickLogo, pickCertification } = require('../services/tmdb.js');

// ==================== Подборки главной страницы ====================
//
// Клиент (public/js/home.js) не может обращаться к зеркалу TMDB напрямую:
// зеркало (tsapi.hnar.online, адрес в apiproxy.json) отвечает 302 на api.manhan.one / apitmdb.cubnotrip.top,
// и на самом редиректе нет заголовков Access-Control-Allow-*, поэтому
// браузер режет запрос ещё до финального 200. Ходим только с сервера.
//
// Путь к TMDB выбирается по ключу из этой карты — в URL не попадает ничего,
// что пришло от клиента (ключи проверяет tmdbCollectionSchema).
const TMDB_COLLECTION_PRESETS = {
    trending_week: { path: 'trending/all/week', mediaType: null },
    pop_streaming: { path: 'discover/movie', query: 'with_watch_monetization_types=flatrate&watch_region=RU&sort_by=popularity.desc', mediaType: 'movie' },
    pop_ontv: { path: 'tv/on_the_air', mediaType: 'tv' },
    pop_rent: { path: 'discover/movie', query: 'with_watch_monetization_types=rent&watch_region=RU&sort_by=popularity.desc', mediaType: 'movie' },
    pop_theatres: { path: 'movie/now_playing', query: 'region=RU', mediaType: 'movie' },
    top_movies: { path: 'movie/top_rated', mediaType: 'movie' },
    top_tv: { path: 'tv/top_rated', mediaType: 'tv' },
    popular_movies: { path: 'movie/popular', mediaType: 'movie' },
    popular_tv: { path: 'tv/popular', mediaType: 'tv' }
};

// Карточек в ряду на главной
const COLLECTION_ITEMS_LIMIT = 20;

// Тот же горизонт, что и у клиентского кэша в IndexedDB (3 дня): несколько
// телевизоров в одной сети не должны дёргать зеркало каждый своим запросом.
const COLLECTION_CACHE_TTL_MS = 3 * 24 * 60 * 60 * 1000;
// Подборки главной (loadCollection) обновляются раз в сутки. Ответ несёт age —
// сколько мс записи кэша: home.js отсчитывает свои 24 ч от него, а не от
// момента запроса, иначе подборка могла бы устареть на двое суток.
const HOME_COLLECTION_TTL_MS = 24 * 60 * 60 * 1000;
// Ограничен по размеру: ключ включает номер страницы из запроса
const collectionCache = new LRUCache(200);

// Подборки discover для расширений (/api/tmdb/discover): сутки, как ряды
// главной. Ключ — весь набор фильтров, поэтому размер ограничен.
const DISCOVER_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const discoverCache = new LRUCache(300);

// ==================== Логотип названия ====================
//
// Выбор логотипа — pickLogo в services/tmdb.js. Здесь — запрос /images и кэш:
// подборки главной кладут логотип прямо в свои элементы (чтобы баннер знал его
// заранее и не ходил за ним на каждую карточку), а /api/tmdb/logo остался для
// того, чего в подборках нет: «Продолжить просмотр», старый кэш клиента.
//
// Кэш в памяти на неделю, «нет логотипа» — на сутки: у свежих релизов логотипы
// появляются позже постеров.
const LOGO_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const LOGO_MISS_TTL_MS = 24 * 60 * 60 * 1000;
const logoCache = new LRUCache(5000, LOGO_CACHE_TTL_MS);
// Сколько /images на подборку идёт параллельно при её сборке
const LOGO_CONCURRENCY = 8;
// Дольше подборку из-за логотипов не держим: клиент ждёт её 10 с
// (HOME.FETCH_TIMEOUT_MS). Не успевшие элементы уходят без поля logo, а
// запросы доделываются в фоне — в кэш подборки и logoCache.
const LOGO_ATTACH_BUDGET_MS = 4000;
// Детали из кэша без логотипа или возрастного рейтинга: столько ждём их перед
// ответом (attachDetailExtras). Не успел логотип — карточка открывается с
// текстом, он догрузится в logoCache; рейтинг дотянет следующее открытие
const DETAILS_LOGO_WAIT_MS = 1500;

// ==================== Фильмография актёра ====================
//
// Сколько работ отдаём на одного человека. У актёров с длинной карьерой
// combined_credits это несколько сотен позиций, и хвост там — эпизодические
// роли в сериалах, которые никто не листает.
const PERSON_CREDITS_LIMIT = 100;
// Фильмография меняется реже подборок, но горизонт держим общий: смысл кэша
// тот же — не гонять зеркало на каждый заход в карточку.
// Ограничен по размеру: id актёра приходит от клиента, и обычная Map росла бы
// без предела
const personCreditsCache = new LRUCache(500);

// Режиссёрская фильмография (role=crew): из crew берём только эти работы.
// Creator — создатель сериала: в карточке сериала плитка «Создатель» ведёт сюда же
const PERSON_CREW_JOBS = ['Director', 'Creator'];

// Состав коллекции («28 дней» → «28 дней спустя», «28 недель спустя»…) —
// ряд «Коллекция» в карточке фильма. Меняется редко, держим как подборки
const collectionPartsCache = new LRUCache(500);

// Жанры TMDB, которые в фильмографию не входят: ток-шоу, новости, реалити.
// Актёр там присутствует как гость, а не как роль.
const PERSON_SKIP_GENRES = [10767, 10763, 10764];

/**
 * Насколько работа известна: средняя оценка, взвешенная числом голосов.
 *
 * Голая popularity не годится — она мерит трафик страницы TMDB за неделю, и
 * наверх лезут свежие релизы и многолетние шоу. Формула та же, которой ранжирует
 * подборки парсер (releases/collections.go): vote_average * ln(vote_count).
 */
function rankCredit(raw) {
    const avg = typeof raw.vote_average === 'number' ? raw.vote_average : 0;
    const count = typeof raw.vote_count === 'number' ? raw.vote_count : 0;
    if (avg <= 0 || count <= 0) return 0;
    return avg * Math.log(count + 1);
}

function createTmdbRoutes(ctx) {
    const router = Router();
    const tmdb = ctx.services.tmdb;
    // Зеркала TMDB из apiproxy.json (services/api-proxy.js).
    //
    // url в обработчиках ниже — путь БЕЗ базы и без api_key: базу и ключ
    // tmdbGet подставляет свои для каждого зеркала и сам переходит к
    // следующему при отказе. Заодно ключ перестал попадать в лог.
    //
    // Раньше схема исходящего запроса бралась из req.protocol, то есть
    // зависела от того, как клиент достучался до нашего сервера. Теперь она
    // часть адреса зеркала в конфиге. Таймаут (10 с) — там же.
    const apiProxy = ctx.services.apiProxy;

    /**
     * Логотип фильма/сериала (см. pickLogo) с кэшем. Бросает при сбое зеркала —
     * сбой не кэшируется: не повод неделю жить без логотипа.
     */
    async function getLogo(type, id) {
        const key = `${type}_${id}`;
        const hit = logoCache.get(key);
        if (hit && (hit.logo || Date.now() - hit.ts < LOGO_MISS_TTL_MS)) return hit.logo;
        const endpoint = type === 'tv' ? 'tv' : 'movie';
        const response = await apiProxy.tmdbGet(`${endpoint}/${id}/images?include_image_language=ru,en,null`);
        let logo = null;
        if (response.status !== 404) {
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            const data = await response.json();
            logo = pickLogo(data && data.logos);
        }
        logoCache.set(key, { logo, ts: Date.now() });
        return logo;
    }

    /** Возрастной рейтинг (pickCertification) отдельным запросом — для старых записей кэша */
    async function getCertification(type, id) {
        const part = type === 'tv' ? 'content_ratings' : 'release_dates';
        const response = await apiProxy.tmdbGet(`${type === 'tv' ? 'tv' : 'movie'}/${id}/${part}`);
        if (response.status === 404) return null;
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        return pickCertification({ [part]: await response.json() }, type);
    }

    /**
     * Детали из кэша, сохранённые до появления полей logo и certification, —
     * дописать недостающие (и в кэш). Каждое ждём не дольше DETAILS_LOGO_WAIT_MS;
     * не успело или зеркало упало — поле не пишем, спросим при следующем
     * открытии. null — дописать нечего: отдать запись как есть.
     */
    async function attachDetailExtras(type, id, payload) {
        const jobs = [];
        if (payload.indexOf('"logo":') === -1) jobs.push(['logo', getLogo]);
        if (payload.indexOf('"certification":') === -1) jobs.push(['certification', getCertification]);
        if (!jobs.length) return null;
        let timer;
        const deadline = new Promise(resolve => { timer = setTimeout(resolve, DETAILS_LOGO_WAIT_MS); });
        try {
            const results = await Promise.all(jobs.map(([field, get]) => Promise.race([
                get(type, id).then(value => ({ field, value }), () => null),
                deadline.then(() => null)
            ])));
            const data = JSON.parse(payload);
            let changed = false;
            for (const r of results) {
                if (r) { data[r.field] = r.value; changed = true; }
            }
            if (!changed) return null;
            tmdb.saveDetailToCache(type, id, data);
            return data;
        } catch (e) {
            return null;
        } finally {
            clearTimeout(timer);
        }
    }

    /**
     * Логотипы в элементы подборки (item.logo). Не вышло у элемента — поля нет
     * вовсе, и клиент спросит /api/tmdb/logo сам; null значит «логотипа нет».
     */
    async function attachLogos(items) {
        let next = 0;
        async function worker() {
            while (next < items.length) {
                const item = items[next++];
                try {
                    item.logo = await getLogo(item.media_type === 'tv' ? 'tv' : 'movie', item.id);
                } catch (e) { /* поле не ставим — см. выше */ }
            }
        }
        const workers = [];
        for (let i = 0; i < Math.min(LOGO_CONCURRENCY, items.length); i++) workers.push(worker());
        let timer;
        await Promise.race([
            Promise.all(workers),
            new Promise(resolve => { timer = setTimeout(resolve, LOGO_ATTACH_BUDGET_MS); })
        ]);
        clearTimeout(timer);
        return items;
    }

    // POST /api/tmdb/cache/refresh — принудительно перекачать архивы TMDB.
    // При старте архивы не качаются, если кэш уже есть в БД.
    router.post('/tmdb/cache/refresh', ctx.middleware.requireAdmin, (req, res) => {
        const opts = { force: true };
        tmdb.downloadAndExtractCache(opts).catch(e => console.error('❌ Обновление TMDB кэша:', e.message));
        tmdb.downloadAndExtractCacheDetails(opts).catch(e => console.error('❌ Обновление TMDB деталей:', e.message));
        res.json({ success: true, started: true });
    });

        // GET /api/tmdb/search
    router.get('/tmdb/search', validate(tmdbSearchSchema, 'query'), asyncHandler(async (req, res) => {
        const { query, year, type } = req.validated;
        const endpoint = type === 'tv' ? 'tv' : 'movie';
        let url = `search/${endpoint}?query=${encodeURIComponent(query)}&language=ru-RU`;
        if (year) {
            url += type === 'tv' ? `&first_air_date_year=${year}` : `&year=${year}`;
        }
        console.log(`🔍 Прокси запрос к TMDB (${type}): ${url}`);
        const response = await apiProxy.tmdbGet(url);
        if (!response.ok) {
            return res.status(response.status === 404 ? 404 : 502).json({ error: `TMDB: HTTP ${response.status}` });
        }
        const data = await response.json();
        res.json(data);
    }));

    // GET /api/tmdb/search/all?query=…[&year=…]
    //
    // Глобальный поиск фильмов и сериалов. Раньше клиент сам делал два
    // запроса (type=movie и type=tv) и склеивал ответы; теперь оба уходят
    // отсюда параллельно, а телевизору — один запрос и готовый список в том
    // виде, что он собирал сам: media_type, title/name, дата, оценка, постер.
    //
    // TMDB /search/multi не подходит: он отдаёт 20 результатов на страницу на
    // ВСЕ типы вместе (плюс людей), то есть вдвое меньше, чем пара запросов.
    //
    // Упал один из двух — отдаём второй с partial: true, а не 502: фильмы без
    // сериалов лучше пустого экрана. 502 — только если не ответил ни один.
    router.get('/tmdb/search/all', validate(tmdbSearchSchema, 'query'), asyncHandler(async (req, res) => {
        const { query, year } = req.validated;
        const q = encodeURIComponent(query);
        console.log(`🔍 Прокси запрос к TMDB (фильмы + сериалы): ${query}${year ? ' ' + year : ''}`);

        const searchType = async (type) => {
            let url = `search/${type}?query=${q}&language=ru-RU`;
            if (year) url += type === 'tv' ? `&first_air_date_year=${year}` : `&year=${year}`;
            try {
                const response = await apiProxy.tmdbGet(url);
                if (!response.ok) return { ok: false, results: [], reason: `HTTP ${response.status}` };
                const data = await response.json();
                return { ok: true, results: Array.isArray(data && data.results) ? data.results : [] };
            } catch (e) {
                return { ok: false, results: [], reason: e.message };
            }
        };

        const [movies, tv] = await Promise.all([searchType('movie'), searchType('tv')]);
        if (!movies.ok && !tv.ok) {
            return res.status(502).json({ error: `TMDB: ${movies.reason}` });
        }

        const pick = (item, mediaType) => {
            const isTv = mediaType === 'tv';
            const title = isTv ? item.name : item.title;
            const out = {
                id: item.id,
                media_type: mediaType,
                title,
                name: title,
                vote_average: item.vote_average,
                vote_count: item.vote_count,
                overview: item.overview,
                poster_path: item.poster_path,
                backdrop_path: item.backdrop_path
            };
            if (isTv) out.first_air_date = item.first_air_date;
            else out.release_date = item.release_date;
            return out;
        };
        const results = movies.results.map(i => pick(i, 'movie')).concat(tv.results.map(i => pick(i, 'tv')));
        // Та же сортировка, что была на клиенте: оценка, при равенстве — число голосов
        results.sort((a, b) => (b.vote_average || 0) - (a.vote_average || 0) || (b.vote_count || 0) - (a.vote_count || 0));

        const partial = !movies.ok || !tv.ok;
        if (partial) console.warn(`⚠️ Поиск «${query}»: ${!movies.ok ? 'фильмы — ' + movies.reason : 'сериалы — ' + tv.reason}`);
        res.json({ success: true, results, partial });
    }));

    // GET /api/tmdb/details
    router.get('/tmdb/details', validate(tmdbIdSchema, 'query'), asyncHandler(async (req, res) => {
        const { id, type } = req.validated;
        // Payload лежит в БД текстом и отдаётся как есть: разбирать его,
        // чтобы Express тут же сериализовал обратно, незачем.
        const cached = tmdb.getDetailEntry(type, id);
        if (cached) {
            // Устаревшие детали отдаём сразу, а свежие подтягиваем в фоне —
            // к следующему открытию карточки они уже будут в кэше. Раньше
            // запись, попавшая в БД, не обновлялась никогда: у сериала не
            // появлялись новые сезоны, не менялись рейтинг и актёры.
            if (tmdb.isDetailStale(cached.cachedAt)) tmdb.refreshDetailsInBackground(type, id);
            // Записи из архива и сохранённые до появления поля logo — без
            // логотипа названия, и карточка-«сцена» показывала текст. Дописываем
            // его здесь (getLogo со своим кэшем) и сохраняем запись: телевизору
            // отдельного запроса за логотипом не нужно. Не успели за
            // DETAILS_LOGO_WAIT_MS — отдаём как есть, без задержки карточки
            // То же с возрастным рейтингом (certification) для плашки «16+»
            const extended = await attachDetailExtras(type, id, cached.payload);
            if (extended) return res.json(extended);
            return res.type('json').send(cached.payload);
        }
        try {
            console.log(`🔍 Прокси запрос к TMDB (детали ${type}/${id})`);
            const enrichedData = await tmdb.fetchAndSaveDetails(type, id);
            if (enrichedData === null) return res.status(404).json({ error: 'Контент не найден' });
            res.json(enrichedData);
        } catch (error) {
            console.error('❌ Ошибка TMDB прокси (details):', error);
            res.status(500).json({ error: 'Ошибка при запросе к TMDB', details: error.message });
        }
    }));

    // ---- Синхронизация и выгрузка кэша деталей (сервер-источник архива) ----
    //
    // Замена прежнего sync_tmdb_details.sh, который работал по папкам
    // tmdbCache / tmdbCacheDetails. Теперь всё в БД, и скрипт только дёргает
    // эти два эндпоинта (tools/sync_tmdb_details.sh).

    // POST /api/tmdb/details/sync?scope=all|catalogs&refresh=1
    // Запускает синхронизацию и сразу отвечает; ход — в GET того же адреса.
    router.post('/tmdb/details/sync', ctx.middleware.requireAdmin, (req, res) => {
        const scope = req.query.scope === 'all' ? 'all' : 'catalogs';
        const refresh = req.query.refresh === '1' || req.query.refresh === 'true';
        tmdb.syncDetails({ scope, refresh });
        res.json({ success: true, started: true, state: tmdb.getSyncState() });
    });

    // GET /api/tmdb/details/sync — ход текущей или итог последней синхронизации
    router.get('/tmdb/details/sync', ctx.middleware.requireAdmin, (req, res) => {
        res.json({ success: true, state: tmdb.getSyncState() });
    });

    // GET /api/tmdb/details/archive — zip всего кэша деталей в формате импорта
    router.get('/tmdb/details/archive', ctx.middleware.requireAdmin, asyncHandler(async (req, res) => {
        const zipPath = path.join(ctx.config.APP_DIR, `tmdbCacheDetails.export-${process.pid}-${Date.now()}.zip`);
        try {
            const result = await tmdb.exportDetailsArchive(zipPath);
            console.log(`📦 Архив деталей: ${result.files} записей, ${(result.size / 1048576).toFixed(1)} МБ за ${result.ms} мс`);
            res.setHeader('Content-Type', 'application/zip');
            res.setHeader('Content-Length', result.size);
            res.setHeader('X-Entries', result.files);
            await pipeline(fs.createReadStream(zipPath), res);
        } finally {
            fs.promises.unlink(zipPath).catch(() => { });
        }
    }));

    // GET /api/tmdb/item
    router.get('/tmdb/item', validate(tmdbIdSchema, 'query'), asyncHandler(async (req, res) => {
        const { id, type } = req.validated;
        const cachedData = tmdb.getFromCache(type, id);
        if (cachedData) {
            return res.json(cachedData);
        }
        try {
            const endpoint = type === 'tv' ? 'tv' : 'movie';
            const url = `${endpoint}/${id}?language=ru-RU`;
            console.log(`🔍 Прокси запрос к TMDB (item ${type}): ${url}`);
            const response = await apiProxy.tmdbGet(url);
            if (!response.ok) {
                if (response.status === 404) return res.status(404).json({ error: 'Контент не найден' });
                throw new Error(`HTTP ${response.status}`);
            }
            const data = await response.json();
            const formattedItem = tmdb.formatTmdbItem(data, type, id);
            tmdb.saveToCache(type, id, formattedItem);
            res.json(formattedItem);
        } catch (error) {
            console.error('❌ Ошибка TMDB прокси (item):', error);
            res.status(500).json({ error: 'Ошибка при запросе к TMDB', details: error.message });
        }
    }));

    // GET /api/tmdb/logo?id=603&type=movie → { success, logo: {file_path, aspect_ratio, lang} | null }
    router.get('/tmdb/logo', validate(tmdbIdSchema, 'query'), asyncHandler(async (req, res) => {
        const { id, type } = req.validated;
        try {
            res.json({ success: true, logo: await getLogo(type, id) });
        } catch (error) {
            console.warn(`⚠️ Логотип TMDB ${type}_${id}: ${error.message}`);
            res.status(502).json({ success: false, error: error.message });
        }
    }));

    // GET /api/tmdb/items?ids=603,155,496243&type=movie
    // Батч-получение элементов по TMDB id (постеры каталога одним запросом)
    router.get('/tmdb/items', asyncHandler(async (req, res) => {
        const MAX_IDS = 50;       // синхронизировано с POSTER_BATCH_HTTP_LIMIT в Worker
        const CONCURRENCY = 8;    // параллельных запросов к tsapi

        const ids = [...new Set(
            String(req.query.ids || '')
                .split(',')
                .map(s => s.trim())
                .filter(s => /^\d+$/.test(s))
        )].slice(0, MAX_IDS);

        const type = req.query.type === 'tv' ? 'tv' : 'movie';

        if (!ids.length) {
            return res.json({ success: true, items: [] });
        }

        const endpoint = type === 'tv' ? 'tv' : 'movie';

        // Лёгкая проекция — клиенту для постеров нужны только эти поля
        function toSlim(item, id) {
            return {
                id: Number(id),
                poster_path: (item && item.poster_path) || null,
                title: (item && (item.title || item.name)) || null,
                media_type: type
            };
        }

        async function takeOne(id) {
            // 1. RAM-кэш — тот же, что у /tmdb/item
            const cached = tmdb.getFromCache(type, id);
            if (cached) {
                return toSlim(cached, id);
            }
            // 2. Запрос к tsapi
            try {
                const url = `${endpoint}/${id}?language=ru-RU`;
                const response = await apiProxy.tmdbGet(url);
                if (!response.ok) {
                    return { id: Number(id), poster_path: null, title: null, media_type: type };
                }
                const data = await response.json();
                const formattedItem = tmdb.formatTmdbItem(data, type, id);
                tmdb.saveToCache(type, id, formattedItem); // наполняем общий кэш
                return toSlim(formattedItem, id);
            } catch (e) {
                return { id: Number(id), poster_path: null, title: null, media_type: type };
            }
        }

        // Пул из CONCURRENCY параллельных «воркеров»
        const results = new Array(ids.length);
        let idx = 0;
        async function loop() {
            while (idx < ids.length) {
                const i = idx++;
                results[i] = await takeOne(ids[i]);
            }
        }
        const loops = [];
        for (let i = 0; i < Math.min(CONCURRENCY, ids.length); i++) loops.push(loop());
        await Promise.all(loops);

        console.log(`📦 Батч TMDB (${type}): ${ids.length} id за один запрос`);
        res.json({ success: true, items: results });
    }));

    // GET /api/tmdb/season
    router.get('/tmdb/season', validate(tmdbSeasonSchema, 'query'), asyncHandler(async (req, res) => {
        const { id, seasonNumber } = req.validated;
        try {
            const url = `tv/${id}/season/${seasonNumber}?language=ru-RU`;
            console.log(`🔍 Прокси запрос к TMDB (сезон ${seasonNumber}): ${url}`);
            const response = await apiProxy.tmdbGet(url);
            if (!response.ok) {
                if (response.status === 404) return res.status(404).json({ error: 'Сезон не найден' });
                throw new Error(`HTTP ${response.status}`);
            }
            const data = await response.json();
            const formattedSeason = {
                id: data.id,
                seasonNumber: data.season_number,
                name: data.name,
                overview: data.overview,
                posterPath: data.poster_path,
                episodes: data.episodes?.map(episode => ({
                    id: episode.id, episodeNumber: episode.episode_number,
                    name: episode.name, overview: episode.overview,
                    stillPath: episode.still_path, airDate: episode.air_date,
                    runtime: episode.runtime, voteAverage: episode.vote_average
                })) || []
            };
            res.json(formattedSeason);
        } catch (error) {
            console.error('❌ Ошибка TMDB прокси (сезон):', error);
            res.status(500).json({ error: 'Ошибка при запросе к TMDB', details: error.message });
        }
    }));

    // GET /api/tmdb/seasons
    router.get('/tmdb/seasons', validate(tmdbIdSchema, 'query'), asyncHandler(async (req, res) => {
        const { id } = req.validated;
        try {
            const url = `tv/${id}?language=ru-RU`;
            console.log(`🔍 Прокси запрос к TMDB (все сезоны): ${url}`);
            const response = await apiProxy.tmdbGet(url);
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            const data = await response.json();
            const seasons = data.seasons?.map(season => ({
                id: season.id, seasonNumber: season.season_number,
                name: season.name, overview: season.overview,
                posterPath: season.poster_path, episodeCount: season.episode_count,
                airDate: season.air_date
            })) || [];
            res.json({ success: true, tvId: data.id, tvName: data.name, seasons });
        } catch (error) {
            console.error('❌ Ошибка TMDB прокси (сезоны):', error);
            res.status(500).json({ error: 'Ошибка при запросе к TMDB', details: error.message });
        }
    }));

    // GET /api/tmdb/person/credits?id=6193
    //
    // Фильмография актёра для сетки каталога: по нажатию на карточку в ряду
    // «В главных ролях» (public/js/catalog.js). Берём combined_credits, то есть
    // фильмы и сериалы одним списком — они и показываются вперемешку, каждый со
    // своим media_type.
    //
    // Проекция та же, что у /api/tmdb/collection, плюс character: у карточки
    // каталога есть подпись, и роль в ней уместнее года.
    router.get('/tmdb/person/credits', validate(tmdbPersonSchema, 'query'), asyncHandler(async (req, res) => {
        const { id } = req.validated;
        const role = req.validated.role === 'crew' ? 'crew' : 'cast';
        const cacheKey = `${id}:${role}`;

        // role в ответе — признак для клиента, что сервер его понял: старый
        // сервер молча отдал бы актёрские роли вместо режиссёрских
        const cached = personCreditsCache.get(cacheKey);
        if (cached && Date.now() - cached.ts < COLLECTION_CACHE_TTL_MS) {
            return res.json({ success: true, personId: id, role, cached: true, items: cached.items });
        }

        const url = `person/${id}/combined_credits` +
            `?language=ru-RU`;

        try {
            console.log(`🔍 Прокси запрос к TMDB (фильмография ${id}): ${url}`);
            const response = await apiProxy.tmdbGet(url);
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            const data = await response.json();
            const list = Array.isArray(data && data[role]) ? data[role] : [];
            const cast = role === 'crew'
                ? list.filter((raw) => raw && PERSON_CREW_JOBS.includes(raw.job))
                : list;

            // Один и тот же фильм приходит дважды, когда у актёра в нём две роли
            // (или роль и камео). В сетке это две одинаковые карточки, а ещё
            // сбитый loadedItemIds на клиенте, поэтому склеиваем по id+типу.
            const seen = new Set();
            const items = [];
            for (const raw of cast) {
                if (!raw || !raw.poster_path || !raw.id) continue;   // без постера карточка пустая
                const mediaType = raw.media_type === 'tv' ? 'tv' : 'movie';
                // Гостевые появления в себе самом — не фильмография. Их много
                // (одно ток-шоу это десятки выпусков), а популярность у
                // многолетнего шоу такая, что оно вытесняет наверх всё
                // остальное. Отсекаем по жанру передачи и по роли «Self».
                if (PERSON_SKIP_GENRES.some((g) => (raw.genre_ids || []).includes(g))) continue;
                if (/^self\b/i.test(raw.character || '')) continue;
                const uid = `${raw.id}_${mediaType}`;
                if (seen.has(uid)) continue;
                seen.add(uid);
                items.push({
                    id: raw.id,
                    media_type: mediaType,
                    title: raw.title || raw.name || '',
                    character: raw.character || '',
                    poster_path: raw.poster_path,
                    vote_average: typeof raw.vote_average === 'number' ? raw.vote_average : null,
                    release_date: raw.release_date || raw.first_air_date || null,
                    backdrop_path: raw.backdrop_path || null,
                    overview: raw.overview || '',
                    genre_ids: Array.isArray(raw.genre_ids) ? raw.genre_ids.slice(0, 4) : [],
                    rank: rankCredit(raw)
                });
            }

            // Порядок TMDB в combined_credits — хронологический вперемешку с
            // мусором, поэтому сортируем сами: сверху то, чем актёр известен.
            items.sort((a, b) => b.rank - a.rank);

            const top = items.slice(0, PERSON_CREDITS_LIMIT);
            for (const it of top) delete it.rank;   // клиенту оно не нужно

            personCreditsCache.set(cacheKey, { ts: Date.now(), items: top });
            res.json({ success: true, personId: id, role, cached: false, items: top });
        } catch (error) {
            console.error(`❌ Ошибка TMDB прокси (фильмография ${id}):`, error.message);
            // Просроченный кэш лучше пустой сетки
            if (cached) {
                return res.json({ success: true, personId: id, role, cached: true, stale: true, items: cached.items });
            }
            res.status(502).json({ success: false, error: 'Ошибка при запросе к TMDB', details: error.message });
        }
    }));

    // GET /api/tmdb/collection/parts?id=1565
    // Фильмы коллекции по порядку выхода — ряд «Коллекция» в карточке фильма.
    // Проекция та же, что у фильмографии: телевизору нужна только карточка.
    router.get('/tmdb/collection/parts', validate(tmdbCollectionPartsSchema, 'query'), asyncHandler(async (req, res) => {
        const { id } = req.validated;
        const cached = collectionPartsCache.get(id);
        if (cached && Date.now() - cached.ts < COLLECTION_CACHE_TTL_MS) {
            return res.json({ success: true, id, name: cached.name, cached: true, items: cached.items });
        }
        try {
            const response = await apiProxy.tmdbGet(`collection/${id}?language=ru-RU`);
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            const data = await response.json();
            const parts = Array.isArray(data && data.parts) ? data.parts : [];
            const items = parts
                .filter((raw) => raw && raw.id && raw.poster_path)
                .map((raw) => ({
                    id: raw.id,
                    media_type: raw.media_type === 'tv' ? 'tv' : 'movie',
                    title: raw.title || raw.name || '',
                    poster_path: raw.poster_path,
                    vote_average: typeof raw.vote_average === 'number' ? raw.vote_average : null,
                    release_date: raw.release_date || raw.first_air_date || null,
                    backdrop_path: raw.backdrop_path || null,
                    overview: raw.overview || ''
                }))
                // Без даты — анонсы: в конец, остальные по порядку выхода
                .sort((a, b) => (a.release_date || '9999').localeCompare(b.release_date || '9999'));
            const name = (data && data.name) || '';
            collectionPartsCache.set(id, { ts: Date.now(), name, items });
            res.json({ success: true, id, name, cached: false, items });
        } catch (error) {
            console.error(`❌ Ошибка TMDB прокси (коллекция ${id}):`, error.message);
            if (cached) {
                return res.json({ success: true, id, name: cached.name, cached: true, stale: true, items: cached.items });
            }
            res.status(502).json({ success: false, error: 'Ошибка при запросе к TMDB', details: error.message });
        }
    }));

    /**
     * Подборка TMDB по ключу из TMDB_COLLECTION_PRESETS: { items, cached, stale }.
     * Нужна и маршруту ниже, и карточкам Smart Hub (routes/smarthub.js — через
     * ctx.tmdbCollection), поэтому вынесена из обработчика. Не вышло и кэша
     * нет — бросает ошибку.
     */
    async function loadCollection(preset, pageNum) {
        const cfg = TMDB_COLLECTION_PRESETS[preset];
        if (!cfg) throw new Error(`нет подборки ${preset}`);
        const cacheKey = `${preset}:${pageNum}`;

        const cached = collectionCache.get(cacheKey);
        if (cached && Date.now() - cached.ts < HOME_COLLECTION_TTL_MS) {
            return { items: cached.items, cached: true, age: Date.now() - cached.ts };
        }

        let url = `${cfg.path}?language=ru-RU&page=${pageNum}`;
        if (cfg.query) url += `&${cfg.query}`;
        // У зеркал свой HTTP-кэш. Новый ключ раз в сутки UTC не даёт
        // дневному обновлению подборки перечитать старый ответ зеркала.
        if (preset === 'trending_week') url += `&_ts_day=${Math.floor(Date.now() / HOME_COLLECTION_TTL_MS)}`;

        try {
            console.log(`🔍 Прокси запрос к TMDB (подборка ${preset}): ${url}`);
            const response = await apiProxy.tmdbGet(url);
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            const data = await response.json();
            const results = Array.isArray(data && data.results) ? data.results : [];

            const items = [];
            for (const raw of results) {
                if (!raw || !raw.poster_path) continue;           // без постера карточка пустая
                if (raw.media_type === 'person') continue;        // trending/all отдаёт и людей
                const mediaType = cfg.mediaType || raw.media_type || 'movie';
                items.push({
                    id: raw.id,
                    media_type: mediaType,
                    title: raw.title || raw.name || '',
                    poster_path: raw.poster_path,
                    vote_average: typeof raw.vote_average === 'number' ? raw.vote_average : null,
                    release_date: raw.release_date || raw.first_air_date || null,
                    // Поля баннера главной: без них home.js пришлось бы на каждое
                    // перемещение фокуса дёргать /api/tmdb/details
                    backdrop_path: raw.backdrop_path || null,
                    overview: raw.overview || '',
                    genre_ids: Array.isArray(raw.genre_ids) ? raw.genre_ids.slice(0, 4) : []
                });
                if (items.length >= COLLECTION_ITEMS_LIMIT) break;
            }

            await attachLogos(items);
            collectionCache.set(cacheKey, { ts: Date.now(), items });
            return { items, cached: false, age: 0 };
        } catch (error) {
            console.error(`❌ Ошибка TMDB прокси (подборка ${preset}):`, error.message);
            // Просроченный кэш лучше пустого ряда
            if (cached) return { items: cached.items, cached: true, stale: true, age: Date.now() - cached.ts };
            throw error;
        }
    }
    ctx.tmdbCollection = loadCollection;

    /**
     * Подборка TMDB discover: { items, totalPages, cached }. Кэш — сутки; его
     * же наполняет ежедневная сборка «Студий» (services/studios.js), так что и
     * прежнее расширение получает ответы сразу. Ошибка — исключение, если нет
     * даже просроченного кэша.
     */
    async function loadDiscover(type, params, pageNum) {
        const filters = [];
        Object.keys(params).sort().forEach((k) => {
            if (params[k] !== undefined) filters.push(k + '=' + encodeURIComponent(params[k]));
        });
        const cacheKey = type + '?' + filters.join('&') + '#' + pageNum;
        const cached = discoverCache.get(cacheKey);
        if (cached && Date.now() - cached.ts < DISCOVER_CACHE_TTL_MS) {
            return { cached: true, items: cached.items, totalPages: cached.totalPages };
        }

        let url = `discover/${type}?language=ru-RU&page=${pageNum}`;
        if (filters.length) url += '&' + filters.join('&');
        try {
            const response = await apiProxy.tmdbGet(url);
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            const data = await response.json();
            const results = Array.isArray(data && data.results) ? data.results : [];
            const items = [];
            for (const raw of results) {
                if (!raw || !raw.poster_path) continue;
                items.push({
                    id: raw.id,
                    media_type: type,
                    title: raw.title || raw.name || '',
                    poster_path: raw.poster_path,
                    vote_average: typeof raw.vote_average === 'number' ? raw.vote_average : null,
                    release_date: raw.release_date || raw.first_air_date || null,
                    backdrop_path: raw.backdrop_path || null,
                    overview: raw.overview || '',
                    genre_ids: Array.isArray(raw.genre_ids) ? raw.genre_ids.slice(0, 4) : []
                });
            }
            const totalPages = Math.min(500, parseInt(data && data.total_pages, 10) || 1);
            discoverCache.set(cacheKey, { ts: Date.now(), items, totalPages });
            return { cached: false, items, totalPages };
        } catch (error) {
            console.error(`❌ Ошибка TMDB прокси (discover ${type}):`, error.message);
            // Просроченный кэш лучше пустой сетки
            if (cached) return { cached: true, stale: true, items: cached.items, totalPages: cached.totalPages };
            throw error;
        }
    }
    ctx.tmdbDiscover = loadDiscover;

    // GET /api/tmdb/discover?type=tv&with_networks=213&sort_by=popularity.desc&page=1
    // Подборки TMDB discover для расширений (TS.tmdb.discover в extensions.js).
    // Путь — discover/<type>, фильтры — только из белого списка
    // tmdbDiscoverSchema. Ответ — та же проекция, что у /tmdb/collection, без
    // логотипов (сетке они не нужны), и totalPages для догрузки.
    router.get('/tmdb/discover', validate(tmdbDiscoverSchema, 'query'), asyncHandler(async (req, res) => {
        const { type, page, ...params } = req.validated;
        const pageNum = page ? Math.max(1, Math.min(500, parseInt(page, 10) || 1)) : 1;
        try {
            res.json(Object.assign({ success: true }, await loadDiscover(type, params, pageNum)));
        } catch (error) {
            res.status(502).json({ success: false, error: 'Ошибка при запросе к TMDB', details: error.message });
        }
    }));

    // GET /api/tmdb/collection?preset=trending_week&page=1
    // Ряды главной страницы. Отдаём урезанную проекцию: телевизору нужны только
    // поля для карточки ряда и баннера, а полный ответ TMDB весит в разы больше.
    router.get('/tmdb/collection', validate(tmdbCollectionSchema, 'query'), asyncHandler(async (req, res) => {
        const { preset, page } = req.validated;
        const pageNum = page ? parseInt(page, 10) || 1 : 1;
        try {
            const r = await loadCollection(preset, pageNum);
            const out = { success: true, preset, cached: r.cached, age: r.age, items: r.items };
            if (r.stale) out.stale = true;
            res.json(out);
        } catch (error) {
            res.status(502).json({ success: false, error: 'Ошибка при запросе к TMDB', details: error.message });
        }
    }));

    return router;
}

module.exports = { createTmdbRoutes };