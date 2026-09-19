const { spawn } = require('child_process');
const fs = require('fs');

const BINARY_CHECK_TTL = 30 * 1000;

function createBinariesService(ctx) {
    const { FFMPEG_PATH, YT_DLP_PATH } = ctx.config;

    let ffmpegCheckCache = { at: 0, ok: null };
    let ytdlpCheckCache = { at: 0, ok: null };

    function checkFfmpeg() {
        if (ffmpegCheckCache.ok !== null && Date.now() - ffmpegCheckCache.at < BINARY_CHECK_TTL) {
            return Promise.resolve(ffmpegCheckCache.ok);
        }
        return new Promise((resolve) => {
            const bin = fs.existsSync(FFMPEG_PATH) ? FFMPEG_PATH : 'ffmpeg';
            const ffmpeg = spawn(bin, ['-version']);
            ffmpeg.on('error', () => resolve(false));
            ffmpeg.on('exit', (code) => resolve(code === 0));
        }).then((ok) => {
            ffmpegCheckCache = { at: Date.now(), ok };
            return ok;
        });
    }

    function checkYtDlp() {
        if (ytdlpCheckCache.ok !== null && Date.now() - ytdlpCheckCache.at < BINARY_CHECK_TTL) {
            return Promise.resolve(ytdlpCheckCache.ok);
        }
        return new Promise((resolve) => {
            const bin = fs.existsSync(YT_DLP_PATH) ? YT_DLP_PATH : 'yt-dlp';
            const ytdlp = spawn(bin, ['--version']);
            ytdlp.on('error', () => resolve(false));
            ytdlp.on('exit', (code) => resolve(code === 0));
            ytdlp.on('close', (code) => resolve(code === 0));
        }).then((ok) => {
            ytdlpCheckCache = { at: Date.now(), ok };
            return ok;
        });
    }

    // Есть ли в сборке ffmpeg bsf dovi_rpu (FFmpeg >= 7.0, в Jellyfin-сборке есть).
    // Нужен, чтобы вырезать RPU Dolby Vision и отдать чистый HDR10. Проверяется
    // один раз: сборка во время работы не меняется.
    let doviBsfPromise = null;
    function hasDoviRpuBsf() {
        if (doviBsfPromise) return doviBsfPromise;
        doviBsfPromise = new Promise((resolve) => {
            const bin = fs.existsSync(FFMPEG_PATH) ? FFMPEG_PATH : 'ffmpeg';
            let out = '';
            const proc = spawn(bin, ['-hide_banner', '-bsfs']);
            proc.stdout.on('data', (d) => { out += d; });
            proc.on('error', () => resolve(false));
            proc.on('close', () => resolve(/^\s*dovi_rpu\s*$/m.test(out)));
        });
        return doviBsfPromise;
    }

    return { checkFfmpeg, checkYtDlp, hasDoviRpuBsf };
}

module.exports = { createBinariesService };