const fs = require('fs');
const path = require('path');

function createSyncService(ctx) {
    const { dirs } = ctx;
    const { SYNC_DIR } = dirs;

    function createCode(code, clientId) {
        const filePath = path.join(SYNC_DIR, `${code}.json`);
        if (fs.existsSync(filePath)) return { error: 'exists' };

        const syncData = {
            code, clientId,
            createdAt: Date.now(),
            expiresAt: Date.now() + 5 * 60 * 1000
        };

        try {
            const tmpPath = filePath + '.tmp';
            fs.writeFileSync(tmpPath, JSON.stringify(syncData, null, 2));
            fs.renameSync(tmpPath, filePath);
            console.log(`🔑 Создан код синхронизации: ${code} для клиента ${clientId}`);

            // Автоудаление через 5 минут
            setTimeout(() => {
                try {
                    if (fs.existsSync(filePath)) {
                        fs.unlinkSync(filePath);
                        console.log(`🗑️ Код синхронизации ${code} удален по истечении времени`);
                    }
                } catch (e) { /* уже удалён через verify */ }
            }, 5 * 60 * 1000);

            return { success: true };
        } catch (error) {
            console.error('Ошибка создания кода синхронизации:', error);
            return { error: error.message };
        }
    }

    function verifyCode(code) {
        const filePath = path.join(SYNC_DIR, `${code}.json`);
        if (!fs.existsSync(filePath)) return { error: 'not_found' };

        try {
            const syncData = JSON.parse(fs.readFileSync(filePath, 'utf8'));
            if (Date.now() > syncData.expiresAt) {
                try { fs.unlinkSync(filePath); } catch (e) { }
                return { error: 'expired' };
            }
            console.log(`✅ Код синхронизации ${code} проверен, clientId: ${syncData.clientId}`);
            try { fs.unlinkSync(filePath); } catch (e) { }
            console.log(`🗑️ Код синхронизации ${code} удален после использования`);
            return { success: true, clientId: syncData.clientId };
        } catch (error) {
            console.error('Ошибка проверки кода синхронизации:', error);
            return { error: error.message };
        }
    }

    return { createCode, verifyCode };
}

module.exports = { createSyncService };