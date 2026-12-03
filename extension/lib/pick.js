// Decides which captured requests are worth showing and which one to copy
// without asking.

import { findHeader } from './curl.js';

const CANDIDATE_TYPES = new Set(['Document', 'XHR', 'Fetch']);

// Hosting platforms where each subdomain belongs to a different owner.
const SHARED_HOSTS = new Set([
  'github.io', 'herokuapp.com', 'vercel.app', 'netlify.app', 'pages.dev',
  'web.app', 'firebaseapp.com', 'appspot.com', 'cloudfront.net',
  'amazonaws.com', 'azurewebsites.net', 'workers.dev', 'fly.dev', 'onrender.com',
]);

// Second-level labels that country domains put under their TLD, as in
// example.co.uk, example.com.au, and example.ne.jp.
const COUNTRY_SECOND_LEVELS = new Set(['co', 'com', 'net', 'org', 'gov', 'edu', 'ac', 'ne', 'or', 'go', 'gob', 'nic']);

const ID_SEGMENTS = [
  /^\d+$/,
  // Long tokens, including JWTs in magic-link paths, never go to disk.
  /^.{24,}$/,
  /^[\w-]{8,}\.[\w-]{8,}\.[\w-]{4,}$/,
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
  /^[0-9a-f]{16,}$/i,
  /^[a-z]{2,5}_[A-Za-z0-9]{8,}$/,
  /^(?=.*\d)[A-Za-z0-9_-]{20,}$/,
];

export function siteOf(url) {
  let host;
  try {
    host = new URL(url).hostname;
  } catch {
    return '';
  }
  if (!host || /^[\d.]+$/.test(host) || host.startsWith('[')) return host;
  const labels = host.split('.');
  if (labels.length <= 2) return host;
  const [second, tld] = labels.slice(-2);
  const sharedOrCountry = SHARED_HOSTS.has(`${second}.${tld}`) || (tld.length === 2 && COUNTRY_SECOND_LEVELS.has(second));
  return labels.slice(sharedOrCountry ? -3 : -2).join('.');
}

export function normalizePath(pathname) {
  return pathname
    .split('/')
    .map((seg) => (ID_SEGMENTS.some((re) => re.test(seg)) ? ':id' : seg))
    .join('/');
}

// "GET api.example.com/users/:id/orders": what gets remembered per site.
// Null for anything that isn't http(s), so data: and blob: payloads are never stored.
export function patternOf(req) {
  if (!isHttp(req.url)) return null;
  const url = new URL(req.url);
  return `${req.method} ${url.hostname}${normalizePath(url.pathname)}`;
}

function isHttp(url) {
  return url.startsWith('http://') || url.startsWith('https://');
}

// A request someone might plausibly want as curl, before the site filter.
export function isCandidate(req) {
  return isHttp(req.url) && req.method !== 'OPTIONS' && CANDIDATE_TYPES.has(req.type);
}

export function isSameSite(req, pageUrl) {
  return siteOf(req.url) === siteOf(pageUrl);
}

// Analytics, logging, and telemetry endpoints, which fire on every page
// and are rarely the request anyone wants.
const BEACON_PATH = /\/(events?|collect|track(ing)?|log|logs|rum|analytics|beacon|telemetry|metrics|ping|v\d+\/[a-z]*events?)(\/|$)/i;

// Higher means more likely to be the API call someone is after.
export function score(req) {
  let s = 0;
  if (BEACON_PATH.test(new URL(req.url).pathname)) s -= 5;
  if (req.status === 204) s -= 1;
  if (req.method !== 'GET') s += 3;
  if (/json/i.test(req.mimeType ?? '')) s += 2;
  if (findHeader(req, 'authorization') !== undefined) s += 2;
  if (req.type === 'XHR' || req.type === 'Fetch') s += 1;
  if (req.status >= 200 && req.status < 300) s += 1;
  if (req.failed || req.status >= 400) s -= 1;
  return s;
}

export function bestOf(requests) {
  let best = null;
  for (const req of requests) {
    // Ties go to the later request.
    if (!best || score(req) >= score(best)) best = req;
  }
  return best;
}

// The request to copy automatically, or null when it's a judgment call.
// A remembered pattern can match any request, since it may have been picked
// from the full list. Without one, a lone same-site candidate wins.
export function pickAuto(requests, pageUrl, rememberedPattern) {
  if (rememberedPattern) {
    const matches = requests.filter((r) => patternOf(r) === rememberedPattern);
    if (matches.length > 0) return { req: matches[matches.length - 1], reason: 'remembered' };
  }
  const shortlist = requests.filter((r) => isCandidate(r) && isSameSite(r, pageUrl));
  if (shortlist.length === 1) return { req: shortlist[0], reason: 'only' };
  return null;
}
