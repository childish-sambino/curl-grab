const $ = (id) => document.getElementById(id);

const params = new URLSearchParams(location.search);
// Tests open the popup as a page and pass the tab to watch.
const testTabId = params.has('tabId') ? Number(params.get('tabId')) : null;
const tabId = testTabId ?? (await chrome.tabs.query({ active: true, currentWindow: true }))[0]?.id;

let state = null;
let showAll = false;
let selectedKey = null;
let userMovedSelection = false;
// The masked curl shown in the clipboard line, and what it was asked for.
let preview = null;
let previewAsked = '';

const port = chrome.runtime.connect({ name: 'popup' });
port.onMessage.addListener((msg) => {
  if (msg.type === 'state') {
    state = msg.state;
    render();
  } else if (msg.type === 'preview') {
    if (msg.key === bandSubjectKey()) {
      preview = { ...msg.preview, key: msg.key };
      renderBand();
    }
  } else if (msg.type === 'copied' && msg.ok && testTabId === null) {
    // Let the confirmation show for a beat, then get out of the way.
    setTimeout(() => window.close(), 600);
  }
});
port.postMessage({ type: 'open', tabId });

const filter = $('filter');
filter.focus();

filter.addEventListener('input', () => {
  userMovedSelection = false;
  render();
});
// Arrows and Enter work wherever focus is, except Enter on a button or
// checkbox, which keeps its usual meaning.
document.addEventListener('keydown', onKey);

// Buttons hand focus back to the filter, so the keyboard keeps working.
function onButton(id, fn) {
  $(id).addEventListener('click', () => {
    fn();
    filter.focus();
  });
}

onButton('more', () => {
  showAll = !showAll;
  render();
});
onButton('capture', () => {
  userMovedSelection = false;
  port.postMessage({ type: 'capture' });
});
onButton('record', () => {
  userMovedSelection = false;
  port.postMessage({ type: isRecording() ? 'stop' : 'record' });
});
onButton('forget', () => port.postMessage({ type: 'forget' }));
$('strip').addEventListener('change', (e) => {
  port.postMessage({ type: 'stripCookies', value: e.target.checked });
  filter.focus();
});
$('list').addEventListener('click', (e) => {
  const row = e.target.closest('[data-key]');
  if (row) copy(row.dataset.key);
});

function isRecording() {
  return state?.mode === 'record' && state.status === 'capturing';
}

function copiedOk() {
  return state?.copied && !state.copied.error ? state.copied : null;
}

function copy(key) {
  selectedKey = key;
  userMovedSelection = true;
  port.postMessage({ type: 'copy', key });
}

function onKey(e) {
  const onControl = e.target instanceof HTMLButtonElement || (e.target instanceof HTMLInputElement && e.target !== filter);
  const rows = visibleRequests().all;
  if (!rows.length) return;
  const i = Math.max(0, rows.findIndex((r) => r.key === selectedKey));
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    const next = e.key === 'ArrowDown' ? Math.min(rows.length - 1, i + 1) : Math.max(0, i - 1);
    selectedKey = rows[next].key;
    userMovedSelection = true;
    render();
  } else if (e.key === 'Enter' && !onControl) {
    e.preventDefault();
    copy(rows[i].key);
  }
}

// The shortlist (plus whatever is copied or remembered), then, when shown,
// everything else as its own group.
function visibleRequests() {
  if (!state || state.status === 'error') return { primary: [], rest: [], all: [] };
  const words = filter.value.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const matches = (r) => words.every((w) => `${r.method} ${r.url}`.toLowerCase().includes(w));
  const isPrimary = (r) => r.shortlisted || r.matchesRemembered || r.key === state.copied?.key;
  const primary = state.requests.filter((r) => isPrimary(r) && matches(r));
  const rest = showAll ? state.requests.filter((r) => !isPrimary(r) && matches(r)) : [];
  return { primary, rest, all: [...primary, ...rest] };
}

// The request the clipboard line is about: what's copied, or else what
// Enter would copy.
function bandSubjectKey() {
  return copiedOk()?.key ?? selectedKey;
}

function render() {
  if (!state) return;
  const capturing = state.status === 'capturing';
  const recording = isRecording();
  const failed = state.status === 'error';
  document.body.dataset.status = state.status;

  $('site').textContent = state.site || 'This page';
  $('site').title = state.pageUrl;
  $('status').textContent = statusLine();
  $('strip').checked = state.stripCookies;
  $('record').textContent = recording ? 'Stop recording' : 'Record clicks';
  $('record').classList.toggle('danger', recording);
  // Reloading would throw a recording away, and a reload is already underway otherwise.
  $('capture').disabled = capturing;
  document.querySelector('.search').hidden = failed;

  renderList(capturing, recording);
  askForPreview();
  renderBand();
}

function statusLine() {
  if (state.status !== 'done') return '';
  const shown = state.requests.filter((r) => r.shortlisted).length;
  const hidden = state.requests.length - shown;
  return hidden ? `${shown} shown, ${hidden} hidden` : `${shown} ${shown === 1 ? 'request' : 'requests'}`;
}

function askForPreview() {
  const key = bandSubjectKey();
  const ask = `${key}|${state.stripCookies}|${state.status}|${state.copied?.at ?? ''}`;
  if (ask === previewAsked) return;
  previewAsked = ask;
  if (!key) {
    preview = null;
    return;
  }
  if (preview && preview.key !== key) preview = null;
  port.postMessage({ type: 'preview', key });
}

function renderBand() {
  const band = $('band');
  const copied = copiedOk();
  let kind;
  let mark = null;
  let title = '';
  let reason = '';

  if (state.status === 'error') {
    [kind, title, reason] = ['error', "Couldn't capture this tab.", state.error];
  } else if (state.copied?.error) {
    [kind, title, reason] = ['error', "Couldn't copy.", state.copied.error];
  } else if (copied) {
    kind = 'copied';
    mark = checkIcon();
    title = 'On clipboard';
    reason = {
      only: 'The only page or API request to this site.',
      remembered: `Matches your last pick on ${state.site}.`,
      picked: `Copies automatically next time on ${state.site}.`,
    }[copied.reason] ?? '';
  } else if (isRecording()) {
    kind = 'rec';
    mark = pulse();
    title = 'Recording';
    reason = state.note === 'form'
      ? 'This page came from a form, and reloading would send the form again. Use the page, then pick the request.'
      : 'Use the page as normal, then pick the request here.';
  } else if (state.status === 'capturing') {
    [kind, title] = ['busy', 'Reloading and capturing…'];
    mark = pulse();
  } else if (selectedKey) {
    [kind, title, reason] = ['pending', 'Not copied yet.', 'Enter copies the highlighted request.'];
  } else {
    band.hidden = true;
    return;
  }

  band.hidden = false;
  band.className = `band ${kind}`;
  if (band.dataset.kind !== kind) {
    band.dataset.kind = kind;
    $('band-mark').replaceChildren(...(mark ? [mark] : []));
  }
  if ($('band-title').textContent !== title) $('band-title').textContent = title;
  if ($('band-reason').textContent !== reason) $('band-reason').textContent = reason;
  $('forget').hidden = !(copied && state.rememberedPattern && copied.reason !== 'only');

  const showCurl = (kind === 'copied' || kind === 'pending' || (kind === 'rec' && selectedKey)) && preview;
  $('band-curl').hidden = !showCurl;
  $('band-foot').hidden = !showCurl;
  if (!showCurl) return;

  // The band is a live region, so only touch it when the text changes;
  // otherwise screen readers re-announce it on every broadcast.
  const curlText = preview.lines.join('\n');
  if ($('band-curl').dataset.text !== curlText) {
    $('band-curl').dataset.text = curlText;
    $('band-curl').replaceChildren(...preview.lines.map((line) => span('', line)));
  }
  const factsText = facts(preview, copied);
  if ($('band-facts').textContent !== factsText) $('band-facts').textContent = factsText;
}

function facts(p, copied) {
  const parts = [];
  if (p.otherHeaders) parts.push(`+${p.otherHeaders} more headers`);
  if (p.cookies) {
    const leftOut = copied ? copied.cookiesLeftOut : state.stripCookies;
    parts.push(leftOut ? 'cookies left out' : `includes ${p.cookies === 1 ? '1 cookie' : `${p.cookies} cookies`}`);
  }
  if (p.bodyBytes) parts.push(`${p.bodyBytes.toLocaleString()} B body`);
  return parts.join(', ');
}

function renderList(capturing, recording) {
  const { primary, rest, all } = visibleRequests();
  const hidden = state.requests.length - state.requests.filter((r) => r.shortlisted).length;

  if (!userMovedSelection || !all.some((r) => r.key === selectedKey)) {
    const visible = (key) => key && all.some((r) => r.key === key);
    selectedKey = [state.copied?.key, state.bestKey].find(visible) ?? primary[0]?.key ?? all[0]?.key ?? null;
  }

  const items = primary.map(row);
  if (rest.length) items.push(groupHeading('Other sites, scripts, and images'), ...rest.map(row));
  $('list').replaceChildren(...items);
  const selected = $('list').querySelector('[aria-selected="true"]');
  selected?.scrollIntoView({ block: 'nearest' });
  if (selected) filter.setAttribute('aria-activedescendant', selected.id);
  else filter.removeAttribute('aria-activedescendant');

  const empty = $('empty');
  empty.textContent = '';
  if (all.length === 0 && state.status !== 'error') {
    if (recording) empty.textContent = 'Nothing yet. Requests show up here as the page makes them.';
    else if (capturing) empty.textContent = 'Waiting for the page to load…';
    else if (filter.value && !showAll && hidden > 0) empty.textContent = 'Nothing here matches. Show the hidden requests below to search those too.';
    else if (filter.value) empty.textContent = 'No requests match that filter.';
    else empty.textContent = 'No page or API requests to this site. Show the hidden requests below to see the rest.';
  }
  empty.hidden = !empty.textContent;

  const more = $('more');
  more.hidden = hidden === 0 || state.status === 'error';
  more.textContent = showAll
    ? 'Hide other sites, scripts, and images'
    : `Show ${hidden} hidden: other sites, scripts, and images`;
}

function groupHeading(label) {
  const li = document.createElement('li');
  li.className = 'group';
  li.role = 'presentation';
  li.textContent = label;
  return li;
}

function row(r) {
  const li = document.createElement('li');
  li.role = 'option';
  li.id = `req-${r.key.replace(/[^\w-]/g, '_')}`;
  li.dataset.key = r.key;
  li.setAttribute('aria-selected', String(r.key === selectedKey));
  li.title = `${r.method} ${r.url}`;
  if (!r.shortlisted) li.classList.add('dim');

  const url = document.createElement('span');
  url.className = 'url';
  if (r.otherHost) url.append(span('host', r.host));
  url.append(span('path', r.path));

  li.append(span(`method m-${r.method.toLowerCase()}`, r.method), url, marker(r), span('type', typeLabel(r.type)), statusCode(r));
  return li;
}

function marker(r) {
  const copied = copiedOk();
  if (copied?.key === r.key) {
    const el = span('marker mk-copied', 'copied');
    el.prepend(checkIcon());
    return el;
  }
  if (!copied && r.key === state.bestKey) return span('marker mk-guess', 'best guess');
  if (r.matchesRemembered) return span('marker mk-pin', 'last pick');
  return span('marker', '');
}

function typeLabel(type) {
  return { Document: 'page', XHR: 'xhr', Fetch: 'fetch' }[type] ?? type.toLowerCase();
}

function statusCode(r) {
  if (r.failed) return span('code c-bad', 'fail');
  if (r.status === null) return span('code c-pending', '…');
  const kind = r.status >= 400 ? 'bad' : r.status >= 300 ? 'redirect' : 'good';
  return span(`code c-${kind}`, String(r.status));
}

function span(className, text) {
  const el = document.createElement('span');
  el.className = className;
  el.textContent = text;
  return el;
}

const SVG = 'http://www.w3.org/2000/svg';
function checkIcon() {
  const svg = document.createElementNS(SVG, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('class', 'check');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(SVG, 'path');
  path.setAttribute('d', 'M3 8.5l3 3 7-7');
  svg.append(path);
  return svg;
}

function pulse() {
  return span('pulse', '');
}
