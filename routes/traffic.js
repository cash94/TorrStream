const { Router } = require('express');
const { trafficMonthSchema, validate } = require('../lib/validation');
const asyncHandler = require('../lib/async-handler.js');

function createTrafficRoutes(ctx) {
    const router = Router();
    const traffic = ctx.services.traffic;
    const clients = ctx.services.clients;
    const requireAdmin = ctx.middleware.requireAdmin;
    const formatBytes = ctx.formatBytes;

    // GET /api/traffic/months
    router.get('/traffic/months', requireAdmin, asyncHandler(async (req, res) => {
        const months = await traffic.getMonths();
        res.json({ success: true, months });
    }));

    // GET /api/traffic/clients
    router.get('/traffic/clients', requireAdmin, validate(trafficMonthSchema, 'query'), asyncHandler(async (req, res) => {
        const monthKey = req.validated.month || traffic.getCurrentMonthKey();
        const trafficData = await traffic.getClientsTraffic(monthKey);

        const enrichedData = Object.entries(trafficData).map(([cId, bytes]) => {
            const client = clients.getClientFromCache(cId);
            return {
                clientId: cId,
                bytes: bytes,
                formatted: formatBytes(bytes),
                ip: client?.ip || 'unknown',
                userAgent: client?.userAgent ? client.userAgent.substring(0, 50) : 'unknown',
                lastSeen: client?.lastSeen || null
            };
        }).sort((a, b) => b.bytes - a.bytes);

        const totalBytes = Object.values(trafficData).reduce((a, b) => a + b, 0);
        res.json({
            success: true,
            month: monthKey,
            totalBytes: totalBytes,
            totalFormatted: formatBytes(totalBytes),
            clients: enrichedData
        });
    }));

    // GET /api/traffic/client/:clientId
    router.get('/traffic/client/:clientId', requireAdmin, asyncHandler(async (req, res) => {
        const { clientId } = req.params;
        const history = await traffic.getClientTrafficHistory(clientId);

        const months = Object.entries(history)
            .map(([month, bytes]) => ({ month, bytes, formatted: formatBytes(bytes) }))
            .sort((a, b) => b.month.localeCompare(a.month));

        const totalBytes = Object.values(history).reduce((a, b) => a + b, 0);
        const clientInfo = clients.getClientFromCache(clientId);

        res.json({
            success: true,
            clientId: clientId,
            ip: clientInfo?.ip || 'unknown',
            userAgent: clientInfo?.userAgent || 'unknown',
            totalBytes: totalBytes,
            totalFormatted: formatBytes(totalBytes),
            history: months
        });
    }));

    return router;
}

module.exports = { createTrafficRoutes };