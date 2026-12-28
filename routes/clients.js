const { Router } = require('express');
const crypto = require('crypto');
const { clientConfigSchema, clientIdSchema, validate } = require('../lib/validation');
const { isInternalTarget, clientAddress } = require('../lib/net-address.js');

function createClientsRoutes(ctx) {
    const router = Router();
    const clients = ctx.services.clients;
    const requireAdmin = ctx.middleware.requireAdmin;
    const guard = ctx.services.guard;

    // Без угловых скобок и кавычек: IP и браузер клиент присылает сам, а
    // показывает их админка — в том числе старая, с зеркала
    const plain = (v) => (v == null ? v : String(v).replace(/[<>"'`&]/g, ''));

    // GET /api/client/config
    router.get('/client/config', validate(clientIdSchema, 'query'), (req, res) => {
        // Устройству без id из интернета — новый случайный: за одним внешним
        // адресом могут быть разные люди с одинаковыми телевизорами. Дома —
        // прежний, вычисленный: переживает очистку памяти телевизора
        const clientId = req.validated.clientId ||
            (isInternalTarget(clientAddress(req).ip) ? req.clientId : 'd' + crypto.randomBytes(16).toString('hex'));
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
            ...(password ? { password } : {}),
            // Сохранён снаружи: сам по себе не открывает серверу домашнюю сеть
            // (services/guard.js, checkUpstream)
            ...(guard.isPrivileged(req) ? {} : { external: true })
        };
        guard.forgetTorrServers();
        client.lastSeen = Date.now();
        clients.saveClientToCache(clientId, client);
        res.json({ success: true, clientId, message: 'Конфигурация сохранена' });
    });

    // GET /api/clients (admin)
    //
    // accounts — учётки с их устройствами (сессиями) для группировки в админке.
    // Устройство после входа работает под общим clientId учётки (data_id), так
    // что вся учётка — одна строка clients с userId, а сами устройства видны
    // только в sessions. clients остаётся плоским списком, как раньше: админка
    // с зеркала встречается и со старым сервером, и наоборот.
    router.get('/clients', requireAdmin, (req, res) => {
        const allClients = clients.getAllClients();
        const users = ctx.repos.users.listWithData();
        const userByDataId = new Map(users.map((u) => [u.dataId, u.userId]));
        const clientsList = Object.entries(allClients).map(([id, data]) => ({
            id,
            firstSeen: data.firstSeen,
            lastSeen: data.lastSeen,
            // Название браузера стоит в конце строки, по нему админка собирает группы
            userAgent: plain(data.userAgent?.substring(0, 200)),
            ip: plain(data.ip),
            hasConfig: !!data.torrentServer,
            userId: userByDataId.get(id) || null
        }));
        const sessions = ctx.repos.sessions.listAll();
        const accounts = users.map((u) => ({
            userId: u.userId,
            login: u.login,
            role: u.role,
            lastLogin: u.lastLogin,
            devices: sessions.filter((s) => s.userId === u.userId)
                .map((s) => ({ userAgent: plain(s.userAgent), createdAt: s.createdAt, lastSeen: s.lastSeen }))
        }));
        res.json({ total: clientsList.length, clients: clientsList, accounts });
    });

    return router;
}

module.exports = { createClientsRoutes };