const { Router } = require('express');

function createMsxRoutes(ctx) {
    const router = Router();

    // GET /msx/start.json
    router.get('/msx/start.json', (req, res) => {
        const protocol = req.protocol;
        const host = req.get('host');
        const baseUrl = `${protocol}://${host}`;
        res.json({
            name: "TorrStream ",
            type: "list ",
            headline: "TorrStream ",
            version: "1.0.0 ",
            parameter: `content:${baseUrl}/msx/start.json`,
            action: "[settings:validate_links:0|home] ",
            template: {
                type: "separate ",
                layout: "0,0,2,3 ",
                color: "msx-glass "
            },
            items: [
                {
                    image: `${baseUrl}/msx/icon.png`,
                    label: "Запустить TorrStream ",
                    action: `link:${baseUrl}`
                }
            ]
        });
    });

    // GET /msx/icon.png
    router.get('/msx/icon.png', (req, res) => {
        res.redirect('https://cash94.github.io/msx/favicon.ico');
    });

    return router;
}

module.exports = { createMsxRoutes };