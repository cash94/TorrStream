const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const https = require('https');
const http = require('http');
const windowsPause = require('../windows-pause.js');
const { INPUT_PROTOCOLS, isAllowedInputUrl } = require('../lib/ffprobe.js');

function createHlsService(ctx) {
    const { activeStreams, newStream, operationQueue, config } = ctx;
    const { HLS_DIR } = ctx;
    // Память + диск (lib/hls-store.js): все чтения и удаления — через него
    const store = ctx.hlsStore;
    const { FFMPEG_PATH } = config;
    const { isWindows } = config;
    const probes = ctx.services.probe;

    // ============ RFC 6381 CODECS ============
    function videoCodecRFC6381(name, profile, level) {
        name = (name || '').toLowerCase().trim();
        profile = (profile || '').toLowerCase().trim();
        level = parseInt(level) || 0;
        if (['h264', 'avc', 'avc1'].includes(name)) return hlsAVCString(profile, level);
        if (['hevc', 'h265', 'hev1', 'hvc1'].includes(name)) return hlsHEVCString(profile, level);
        if (['av1', 'av01'].includes(name)) return hlsAV1String(profile, level);
        if (['vp9', 'vp09'].includes(name)) return 'vp09.00.10.08';
        return '';
    }
    function hlsAVCString(profile, level) {
        let pfx = '4240';
        switch (profile) {
            case 'high': pfx = '6400'; break;
            case 'main': pfx = '4d40'; break;
            case 'baseline': case 'constrained baseline': pfx = '42e0'; break;
        }
        if (level <= 0) level = 31;
        return `avc1.${pfx}${level.toString(16).padStart(2, '0')}`;
    }
    function hlsHEVCString(profile, level) {
        let p = '1.4';
        if (['main 10', 'main10', 'rext'].includes(profile)) p = '2.4';
        if (level <= 0) level = 120;
        return `hvc1.${p}.L${level}.B0`;
    }
    function hlsAV1String(profile, level) {
        let prof = '0';
        if (profile === 'high') prof = '1';
        else if (profile === 'professional') prof = '2';
        if (level <= 0 || level > 31) level = 19;
        return `av01.${prof}.${level.toString().padStart(2, '0')}M.08`;
    }
    function audioCodecRFC6381(name, profile) {
        name = (name || '').toLowerCase().trim();
        profile = (profile || '').toUpperCase();
        if (['aac', 'mp4a'].includes(name)) {
            if (profile.includes('HE-AAC')) return 'mp4a.40.5';
            return 'mp4a.40.2';
        }
        if (name === 'ac3') return 'ac-3';
        if (name === 'eac3') return 'ec-3';
        if (name === 'mp3') return 'mp4a.40.34';
        if (name === 'opus') return 'Opus';
        if (name === 'flac') return 'fLaC';
        if (name === 'alac') return 'alac';
        if (name === 'truehd') return 'mlpa';
        if (['dts', 'dca'].includes(name)) {
            if (profile.includes('HD MA') || profile.includes('HD HRA') || profile.includes('DTS:X')) return 'dtsh';
            if (profile.includes('EXPRESS')) return 'dtse';
            return 'dtsc';
        }
        return '';
    }

    // ============ HDR / FRAME-RATE / DOVI ============
    function videoRangeFromProbe(probe) {
        if (!probe || !probe.streams) return 'SDR';
        for (const s of probe.streams) {
            if (s.codec_type === 'video') {
                const transfer = (s.color_transfer || '').toLowerCase().trim();
                if (transfer === 'smpte2084') return 'PQ';
                if (transfer === 'arib-std-b67') return 'HLG';
                break;
            }
        }
        return 'SDR';
    }
    function frameRateFromProbe(probe) {
        if (!probe || !probe.streams) return '';
        for (const s of probe.streams) {
            if (s.codec_type === 'video') {
                const fr = s.avg_frame_rate || s.r_frame_rate || '';
                const fps = parseFrameRateFraction(fr);
                if (fps > 0) return fps.toFixed(3);
                break;
            }
        }
        return '';
    }
    function parseFrameRateFraction(fr) {
        fr = (fr || '').trim();
        if (!fr || fr === '0/0') return 0;
        if (fr.includes('/')) {
            const [numStr, denStr] = fr.split('/');
            const num = parseFloat(numStr);
            const den = parseFloat(denStr);
            if (!isNaN(num) && !isNaN(den) && den !== 0) return num / den;
        }
        return parseFloat(fr) || 0;
    }
    /**
     * Как обойтись с Dolby Vision в конкретном потоке.
     *
     * Почему DV раньше не включался на части устройств:
     *  1. mp4-муксер ffmpeg не пишет dvcC/dvvC без -strict unofficial
     *     («Not writing 'dvcC'/'dvvC' box. Requires -strict unofficial»).
     *     Без этого бокса hls.js не видит DV в init.mp4 и создаёт SourceBuffer
     *     как обычный hvc1 — телевизор включает только HDR10.
     *  2. По умолчанию ffmpeg ставит тег hev1, hls.js превращает его в dvhe.*,
     *     а многие устройства умеют только dvh1.
     *  3. dvh1.08.06/db1p лежал внутри CODECS; бренд через «/» допустим только
     *     в SUPPLEMENTAL-CODECS.
     *
     * kind:
     *  'none'      — DV нет
     *  'hybrid'    — P8.x/P10.x с совместимым базовым слоем, DV оставляем
     *  'p5'        — P5/P10.0: базового HDR10 нет, DV оставляем всегда
     *  'strip'     — DV вырезаем (клиент не просил, или P7, который браузеры не играют)
     */
    function doviPlan(probe, dvRequested, canStrip) {
        const video = probe?.streams?.find(s => s.codec_type === 'video');
        const codec = (video?.codec_name || '').toLowerCase();
        const isHevc = codec === 'hevc';
        const isAv1 = codec === 'av1';
        const baseTag = isHevc ? ['-tag:v:0', 'hvc1'] : [];
        const dovi = doviFromProbe(probe);

        if (!dovi.ok || !(isHevc || isAv1)) return { kind: 'none', args: baseTag, dovi };

        if (dovi.compat === 0) {
            return {
                kind: 'p5', dovi,
                args: ['-tag:v:0', isAv1 ? 'dav1' : 'dvh1', '-strict', 'unofficial']
            };
        }
        const hybrid = [1, 2, 4].includes(dovi.compat);
        if (hybrid && dvRequested) {
            return { kind: 'hybrid', dovi, args: [...baseTag, '-strict', 'unofficial'] };
        }
        // Без -strict unofficial бокс DV всё равно не пишется, но RPU остались
        // бы в кадрах — часть ТВ на них реагирует. Вырезаем, если умеем.
        return {
            kind: 'strip', dovi,
            args: canStrip ? ['-bsf:v:0', 'dovi_rpu=strip=1', ...baseTag] : baseTag
        };
    }

    function doviCodecString(dovi) {
        const fourCc = dovi.codec === 'av1' ? 'dav1' : 'dvh1';
        const prof = String(dovi.profile).padStart(2, '0');
        const level = String(dovi.level).padStart(2, '0');
        return `${fourCc}.${prof}.${level}`;
    }

    function doviBrand(compat) {
        if (compat === 1) return 'db1p';
        if (compat === 2) return 'db2g';
        if (compat === 4) return 'db4h';
        return '';
    }

    function doviFromProbe(probe) {
        if (!probe || !probe.streams) return { ok: false };
        for (const s of probe.streams) {
            if (s.codec_type === 'video') {
                const codec = (s.codec_name || '').toLowerCase();
                if (s.side_data_list) {
                    for (const sd of s.side_data_list) {
                        if (sd.side_data_type && sd.side_data_type.toUpperCase().includes('DOVI')) {
                            return {
                                profile: probeIntField(sd, 'dv_profile'),
                                level: probeIntField(sd, 'dv_level'),
                                compat: probeIntField(sd, 'dv_bl_signal_compatibility_id'),
                                codec: codec, ok: true
                            };
                        }
                    }
                }
                break;
            }
        }
        return { ok: false };
    }
    function probeIntField(obj, key) {
        const v = obj[key];
        if (typeof v === 'number') return Math.floor(v);
        if (typeof v === 'string') return parseInt(v) || 0;
        return 0;
    }
    function estimateBandwidth(probe) {
        if (!probe) return 5000000;
        if (probe.format && probe.format.bit_rate) {
            const br = parseInt(probe.format.bit_rate);
            if (!isNaN(br) && br > 0) return Math.floor(br * 1.1);
        }
        if (probe.streams && Array.isArray(probe.streams)) {
            let total = 0;
            for (const s of probe.streams) {
                if (s.bit_rate) {
                    const br = parseInt(s.bit_rate);
                    if (!isNaN(br) && br > 0) total += br;
                }
            }
            if (total > 0) return Math.floor(total * 1.1);
        }
        return 5000000;
    }

    // ============ FFPROBE / DURATION / CODEC ============
    // Все сведения о файле берутся из одной общей пробы (services/probe.js):
    // раньше здесь была своя проба плюс отдельная проба аудиодорожек, и на
    // TorrServer каждая стоила секунд.
    function ffprobeJson(inputUrl) {
        return probes.get(inputUrl);
    }

    function detectVideoCodec(inputUrl) {
        return probes.get(inputUrl).then(probe => {
            const stream = probes.videoStream(probe);
            if (!stream) return { codec: 'h264' };
            return {
                codec: stream.codec_name, tag: stream.codec_tag_string,
                width: stream.width, height: stream.height, bitrate: stream.bit_rate
            };
        }).catch(() => ({ codec: 'h264' }));
    }

    function getDurationFromTorrServer(torrServerUrl, hash, fileId) {
        return new Promise((resolve) => {
            let finalTorrServerUrl = torrServerUrl;
            if (torrServerUrl.includes('tsarea.tv')) {
                finalTorrServerUrl = 'http://amse3gr1.tsarea.tv:8880';
            }
            const ffpUrl = `${finalTorrServerUrl}/ffp/${hash}/${fileId}`;
            const protocol = ffpUrl.startsWith('https') ? https : http;
            const request = protocol.get(ffpUrl, (response) => {
                let data = '';
                response.on('data', (chunk) => { data += chunk; });
                response.on('end', () => {
                    try {
                        const jsonData = JSON.parse(data);
                        if (jsonData.format && jsonData.format.duration) {
                            const duration = parseFloat(jsonData.format.duration);
                            resolve(isFinite(duration) && duration > 0 ? duration : null);
                        } else resolve(null);
                    } catch (e) { resolve(null); }
                });
            });
            request.on('error', () => resolve(null));
            request.setTimeout(10000, () => { request.destroy(); resolve(null); });
        });
    }

    async function getVideoDuration(inputUrl, torrServerUrl = null, hash = null, fileId = null) {
        const ffprobeDuration = probes.duration(await probes.get(inputUrl));
        if (ffprobeDuration) return ffprobeDuration;
        if (torrServerUrl && hash && fileId) {
            return await getDurationFromTorrServer(torrServerUrl, hash, fileId);
        }
        return null;
    }

    // ============ AUDIO STREAMS ============
    async function getAudioStreamsInfo(inputUrl) {
        return probes.audioStreams(await probes.get(inputUrl));
    }

    async function getAudioStreamMapping(inputUrl, audioTrack, multiChannel) {
        return buildAudioStreamMapping(await getAudioStreamsInfo(inputUrl), audioTrack, multiChannel);
    }

    function buildAudioStreamMapping(audioStreams, audioTrack, multiChannel) {
        const audioIndex = audioTrack !== null ? audioTrack : 0;

        if (!multiChannel) {
            if (audioStreams && audioStreams.length >= audioIndex) {
                return {
                    mapArg: audioTrack !== null ? `0:a:${audioTrack}` : '0:a:0',
                    codecArgs: ['-codec:a:0', 'aac', '-ac', '2', '-ab', '256000'],
                    selectedTrack: audioTrack !== null ? audioTrack : 0
                };
            } else {
                return {
                    mapArg: '0:a:0',
                    codecArgs: ['-codec:a:0', 'aac', '-ac', '2', '-ab', '256000'],
                    selectedTrack: 0
                };
            }
        }

        if (!audioStreams || audioStreams.length === 0) {
            return {
                mapArg: audioTrack !== null ? `0:a:${audioTrack}` : '0:a:0',
                codecArgs: ['-codec:a:0', 'aac', '-ac', '2', '-ab', '256000'],
                selectedTrack: audioTrack !== null ? audioTrack : 0
            };
        }
        const supportedCodecs = ['ac3', 'eac3', 'aac'];
        if (audioTrack !== null) {
            const requestedStream = audioStreams[audioTrack];
            const requestedCodec = requestedStream?.codec_name?.toLowerCase();
            if (requestedStream && supportedCodecs.includes(requestedCodec)) {
                return {
                    mapArg: `0:a:${audioTrack}`,
                    codecArgs: ['-codec:a:0', 'copy'],
                    selectedTrack: audioTrack
                };
            }
            return {
                mapArg: audioTrack !== null ? `0:a:${audioTrack}` : '0:a:0',
                codecArgs: ['-codec:a:0', 'aac', '-ac', '2', '-ab', '256000'],
                selectedTrack: audioTrack !== null ? audioTrack : 0
            };
        }
        let selectedOriginalIndex = null;
        let selectedStream = null;
        for (const stream of audioStreams) {
            const codec = stream.codec_name?.toLowerCase();
            if (supportedCodecs.includes(codec)) {
                selectedOriginalIndex = stream.originalIndex;
                selectedStream = stream;
                break;
            }
        }
        if (selectedStream) {
            return {
                mapArg: `0:a:${selectedOriginalIndex}`,
                codecArgs: ['-codec:a:0', 'copy'],
                selectedTrack: selectedOriginalIndex
            };
        }
        return {
            mapArg: '0:a:0',
            codecArgs: ['-codec:a:0', 'aac', '-ac', '2', '-ab', '256000'],
            selectedTrack: 0
        };
    }

    async function getTargetDurationFromPlaylist(playlistRel) {
        try {
            const buf = await store.read(playlistRel);
            const match = buf && buf.toString('utf8').match(/#EXT-X-TARGETDURATION:(\d+)/);
            if (match) return parseInt(match[1], 10);
        } catch (e) { }
        return 10;
    }

    // ============ MASTER PLAYLIST ============
    function buildMasterPlaylist(probe, mediaPlaylistName = 'stream_main.m3u8', audioMode = 'aac', label = 'Default', hasSubtitles = false, plan = { kind: 'none' }) {
        const lines = ['#EXTM3U', '#EXT-X-VERSION:6', '#EXT-X-INDEPENDENT-SEGMENTS'];
        if (hasSubtitles) {
            lines.push('#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="Subtitles",DEFAULT=YES,AUTOSELECT=YES,LANGUAGE="und",URI="stream_main_vtt.m3u8"');
        }
        let videoStream = null, audioStream = null;
        if (probe && probe.streams) {
            for (const s of probe.streams) {
                if (s.codec_type === 'video' && !videoStream) videoStream = s;
                if (s.codec_type === 'audio' && !audioStream) audioStream = s;
            }
        }
        const bwBps = estimateBandwidth(probe);
        let videoCodecStr = videoStream
            ? videoCodecRFC6381(videoStream.codec_name, videoStream.profile, videoStream.level) : '';
        let supplementalCodecs = '';
        if (plan.kind === 'p5') {
            // У P5 базового слоя нет: DV-кодек и есть основной
            videoCodecStr = doviCodecString(plan.dovi);
        } else if (plan.kind === 'hybrid') {
            const brand = doviBrand(plan.dovi.compat);
            supplementalCodecs = brand ? `${doviCodecString(plan.dovi)}/${brand}` : doviCodecString(plan.dovi);
        }
        let audioCodecStr;
        if (audioMode === 'copy' && audioStream) {
            audioCodecStr = audioCodecRFC6381(audioStream.codec_name, audioStream.profile);
        } else {
            audioCodecStr = 'mp4a.40.2';
        }
        const codecs = [videoCodecStr, audioCodecStr].filter(Boolean).join(',');
        let videoRange = videoRangeFromProbe(probe);
        // P5 часто не несёт color_transfer в заголовке, но это всегда PQ
        if (plan.kind === 'p5' && videoRange === 'SDR') videoRange = 'PQ';
        const frameRate = frameRateFromProbe(probe);
        const width = videoStream?.width || 1920;
        const height = videoStream?.height || 1080;
        let streamLine = `#EXT-X-STREAM-INF:BANDWIDTH=${bwBps},AVERAGE-BANDWIDTH=${bwBps}`;
        if (videoRange && videoRange !== 'SDR') streamLine += `,VIDEO-RANGE=${videoRange}`;
        if (codecs) streamLine += `,CODECS="${codecs}"`;
        if (supplementalCodecs) streamLine += `,SUPPLEMENTAL-CODECS="${supplementalCodecs}"`;
        if (width > 0 && height > 0) streamLine += `,RESOLUTION=${width}x${height}`;
        if (frameRate) streamLine += `,FRAME-RATE=${frameRate}`;
        if (hasSubtitles) streamLine += `,SUBTITLES="subs"`;
        streamLine += `,NAME="${label}"`;
        lines.push(streamLine);
        lines.push(mediaPlaylistName);
        return lines.join('\n') + '\n';
    }

    // ============ PROCESS / CLEANUP / QUEUE ============
    /** Удалить папку потока (абсолютный путь внутри HLS_DIR) — в памяти и на диске */
    function cleanupStreamDir(streamId, outputDir) {
        const rel = store.relOf(outputDir);
        if (rel) return store.removeDir(rel);
        return fs.promises.rm(outputDir, { recursive: true, force: true }).catch(() => { });
    }

    function killFfmpegProcess(proc, streamId) {
        return new Promise((resolve) => {
            if (!proc) return resolve();
            if (!isWindows) {
                try { proc.kill('SIGCONT'); } catch (e) { }
            } else if (isWindows && windowsPause) {
                const stream = activeStreams.get(streamId);
                if (stream && stream.isPaused) {
                    windowsPause.resume(proc.pid).catch(() => { });
                }
            }
            try { proc.kill('SIGKILL'); } catch (e) { }
            setTimeout(resolve, 100);
        });
    }

    /** Приостановить ffmpeg (перестать тянуть данные с TorrServer). */
    async function suspendStream(stream) {
        if (!stream || !stream.process || stream.isPaused) return;
        try {
            if (isWindows && windowsPause) await windowsPause.suspend(stream.process.pid);
            else stream.process.kill('SIGSTOP');
            stream.isPaused = true;
        } catch (e) { /* процесс мог уже умереть */ }
    }

    /** Вернуть приостановленный ffmpeg к работе. */
    async function resumeStream(stream) {
        if (!stream || !stream.process || !stream.isPaused) return;
        try {
            if (isWindows && windowsPause) await windowsPause.resume(stream.process.pid);
            else stream.process.kill('SIGCONT');
            stream.isPaused = false;
        } catch (e) { /* процесс мог уже умереть */ }
    }

    /**
     * Убрать поколение, которое сменил новый поток. С задержкой: плеер может
     * дозагружать последние сегменты старого плейлиста.
     */
    function retireStream(stream, delayMs = 5000) {
        if (!stream) return;
        killFfmpegProcess(stream.process, stream.id).catch(() => { });
        if (!stream.outputDir) return;
        setTimeout(() => {
            cleanupStreamDir(stream.id, stream.outputDir);
        }, delayMs).unref?.();
    }

    async function queueOperation(streamId, operation) {
        if (!operationQueue.has(streamId)) {
            operationQueue.set(streamId, Promise.resolve());
        }
        const queue = operationQueue.get(streamId);
        const result = queue.then(() => operation()).catch(err => {
            console.error(`[${streamId}] Ошибка в очереди:`, err);
            return Promise.reject(err);
        });
        const queueWrapper = result.catch(() => { });
        operationQueue.set(streamId, queueWrapper);
        // Очистка Map после завершения (исправление утечки). Именно на
        // queueWrapper, а не на result: result.finally() — новый промис,
        // который отклоняется вместе с result, и без обработчика такой отказ
        // ронял весь процесс (перемотка уже удалённого потока клала сервер)
        queueWrapper.then(() => {
            if (operationQueue.get(streamId) === queueWrapper) {
                operationQueue.delete(streamId);
            }
        });
        return result;
    }

    // ============ CREATE HLS STREAM ============
    async function createHLSStream(inputUrl, streamId, startTime = null, torrServerUrl = null, audioTrack = null, isSeek = false, multiChannel = false, duration = null, clientId, subTrack = null, masterMeta = null, dv = false, generation = 0) {
        newStream.set(streamId, true);

        if (!isAllowedInputUrl(inputUrl)) {
            newStream.delete(streamId);
            throw new Error('Недопустимый протокол входного URL');
        }

        // Каждый запуск пишет в свою папку-поколение: при перемотке старые
        // сегменты остаются доступными, пока новый ffmpeg не отдаст первый
        // сегмент, и плеер не ловит 404 на переключении.
        const rootDir = path.join(HLS_DIR, streamId);
        const outputDir = path.join(rootDir, `g${generation}`);
        const outRel = `${streamId}/g${generation}`;
        const urlPrefix = `/hls/${outRel}`;
        const playlistPath = path.join(outputDir, 'stream_main.m3u8');
        const playlistRel = `${outRel}/stream_main.m3u8`;
        const initPath = path.join(outputDir, 'init.mp4');
        // Есть приёмник — ffmpeg шлёт файлы ему (PUT), сервер держит их в
        // памяти; нет — пишет в папку, как раньше
        const ingestBase = store.ingestBase;
        const outBase = ingestBase ? `${ingestBase}/${outRel}` : outputDir;
        const segmentPath = ingestBase ? `${outBase}/segment%d.mp4` : path.join(outputDir, 'segment%d.mp4');
        let masterContent = masterMeta;

        // Одна проба на запуск: и раскладка дорожек, и master-плейлист
        const probePromise = probes.get(inputUrl).catch(() => null);
        const audioMappingPromise = probePromise.then(
            probe => buildAudioStreamMapping(probes.audioStreams(probe), audioTrack, multiChannel));
        const dirSetupPromise = (async () => {
            // Новый поток (не перемотка) начинает с чистой папки потока
            if (!isSeek) await cleanupStreamDir(streamId, rootDir).catch(() => { });
            store.openDir(outRel);
            if (!ingestBase) await fs.promises.mkdir(outputDir, { recursive: true });
        })();

        const [_, audioMapping, probe, canStripDovi] = await Promise.all([
            dirSetupPromise, audioMappingPromise, probePromise, ctx.services.binaries.hasDoviRpuBsf()
        ]);
        const dvPlan = doviPlan(probe, dv, canStripDovi);
        if (dvPlan.kind !== 'none') {
            console.log(`🎬 [${streamId}] Dolby Vision P${dvPlan.dovi.profile}.${dvPlan.dovi.compat} → ${dvPlan.kind}`);
        }

        const adjustedDuration = (duration && startTime) ? Math.max(0, duration - startTime) : duration;

        const ffmpegArgs = [];
        if (startTime && startTime > 0) {
            ffmpegArgs.push('-ss', startTime.toFixed(3), '-noaccurate_seek');
        } else {
            startTime = 1;
            ffmpegArgs.push('-ss', startTime.toFixed(3), '-noaccurate_seek');
        }
        ffmpegArgs.push(
            '-analyzeduration', '30000', '-probesize', '150000',
            '-fflags', '+nobuffer+genpts+discardcorrupt+fastseek',
            '-flags', '+low_delay', '-flush_packets', '1',
            '-reconnect', '1', '-reconnect_streamed', '1', '-reconnect_delay_max', '3',
            '-protocol_whitelist', INPUT_PROTOCOLS,
            '-i', inputUrl
        );
        ffmpegArgs.push('-map', '0:v:0', '-map', audioMapping.mapArg);
        if (subTrack !== null) ffmpegArgs.push('-map', `0:s:${subTrack}`);
        ffmpegArgs.push(
            '-map_metadata', '-1', '-map_chapters', '-1', '-threads', '0',
            '-codec:v:0', 'copy', ...dvPlan.args, ...audioMapping.codecArgs,
            '-max_muxing_queue_size', '1024', '-max_delay', '0'
        );
        if (subTrack !== null) ffmpegArgs.push('-c:s', 'webvtt');
        ffmpegArgs.push(
            '-f', 'hls', '-hls_segment_type', 'fmp4',
            '-hls_fmp4_init_filename', 'init.mp4', '-start_number', '0',
            '-hls_segment_filename', segmentPath, '-hls_playlist_type', 'event',
            '-hls_list_size', '0', '-hls_flags', 'discont_start+append_list+omit_endlist',
            '-hls_segment_options', 'movflags=+empty_moov+default_base_moof+skip_trailer+omit_tfhd_offset+frag_discont'
        );
        if (ingestBase) {
            // master.m3u8 пишет сервер сам (ниже) — свой ffmpeg не шлёт: его
            // PUT мог прийти позже и затереть наш. Одно соединение на все файлы
            // вместо нового на каждый; сбой записи не роняет поток
            ffmpegArgs.push('-method', 'PUT', '-http_persistent', '1', '-ignore_io_errors', '1');
        } else {
            ffmpegArgs.push('-master_pl_name', 'master.m3u8');
        }
        if (subTrack !== null) {
            ffmpegArgs.push('-var_stream_map', 'v:0,a:0,s:0,name:main');
        } else {
            ffmpegArgs.push('-var_stream_map', 'v:0,a:0,name:main');
        }
        ffmpegArgs.push(ingestBase ? `${outBase}/stream_%v.m3u8` : path.join(outputDir, 'stream_%v.m3u8'));

        return new Promise((resolve, reject) => {
            const bin = fs.existsSync(FFMPEG_PATH) ? FFMPEG_PATH : 'ffmpeg';
            // С приёмником папки поколения на диске может не быть
            const ffmpeg = spawn(bin, ffmpegArgs, { cwd: ingestBase ? HLS_DIR : outputDir });
            // Неудачный запуск не должен оставлять после себя папку поколения
            const failed = (err) => {
                store.removeDir(outRel);
                reject(err);
            };
            let playlistCreated = false;
            let playlistChecking = false;
            // Хвост stderr для диагностики. Прежде копился весь вывод за всё
            // время жизни потока — на многочасовом фильме это мегабайты.
            let stderrTail = '';

            const processTimeout = setTimeout(() => {
                if (!playlistCreated) {
                    newStream.delete(streamId);
                    ffmpeg.kill('SIGKILL');
                    console.error(`❌ [${streamId}] ffmpeg не создал плейлист за 30 с:\n${stderrTail}`);
                    failed(new Error('Timeout creating HLS stream'));
                }
            }, 30000);

            const SEGMENT_OPEN_RE = /Opening '[^']*segment\d+\.mp4' for writing/g;

            ffmpeg.stderr.on('data', async (data) => {
                const output = data.toString();
                stderrTail = (stderrTail + output).slice(-4000);

                // Отслеживание сегментов и управление буфером. В одном чанке
                // бывает несколько строк Opening — считаем все.
                const opened = output.match(SEGMENT_OPEN_RE);
                if (opened) {
                    const stream = activeStreams.get(streamId);
                    if (stream) {
                        stream.segmentCount = (stream.segmentCount || 0) + opened.length;
                        stream.lastActivity = Date.now();
                        if (stream.segmentCount >= (stream.maxSegments || 30) && !stream.isPaused) {
                            try {
                                if (isWindows && windowsPause) {
                                    windowsPause.suspend(stream.process.pid).catch(() => { });
                                } else {
                                    stream.process.kill('SIGSTOP');
                                }
                                stream.isPaused = true;
                            } catch (err) { }
                        }
                    }
                }

                if (playlistCreated || playlistChecking) return;
                playlistChecking = true;
                const exists = await store.exists(playlistRel);
                playlistChecking = false;
                if (exists && !playlistCreated) {
                    playlistCreated = true;
                    newStream.delete(streamId);
                    clearTimeout(processTimeout);

                    const targetDuration = await getTargetDurationFromPlaylist(playlistRel);
                    const BUFFER_TOTAL = 100, BUFFER_PLAYER = 50;
                    const maxSegments = Math.ceil(BUFFER_TOTAL / targetDuration);
                    const minSegments = Math.ceil(BUFFER_PLAYER / targetDuration);

                    const masterPlaylistPath = path.join(outputDir, 'master.m3u8');
                    const masterRel = `${outRel}/master.m3u8`;
                    try {
                        const isAudioCopy = audioMapping.codecArgs.includes('copy');
                        const audioMode = isAudioCopy ? 'copy' : 'aac';
                        const h = probe?.streams?.find(s => s.codec_type === 'video')?.height || 0;
                        const label = h >= 2160 ? '4K UHD' : h >= 1080 ? 'Full HD' : h >= 720 ? 'HD' : h >= 480 ? 'SD' : 'Default';
                        if (!masterContent) {
                            masterContent = buildMasterPlaylist(probe, 'stream_main.m3u8', audioMode, label, subTrack !== null, dvPlan);
                        }
                        await store.write(masterRel, masterContent);
                    } catch (e) {
                        try {
                            await store.write(masterRel,
                                `#EXTM3U\n#EXT-X-VERSION:6\n#EXT-X-STREAM-INF:BANDWIDTH=2500000,CODECS="avc1.640028,mp4a.40.2",RESOLUTION=1920x1080\nstream_main.m3u8\n`);
                        } catch (_) { }
                    }

                    const streamInfo = {
                        id: streamId, process: ffmpeg, url: inputUrl, outputDir, rootDir,
                        generation, urlPrefix, playlistPath, outRel, inMemory: !!ingestBase,
                        masterPlaylistPath, initPath, startTime: Date.now(), lastActivity: Date.now(),
                        clients: new Set(), clientId, duration: adjustedDuration, originalDuration: duration,
                        seekOffset: startTime || 0, audioTrack: audioMapping.selectedTrack,
                        multiChannel, isPaused: false, clearPaused: false, timeout: null,
                        segmentCount: 0, targetDuration, maxSegments, minSegments,
                        isBufferFull: false, masterMeta: masterContent, dv: !!dv,
                        videoInfo: probe ? {
                            width: probe.streams?.find(s => s.codec_type === 'video')?.width,
                            height: probe.streams?.find(s => s.codec_type === 'video')?.height,
                            codec: probe.streams?.find(s => s.codec_type === 'video')?.codec_name,
                            bandwidth: estimateBandwidth(probe)
                        } : null
                    };
                    activeStreams.set(streamId, streamInfo);
                    resolve({
                        success: true, streamId, generation,
                        playlistUrl: `${urlPrefix}/master.m3u8`,
                        mediaPlaylistUrl: `${urlPrefix}/stream_main.m3u8`,
                        type: 'hls', duration: adjustedDuration, originalDuration: duration,
                        seekOffset: startTime || 0, audioTrack: audioMapping.selectedTrack, multiChannel
                    });
                }
            });

            ffmpeg.on('close', (code) => {
                newStream.delete(streamId);
                // ffmpeg упал до плейлиста — не ждём 30-секундный таймаут
                if (!playlistCreated) {
                    clearTimeout(processTimeout);
                    console.error(`❌ [${streamId}] ffmpeg завершился (код ${code}) до создания плейлиста:\n${stderrTail}`);
                    failed(new Error(`ffmpeg завершился с кодом ${code}`));
                }
            });
            ffmpeg.on('error', (err) => {
                newStream.delete(streamId);
                clearTimeout(processTimeout);
                const currentStream = activeStreams.get(streamId);
                if (currentStream && currentStream.process === ffmpeg) activeStreams.delete(streamId);
                if (!playlistCreated) failed(err);
            });
        });
    }

    // ============ ИНТЕРВАЛЫ ОЧИСТКИ ============
    const cleanupActiveInterval = setInterval(() => {
        const now = Date.now();
        for (const [streamId, stream] of activeStreams.entries()) {
            const lastActivity = stream.lastActivity || stream.startTime;
            if (now - lastActivity > 40 * 1000) {
                if (stream.process) killFfmpegProcess(stream.process, streamId);
                const dir = stream.rootDir || stream.outputDir;
                if (dir) cleanupStreamDir(streamId, dir);
                activeStreams.delete(streamId);
            }
        }
    }, 30000);

    const cleanupOrphanInterval = setInterval(async () => {
        const now = Date.now();
        // Потоки и в памяти, и на диске
        const names = await store.topLevel().catch(() => []);
        for (const file of names) {
            const stream = activeStreams.get(file);
            const isCreating = newStream.has(file);
            if (!stream && !isCreating) {
                store.removeDir(file);
            } else if (stream) {
                const lastActivity = stream.lastActivity || stream.startTime;
                if (now - lastActivity > 40 * 1000) {
                    if (stream.process) killFfmpegProcess(stream.process, file);
                    activeStreams.delete(file);
                    store.removeDir(file);
                }
            }
        }
    }, 30000);

    return {
        createHLSStream,
        queueOperation,
        killFfmpegProcess,
        cleanupStreamDir,
        detectVideoCodec,
        suspendStream,
        resumeStream,
        retireStream,
        getVideoDuration,
        getDurationFromTorrServer,
        // Чистые функции — наружу для диагностики и проверок
        doviPlan,
        buildMasterPlaylist,
        stop() {
            clearInterval(cleanupActiveInterval);
            clearInterval(cleanupOrphanInterval);
            for (const stream of activeStreams.values()) {
                try { stream.process?.kill('SIGKILL'); } catch (e) { }
            }
        }
    };
}

module.exports = { createHlsService };
