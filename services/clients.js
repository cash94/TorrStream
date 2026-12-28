const crypto = require('crypto');
const { isValidKey } = require('../lib/validation.js');
const { clientAddress } = require('../lib/net-address.js');

const LAST_SEEN_TOUCH_MS = 10 * 60 * 1000;
const KEY_ID_SECRET = 'client_id_secret';

function createClientsService(ctx) {
    const { clientsRegistry, dirtyClients, repos } = ctx;

    // Секрет для clientId, который сервер вычисляет сам: без него id можно
    // было посчитать, зная IP, браузер и язык
    let idSecret = repos.meta.get(KEY_ID_SECRET);
    if (!idSecret) {
        idSecret = crypto.randomBytes(32).toString('hex');
        repos.meta.set(KEY_ID_SECRET, idSecret);
    }

    function getClientFromCache(clientId) {
        if (!isValidKey(clientId)) return null;
        if (clientsRegistry.has(clientId)) return clientsRegistry.get(clientId);
        const data = repos.clients.get(clientId);
        if (data) clientsRegistry.set(clientId, data);
        return data;
    }

    function saveClientToCache(clientId, clientData) {
        if (!isValidKey(clientId)) return;
        clientsRegistry.set(clientId, clientData);
        dirtyClients.delete(clientId);
        repos.clients.upsert(clientId, clientData);
    }

    function touchClient(clientId, clientData) {
        if (!isValidKey(clientId)) return;
        clientsRegistry.set(clientId, clientData);
        dirtyClients.add(clientId);
    }

    function deleteClientFromCache(clientId) {
        clientsRegistry.delete(clientId);
        repos.clients.delete(clientId);
    }

    function getAllClients() {
        const clients = repos.clients.all();
        for (const [clientId, data] of clientsRegistry) {
            clients[clientId] = data;
        }
        return clients;
    }

    function flushDirtyClients() {
        if (dirtyClients.size === 0) return;
        let count = 0;
        for (const clientId of dirtyClients) {
            const data = clientsRegistry.get(clientId);
            if (data && repos.clients.upsert(clientId, data)) count++;
        }
        dirtyClients.clear();
        if (count > 0) console.log(`💾 Клиенты сброшены в БД: ${count}`);
    }

    function getClientId(req) {
        let existingClientId = null;
        if (req.query && req.query.clientId) existingClientId = req.query.clientId;
        else if (req.body && req.body.clientId) existingClientId = req.body.clientId;

        if (existingClientId) {
            if (isValidKey(existingClientId)) {
                // lastSeen по явному clientId: раньше он двигался только при
                // сохранении настроек TorrServer, и по нему нельзя было понять,
                // жив ли клиент (services/cleanup.js чистит неактивных). Пишем
                // отложенно и не чаще раза в 10 минут
                const known = getClientFromCache(existingClientId);
                if (known && (!known.lastSeen || Date.now() - known.lastSeen > LAST_SEEN_TOUCH_MS)) {
                    known.lastSeen = Date.now();
                    touchClient(existingClientId, known);
                }
                return existingClientId;
            }
            console.warn(`⚠️ Некорректный clientId проигнорирован: ${String(existingClientId).slice(0, 50)}`);
        }

        const userAgent = req.headers['user-agent'] || 'unknown';
        const ip = clientAddress(req).ip || 'unknown';
        const acceptLanguage = req.headers['accept-language'] || 'unknown';

        const clientData = `${ip}-${userAgent}-${acceptLanguage}`;
        // Уже выданный прежним способом id остаётся за устройством
        const legacyId = crypto.createHash('md5').update(clientData).digest('hex');
        const clientId = getClientFromCache(legacyId)
            ? legacyId
            : crypto.createHmac('sha256', idSecret).update(clientData).digest('hex').slice(0, 32);

        let client = getClientFromCache(clientId);
        if (!client) {
            client = {
                firstSeen: Date.now(), userAgent, ip, acceptLanguage,
                lastSeen: Date.now(), torrentServer: null, authEnabled: false
            };
            console.log(`🆕 Новый клиент: ${clientId} (IP: ${ip})`);
            saveClientToCache(clientId, client);
        } else {
            client.lastSeen = Date.now();
            client.ip = ip;
            touchClient(clientId, client);
        }
        return clientId;
    }

    // Периодический сброс в БД. Отложенная запись сохранена намеренно: на
    // каждый запрос клиента приходится обновление lastSeen, и писать его
    // сразу — лишняя работа что для файлов, что для БД.
    const flushInterval = setInterval(flushDirtyClients, 60 * 1000);

    return {
        getClientFromCache,
        saveClientToCache,
        touchClient,
        deleteClientFromCache,
        getAllClients,
        flushDirtyClients,
        getClientId,
        stop() { clearInterval(flushInterval); }
    };
}

module.exports = { createClientsService };
