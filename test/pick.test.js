import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bestOf, normalizePath, patternOf, pickAuto, siteOf } from '../extension/lib/pick.js';

const PAGE = 'https://app.example.com/orders/42';

function req(url, overrides = {}) {
  return { url, method: 'GET', type: 'Fetch', headers: {}, status: 200, mimeType: 'application/json', ...overrides };
}

// A realistic page load: the document, its assets, analytics, and API calls.
function pageLoad() {
  return [
    req(PAGE, { type: 'Document', mimeType: 'text/html' }),
    ...Array.from({ length: 25 }, (_, i) => req(`https://cdn.example.com/assets/chunk-${i}.js`, { type: 'Script', mimeType: 'text/javascript' })),
    ...Array.from({ length: 10 }, (_, i) => req(`https://app.example.com/img/${i}.png`, { type: 'Image', mimeType: 'image/png' })),
    req('https://www.google-analytics.com/g/collect?v=2', { type: 'Fetch', mimeType: 'text/plain' }),
    req('https://o123.ingest.sentry.io/api/1/envelope/', { method: 'POST', type: 'Fetch' }),
    req('https://api.example.com/v1/orders/42', { method: 'OPTIONS', type: 'Preflight' }),
    req('https://api.example.com/v1/orders/42', { headers: { Authorization: 'Bearer t' } }),
    req('https://api.example.com/v1/orders/42/items?page=1'),
    req('https://api.example.com/v1/me'),
  ];
}

test('siteOf groups subdomains and knows common two-label suffixes', () => {
  assert.equal(siteOf('https://api.example.com/x'), 'example.com');
  assert.equal(siteOf('https://shop.example.co.uk/'), 'example.co.uk');
  assert.equal(siteOf('https://me.github.io/'), 'me.github.io');
  assert.equal(siteOf('https://www.shop.co.kr/'), 'shop.co.kr');
  assert.equal(siteOf('https://a.b.com.ar/'), 'b.com.ar');
  assert.equal(siteOf('https://app.example.io/'), 'example.io');
  assert.equal(siteOf('http://localhost:8080/'), 'localhost');
  assert.equal(siteOf('http://127.0.0.1:8080/'), '127.0.0.1');
});

test('normalizePath swaps ID-like segments and keeps words', () => {
  assert.equal(normalizePath('/users/12345/orders'), '/users/:id/orders');
  assert.equal(normalizePath('/o/3f2b8c1e-9a4d-4e6f-8b7a-1c2d3e4f5a6b'), '/o/:id');
  assert.equal(normalizePath('/customers/cus_NffrFeUfNV2Hib'), '/customers/:id');
  assert.equal(normalizePath('/files/a8f5f167f44f4964e6c998dee827110c'), '/files/:id');
  assert.equal(normalizePath('/api/v1/settings/notifications'), '/api/v1/settings/notifications');
  assert.equal(normalizePath('/login/eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ4In0.c2ln'), '/login/:id');
  assert.equal(normalizePath('/reset/abcdefghijklmnopqrstuvwxyz'), '/reset/:id');
});

test('data: and blob: URLs never become a remembered pattern', () => {
  assert.equal(patternOf(req('data:text/plain;base64,c2VjcmV0')), null);
  assert.equal(patternOf(req('blob:https://example.com/3f2b8c1e-9a4d')), null);
});

test('patternOf ignores the query string', () => {
  assert.equal(
    patternOf(req('https://api.example.com/v1/orders/42/items?page=3')),
    'GET api.example.com/v1/orders/:id/items',
  );
});

test('a page with a lone same-site document auto-copies it', () => {
  const requests = [
    req('https://example.com/report', { type: 'Document', mimeType: 'text/html' }),
    req('https://example.com/style.css', { type: 'Stylesheet' }),
    req('https://fonts.gstatic.com/s/inter.woff2', { type: 'Font' }),
    req('https://www.googletagmanager.com/gtag/js', { type: 'Script' }),
    req('https://www.google-analytics.com/g/collect', { type: 'Fetch' }),
  ];
  const auto = pickAuto(requests, 'https://example.com/report', null);
  assert.equal(auto.reason, 'only');
  assert.equal(auto.req.url, 'https://example.com/report');
});

test('several same-site candidates leave it to the user', () => {
  assert.equal(pickAuto(pageLoad(), PAGE, null), null);
});

test('a remembered pattern matches a different ID on the next capture', () => {
  const requests = pageLoad().map((r) => ({ ...r, url: r.url.replace('/orders/42', '/orders/77') }));
  const auto = pickAuto(requests, PAGE.replace('42', '77'), 'GET api.example.com/v1/orders/:id/items');
  assert.equal(auto.reason, 'remembered');
  assert.equal(auto.req.url, 'https://api.example.com/v1/orders/77/items?page=1');
});

test('a remembered third-party pattern still matches', () => {
  const auto = pickAuto(pageLoad(), PAGE, 'POST o123.ingest.sentry.io/api/:id/envelope/');
  assert.equal(auto.reason, 'remembered');
});

test('a stale remembered pattern falls back to the lone-candidate rule', () => {
  const requests = [req('https://example.com/', { type: 'Document' })];
  assert.equal(pickAuto(requests, 'https://example.com/', 'GET example.com/gone').reason, 'only');
});

test('bestOf passes over analytics POSTs to the API call that was likely wanted', () => {
  const requests = [
    req(PAGE, { type: 'Document', mimeType: 'text/html' }),
    req('https://app.example.com/api/orders/42'),
    req('https://app.example.com/api/events', { method: 'POST', status: 201 }),
    req('https://app.example.com/api/v2/track', { method: 'POST', status: 204, mimeType: '' }),
  ];
  assert.equal(bestOf(requests).url, 'https://app.example.com/api/orders/42');
});

test('bestOf prefers the authorized JSON API call over the document', () => {
  const best = bestOf(pageLoad().filter((r) => ['Document', 'Fetch', 'XHR'].includes(r.type) && r.url.includes('example.com')));
  assert.equal(best.url, 'https://api.example.com/v1/orders/42');
});
