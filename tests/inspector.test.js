// Run with:  node tests/inspector.test.js   (Node 22 or newer)
// The API functions run against a small in-memory stand-in for Upstash Redis,
// so the whole flow (create a bin, send webhooks, read them back) is tested without a network.
import { LIMITS, ID_RE, newBinId, buildRecord, splitHookUrl, toCurl } from '../lib/bins.js';
import { verifySignature, detectProvider } from '../src/signatures.js';
import { summarise, money } from '../src/summary.js';
import hook from '../api/hook.js';
import bins from '../api/bins.js';

let passed = 0;
const failures = [];
async function test(name, fn) {
  try { await fn(); passed++; } catch (e) { failures.push(`✗ ${name}\n    ${e.message}`); }
}
function eq(actual, expected, msg = '') {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error(`${msg}\n    expected ${JSON.stringify(expected)}\n    got      ${JSON.stringify(actual)}`);
}
function ok(cond, msg) { if (!cond) throw new Error(msg); }

// ---------------------------------------------------------------- fake Upstash

const store = new Map(); // key -> { value, expires }
const live = (k) => {
  const e = store.get(k);
  if (e && e.expires && e.expires <= Date.now()) { store.delete(k); return undefined; }
  return e;
};
function run([cmd, ...a]) {
  switch (cmd.toUpperCase()) {
    case 'GET': return live(a[0])?.value ?? null;
    case 'MGET': return a.map((k) => live(k)?.value ?? null);
    case 'SET': {
      const [k, v, ...opts] = a;
      const o = opts.map(String).map((s) => s.toUpperCase());
      const exists = !!live(k);
      if ((o.includes('NX') && exists) || (o.includes('XX') && !exists)) return null;
      const ex = o.indexOf('EX');
      const expires = ex >= 0 ? Date.now() + Number(opts[ex + 1]) * 1000 : o.includes('KEEPTTL') ? live(k)?.expires : undefined;
      store.set(k, { value: String(v), expires });
      return 'OK';
    }
    case 'INCR': {
      const e = live(a[0]);
      const n = Number(e?.value ?? 0) + 1;
      store.set(a[0], { value: String(n), expires: e?.expires });
      return n;
    }
    case 'EXPIRE': { const e = live(a[0]); if (e) e.expires = Date.now() + Number(a[1]) * 1000; return e ? 1 : 0; }
    case 'EXPIREAT': { const e = live(a[0]); if (e) e.expires = Number(a[1]) * 1000; return e ? 1 : 0; }
    case 'LPUSH': {
      const e = live(a[0]) || { value: [] };
      e.value.unshift(...a.slice(1).reverse());
      store.set(a[0], e);
      return e.value.length;
    }
    case 'LTRIM': { const e = live(a[0]); if (e) e.value = e.value.slice(Number(a[1]), Number(a[2]) + 1); return 'OK'; }
    case 'LRANGE': { const e = live(a[0]); return e ? e.value.slice(Number(a[1]), Number(a[2]) + 1) : []; }
    case 'DEL': return a.filter((k) => store.delete(k)).length;
    default: throw new Error(`fake redis: ${cmd} not supported`);
  }
}
process.env.UPSTASH_REDIS_REST_URL = 'https://fake.upstash.test';
process.env.UPSTASH_REDIS_REST_TOKEN = 'token';
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  if (!String(url).startsWith('https://fake.upstash.test/pipeline')) return realFetch(url, init);
  const commands = JSON.parse(init.body);
  return new Response(JSON.stringify(commands.map((c) => ({ result: run(c) }))));
};

const BASE = 'https://inspector.test';
const send = (path, init = {}) => hook(new Request(BASE + path, init));
const api = (query, init = {}) => bins(new Request(`${BASE}/api/bins${query}`, init));
async function makeBin() {
  const res = await api('', { method: 'POST', headers: { 'x-forwarded-for': `10.0.0.${Math.floor(Math.random() * 250)}` } });
  eq(res.status, 201, 'create');
  return (await res.json()).id;
}

// ---------------------------------------------------------------- ids and urls

await test('bin ids are 12 unambiguous characters', () => {
  for (let i = 0; i < 200; i++) ok(ID_RE.test(newBinId()), 'bad id');
  ok(!ID_RE.test('abcdefghijk1'), 'accepted 1');
  ok(!ID_RE.test('short'), 'accepted short id');
});

await test('webhook URLs keep their path and query, without the rewrite parameters', () => {
  eq(splitHookUrl('https://x.app/api/hook?__bin=abc&__path=paystack/events&ref=7'), { bin: 'abc', path: '/paystack/events', query: '?ref=7' });
  eq(splitHookUrl('https://x.app/api/hook?__bin=abc'), { bin: 'abc', path: '/', query: '' });
  eq(splitHookUrl('https://x.app/h/abc/deep/path?x=1'), { bin: 'abc', path: '/deep/path', query: '?x=1' });
  // Vercel also copies the route's placeholders into the query: they must not show up as if the sender sent them.
  eq(splitHookUrl('https://x.app/api/hook?src=live&__bin=abc&__path=a%2Fb&__bin=abc&__path=a%2Fb'), { bin: 'abc', path: '/a/b', query: '?src=live' });
});

// ---------------------------------------------------------------- records

await test('records drop hosting headers but keep the sender\'s', () => {
  const headers = new Headers({ 'content-type': 'application/json', 'x-paystack-signature': 'abc', 'x-vercel-id': 'iad1', 'x-forwarded-for': '1.2.3.4, 10.0.0.1', 'x-real-ip': '1.2.3.4' });
  const r = buildRecord({ seq: 1, method: 'post', path: '/', query: '', headers, bytes: new TextEncoder().encode('{"a":1}').buffer });
  eq(Object.keys(r.headers).sort(), ['content-type', 'x-paystack-signature']);
  eq([r.method, r.ip, r.size, r.encoding, r.body], ['POST', '1.2.3.4', 7, 'utf8', '{"a":1}']);
});

await test('binary bodies are kept exactly, as base64', () => {
  const r = buildRecord({ seq: 1, method: 'POST', headers: new Headers(), bytes: new Uint8Array([0, 255, 16, 128, 1]).buffer });
  eq([r.encoding, r.body, r.size], ['base64', 'AP8QgAE=', 5]);
});

await test('a byte-order mark is kept, so signatures still match', () => {
  const r = buildRecord({ seq: 1, method: 'POST', headers: new Headers(), bytes: new TextEncoder().encode('﻿{"a":1}').buffer });
  eq(r.body.charCodeAt(0), 0xfeff);
});

await test('copy as curl replays method, path, headers and body', () => {
  const rec = { method: 'POST', path: '/events', query: '?a=1', headers: { 'content-type': 'application/json', host: 'x', 'content-length': '9' }, size: 9, encoding: 'utf8', body: `{"it's":1}` };
  eq(toCurl(rec, 'http://localhost:3000/webhook'), [
    "curl -X POST 'http://localhost:3000/webhook/events?a=1'",
    "  -H 'content-type: application/json'",
    `  --data-binary '{"it'\\''s":1}'`,
  ].join(' \\\n'));
});

await test('copy as curl pipes binary bodies through base64', () => {
  const rec = { method: 'PUT', path: '/', query: '', headers: {}, size: 5, encoding: 'base64', body: 'AP8QgAE=' };
  eq(toCurl(rec, 'http://localhost:3000'), "echo 'AP8QgAE=' | base64 --decode | curl -X PUT 'http://localhost:3000' \\\n  --data-binary @-");
});

// ---------------------------------------------------------------- the API, end to end

await test('create a bin, catch a webhook, read it back', async () => {
  const id = await makeBin();
  const res = await send(`/api/hook?__bin=${id}&__path=paystack&source=test`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-paystack-signature': 'abc' }, body: '{"event":"charge.success"}' });
  eq(res.status, 200);
  eq(await res.json(), { ok: true, received: 1 });
  const data = await (await api(`?id=${id}`)).json();
  eq(data.bin.total, 1);
  eq(data.requests.length, 1);
  const r = data.requests[0];
  eq([r.seq, r.method, r.path, r.query, r.body, r.headers['x-paystack-signature']], [1, 'POST', '/paystack', '?source=test', '{"event":"charge.success"}', 'abc']);
});

await test('polling with after= returns only newer requests, newest first', async () => {
  const id = await makeBin();
  for (let i = 1; i <= 3; i++) await send(`/api/hook?__bin=${id}`, { method: 'POST', body: `n=${i}` });
  const data = await (await api(`?id=${id}&after=1`)).json();
  eq(data.requests.map((r) => r.body), ['n=3', 'n=2']);
  eq((await (await api(`?id=${id}&after=3`)).json()).requests, []);
});

await test('unknown and malformed bins get a 404', async () => {
  eq((await send('/api/hook?__bin=abcdefghjkmn', { method: 'POST' })).status, 404);
  eq((await send('/api/hook?__bin=../etc', { method: 'POST' })).status, 404);
  eq((await api('?id=abcdefghjkmn')).status, 404);
});

await test('bodies over the limit get a 413 and are not stored', async () => {
  const id = await makeBin();
  const res = await send(`/api/hook?__bin=${id}`, { method: 'POST', body: 'x'.repeat(LIMITS.maxBodyBytes + 1) });
  eq(res.status, 413);
  eq((await (await api(`?id=${id}`)).json()).requests, []);
});

await test('only the newest requests are kept', async () => {
  const id = await makeBin();
  for (let i = 0; i < LIMITS.keepRequests + 5; i++) await send(`/api/hook?__bin=${id}`, { method: 'POST', body: String(i) });
  const data = await (await api(`?id=${id}`)).json();
  eq([data.bin.total, data.requests.length, data.requests[0].body], [LIMITS.keepRequests + 5, LIMITS.keepRequests, String(LIMITS.keepRequests + 4)]);
});

await test('the bin answers webhooks with the status you choose', async () => {
  const id = await makeBin();
  const patch = await api(`?id=${id}`, { method: 'PATCH', body: '{"status":500}' });
  eq(patch.status, 200);
  eq((await send(`/api/hook?__bin=${id}`, { method: 'POST' })).status, 500);
  eq((await api(`?id=${id}`, { method: 'PATCH', body: '{"status":999}' })).status, 400);
  eq((await send(`/api/hook?__bin=${id}`, { method: 'POST' })).status, 500, 'status unchanged after a bad PATCH');
  await api(`?id=${id}`, { method: 'PATCH', body: '{"status":204}' });
  const res = await send(`/api/hook?__bin=${id}`, { method: 'POST' });
  eq([res.status, await res.text()], [204, '']);
});

await test('clearing requests keeps the bin; deleting the bin removes it', async () => {
  const id = await makeBin();
  await send(`/api/hook?__bin=${id}`, { method: 'POST', body: 'a' });
  await api(`?id=${id}&what=requests`, { method: 'DELETE' });
  eq((await (await api(`?id=${id}`)).json()).requests, []);
  eq((await send(`/api/hook?__bin=${id}`, { method: 'POST' })).status, 200);
  await api(`?id=${id}&what=bin`, { method: 'DELETE' });
  eq((await send(`/api/hook?__bin=${id}`, { method: 'POST' })).status, 404);
});

await test('one network cannot create endless bins', async () => {
  const headers = { 'x-forwarded-for': '203.0.113.9' };
  let last;
  for (let i = 0; i <= LIMITS.binsPerIpPerHour; i++) last = await api('', { method: 'POST', headers });
  eq(last.status, 429);
});

await test('a bin stops accepting requests at its limit', async () => {
  const id = await makeBin();
  store.set(`bin:${id}:n`, { value: String(LIMITS.maxRequestsPerBin) });
  eq((await send(`/api/hook?__bin=${id}`, { method: 'POST' })).status, 429);
});

await test('bins expire after 24 hours', async () => {
  const id = await makeBin();
  await send(`/api/hook?__bin=${id}`, { method: 'POST', body: 'a' });
  const ttl = (k) => (store.get(k).expires - Date.now()) / 1000;
  for (const k of [`bin:${id}`, `bin:${id}:reqs`, `bin:${id}:n`]) ok(Math.abs(ttl(k) - LIMITS.ttlSeconds) < 5, `${k} expires in ${ttl(k)}s`);
});

// ---------------------------------------------------------------- handshakes

await test('Slack url_verification gets its challenge back, even when the URL answers 500', async () => {
  const id = await makeBin();
  await api(`?id=${id}`, { method: 'PATCH', body: '{"status":500}' });
  const res = await send(`/api/hook?__bin=${id}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"token":"t","challenge":"3eZbrw1aBm2rZgRNFdxV2595E9CY3gmdALWMmHkvFXO7tYXAYM8P","type":"url_verification"}' });
  eq([res.status, await res.json()], [200, { challenge: '3eZbrw1aBm2rZgRNFdxV2595E9CY3gmdALWMmHkvFXO7tYXAYM8P' }]);
  const data = await (await api(`?id=${id}`)).json();
  eq(data.requests[0].handshake, 'Slack', 'the check is still shown');
  eq(summarise(data.requests[0]).title, 'URL check answered');
});

await test('Meta hub.challenge is echoed as plain text', async () => {
  const id = await makeBin();
  const res = await send(`/api/hook?__bin=${id}&hub.mode=subscribe&hub.challenge=1158201444&hub.verify_token=anything`);
  eq([res.status, res.headers.get('content-type'), await res.text()], [200, 'text/plain; charset=utf-8', '1158201444']);
});

await test('Microsoft validationToken is echoed, decoded', async () => {
  const id = await makeBin();
  const res = await send(`/api/hook?__bin=${id}&validationToken=Validation%3A%20Testing%20client%20application%20reachability`, { method: 'POST' });
  eq([res.status, await res.text()], [200, 'Validation: Testing client application reachability']);
});

await test('Dropbox challenge is echoed', async () => {
  const id = await makeBin();
  const res = await send(`/api/hook?__bin=${id}&challenge=abc123`);
  eq([res.status, await res.text()], [200, 'abc123']);
});

await test('Asana X-Hook-Secret is echoed in a header', async () => {
  const id = await makeBin();
  const res = await send(`/api/hook?__bin=${id}`, { method: 'POST', headers: { 'x-hook-secret': 'b537207f20cbfa02357cf448134da559' } });
  eq([res.status, res.headers.get('x-hook-secret')], [200, 'b537207f20cbfa02357cf448134da559']);
});

await test('ordinary messages that mention a challenge are not mistaken for handshakes', async () => {
  const id = await makeBin();
  const res = await send(`/api/hook?__bin=${id}`, { method: 'POST', body: '{"type":"event_callback","event":{"text":"url_verification challenge"}}' });
  eq((await res.json()).received, 1);
});

// ---------------------------------------------------------------- signatures
// Expected values were computed separately with Python's hmac module.

const BODY = '{"event":"charge.success","data":{"reference":"ref_7Xk2","amount":4550000,"customer":{"name":"Adéwálé"}}}';
const NOW = 1765530000 * 1000 + 30000;
const rec = (headers, body = BODY, encoding = 'utf8') => ({ headers, body, encoding });
async function check(name, r, secret, expectValid = true) {
  const out = await verifySignature(r, secret, NOW);
  eq(out.provider?.name, name, 'provider');
  eq(out.valid, expectValid, `valid (${out.reason || ''})`);
  if (expectValid) eq((await verifySignature(r, `${secret}x`, NOW)).valid, false, 'wrong secret accepted');
  return out;
}

await test('Paystack signatures (HMAC-SHA512 of the body)', () => check('Paystack', rec({ 'x-paystack-signature': 'f8cdc6b436d11eaea83a604f8340e0cfdc3a4d45e83a4bb4bbfd2ae0a864cbb6797990252fb0c2bc510c71afe8a1fd5d46444c2aca8cb7b2b13277d5fcb9b03e' }), 'sk_test_abc123'));

await test('Stripe signatures, including the age of the signature', async () => {
  const out = await check('Stripe', rec({ 'stripe-signature': 't=1765530000,v1=bad,v1=ddbe565504f5e0cf7665cd0077115e5cc6525457e90e3794ca938c844532f93d,v0=x' }), 'whsec_test_secret');
  eq(out.signedAgo, 30);
});

await test('GitHub signatures', () => check('GitHub', rec({ 'x-hub-signature-256': 'sha256=e97c278d2b42ae40cb365860b969e7c102681ca546bd9c6a103a05d1d039f33c' }), 'gh-secret'));
await test('Mono webhook secret', () => check('Mono', rec({ 'mono-webhook-secret': 'mono-sec_123' }), 'mono-sec_123'));
await test('Shopify signatures', () => check('Shopify', rec({ 'x-shopify-hmac-sha256': 'KjL7Sp0bnkKVdg/Bsb7ATV/HEUEstoN3825KIYkESWg=' }), 'shpss_secret'));
await test('Flutterwave signatures', () => check('Flutterwave', rec({ 'flutterwave-signature': 'gqe60pk3BpGGOtmLEF3QkkWtu0Pbio7G9zrZvlR9ghE=' }), 'flw-hash'));
await test('Flutterwave verif-hash', () => check('Flutterwave', rec({ 'verif-hash': 'my-secret-hash' }), 'my-secret-hash'));
await test('Slack signatures', () => check('Slack', rec({ 'x-slack-signature': 'v0=179b41c08b2d393a0c1ca70ea97434f5fbcb1c98d7e5606e84e6e8f637a96e6f', 'x-slack-request-timestamp': '1765530000' }), 'slack-signing'));

await test('Standard Webhooks / Svix signatures', async () => {
  // A made-up secret, assembled here so it cannot be mistaken for a real one.
  const secret = ['whsec', btoa('not-a-real-secret-only-for-tests')].join('_');
  const sig = 'v1,AB5vAzxHZJ5MraT7185xYur3DM57OU8AQQczuHiwOYo=';
  await check('Standard Webhooks (Svix)', rec({ 'webhook-id': 'msg_2abc', 'webhook-timestamp': '1765530000', 'webhook-signature': `v1,wrong ${sig}` }), secret);
  await check('Standard Webhooks (Svix)', rec({ 'svix-id': 'msg_2abc', 'svix-timestamp': '1765530000', 'svix-signature': sig }), secret);
});

await test('signatures over binary and byte-order-mark bodies', async () => {
  await check('GitHub', rec({ 'x-hub-signature-256': 'sha256=b968a623aecde251c89ab072ed1d9326a1bfb7927f0800bc838712bb9ba7a06a' }, 'AP8QgAE=', 'base64'), 'gh-secret');
  await check('GitHub', rec({ 'x-hub-signature-256': 'sha256=6c360f695c24d6935e8cb6e9ae6f7c351687d69f82b4c3642b1018fe14afc854' }, '﻿{"a":1}'), 'gh-secret');
});

await test('a changed body fails the check', () => check('Paystack', rec({ 'x-paystack-signature': 'f8cdc6b436d11eaea83a604f8340e0cfdc3a4d45e83a4bb4bbfd2ae0a864cbb6797990252fb0c2bc510c71afe8a1fd5d46444c2aca8cb7b2b13277d5fcb9b03e' }, BODY.replace('4550000', '4550001')), 'sk_test_abc123', false));

await test('no signature header, or no secret, explains why', async () => {
  eq(detectProvider(rec({ 'content-type': 'application/json' })), null);
  ok(/no signature header/.test((await verifySignature(rec({}), 's')).reason), 'no header');
  ok(/Paste your webhook secret/.test((await verifySignature(rec({ 'x-paystack-signature': 'a' }), '')).reason), 'no secret');
});

// ---------------------------------------------------------------- plain-English summaries

const msg = (body, headers = {}, extra = {}) => ({ method: 'POST', path: '/', query: '', headers, body: typeof body === 'string' ? body : JSON.stringify(body), encoding: 'utf8', size: 10, contentType: 'application/json', ...extra });

await test('Paystack payments are summarised, with kobo converted to naira', () => {
  const s = summarise(msg({ event: 'charge.success', data: { amount: 4550000, currency: 'NGN', reference: 'ref_7Xk2', channel: 'card', domain: 'test' } }, { 'x-paystack-signature': 'x' }));
  eq([s.source, s.title, s.tone], ['Paystack', 'Payment succeeded', 'success']);
  ok(s.facts[0].includes('45,500') && !s.facts[0].includes('4,550,000'), s.facts[0]);
  eq(s.facts.slice(1), ['ref_7Xk2', 'card']);
});

await test('failed events are marked as failures', () => {
  const s = summarise(msg({ event: 'transfer.failed', data: { amount: 100000, currency: 'NGN', reference: 't1' } }));
  eq([s.source, s.title, s.tone], ['Paystack', 'Transfer failed', 'error']);
});

await test('Flutterwave amounts are already in naira', () => {
  const s = summarise(msg({ event: 'charge.completed', data: { status: 'successful', amount: 45500, currency: 'NGN', tx_ref: 'tx-1', flw_ref: 'F1' } }));
  eq([s.source, s.title], ['Flutterwave', 'Payment succeeded']);
  ok(s.facts[0].includes('45,500'), s.facts[0]);
});

await test('Stripe events use cents, except zero-decimal currencies', () => {
  const s = summarise(msg({ object: 'event', type: 'checkout.session.completed', livemode: false, data: { object: { id: 'cs_1', amount_total: 2500, currency: 'usd' } } }));
  eq([s.source, s.title, s.facts[1], s.facts[2]], ['Stripe', 'Checkout completed', 'cs_1', 'test mode']);
  ok(s.facts[0].includes('25'), s.facts[0]);
  ok(money(500, 'jpy', true).includes('500'), 'yen divided by 100');
});

await test('Mono events are named without the mono.events prefix', () => {
  const s = summarise(msg({ event: 'mono.events.account_updated', data: { account: { _id: 'acc_1', name: 'ADEWALE O', institution: { name: 'GTBank' } } } }, { 'mono-webhook-secret': 'x' }));
  eq([s.source, s.title, s.facts], ['Mono', 'Account updated', ['GTBank', 'ADEWALE O', 'acc_1']]);
});

await test('GitHub events read the event header', () => {
  const pr = summarise(msg({ action: 'opened', pull_request: { title: 'Fix retries' }, repository: { full_name: 'me/shop' } }, { 'x-github-event': 'pull_request' }));
  eq([pr.source, pr.title, pr.facts], ['GitHub', 'Pull request opened', ['me/shop', 'Fix retries']]);
  const push = summarise(msg({ ref: 'refs/heads/main', commits: [{}, {}], repository: { full_name: 'me/shop' } }, { 'x-github-event': 'push' }));
  eq([push.title, push.facts], ['Push to main', ['me/shop', '2 commits']]);
});

await test('unknown senders fall back to the event name, then to the method and path', () => {
  eq(summarise(msg({ type: 'user.created' })).title, 'User created');
  eq(summarise(msg('hello', {}, { path: '/x', contentType: 'text/plain' })).title, 'POST /x');
  eq(summarise(msg('', {}, { size: 0 })).title, 'POST / (empty)');
});

// ----------------------------------------------------------------

for (const f of failures) console.log(f);
console.log(`${passed} passed, ${failures.length} failed`);
if (failures.length) process.exit(1);
