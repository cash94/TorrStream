/**
LRU Cache с ограничением размера и TTL.
O(1) операции: Map хранит порядок вставки, удаление и повторная вставка
перемещают ключ в конец = "недавно использован".
*/
class LRUCache {
  constructor(maxSize = 1000, ttlMs = null) {
    this.maxSize = maxSize;
    this.ttlMs = ttlMs;
    this.cache = new Map();
  }

  get(key) {
    if (!this.cache.has(key)) return undefined;
    const entry = this.cache.get(key);

    // TTL проверка
    if (this.ttlMs && Date.now() - entry.timestamp > this.ttlMs) {
      this.cache.delete(key);
      return undefined;
    }

    // Перемещаем в конец Map = "недавно использован"
    this.cache.delete(key);
    this.cache.set(key, entry);

    return entry.value;
  }

  set(key, value) {
    // Если ключ уже есть, удаляем старую запись (чтобы обновить позицию)
    if (this.cache.has(key)) {
      this.cache.delete(key);
    }

    // Evict LRU если превышен лимит (первый ключ в Map = самый старый)
    while (this.cache.size >= this.maxSize) {
      const lruKey = this.cache.keys().next().value;
      if (lruKey !== undefined) {
        this.cache.delete(lruKey);
      } else {
        break;
      }
    }

    this.cache.set(key, { value, timestamp: Date.now() });
  }

  has(key) {
    if (!this.cache.has(key)) return false;
    if (this.ttlMs && Date.now() - this.cache.get(key).timestamp > this.ttlMs) {
      this.cache.delete(key);
      return false;
    }
    return true;
  }

  delete(key) {
    this.cache.delete(key);
  }

  clear() {
    this.cache.clear();
  }

  get size() {
    return this.cache.size;
  }

  keys() {
    return this.cache.keys();
  }

  entries() {
    return this.cache.entries();
  }
}

module.exports = { LRUCache };