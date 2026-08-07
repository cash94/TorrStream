function createFileInfoService(ctx) {
    const { stores } = ctx;
    const { fileInfoStore } = stores;

    function getFromCache(hash, fileId) {
        const cached = fileInfoStore.get(`${hash}_${fileId}`);
        return cached ? cached.data : null;
    }

    function saveToCache(hash, fileId, data) {
        fileInfoStore.set(`${hash}_${fileId}`, {
            data: data,
            timestamp: Date.now()
        });
    }

    async function getFileInfoViaWorker(fileUrl) {
        return new Promise((resolve, reject) => {
            ctx.workers.ffprobe.run({
                type: 'probe',
                inputUrl: fileUrl
            }).then(result => {
                if (!result || !result.success) {
                    reject(new Error('FFprobe не смог проанализировать файл'));
                    return;
                }
                try {
                    const info = result.data;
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
                    const responseData = {
                        success: true,
                        duration: parseFloat(format.duration) || 0,
                        bit_rate: parseInt(format.bit_rate) || 0,
                        size: parseInt(format.size) || 0,
                        video: videoStream ? {
                            codec: videoStream.codec_name,
                            width: videoStream.width,
                            height: videoStream.height,
                            bit_rate: parseInt(videoStream.bit_rate) || 0
                        } : null,
                        audio: audioStreams,
                        subtitles: subtitleStreams
                    };
                    resolve(responseData);
                } catch (e) {
                    reject(new Error('Ошибка обработки данных ffprobe: ' + e.message));
                }
            }).catch(err => {
                reject(err);
            });
        });
    }

    return { getFromCache, saveToCache, getFileInfoViaWorker };
}

module.exports = { createFileInfoService };