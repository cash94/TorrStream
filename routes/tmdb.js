const { Router } = require('express');
const { tmdbSearchSchema, tmdbIdSchema, tmdbSeasonSchema, tmdbPersonSchema, tmdbCollectionSchema, validate } = require('../lib/validation');
const asyncHandler = require('../lib/async-handler.js');
const { LRUCache } = require('../lib/lru-cache.js');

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
// Ограничен по размеру: ключ включает номер страницы из запроса
const collectionCache = new LRUCache(200);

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
        const cachedPayload = tmdb.getDetailPayload(type, id);
        if (cachedPayload) {
            return res.type('json').send(cachedPayload);
        }
        try {
            const endpoint = type === 'tv' ? 'tv' : 'movie';
            const url = `${endpoint}/${id}?language=ru-RU&append_to_response=credits,videos,images,similar,recommendations`;
            console.log(`🔍 Прокси запрос к TMDB (детали ${type}): ${url}`);
            const response = await apiProxy.tmdbGet(url);
            if (!response.ok) {
                if (response.status === 404) return res.status(404).json({ error: 'Контент не найден' });
                throw new Error(`HTTP ${response.status}`);
            }
            const data = await response.json();
            const enrichedData = {
                ...data,
                type: type,
                title: type === 'tv' ? data.name : data.title,
                original_title: type === 'tv' ? data.original_name : data.original_title,
                release_date: type === 'tv' ? data.first_air_date : data.release_date,
                seasons: type === 'tv' ? data.seasons?.map(season => ({
                    id: season.id, season_number: season.season_number,
                    episode_count: season.episode_count, air_date: season.air_date,
                    poster_path: season.poster_path, name: season.name, overview: season.overview
                })) : undefined,
                cast: data.credits?.cast?.slice(0, 20).map(person => ({
                    id: person.id, name: person.name, character: person.character,
                    profile_path: person.profile_path, order: person.order
                })),
                crew: {
                    directors: data.credits?.crew?.filter(p => p.job === 'Director').map(p => ({
                        id: p.id, name: p.name, profile_path: p.profile_path
                    })),
                    writers: data.credits?.crew?.filter(p => p.job === 'Writer' || p.job === 'Screenplay').map(p => ({
                        id: p.id, name: p.name, job: p.job, profile_path: p.profile_path
                    }))
                },
                videos: data.videos?.results?.filter(v => v.site === 'YouTube').map(v => ({
                    key: v.key, name: v.name, type: v.type, official: v.official
                })),
                images: {
                    posters: data.images?.posters?.slice(0, 10).map(img => ({
                        file_path: img.file_path, width: img.width, height: img.height, iso_639_1: img.iso_639_1
                    })),
                    backdrops: data.images?.backdrops?.slice(0, 10).map(img => ({
                        file_path: img.file_path, width: img.width, height: img.height
                    }))
                },
                similar: data.similar?.results?.slice(0, 12).map(item => ({
                    id: item.id, title: type === 'tv' ? item.name : item.title,
                    poster_path: item.poster_path,
                    release_date: type === 'tv' ? item.first_air_date : item.release_date,
                    vote_average: item.vote_average
                })),
                recommendations: data.recommendations?.results?.slice(0, 12).map(item => ({
                    id: item.id, title: type === 'tv' ? item.name : item.title,
                    poster_path: item.poster_path,
                    release_date: type === 'tv' ? item.first_air_date : item.release_date,
                    vote_average: item.vote_average
                }))
            };
            // Сохраняем в кэш
            try {
                tmdb.saveDetailToCache(type, id, enrichedData);
            } catch (cacheError) {
                console.error('⚠️ Ошибка при сохранении в кэш:', cacheError.message);
            }
            res.json(enrichedData);
        } catch (error) {
            console.error('❌ Ошибка TMDB прокси (details):', error);
            res.status(500).json({ error: 'Ошибка при запросе к TMDB', details: error.message });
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

        const cached = personCreditsCache.get(id);
        if (cached && Date.now() - cached.ts < COLLECTION_CACHE_TTL_MS) {
            return res.json({ success: true, personId: id, cached: true, items: cached.items });
        }

        const url = `person/${id}/combined_credits` +
            `?language=ru-RU`;

        try {
            console.log(`🔍 Прокси запрос к TMDB (фильмография ${id}): ${url}`);
            const response = await apiProxy.tmdbGet(url);
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            const data = await response.json();
            const cast = Array.isArray(data && data.cast) ? data.cast : [];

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

            personCreditsCache.set(id, { ts: Date.now(), items: top });
            res.json({ success: true, personId: id, cached: false, items: top });
        } catch (error) {
            console.error(`❌ Ошибка TMDB прокси (фильмография ${id}):`, error.message);
            // Просроченный кэш лучше пустой сетки
            if (cached) {
                return res.json({ success: true, personId: id, cached: true, stale: true, items: cached.items });
            }
            res.status(502).json({ success: false, error: 'Ошибка при запросе к TMDB', details: error.message });
        }
    }));

    // GET /api/tmdb/collection?preset=trending_week&page=1
    // Ряды главной страницы. Отдаём урезанную проекцию: телевизору нужны только
    // поля для карточки ряда и баннера, а полный ответ TMDB весит в разы больше.
    router.get('/tmdb/collection', validate(tmdbCollectionSchema, 'query'), asyncHandler(async (req, res) => {
        const { preset, page } = req.validated;
        const cfg = TMDB_COLLECTION_PRESETS[preset];
        const pageNum = page ? parseInt(page, 10) || 1 : 1;
        const cacheKey = `${preset}:${pageNum}`;

        const cached = collectionCache.get(cacheKey);
        if (cached && Date.now() - cached.ts < COLLECTION_CACHE_TTL_MS) {
            return res.json({ success: true, preset, cached: true, items: cached.items });
        }

        let url = `${cfg.path}?language=ru-RU&page=${pageNum}`;
        if (cfg.query) url += `&${cfg.query}`;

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

            collectionCache.set(cacheKey, { ts: Date.now(), items });
            res.json({ success: true, preset, cached: false, items });
        } catch (error) {
            console.error(`❌ Ошибка TMDB прокси (подборка ${preset}):`, error.message);
            // Просроченный кэш лучше пустого ряда
            if (cached) {
                return res.json({ success: true, preset, cached: true, stale: true, items: cached.items });
            }
            res.status(502).json({ success: false, error: 'Ошибка при запросе к TMDB', details: error.message });
        }
    }));

    return router;
}

module.exports = { createTmdbRoutes };