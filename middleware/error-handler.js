module.exports = function errorHandler(err, req, res, next) {
    console.error(`❌ [${req.method} ${req.originalUrl}] Unhandled error:`, err);
    if (res.headersSent) return next(err);
    const status = err.status >= 400 && err.status < 600 ? err.status : 500;
    // Пути на диске и адреса с логином остаются в журнале, клиенту не уходят
    const message = String(err.message || 'Внутренняя ошибка сервера')
        .replace(/\b[a-z]:\\[^\s'"]+|\/(?:home|root|opt|usr|var|etc|tmp|data|Users|Volumes)\/[^\s'"]+/gi, '…')
        .replace(/(https?:\/\/)[^\s/@]+@/gi, '$1');
    const body = { success: false, error: message };
    if (typeof err.code === 'string' && status < 500) body.code = err.code;
    res.status(status).json(body);
};