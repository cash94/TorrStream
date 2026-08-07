const { Router } = require('express');
const asyncHandler = require('../lib/async-handler.js');

function createSpeedtestRoutes(ctx) {
    const router = Router();

    // Отключаем compression для speedtest
    router.use((req, res, next) => {
        res.setHeader('Content-Encoding', 'identity');
        req.headers['accept-encoding'] = 'identity';
        next();
    });

    // GET /api/speedtest/download/:id — генерация тестового файла
    router.get('/download/:id', (req, res) => {
        const testId = req.params.id;
        const TEST_SIZE = 200 * 1024 * 1024; // 200 MB
        console.log(`📊 SpeedTest: запрос тестового файла ${testId}, размер ${TEST_SIZE} байт`);

        res.setHeader('Content-Type', 'application/octet-stream');
        res.setHeader('Content-Length', TEST_SIZE);
        res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
        res.setHeader('Pragma', 'no-cache');
        res.setHeader('Expires', '0');
        res.setHeader('X-Test-Id', testId);

        const CHUNK_SIZE = 256 * 1024;
        let sent = 0;
        let isClientConnected = true;

        req.on('close', () => {
            isClientConnected = false;
            console.log(`📊 SpeedTest: клиент отключился ${testId}, отправлено ${sent} байт`);
        });

        function sendChunk() {
            if (!isClientConnected) return;
            const remaining = TEST_SIZE - sent;
            if (remaining <= 0) {
                console.log(`📊 SpeedTest: отправка завершена для ${testId}, всего ${sent} байт`);
                res.end();
                return;
            }
            const chunkSize = Math.min(CHUNK_SIZE, remaining);
            const buffer = Buffer.alloc(chunkSize);
            for (let i = 0; i < chunkSize; i++) {
                buffer[i] = (i & 0xFF);
            }
            const canContinue = res.write(buffer);
            sent += chunkSize;
            if (canContinue) {
                setImmediate(sendChunk);
            } else {
                res.once('drain', () => setImmediate(sendChunk));
            }
        }
        sendChunk();
    });

    // GET /api/speedtest/measure-torrserver — серверный замер скорости
    router.get('/measure-torrserver', asyncHandler(async (req, res) => {
        const torrServerUrl = req.query.url;
        const TIMEOUT_MS = 20000;
        const TEST_FILE_SIZE = 200 * 1024 * 1024;

        if (!torrServerUrl) {
            return res.status(400).json({ error: 'URL не указан' });
        }

        const cleanUrl = torrServerUrl.replace(/\/$/, '');
        const testUrl = `${cleanUrl}/download/200`;
        console.log(`📊 SpeedTest: серверный замер ${testUrl}`);

        const startTime = Date.now();
        let receivedLength = 0;
        let timedOut = false;

        const timeoutId = setTimeout(() => {
            timedOut = true;
            console.log(`⏱️ Таймаут 20 секунд, получено ${(receivedLength / (1024 * 1024)).toFixed(0)} MB`);
        }, TIMEOUT_MS);

        const authHeader = req.headers.authorization;
        const headers = {};
        if (authHeader) headers['Authorization'] = authHeader;

        const response = await fetch(testUrl, { method: 'GET', headers });
        if (!response.ok) {
            clearTimeout(timeoutId);
            if (response.status === 401) {
                return res.status(401).json({ error: 'Ошибка авторизации TorrServer' });
            }
            return res.status(response.status).json({ error: `HTTP ${response.status}` });
        }

        const reader = response.body.getReader();
        while (!timedOut) {
            const result = await reader.read();
            if (result.done) break;
            receivedLength += result.value.length;
        }
        clearTimeout(timeoutId);

        const endTime = Date.now();
        const durationSec = (endTime - startTime) / 1000;
        let speedMbps = 0;
        let speedBps = 0;
        if (durationSec > 0 && receivedLength > 0) {
            speedBps = receivedLength / durationSec;
            speedMbps = (speedBps * 8) / (1024 * 1024);
        }

        console.log(`📊 SpeedTest: серверный замер завершен, скорость ${speedMbps.toFixed(2)} Mbps, получено ${(receivedLength / (1024 * 1024)).toFixed(0)} MB за ${durationSec.toFixed(1)}с`);

        res.json({
            success: true,
            speedMbps: speedMbps.toFixed(2) + ' Mbps',
            speedBytesPerSec: speedBps,
            durationMs: endTime - startTime,
            bytesReceived: receivedLength,
            timeoutReached: timedOut,
            testCompleted: receivedLength >= TEST_FILE_SIZE
        });
    }));

    return router;
}

module.exports = { createSpeedtestRoutes };