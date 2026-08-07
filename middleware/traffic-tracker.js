// Middleware для учёта трафика HLS-сегментов
function createTrafficTracker(ctx) {
    const traffic = ctx.services.traffic;

    return (req, res, next) => {
        // Пропускаем плейлисты — их не считаем
        if (req.path.endsWith('.m3u8')) {
            return next();
        }

        let bytesWritten = 0;
        const clientId = req.clientId;

        // Перехватываем res.write — сюда express.static пишет chunks файла
        const originalWrite = res.write;
        res.write = function (chunk, encoding, callback) {
            if (chunk) {
                bytesWritten += Buffer.isBuffer(chunk)
                    ? chunk.length
                    : Buffer.byteLength(chunk, encoding);
            }
            return originalWrite.call(this, chunk, encoding, callback);
        };

        // Перехватываем res.end — финальный chunk
        const originalEnd = res.end;
        res.end = function (chunk, encoding, callback) {
            if (chunk) {
                bytesWritten += Buffer.isBuffer(chunk)
                    ? chunk.length
                    : Buffer.byteLength(chunk, encoding);
            }
            return originalEnd.call(this, chunk, encoding, callback);
        };

        // После завершения ответа — добавляем трафик
        res.on('finish', () => {
            if (res.statusCode >= 200 && res.statusCode < 300 && bytesWritten > 0) {
                traffic.addClientTraffic(clientId, bytesWritten);
            }
        });

        next();
    };
}

module.exports = { createTrafficTracker };