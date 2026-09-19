// Ставит req.clientId через clients-сервис.
//
// Статика клиента (скрипты, стили, шрифты, картинки) clientId не использует,
// а на каждый такой запрос шли md5 и обращение к реестру клиентов (при промахе —
// к БД). HLS-запросы (/hls/...) и API обрабатываются как прежде: по clientId
// считается трафик сегментов.
const STATIC_ASSET_RE = /\.(?:js|mjs|css|map|png|jpe?g|gif|webp|svg|ico|woff2?|ttf|eot|html)$/i;

module.exports = function createClientIdMiddleware(ctx) {
    return (req, res, next) => {
        if (req.method === 'GET' && STATIC_ASSET_RE.test(req.path)
            && !req.path.startsWith('/api/') && !req.path.startsWith('/hls/')) {
            return next();
        }
        req.clientId = ctx.services.clients.getClientId(req);
        next();
    };
};
