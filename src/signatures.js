// Checks whether a captured webhook really came from the provider, using your webhook secret.
// Runs in the browser with Web Crypto: the secret never leaves the page.

const enc = new TextEncoder();

export function bodyBytes(rec) {
  if (rec.encoding !== 'base64') return enc.encode(rec.body || '');
  const bin = atob(rec.body || '');
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function concat(...parts) {
  const arrays = parts.map((p) => (typeof p === 'string' ? enc.encode(p) : p));
  const out = new Uint8Array(arrays.reduce((n, a) => n + a.length, 0));
  let at = 0;
  for (const a of arrays) { out.set(a, at); at += a.length; }
  return out;
}

const toHex = (buf) => Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('');
const toB64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf)));
function fromB64(s) {
  const bin = atob(s);
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

export async function hmac(hash, key, data) {
  const k = await crypto.subtle.importKey('raw', typeof key === 'string' ? enc.encode(key) : key, { name: 'HMAC', hash }, false, ['sign']);
  return crypto.subtle.sign('HMAC', k, data);
}

// Compares without stopping at the first difference. Good habit, even in a browser.
function same(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

const age = (seconds, now) => Math.round(now / 1000 - Number(seconds));

// Each provider: how to spot it, what the secret looks like, and how to check it.
export const PROVIDERS = [
  {
    id: 'stripe',
    name: 'Stripe',
    header: 'stripe-signature',
    secretHint: 'Your endpoint signing secret, starting with whsec_. Find it under Developers → Webhooks.',
    async verify(rec, secret, now) {
      const parts = Object.fromEntries(rec.headers['stripe-signature'].split(',').map((p) => p.trim().split('=')));
      const sigs = rec.headers['stripe-signature'].split(',').map((p) => p.trim()).filter((p) => p.startsWith('v1=')).map((p) => p.slice(3));
      if (!parts.t || !sigs.length) return { valid: false, reason: 'The Stripe-Signature header has no t= timestamp or v1= signature.' };
      const expected = toHex(await hmac('SHA-256', secret, concat(`${parts.t}.`, bodyBytes(rec))));
      return { valid: sigs.some((s) => same(s, expected)), expected, received: sigs.join(', '), signedAgo: age(parts.t, now) };
    },
  },
  {
    id: 'paystack',
    name: 'Paystack',
    header: 'x-paystack-signature',
    secretHint: 'Your Paystack secret key (sk_test_… or sk_live_…). Paystack signs webhooks with it.',
    async verify(rec, secret) {
      const received = rec.headers['x-paystack-signature'].trim().toLowerCase();
      const expected = toHex(await hmac('SHA-512', secret, bodyBytes(rec)));
      return { valid: same(received, expected), expected, received };
    },
  },
  {
    id: 'github',
    name: 'GitHub',
    header: 'x-hub-signature-256',
    secretHint: 'The secret you typed when you created the webhook in your repository settings.',
    async verify(rec, secret) {
      const received = rec.headers['x-hub-signature-256'].trim().replace(/^sha256=/, '').toLowerCase();
      const expected = toHex(await hmac('SHA-256', secret, bodyBytes(rec)));
      return { valid: same(received, expected), expected: `sha256=${expected}`, received: `sha256=${received}` };
    },
  },
  {
    id: 'flutterwave-hmac',
    name: 'Flutterwave',
    header: 'flutterwave-signature',
    secretHint: 'The secret hash you set under Settings → Webhooks in your Flutterwave dashboard.',
    async verify(rec, secret) {
      const received = rec.headers['flutterwave-signature'].trim();
      const expected = toB64(await hmac('SHA-256', secret, bodyBytes(rec)));
      return { valid: same(received, expected), expected, received };
    },
  },
  {
    id: 'flutterwave',
    name: 'Flutterwave',
    header: 'verif-hash',
    sendsSecret: true,
    secretHint: 'The secret hash you set under Settings → Webhooks in your Flutterwave dashboard.',
    async verify(rec, secret) {
      // Flutterwave sends the secret hash itself, not a signature, so compare it directly.
      const received = rec.headers['verif-hash'];
      return { valid: same(received, secret), expected: '(your secret hash)', received: '(hidden: it is your secret)', note: 'Flutterwave sends your secret hash itself in this header. Anyone who sees this request can read it, so treat it as exposed if you share it.' };
    },
  },
  {
    id: 'mono',
    name: 'Mono',
    header: 'mono-webhook-secret',
    sendsSecret: true,
    secretHint: 'The webhook secret shown with your app\'s webhook URL in the Mono dashboard.',
    async verify(rec, secret) {
      // Like Flutterwave's verif-hash, Mono sends the secret itself rather than a signature.
      const received = rec.headers['mono-webhook-secret'];
      return { valid: same(received, secret), expected: '(your webhook secret)', received: '(hidden: it is your secret)', note: 'Mono sends your webhook secret itself in this header. Anyone who sees this message can read it, so treat it as exposed if you share it.' };
    },
  },
  {
    id: 'shopify',
    name: 'Shopify',
    header: 'x-shopify-hmac-sha256',
    secretHint: 'Your app\'s client secret, or the signing secret shown under Settings → Notifications → Webhooks.',
    async verify(rec, secret) {
      const received = rec.headers['x-shopify-hmac-sha256'].trim();
      const expected = toB64(await hmac('SHA-256', secret, bodyBytes(rec)));
      return { valid: same(received, expected), expected, received };
    },
  },
  {
    id: 'slack',
    name: 'Slack',
    header: 'x-slack-signature',
    secretHint: 'Your app\'s Signing Secret, under Basic Information in your Slack app settings.',
    async verify(rec, secret, now) {
      const ts = rec.headers['x-slack-request-timestamp'];
      if (!ts) return { valid: false, reason: 'The X-Slack-Request-Timestamp header is missing.' };
      const received = rec.headers['x-slack-signature'].trim();
      const expected = `v0=${toHex(await hmac('SHA-256', secret, concat(`v0:${ts}:`, bodyBytes(rec))))}`;
      return { valid: same(received, expected), expected, received, signedAgo: age(ts, now) };
    },
  },
  {
    // Standard Webhooks, used by Svix and the services built on it (Resend, Clerk and others).
    id: 'standard',
    name: 'Standard Webhooks (Svix)',
    header: ['webhook-signature', 'svix-signature'],
    secretHint: 'The endpoint secret, starting with whsec_.',
    async verify(rec, secret, now) {
      const pre = rec.headers['webhook-signature'] ? 'webhook' : 'svix';
      const id = rec.headers[`${pre}-id`];
      const ts = rec.headers[`${pre}-timestamp`];
      if (!id || !ts) return { valid: false, reason: `The ${pre}-id or ${pre}-timestamp header is missing.` };
      let key;
      try { key = fromB64(secret.trim().replace(/^whsec_/, '')); } catch { return { valid: false, reason: 'That secret is not valid. It should be whsec_ followed by base64 text.' }; }
      const expected = toB64(await hmac('SHA-256', key, concat(`${id}.${ts}.`, bodyBytes(rec))));
      const sigs = rec.headers[`${pre}-signature`].split(' ').filter((s) => s.startsWith('v1,')).map((s) => s.slice(3));
      return { valid: sigs.some((s) => same(s, expected)), expected: `v1,${expected}`, received: sigs.map((s) => `v1,${s}`).join(' '), signedAgo: age(ts, now) };
    },
  },
];

export function detectProvider(rec) {
  return PROVIDERS.find((p) => [].concat(p.header).some((h) => h in rec.headers)) || null;
}

// Returns { provider, valid, expected, received, reason?, note?, signedAgo? }.
export async function verifySignature(rec, secret, now = Date.now()) {
  const provider = detectProvider(rec);
  if (!provider) return { provider: null, valid: false, reason: 'This request has no signature header that this tool recognises.' };
  if (!secret) return { provider, valid: false, reason: 'Paste your webhook secret to check the signature.' };
  try {
    return { provider, ...(await provider.verify(rec, secret, now)) };
  } catch (e) {
    return { provider, valid: false, reason: `Could not check the signature: ${e.message}` };
  }
}
