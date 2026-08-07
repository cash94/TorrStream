const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

function createYoutubeService(ctx) {
    const { activeStreams, config } = ctx;
    const { HLS_DIR, FFMPEG_PATH, YT_DLP_PATH } = config;

    async function getYoutubeStreamUrl(url, quality = 'best') {
        return new Promise((resolve, reject) => {
            let format;
            if (quality === 'audio') format = 'bestaudio';
            else if (quality === 'worst') format = 'worst';
            else format = 'bestvideo[height<=1080]+bestaudio/best[height<=1080]';

            const bin = fs.existsSync(YT_DLP_PATH) ? YT_DLP_PATH : 'yt-dlp';
            const ytdlp = spawn(bin, ['-j', '-f', format, '--no-playlist', url]);
            let output = '', error = '';
            ytdlp.stdout.on('data', (data) => { output += data.toString(); });
            ytdlp.stderr.on('data', (data) => { error += data.toString(); });
            ytdlp.on('close', (code) => {
                if (code !== 0 && !output) {
                    reject(new Error(`yt-dlp error: ${error}`));
                    return;
                }
                try {
                    const info = JSON.parse(output);
                    let streamUrl, hasSeparateAudio = false, audioUrl = null;
                    if (info.requested_formats && info.requested_formats.length > 1) {
                        const videoFormat = info.requested_formats.find(f => f.vcodec !== 'none');
                        const audioFormat = info.requested_formats.find(f => f.acodec !== 'none');
                        if (videoFormat && audioFormat) {
                            streamUrl = videoFormat.url;
                            audioUrl = audioFormat.url;
                            hasSeparateAudio = true;
                        } else streamUrl = info.url;
                    } else streamUrl = info.url;

                    let actualQuality = 'unknown';
                    if (info.requested_formats) {
                        const vf = info.requested_formats.find(f => f.vcodec !== 'none');
                        if (vf && vf.height) actualQuality = `${vf.height}p`;
                    } else if (info.height) actualQuality = `${info.height}p`;
                    else if (info.resolution) actualQuality = info.resolution;

                    resolve({
                        url: streamUrl, audioUrl, duration: info.duration,
                        durationString: info.duration_string, resolution: actualQuality,
                        hasSeparateAudio,
                        isAudioOnly: quality === 'audio' || (info.acodec && !info.vcodec),
                        formatInfo: {
                            videoCodec: info.requested_formats?.[0]?.vcodec || info.vcodec,
                            audioCodec: info.requested_formats?.[1]?.acodec || info.acodec,
                            fps: info.requested_formats?.[0]?.fps || info.fps
                        }
                    });
                } catch (err) {
                    reject(new Error(`Failed to parse JSON: ${err.message}`));
                }
            });
            ytdlp.on('error', (err) => reject(new Error(`Failed to run yt-dlp: ${err.message}`)));
            setTimeout(() => {
                if (!ytdlp.killed) {
                    ytdlp.kill('SIGKILL');
                    reject(new Error('yt-dlp timeout getting stream URL'));
                }
            }, 30000);
        });
    }

    async function createYoutubeHLSStream(youtubeUrl, streamId, startTime = null, quality = 'best') {
        const outputDir = path.join(HLS_DIR, streamId);
        const playlistPath = path.join(outputDir, 'playlist.m3u8');
        const initPath = path.join(outputDir, 'init.mp4');
        const segmentPath = path.join(outputDir, 'segment%d.mp4');

        const streamData = await getYoutubeStreamUrl(youtubeUrl, quality);

        if (fs.existsSync(outputDir)) {
            await ctx.services.hls.cleanupStreamDir(streamId, outputDir);
        }
        fs.mkdirSync(outputDir, { recursive: true });

        const ffmpegArgs = [];
        if (startTime && startTime > 0) ffmpegArgs.push('-ss', startTime.toFixed(3));
        ffmpegArgs.push(
            '-analyzeduration', '2000000', '-probesize', '4000000', '-readrate', '1',
            '-fflags', '+genpts+igndts+discardcorrupt',
            '-reconnect', '1', '-reconnect_streamed', '1', '-reconnect_delay_max', '5',
            '-i', streamData.url
        );
        if (streamData.hasSeparateAudio && streamData.audioUrl) {
            ffmpegArgs.push('-i', streamData.audioUrl);
        }
        ffmpegArgs.push('-map', '0:v:0');
        if (streamData.hasSeparateAudio && streamData.audioUrl) {
            ffmpegArgs.push('-map', '1:a:0');
        } else {
            ffmpegArgs.push('-map', '0:a:0');
        }
        ffmpegArgs.push(
            '-map', '-0:s', '-map_metadata', '-1', '-map_chapters', '-1', '-threads', '0',
            '-codec:a:0', 'aac', '-ac', '2', '-ab', '128000',
            '-start_at_zero', '-copyts', '-avoid_negative_ts', 'disabled',
            '-max_muxing_queue_size', '128', '-f', 'hls', '-max_delay', '2000000',
            '-hls_time', '2', '-hls_init_time', '1', '-hls_segment_type', 'fmp4',
            '-hls_fmp4_init_filename', 'init.mp4', '-start_number', '0',
            '-hls_segment_filename', segmentPath, '-hls_playlist_type', 'event',
            '-hls_list_size', '0', '-hls_flags', 'program_date_time',
            '-hls_segment_options', 'movflags=+frag_discont', '-y', playlistPath
        );

        return new Promise((resolve, reject) => {
            const bin = fs.existsSync(FFMPEG_PATH) ? FFMPEG_PATH : 'ffmpeg';
            const ffmpeg = spawn(bin, ffmpegArgs, { cwd: outputDir });
            let ffmpegError = '', playlistCreated = false, processExited = false;

            const processTimeout = setTimeout(() => {
                if (!playlistCreated && !processExited) {
                    ffmpeg.kill('SIGKILL');
                    reject(new Error('Timeout creating HLS stream'));
                }
            }, 60000);

            ffmpeg.stderr.on('data', data => {
                const output = data.toString();
                ffmpegError += output;
                if (!playlistCreated && fs.existsSync(playlistPath)) {
                    playlistCreated = true;
                    clearTimeout(processTimeout);
                    const streamInfo = {
                        id: streamId, process: ffmpeg, url: youtubeUrl, outputDir,
                        playlistPath, initPath, startTime: Date.now(), lastActivity: Date.now(),
                        clients: new Set(),
                        videoInfo: { codec: 'h264', resolution: streamData.resolution, originalQuality: quality },
                        duration: streamData.duration, originalDuration: streamData.duration,
                        seekOffset: startTime || 0, quality, actualQuality: streamData.resolution,
                        isYoutube: true, hasSeparateAudio: streamData.hasSeparateAudio, timeout: null
                    };
                    activeStreams.set(streamId, streamInfo);
                    resolve({
                        success: true, streamId,
                        playlistUrl: `/hls/${streamId}/playlist.m3u8`,
                        type: 'hls',
                        videoInfo: { codec: 'h264', resolution: streamData.resolution },
                        duration: streamData.duration, originalDuration: streamData.duration,
                        seekOffset: startTime || 0, actualQuality: streamData.resolution, isYoutube: true
                    });
                }
            });
            ffmpeg.on('close', (code) => {
                processExited = true;
                clearTimeout(processTimeout);
                const currentStream = activeStreams.get(streamId);
                if (currentStream && currentStream.process === ffmpeg) activeStreams.delete(streamId);
                if (!playlistCreated) reject(new Error(`FFmpeg exited with code ${code}: ${ffmpegError}`));
            });
            ffmpeg.on('error', (err) => {
                processExited = true;
                clearTimeout(processTimeout);
                const currentStream = activeStreams.get(streamId);
                if (currentStream && currentStream.process === ffmpeg) activeStreams.delete(streamId);
                if (!playlistCreated) reject(err);
            });
        });
    }

    return { getYoutubeStreamUrl, createYoutubeHLSStream };
}

module.exports = { createYoutubeService };