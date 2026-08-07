// Оборачивает async-роуты: ошибки в await уходят в error-middleware
module.exports = function asyncHandler(fn) {
    return (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
};