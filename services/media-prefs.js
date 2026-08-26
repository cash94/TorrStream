/**
 * Аудио- и субтитровые предпочтения.
 *
 * Раньше это были два каталога с почти одинаковым кодом, а удаление по клиенту
 * означало полный обход каталога с проверкой префикса имени. Теперь обе
 * дорожки — две колонки одной строки media_prefs, а удаление по клиенту это
 * один UPDATE по индексу idx_prefs_client.
 *
 * Важное следствие слияния: сохранение одной дорожки не должно затрагивать
 * вторую. В существующих данных 8 из 9 субтитровых настроек делят файл с
 * аудио-настройкой, так что перезапись строки целиком стирала бы их.
 */
function createMediaPrefsService(ctx) {
    const { repos } = ctx;

    // ---- Audio ----
    function getAudioPref(clientId, hash, fileId) {
        return repos.mediaPrefs.getAudio(clientId, hash, fileId);
    }

    function saveAudioPref(clientId, hash, fileId, audioTrack) {
        repos.mediaPrefs.saveAudio(clientId, hash, fileId, audioTrack);
    }

    function deleteAudioPref(clientId, hash, fileId) {
        repos.mediaPrefs.deleteAudio(clientId, hash, fileId);
    }

    function deleteClientAudioPrefs(clientId) {
        return repos.mediaPrefs.deleteAudioByClient(clientId);
    }

    // ---- Subtitle ----
    function getSubtitlePref(clientId, hash, fileId) {
        return repos.mediaPrefs.getSubtitle(clientId, hash, fileId);
    }

    function saveSubtitlePref(clientId, hash, fileId, subtitleTrack) {
        repos.mediaPrefs.saveSubtitle(clientId, hash, fileId, subtitleTrack);
    }

    function deleteClientSubtitlePrefs(clientId) {
        return repos.mediaPrefs.deleteSubtitleByClient(clientId);
    }

    return {
        getAudioPref, saveAudioPref, deleteAudioPref, deleteClientAudioPrefs,
        getSubtitlePref, saveSubtitlePref, deleteClientSubtitlePrefs
    };
}

module.exports = { createMediaPrefsService };
