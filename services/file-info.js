function createFileInfoService(ctx) {
    const { repos } = ctx;

    function getFromCache(hash, fileId) {
        return repos.fileInfo.get(hash, fileId);
    }

    function saveToCache(hash, fileId, data) {
        repos.fileInfo.set(hash, fileId, data);
    }

    // Имя сохранено ради совместимости: воркера здесь больше нет. Проба общая
    // (services/probe.js), поэтому запуск потока сразу после /api/file/info
    // второй раз файл по сети не читает.
    async function getFileInfoViaWorker(fileUrl) {
        const info = await ctx.services.probe.get(fileUrl);
        if (!info) throw new Error('FFprobe не смог проанализировать файл');
        const format = info.format || {};
        const streams = info.streams || [];
        const videoStream = streams.find(s => s.codec_type === 'video');
        const audioStreams = streams.filter(s => s.codec_type === 'audio').map((stream, index) => ({
            index: index,
            codec: stream.codec_name,
            language: stream.tags?.language || 'unknown',
            title: stream.tags?.title || `Дорожка ${index + 1}`,
            channels: stream.channels,
            sample_rate: stream.sample_rate,
            bit_rate: stream.bit_rate,
            default: stream.disposition?.default === 1
        }));
        const subtitleStreams = streams.filter(s => s.codec_type === 'subtitle').map((stream, index) => ({
            index: index,
            codec: stream.codec_name,
            language: stream.tags?.language || 'unknown',
            title: stream.tags?.title || `Субтитры ${index + 1}`,
            default: stream.disposition?.default === 1,
            forced: stream.disposition?.forced === 1,
            format: stream.codec_name
        }));
        // Конфигурация Dolby Vision (если есть): клиенту пригодится, чтобы
        // показать значок и решить, просить ли dv=true
        const doviSide = videoStream?.side_data_list?.find(sd =>
            (sd.side_data_type || '').toUpperCase().includes('DOVI'));
        return {
            success: true,
            duration: parseFloat(format.duration) || 0,
            bit_rate: parseInt(format.bit_rate) || 0,
            size: parseInt(format.size) || 0,
            video: videoStream ? {
                codec: videoStream.codec_name,
                width: videoStream.width,
                height: videoStream.height,
                bit_rate: parseInt(videoStream.bit_rate) || 0,
                color_transfer: videoStream.color_transfer || null,
                dovi: doviSide ? {
                    profile: Number(doviSide.dv_profile) || 0,
                    level: Number(doviSide.dv_level) || 0,
                    compat: Number(doviSide.dv_bl_signal_compatibility_id) || 0
                } : null
            } : null,
            audio: audioStreams,
            subtitles: subtitleStreams
        };
    }

    /**
     * Сведения о файле раздачи: кэш → проба через TorrServer клиента.
     * Общий путь для /api/file/info и /api/playback/prepare.
     *
     * @param {function} checkUrl можно ли серверу ходить по этому адресу
     *   (services/guard.js); бросает, если нет
     * @throws {Error} err.status = 400, если у клиента не настроен TorrServer;
     *   иначе — ошибка пробы (ffprobe не разобрал файл)
     */
    async function getInfo(hash, fileId, clientId, checkUrl) {
        const cached = getFromCache(hash, fileId);
        if (cached) return cached;

        const client = ctx.services.clients.getClientFromCache(clientId);
        const torrServerUrl = client?.torrentServer?.url;
        if (!torrServerUrl) {
            const err = new Error('TorrServer URL не найден');
            err.status = 400;
            throw err;
        }

        const fileUrl = await checkUrl(`${torrServerUrl}/play/${encodeURIComponent(hash)}/${encodeURIComponent(fileId)}`);
        console.log(`🔍 Запрос информации о файле: ${fileUrl}`);
        const data = await getFileInfoViaWorker(fileUrl);
        saveToCache(hash, fileId, data);
        console.log(`💾 Сохранена информация в кэш для ${hash}/${fileId}`);
        return data;
    }

    return { getFromCache, saveToCache, getFileInfoViaWorker, getInfo };
}

module.exports = { createFileInfoService };