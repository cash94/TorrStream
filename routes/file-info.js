const { Router } = require('express');
const { fileInfoSchema, validate } = require('../lib/validation');
const asyncHandler = require('../lib/async-handler.js');

function createFileInfoRoutes(ctx) {
    const router = Router();
    const fileInfo = ctx.services.fileInfo;
    const clients = ctx.services.clients;

    // GET /api/file/info
    router.get('/file/info', validate(fileInfoSchema, 'query'), asyncHandler(async (req, res) => {
        const { hash, fileId } = req.validated;
        const clientId = req.query.clientId || req.clientId;

        const cachedData = fileInfo.getFromCache(hash, fileId);
        if (cachedData) {
            console.log(`📦 Используем кэшированную информацию для ${hash}/${fileId}`);
            return res.json(cachedData);
        }

        const client = clients.getClientFromCache(clientId);
        const torrServerUrl = client?.torrentServer?.url;
        if (!torrServerUrl) {
            return res.status(400).json({ error: 'TorrServer URL не найден' });
        }

        const fileUrl = `${torrServerUrl}/play/${hash}/${fileId}`;
        console.log(`🔍 Запрос информации о файле через Worker: ${fileUrl}`);
        const responseData = await fileInfo.getFileInfoViaWorker(fileUrl);
        fileInfo.saveToCache(hash, fileId, responseData);
        console.log(`💾 Сохранена информация в кэш для ${hash}/${fileId}`);
        res.json(responseData);
    }));

    return router;
}

module.exports = { createFileInfoRoutes };