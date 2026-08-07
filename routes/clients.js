const { Router } = require('express');
const { clientConfigSchema, clientIdSchema, validate } = require('../lib/validation');

function createClientsRoutes(ctx) {
    const router = Router();
    const clients = ctx.services.clients;
    const requireAdmin = ctx.middleware.requireAdmin;

    // GET /api/client/config
    router.get('/client/config', validate(clientIdSchema, 'query'), (req, res) => {
        const clientId = req.validated.clientId || req.clientId;
        const client = clients.getClientFromCache(clientId);
        const clientConfig = client?.torrentServer || {};
        const config = {
            url: clientConfig.url || '',
            authEnabled: clientConfig.authEnabled || false,
            login: clientConfig.login || '',
            password: clientConfig.password || '',
            hasPassword: !!(clientConfig.password)
        };
        res.json({
            clientId,
            config,
            hasSavedConfig: !!(clientConfig.url),
            timestamp: Date.now()
        });
    });

    // POST /api/client/config
    router.post('/client/config', validate(clientConfigSchema, 'body'), (req, res) => {
        const { url, authEnabled, login, password, clientId } = req.validated;
        let client = clients.getClientFromCache(clientId);
        if (!client) client = { firstSeen: Date.now() };
        client.torrentServer = {
            url: url || '',
            authEnabled: authEnabled || false,
            login: login || '',
            ...(password ? { password } : {})
        };
        client.lastSeen = Date.now();
        clients.saveClientToCache(clientId, client);
        res.json({ success: true, clientId, message: 'Конфигурация сохранена' });
    });

    // GET /api/clients (admin)
    router.get('/clients', requireAdmin, (req, res) => {
        const allClients = clients.getAllClients();
        const clientsList = Object.entries(allClients).map(([id, data]) => ({
            id,
            firstSeen: data.firstSeen,
            lastSeen: data.lastSeen,
            userAgent: data.userAgent?.substring(0, 50),
            ip: data.ip,
            hasConfig: !!data.torrentServer
        }));
        res.json({ total: clientsList.length, clients: clientsList });
    });

    return router;
}

module.exports = { createClientsRoutes };