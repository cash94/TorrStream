const { Router } = require('express');
const crypto = require('crypto');
const fs = require('fs');
const { youtubeStreamSchema, validate } = require('../lib/validation');
const asyncHandler = require('../lib/async-handler.js');

function createYoutubeRoutes(ctx) {
    const router = Router();
    const youtube = ctx.services.youtube;
    const binaries = ctx.services.binaries;
    const { YT_DLP_PATH } = ctx.config;

    // GET /api/youtube/status
    router.get('/api/youtube/status', asyncHandler(async (req, res) => {
        const ytdlpAvailable = await binaries.checkYtDlp();
        const ytdlpPath = fs.existsSync(YT_DLP_PATH) ? YT_DLP_PATH :
            (ytdlpAvailable ? 'yt-dlp (in PATH)' : null);
        res.json({
            success: ytdlpAvailable, available: ytdlpAvailable, path: ytdlpPath,
            message: ytdlpAvailable ? 'yt-dlp доступен' : 'yt-dlp не найден'
        });
    }));

    // GET /hls/youtube
    router.get('/hls/youtube', validate(youtubeStreamSchema, 'query'), asyncHandler(async (req, res) => {
        const { url, start, quality = 'best' } = req.validated;
        const clientId = req.clientId;
        const decodedUrl = decodeURIComponent(url);

        const ytdlpAvailable = await binaries.checkYtDlp();
        if (!ytdlpAvailable) {
            return res.status(500).json({ error: 'yt-dlp не установлен', install: 'Пожалуйста, установите yt-dlp в папку с FFmpeg' });
        }
        const ffmpegAvailable = await binaries.checkFfmpeg();
        if (!ffmpegAvailable) return res.status(500).json({ error: 'FFmpeg не установлен' });

        let startTime = null;
        if (start) {
            const parsed = parseFloat(start);
            if (isFinite(parsed) && parsed >= 0) startTime = parsed;
        }
        const streamId = crypto.randomBytes(16).toString('hex');
        const result = await youtube.createYoutubeHLSStream(decodedUrl, streamId, startTime, quality);
        result.clientId = clientId;
        result.isYoutube = true;
        res.json(result);
    }));

    return router;
}

module.exports = { createYoutubeRoutes };