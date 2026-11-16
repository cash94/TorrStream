const { Router } = require('express');
const asyncHandler = require('../lib/async-handler.js');
const { _internals: { clientAddress } } = require('../services/access.js');

/**
 * Карточки Smart Hub Preview для Samsung Tizen (services/smarthub.js — почему так).
 *
 * GET  /api/smarthub/preview  — JSON для Smart Hub (адрес в config.xml
 *                               TorrStream-Tizen). Открыт без входа: Smart Hub
 *                               ни cookie, ни токена не пришлёт.
 * POST /api/smarthub/register — фронтенд на телевизоре: «этот IP — мой».
 *
 * Слева «Продолжить просмотр» (история учётки этого IP), справа «В тренде на
 * этой неделе». Карточка открывается в приложении событием appcontrol с
 * PAYLOAD = action_data — формат тот же, что читает js/tizen-preview.js.
 */

// Samsung: не больше 40 карточек на приложение
const MAX_TILES = 40;
const HISTORY_MAX = 15;
// Формат — точь-в-точь как у VoKino (api.vokino.pro/samsung/recommended),
// который на Tizen 5.5 (Q70T) работает: постеры с image_ratio «4by3» (с
// «2by3» на том же ТВ карточки не появились), без expires и position —
// порядок колонок задаёт порядок sections
const IMG_RATIO = '4by3';
const IMG_SIZE = 'w342';

function createSmartHubRoutes(ctx) {
    const router = Router();
    const smarthub = ctx.services.smarthub;

    function imageHost() {
        let list = [];
        try { list = ctx.services.apiProxy.clientConfig().tmdbImages || []; } catch (e) { }
        // Своё зеркало первым в apiproxy.json; запасного у Smart Hub нет —
        // на битую картинку он карточку просто не покажет
        return list[0] || 'image.tmdb.org';
    }

    /** Постер по пути TMDB или по старому полному адресу. Только http(s). */
    function posterUrl(value) {
        if (!value || typeof value !== 'string') return '';
        const v = value.trim();
        let path = null;
        if (/^https?:\/\//i.test(v)) {
            const m = v.match(/\/t\/p\/[^/]+(\/[^?#]+)(?:[?#].*)?$/i);
            if (!m) return v;       // не TMDB — какой есть
            path = m[1];
        } else {
            path = v.charAt(0) === '/' ? v : '/' + v;
        }
        if (!/^\/[A-Za-z0-9._-]+$/.test(path)) return '';
        return `http://${imageHost()}/t/p/${IMG_SIZE}${path}`;
    }

    function tile(section, id, mediaType, title, poster, subtitle) {
        const img = posterUrl(poster);
        if (!img || !title || id == null) return null;
        const data = { s: section, id: String(id), media_type: mediaType === 'tv' ? 'tv' : 'movie', title: String(title) };
        if (poster && !/^https?:/i.test(poster)) data.poster = poster;
        const t = {
            title: String(title),
            image_ratio: IMG_RATIO,
            image_url: img,
            // У каждой карточки свой: ключ ряда отличает один и тот же фильм
            // в истории и в трендах
            action_data: JSON.stringify(data),
            is_playable: false
        };
        if (subtitle) t.subtitle = subtitle;
        return t;
    }

    function typeLabel(mediaType) { return mediaType === 'tv' ? 'Сериал' : 'Фильм'; }

    function historyTiles(clientId) {
        if (!clientId) return [];
        const items = (ctx.services.history.getClientHistory(clientId).history) || [];
        const timecodes = ctx.services.timecodes;
        const out = [];
        for (const it of items) {
            if (out.length >= HISTORY_MAX) break;
            if (!it || !it.tmdbId) continue;
            let sub = typeLabel(it.mediaType);
            const r = timecodes ? timecodes.getResume(clientId, it.mediaType, it.tmdbId) : null;
            if (r && r.season && r.episode) sub = `Сезон ${r.season} · Серия ${r.episode}`;
            else if (r && r.duration > 0 && r.timecode > 0) {
                sub += ` · просмотрено ${Math.min(99, Math.round(r.timecode / r.duration * 100))}%`;
            }
            const t = tile('history', it.tmdbId, it.mediaType, it.title, it.posterPath, sub);
            if (t) out.push(t);
        }
        return out;
    }

    async function trendingTiles(limit) {
        if (limit <= 0 || typeof ctx.tmdbCollection !== 'function') return [];
        let items = [];
        try {
            items = (await ctx.tmdbCollection('trending_week', 1)).items || [];
        } catch (e) {
            console.warn('⚠️ Smart Hub: тренды не загрузились:', e.message);
        }
        const out = [];
        for (const it of items) {
            if (out.length >= limit) break;
            if (!it) continue;
            const year = String(it.release_date || '').slice(0, 4);
            const t = tile('trending_week', it.id, it.media_type, it.title, it.poster_path,
                typeLabel(it.media_type) + (/^\d{4}$/.test(year) ? ' · ' + year : ''));
            if (t) out.push(t);
        }
        return out;
    }

    router.get('/smarthub/preview', asyncHandler(async (req, res) => {
        const { ip } = clientAddress(req);
        const clientId = smarthub.clientFor(ip);
        const history = historyTiles(clientId);
        const trending = await trendingTiles(MAX_TILES - history.length);

        const sections = [];
        if (history.length) sections.push({ title: 'Продолжить просмотр', tiles: history });
        if (trending.length) sections.push({ title: 'В тренде на этой неделе', tiles: trending });
        smarthub.noteFetch(ip, req.headers['user-agent'], history.length + trending.length);

        console.log(`📺 Smart Hub: карточки для ${ip}${clientId ? ` (${clientId})` : ''}: ` +
            `история ${history.length}, тренды ${trending.length} · ${req.headers['user-agent'] || '-'}`);

        res.set('Cache-Control', 'no-cache');
        res.json({ sections });
    }));

    router.post('/smarthub/register', (req, res) => {
        const { ip } = clientAddress(req);
        smarthub.register(ip, req.clientId);
        // Забирал ли Smart Hub карточки с этого IP — видно в «Об устройстве»
        const f = smarthub.lastFetch(ip);
        res.json({ success: true, ip, fetchedAt: f ? f.t : null, fetchedTiles: f ? f.n : 0 });
    });

    return router;
}

module.exports = { createSmartHubRoutes };
