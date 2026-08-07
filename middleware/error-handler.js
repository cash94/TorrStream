module.exports = function errorHandler(err, req, res, next) {
    console.error(`❌ [${req.method} ${req.originalUrl}] Unhandled error:`, err);
    if (res.headersSent) return next(err);
    res.status(err.status || 500).json({
        success: false,
        error: err.message || 'Внутренняя ошибка сервера'
    });
};