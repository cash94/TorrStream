const { Router } = require('express');
const asyncHandler = require('../lib/async-handler.js');

// Один заранее заполненный чанк на все загрузки. Прежде буфер 256 КБ
// заполнялся побайтно в JS на каждый чанк: 800 чанков × 256 000 итераций на
// тест — около 200 млн операций в основном потоке.
const CHUNK_SIZE = 256 * 1024;
const TEST_CHUNK = Buffer.alloc(CHUNK_SIZE);
for (let i = 0; i < CHUNK_SIZE; i++) TEST_CHUNK[i] = i & 0xFF;

function createSpeedtestRoutes(ctx) {
    const router = Router();
    const guard = ctx.services.guard;
    // 200 МБ на загрузку: чаще замер и не нужен
    const speedLimit = guard.rateLimit('speedtest', 20, 10 * 60 * 1000);

    // Отключаем compression для speedtest
    router.use((req, res, next) => {
        res.setHeader('Content-Encoding', 'identity');
        req.headers['accept-encoding'] = 'identity';
        next();
    });

    // GET /api/speedtest/download/:id — генерация тестового файла
    router.get('/download/:id', speedLimit, (req, res) => {
        const testId = String(req.params.id).replace(/[^\w.-]/g, '').slice(0, 64);
        const TEST_SIZE = 200 * 1024 * 1024; // 200 MB
        console.log(`📊 SpeedTest: запрос тестового файла ${testId}, размер ${TEST_SIZE} байт`);

        res.setHeader('Content-Type', 'application/octet-stream');
        res.setHeader('Content-Length', TEST_SIZE);
        res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
        res.setHeader('Pragma', 'no-cache');
        res.setHeader('Expires', '0');
        res.setHeader('X-Test-Id', testId);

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
            const buffer = chunkSize === CHUNK_SIZE ? TEST_CHUNK : TEST_CHUNK.subarray(0, chunkSize);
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
    router.get('/measure-torrserver', speedLimit, asyncHandler(async (req, res) => {
        const torrServerUrl = req.query.url;
        const TIMEOUT_MS = 20000;
        const TEST_FILE_SIZE = 200 * 1024 * 1024;

        if (!torrServerUrl) {
            return res.status(400).json({ error: 'URL не указан' });
        }

        const cleanUrl = (await guard.checkUpstream(req, torrServerUrl)).replace(/\/$/, '');
        const testUrl = `${cleanUrl}/download/200`;
        console.log(`📊 SpeedTest: серверный замер ${testUrl}`);

        const startTime = Date.now();
        let receivedLength = 0;
        let timedOut = false;

        const controller = new AbortController();
        const timeoutId = setTimeout(() => {
            timedOut = true;
            // Прекращаем загрузку, иначе тело докачивалось бы в фоне
            controller.abort();
            console.log(`⏱️ Таймаут 20 секунд, получено ${(receivedLength / (1024 * 1024)).toFixed(0)} MB`);
        }, TIMEOUT_MS);

        const authHeader = req.headers.authorization;
        const headers = {};
        // Только логин TorrServer (Basic). Bearer — вход в сам TorrStream, и
        // чужому адресу его не отдаём
        if (/^Basic /i.test(authHeader || '')) headers['Authorization'] = authHeader;

        let response;
        try {
            response = await fetch(testUrl, { method: 'GET', headers, redirect: 'error', signal: controller.signal });
        } catch (e) {
            clearTimeout(timeoutId);
            return res.status(502).json({ error: timedOut ? 'Таймаут подключения к TorrServer' : e.message });
        }
        if (!response.ok) {
            clearTimeout(timeoutId);
            if (response.status === 401) {
                return res.status(401).json({ error: 'Ошибка авторизации TorrServer' });
            }
            return res.status(response.status).json({ error: `HTTP ${response.status}` });
        }

        const reader = response.body.getReader();
        try {
            while (!timedOut) {
                const result = await reader.read();
                if (result.done) break;
                receivedLength += result.value.length;
            }
        } catch (e) {
            if (!timedOut) {
                clearTimeout(timeoutId);
                return res.status(502).json({ error: e.message });
            }
        }
        clearTimeout(timeoutId);
        reader.cancel().catch(() => { });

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