// workers/json-processor.js - Воркер для CPU-интенсивного парсинга JSON
const { parentPort } = require('worker_threads');

// Рекурсивная очистка ключей от пробелов и добавление индексов
function cleanJsonKeys(obj) {
    if (Array.isArray(obj)) {
        return obj.map(item => cleanJsonKeys(item));
    } else if (obj !== null && typeof obj === 'object') {
        const cleaned = {};
        if (obj.items && Array.isArray(obj.items)) {
            cleaned.all_index = obj.items.length;
            cleaned.items = obj.items.map((item, index) => {
                const itemWithIndex = {
                    num_index: index,
                    ...item
                };
                return cleanJsonKeys(itemWithIndex);
            });
            for (const [key, value] of Object.entries(obj)) {
                if (key !== 'items') {
                    cleaned[key.trim()] = cleanJsonKeys(value);
                }
            }
        } else {
            for (const [key, value] of Object.entries(obj)) {
                if (value !== null && typeof value === 'object') {
                    cleaned[key.trim()] = cleanJsonKeys(value);
                } else {
                    cleaned[key.trim()] = value;
                }
            }
        }
        return cleaned;
    }
    return obj;
}

// Обработка сообщений от главного потока
parentPort.on('message', (task) => {
    try {
        if (task.type === 'parseAndClean') {
            const parsed = JSON.parse(task.content);
            const cleaned = cleanJsonKeys(parsed);
            parentPort.postMessage({
                success: true,
                data: cleaned,
                itemCount: cleaned.items ? cleaned.items.length : 0
            });
        }
    } catch (error) {
        parentPort.postMessage({
            success: false,
            error: error.message
        });
    }
});