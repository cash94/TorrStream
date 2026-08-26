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

const CODE_TTL = 5 * 60 * 1000;
const PURGE_INTERVAL = 5 * 60 * 1000;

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
            console.log(`🔑 Создан код синхронизации: ${code} для клиента ${clientId}`);
            return { success: true };
        } catch (error) {
            console.error('Ошибка создания кода синхронизации:', error);
            return { error: error.message };
        }
    }

    function verifyCode(code) {
        try {
            const syncData = repos.syncCodes.get(code);
            if (!syncData) return { error: 'not_found' };

            if (syncData.expires_at && Date.now() > syncData.expires_at) {
                repos.syncCodes.delete(code);
                return { error: 'expired' };
            }

            console.log(`✅ Код синхронизации ${code} проверен, clientId: ${syncData.client_id}`);
            repos.syncCodes.delete(code);
            console.log(`🗑️ Код синхронизации ${code} удален после использования`);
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
