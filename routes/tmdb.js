const { Router } = require('express');
const { tmdbSearchSchema, tmdbIdSchema, tmdbSeasonSchema, validate } = require('../lib/validation');
const asyncHandler = require('../lib/async-handler.js');

function createTmdbRoutes(ctx) {
    const router = Router();
    const tmdb = ctx.services.tmdb;
    const fs = require('fs');
    const path = require('path');
    const { TMDB_DETAIL_CACHE_DIR } = ctx.config;

    // GET /api/tmdb/search
    router.get('/tmdb/search', validate(tmdbSearchSchema, 'query'), asyncHandler(async (req, res) => {
        const { query, year, type } = req.validated;
        const protocol = req.protocol || (req.headers['x-forwarded-proto'] || 'http').split(',')[0];
        const endpoint = type === 'tv' ? 'tv' : 'movie';
        let url = `${protocol}://tsapi.hnar.online/search/${endpoint}?api_key=${tmdb.TMDB_API_KEY}&query=${encodeURIComponent(query)}&language=ru-RU`;
        if (year) {
            url += type === 'tv' ? `&first_air_date_year=${year}` : `&year=${year}`;
        }
        console.log(`🔍 Прокси запрос к TMDB (${type}): ${url}`);
        const response = await fetch(url);
        const data = await response.json();
        res.json(data);
    }));

    // GET /api/tmdb/details
    router.get('/tmdb/details', validate(tmdbIdSchema, 'query'), asyncHandler(async (req, res) => {
        const { id, type } = req.validated;
        const protocol = req.protocol || (req.headers['x-forwarded-proto'] || 'http').split(',')[0];
        const cachedData = tmdb.getFromCacheDetail(type, id);
        if (cachedData) {
            console.log(`📦 Возвращаем детали из кэша TMDB: ${type}/${id}`);
            return res.json(cachedData);
        }
        try {
            const endpoint = type === 'tv' ? 'tv' : 'movie';
            const url = `${protocol}://tsapi.hnar.online/${endpoint}/${id}?api_key=${tmdb.TMDB_API_KEY}&language=ru-RU&append_to_response=credits,videos,images,similar,recommendations`;
            console.log(`🔍 Прокси запрос к TMDB (детали ${type}): ${url}`);
            const response = await fetch(url);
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
                const key = `${type}_${id}`;
                ctx.tmdbDetailCache.set(key, enrichedData);
                if (!fs.existsSync(TMDB_DETAIL_CACHE_DIR)) {
                    fs.mkdirSync(TMDB_DETAIL_CACHE_DIR, { recursive: true });
                }
                const cacheFilePath = path.join(TMDB_DETAIL_CACHE_DIR, `${type}_${id}.json`);
                fs.writeFileSync(cacheFilePath, JSON.stringify(enrichedData, null, 2), 'utf8');
                console.log(`💾 Сохранено в кэш деталей (RAM + диск): ${cacheFilePath}`);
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
        const protocol = req.protocol || (req.headers['x-forwarded-proto'] || 'http').split(',')[0];
        const cachedData = tmdb.getFromCache(type, id);
        if (cachedData) {
            console.log(`📦 Возвращаем из кэша TMDB: ${type}/${id}`);
            return res.json(cachedData);
        }
        try {
            const endpoint = type === 'tv' ? 'tv' : 'movie';
            const url = `${protocol}://tsapi.hnar.online/${endpoint}/${id}?api_key=${tmdb.TMDB_API_KEY}&language=ru-RU`;
            console.log(`🔍 Прокси запрос к TMDB (item ${type}): ${url}`);
            const response = await fetch(url);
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

        const protocol = req.protocol || (req.headers['x-forwarded-proto'] || 'http').split(',')[0];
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
                const url = `${protocol}://tsapi.hnar.online/${endpoint}/${id}?api_key=${tmdb.TMDB_API_KEY}&language=ru-RU`;
                const response = await fetch(url);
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
        const protocol = req.protocol || (req.headers['x-forwarded-proto'] || 'http').split(',')[0];
        try {
            const url = `${protocol}://tsapi.hnar.online/tv/${id}/season/${seasonNumber}?api_key=${tmdb.TMDB_API_KEY}&language=ru-RU`;
            console.log(`🔍 Прокси запрос к TMDB (сезон ${seasonNumber}): ${url}`);
            const response = await fetch(url);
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
        const protocol = req.protocol || (req.headers['x-forwarded-proto'] || 'http').split(',')[0];
        try {
            const url = `${protocol}://tsapi.hnar.online/tv/${id}?api_key=${tmdb.TMDB_API_KEY}&language=ru-RU`;
            console.log(`🔍 Прокси запрос к TMDB (все сезоны): ${url}`);
            const response = await fetch(url);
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

    return router;
}

module.exports = { createTmdbRoutes };
