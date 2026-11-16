/**
 * Карточки Smart Hub Preview для Samsung Tizen: чей телевизор.
 *
 * Smart Hub сам раз в ~10 минут скачивает JSON карточек по адресу из
 * config.xml приложения TorrStream-Tizen (use.preview = endpoint_URL, как у
 * VoKino) и о себе сообщает только язык, страну и версию приложения — ни
 * clientId, ни cookie. Способ с личными карточками от приложения (bg_service,
 * webapis.preview) на части телевизоров недоступен: на Tizen 5.5 (Q70T) нет ни
 * веб-служб, ни webapis.preview.
 *
 * Поэтому опознаём по внешнему IP: пока TorrStream открыт на телевизоре,
 * фронтенд (js/tizen-preview.js) отмечается POST /api/smarthub/register, и мы
 * помним «IP → clientId учётки». Smart Hub ходит с того же телевизора, значит
 * с того же IP. Два телевизора с разными учётками за одним роутером получают
 * историю того, кто отмечался последним.
 *
 * Хранится в meta (ключ smarthub_ips), пишется не чаще раза в минуту.
 */

const META_KEY = 'smarthub_ips';
// Телевизор, где TorrStream не открывали два месяца, забываем
const TTL_MS = 60 * 24 * 60 * 60 * 1000;
const MAX_ENTRIES = 20000;
const SAVE_DELAY_MS = 60 * 1000;

function createSmartHubService(ctx) {
    const { repos } = ctx;
    let map = new Map();   // ip -> { c: clientId, t: время отметки }
    // ip -> { t, ua, n }: когда Smart Hub последний раз забирал карточки с
    // этого IP. Только в памяти — для строки «Smart Hub» в «Об устройстве»
    const fetches = new Map();
    let saveTimer = null;

    try {
        const raw = repos.meta.get(META_KEY);
        const obj = raw ? JSON.parse(raw) : null;
        const now = Date.now();
        if (obj && typeof obj === 'object') {
            Object.keys(obj).forEach((ip) => {
                const e = obj[ip];
                if (e && e.c && now - (e.t || 0) < TTL_MS) map.set(ip, { c: String(e.c), t: e.t });
            });
        }
    } catch (e) {
        console.warn('⚠️ Smart Hub: не прочитал список телевизоров:', e.message);
    }

    function save() {
        saveTimer = null;
        const obj = {};
        map.forEach((v, k) => { obj[k] = v; });
        try { repos.meta.set(META_KEY, JSON.stringify(obj)); } catch (e) {
            console.warn('⚠️ Smart Hub: не сохранил список телевизоров:', e.message);
        }
    }

    function scheduleSave() {
        if (!saveTimer) {
            saveTimer = setTimeout(save, SAVE_DELAY_MS);
            if (saveTimer.unref) saveTimer.unref();
        }
    }

    function prune() {
        const now = Date.now();
        map.forEach((v, k) => { if (now - v.t >= TTL_MS) map.delete(k); });
        // Map хранит порядок вставки, а register вставляет заново — первые самые старые
        while (map.size > MAX_ENTRIES) map.delete(map.keys().next().value);
    }

    /** Телевизор с этим IP открыл TorrStream под clientId. */
    function register(ip, clientId) {
        if (!ip || !clientId) return;
        const prev = map.get(ip);
        map.delete(ip);
        map.set(ip, { c: String(clientId), t: Date.now() });
        if (!prev || prev.c !== String(clientId)) console.log(`📺 Smart Hub: ${ip} → ${clientId}`);
        if (map.size > MAX_ENTRIES) prune();
        scheduleSave();
    }

    /** clientId учётки, открывавшей TorrStream с этого IP, или null. */
    function clientFor(ip) {
        const e = ip && map.get(ip);
        if (!e) return null;
        if (Date.now() - e.t >= TTL_MS) { map.delete(ip); return null; }
        return e.c;
    }

    /** Smart Hub с этого IP забрал карточки (n — сколько) */
    function noteFetch(ip, ua, n) {
        if (!ip) return;
        fetches.delete(ip);
        fetches.set(ip, { t: Date.now(), ua: String(ua || '').slice(0, 200), n: n || 0 });
        while (fetches.size > MAX_ENTRIES) fetches.delete(fetches.keys().next().value);
    }

    function lastFetch(ip) {
        return (ip && fetches.get(ip)) || null;
    }

    function stop() {
        if (saveTimer) { clearTimeout(saveTimer); save(); }
    }

    return { register, clientFor, noteFetch, lastFetch, stop, size: () => map.size };
}

module.exports = { createSmartHubService };
