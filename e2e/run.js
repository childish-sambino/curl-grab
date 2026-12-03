// End-to-end run: loads the extension into Playwright's Chromium (headless,
// so the clipboard is the browser's own and never the system one), drives
// the popup against a local site, runs the copied curl commands against that
// site, and saves screenshots to tmp/screenshots/.
import { chromium } from 'playwright';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer } from './server.js';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const extensionDir = path.join(root, 'extension');
const shotsDir = path.join(root, 'tmp', 'screenshots');
mkdirSync(shotsDir, { recursive: true });

// README_SHOTS=1 serves the test site as app.example.com (and its tracker
// as another site) at 2x, so the screenshots read like a real app.
const readmeShots = process.env.README_SHOTS === '1';
const APP_HOST = 'app.example.com';
const OTHER_HOST = 'stats.example-analytics.com';
const server = readmeShots
  ? await startServer({ port: 8080, thirdParty: (p) => `http://${OTHER_HOST}:${p}` })
  : await startServer();
const base = readmeShots ? `http://${APP_HOST}:${server.port}` : `http://localhost:${server.port}`;
const otherHost = readmeShots ? OTHER_HOST : '127.0.0.1';
// Keeps the copied curls on the local server instead of the real example.com.
const resolveFlag = readmeShots ? `--resolve ${APP_HOST}:${server.port}:127.0.0.1` : '';
const profile = mkdtempSync(path.join(tmpdir(), 'curl-grab-e2e-'));

const context = await chromium.launchPersistentContext(profile, {
  channel: 'chromium',
  headless: true,
  deviceScaleFactor: readmeShots ? 2 : 1,
  args: [
    `--disable-extensions-except=${extensionDir}`,
    `--load-extension=${extensionDir}`,
    ...(readmeShots
      ? [
          `--host-resolver-rules=MAP ${APP_HOST} 127.0.0.1, MAP ${OTHER_HOST} 127.0.0.1`,
          // Clipboard reads need a secure origin; localhost is one, this isn't.
          `--unsafely-treat-insecure-origin-as-secure=${base}`,
        ]
      : []),
  ],
});

function withTimeout(promise, ms, what) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

let failures = 0;
async function step(name, fn) {
  try {
    await withTimeout(fn(), 60_000, name);
    console.log(`ok   ${name}`);
  } catch (err) {
    failures += 1;
    console.log(`FAIL ${name}\n${err.stack}`);
  }
}

try {
  const worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker');
  const extensionId = new URL(worker.url()).host;

  // Opens a site in a tab and returns its tab ID, as the popup would see it.
  async function openSite(url) {
    const page = await context.newPage();
    await page.goto(url);
    await page.bringToFront();
    const tabId = await worker.evaluate(async () => {
      const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      return tab.id;
    });
    return { page, tabId };
  }

  async function openPopup(tabId, { dark = false } = {}) {
    const popup = await context.newPage();
    // Dark emulation on top of a viewport override tiles 2x screenshots, so
    // the dark page keeps the default viewport; the body is 480px wide either way.
    if (dark) await popup.emulateMedia({ colorScheme: 'dark' });
    else await popup.setViewportSize({ width: 480, height: 600 });
    await popup.goto(`chrome-extension://${extensionId}/popup.html?tabId=${tabId}`);
    return popup;
  }

  async function waitDone(popup) {
    await popup.waitForSelector('body[data-status="done"]', { timeout: 30_000 });
  }

  async function shot(popup, name) {
    // Chrome sizes the real popup to its content, so crop to the body.
    // Resizing the viewport before a shot tiles the image at 2x, so clip a
    // full-page shot to the body instead.
    const box = await popup.locator('body').boundingBox();
    await popup.screenshot({ path: path.join(shotsDir, `${name}.png`), fullPage: true, clip: { x: 0, y: 0, width: 480, height: Math.ceil(box.height) } });
  }

  // Reads the browser clipboard from a focused page on the test site.
  async function clipboard(page) {
    await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: base });
    await page.bringToFront();
    return withTimeout(page.evaluate(() => navigator.clipboard.readText()), 5_000, 'clipboard read');
  }

  // Async on purpose: a sync exec would block the event loop the test server runs on.
  async function runCurl(curl) {
    const before = server.seen.length;
    await promisify(execFile)('bash', ['-c', `${curl} ${resolveFlag} --silent --show-error --fail --max-time 5 --output /dev/null`], { timeout: 10_000 });
    return server.seen.slice(before);
  }

  const app = await openSite(`${base}/app`);
  let popup;

  await step('first capture lists same-site requests and preselects the authorized API call', async () => {
    popup = await openPopup(app.tabId);
    await waitDone(popup);
    const paths = await popup.$$eval('#list li .path', (els) => els.map((e) => e.textContent));
    assert.deepEqual(paths.sort(), ['/api/events', '/api/list', '/api/list/', '/api/me', '/api/orders/42', '/api/orders/42/items?page=1', '/app'].sort());
    const selected = await popup.$eval('[aria-selected="true"] .path', (e) => e.textContent);
    // The authorized API call outranks the analytics POST to /api/events.
    assert.equal(selected, '/api/orders/42');
    assert.match(await popup.textContent('#band.pending'), /Not copied yet/);
    // The dashed clipboard line previews what Enter would copy, secrets masked.
    await popup.waitForFunction(() => /\/api\/orders\/42'/.test(document.querySelector('#band-curl')?.textContent ?? ''));
    assert.match(await popup.textContent('#band-curl'), /authorization: Bearer ••••/i);
    // A filter that hides the highlighted row moves the highlight to a visible one.
    await popup.fill('#filter', 'items');
    assert.equal(await popup.$eval('[aria-selected="true"] .path', (e) => e.textContent), '/api/orders/42/items?page=1');
    await popup.fill('#filter', '');
    await shot(popup, '1-pick');
  });

  await step('clicking a row copies a working curl with auth and cookies', async () => {
    await popup.click('#list li:has(.path:text-is("/api/orders/42"))');
    await popup.waitForFunction(() => /\/api\/orders\/42'/.test(document.querySelector('#band.copied #band-curl span')?.textContent ?? ''));
    await shot(popup, '2-copied');
    const curl = await clipboard(app.page);
    assert.ok(curl.startsWith(`curl '${base}/api/orders/42'`), curl);
    assert.match(curl, /-b 'session=sess-abc123'/);
    const [hit] = await runCurl(curl);
    assert.equal(hit.url, '/api/orders/42');
    assert.equal(hit.headers.authorization, 'Bearer test-token');
    assert.equal(hit.headers.cookie, 'session=sess-abc123');
  });

  await step('a cached redirect hop does not steal the next hop\'s cookies', async () => {
    await popup.bringToFront();
    await popup.click('#list li:has(.path:text-is("/api/list/"))');
    await popup.waitForFunction(() => /\/api\/list\/'/.test(document.querySelector('#band.copied #band-curl span')?.textContent ?? ''));
    const finalHop = await clipboard(app.page);
    assert.match(finalHop, /-b 'session=sess-abc123'/, 'the hop that went to the network keeps its cookie');
    await popup.bringToFront();
    await popup.click('#list li:has(.path:text-is("/api/list"))');
    await popup.waitForFunction(() => /\/api\/list'/.test(document.querySelector('#band.copied #band-curl span')?.textContent ?? ''));
    const cachedHop = await clipboard(app.page);
    assert.doesNotMatch(cachedHop, /session=/, 'the cached 301 never sent a cookie');
    // Put the remembered pick back for the next step.
    await popup.bringToFront();
    await popup.click('#list li:has(.path:text-is("/api/orders/42"))');
    await popup.waitForFunction(() => /\/api\/orders\/42'/.test(document.querySelector('#band.copied #band-curl span')?.textContent ?? ''));
  });

  await step('the next capture on the site copies the remembered request by itself', async () => {
    await popup.click('#capture');
    await popup.waitForFunction(() => /matches your last pick/i.test(document.getElementById('band').textContent), null, { timeout: 30_000 });
    await shot(popup, '3-remembered');
    const curl = await clipboard(app.page);
    assert.match(curl, /\/api\/orders\/42'/);
  });

  await step('show everything reveals assets and other sites', async () => {
    await popup.bringToFront();
    await popup.click('#more');
    const hosts = await popup.$$eval('#list li .host', (els) => els.map((e) => e.textContent));
    assert.ok(hosts.some((h) => h.startsWith(otherHost)), 'the other-site beacon should be listed');
    const paths = await popup.$$eval('#list li .path', (els) => els.map((e) => e.textContent));
    assert.ok(paths.includes('/img/logo.png'));
    await shot(popup, '4-everything');
    await popup.click('#more');
  });

  await step('leave out cookies drops -b and keeps the auth header', async () => {
    await popup.check('#strip');
    // Ticking the box re-copies what's already on the clipboard.
    await popup.waitForFunction(() => /cookies left out/i.test(document.getElementById('band').textContent));
    const recopied = await clipboard(app.page);
    assert.doesNotMatch(recopied, /-b /);
    await popup.bringToFront();
    await popup.click('#list li:has(.path:text-is("/api/orders/42"))');
    await popup.waitForFunction(() => /cookies left out/i.test(document.getElementById('band').textContent));
    const curl = await clipboard(app.page);
    assert.doesNotMatch(curl, /-b /);
    assert.match(curl, /authorization: Bearer test-token/i);
    await popup.bringToFront();
    await popup.uncheck('#strip');
  });

  await step('rows still copy after the page changes its URL with the popup open', async () => {
    await app.page.evaluate(() => history.pushState({}, '', '/app?tab=2'));
    await new Promise((r) => setTimeout(r, 500));
    await popup.bringToFront();
    await popup.click('#list li:has(.path:text-is("/api/me"))');
    await popup.waitForFunction(() => /\/api\/me'/.test(document.querySelector('#band.copied #band-curl span')?.textContent ?? ''), null, { timeout: 5_000 });
  });

  await step('record mode catches a click-triggered POST with its body intact', async () => {
    await popup.bringToFront();
    await popup.click('#record');
    await popup.waitForFunction(() => document.querySelector('#band.rec')?.textContent.includes('Recording'));
    await app.page.click('#note');
    await popup.waitForSelector('#list li:has(.path:text-is("/api/orders/42/notes"))', { timeout: 10_000 });
    await popup.bringToFront();
    await shot(popup, '5-recording');
    await popup.click('#record');
    await popup.click('#list li:has(.path:text-is("/api/orders/42/notes"))');
    await popup.waitForFunction(() => /\/notes'/.test(document.querySelector('#band.copied #band-curl span')?.textContent ?? ''));
    const curl = await clipboard(app.page);
    assert.match(curl, /--data-raw '\{"text":"Customer'\\''s gift note\\nline two"\}'/);
    const [hit] = await runCurl(curl);
    assert.equal(hit.method, 'POST');
    assert.deepEqual(JSON.parse(hit.body), { text: "Customer's gift note\nline two" });
  });

  await step('a page whose only same-site request is the document copies it automatically', async () => {
    const report = await openSite(`${base}/report`);
    const p = await openPopup(report.tabId);
    await p.waitForFunction(() => /only page or API request to this site/i.test(document.getElementById('band').textContent), null, { timeout: 30_000 });
    await shot(p, '6-only');
    const curl = await clipboard(report.page);
    assert.ok(curl.startsWith(`curl '${base}/report'`), curl);
    await Promise.all([p.close(), report.page.close()]);
  });

  await step('a page that came from a form records instead of resubmitting it', async () => {
    const form = await openSite(`${base}/form`);
    await Promise.all([form.page.waitForURL('**/checkout'), form.page.click('#buy')]);
    const posts = () => server.seen.filter((r) => r.method === 'POST' && r.url === '/checkout').length;
    assert.equal(posts(), 1);
    const p = await openPopup(form.tabId);
    await p.waitForSelector('#band.rec', { timeout: 10_000 });
    assert.match(await p.textContent('#band'), /reloading would send the form again/);
    await shot(p, '9-form');
    await new Promise((r) => setTimeout(r, 1500));
    assert.equal(posts(), 1, 'opening the popup must not resubmit the form');
    await p.click('#record');

    // The history entry stops saying "form" after an in-page link, but a
    // reload would still re-POST.
    await form.page.click('#to-top');
    const again = await openPopup(form.tabId);
    await again.waitForSelector('#band.rec', { timeout: 10_000 });
    await new Promise((r) => setTimeout(r, 1500));
    assert.equal(posts(), 1, 'a POST result reached by an anchor must not be resubmitted');
    await again.click('#record');
    await Promise.all([p.close(), again.close(), form.page.close()]);
  });

  await step('a GET search form still reloads and captures normally', async () => {
    const search = await openSite(`${base}/search`);
    await Promise.all([search.page.waitForURL('**/results?q=lamps'), search.page.click('#go')]);
    const gets = () => server.seen.filter((r) => r.method === 'GET' && r.url === '/results?q=lamps').length;
    const p = await openPopup(search.tabId);
    await p.waitForSelector('body[data-status="done"]', { timeout: 30_000 });
    assert.equal(gets(), 2, 'the reload should have fetched the results page again');
    assert.match(await p.textContent('#band'), /only page or API request/i);
    await Promise.all([p.close(), search.page.close()]);
  });

  await step('dark mode renders', async () => {
    const p = await openPopup(app.tabId, { dark: true });
    await waitDone(p);
    await shot(p, '7-dark');
    await p.close();
  });

  await step('a chrome:// page shows a clear error', async () => {
    const page = await context.newPage();
    await page.goto('chrome://version');
    await page.bringToFront();
    const tabId = await worker.evaluate(async () => {
      const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      return tab.id;
    });
    const p = await openPopup(tabId);
    await p.waitForSelector('#band.error', { timeout: 10_000 });
    await shot(p, '8-error');
    await Promise.all([p.close(), page.close()]);
  });
  await step('after the tab navigates, the popup captures the new page instead of reusing the old capture', async () => {
    await app.page.goto(`${base}/report`);
    const p = await openPopup(app.tabId);
    await p.waitForFunction(() => /only page or API request/i.test(document.getElementById('band').textContent), null, { timeout: 30_000 });
    assert.match(await p.getAttribute('#site', 'title'), /\/report$/);
  });
} finally {
  await context.close();
  server.close();
  rmSync(profile, { recursive: true, force: true });
}

console.log(failures ? `\n${failures} failed` : '\nall passed');
process.exit(failures ? 1 : 0);
