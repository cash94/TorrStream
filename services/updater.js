/**
 * Обновление сервера из админки.
 *
 * Новая версия описана файлом TorrStream-version.json в релизе #vidaa (его
 * выкладывает tools/release-manifest.py вместе с архивами): номер версии, что
 * нового, а для каждой системы — архив, имя сборки в нём и их sha256.
 *
 * Установка: скачать архив своей системы → сверить sha256 архива и сборки →
 * проверить, что сборка запускается (`--version`) → положить рядом как .new →
 * переименовать текущую в .old (запущенный exe переименовать можно даже на
 * Windows, перезаписать — нет) → .new на её место → перезапуск:
 *  - служба systemd (Linux) или launchd (macOS) поднимет сервер сама — просто выходим;
 *  - иначе (Windows, ручной запуск) запускаем новую сборку отдельным процессом
 *    с паузой, чтобы старый успел освободить порт, и выходим.
 * Прежняя версия остаётся .old — «Вернуть прежнюю версию» меняет их местами.
 *
 * Сервер на Android обновляется своим приложением (кнопка и автоустановка там),
 * запуск из исходников (`node server.js`) — не обновляется вовсе.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');

const MANIFEST_URL = process.env.TORRSTREAM_UPDATE_URL ||
    'https://github.com/cash94/cash94.github.io/releases/download/%23vidaa/TorrStream-version.json';
const CHECK_EVERY_MS = 30 * 60 * 1000;
const FIRST_CHECK_MS = 2 * 60 * 1000;
// Автоустановка — ночью, когда никто не смотрит (местное время сервера)
const AUTO_HOURS = [3, 4, 5];
const KEY_AUTO = 'update_auto';
const KEY_PREV = 'update_prev_version';

/** «TorrStream.1.0.51» → [1, 0, 51] */
function parseVersion(v) {
    const m = String(v || '').match(/(\d+)\.(\d+)\.(\d+)/);
    return m ? [+m[1], +m[2], +m[3]] : null;
}
function newer(a, b) {
    const x = parseVersion(a), y = parseVersion(b);
    if (!x || !y) return false;
    for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i];
    return false;
}

/** Ключ системы в манифесте: windows-x64, linux-arm64, linux-arm, darwin-arm64… */
function platformKey() {
    const p = process.platform === 'win32' ? 'windows' : process.platform;
    return `${p}-${process.arch}`;
}

// Заголовок исполняемого файла: та ли система и процессор
function checkBinaryHeader(buf) {
    const key = platformKey();
    if (key.startsWith('windows')) return buf[0] === 0x4d && buf[1] === 0x5a;   // MZ
    if (key.startsWith('linux')) {
        if (buf.readUInt32BE(0) !== 0x7f454c46) return false;                  // \x7fELF
        const machine = buf.readUInt16LE(18);
        return ({ 'linux-x64': 62, 'linux-arm64': 183, 'linux-arm': 40 })[key] === machine;
    }
    if (key.startsWith('darwin')) {
        if (buf.readUInt32LE(0) !== 0xfeedfacf) return false;                  // Mach-O 64
        const cpu = buf.readUInt32LE(4);
        return ({ 'darwin-x64': 0x01000007, 'darwin-arm64': 0x0100000c })[key] === cpu;
    }
    return false;
}

const sha256File = (file) => new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    fs.createReadStream(file).on('data', (d) => h.update(d)).on('end', () => resolve(h.digest('hex'))).on('error', reject);
});

function createUpdaterService(ctx) {
    const { activeStreams, version } = ctx;
    const repos = ctx.repos;
    const exe = process.execPath;
    const updateDir = path.join(ctx.config.APP_DIR, 'update');

    const state = {
        latest: null, notes: [], checkedAt: 0, error: null,
        busy: false, step: null, progress: -1, manifest: null
    };

    /** Как сервер запущен — от этого зависит, можно ли и как перезапуститься */
    function mode() {
        if (process.platform === 'android' || process.env.TORRSTREAM_ANDROID) return 'android';
        if (!process.pkg) return 'source';
        if (process.platform === 'win32') return 'windows';
        // systemd выставляет INVOCATION_ID, launchd — родитель с pid 1
        if (process.platform === 'linux' && process.env.INVOCATION_ID) return 'service';
        if (process.platform === 'darwin' && process.ppid === 1) return 'service';
        return 'manual';
    }

    function canSelfUpdate() {
        const m = mode();
        if (m === 'android' || m === 'source') return false;
        try { fs.accessSync(path.dirname(exe), fs.constants.W_OK); } catch (e) { return false; }
        return true;
    }

    const auto = () => repos.meta.get(KEY_AUTO) === '1';

    function publicState() {
        const m = mode();
        const old = exe + '.old';
        return {
            current: version,
            latest: state.latest,
            available: !!state.latest && newer(state.latest, version),
            notes: state.notes,
            checkedAt: state.checkedAt,
            error: state.error,
            busy: state.busy,
            step: state.step,
            progress: state.progress,
            mode: m,
            canSelfUpdate: canSelfUpdate(),
            platform: platformKey(),
            auto: auto(),
            autoHours: AUTO_HOURS,
            activeStreams: activeStreams.size,
            rollback: m !== 'android' && m !== 'source' && fs.existsSync(old)
                ? { version: repos.meta.get(KEY_PREV) || null } : null
        };
    }

    async function fetchJson(url) {
        const r = await fetch(url + (url.includes('?') ? '&' : '?') + 't=' + Date.now(), {
            headers: { 'User-Agent': 'TorrStream-server' }, signal: AbortSignal.timeout(20000)
        });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.json();
    }

    async function check() {
        try {
            const m = await fetchJson(MANIFEST_URL);
            if (!parseVersion(m.version)) throw new Error('в описании версии нет номера');
            state.manifest = m;
            state.latest = m.version;
            state.notes = Array.isArray(m.notes) ? m.notes.slice(0, 30).map(String) : [];
            state.error = null;
        } catch (e) {
            state.error = 'Не удалось проверить обновление: ' + e.message;
        }
        state.checkedAt = Date.now();
        return publicState();
    }

    async function download(url, dest, expectSize) {
        const r = await fetch(url, { headers: { 'User-Agent': 'TorrStream-server' }, signal: AbortSignal.timeout(30 * 60 * 1000) });
        if (!r.ok || !r.body) throw new Error(`скачивание: HTTP ${r.status}`);
        const total = Number(r.headers.get('content-length')) || expectSize || 0;
        const out = fs.createWriteStream(dest);
        let got = 0;
        try {
            for await (const chunk of r.body) {
                got += chunk.length;
                if (total) state.progress = Math.min(99, Math.floor(got * 100 / total));
                if (!out.write(chunk)) await new Promise((res) => out.once('drain', res));
            }
        } finally {
            await new Promise((res) => out.end(res));
        }
    }

    const run = (file, args, timeout = 30000) => new Promise((resolve, reject) => {
        execFile(file, args, { timeout, windowsHide: true }, (err, stdout, stderr) => {
            if (err) return reject(new Error((stderr || err.message || '').toString().trim().slice(0, 300)));
            resolve(String(stdout));
        });
    });

    /** Запустить сервер заново: служба поднимет сама, иначе — отдельным процессом */
    function restart() {
        const m = mode();
        console.log(`🔄 Перезапуск сервера для обновления (${m})...`);
        if (m === 'windows') {
            // ping — пауза ~2 с, пока этот процесс освобождает порт; start —
            // новое окно консоли, как при запуске двойным щелчком
            const cmd = `ping -n 3 127.0.0.1 >nul & start "TorrStream" "${exe}"`;
            spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${cmd}"`], {
                cwd: process.cwd(), detached: true, stdio: 'ignore', windowsHide: true, windowsVerbatimArguments: true
            }).unref();
        } else if (m === 'manual') {
            const log = path.join(ctx.config.APP_DIR, 'server.log');
            const q = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
            spawn('/bin/sh', ['-c', `sleep 2; exec ${q(exe)} >> ${q(log)} 2>&1`], {
                cwd: process.cwd(), detached: true, stdio: 'ignore', env: process.env
            }).unref();
        }
        // Ответ админке уходит, затем выход (exit → shutdown: ffmpeg, БД, TorrServer)
        setTimeout(() => process.exit(0), 800).unref?.();
    }

    async function install({ reason = 'admin' } = {}) {
        if (state.busy) throw new Error('Обновление уже идёт');
        if (!canSelfUpdate()) throw new Error(mode() === 'android'
            ? 'Сервер на Android обновляется в приложении TorrStream Server'
            : 'Этот сервер нельзя обновить отсюда (запущен из исходников или нет прав на папку)');
        state.busy = true;
        state.error = null;
        state.progress = -1;
        let zipPath = null;
        try {
            state.step = 'Проверяю версию';
            await check();
            if (state.error) throw new Error(state.error);
            if (!newer(state.latest, version)) throw new Error('Уже установлена последняя версия');
            const asset = state.manifest.assets && state.manifest.assets[platformKey()];
            if (!asset || !asset.zip || !asset.file || !asset.sha256) throw new Error(`В релизе нет сборки для ${platformKey()}`);

            await fs.promises.mkdir(updateDir, { recursive: true });
            zipPath = path.join(updateDir, path.basename(asset.zip));
            const zipUrl = asset.url || new URL(asset.zip, MANIFEST_URL).href;
            if (!/^https:/i.test(zipUrl)) throw new Error('Сборка должна скачиваться по https');
            if (!asset.zipSha256) throw new Error('В описании версии нет контрольной суммы архива');
            state.step = `Скачиваю ${state.latest}`;
            state.progress = 0;
            await download(zipUrl, zipPath, asset.zipSize);
            state.progress = -1;
            if (await sha256File(zipPath) !== asset.zipSha256) {
                throw new Error('Архив повреждён (sha256 не совпал) — попробуйте ещё раз');
            }

            state.step = 'Распаковываю';
            const AdmZip = require('adm-zip');
            const entry = new AdmZip(zipPath).getEntry(asset.file);
            if (!entry) throw new Error(`В архиве нет ${asset.file}`);
            const bin = entry.getData();
            await fs.promises.unlink(zipPath).catch(() => { });
            if (crypto.createHash('sha256').update(bin).digest('hex') !== asset.sha256) {
                throw new Error('Сборка в архиве не совпала с описанием версии');
            }
            if (!checkBinaryHeader(bin)) throw new Error(`Сборка не для этой системы (${platformKey()})`);

            const next = exe + '.new';
            await fs.promises.writeFile(next, bin, { mode: 0o755 });
            if (process.platform !== 'win32') await fs.promises.chmod(next, 0o755);
            if (process.platform === 'darwin') {
                // Скачанной не нашим кодом сборке нужна подпись (ad-hoc), как в установщике
                await run('/usr/bin/xattr', ['-c', next]).catch(() => { });
                await run('/usr/bin/codesign', ['--force', '--sign', '-', next]).catch((e) => {
                    throw new Error('Не удалось подписать сборку: ' + e.message);
                });
            }

            state.step = 'Проверяю, что новая версия запускается';
            const out = await run(next, ['--version'], 60000).catch((e) => {
                throw new Error('Новая версия не запускается: ' + e.message);
            });
            if (!out.includes(state.latest)) throw new Error(`Новая сборка сообщила другую версию: ${out.trim().slice(0, 60)}`);

            state.step = 'Заменяю файл';
            const old = exe + '.old';
            await fs.promises.unlink(old).catch(() => { });
            await fs.promises.rename(exe, old);
            try {
                await fs.promises.rename(next, exe);
            } catch (e) {
                await fs.promises.rename(old, exe).catch(() => { });
                throw new Error('Не удалось заменить файл сервера: ' + e.message);
            }
            repos.meta.set(KEY_PREV, version);
            console.log(`✅ Сервер обновлён ${version} → ${state.latest} (${reason}), прежняя версия: ${old}`);
            state.step = 'Перезапуск';
            restart();
            return publicState();
        } catch (e) {
            state.error = e.message;
            state.step = null;
            state.busy = false;
            state.progress = -1;
            // Недокачанное и непроверенное не оставляем
            if (zipPath) fs.promises.unlink(zipPath).catch(() => { });
            fs.promises.unlink(exe + '.new').catch(() => { });
            console.error('❌ Обновление сервера:', e.message);
            throw e;
        }
    }

    /** Вернуть прежнюю версию (.old) и перезапуститься */
    async function rollback() {
        if (state.busy) throw new Error('Идёт обновление');
        if (!canSelfUpdate()) throw new Error('Этот сервер нельзя обновлять отсюда');
        const old = exe + '.old';
        if (!fs.existsSync(old)) throw new Error('Прежней версии нет');
        state.busy = true;
        state.step = 'Возвращаю прежнюю версию';
        const tmp = exe + '.swap';
        try {
            await fs.promises.unlink(tmp).catch(() => { });
            await fs.promises.rename(exe, tmp);
            await fs.promises.rename(old, exe);
            await fs.promises.rename(tmp, old);
        } catch (e) {
            if (!fs.existsSync(exe) && fs.existsSync(tmp)) await fs.promises.rename(tmp, exe).catch(() => { });
            state.busy = false;
            state.step = null;
            throw new Error('Не удалось вернуть прежнюю версию: ' + e.message);
        }
        repos.meta.set(KEY_PREV, version);
        console.log(`↩️ Возвращена прежняя версия сервера (была ${version})`);
        state.step = 'Перезапуск';
        restart();
        return publicState();
    }

    function setAuto(on) {
        repos.meta.set(KEY_AUTO, on ? '1' : '0');
        return publicState();
    }

    // Проверка раз в полчаса; автоустановка — ночью и только без просмотров
    async function tick() {
        if (mode() === 'source' || state.busy) return;
        await check();
        const st = publicState();
        if (st.available && st.auto && st.canSelfUpdate && AUTO_HOURS.includes(new Date().getHours()) && activeStreams.size === 0) {
            install({ reason: 'автоустановка' }).catch(() => { });
        }
    }
    const firstTimer = setTimeout(() => { tick(); }, FIRST_CHECK_MS);
    const timer = setInterval(() => { tick(); }, CHECK_EVERY_MS);
    firstTimer.unref?.();
    timer.unref?.();
    // Хвосты прерванной установки
    if (process.pkg) fs.promises.unlink(exe + '.new').catch(() => { });

    return {
        state: publicState,
        check,
        install,
        rollback,
        setAuto,
        stop() { clearTimeout(firstTimer); clearInterval(timer); }
    };
}

module.exports = { createUpdaterService, parseVersion, newer, platformKey, checkBinaryHeader };
