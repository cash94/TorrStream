const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const https = require('https');
const http = require('http');
const windowsPause = require('../windows-pause.js');
const { el } = require('zod/locales');

function createHlsService(ctx) {
    const { activeStreams, newStream, operationQueue, config } = ctx;
    const { ffprobeCache, audioStreamsCache } = ctx;
    const { HLS_DIR } = ctx;
    const { FFMPEG_PATH, FFPROBE_PATH } = config;
    const { isWindows } = config;
    const ffprobePool = ctx.workers.ffprobe;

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
    function hlsSupplementalCodecs(probe) {
        const dovi = doviFromProbe(probe);
        if (!dovi.ok) return '';
        let brand = '';
        if (dovi.compat === 1) brand = 'db1p';
        else if (dovi.compat === 4) brand = 'db4h';
        else return '';
        const fourCc = dovi.codec === 'av1' ? 'dav1' : 'dvh1';
        const prof = dovi.profile.toString().padStart(2, '0');
        const level = dovi.level.toString().padStart(2, '0');
        return `${fourCc}.${prof}.${level}/${brand}`;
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
    function ffprobeJson(inputUrl) {
        const cacheKey = inputUrl;
        const cached = ffprobeCache.get(cacheKey);
        if (cached) return Promise.resolve(cached);
        return ffprobePool.run({ type: 'probe', inputUrl }).then(result => {
            if (result.success) {
                ffprobeCache.set(cacheKey, result.data);
                return result.data;
            }
            return null;
        }).catch(() => null);
    }

    function detectVideoCodec(inputUrl) {
        return ffprobePool.run({ type: 'probeStreams', inputUrl, streamType: 'v:0' })
            .then(result => {
                if (result.success && result.data && result.data.streams && result.data.streams[0]) {
                    const stream = result.data.streams[0];
                    return {
                        codec: stream.codec_name, tag: stream.codec_tag_string,
                        width: stream.width, height: stream.height, bitrate: stream.bit_rate
                    };
                }
                return { codec: 'h264' };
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
        const ffprobeDuration = await new Promise((resolve) => {
            const bin = fs.existsSync(FFPROBE_PATH) ? FFPROBE_PATH : 'ffprobe';
            const ffprobe = spawn(bin, ['-v', 'quiet', '-print_format', 'json', '-show_format', '-i', inputUrl]);
            let output = '';
            ffprobe.stdout.on('data', d => output += d);
            ffprobe.on('close', (code) => {
                if (code === 0 && output) {
                    try {
                        const info = JSON.parse(output);
                        const duration = parseFloat(info.format?.duration);
                        resolve(isFinite(duration) && duration > 0 ? duration : null);
                    } catch { resolve(null); }
                } else resolve(null);
            });
            ffprobe.on('error', () => resolve(null));
            setTimeout(() => { ffprobe.kill('SIGKILL'); resolve(null); }, 10000);
        });
        if (ffprobeDuration) return ffprobeDuration;
        if (torrServerUrl && hash && fileId) {
            return await getDurationFromTorrServer(torrServerUrl, hash, fileId);
        }
        return null;
    }

    // ============ AUDIO STREAMS ============
    async function getAudioStreamsInfo(inputUrl) {
        const cacheKey = inputUrl;
        const cached = audioStreamsCache.get(cacheKey);
        if (cached) return cached;
        try {
            const result = await ffprobePool.run({ type: 'probeStreams', inputUrl, streamType: 'a' });
            if (!result.success || !result.data) return [];
            const streams = result.data.streams || [];
            const audioStreams = streams.map((stream, idx) => ({
                originalIndex: idx, codec_name: stream.codec_name,
                channels: stream.channels, channel_layout: stream.channel_layout,
                sample_rate: stream.sample_rate, bit_rate: stream.bit_rate,
                language: stream.tags?.language || 'unknown'
            }));
            audioStreamsCache.set(cacheKey, audioStreams);
            return audioStreams;
        } catch (error) {
            return [];
        }
    }

    async function getAudioStreamMapping(inputUrl, audioTrack, multiChannel) {

        const audioStreams = await getAudioStreamsInfo(inputUrl);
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

    function getTargetDurationFromPlaylist(playlistPath) {
        try {
            const content = fs.readFileSync(playlistPath, 'utf8');
            const match = content.match(/#EXT-X-TARGETDURATION:(\d+)/);
            if (match) return parseInt(match[1], 10);
        } catch (e) { }
        return 10;
    }

    // ============ MASTER PLAYLIST ============
    function buildMasterPlaylist(probe, mediaPlaylistName = 'stream_main.m3u8', audioMode = 'aac', label = 'Default', hasSubtitles = false, dv = false) {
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
        const videoCodecStr = videoStream
            ? videoCodecRFC6381(videoStream.codec_name, videoStream.profile, videoStream.level) : '';
        let audioCodecStr;
        if (audioMode === 'copy' && audioStream) {
            audioCodecStr = audioCodecRFC6381(audioStream.codec_name, audioStream.profile);
        } else {
            audioCodecStr = 'mp4a.40.2';
        }
        const supplementalCodecs = hlsSupplementalCodecs(probe);
        let codecs = dv
            ? [videoCodecStr, supplementalCodecs, audioCodecStr].filter(Boolean).join(',')
            : [videoCodecStr, audioCodecStr].filter(Boolean).join(',');
        const videoRange = videoRangeFromProbe(probe);
        const frameRate = frameRateFromProbe(probe);
        const width = videoStream?.width || 1920;
        const height = videoStream?.height || 1080;
        let streamLine = `#EXT-X-STREAM-INF:BANDWIDTH=${bwBps},AVERAGE-BANDWIDTH=${bwBps}`;
        if (videoRange && videoRange !== 'SDR') streamLine += `,VIDEO-RANGE=${videoRange}`;
        if (codecs) streamLine += `,CODECS="${codecs}"`;
        if (width > 0 && height > 0) streamLine += `,RESOLUTION=${width}x${height}`;
        if (frameRate) streamLine += `,FRAME-RATE=${frameRate}`;
        if (hasSubtitles) streamLine += `,SUBTITLES="subs"`;
        streamLine += `,NAME="${label}"`;
        lines.push(streamLine);
        lines.push(mediaPlaylistName);
        return lines.join('\n') + '\n';
    }

    // ============ PROCESS / CLEANUP / QUEUE ============
    function cleanupStreamDir(streamId, outputDir) {
        return new Promise((resolve) => {
            if (fs.existsSync(outputDir)) {
                fs.rm(outputDir, { recursive: true, force: true }, () => resolve());
            } else resolve();
        });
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
        // Очистка Map после завершения (исправление утечки)
        result.finally(() => {
            if (operationQueue.get(streamId) === queueWrapper) {
                operationQueue.delete(streamId);
            }
        });
        return result;
    }

    // ============ CREATE HLS STREAM ============
    async function createHLSStream(inputUrl, streamId, startTime = null, torrServerUrl = null, audioTrack = null, isSeek = false, multiChannel = false, duration = null, clientId, subTrack = null, masterMeta = null, dv = false) {
        newStream.set(streamId, true);

        // YouTube redirect
        const youtubeRegex = /(youtube.com|youtu.be)/i;
        if (youtubeRegex.test(inputUrl)) {
            const ytdlpAvailable = await ctx.services.binaries.checkYtDlp();
            if (!ytdlpAvailable) throw new Error('yt-dlp не установлен для обработки YouTube ссылок');
            return await ctx.services.youtube.createYoutubeHLSStream(inputUrl, streamId, startTime, 'best');
        }

        const outputDir = path.join(HLS_DIR, streamId);
        const playlistPath = path.join(outputDir, 'stream_main.m3u8');
        const initPath = path.join(outputDir, 'init.mp4');
        const segmentPath = path.join(outputDir, 'segment%d.mp4');
        let masterContent = masterMeta;

        const audioMappingPromise = getAudioStreamMapping(inputUrl, audioTrack, multiChannel);
        const probePromise = ffprobeJson(inputUrl).catch(() => null);
        const dirSetupPromise = (async () => {
            if (isSeek) {
                await fs.promises.rm(outputDir, { recursive: true, force: true }).catch(() => { });
            } else {
                await cleanupStreamDir(streamId, outputDir).catch(() => { });
            }
            await fs.promises.mkdir(outputDir, { recursive: true });
        })();

        const [_, audioMapping, probe] = await Promise.all([dirSetupPromise, audioMappingPromise, probePromise]);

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
            '-i', inputUrl
        );
        ffmpegArgs.push('-map', '0:v:0', '-map', audioMapping.mapArg);
        if (subTrack !== null) ffmpegArgs.push('-map', `0:s:${subTrack}`);
        ffmpegArgs.push(
            '-map_metadata', '-1', '-map_chapters', '-1', '-threads', '0',
            '-codec:v:0', 'copy', ...audioMapping.codecArgs,
            '-max_muxing_queue_size', '1024', '-max_delay', '0'
        );
        if (subTrack !== null) ffmpegArgs.push('-c:s', 'webvtt');
        ffmpegArgs.push(
            '-f', 'hls', '-hls_segment_type', 'fmp4',
            '-hls_fmp4_init_filename', 'init.mp4', '-start_number', '0',
            '-hls_segment_filename', segmentPath, '-hls_playlist_type', 'event',
            '-hls_list_size', '0', '-hls_flags', 'discont_start+append_list+omit_endlist',
            '-hls_segment_options', 'movflags=+empty_moov+default_base_moof+skip_trailer+omit_tfhd_offset+frag_discont',
            '-master_pl_name', 'master.m3u8'
        );
        if (subTrack !== null) {
            ffmpegArgs.push('-var_stream_map', 'v:0,a:0,s:0,name:main');
        } else {
            ffmpegArgs.push('-var_stream_map', 'v:0,a:0,name:main');
        }
        ffmpegArgs.push(path.join(outputDir, 'stream_%v.m3u8'));

        return new Promise((resolve, reject) => {
            const bin = fs.existsSync(FFMPEG_PATH) ? FFMPEG_PATH : 'ffmpeg';
            const ffmpeg = spawn(bin, ffmpegArgs, { cwd: outputDir });
            let ffmpegError = '';
            let playlistCreated = false;

            const processTimeout = setTimeout(() => {
                if (!playlistCreated) {
                    newStream.delete(streamId);
                    ffmpeg.kill('SIGKILL');
                    reject(new Error('Timeout creating HLS stream'));
                }
            }, 30000);

            ffmpeg.stderr.on('data', async (data) => {
                const output = data.toString();
                // Отслеживание сегментов и управление буфером
                if (output.includes('Opening') && output.includes('.mp4')) {
                    const stream = activeStreams.get(streamId);
                    if (stream) {
                        stream.segmentCount = (stream.segmentCount || 0) + 1;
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
                const nonFatalErrors = ['End of file', 'Read error', 'Input/output error', 'end of file', 'Broken pipe', 'Connection reset', 'Not a valid DCA frame', 'DSYNC check failed'];
                if (nonFatalErrors.some(err => output.includes(err))) return;
                ffmpegError += output;

                if (!playlistCreated && fs.existsSync(playlistPath)) {
                    playlistCreated = true;
                    newStream.delete(streamId);
                    clearTimeout(processTimeout);

                    const targetDuration = getTargetDurationFromPlaylist(playlistPath);
                    const BUFFER_TOTAL = 100, BUFFER_PLAYER = 50;
                    const maxSegments = Math.ceil(BUFFER_TOTAL / targetDuration);
                    const minSegments = Math.ceil(BUFFER_PLAYER / targetDuration);

                    const masterPlaylistPath = path.join(outputDir, 'master.m3u8');
                    try {
                        const isAudioCopy = audioMapping.codecArgs.includes('copy');
                        const audioMode = isAudioCopy ? 'copy' : 'aac';
                        const h = probe?.streams?.find(s => s.codec_type === 'video')?.height || 0;
                        const label = h >= 2160 ? '4K UHD' : h >= 1080 ? 'Full HD' : h >= 720 ? 'HD' : h >= 480 ? 'SD' : 'Default';
                        if (!masterContent) {
                            masterContent = buildMasterPlaylist(probe, 'stream_main.m3u8', audioMode, label, subTrack !== null, dv);
                        }
                        await fs.promises.writeFile(masterPlaylistPath, masterContent);
                    } catch (e) {
                        try {
                            await fs.promises.writeFile(masterPlaylistPath,
                                `#EXTM3U\n#EXT-X-VERSION:6\n#EXT-X-STREAM-INF:BANDWIDTH=2500000,CODECS="avc1.640028,mp4a.40.2",RESOLUTION=1920x1080\nstream_main.m3u8\n`);
                        } catch (_) { }
                    }

                    const streamInfo = {
                        id: streamId, process: ffmpeg, url: inputUrl, outputDir, playlistPath,
                        masterPlaylistPath, initPath, startTime: Date.now(), lastActivity: Date.now(),
                        clients: new Set(), clientId, duration: adjustedDuration, originalDuration: duration,
                        seekOffset: startTime || 0, audioTrack: audioMapping.selectedTrack,
                        multiChannel, isPaused: false, clearPaused: false, timeout: null,
                        segmentCount: 0, targetDuration, maxSegments, minSegments,
                        isBufferFull: false, masterMeta: masterContent,
                        videoInfo: probe ? {
                            width: probe.streams?.find(s => s.codec_type === 'video')?.width,
                            height: probe.streams?.find(s => s.codec_type === 'video')?.height,
                            codec: probe.streams?.find(s => s.codec_type === 'video')?.codec_name,
                            bandwidth: estimateBandwidth(probe)
                        } : null
                    };
                    activeStreams.set(streamId, streamInfo);
                    resolve({
                        success: true, streamId,
                        playlistUrl: `/hls/${streamId}/master.m3u8`,
                        mediaPlaylistUrl: `/hls/${streamId}/stream_main.m3u8`,
                        type: 'hls', duration: adjustedDuration, originalDuration: duration,
                        seekOffset: startTime || 0, audioTrack: audioMapping.selectedTrack, multiChannel
                    });
                }
            });

            ffmpeg.on('close', () => { newStream.delete(streamId); });
            ffmpeg.on('error', (err) => {
                newStream.delete(streamId);
                clearTimeout(processTimeout);
                const currentStream = activeStreams.get(streamId);
                if (currentStream && currentStream.process === ffmpeg) activeStreams.delete(streamId);
                if (!playlistCreated) reject(err);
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
                if (stream.outputDir) {
                    fs.rm(stream.outputDir, { recursive: true, force: true }, () => { });
                }
                activeStreams.delete(streamId);
            }
        }
    }, 30000);

    const cleanupOrphanInterval = setInterval(() => {
        if (!fs.existsSync(HLS_DIR)) return;
        const now = Date.now();
        fs.readdir(HLS_DIR, (err, files) => {
            if (err) return;
            files.forEach(file => {
                const filePath = path.join(HLS_DIR, file);
                try {
                    const stat = fs.statSync(filePath);
                    if (!stat.isDirectory()) return;
                    const stream = activeStreams.get(file);
                    const isCreating = newStream.has(file);
                    if (!stream && !isCreating) {
                        fs.rm(filePath, { recursive: true, force: true }, () => { });
                    } else if (stream) {
                        const lastActivity = stream.lastActivity || stream.startTime;
                        if (now - lastActivity > 40 * 1000) {
                            if (stream.process) killFfmpegProcess(stream.process, file);
                            activeStreams.delete(file);
                            fs.rm(filePath, { recursive: true, force: true }, () => { });
                        }
                    }
                } catch (e) { }
            });
        });
    }, 30000);

    return {
        createHLSStream,
        queueOperation,
        killFfmpegProcess,
        cleanupStreamDir,
        detectVideoCodec,
        getVideoDuration,
        getDurationFromTorrServer,
        stop() {
            clearInterval(cleanupActiveInterval);
            clearInterval(cleanupOrphanInterval);
        }
    };
}

module.exports = { createHlsService };
