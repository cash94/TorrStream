/**
 * Запуск ffprobe напрямую, без worker_threads.
 *
 * Прежде вызовы шли через пул воркеров (workers/ffprobe-processor.js), хотя
 * spawn и так асинхронный — поток ничего не разгружал. Хуже того, таймер
 * таймаута в воркере не снимался: через 15 с после успешной пробы воркер слал
 * второе сообщение {success:false,'FFprobe timeout'}, и его получала уже
 * СЛЕДУЮЩАЯ задача на этом воркере. Отсюда случайные пустые пробы, а вместе с
 * ними — потерянные side_data Dolby Vision.
 *
 * Здесь один промис на один процесс, таймер снимается на close, одновременных
 * процессов не больше MAX_CONCURRENT.
 */
const { spawn } = require('child_process');
const fs = require('fs');

const MAX_CONCURRENT = 4;

// Входы ffprobe/ffmpeg ограничиваем сетевыми протоколами: иначе url вида
// file:///etc/passwd или concat:... из запроса читал бы локальные файлы.
const INPUT_PROTOCOLS = 'http,https,tcp,tls,crypto,httpproxy';

function isAllowedInputUrl(url) {
  try {
    const u = new URL(url);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch (e) {
    return false;
  }
}

function createFfprobe(ffprobePath) {
  let bin = null;
  function resolveBin() {
    if (bin === null) bin = fs.existsSync(ffprobePath) ? ffprobePath : 'ffprobe';
    return bin;
  }

  let active = 0;
  const waiting = [];

  function acquire() {
    if (active < MAX_CONCURRENT) {
      active++;
      return Promise.resolve();
    }
    return new Promise((resolve) => waiting.push(resolve));
  }

  function release() {
    const next = waiting.shift();
    if (next) next();
    else active--;
  }

  /**
   * @param {string[]} args аргументы без входного url
   * @param {string} inputUrl
   * @param {number} timeoutMs
   * @returns {Promise<object>} разобранный JSON вывода
   */
  async function runJson(args, inputUrl, timeoutMs) {
    if (!isAllowedInputUrl(inputUrl)) throw new Error('Недопустимый протокол входного URL');
    await acquire();
    try {
      // Чтение идёт по сети (TorrServer), поэтому вставшее на холодной раздаче
      // соединение — обычное дело. Без rw_timeout такое чтение молча висит до
      // SIGKILL; с ним ffprobe замечает застой и по -reconnect переоткрывает
      // запрос с того же места, вместо того чтобы потерять всю попытку.
      // Дедлайн попытки остаётся за таймером ниже, поэтому rw_timeout берём
      // заметно меньше него — иначе он просто никогда не сработает.
      const rwTimeoutUs = Math.round(timeoutMs / 3) * 1000;
      return await new Promise((resolve, reject) => {
        const proc = spawn(resolveBin(), [
          '-v', 'quiet', '-protocol_whitelist', INPUT_PROTOCOLS,
          '-reconnect', '1', '-reconnect_streamed', '1',
          '-reconnect_on_network_error', '1', '-reconnect_delay_max', '2',
          '-rw_timeout', String(rwTimeoutUs),
          '-print_format', 'json', ...args, inputUrl
        ]);
        const chunks = [];
        let settled = false;
        const finish = (err, value) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (err) reject(err); else resolve(value);
        };
        const timer = setTimeout(() => {
          try { proc.kill('SIGKILL'); } catch (e) { }
          finish(new Error('FFprobe timeout'));
        }, timeoutMs);

        proc.stdout.on('data', (d) => chunks.push(d));
        proc.on('error', (err) => finish(err));
        proc.on('close', (code) => {
          if (code !== 0) return finish(new Error(`FFprobe exited with code ${code}`));
          try {
            finish(null, JSON.parse(Buffer.concat(chunks).toString('utf8')));
          } catch (e) {
            finish(new Error('Failed to parse JSON'));
          }
        });
      });
    } finally {
      release();
    }
  }

  return {
    /** Полная проба: format + streams (включая side_data_list с DOVI). */
    probe(inputUrl, timeoutMs = 15000) {
      return runJson(['-show_format', '-show_streams'], inputUrl, timeoutMs);
    },
    /** Только потоки указанного типа ('a', 'v:0', ...). */
    probeStreams(inputUrl, streamType = 'a', timeoutMs = 10000) {
      return runJson(['-show_streams', '-select_streams', streamType], inputUrl, timeoutMs);
    },
    /** Только format (длительность). */
    probeFormat(inputUrl, timeoutMs = 10000) {
      return runJson(['-show_format'], inputUrl, timeoutMs);
    }
  };
}

module.exports = { createFfprobe, isAllowedInputUrl, INPUT_PROTOCOLS };
