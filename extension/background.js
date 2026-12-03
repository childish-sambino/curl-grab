import { buildCurl, previewCurl } from './lib/curl.js';
import { bestOf, isCandidate, isSameSite, patternOf, pickAuto, siteOf } from './lib/pick.js';

const PROTOCOL_VERSION = '1.3';
// A capture younger than this is shown again instead of reloading the page.
const REUSE_MS = 60_000;
// After the load event, the capture ends once the network is quiet this long.
const QUIET_MS = 1_000;
// A page that never finishes loading still ends its capture after this long.
const RELOAD_CAP_MS = 20_000;
const MAX_REQUESTS = 2_000;
// Network.enable includes bodies up to this size inline; larger ones are fetched.
const INLINE_BODY_BYTES = 1_000_000;

// tabId -> capture. Captures hold cookies and tokens, so they live only in
// memory and in storage.session (also memory-only), never on disk.
const captures = new Map();
// tabId -> Set of popup ports watching that tab.
const watchers = new Map();
// tabId -> timer and pending body fetches, which can't be serialized.
const timers = new Map();
const pendingBodies = new Map();
// tabId -> tail of the queue that runs starts and finishes one at a time,
// so a capture can never detach or overwrite the one that replaced it.
const queues = new Map();

const ready = restore();

async function restore() {
  const { captures: saved = {} } = await chrome.storage.session.get('captures');
  for (const [tabId, capture] of Object.entries(saved)) {
    if (!captures.has(Number(tabId))) captures.set(Number(tabId), capture);
  }
}

// Saves finished captures, minus the bookkeeping only needed while capturing.
async function persist() {
  const done = {};
  for (const [tabId, c] of captures) {
    if (c.status === 'capturing') continue;
    const { hops, extra, noExtra, ...rest } = c;
    done[tabId] = rest;
  }
  try {
    await chrome.storage.session.set({ captures: done });
  } catch (err) {
    console.warn('curl-grab: could not save captures', err);
  }
}

async function settings() {
  const { stripCookies = false, remembered = {} } = await chrome.storage.local.get(['stripCookies', 'remembered']);
  return { stripCookies, remembered };
}

function serial(tabId, fn) {
  const run = (queues.get(tabId) ?? Promise.resolve()).then(fn);
  queues.set(tabId, run.catch(() => {}));
  return run;
}

// --- Capturing -------------------------------------------------------------

function newCapture(tabId, mode) {
  return {
    tabId,
    mode, // 'reload' or 'record'
    status: 'capturing', // then 'done' or 'error'
    error: null,
    // Why a reload became a recording, when it did.
    note: null,
    startedAt: Date.now(),
    finishedAt: null,
    lastActivity: Date.now(),
    loaded: false,
    pageUrl: '',
    mainFrameId: null,
    // While true, the reload's own document request is held until its
    // method is known.
    guardingReload: false,
    // Set once the tab has navigated after the capture finished.
    stale: false,
    requests: [],
    hops: {}, // requestId -> indexes into requests, one per redirect hop
    extra: {}, // requestId -> full header sets, in arrival order
    noExtra: {}, // requestId -> hop numbers Chrome said get no full header set
    copied: null,
  };
}

function start(tabId, mode) {
  return serial(tabId, async () => {
    const old = captures.get(tabId);
    if (old?.status === 'capturing') {
      old.status = 'done';
      old.finishedAt = Date.now();
    }
    clearTimeout(timers.get(tabId));
    timers.delete(tabId);
    pendingBodies.delete(tabId);

    const c = newCapture(tabId, mode);
    captures.set(tabId, c);
    setBadge(c);
    broadcast(c);

    // Clears a session left behind by an earlier service worker.
    await detach(tabId);
    try {
      await chrome.debugger.attach({ tabId }, PROTOCOL_VERSION);
    } catch (err) {
      return fail(c, attachError(err));
    }
    try {
      await send(tabId, 'Network.enable', { maxPostDataSize: INLINE_BODY_BYTES });
      await send(tabId, 'Page.enable');
      const { frameTree } = await send(tabId, 'Page.getFrameTree');
      c.pageUrl = frameTree.frame.url;
      c.mainFrameId = frameTree.frame.id;
      if (mode === 'reload') {
        // Reloading through the debugger skips Chrome's "Confirm Form
        // Resubmission" prompt, so the reload's document request is paused
        // and checked: anything but a GET would send a form again.
        await send(tabId, 'Fetch.enable', { patterns: [{ resourceType: 'Document', requestStage: 'Request' }] });
        c.guardingReload = true;
        await send(tabId, 'Page.reload');
        tick(c);
      }
    } catch (err) {
      await detach(tabId);
      return fail(c, String(err?.message ?? err));
    }
    setBadge(c);
    broadcast(c);
  });
}

function attachError(err) {
  const msg = String(err?.message ?? err);
  if (/another debugger/i.test(msg)) {
    return 'Another extension is debugging this tab. Turn it off or use a different tab, then try again.';
  }
  if (/cannot (access|attach)|chrome:\/\/|chrome-extension:/i.test(msg)) {
    return "Chrome doesn't let extensions capture its own pages or the Web Store.";
  }
  return msg;
}

function send(tabId, method, params) {
  return chrome.debugger.sendCommand({ tabId }, method, params);
}

async function detach(tabId) {
  clearTimeout(timers.get(tabId));
  timers.delete(tabId);
  try {
    await chrome.debugger.detach({ tabId });
  } catch {
    // Not attached: the tab closed, or the user cancelled the infobar.
  }
}

// Ends a reload capture once the page has loaded and gone quiet.
function tick(c) {
  clearTimeout(timers.get(c.tabId));
  timers.set(c.tabId, setTimeout(() => {
    if (c.status !== 'capturing') return;
    const now = Date.now();
    const quiet = c.loaded && now - c.lastActivity >= QUIET_MS;
    if (quiet || now - c.startedAt >= RELOAD_CAP_MS) finish(c);
    else tick(c);
  }, 250));
}

// autoCopy is off when the user cancelled the capture, since a clipboard
// overwrite then would be a surprise.
function finish(c, { autoCopy = true, attached = true } = {}) {
  return serial(c.tabId, async () => {
    if (captures.get(c.tabId) !== c || c.status !== 'capturing') return;
    c.status = 'done';
    c.finishedAt = Date.now();
    // Bodies can only be fetched while attached.
    await Promise.allSettled(pendingBodies.get(c.tabId) ?? []);
    pendingBodies.delete(c.tabId);
    if (attached) await detach(c.tabId);

    // Someone who already picked a request while it was capturing keeps it.
    if (autoCopy && !c.copied) {
      const { remembered } = await settings();
      const auto = pickAuto(c.requests, c.pageUrl, remembered[siteOf(c.pageUrl)]?.pattern);
      if (auto) await copy(c, auto.req, auto.reason);
    }

    await persist();
    setBadge(c);
    broadcast(c);
  });
}

function fail(c, message) {
  c.status = 'error';
  c.error = message;
  c.finishedAt = Date.now();
  setBadge(c);
  broadcast(c);
}

chrome.debugger.onEvent.addListener((source, method, params) => {
  const c = captures.get(source.tabId);
  if (!c || c.status !== 'capturing') return;
  switch (method) {
    case 'Network.requestWillBeSent': onRequest(c, params); break;
    case 'Network.requestWillBeSentExtraInfo': onExtraInfo(c, params); break;
    case 'Network.requestServedFromCache': markNoExtra(c, params.requestId); break;
    case 'Fetch.requestPaused': onPaused(c, params); return;
    case 'Network.responseReceived': onResponse(c, params); break;
    case 'Network.loadingFinished': c.lastActivity = Date.now(); break;
    case 'Network.loadingFailed': onFailed(c, params); break;
    case 'Page.loadEventFired': c.loaded = true; c.lastActivity = Date.now(); break;
    case 'Page.frameNavigated':
      if (!params.frame.parentId) c.pageUrl = params.frame.url;
      break;
    default: return;
  }
  scheduleBroadcast(c);
});

chrome.debugger.onDetach.addListener((source) => {
  const c = captures.get(source.tabId);
  // The user closed the "is debugging this browser" bar, or the tab went away.
  if (c?.status === 'capturing') finish(c, { autoCopy: false, attached: false });
});

async function onPaused(c, { requestId, request, frameId }) {
  const tabId = c.tabId;
  const isReloadDocument = c.guardingReload && frameId === c.mainFrameId;
  try {
    if (isReloadDocument) {
      c.guardingReload = false;
      if (request.method !== 'GET') {
        await send(tabId, 'Fetch.failRequest', { requestId, errorReason: 'Aborted' });
        // The reload never happened, so nothing captured so far belongs to it.
        clearTimeout(timers.get(tabId));
        timers.delete(tabId);
        Object.assign(c, { mode: 'record', note: 'form', requests: [], hops: {}, extra: {}, noExtra: {} });
        setBadge(c);
        broadcast(c);
      } else {
        await send(tabId, 'Fetch.continueRequest', { requestId });
      }
      await send(tabId, 'Fetch.disable');
      return;
    }
    await send(tabId, 'Fetch.continueRequest', { requestId });
  } catch {
    // The tab navigated or closed while the request was paused.
  }
}

function lastHop(c, requestId) {
  const hops = c.hops[requestId];
  return hops ? c.requests[hops[hops.length - 1]] : undefined;
}

function onRequest(c, { requestId, request, type, redirectResponse, redirectHasExtraInfo }) {
  c.lastActivity = Date.now();
  if (redirectResponse) {
    const prev = lastHop(c, requestId);
    if (prev) {
      prev.status = redirectResponse.status;
      prev.mimeType = redirectResponse.mimeType;
    }
    // A redirect that never touched the network (cached, HSTS) gets no full
    // header set, and the next set Chrome sends belongs to the next hop.
    if (redirectHasExtraInfo === false) markNoExtra(c, requestId);
  }
  if (c.requests.length >= MAX_REQUESTS) return;

  const hops = (c.hops[requestId] ??= []);
  const req = {
    key: `${requestId}:${hops.length}`,
    url: request.url,
    method: request.method,
    type: type ?? 'Other',
    headers: request.headers,
    extraHeaders: null,
    postData: request.postData ?? decodeEntries(request.postDataEntries),
    status: null,
    mimeType: null,
    failed: false,
    at: Date.now() - c.startedAt,
  };
  hops.push(c.requests.length);
  c.requests.push(req);
  assignExtra(c, requestId);

  if (request.hasPostData && req.postData === null) fetchBody(c, requestId, req);
}

function decodeEntries(entries) {
  if (!entries?.length) return null;
  const chunks = entries.map((e) => Uint8Array.from(atob(e.bytes ?? ''), (ch) => ch.charCodeAt(0)));
  const bytes = new Uint8Array(chunks.reduce((n, ch) => n + ch.length, 0));
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return new TextDecoder().decode(bytes);
}

function fetchBody(c, requestId, req) {
  const promise = send(c.tabId, 'Network.getRequestPostData', { requestId })
    .then(({ postData, base64Encoded }) => {
      req.postData = base64Encoded ? decodeEntries([{ bytes: postData }]) : postData;
    })
    .catch(() => {
      // Chrome no longer has the body; the curl goes out without it.
    });
  if (!pendingBodies.has(c.tabId)) pendingBodies.set(c.tabId, new Set());
  pendingBodies.get(c.tabId).add(promise);
}

function onExtraInfo(c, { requestId, headers }) {
  c.lastActivity = Date.now();
  (c.extra[requestId] ??= []).push(headers);
  assignExtra(c, requestId);
}

// The current hop never went to the network, so it gets no full header set.
function markNoExtra(c, requestId) {
  const hops = c.hops[requestId];
  if (!hops?.length) return;
  const skipped = (c.noExtra[requestId] ??= []);
  if (!skipped.includes(hops.length - 1)) skipped.push(hops.length - 1);
  assignExtra(c, requestId);
}

// Pairs full header sets with the hops that went to the network, in order.
// Recomputed on every event, since Chrome can report a set before its hop,
// and learns that a hop was cached only after the fact.
function assignExtra(c, requestId) {
  const hops = c.hops[requestId] ?? [];
  const skipped = new Set(c.noExtra[requestId] ?? []);
  const sets = c.extra[requestId] ?? [];
  let next = 0;
  hops.forEach((index, hop) => {
    c.requests[index].extraHeaders = skipped.has(hop) ? null : (sets[next++] ?? null);
  });
}

function onResponse(c, { requestId, type, response, hasExtraInfo }) {
  c.lastActivity = Date.now();
  const req = lastHop(c, requestId);
  if (!req) return;
  req.status = response.status;
  req.mimeType = response.mimeType;
  if (type) req.type = type;
  if (hasExtraInfo === false) markNoExtra(c, requestId);
}

function onFailed(c, { requestId, errorText, canceled }) {
  c.lastActivity = Date.now();
  const req = lastHop(c, requestId);
  if (req && !canceled) req.failed = errorText || true;
}

// --- Copying ---------------------------------------------------------------

async function ensureOffscreen() {
  const existing = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
  if (existing.length > 0) return;
  try {
    await chrome.offscreen.createDocument({
      url: 'offscreen.html',
      reasons: ['CLIPBOARD'],
      justification: 'Copy the curl command to the clipboard.',
    });
  } catch (err) {
    // Two copies racing to create it is fine; anything else isn't.
    if (!/single offscreen/i.test(String(err?.message))) throw err;
  }
}

async function writeClipboard(text) {
  await ensureOffscreen();
  const res = await chrome.runtime.sendMessage({ target: 'offscreen', type: 'copy', text });
  if (!res?.ok) throw new Error('The clipboard refused the copy. Click the request to try again.');
}

// Returns whether the copy worked.
async function copy(c, req, reason) {
  const { stripCookies } = await settings();
  try {
    await writeClipboard(buildCurl(req, { stripCookies }));
    c.copied = { key: req.key, reason, at: Date.now(), cookiesLeftOut: stripCookies };
    return true;
  } catch (err) {
    c.copied = { key: req.key, reason, at: Date.now(), error: String(err?.message ?? err) };
    return false;
  }
}

async function remember(c, req) {
  const pattern = patternOf(req);
  if (!pattern) return;
  const { remembered } = await settings();
  remembered[siteOf(c.pageUrl)] = { pattern, at: Date.now() };
  await chrome.storage.local.set({ remembered });
}

async function forget(c) {
  const { remembered } = await settings();
  delete remembered[siteOf(c.pageUrl)];
  await chrome.storage.local.set({ remembered });
}

// --- Badge -----------------------------------------------------------------

function setBadge(c) {
  const tabId = c.tabId;
  let text = '';
  let color = '#5f6368';
  if (c.status === 'error') {
    text = '!';
    color = '#d93025';
  } else if (c.status === 'capturing') {
    text = c.mode === 'record' ? 'REC' : '…';
    color = c.mode === 'record' ? '#d93025' : '#5f6368';
  } else if (c.copied && !c.copied.error) {
    text = '✓';
    color = '#188038';
  } else {
    const n = c.requests.filter((r) => isCandidate(r) && isSameSite(r, c.pageUrl)).length;
    text = n > 0 ? String(n) : '';
    color = '#1a73e8';
  }
  chrome.action.setBadgeText({ tabId, text }).catch(() => {});
  chrome.action.setBadgeBackgroundColor({ tabId, color }).catch(() => {});
}

// --- Popup -----------------------------------------------------------------

async function view(c) {
  const { stripCookies, remembered } = await settings();
  const site = siteOf(c.pageUrl);
  const pattern = remembered[site]?.pattern ?? null;
  const pageHost = hostOf(c.pageUrl);
  const shortlist = c.requests.filter((r) => isCandidate(r) && isSameSite(r, c.pageUrl));
  const best = bestOf(shortlist);

  return {
    tabId: c.tabId,
    mode: c.mode,
    status: c.status,
    error: c.error,
    note: c.note,
    pageUrl: c.pageUrl,
    site,
    elapsed: (c.finishedAt ?? Date.now()) - c.startedAt,
    copied: c.copied,
    rememberedPattern: pattern,
    stripCookies,
    bestKey: best?.key ?? null,
    requests: c.requests.map((r) => {
      const url = safeUrl(r.url);
      return {
        key: r.key,
        method: r.method,
        url: r.url,
        host: url?.host ?? '',
        path: url ? url.pathname + url.search : r.url,
        otherHost: url ? url.host !== pageHost : true,
        type: r.type,
        status: r.status,
        failed: Boolean(r.failed),
        shortlisted: isCandidate(r) && isSameSite(r, c.pageUrl),
        matchesRemembered: pattern !== null && patternOf(r) === pattern,
      };
    }),
  };
}

function safeUrl(url) {
  try {
    return new URL(url);
  } catch {
    return null;
  }
}

function hostOf(url) {
  return safeUrl(url)?.host ?? '';
}

async function broadcast(c) {
  const ports = watchers.get(c.tabId);
  if (!ports?.size) return;
  const state = await view(c);
  for (const port of ports) port.postMessage({ type: 'state', state });
}

const broadcastTimers = new Map();
function scheduleBroadcast(c) {
  if (broadcastTimers.has(c.tabId)) return;
  broadcastTimers.set(c.tabId, setTimeout(() => {
    broadcastTimers.delete(c.tabId);
    broadcast(c);
  }, 200));
}

function isFresh(c) {
  if (c.status === 'capturing') return true;
  if (c.status === 'error' || c.stale) return false;
  // A finished recording stays until the tab navigates; reloading can't reproduce it.
  if (c.mode === 'record') return true;
  return Date.now() - c.finishedAt < REUSE_MS;
}

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'popup') return;
  let tabId = null;

  port.onMessage.addListener(async (msg) => {
    await ready;
    if (msg.type === 'open') {
      tabId = msg.tabId;
      if (!watchers.has(tabId)) watchers.set(tabId, new Set());
      watchers.get(tabId).add(port);
      const c = captures.get(tabId);
      if (c && isFresh(c)) broadcast(c);
      else start(tabId, 'reload');
      return;
    }

    if (tabId === null) return;
    const c = captures.get(tabId);
    switch (msg.type) {
      case 'capture':
        start(tabId, 'reload');
        break;
      case 'record':
        start(tabId, 'record');
        break;
      case 'stop':
        if (c) finish(c);
        break;
      case 'copy': {
        const req = c?.requests.find((r) => r.key === msg.key);
        if (!req) return;
        const ok = await copy(c, req, 'picked');
        if (ok) await remember(c, req);
        await persist();
        setBadge(c);
        broadcast(c);
        port.postMessage({ type: 'copied', ok });
        break;
      }
      case 'preview': {
        const req = c?.requests.find((r) => r.key === msg.key);
        if (!req) return;
        const { stripCookies } = await settings();
        port.postMessage({ type: 'preview', key: msg.key, preview: previewCurl(req, { stripCookies }) });
        break;
      }
      case 'forget':
        if (c) {
          await forget(c);
          broadcast(c);
        }
        break;
      case 'stripCookies': {
        await chrome.storage.local.set({ stripCookies: Boolean(msg.value) });
        // Re-copy, so the clipboard matches the box that was just ticked.
        const copiedReq = c?.copied && !c.copied.error && c.requests.find((r) => r.key === c.copied.key);
        if (copiedReq) {
          await copy(c, copiedReq, c.copied.reason);
          await persist();
          setBadge(c);
        }
        if (c) broadcast(c);
        break;
      }
    }
  });

  port.onDisconnect.addListener(() => {
    watchers.get(tabId)?.delete(port);
  });
});

// A finished capture belongs to the page it captured. Once the tab starts
// loading something else, mark it stale, so reopening the popup captures
// again instead of showing the old one. It's kept, not dropped, because this
// also fires for iframe navigations, pushState, and hash changes while a
// popup may still be showing the list. Captures in progress fire this too
// (their own reload) and keep going.
chrome.tabs.onUpdated.addListener(async (tabId, info) => {
  if (info.status !== 'loading') return;
  await ready;
  const c = captures.get(tabId);
  if (!c || c.status === 'capturing' || c.stale) return;
  c.stale = true;
  chrome.action.setBadgeText({ tabId, text: '' }).catch(() => {});
  persist();
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  await ready;
  clearTimeout(timers.get(tabId));
  timers.delete(tabId);
  pendingBodies.delete(tabId);
  watchers.delete(tabId);
  queues.delete(tabId);
  if (captures.delete(tabId)) persist();
});
