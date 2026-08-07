/**
 * Унифицированное JSON-хранилище на диске: один файл на ключ,
 * атомарная запись (.tmp + rename).
 *
 * Заменяет шесть продублированных троек get/save/delete в server.js
 * (clients, timecodes, fileInfoCache, audioPrefs, subtitlePrefs, history).
 */
const fs = require('fs');
const path = require('path');

// Ключ обязан быть безопасным именем файла.
// Закрывает path traversal через clientId/hash/fileId из запросов.
const SAFE_KEY = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,199}$/;

function isValidKey(key) {
  return typeof key === 'string' && SAFE_KEY.test(key);
}

function createJsonStore(dir, options = {}) {
  const label = options.label || path.basename(dir);

  function keyPath(key) {
    return path.join(dir, `${key}.json`);
  }

  function get(key) {
    if (!isValidKey(key)) return null;
    try {
      const filePath = keyPath(key);
      if (fs.existsSync(filePath)) {
        return JSON.parse(fs.readFileSync(filePath, 'utf8'));
      }
    } catch (e) {
      console.error(`[${label}] Ошибка чтения ключа ${key}:`, e.message);
    }
    return null;
  }

  function set(key, data) {
    if (!isValidKey(key)) {
      console.error(`[${label}] Отклонён некорректный ключ: ${String(key).slice(0, 50)}`);
      return false;
    }
    const filePath = keyPath(key);
    const tempPath = filePath + '.tmp';
    try {
      fs.writeFileSync(tempPath, JSON.stringify(data, null, 2));
      fs.renameSync(tempPath, filePath);
      return true;
    } catch (e) {
      console.error(`[${label}] Ошибка сохранения ключа ${key}:`, e.message);
      return false;
    }
  }

  function remove(key) {
    if (!isValidKey(key)) return false;
    try {
      const filePath = keyPath(key);
      if (fs.existsSync(filePath)) {
        fs.unlinkSync(filePath);
        return true;
      }
    } catch (e) {
      console.error(`[${label}] Ошибка удаления ключа ${key}:`, e.message);
    }
    return false;
  }

  function has(key) {
    if (!isValidKey(key)) return false;
    try {
      return fs.existsSync(keyPath(key));
    } catch (e) {
      return false;
    }
  }

  // Список всех ключей в хранилище
  function keys() {
    try {
      return fs.readdirSync(dir)
        .filter(f => f.endsWith('.json'))
        .map(f => f.slice(0, -5));
    } catch (e) {
      console.error(`[${label}] Ошибка чтения директории:`, e.message);
      return [];
    }
  }

  // Все записи: { key: data }
  function entries() {
    const result = {};
    for (const key of keys()) {
      const data = get(key);
      if (data) result[key] = data;
    }
    return result;
  }

  return { get, set, delete: remove, has, keys, entries, dir };
}

module.exports = { createJsonStore, isValidKey };
