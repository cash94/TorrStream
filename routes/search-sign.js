const crypto = require('crypto');
const { Router } = require('express');
const { clientAddress } = require('../lib/net-address.js');

/**
 * Подпись поискового запроса к jac.red.
 *
 * jac.red пускает не всех клиентов, и ему нужен признак, по которому запрос
 * TorrStream не спутать с чужим. Голый заголовок или User-Agent скопировал бы
 * кто угодно, поэтому клиент шлёт подпись: HMAC-SHA256 от метки времени и
 * строки поиска. Ключ живёт только здесь, на сервере: весь клиентский JS
 * открыто лежит на зеркале. Клиент берёт подпись перед каждым поиском
 * (torrents.js: signJacredSearchUrl) и дописывает её к адресу параметром ts.
 *
 *   GET /api/search-sign?q=<строка Query>  → { success, token }
 *   token = "1.<unix-секунды>.<hex>"
 *   hex   = HMAC-SHA256(ключ, "v1\n" + t + "\n" + q)
 *
 * Параметр, а не свой заголовок: заголовок заставляет браузер слать перед
 * каждым поиском предварительный запрос CORS (OPTIONS), а jac.red считает его
 * в лимит частоты — GET сразу следом получал 429 без заголовков CORS, и поиск
 * падал. С параметром запрос один.
 *
 * jac.red считает то же по полученному параметру Query (после декодирования)
 * и принимает метку не старше нескольких минут. Подпись привязана к строке
 * поиска, поэтому с другим запросом её не повторить.
 *
 * Маршрут стоит за access.gate: на сервере с паролем подпись получит только
 * вошедший клиент. Чтобы открытый сервер не стал раздатчиком подписей для
 * всех, число подписей с одного адреса ограничено.
 */
// Ключ хранится двумя частями и собирается при запуске: в сборках для Linux и
// macOS исходник лежит открытым текстом, а код Android-сервера — в публичном
// репозитории, и цельную строку ключа нашёл бы поиск по строкам бинарника.
// От того, кто будет читать код, это не спасает — только от поиска.
const SIGN_KEY = (function () {
    const a = Buffer.from('ChzuYJe4DCp2B4EN7n5O/eCMp9pvq1ZTmUWrTsxxfH8=', 'base64');
    const b = [30, 191, 17, 98, 35, 171, 150, 84, 219, 125, 168, 149, 140, 50, 79, 86,
        71, 205, 124, 239, 175, 178, 181, 30, 147, 92, 132, 27, 41, 154, 156, 61];
    return Buffer.from(b.map((v, i) => v ^ a[i]));
})();
const SIGN_MAX_QUERY = 500;
const RATE_WINDOW_MS = 60 * 1000;
const RATE_MAX = 60;

function signSearch(q, t) {
    return crypto.createHmac('sha256', SIGN_KEY).update('v1\n' + t + '\n' + q, 'utf8').digest('hex');
}

function createSearchSignRoutes() {
    const router = Router();
    const hits = new Map();   // ip → { start, count }

    // Окна старше минуты выбрасываем раз в минуту, чтобы карта не росла
    const sweep = setInterval(() => {
        const now = Date.now();
        for (const [ip, h] of hits) if (now - h.start > RATE_WINDOW_MS) hits.delete(ip);
    }, RATE_WINDOW_MS);
    if (sweep.unref) sweep.unref();

    router.get('/search-sign', (req, res) => {
        const q = typeof req.query.q === 'string' ? req.query.q : '';
        if (!q || q.length > SIGN_MAX_QUERY) return res.status(400).json({ success: false });

        const ip = clientAddress(req).ip || '';
        const now = Date.now();
        let h = hits.get(ip);
        if (!h || now - h.start > RATE_WINDOW_MS) { h = { start: now, count: 0 }; hits.set(ip, h); }
        if (++h.count > RATE_MAX) return res.status(429).json({ success: false });

        const t = Math.floor(now / 1000);
        res.set('Cache-Control', 'no-store');
        res.json({ success: true, token: '1.' + t + '.' + signSearch(q, t) });
    });

    return router;
}

module.exports = { createSearchSignRoutes, signSearch };
