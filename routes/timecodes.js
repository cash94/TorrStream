const { Router } = require('express');
const { timecodeSaveSchema, timecodeGetSchema, timecodeBatchSchema, validate } = require('../lib/validation');

function createTimecodeRoutes(ctx) {
    const router = Router();
    const timecodes = ctx.services.timecodes;

    // POST /api/timecode/save
    router.post('/timecode/save', validate(timecodeSaveSchema, 'body'), (req, res) => {
        const { clientId, hash, fileId, timecode, duration, mediaKey } = req.validated;
        timecodes.saveTimecode(clientId, hash, fileId, timecode, duration, mediaKey);
        res.json({ success: true, message: 'Таймкод сохранен' });
    });

    // GET /api/timecode/get
    router.get('/timecode/get', validate(timecodeGetSchema, 'query'), (req, res) => {
        const clientId = req.query.clientId || req.clientId;
        const { hash, fileId, mediaKey } = req.validated;
        const data = timecodes.getTimecode(clientId, hash, fileId, mediaKey);
        if (data) {
            res.json({
                success: true,
                timecode: data.timecode,
                duration: data.duration,
                timestamp: data.timestamp
            });
        } else {
            res.json({ success: true, timecode: 0, duration: null });
        }
    });

    // DELETE /api/timecode/delete
    router.delete('/timecode/delete', validate(timecodeGetSchema, 'body'), (req, res) => {
        const clientId = req.body.clientId || req.clientId;
        const { hash, fileId } = req.validated;
        timecodes.deleteTimecode(clientId, hash, fileId);
        res.json({ success: true, message: 'Таймкод удален' });
    });

    // GET /api/timecode/list
    router.get('/timecode/list', (req, res) => {
        const clientId = req.query.clientId || req.clientId;
        const list = timecodes.getClientTimecodes(clientId);
        res.json({ success: true, count: list.length, timecodes: list });
    });

    // ============ БАТЧ ТАЙМКОДОВ (один запрос вместо N) ============
    router.post('/timecode/batch', validate(timecodeBatchSchema, 'body'), (req, res) => {
        const { hash, fileIds } = req.validated;
        const clientId = req.validated.clientId || req.clientId;
        // Фильм/серия по файлам — клиент сообщает их, открывая список файлов
        // раздачи; отсюда же сервер запоминает связь для сохранений без неё
        const mediaKeys = req.validated.mediaKeys || {};

        const results = {};
        for (const fileId of fileIds) {
            const data = timecodes.getTimecode(clientId, hash, fileId, mediaKeys[String(fileId)]);
            if (data && data.timecode > 0) {
                results[fileId] = {
                    timecode: data.timecode,
                    duration: data.duration,
                    timestamp: data.timestamp
                };
            }
        }

        res.json({ success: true, timecodes: results });
    });

    return router;
}

module.exports = { createTimecodeRoutes };
