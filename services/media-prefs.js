function createMediaPrefsService(ctx) {
    const { stores } = ctx;
    const { audioPrefStore, subtitlePrefStore } = stores;

    // ---- Audio ----
    function getAudioPref(clientId, hash, fileId) {
        return audioPrefStore.get(`${clientId}_${hash}_${fileId}`);
    }

    function saveAudioPref(clientId, hash, fileId, audioTrack) {
        audioPrefStore.set(`${clientId}_${hash}_${fileId}`, {
            clientId, hash, fileId, audioTrack,
            timestamp: Date.now()
        });
    }

    function deleteAudioPref(clientId, hash, fileId) {
        audioPrefStore.delete(`${clientId}_${hash}_${fileId}`);
    }

    function deleteClientAudioPrefs(clientId) {
        let deleted = 0;
        const prefix = `${clientId}_`;
        for (const key of audioPrefStore.keys()) {
            if (key.startsWith(prefix)) {
                if (audioPrefStore.delete(key)) deleted++;
            }
        }
        return deleted;
    }

    // ---- Subtitle ----
    function getSubtitlePref(clientId, hash, fileId) {
        return subtitlePrefStore.get(`${clientId}_${hash}_${fileId}`);
    }

    function saveSubtitlePref(clientId, hash, fileId, subtitleTrack) {
        subtitlePrefStore.set(`${clientId}_${hash}_${fileId}`, {
            clientId, hash, fileId, subtitleTrack,
            timestamp: Date.now()
        });
    }

    function deleteClientSubtitlePrefs(clientId) {
        let deleted = 0;
        const prefix = `${clientId}_`;
        for (const key of subtitlePrefStore.keys()) {
            if (key.startsWith(prefix)) {
                if (subtitlePrefStore.delete(key)) deleted++;
            }
        }
        return deleted;
    }

    return {
        getAudioPref, saveAudioPref, deleteAudioPref, deleteClientAudioPrefs,
        getSubtitlePref, saveSubtitlePref, deleteClientSubtitlePrefs
    };
}

module.exports = { createMediaPrefsService };