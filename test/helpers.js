/**
 * Отдельный сервер для проверок: своя папка данных, свой порт, без TorrServer.
 * Рабочие данные и рабочий сервер не затрагиваются.
 */
const { spawn } = require('child_process');
const http = require('http');
const net = require('net');
const fs = require('fs');
const os = require('os');
const path = require('path');

const freePort = () => new Promise((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
});

function request(port, method, p, { body, headers, from, raw } = {}) {
    return new Promise((resolve, reject) => {
        const h = Object.assign({}, headers);
        // Запрос «снаружи» — как его передал бы nginx на этой же машине
        if (from) h['X-Forwarded-For'] = from;
        let data = null;
        if (body !== undefined) {
            data = raw ? body : JSON.stringify(body);
            h['Content-Type'] = h['Content-Type'] || 'application/json';
            h['Content-Length'] = Buffer.byteLength(data);
        }
        const r = http.request({ host: '127.0.0.1', port, method, path: p, headers: h, timeout: 30000 }, (res) => {
            const chunks = [];
            res.on('data', (d) => chunks.push(d));
            res.on('end', () => {
                const text = Buffer.concat(chunks).toString('utf8');
                let json = null;
                try { json = JSON.parse(text); } catch (e) { }
                resolve({ status: res.statusCode, headers: res.headers, json, text });
            });
        });
        r.on('error', reject);
        r.on('timeout', () => r.destroy(new Error('timeout')));
        r.end(data);
    });
}

async function startServer(env) {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'torrstream-test-'));
    fs.mkdirSync(path.join(home, 'hls'));
    const port = await freePort();
    const logFile = path.join(home, 'server.log');
    const log = fs.openSync(logFile, 'w');
    // TORRSTREAM_BIN — те же проверки на готовой сборке (Rust)
    const bin = process.env.TORRSTREAM_BIN;
    const child = spawn(bin || process.execPath, bin ? [] : ['server.js'], {
        cwd: path.join(__dirname, '..'),
        stdio: ['ignore', log, log],
        env: Object.assign({}, process.env, {
            PORT: String(port), TORRSTREAM_HOME: home, TORRSTREAM_DB: path.join(home, 'test.db'),
            HLS_DIR: path.join(home, 'hls'), HLS_RAM_MB: '16', TORRSERVER_PATH: path.join(home, 'none.exe')
        }, env)
    });
    const rq = (method, p, opts) => request(port, method, p, opts);
    for (let i = 0; ; i++) {
        if (child.exitCode !== null || i > 120) throw new Error('Сервер не поднялся: ' + fs.readFileSync(logFile, 'utf8').slice(-2000));
        try { if ((await rq('GET', '/api/version')).status === 200) break; } catch (e) { }
        await new Promise((r) => setTimeout(r, 250));
    }
    return {
        port, home, rq,
        log: () => fs.readFileSync(logFile, 'utf8'),
        async stop() {
            const done = new Promise((r) => child.once('exit', r));
            child.kill();
            await done;
            fs.closeSync(log);
            fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
        }
    };
}

module.exports = { startServer, freePort };
