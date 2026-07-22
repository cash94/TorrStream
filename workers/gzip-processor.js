// workers/gzip-processor.js - Воркер для распаковки gzip файлов
const { parentPort } = require('worker_threads');
const zlib = require('zlib');
const fs = require('fs');
const { pipeline } = require('stream/promises');

parentPort.on('message', async (task) => {
    try {
        if (task.type === 'gunzip') {
            await pipeline(
                fs.createReadStream(task.inputPath),
                zlib.createGunzip(),
                fs.createWriteStream(task.outputPath)
            );
            parentPort.postMessage({ success: true });
        }
    } catch (error) {
        parentPort.postMessage({
            success: false,
            error: error.message
        });
    }
});