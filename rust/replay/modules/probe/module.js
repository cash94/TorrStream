// Модуль стенда: проверяет, что песочнице модулей доступно и что нет
module.exports = {
  name: 'probe', version: '1.0.0',
  init: function (app, ctx) {
    app.get('/api/probe/globals', function (req, res) {
      var u = new URL('../b?x=1&y=%D0%B0#h', 'https://user@Host.example:8443/a/c/d');
      u.searchParams.append('z', 'п р');
      var p = new URLSearchParams('a=1&b=2&a=3');
      p.set('a', '9');
      res.json({
        has: [typeof require, typeof process, typeof fetch, typeof Buffer, typeof setTimeout, typeof TextEncoder],
        url: [u.href, u.host, u.hostname, u.port, u.pathname, u.search, u.hash, u.origin, u.protocol, u.searchParams.get('y')],
        params: [p.toString(), p.get('b'), p.get('no'), p.getAll('a'), p.has('b')],
        buffer: [Buffer.from('Привет').toString('base64'), Buffer.from('0J8=', 'base64').toString(), Buffer.from('zz').toString('hex'), Buffer.concat([Buffer.from('a'), Buffer.from('б')]).toString('utf8'), Buffer.byteLength('ёж')],
        text: new TextDecoder().decode(new TextEncoder().encode('щ')),
        bytes: ctx.utils.formatBytes(1536), version: ctx.state.version, streams: ctx.state.activeStreams.size,
        date: new Date(0).toISOString(), norm: 'ё'.normalize('NFD').length, re: 'Дюна 2'.replace(/[^\p{L}]/gu, '')
      });
    });
    app.get('/api/probe/req/:id', function (req, res) {
      res.json({ id: req.params.id, q: req.query, method: req.method, path: req.path, url: req.url, h: req.headers['x-test'], get: req.get('X-Test'), user: ctx.auth.user(req), client: ctx.utils.getClientId(req) });
    });
    app.post('/api/probe/body', function (req, res) { res.status(201).set('X-Made', 'да'.length + '').json({ body: req.body }); });
    app.get('/api/probe/text', function (req, res) { res.send('<b>текст</b>'); });
    app.get('/api/probe/bytes', function (req, res) { res.setHeader('Content-Type', 'video/mp4'); res.send(Buffer.from([1, 2, 3, 255])); });
    app.get('/api/probe/list', function (req, res) { res.setHeader('Content-Type', 'application/vnd.apple.mpegurl'); res.send('#EXTM3U\n'); });
    app.get('/api/probe/end', function (req, res) { res.statusCode = 202; res.setHeader('Content-Type', 'text/plain'); res.end('конец'); });
    app.get('/api/probe/throw', function () { throw new Error('внутри модуля'); });
    app.get('/api/probe/later', function (req, res) { setTimeout(function () { Promise.resolve(5).then(function (n) { res.json({ n: n }); }); }, 20); });
    app.get('/api/probe/tmdb', function (req, res) {
      ctx.tmdbGet('movie/11?language=ru-RU').then(function (r) { return r.json(); }).then(function (d) { res.json({ title: d.title, id: d.id }); }, function (e) { res.status(502).json({ error: 'tmdb' }); });
    });
    app.get('/api/probe/net', function (req, res) {
      fetch('https://example.org/').then(function () { res.json({ ok: true }); }, function (e) { res.status(502).json({ error: e.message, name: e.name }); });
    });
    app.get('/api/probe/db', function (req, res) {
      var out = [ctx.db.get('a:1'), ctx.db.get('нет'), ctx.db.add('a:1', 2), ctx.db.add('a:2', { x: 'ы' }), ctx.db.count('a:')];
      ctx.db.set('b', [1]);
      out.push(ctx.db.list('a:').map(function (r) { return [r.key, r.value]; }), ctx.db.list('', { limit: 1, offset: 2 }).length);
      out.push(ctx.db.transaction(function () { ctx.db.set('c', 1); return ctx.db.get('c'); }));
      try { ctx.db.transaction(function () { ctx.db.set('d', 1); throw new Error('отмена'); }); } catch (e) { out.push(e.message); }
      out.push(ctx.db.get('d'), ctx.db.delete('c'), ctx.db.delete('c'));
      try { ctx.db.set('', 1); } catch (e) { out.push(e.message); }
      try { ctx.db.set('big', new Array(70000).join('x')); } catch (e) { out.push(e.message); }
      try { ctx.db.set('u', undefined); } catch (e) { out.push(e.message); }
      ctx.db.delete('a:2'); ctx.db.delete('b');
      res.json(out);
    });
    app.get('/api/probe/eval', function (req, res) { var r; try { r = eval('1+1'); } catch (e) { r = 'запрещено'; } res.json({ r: r }); });
  }
};
