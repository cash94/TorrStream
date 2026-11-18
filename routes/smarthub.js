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
 * Первым на экране «Продолжить просмотр» (история учётки этого IP), за ним «В
 * тренде на этой неделе»; в массиве sections они идут наоборот — см. ниже.
 * Карточка открывается в приложении событием appcontrol с
 * PAYLOAD = action_data — формат тот же, что читает js/tizen-preview.js.
 */

// Samsung: не больше 40 карточек на приложение
const MAX_TILES = 40;
const HISTORY_MAX = 15;
// Формат — как у VoKino (api.vokino.pro/samsung/recommended), который на
// Tizen 5.5 (Q70T) работает: постеры с image_ratio «4by3», без expires и
// position — порядок колонок задаёт порядок sections
const IMG_RATIO = '4by3';
const IMG_SIZE = 'w342';

// Smart Hub на Tizen 5.5 не показывает плитку, если картинка пришла в WebP, а
// когда WebP у всех — не показывает Preview вовсе (проверено на Q70T). Своё
// зеркало (tsimg) и часть других отдают WebP всем, кто не попросил JPEG явно,
// а заголовок Accept у Smart Hub не выбрать. Поэтому для Smart Hub — зеркала,
// которые отдают JPEG всегда; какое из них живо и всё ещё JPEG — проверяем
// запросом, как у Smart Hub (Accept: */*).
const JPEG_IMAGE_HOSTS = ['nl.imagetmdb.com', 'mocha.stull.xyz', 'image.tmdb.org'];
const PROBE_SIZE = 'w92';
const PROBE_TIMEOUT_MS = 5000;
const PROBE_OK_MS = 60 * 60 * 1000;     // нашли — перепроверяем через час
const PROBE_FAIL_MS = 10 * 60 * 1000;   // не нашли ни одного — через 10 минут

function createSmartHubRoutes(ctx) {
    const router = Router();
    const smarthub = ctx.services.smarthub;

    // Зеркало картинок для Smart Hub (см. JPEG_IMAGE_HOSTS)
    let jpegHost = JPEG_IMAGE_HOSTS[0];
    let jpegCheckedAt = 0;
    let jpegCheckOk = false;
    let jpegChecking = null;

    async function servesJpeg(host, path) {
        try {
            const r = await fetch(`http://${host}/t/p/${PROBE_SIZE}${path}`, {
                headers: { Accept: '*/*' },
                signal: AbortSignal.timeout(PROBE_TIMEOUT_MS)
            });
            const type = String(r.headers.get('content-type') || '').toLowerCase();
            try { await r.arrayBuffer(); } catch (e) { }
            return r.ok && (type.indexOf('image/jpeg') === 0 || type.indexOf('image/png') === 0);
        } catch (e) {
            return false;
        }
    }

    /** Выбрать зеркало, которое отдаёт этот постер в JPEG (не чаще раза в час). */
    function ensureJpegHost(samplePath) {
        if (!samplePath) return Promise.resolve();
        const age = Date.now() - jpegCheckedAt;
        if (age < (jpegCheckOk ? PROBE_OK_MS : PROBE_FAIL_MS)) return Promise.resolve();
        if (!jpegChecking) {
            jpegChecking = (async () => {
                let found = null;
                for (const host of JPEG_IMAGE_HOSTS) {
                    if (await servesJpeg(host, samplePath)) { found = host; break; }
                }
                if (found && found !== jpegHost) console.log(`📺 Smart Hub: картинки JPEG с ${found}`);
                if (!found) console.warn('⚠️ Smart Hub: ни одно зеркало не отдало JPEG, оставляю ' + jpegHost);
                if (found) jpegHost = found;
                jpegCheckOk = !!found;
                jpegCheckedAt = Date.now();
            })().finally(() => { jpegChecking = null; });
        }
        return jpegChecking;
    }

    /** Путь постера TMDB («/abc.jpg») или null */
    function tmdbPath(value) {
        if (!value || typeof value !== 'string') return null;
        const v = value.trim();
        let path;
        if (/^https?:\/\//i.test(v)) {
            const m = v.match(/\/t\/p\/[^/]+(\/[^?#]+)(?:[?#].*)?$/i);
            if (!m) return null;
            path = m[1];
        } else {
            path = v.charAt(0) === '/' ? v : '/' + v;
        }
        return /^\/[A-Za-z0-9._-]+$/.test(path) ? path : null;
    }

    /** Постер по пути TMDB или по старому полному адресу. Только http(s). */
    function posterUrl(value) {
        if (!value || typeof value !== 'string') return '';
        const path = tmdbPath(value);
        if (path) return `http://${jpegHost}/t/p/${IMG_SIZE}${path}`;
        // Не TMDB — какой есть (формат не проверяем)
        return /^https?:\/\//i.test(value.trim()) ? value.trim() : '';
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

    async function trendingItems() {
        if (typeof ctx.tmdbCollection !== 'function') return [];
        try {
            return (await ctx.tmdbCollection('trending_week', 1)).items || [];
        } catch (e) {
            console.warn('⚠️ Smart Hub: тренды не загрузились:', e.message);
            return [];
        }
    }

    function trendingTiles(items, limit) {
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
        const items = await trendingItems();
        // Зеркало с JPEG проверяем на настоящем постере из трендов
        const sample = items.map((it) => it && tmdbPath(it.poster_path)).filter(Boolean)[0];
        await ensureJpegHost(sample);
        const history = historyTiles(clientId);
        const trending = trendingTiles(items, MAX_TILES - history.length);

        // Smart Hub выводит секции в обратном порядке: последняя в массиве
        // оказывается первой на экране. Поэтому «Продолжить просмотр», которое
        // должно идти первым, кладём в конец (на телевизоре было наоборот)
        const sections = [];
        if (trending.length) sections.push({ title: 'В тренде на этой неделе', tiles: trending });
        if (history.length) sections.push({ title: 'Продолжить просмотр', tiles: history });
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
