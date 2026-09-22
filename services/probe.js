const crypto = require('crypto');

/**
 * Единая проба файла (ffprobe -show_format -show_streams).
 *
 * Прежде на одно включение приходилось три пробы по сети:
 *   /api/file/info      — полная проба,
 *   /hls/stream         — ещё одна полная (ffprobeJson),
 *   /hls/stream         — отдельная проба аудиодорожек (probeStreams 'a'),
 * плюс /video-info добавлял ещё две. На TorrServer каждая такая проба — это
 * повторное скачивание кусков раздачи, то есть секунды ожидания.
 *
 * Здесь проба одна: она кладётся в память и в БД, а дорожки, длительность,
 * кодек и master-плейлист считаются уже из неё.
 *
 * Ключ для файла TorrServer — ts:<hash>:<fileId>: содержимое раздачи
 * неизменно, поэтому такая проба не устаревает и переживает перезапуск.
 * Для прочих адресов ключ url:<sha1> и срок жизни неделя.
 */

// /play/<hash>/<fileId> — формат ссылки TorrServer
const TORRSERVER_PLAY_RE = /\/play\/([A-Za-z0-9]{8,64})\/(\d+)/;
const URL_KEY_TTL_MS = 7 * 24 * 60 * 60 * 1000;
// Таймаут повторной пробы: раздача уже прогрета первой попыткой, но на редких
// сидах и больших MKV голова файла может собираться и дольше 15 с.
const RETRY_TIMEOUT_MS = 40000;

function probeKey(inputUrl) {
    const match = TORRSERVER_PLAY_RE.exec(inputUrl);
    if (match) return `ts:${match[1].toLowerCase()}:${match[2]}`;
    return `url:${crypto.createHash('sha1').update(inputUrl).digest('hex')}`;
}

function createProbeService(ctx) {
    const { repos, ffprobe, ffprobeCache } = ctx;

    // Сколько проб одного и того же файла идут параллельно — столько же
    // запросов к TorrServer. Клиент дёргает /api/file/info и /hls/stream
    // почти одновременно, поэтому вторая ждёт первую.
    const inFlight = new Map();

    function fromMemory(key) {
        return ffprobeCache.get(key) || null;
    }

    function fromDb(key) {
        const row = repos.probes.getRaw(key);
        if (!row) return null;
        if (key.startsWith('url:') && row.cachedAt && Date.now() - row.cachedAt > URL_KEY_TTL_MS) {
            repos.probes.delete(key);
            return null;
        }
        try {
            return JSON.parse(row.payload);
        } catch (e) {
            repos.probes.delete(key);
            return null;
        }
    }

    function isUsable(data) {
        return !!(data && Array.isArray(data.streams) && data.streams.length > 0);
    }

    /**
     * Проба с одним повтором.
     *
     * Первая проба обычно приходится на холодную раздачу: TorrServer ещё ищет
     * пиров и тянет голову файла, и ffprobe упирается в таймаут. Скачанные
     * куски при этом остаются в кэше TorrServer, поэтому повтор проходит почти
     * мгновенно — то есть первая попытка заодно работает прогревом. Раньше
     * прогревом служил сам человек: /api/file/info отдавал 500, и всё
     * получалось со второго запуска.
     *
     * @returns {Promise<object|null>} null, если не удались обе попытки
     */
    async function runProbe(inputUrl) {
        try {
            const first = await ffprobe.probe(inputUrl);
            if (isUsable(first)) return first;
            console.warn('[probe] первая проба без потоков, пробуем ещё раз');
        } catch (e) {
            console.warn(`[probe] первая проба не удалась (${e.message}), пробуем ещё раз`);
        }
        try {
            const second = await ffprobe.probe(inputUrl, RETRY_TIMEOUT_MS);
            if (isUsable(second)) return second;
            console.warn('[probe] ffprobe не смог разобрать файл: в пробе нет потоков');
        } catch (e) {
            console.warn(`[probe] ffprobe не смог разобрать файл: ${e.message}`);
        }
        return null;
    }

    /**
     * Полная проба файла. Порядок: память → БД → ffprobe.
     * @returns {Promise<object|null>} null, если проба не удалась
     */
    function get(inputUrl) {
        const key = probeKey(inputUrl);

        const cached = fromMemory(key);
        if (cached) return Promise.resolve(cached);

        const stored = fromDb(key);
        if (stored) {
            ffprobeCache.set(key, stored);
            return Promise.resolve(stored);
        }

        const running = inFlight.get(key);
        if (running) return running;

        const task = runProbe(inputUrl).then((data) => {
            if (data) {
                ffprobeCache.set(key, data);
                try {
                    repos.probes.set(key, JSON.stringify(data));
                } catch (e) {
                    console.error('[probe] Не удалось сохранить пробу:', e.message);
                }
                return data;
            }
            return null;
        }).finally(() => {
            inFlight.delete(key);
        });

        inFlight.set(key, task);
        return task;
    }

    // ---- Производные данные (без обращения к сети) ----

    function videoStream(probe) {
        return probe?.streams?.find(s => s.codec_type === 'video') || null;
    }

    /** Аудиодорожки в том же виде, что раньше отдавала отдельная проба. */
    function audioStreams(probe) {
        if (!probe || !Array.isArray(probe.streams)) return [];
        return probe.streams
            .filter(s => s.codec_type === 'audio')
            .map((stream, idx) => ({
                originalIndex: idx,
                codec_name: stream.codec_name,
                channels: stream.channels,
                channel_layout: stream.channel_layout,
                sample_rate: stream.sample_rate,
                bit_rate: stream.bit_rate,
                language: stream.tags?.language || 'unknown'
            }));
    }

    function duration(probe) {
        const value = parseFloat(probe?.format?.duration);
        return isFinite(value) && value > 0 ? value : null;
    }

    return { get, probeKey, videoStream, audioStreams, duration };
}

module.exports = { createProbeService, probeKey };
