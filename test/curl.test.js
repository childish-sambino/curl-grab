import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { buildCurl, previewCurl, shellQuote } from '../extension/lib/curl.js';

// Runs the quoted string through bash and returns what bash sees.
function bashEcho(quoted) {
  return execFileSync('bash', ['-c', `printf %s ${quoted}`], { encoding: 'utf8' });
}

test('shellQuote round-trips quotes, newlines, and non-ASCII through bash', () => {
  for (const str of ["it's", 'a\nb\tc', "both ' and \n", 'back\\slash', 'é ✓ 日本', '$HOME `id`']) {
    assert.equal(bashEcho(shellQuote(str)), str);
  }
});

// Pastes `printf %s <quoted>` into an interactive bash, the way a person
// pastes a curl into a terminal. Interactive shells run history expansion
// ("!"), which `bash -c` never does. On macOS /bin/bash is 3.2, the version
// with the quote-scanning quirk.
function pasteIntoInteractiveBash(quoted) {
  const dir = mkdtempSync(path.join(tmpdir(), 'curl-grab-quote-'));
  try {
    const out = path.join(dir, 'out');
    execFileSync('/bin/bash', ['--norc', '--noprofile', '-i'], {
      input: `cd ${shellQuote(dir)}\nprintf %s ${quoted} > out\n`,
      stdio: ['pipe', 'ignore', 'ignore'],
    });
    return { got: readFileSync(out, 'utf8'), pwned: existsSync(path.join(dir, 'pwned')) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('a page-controlled string pasted into interactive bash stays one literal argument', () => {
  const payloads = [
    "\n'@!#:s^@^'$(touch pwned) #^",
    "x'!#:s^x^'$(touch pwned) #^",
    "a !! b !-1 c !$ d",
    "tab\tthen'!!'",
    "\u0085 next-line and \u00e9 and ✓",
  ];
  for (const payload of payloads) {
    const { got, pwned } = pasteIntoInteractiveBash(shellQuote(payload));
    assert.equal(pwned, false, `payload ran a command: ${JSON.stringify(payload)}`);
    assert.equal(got, payload);
  }
});

test('URLs with braces and brackets get --globoff', () => {
  const curl = buildCurl({ url: 'https://example.com/api?filter={open,closed}&page[1-3]=x', method: 'GET', headers: {} });
  assert.match(curl, /--globoff/);
});

test('HEAD, nameless cookies, and empty headers come out the way curl reads them', () => {
  const curl = buildCurl({
    url: 'https://example.com/',
    method: 'HEAD',
    extraHeaders: { Cookie: 'justavalue', 'X-Empty': '' },
  });
  assert.match(curl, /--head/);
  assert.doesNotMatch(curl, /-X 'HEAD'/);
  assert.match(curl, /-H 'Cookie: justavalue'/);
  assert.match(curl, /-H 'X-Empty;'/);
});

test('POST with a body and full headers matches the DevTools shape', () => {
  const req = {
    url: 'https://api.example.com/v1/orders?expand=items',
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    extraHeaders: {
      ':authority': 'api.example.com',
      ':method': 'POST',
      accept: 'application/json',
      'accept-encoding': 'gzip, deflate, br, zstd',
      authorization: 'Bearer abc123',
      'content-length': '27',
      'content-type': 'application/json',
      cookie: 'session=xyz; theme=dark',
    },
    postData: '{"sku":"A-1","note":"it\'s"}',
  };

  assert.equal(
    buildCurl(req),
    [
      "curl 'https://api.example.com/v1/orders?expand=items'",
      '--globoff',
      "-H 'accept: application/json'",
      "-H 'authorization: Bearer abc123'",
      "-H 'content-type: application/json'",
      "-b 'session=xyz; theme=dark'",
      `--data-raw '{"sku":"A-1","note":"it'\\''s"}'`,
      '--compressed',
    ].join(' \\\n  '),
  );
});

test('stripCookies drops the cookie header but keeps authorization', () => {
  const req = {
    url: 'https://example.com/',
    method: 'GET',
    extraHeaders: { authorization: 'Basic dTpw', Cookie: 'a=1' },
  };
  const curl = buildCurl(req, { stripCookies: true });
  assert.doesNotMatch(curl, /a=1/);
  assert.match(curl, /authorization: Basic dTpw/);
});

test('methods other than GET, and POST without a body, get -X', () => {
  const base = { url: 'https://example.com/x', headers: {} };
  assert.match(buildCurl({ ...base, method: 'DELETE' }), /-X 'DELETE'/);
  assert.match(buildCurl({ ...base, method: 'POST' }), /-X 'POST'/);
  assert.match(buildCurl({ ...base, method: 'PUT', postData: '{}' }), /-X 'PUT'/);
  assert.doesNotMatch(buildCurl({ ...base, method: 'POST', postData: '{}' }), /-X/);
});

test('falls back to the partial headers when Chrome sent no full set', () => {
  const req = { url: 'https://example.com/', method: 'GET', headers: { 'X-Trace': '1' }, extraHeaders: null };
  assert.match(buildCurl(req), /-H 'X-Trace: 1'/);
});

test('the on-screen preview never shows secrets', () => {
  const req = {
    url: 'https://api.example.com/v1/orders',
    method: 'POST',
    extraHeaders: {
      authorization: 'Bearer sk_live_abc123',
      'x-api-key': 'key-999',
      'x-csrf-token': 'csrf-777',
      cookie: 'session=xyz; theme=dark',
      'content-type': 'application/json',
      accept: '*/*',
      'user-agent': 'Chrome',
    },
    postData: '{"email":"a@example.com","password":"hunter2-horse"}',
  };
  const { lines, otherHeaders, cookies, bodyBytes } = previewCurl(req);
  const shown = lines.join('\n');
  for (const secret of ['sk_live_abc123', 'key-999', 'csrf-777', 'xyz', 'hunter2', 'a@example.com']) {
    assert.doesNotMatch(shown, new RegExp(secret));
  }
  assert.match(shown, /authorization: Bearer ••••/);
  assert.match(shown, /-b '2 cookies ••••'/);
  assert.match(shown, /--data-raw '••••'/);
  assert.equal(bodyBytes, 52);
  assert.equal(otherHeaders, 2);
  assert.equal(cookies, 2);
});
