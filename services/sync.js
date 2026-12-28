/**
 * Коды синхронизации между устройствами.
 *
 * Прежде каждый код был файлом, а удаление по истечении срока висело на
 * setTimeout на пять минут. Таймер умирал вместе с процессом, поэтому
 * просроченные коды оставались на диске навсегда — в рабочем каталоге
 * нашлись два таких, от мая и июня. Теперь срок проверяется при обращении,
 * а зачистку делает периодический DELETE ... WHERE expires_at < ?, который
 * переживает перезапуск.
 */

const { createAttemptLimiter } = require('../lib/limiter.js');

const CODE_TTL = 5 * 60 * 1000;
const PURGE_INTERVAL = 5 * 60 * 1000;
// Неверных кодов со всех адресов за время жизни кода — против перебора с многих IP
const MISS_LIMIT = 100;

function createSyncService(ctx) {
    const { repos } = ctx;

    function createCode(code, clientId) {
        // Просроченный код с тем же номером не должен считаться занятым:
        // раньше срок снимал таймер, теперь снимаем его здесь.
        const existing = repos.syncCodes.get(code);
        if (existing) {
            if (existing.expires_at && Date.now() > existing.expires_at) {
                repos.syncCodes.delete(code);
            } else {
                return { error: 'exists' };
            }
        }

        try {
            if (!repos.syncCodes.create(code, clientId, CODE_TTL)) {
                return { error: 'exists' };
            }
            console.log('🔑 Создан код синхронизации');
            return { success: true };
        } catch (error) {
            console.error('Ошибка создания кода синхронизации:', error);
            return { error: error.message };
        }
    }

    const misses = createAttemptLimiter(CODE_TTL, MISS_LIMIT);

    function verifyCode(code) {
        try {
            if (!misses.take('all')) return { error: 'locked' };
            const syncData = repos.syncCodes.get(code);
            if (!syncData) return { error: 'not_found' };
            misses.refund('all');

            if (syncData.expires_at && Date.now() > syncData.expires_at) {
                repos.syncCodes.delete(code);
                return { error: 'expired' };
            }

            console.log('✅ Код синхронизации подтверждён');
            repos.syncCodes.delete(code);
            return { success: true, clientId: syncData.client_id };
        } catch (error) {
            console.error('Ошибка проверки кода синхронизации:', error);
            return { error: error.message };
        }
    }

    function purgeExpired() {
        try {
            const removed = repos.syncCodes.purgeExpired();
            if (removed > 0) console.log(`🗑️ Просроченных кодов синхронизации удалено: ${removed}`);
            return removed;
        } catch (e) {
            console.error('Ошибка зачистки кодов синхронизации:', e.message);
            return 0;
        }
    }

    // Зачистка при старте снимает коды, просроченные пока сервер был выключен.
    purgeExpired();
    const purgeInterval = setInterval(purgeExpired, PURGE_INTERVAL);

    return {
        createCode,
        verifyCode,
        purgeExpired,
        stop() { clearInterval(purgeInterval); }
    };
}

module.exports = { createSyncService };
