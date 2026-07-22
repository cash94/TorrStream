// workers/ffprobe-processor.js - Воркер для вызовов ffprobe
const { parentPort } = require('worker_threads');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');

// Определяем пути к FFprobe (копируем из server.js)
const isWindows = process.platform === 'win32';
const isMac = process.platform === 'darwin';

const FFMPEG_PATHS = {
    windows: {
        ffprobe: 'C:\\Vidaa\\ffmpeg\\ffprobe.exe'
    },
    mac: {
        ffprobe: '/opt/Vidaa/ffmpeg/ffprobe'
    },
    linux: {
        ffprobe: '/opt/Vidaa/ffmpeg/ffprobe'
    }
};

let FFPROBE_PATH;
if (isWindows) {
    FFPROBE_PATH = FFMPEG_PATHS.windows.ffprobe;
} else if (isMac) {
    FFPROBE_PATH = FFMPEG_PATHS.mac.ffprobe;
} else {
    FFPROBE_PATH = FFMPEG_PATHS.linux.ffprobe;
}

parentPort.on('message', (task) => {
    try {
        if (task.type === 'probe') {
            const args = [
                '-v', 'quiet',
                '-print_format', 'json',
                '-show_format',
                '-show_streams',
                task.inputUrl
            ];

            const ffprobe = fs.existsSync(FFPROBE_PATH)
                ? spawn(FFPROBE_PATH, args)
                : spawn('ffprobe', args);

            let output = '';
            ffprobe.stdout.on('data', data => output += data.toString());

            ffprobe.on('close', (code) => {
                if (code === 0 && output) {
                    try {
                        const parsed = JSON.parse(output);
                        parentPort.postMessage({
                            success: true,
                            data: parsed
                        });
                    } catch (e) {
                        parentPort.postMessage({
                            success: false,
                            error: 'Failed to parse JSON'
                        });
                    }
                } else {
                    parentPort.postMessage({
                        success: false,
                        error: `FFprobe exited with code ${code}`
                    });
                }
            });

            ffprobe.on('error', (err) => {
                parentPort.postMessage({
                    success: false,
                    error: err.message
                });
            });

            // Таймаут 15 секунд
            setTimeout(() => {
                ffprobe.kill('SIGKILL');
                parentPort.postMessage({
                    success: false,
                    error: 'FFprobe timeout'
                });
            }, 15000);
        }

        if (task.type === 'probeStreams') {
            const args = [
                '-v', 'quiet',
                '-print_format', 'json',
                '-show_streams',
                '-select_streams', task.streamType || 'a',
                task.inputUrl
            ];

            const ffprobe = fs.existsSync(FFPROBE_PATH)
                ? spawn(FFPROBE_PATH, args)
                : spawn('ffprobe', args);

            let output = '';
            ffprobe.stdout.on('data', data => output += data.toString());

            ffprobe.on('close', (code) => {
                if (code === 0 && output) {
                    try {
                        const parsed = JSON.parse(output);
                        parentPort.postMessage({
                            success: true,
                            data: parsed
                        });
                    } catch (e) {
                        parentPort.postMessage({
                            success: false,
                            error: 'Failed to parse JSON'
                        });
                    }
                } else {
                    parentPort.postMessage({
                        success: false,
                        error: `FFprobe exited with code ${code}`
                    });
                }
            });

            ffprobe.on('error', (err) => {
                parentPort.postMessage({
                    success: false,
                    error: err.message
                });
            });

            setTimeout(() => {
                ffprobe.kill('SIGKILL');
                parentPort.postMessage({
                    success: false,
                    error: 'FFprobe timeout'
                });
            }, 10000);
        }
    } catch (error) {
        parentPort.postMessage({
            success: false,
            error: error.message
        });
    }
});