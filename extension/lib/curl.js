// Builds a curl command from a captured request, following the shape of
// Chrome DevTools' "Copy as cURL (bash)".

// Headers curl sets itself or that only exist as HTTP/2 pseudo-headers.
const SKIPPED_HEADERS = new Set([
  'accept-encoding',
  'content-length',
  'host',
  'method',
  'path',
  'scheme',
  'version',
  'authority',
  'protocol',
]);

// C0 and C1 control characters, which plain single quotes would paste raw.
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/;

const utf8 = new TextEncoder();

// Quotes a string for bash or zsh so that pasting it can only ever produce
// that one literal argument.
//
// Plain strings use single quotes, where bash expands nothing, including
// history ("!"). Strings with control characters need ANSI-C quoting
// ($'...') to survive a paste. There, every character outside a small safe
// set is written as \xHH bytes, because macOS's bash 3.2 runs history
// expansion before parsing quotes and its scanner misreads \' inside $'...',
// which lets a later "!" expand. Bytes rather than \u escapes, since bash
// 3.2 doesn't support \u.
export function shellQuote(str) {
  if (!CONTROL_CHARS.test(str)) {
    return `'${str.replace(/'/g, `'\\''`)}'`;
  }
  let out = '';
  for (const ch of str) {
    if (/[A-Za-z0-9 _.,:;\/=@%+\-(){}\[\]<>?*&|^~#"]/.test(ch)) out += ch;
    else if (ch === '\n') out += '\\n';
    else if (ch === '\r') out += '\\r';
    else if (ch === '\t') out += '\\t';
    else for (const byte of utf8.encode(ch)) out += `\\x${byte.toString(16).padStart(2, '0')}`;
  }
  return `$'${out}'`;
}

// The full request headers when Chrome reported them (cookies included),
// otherwise the partial set from requestWillBeSent.
export function requestHeaders(req) {
  return req.extraHeaders ?? req.headers ?? {};
}

export function findHeader(req, name) {
  const wanted = name.toLowerCase();
  for (const [key, value] of Object.entries(requestHeaders(req))) {
    if (key.toLowerCase() === wanted) return value;
  }
  return undefined;
}

export function buildCurl(req, { stripCookies = false } = {}) {
  // --globoff: Chrome leaves {} and [] unescaped in URLs, and curl would
  // otherwise expand them into several requests.
  const parts = [`curl ${shellQuote(req.url)}`, '--globoff'];
  const data = req.postData ?? null;

  if (req.method === 'HEAD') {
    parts.push('--head');
  } else if (req.method !== 'GET' && !(req.method === 'POST' && data !== null)) {
    parts.push(`-X ${shellQuote(req.method)}`);
  }

  let compressed = false;
  for (const [name, value] of Object.entries(requestHeaders(req))) {
    const lower = name.toLowerCase();
    if (lower.startsWith(':')) continue;
    if (lower === 'accept-encoding') {
      compressed = /gzip|deflate|br|zstd/.test(value);
      continue;
    }
    if (SKIPPED_HEADERS.has(lower)) continue;
    if (lower === 'cookie') {
      if (stripCookies) continue;
      // curl reads a -b value without "=" as a cookie file to load.
      if (value.includes('=')) {
        parts.push(`-b ${shellQuote(value)}`);
        continue;
      }
    }
    // "Name:" with nothing after it tells curl to drop the header; "Name;"
    // sends it empty.
    parts.push(`-H ${shellQuote(value === '' ? `${name};` : `${name}: ${value}`)}`);
  }

  if (data !== null) parts.push(`--data-raw ${shellQuote(data)}`);
  if (compressed) parts.push('--compressed');

  return parts.join(' \\\n  ');
}

const SECRET_HEADER = /^(authorization|proxy-authorization)$|token|secret|api-?key|session|csrf|xsrf/i;

function mask(value) {
  const scheme = value.match(/^(Bearer|Basic|Token|Digest)\s/i)?.[1];
  return scheme ? `${scheme} ••••` : '••••';
}

// A short, display-only version of the curl for the popup: the URL, the
// method, and the headers that identify the request, with header values,
// cookies, and the body masked. Bodies carry passwords and client secrets,
// so only their size is shown (bodyBytes). The clipboard gets the real command.
export function previewCurl(req, { stripCookies = false } = {}) {
  const lines = [`curl ${shellQuote(req.url)}`];
  const data = req.postData ?? null;
  if (req.method === 'HEAD') lines.push('--head');
  else if (req.method !== 'GET' && !(req.method === 'POST' && data !== null)) lines.push(`-X ${req.method}`);

  let others = 0;
  let cookies = 0;
  for (const [name, value] of Object.entries(requestHeaders(req))) {
    const lower = name.toLowerCase();
    if (lower.startsWith(':') || SKIPPED_HEADERS.has(lower)) continue;
    if (lower === 'cookie') {
      cookies = value.split(';').filter((part) => part.trim()).length;
    } else if (SECRET_HEADER.test(lower)) {
      lines.push(`-H '${name}: ${mask(value)}'`);
    } else if (lower === 'content-type') {
      lines.push(`-H '${name}: ${value}'`);
    } else {
      others += 1;
    }
  }
  if (cookies && !stripCookies) lines.push(`-b '${cookies === 1 ? '1 cookie' : `${cookies} cookies`} ••••'`);
  if (data !== null) lines.push(`--data-raw '••••'`);

  return {
    lines,
    otherHeaders: others,
    cookies,
    bodyBytes: data === null ? 0 : utf8.encode(data).length,
  };
}
