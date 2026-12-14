// Shared rules for bins and captured requests. Pure functions, no I/O.
// Runs in Vercel functions, the browser and the tests.

export const LIMITS = Object.freeze({
  ttlSeconds: 24 * 60 * 60,  // a bin and everything in it is deleted after 24 hours
  maxBodyBytes: 256 * 1024,  // larger requests are rejected with 413
  keepRequests: 100,         // only the newest 100 requests are kept
  maxRequestsPerBin: 1000,   // after this many, the bin answers 429
  binsPerIpPerHour: 30,      // limits how fast one address can create bins
});

// 12 characters from a 32-letter alphabet: about 60 bits, too many to guess.
const ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789'; // no i, l, o, 0, 1
export const ID_RE = /^[a-hjkmnp-z2-9]{12}$/;

export function newBinId() {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => ALPHABET[b % ALPHABET.length]).join('');
}

export const keys = (id) => ({
  meta: `bin:${id}`,
  list: `bin:${id}:reqs`,
  count: `bin:${id}:n`,
});

// Status codes a bin may answer webhooks with, for testing how senders retry.
export const RESPONSE_STATUSES = [200, 201, 202, 204, 400, 401, 404, 410, 429, 500, 502, 503];

export function newMeta(now = Date.now()) {
  return { created: now, expires: now + LIMITS.ttlSeconds * 1000, status: 200 };
}

// Headers added by Vercel's network, not by the sender. They are noise when debugging.
const INFRA_HEADER = /^(x-vercel-|x-forwarded-|x-real-ip$|forwarded$|cf-|x-matched-path$|x-middleware-|x-invoke-|x-now-)/;

export function senderIp(headers) {
  const xff = headers.get('x-forwarded-for');
  return (xff ? xff.split(',')[0].trim() : headers.get('x-real-ip')) || null;
}

function decodeBody(bytes) {
  if (!bytes.byteLength) return { body: '', encoding: 'utf8' };
  try {
    return { body: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes), encoding: 'utf8' };
  } catch {
    let bin = '';
    const u8 = new Uint8Array(bytes);
    for (let i = 0; i < u8.length; i += 0x8000) bin += String.fromCharCode(...u8.subarray(i, i + 0x8000));
    return { body: btoa(bin), encoding: 'base64' };
  }
}

// Turns an incoming request into the record we store and show.
export function buildRecord({ seq, method, path, query, headers, bytes, now = Date.now() }) {
  const h = {};
  for (const [k, v] of headers) {
    const name = k.toLowerCase();
    if (INFRA_HEADER.test(name)) continue;
    h[name] = name in h ? `${h[name]}, ${v}` : v;
  }
  return {
    seq,
    at: now,
    method: method.toUpperCase(),
    path: path || '/',
    query: query || '',
    headers: h,
    ip: senderIp(headers),
    size: bytes.byteLength,
    contentType: headers.get('content-type') || null,
    ...decodeBody(bytes),
  };
}

// Path and query the sender used after /h/<id>, from the rewritten URL.
export function splitHookUrl(urlString) {
  const url = new URL(urlString);
  const params = new URLSearchParams(url.search);
  let bin = params.get('__bin');
  let path = params.get('__path');
  params.delete('__bin');
  params.delete('__path');
  if (!bin) {
    const m = url.pathname.match(/^\/(?:h|api\/hook)\/([^/]+)(\/.*)?$/);
    if (m) { bin = m[1]; path = m[2] || ''; }
  }
  const p = path ? `/${String(path).replace(/^\/+/, '')}` : '/';
  const q = params.toString();
  return { bin, path: p, query: q ? `?${q}` : '' };
}

// A request as a curl command, to replay it against your own server.
export function toCurl(rec, targetUrl) {
  const q = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
  const skip = new Set(['host', 'content-length', 'connection', 'accept-encoding', 'transfer-encoding']);
  const lines = [`curl -X ${rec.method} ${q(targetUrl + (rec.path === '/' ? '' : rec.path) + rec.query)}`];
  for (const [k, v] of Object.entries(rec.headers)) if (!skip.has(k)) lines.push(`  -H ${q(`${k}: ${v}`)}`);
  if (rec.size) {
    if (rec.encoding === 'base64') {
      // Binary body: decode it and pipe it in, so the bytes arrive unchanged.
      lines[0] = `echo ${q(rec.body)} | base64 --decode | ${lines[0]}`;
      lines.push('  --data-binary @-');
    } else {
      lines.push(`  --data-binary ${q(rec.body)}`);
    }
  }
  return lines.join(' \\\n');
}

// Some services check a URL before they will send to it: they send a challenge and expect it back.
// Returns the reply to send, or null for an ordinary message. These are always answered with success,
// whatever status the URL is set to, so the URL can be saved in the service's settings.
export function handshakeReply({ method, headers, query, bodyText }) {
  const q = new URLSearchParams(query || '');
  const text = (body, name) => ({ name, status: 200, contentType: 'text/plain; charset=utf-8', body: String(body) });

  // Meta (WhatsApp, Facebook, Instagram): GET ?hub.mode=subscribe&hub.challenge=…
  if (method === 'GET' && q.get('hub.mode') === 'subscribe' && q.has('hub.challenge')) return text(q.get('hub.challenge'), 'Meta');
  // Microsoft Graph (Teams, Outlook): ?validationToken=…, answered as plain text
  if (q.has('validationToken')) return text(q.get('validationToken'), 'Microsoft');
  // Dropbox: GET ?challenge=…
  if (method === 'GET' && q.has('challenge')) return text(q.get('challenge'), 'Dropbox');
  // Asana: echo the X-Hook-Secret header
  const asana = headers.get('x-hook-secret');
  if (asana) return { name: 'Asana', status: 200, contentType: 'text/plain; charset=utf-8', body: '', headers: { 'X-Hook-Secret': asana } };
  // Slack Events API: {"type":"url_verification","challenge":"…"}
  if (method === 'POST' && bodyText && bodyText.length < 4096 && bodyText.includes('url_verification')) {
    try {
      const j = JSON.parse(bodyText);
      if (j?.type === 'url_verification' && typeof j.challenge === 'string') {
        return { name: 'Slack', status: 200, contentType: 'application/json', body: JSON.stringify({ challenge: j.challenge }) };
      }
    } catch { /* not Slack */ }
  }
  return null;
}
