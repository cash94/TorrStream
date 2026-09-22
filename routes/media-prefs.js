const { Router } = require('express');
const { audioPrefSchema, subtitlePrefSchema, fileInfoSchema, validate } = require('../lib/validation');

function createMediaPrefsRoutes(ctx) {
    const router = Router();
    const prefs = ctx.services.mediaPrefs;

    // ---- Обе дорожки за один запрос ----
    //
    // Раздельные /audio/pref/get и /subtitle/pref/get читали одну и ту же
    // строку media_prefs одним и тем же запросом, а плеер всегда дёргал их
    // парой. Здесь одно чтение и один ответ.
    //
    // Старые маршруты ниже остаются: index.html подтягивает js с зеркала, то
    // есть новый клиент встречается со старым сервером и наоборот.
    router.get('/media/prefs/get', validate(fileInfoSchema, 'query'), (req, res) => {
        const clientId = req.clientId;
        const { hash, fileId } = req.validated;
        const saved = prefs.getPrefs(clientId, hash, fileId);
        res.json({
            success: true,
            audioTrack: saved.audioTrack,
            subtitleTrack: saved.subtitleTrack,
            timestamp: saved.timestamp,
            // fileId серии, с которой унаследована дорожка, или null (своя /
            // ничего) — для отладки, плееру это знать не нужно
            inherited: saved.inherited
        });
    });

    // ---- Audio ----
    router.post('/audio/pref/save', validate(audioPrefSchema, 'body'), (req, res) => {
        const clientId = req.clientId;
        const { hash, fileId, audioTrack } = req.validated;
        prefs.saveAudioPref(clientId, hash, fileId, audioTrack);
        res.json({ success: true, message: 'Предпочтение аудиодорожки сохранено' });
    });

    router.get('/audio/pref/get', validate(fileInfoSchema, 'query'), (req, res) => {
        const clientId = req.clientId;
        const { hash, fileId } = req.validated;
        const pref = prefs.getAudioPref(clientId, hash, fileId);
        res.json({
            success: true,
            audioTrack: pref ? pref.audioTrack : null,
            timestamp: pref?.timestamp
        });
    });

    router.delete('/audio/pref/delete', validate(fileInfoSchema, 'body'), (req, res) => {
        const clientId = req.clientId;
        const { hash, fileId } = req.validated;
        prefs.deleteAudioPref(clientId, hash, fileId);
        res.json({ success: true, message: 'Предпочтение аудиодорожки удалено' });
    });

    // ---- Subtitle ----
    router.post('/subtitle/pref/save', validate(subtitlePrefSchema, 'body'), (req, res) => {
        const clientId = req.clientId;
        const { hash, fileId, subtitleTrack } = req.validated;
        prefs.saveSubtitlePref(clientId, hash, fileId, subtitleTrack);
        res.json({ success: true, message: 'Предпочтение субтитров сохранено' });
    });

    router.get('/subtitle/pref/get', validate(fileInfoSchema, 'query'), (req, res) => {
        const clientId = req.clientId;
        const { hash, fileId } = req.validated;
        const pref = prefs.getSubtitlePref(clientId, hash, fileId);
        res.json({
            success: true,
            subtitleTrack: pref ? pref.subtitleTrack : -1,
            timestamp: pref?.timestamp
        });
    });

    return router;
}

module.exports = { createMediaPrefsRoutes };