// Ставит req.clientId на каждый запрос через clients-сервис
module.exports = function createClientIdMiddleware(ctx) {
    return (req, res, next) => {
        req.clientId = ctx.services.clients.getClientId(req);
        next();
    };
};