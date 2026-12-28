const { Router } = require('express');
const path = require('path');
const crypto = require('crypto');
const { hlsStreamSchema, hlsSeekSchema, hlsCleanupSchema, streamPauseResumeSchema, validate } = require('../lib/validation');
const asyncHandler = require('../lib/async-handler.js');
const windowsPause = require('../windows-pause.js');

// Клиент шлёт dv и строкой (query), и boolean (JSON-тело перемотки)
const parseDv = (v) => v === true || v === 'true' || v === '1';

/** Адрес приходит закодированным дважды; «%» в уже раскодированном — не ошибка */
function decodeUrl(v) {
    try { return decodeURIComponent(v); } catch (e) { return String(v); }
}

function createHlsRoutes(ctx) {
    const router = Router();
    const hls = ctx.services.hls;
    const clients = ctx.services.clients;
    const binaries = ctx.services.binaries;
    const { activeStreams } = ctx;
    const guard = ctx.services.guard;
    // Каждый поток — свой ffmpeg и место под сегменты
    const MAX_STREAMS = Math.max(1, parseInt(process.env.TORRSTREAM_MAX_STREAMS, 10) || 24);
    // Сегменты лежат в памяти или на диске — спрашиваем хранилище (lib/hls-store.js)
    const store = ctx.hlsStore;

    // Новый плеер просит «дорожки в потоке» (services/hls.js, tracksPlan)
    const wantsTracks = (v) => v === true || v === 'true' || v === '1' || v === 1;

    /** Сегменты медиаплейлиста с временем: [{ n, file, start, end }] */
    function parsePlaylist(text) {
        const out = [];
        let t = 0, dur = null;
        for (const line of String(text || '').split('\n')) {
            const l = line.trim();
            if (l.startsWith('#EXTINF:')) dur = parseFloat(l.slice(8)) || 0;
            else if (l && !l.startsWith('#') && dur !== null) {
                const m = l.match(/(\d+)\.\w+$/);
                out.push({ n: m ? +m[1] : out.length, file: l, start: t, end: t + dur });
                t += dur;
                dur = null;
            }
        }
        return out;
    }

    // Окно позади ограничено и объёмом видео: 150 с 4K-ремукса — это гигабайты
    const backWindowBytes = () => Math.max(64 * 1048576, Math.min(512 * 1048576, (store.limitBytes || 0) / 4 || 512 * 1048576));

    /**
     * Очистка в режиме дорожек: позади текущего сегмента держим до BACK_WINDOW_SEC
     * (и не больше backWindowBytes видео) — перемотка назад в эти пределы идёт без
     * перезапуска. Старше — удаляем из видео, всех аудиодорожек и субтитров.
     * Время берём из плейлистов: аудио режется не по тем же границам, что видео.
     */
    async function cleanupTracks(stream, keepFrom) {
        const outRel = stream.outRel;
        const video = parsePlaylist(await store.read(`${outRel}/video/index.m3u8`));
        const cur = video.find((x) => x.n === keepFrom);
        if (!cur) return { deleted: 0, remaining: stream.segmentCount || 0, availableFrom: 0 };

        let cutoff = cur.start - hls.BACK_WINDOW_SEC;
        // Байтовый предел: идём назад от текущего, пока помещаемся
        const cap = backWindowBytes();
        let bytes = 0;
        const existingVideo = new Set(await store.list(`${outRel}/video`));
        for (let i = video.indexOf(cur) - 1; i >= 0; i--) {
            const seg = video[i];
            if (seg.end <= cutoff || !existingVideo.has(seg.file)) break;
            bytes += await store.size(`${outRel}/video/${seg.file}`);
            if (bytes > cap) { cutoff = seg.end; break; }
        }

        let deleted = 0;
        const dropOld = async (dirRel, segs, existing) => {
            for (const seg of segs) {
                if (seg.end > cutoff) break;
                if (existing.has(seg.file) && await store.unlink(`${dirRel}/${seg.file}`)) deleted++;
            }
        };
        await dropOld(`${outRel}/video`, video, existingVideo);
        const audio = (stream.tracks && stream.tracks.audio) || [];
        for (let k = 0; k < audio.length; k++) {
            const dir = `${outRel}/audio${k}`;
            await dropOld(dir, parsePlaylist(await store.read(`${dir}/index.m3u8`)), new Set(await store.list(dir)));
        }
        // Реплики — в исходной шкале (-copyts): начало поколения не дальше
        // seekOffset (ключевой кадр раньше), запас 15 с — длиннее любого GOP
        const cutoffSrc = (stream.seekOffset || 0) + cutoff - 15;
        for (const i of (stream.tracks && stream.tracks.subs) || []) store.trimVtt(`${outRel}/subs/s${i}.vtt`, cutoffSrc);

        // Буфер «впереди» — для паузы ffmpeg: окно позади в него не входит
        const ahead = video.filter((x) => x.n >= keepFrom).length;
        const firstKept = video.find((x) => x.end > cutoff);
        return { deleted, remaining: ahead, availableFrom: firstKept ? firstKept.start : cur.start };
    }
    const { isWindows } = ctx.config;

    // GET /hls/stream
    router.get('/hls/stream', validate(hlsStreamSchema, 'query'), asyncHandler(async (req, res) => {
        const videoUrl = req.query.url;
        const seekParam = req.query.start || req.query.seek || req.query.t;
        const durationParam = req.query.duration;
        const audioTrack = req.query.audio ? parseInt(req.query.audio) : null;
        const multiChannel = req.query.multiChannel === 'true' || req.query.multiChannel === '1';
        const subTrack = req.query.sub && req.query.sub != -1 ? parseInt(req.query.sub) : null;
        const dv = parseDv(req.query.dv);
        const clientId = req.clientId;

        const decodedUrl = await guard.checkUpstream(req, decodeUrl(videoUrl));
        if (activeStreams.size >= MAX_STREAMS) return res.status(503).json({ error: 'Сервер занят: слишком много потоков' });

        const ffmpegAvailable = await binaries.checkFfmpeg();
        if (!ffmpegAvailable) return res.status(500).json({ error: 'FFmpeg не установлен' });

        let duration = parseFloat(durationParam);
        let startTime = null;
        if (seekParam) {
            const parsed = parseFloat(seekParam);
            if (isFinite(parsed) && parsed >= 0) startTime = parsed;
        }
        const streamId = crypto.randomBytes(16).toString('hex');

        const client = clients.getClientFromCache(clientId);
        const torrServerUrl = client?.torrentServer?.url || null;
        const opts = wantsTracks(req.query.tracks) ? { tracks: true } : {};
        const result = await hls.createHLSStream(decodedUrl, streamId, startTime, torrServerUrl, audioTrack, false, multiChannel, duration, clientId, subTrack, null, dv, 0, opts);
        result.clientId = clientId;
        if (!result.tracks) result.audioTrack = audioTrack;
        result.multiChannel = multiChannel;
        res.json(result);
    }));

    // POST /hls/stream/seek
    router.post('/hls/stream/seek', validate(hlsSeekSchema, 'body'), asyncHandler(async (req, res) => {
        const { streamId, seekTime, duration, sub, dv, audio, tracks } = req.body;
        const clientId = req.clientId;
        const dvParam = parseDv(dv);

        await hls.queueOperation(streamId, async () => {
            const oldStream = activeStreams.get(streamId);
            if (!oldStream) throw new Error('Поток не найден');

            const videoUrl = oldStream.url;
            const clientSet = new Set(oldStream.clients);
            // В режиме дорожек плеер переключает аудио сам — новое поколение
            // начинаем с той, что выбрана сейчас
            const audioTrack = audio != null && audio !== '' && !isNaN(parseInt(audio)) ? parseInt(audio) : oldStream.audioTrack;
            const opts = (oldStream.opts && oldStream.opts.tracks) || wantsTracks(tracks) ? { tracks: true } : {};
            const multiChannel = oldStream.multiChannel || false;
            const subTrack = sub != -1 ? parseInt(sub) : null;
            const durationTime = parseFloat(duration);
            // master.m3u8 зависит от режима DV — при его смене собираем заново
            const masterMeta = oldStream.dv === dvParam ? oldStream.masterMeta : null;

            // Старый ffmpeg не убиваем, а приостанавливаем: данные с TorrServer
            // он больше не тянет, но его сегменты остаются на месте, пока новый
            // не отдаст первый. Прежде папка стиралась сразу, и плеер в это
            // время получал 404.
            await hls.suspendStream(oldStream);

            const client = clients.getClientFromCache(clientId);
            const torrServerUrl = client?.torrentServer?.url || null;
            let result;
            try {
                result = await hls.createHLSStream(
                    videoUrl, streamId, seekTime, torrServerUrl, audioTrack, true, multiChannel,
                    durationTime, clientId, subTrack, masterMeta, dvParam,
                    (oldStream.generation || 0) + 1, opts
                );
            } catch (e) {
                // Новый поток не поднялся — возвращаем старый в работу,
                // чтобы воспроизведение продолжилось с прежнего места
                if (activeStreams.get(streamId) !== oldStream) activeStreams.set(streamId, oldStream);
                await hls.resumeStream(oldStream);
                throw e;
            }

            hls.retireStream(oldStream);

            const newStreamObj = activeStreams.get(streamId);
            if (newStreamObj) {
                clientSet.forEach(c => newStreamObj.clients.add(c));
            }
            res.json({
                success: true, streamId,
                playlistUrl: result.playlistUrl,
                duration: result.duration, originalDuration: result.originalDuration,
                seekOffset: seekTime, audioTrack: result.audioTrack, multiChannel, clientId, sub,
                tracks: result.tracks
            });
        }).catch(error => {
            if (!res.headersSent) {
                res.status(500).json({ error: 'Ошибка перемотки: ' + error.message });
            }
        });
    }));

    // GET /hls/status/:streamId
    router.get('/hls/status/:streamId', asyncHandler(async (req, res) => {
        const clientId = req.clientId;
        const stream = activeStreams.get(req.params.streamId);
        if (!stream) return res.status(404).json({ error: 'Поток не найден' });
        const rel = (p) => store.relOf(p);
        const [files, initExists, playlistExists] = await Promise.all([
            store.list(stream.videoRel || rel(stream.outputDir)),
            store.exists(rel(stream.initPath)),
            store.exists(rel(stream.playlistPath))
        ]);
        res.json({
            id: stream.id, url: stream.url, uptime: Date.now() - stream.startTime,
            clients: stream.clients.size,
            videoInfo: stream.videoInfo, duration: stream.duration,
            originalDuration: stream.originalDuration, seekOffset: stream.seekOffset,
            audioTrack: stream.audioTrack, filesCount: files.length,
            initExists, playlistExists,
            ffmpegRunning: stream.process && !stream.process.killed,
            hasClient: stream.clients.has(clientId),
            dv: stream.dv,
            inMemory: !!stream.inMemory
        });
    }));

    // POST /hls/stop/:streamId
    router.post('/hls/stop/:streamId', asyncHandler(async (req, res) => {
        const streamId = req.params.streamId;
        const stream = activeStreams.get(streamId);
        if (!stream) return res.status(404).json({ error: 'Поток не найден' });
        if (stream.timeout) clearTimeout(stream.timeout);
        if (stream.process) await hls.killFfmpegProcess(stream.process, stream.id);
        activeStreams.delete(streamId);
        await hls.cleanupStreamDir(streamId, stream.rootDir || stream.outputDir);
        res.json({ success: true });
    }));

    /** Буфер впереди просел до minSegments — будим приостановленный ffmpeg */
    async function resumeIfDrained(stream) {
        if (!(stream.segmentCount <= (stream.minSegments || 15) && stream.isPaused)) return;
        let processAlive = false;
        try {
            if (stream.process) {
                process.kill(stream.process.pid, 0);
                processAlive = true;
            }
        } catch (e) { stream.isPaused = false; }
        if (processAlive) {
            if (isWindows && windowsPause) {
                await windowsPause.resume(stream.process.pid).catch(() => { });
            } else {
                try { stream.process.kill('SIGCONT'); } catch (e) { }
            }
            stream.isPaused = false;
        }
    }

    // POST /hls/cleanup-segments/:streamId
    router.post('/hls/cleanup-segments/:streamId', validate(hlsCleanupSchema, 'body'), asyncHandler(async (req, res) => {
        const { streamId } = req.params;
        // Валидируем streamId вручную (так как оно в params, а не в body)
        if (!/^[a-f0-9]{32}$/i.test(streamId)) {
            return res.status(400).json({ error: 'Некорректный streamId' });
        }
        const keepFrom = parseInt(req.validated.keepFromSegment, 10);

        // Сегменты лежат в папке текущего поколения потока
        const stream = activeStreams.get(streamId);
        if (stream && stream.tracks) {
            const r = await cleanupTracks(stream, keepFrom);
            stream.segmentCount = r.remaining;
            await resumeIfDrained(stream);
            return res.json({
                success: true, streamId, keepFromSegment: keepFrom, deleted: r.deleted, remaining: r.remaining,
                availableFrom: r.availableFrom, wasPaused: stream.isPaused || false
            });
        }
        const streamDir = stream?.outputDir || path.join(ctx.HLS_DIR, streamId);
        const dirRel = store.relOf(streamDir);
        const files = dirRel ? await store.list(dirRel) : [];
        if (!files.length) {
            return res.status(404).json({ error: 'Директория потока не найдена' });
        }

        const segments = files
            .filter(file => file.startsWith('segment') && file.endsWith('.mp4'))
            .map(file => {
                const match = file.match(/segment(\d+).mp4/);
                return match ? { file, number: parseInt(match[1], 10) } : null;
            }).filter(s => s !== null);
        segments.sort((a, b) => a.number - b.number);

        const currentCount = segments.length;
        const toDelete = segments.filter(s => s.number < keepFrom);
        const deleteResults = await Promise.all(toDelete.map(seg => store.unlink(`${dirRel}/${seg.file}`)));
        const deletedCount = deleteResults.filter(Boolean).length;
        const remainingSegments = currentCount - deletedCount;

        if (stream) stream.segmentCount = remainingSegments;
        if (stream) await resumeIfDrained(stream);
        res.json({
            success: true, streamId, keepFromSegment: keepFrom,
            deleted: deletedCount, remaining: remainingSegments,
            wasPaused: stream?.isPaused || false,
            message: `Удалено ${deletedCount} сегментов. Осталось: ${remainingSegments}`
        });
    }));

    // POST /api/stream/pause
    router.post('/api/stream/pause', validate(streamPauseResumeSchema, 'body'), asyncHandler(async (req, res) => {
        const { streamId } = req.validated;
        const stream = activeStreams.get(streamId);
        if (!stream) return res.status(404).json({ error: 'Поток не найден' });
        if (isWindows && windowsPause) {
            try {
                if (!stream.isPaused) await windowsPause.suspend(stream.process.pid);
                stream.isPaused = true;
                return res.json({ success: true, message: 'Поток приостановлен (Windows)' });
            } catch (err) { return res.status(500).json({ error: err.message }); }
        }
        try {
            if (!stream.isPaused) stream.process.kill('SIGSTOP');
            stream.isPaused = true;
            res.json({ success: true, message: 'Поток приостановлен' });
        } catch (err) { res.status(500).json({ error: err.message }); }
    }));

    // POST /api/stream/resume
    router.post('/api/stream/resume', validate(streamPauseResumeSchema, 'body'), asyncHandler(async (req, res) => {
        const { streamId } = req.validated;
        const stream = activeStreams.get(streamId);
        if (!stream) return res.status(404).json({ error: 'Поток не найден' });
        if (isWindows && windowsPause) {
            try {
                if (stream.isPaused) {
                    stream.isPaused = false;
                    return res.json({ success: true, message: 'Поток возобновлён (Windows)' });
                }
                await windowsPause.resume(stream.process.pid);
                stream.isPaused = false;
                return res.json({ success: true, message: 'Поток возобновлён (Windows)' });
            } catch (err) { return res.status(500).json({ error: err.message }); }
        }
        try {
            if (stream.isPaused) stream.isPaused = false;
            else stream.process.kill('SIGCONT');
            res.json({ success: true, message: 'Поток возобновлен' });
        } catch (err) { res.status(500).json({ error: err.message }); }
    }));

    // POST /hls/activity/:streamId
    router.post('/hls/activity/:streamId', (req, res) => {
        const { streamId } = req.params;
        const stream = activeStreams.get(streamId);
        if (!stream) return res.status(404).json({ success: false, error: 'Поток не найден' });
        stream.lastActivity = Date.now();
        res.json({ success: true, lastActivity: stream.lastActivity });
    });

    // GET /video-info
    router.get('/video-info', asyncHandler(async (req, res) => {
        const videoUrl = req.query.url;
        if (!videoUrl) return res.status(400).json({ error: 'URL не указан' });
        const decodedUrl = await guard.checkUpstream(req, decodeUrl(videoUrl));
        const [info, duration] = await Promise.all([
            hls.detectVideoCodec(decodedUrl).catch(() => ({ codec: 'unknown' })),
            hls.getVideoDuration(decodedUrl)
        ]);
        res.json({ ...info, duration });
    }));

    return router;
}

module.exports = { createHlsRoutes };