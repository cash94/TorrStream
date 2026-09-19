// Админ-токен остаётся как есть (по условию не трогаем)
const ADMIN_TOKEN = process.env.TORRSTREAM_ADMIN_TOKEN || 'videoloop-admin';

module.exports = function requireAdmin(req, res, next) {
    if (req.headers['x-admin-token'] !== ADMIN_TOKEN) {
        return res.status(403).json({ error: 'Доступ запрещен' });
    }
    next();
};