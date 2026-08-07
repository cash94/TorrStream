function createTimecodesService(ctx) {
    const { stores } = ctx;
    const { timecodeStore } = stores;

    // In-memory индекс: clientId -> Set<ключ>.
    // Строится один раз по первому запросу, дальше поддерживается инкрементально.
    const timecodeIndex = new Map();
    let timecodeIndexReady = false;

    function ensureTimecodeIndex() {
        if (timecodeIndexReady) return;
        timecodeIndexReady = true;
        for (const key of timecodeStore.keys()) {
            const data = timecodeStore.get(key);
            if (data && data.clientId) {
                if (!timecodeIndex.has(data.clientId)) timecodeIndex.set(data.clientId, new Set());
                timecodeIndex.get(data.clientId).add(key);
            }
        }
    }

    function getTimecode(clientId, hash, fileId) {
        return timecodeStore.get(`${clientId}_${hash}_${fileId}`);
    }

    function saveTimecode(clientId, hash, fileId, timecode, duration) {
        const key = `${clientId}_${hash}_${fileId}`;
        const data = {
            clientId, hash, fileId, timecode, duration,
            timestamp: Date.now()
        };
        if (timecodeStore.set(key, data)) {
            ensureTimecodeIndex();
            if (!timecodeIndex.has(clientId)) timecodeIndex.set(clientId, new Set());
            timecodeIndex.get(clientId).add(key);
        }
    }

    function deleteTimecode(clientId, hash, fileId) {
        const key = `${clientId}_${hash}_${fileId}`;
        if (timecodeStore.delete(key)) {
            const keys = timecodeIndex.get(clientId);
            if (keys) keys.delete(key);
        }
    }

    function deleteClientTimecodes(clientId) {
        const keys = timecodeIndex.get(clientId);
        if (!keys) return 0;
        let deleted = 0;
        for (const key of keys) {
            if (timecodeStore.delete(key)) deleted++;
        }
        timecodeIndex.delete(clientId);
        return deleted;
    }

    function getClientTimecodes(clientId) {
        ensureTimecodeIndex();
        const keys = timecodeIndex.get(clientId);
        if (!keys) return [];
        const timecodes = [];
        for (const key of keys) {
            const data = timecodeStore.get(key);
            if (data) timecodes.push(data);
            else keys.delete(key);
        }
        return timecodes;
    }

    return {
        getTimecode,
        saveTimecode,
        deleteTimecode,
        deleteClientTimecodes,
        getClientTimecodes
    };
}

module.exports = { createTimecodesService };