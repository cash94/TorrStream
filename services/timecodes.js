function createTimecodesService(ctx) {
    const { repos } = ctx;

    // Рукописного индекса clientId -> Set<ключ> здесь больше нет: он
    // существовал только потому, что по каталогу файлов нельзя фильтровать.
    // Его заменил WHERE client_id = ? по индексу idx_timecodes_client.

    function getTimecode(clientId, hash, fileId) {
        return repos.timecodes.get(clientId, hash, fileId);
    }

    function saveTimecode(clientId, hash, fileId, timecode, duration) {
        repos.timecodes.save(clientId, hash, fileId, timecode, duration);
    }

    function deleteTimecode(clientId, hash, fileId) {
        repos.timecodes.delete(clientId, hash, fileId);
    }

    function deleteClientTimecodes(clientId) {
        return repos.timecodes.deleteByClient(clientId);
    }

    function getClientTimecodes(clientId) {
        return repos.timecodes.listByClient(clientId);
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
