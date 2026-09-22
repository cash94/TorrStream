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

    /**
     * Обе дорожки сразу — для /api/media/prefs/get и /api/playback/prepare.
     *
     * Значения по умолчанию те же, что отдавали раздельные маршруты: у аудио
     * «ничего не выбрано» это null, у субтитров -1 («выключены»), и путать их
     * нельзя — 0 у обоих означает первую дорожку.
     *
     * Дорожки наследуются по раздаче. Настройка хранится на файл, и раньше
     * выбранная в первой серии озвучка терялась, стоило на следующий день
     * открыть пятую: для неё записи не было, и включалась дорожка по
     * умолчанию. Теперь, если у файла своей настройки нет, берётся последний
     * выбор в этой же раздаче. Своя настройка файла по-прежнему главнее.
     *
     * Наследуется номер дорожки, а не язык: серии одной раздачи почти всегда
     * собраны одинаково. Если номера в этом файле нет, плеер его отбросит
     * (preparePlaybackMetadata сверяет с числом дорожек) и возьмёт первую.
     * Откуда пришло значение, видно по inherited.
     */
    function getPrefs(clientId, hash, fileId) {
        const row = repos.mediaPrefs.get(clientId, hash, fileId);
        let audioTrack = row && row.audioTrack !== null ? row.audioTrack : null;
        let subtitleTrack = row && row.subtitleTrack !== null ? row.subtitleTrack : null;
        const inherited = { audioFrom: null, subtitleFrom: null };

        if (audioTrack === null || subtitleTrack === null) {
            const latest = repos.mediaPrefs.getLatestForHash(clientId, hash);
            if (audioTrack === null && latest.audio) {
                audioTrack = latest.audio.track;
                inherited.audioFrom = latest.audio.fileId;
            }
            if (subtitleTrack === null && latest.subtitle) {
                subtitleTrack = latest.subtitle.track;
                inherited.subtitleFrom = latest.subtitle.fileId;
            }
        }

        return {
            audioTrack,
            subtitleTrack: subtitleTrack !== null ? subtitleTrack : -1,
            timestamp: row ? row.timestamp : undefined,
            inherited
        };
    }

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
        getPrefs,
        getAudioPref, saveAudioPref, deleteAudioPref, deleteClientAudioPrefs,
        getSubtitlePref, saveSubtitlePref, deleteClientSubtitlePrefs
    };
}

module.exports = { createMediaPrefsService };
