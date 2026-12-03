// A small local site for the end-to-end run. /app behaves like a web app
// (assets, API calls, a "third-party" beacon, a button that posts), and
// /report is a plain page whose only same-site request is the document.
import http from 'node:http';

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64',
);

// thirdParty is the origin pages use for their "other site" requests.
export function startServer({ port = 0, thirdParty = (p) => `http://127.0.0.1:${p}` } = {}) {
  const seen = [];

  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, headers: req.headers, body });
      route(req, res, thirdParty(server.address().port));
    });
  });

  return new Promise((resolve) => {
    // No host: listens on both localhost and 127.0.0.1, which the page
    // treats as two different sites.
    server.listen(port, () => {
      resolve({ port: server.address().port, seen, close: () => server.close() });
    });
  });
}

function route(req, res, other) {
  const url = new URL(req.url, 'http://localhost');
  const json = (obj, status = 200) => {
    res.writeHead(status, { 'content-type': 'application/json', 'access-control-allow-origin': '*' });
    res.end(JSON.stringify(obj));
  };

  switch (url.pathname) {
    case '/app':
      res.writeHead(200, {
        'content-type': 'text/html',
        'set-cookie': 'session=sess-abc123; Path=/; HttpOnly',
      });
      res.end(appPage(other));
      return;
    case '/report':
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(`<!doctype html><link rel="stylesheet" href="/static/report.css"><h1>Quarterly report</h1>
<img src="/img/chart.png"><script src="${other}/static/tracker.js"></script>`);
      return;
    case '/static/app.css':
    case '/static/report.css':
      res.writeHead(200, { 'content-type': 'text/css' });
      res.end('body { font-family: sans-serif; }');
      return;
    case '/static/tracker.js':
      res.writeHead(200, { 'content-type': 'text/javascript' });
      res.end('// tracker');
      return;
    case '/img/logo.png':
    case '/img/chart.png':
      res.writeHead(200, { 'content-type': 'image/png' });
      res.end(PNG);
      return;
    case '/collect':
      res.writeHead(204, { 'access-control-allow-origin': '*' });
      res.end();
      return;
    // A cacheable redirect: on a reload Chrome serves it from cache, so that
    // hop never gets a full header set.
    case '/api/list':
      res.writeHead(301, { location: '/api/list/', 'cache-control': 'max-age=3600' });
      res.end();
      return;
    case '/api/list/':
      return json({ items: [] });
    case '/form':
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<!doctype html><form method="post" action="/checkout"><input name="item" value="tv"><button id="buy">Buy</button></form>');
      return;
    case '/checkout':
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(`<!doctype html><h1 id="top">Thanks, order placed (${req.method})</h1><a id="to-top" href="#top">Back to top</a>`);
      return;
    case '/search':
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<!doctype html><form method="get" action="/results"><input name="q" value="lamps"><button id="go">Search</button></form>');
      return;
    case '/results':
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(`<!doctype html><h1>Results for ${url.searchParams.get('q')}</h1>`);
      return;
    case '/api/me':
      return json({ id: 7, name: 'Test User' });
    case '/api/orders/42':
      if (req.headers.authorization !== 'Bearer test-token') return json({ error: 'unauthorized' }, 401);
      return json({ id: 42, total: 1999 });
    case '/api/orders/42/items':
      return json({ items: [{ sku: 'A-1' }] });
    case '/api/events':
    case '/api/orders/42/notes':
      return json({ ok: true }, 201);
    default:
      res.writeHead(404);
      res.end();
  }
}

function appPage(other) {
  return `<!doctype html>
<html><head><title>Orders</title><link rel="stylesheet" href="/static/app.css"></head>
<body>
<img src="/img/logo.png" alt="">
<h1>Order 42</h1>
<button id="note">Add note</button>
<script>
  const auth = { Authorization: 'Bearer test-token' };
  fetch('/api/me');
  fetch('/api/orders/42', { headers: auth });
  fetch('/api/orders/42/items?page=1');
  fetch('/api/list');
  fetch('/api/events', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ event: 'view', order: 42 }) });
  fetch('${other}/collect?v=2&en=page_view', { mode: 'no-cors' });
  document.getElementById('note').onclick = () => fetch('/api/orders/42/notes', {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ text: "Customer's gift note\\nline two" }),
  });
</script>
</body></html>`;
}
