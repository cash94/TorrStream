const { Router } = require('express');
const { audioPrefSchema, subtitlePrefSchema, fileInfoSchema, validate } = require('../lib/validation');

function createMediaPrefsRoutes(ctx) {
    const router = Router();
    const prefs = ctx.services.mediaPrefs;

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