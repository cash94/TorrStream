const { Router } = require('express');
const { fileInfoSchema, validate } = require('../lib/validation');
const asyncHandler = require('../lib/async-handler.js');

function createFileInfoRoutes(ctx) {
    const router = Router();
    const fileInfo = ctx.services.fileInfo;
    const urlCheck = (req) => (url) => ctx.services.guard.checkUpstream(req, url);

    // GET /api/file/info
    router.get('/file/info', validate(fileInfoSchema, 'query'), asyncHandler(async (req, res) => {
        const { hash, fileId } = req.validated;
        const clientId = req.query.clientId || req.clientId;
        try {
            res.json(await fileInfo.getInfo(hash, fileId, clientId, urlCheck(req)));
        } catch (e) {
            if (e.status === 400 || e.status === 403) return res.status(e.status).json({ error: e.message });
            throw e;
        }
    }));

    // GET /api/playback/prepare?hash&fileId&clientId[&timecode=1]
    //
    // Всё, что плеер спрашивал перед стартом четырьмя запросами, — одним:
    // сведения о файле (дорожки, длительность, Dolby Vision), сохранённые
    // аудио- и субтитровую дорожки и, если timecode=1, позицию просмотра.
    // Имя файла сюда не входит: плеер берёт его из списка торрентов у себя.
    //
    // Дорожки и таймкод читаются из БД мгновенно, а проба файла может занять
    // десятки секунд — ответ ждёт её, как раньше плеер ждал Promise.all.
    // Неудача пробы не роняет ответ: fileInfo = null и причина в
    // fileInfoError, остальное приходит как обычно. Плеер сам решает, можно
    // ли играть без fileInfo (транскодирование — можно).
    //
    // Старые маршруты остаются: js на телевизор приходит с зеркала, и старый
    // клиент встречается с новым сервером.
    router.get('/playback/prepare', validate(fileInfoSchema, 'query'), asyncHandler(async (req, res) => {
        const { hash, fileId } = req.validated;
        const clientId = req.clientId;
        const wantTimecode = req.query.timecode === '1';

        const prefs = ctx.services.mediaPrefs.getPrefs(clientId, hash, fileId);
        let timecode = null;
        if (wantTimecode) {
            const tc = ctx.services.timecodes.getTimecode(clientId, hash, fileId);
            timecode = tc && tc.timecode > 0 ? tc.timecode : 0;
        }

        let info = null;
        let fileInfoError = null;
        try {
            info = await fileInfo.getInfo(hash, fileId, clientId, urlCheck(req));
        } catch (e) {
            fileInfoError = e.message;
            console.warn(`⚠️ [prepare ${hash}/${fileId}] ${e.message}`);
        }

        res.json({
            success: true,
            fileInfo: info,
            fileInfoError,
            prefs: {
                audioTrack: prefs.audioTrack,
                subtitleTrack: prefs.subtitleTrack,
                inherited: prefs.inherited
            },
            timecode
        });
    }));

    return router;
}

module.exports = { createFileInfoRoutes };
