/**
 * Счётчик попыток за окно времени: вход, коды, тяжёлые запросы.
 * Живёт в памяти процесса — перезапуск его обнуляет.
 */
function createAttemptLimiter(windowMs, limit) {
    const hits = new Map();
    const purge = () => {
        const now = Date.now();
        for (const [k, h] of hits) if (now > h.resetAt) hits.delete(k);
    };
    const timer = setInterval(purge, windowMs);
    if (timer.unref) timer.unref();
    return {
        /** true — можно; false — исчерпан лимит. Каждая проверка считается попыткой. */
        take(key) {
            const now = Date.now();
            let h = hits.get(key);
            if (!h || now > h.resetAt) {
                h = { count: 0, resetAt: now + windowMs };
                hits.set(key, h);
            }
            h.count++;
            return h.count <= limit;
        },
        /** Удачная попытка лимит не тратит: за одним адресом бывает много людей */
        refund(key) {
            const h = hits.get(key);
            if (h && h.count > 0) h.count--;
        },
        retryAfterSec(key) {
            const h = hits.get(key);
            return h ? Math.max(1, Math.ceil((h.resetAt - Date.now()) / 1000)) : 0;
        },
        purge
    };
}

module.exports = { createAttemptLimiter };
