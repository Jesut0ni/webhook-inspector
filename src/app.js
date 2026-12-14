// Webhook Inspector: the page. Creates a webhook URL, polls for new messages, and shows them.
// Everything is rendered with textContent: message content is never treated as HTML.
import { ID_RE, RESPONSE_STATUSES, toCurl } from '../lib/bins.js';
import { detectProvider, verifySignature, hmac } from './signatures.js';
import { summarise } from './summary.js';

const $ = (sel) => document.querySelector(sel);
const EXPLAINER = 'https://jesut0ni.github.io/api-response-explainer/';
const SAMPLE_SECRET = 'sk_test_sample';
const STATUS_TEXT = { 200: 'OK', 201: 'Created', 202: 'Accepted', 204: 'No Content', 400: 'Bad Request', 401: 'Unauthorized', 404: 'Not Found', 410: 'Gone', 429: 'Too Many Requests', 500: 'Internal Server Error', 502: 'Bad Gateway', 503: 'Service Unavailable' };

const state = {
  id: null,
  bin: null,
  seen: new Map(),  // seq -> { rec, el }
  lastSeq: 0,
  lastArrival: 0,
  timer: null,
  secrets: {},      // provider id -> secret, kept in memory only, never saved or sent
};

// ---------------------------------------------------------------- small helpers

function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'text') el.textContent = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) if (c != null && c !== false) el.append(c instanceof Node ? c : String(c));
  return el;
}

let toastTimer;
function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, 2200);
}
async function copy(text, what = 'Copied') {
  try { await navigator.clipboard.writeText(text); toast(what); } catch { toast('Could not copy. Select the text and copy it yourself.'); }
}

const hookUrl = (id) => `${location.origin}/h/${id}`;
const size = (n) => (n < 1024 ? `${n} bytes` : `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} KB`);
function ago(t, now = Date.now()) {
  const s = Math.max(0, Math.round((now - t) / 1000));
  if (s < 10) return 'just now';
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  return `${Math.floor(s / 3600)} h ago`;
}
const clock = (t) => new Date(t).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', second: '2-digit' });
function left(t, now = Date.now()) {
  const m = Math.max(0, Math.round((t - now) / 60000));
  return m >= 60 ? `${Math.floor(m / 60)} hours` : `${m} minutes`;
}

async function api(query = '', init) {
  const res = await fetch(`/api/bins${query}`, init);
  let data = {};
  try { data = await res.json(); } catch { /* not JSON */ }
  return { status: res.status, data };
}

// ---------------------------------------------------------------- recent URLs (this browser only)

const RECENT_KEY = 'webhook-inspector:bins';
function recentBins() {
  try { return JSON.parse(localStorage.getItem(RECENT_KEY) || '[]').filter((b) => ID_RE.test(b.id) && b.expires > Date.now()); } catch { return []; }
}
function remember(bin) {
  const list = [{ id: bin.id, expires: bin.expires }, ...recentBins().filter((b) => b.id !== bin.id)].slice(0, 5);
  try { localStorage.setItem(RECENT_KEY, JSON.stringify(list)); } catch { /* private mode */ }
}
function forget(id) {
  try { localStorage.setItem(RECENT_KEY, JSON.stringify(recentBins().filter((b) => b.id !== id))); } catch { /* ignore */ }
}

// ---------------------------------------------------------------- getting a URL

// There is one page. Opening it gives you a URL straight away: your last one if it is still live, or a new one.
let creating = false;
async function create(reason) {
  if (creating) return;
  creating = true;
  stopPolling();
  $('#createError').hidden = true;
  $('#hookUrl').value = '';
  const { status, data } = await api('', { method: 'POST' }).catch(() => ({ status: 0, data: {} }));
  creating = false;
  if (status !== 201) {
    $('#createError').textContent = data.error || 'Could not create your webhook URL. Check your connection and reload the page.';
    $('#createError').hidden = false;
    return;
  }
  remember(data);
  if (reason) toast(reason);
  location.replace(`#${data.id}`);
}

function openBin(id) {
  stopPolling();
  $('#createError').hidden = true;
  Object.assign(state, { id, bin: null, seen: new Map(), lastSeq: 0, lastArrival: Date.now() });
  $('#hookUrl').value = hookUrl(id);
  $('#expires').textContent = '';
  $('#list').replaceChildren();
  $('#waiting').hidden = false;
  poll();
}

function renderMeta() {
  const b = state.bin;
  if (!b) return;
  $('#expires').textContent = `This URL and its messages are deleted in ${left(b.expires)}.`;
  $('#expires').title = `Deleted at ${clock(b.expires)}`;
  const sel = $('#status');
  if (!sel.options.length) sel.append(...RESPONSE_STATUSES.map((s) => h('option', { value: s, text: `${s} ${STATUS_TEXT[s]}` })));
  if (document.activeElement !== sel) sel.value = String(b.status);
}

// ---------------------------------------------------------------- one message

function kvTable(pairs) {
  return h('div', { class: 'scroll' }, h('table', { class: 'kv' }, h('tbody', {},
    pairs.map(([k, v]) => h('tr', {}, h('td', { text: k }), h('td', { text: v }))))));
}

function prettyBody(r) {
  if (r.encoding === 'base64') return null;
  try { return JSON.stringify(JSON.parse(r.body), null, 2); } catch { /* not JSON */ }
  if (/x-www-form-urlencoded/.test(r.contentType || '')) {
    const payload = new URLSearchParams(r.body).get('payload');
    if (payload) { try { return JSON.stringify(JSON.parse(payload), null, 2); } catch { /* plain field */ } }
  }
  return null;
}

function bodyBlock(r) {
  if (!r.size) return h('div', {}, h('h4', { text: 'What it sent' }), h('p', { text: 'This message had no body.' }));
  if (r.encoding === 'base64') {
    return h('div', {}, h('h4', { text: 'What it sent' }),
      h('p', { text: 'This is a file or other binary data, not text. It is shown as base64, and "Copy as curl" resends the exact bytes.' }),
      h('pre', { class: 'code', text: r.body }));
  }
  const pretty = prettyBody(r);
  const form = /x-www-form-urlencoded/.test(r.contentType || '') ? [...new URLSearchParams(r.body)] : null;
  return h('div', {}, h('h4', { text: 'What it sent' }),
    form && !pretty ? kvTable(form) : h('pre', { class: 'code', text: pretty || r.body }));
}

function signatureBlock(r) {
  const provider = detectProvider(r);
  if (!provider) return null;
  const input = h('input', { type: 'password', placeholder: 'Paste your webhook secret', autocomplete: 'off', spellcheck: 'false', 'aria-label': `${provider.name} webhook secret` });
  input.value = state.secrets[provider.id] || '';
  const out = h('div', { 'aria-live': 'polite' });
  async function check() {
    state.secrets[provider.id] = input.value.trim();
    out.replaceChildren(signatureResult(await verifySignature(r, state.secrets[provider.id])));
  }
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') check(); });
  if (input.value) queueMicrotask(check);
  const isSample = r.path === '/sample';
  return h('div', {},
    h('h4', { text: `Is it really from ${provider.name}?` }),
    h('p', { text: provider.sendsSecret
      ? `${provider.name} includes your webhook secret in every message, so you can check it came from ${provider.name}. Paste your secret to compare. This happens in your browser: the secret is not sent anywhere or saved.`
      : `${provider.name} signs every message so you can check it is genuine and was not changed on the way. Paste your secret to check. This happens in your browser: the secret is not sent anywhere or saved.` }),
    h('div', { class: 'sig-row' }, input, h('button', { type: 'button', onclick: check, text: 'Check' })),
    h('p', { class: 'hint', text: isSample ? `This is the sample, so its secret is ${SAMPLE_SECRET}. Try it, then try a wrong one.` : provider.secretHint }),
    out);
}

function signatureResult(res) {
  if (res.reason) return h('div', { class: 'result info' }, res.reason);
  const old = res.signedAgo > 300 ? h('p', { text: `It was signed ${ago(Date.now() - res.signedAgo * 1000)}. Most providers reject signatures older than 5 minutes, so resending this exact message later will usually be refused.` }) : null;
  if (res.valid) {
    return h('div', { class: 'result success' },
      h('strong', { text: 'Genuine' }),
      h('span', { text: res.provider.sendsSecret
        ? `The secret in this message matches yours, so it came from ${res.provider.name}. Unlike a signature, this does not prove the body was not changed.`
        : `This message was signed with your secret and has not been changed. It came from ${res.provider.name}.` }),
      res.note ? h('p', { text: res.note }) : null, old);
  }
  if (res.provider.sendsSecret) {
    return h('div', { class: 'result error' },
      h('strong', { text: 'The secret does not match' }),
      h('span', { text: `The secret in this message is not the one you pasted. Check you copied the right secret from your ${res.provider.name} dashboard, for the right mode (test or live). If it is right, this message did not come from ${res.provider.name}.` }),
      res.note ? h('p', { text: res.note }) : null);
  }
  return h('div', { class: 'result error' },
    h('strong', { text: 'The signature does not match' }),
    h('span', { text: 'Either the secret is wrong (check you used the one for the right mode, test or live), or the message was changed after it was signed.' }),
    h('p', { text: 'In your own code, check the signature against the raw body exactly as it arrived. Reading the JSON and turning it back into text changes the spacing and breaks the check.' }),
    res.note ? h('p', { text: res.note }) : null,
    h('dl', {}, h('dt', { text: 'Received' }), h('dd', { text: res.received || '(none)' }), h('dt', { text: 'Expected' }), h('dd', { text: res.expected || '' })));
}

function messageBody(r) {
  const headers = Object.entries(r.headers).sort(([a], [b]) => a.localeCompare(b));
  const query = r.query ? [...new URLSearchParams(r.query.slice(1))] : [];
  const replayTo = () => $('#replayTo').value.trim() || 'http://localhost:3000/webhook';
  return h('div', { class: 'msg-body' },
    h('p', { class: 'meta', text: [`${r.method} ${r.path}${r.query}`, clock(r.at), r.ip ? `from ${r.ip}` : null, size(r.size)].filter(Boolean).join(' · ') }),
    bodyBlock(r),
    signatureBlock(r),
    h('div', { class: 'actions' },
      h('button', { type: 'button', text: 'Copy what it sent', disabled: !r.size, onclick: () => copy(prettyBody(r) || r.body, 'Copied') }),
      h('button', { type: 'button', text: 'Copy as curl', title: 'A command that resends this message to the "Replay to" address in More options', onclick: () => copy(toCurl(r, replayTo()), `Copied a curl command that sends this to ${replayTo()}`) }),
      h('button', { type: 'button', text: 'Explain it', title: 'Open it in API Response Explainer', disabled: !r.size || r.encoding === 'base64', onclick: () => explain(r) })),
    h('details', { class: 'fold' }, h('summary', { text: `Headers (${headers.length})` }), kvTable(headers)),
    query.length ? h('details', { class: 'fold' }, h('summary', { text: `Query (${query.length})` }), kvTable(query)) : null);
}

function messageCard(r, fresh) {
  const s = summarise(r);
  const when = h('span', { class: 'when', text: ago(r.at), title: clock(r.at), 'data-at': r.at });
  const card = h('details', { class: `msg${fresh ? ' fresh' : ''}` },
    h('summary', {},
      h('span', { class: 'title' },
        s.source ? h('span', { class: 'source', text: `${s.source} · ` }) : null,
        h('span', { class: `what ${s.tone}`, text: s.title })),
      when,
      s.facts.length ? h('span', { class: 'facts', text: s.facts.join(' · ') }) : null,
      h('span', { class: 'toggle' }, h('span', { class: 'show', text: 'Show details ▸' }), h('span', { class: 'hide', text: 'Hide details ▾' }))));
  card.addEventListener('toggle', () => {
    if (card.open && card.children.length === 1) card.append(messageBody(r));
  });
  return card;
}

function explain(r) {
  // The body travels after the # in the link, which browsers never send to a server.
  if (r.size > 45000) { copy(r.body, 'Too long for a link, so it was copied: paste it into the Explainer'); window.open(EXPLAINER, '_blank', 'noopener'); return; }
  let bin = '';
  for (const b of new TextEncoder().encode(r.body)) bin += String.fromCharCode(b);
  window.open(`${EXPLAINER}#body=${btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')}`, '_blank', 'noopener');
}

// ---------------------------------------------------------------- the sample

async function sendSample(button) {
  button.disabled = true;
  const body = JSON.stringify({
    event: 'charge.success',
    data: {
      id: 4099260516,
      domain: 'test',
      status: 'success',
      reference: `sample_${Math.random().toString(36).slice(2, 8)}`,
      amount: 4550000,
      currency: 'NGN',
      channel: 'card',
      gateway_response: 'Successful',
      paid_at: new Date().toISOString(),
      customer: { email: 'customer@example.com' },
    },
  });
  const sig = Array.from(new Uint8Array(await hmac('SHA-512', SAMPLE_SECRET, new TextEncoder().encode(body))), (b) => b.toString(16).padStart(2, '0')).join('');
  try {
    const res = await fetch(`${hookUrl(state.id)}/sample`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-paystack-signature': sig }, body });
    toast(res.ok ? 'Sent a sample Paystack payment. It will appear below in a moment.' : `The URL answered ${res.status}. The sample was still recorded if the URL exists.`);
    state.lastArrival = Date.now();
    clearTimeout(state.timer);
    state.timer = setTimeout(poll, 600);
  } catch {
    toast('Could not send the sample. Check your connection.');
  }
  button.disabled = false;
}

// ---------------------------------------------------------------- polling

function setLive(kind, text) {
  $('#live').className = `live${kind ? ` ${kind}` : ''}`;
  $('#liveText').textContent = text;
}
function stopPolling() { clearTimeout(state.timer); state.timer = null; }

// Check often while things are happening, less often when they are not, and not at all in a hidden tab.
function nextDelay() {
  const quiet = Date.now() - state.lastArrival;
  return quiet < 2 * 60e3 ? 2000 : quiet < 10 * 60e3 ? 5000 : 10000;
}

async function poll() {
  stopPolling();
  const id = state.id;
  if (!id) return;
  if (document.hidden) { setLive('paused', 'Paused while this tab is hidden'); return; }
  let res;
  try { res = await api(`?id=${id}&after=${state.lastSeq}`); } catch { res = { status: 0 }; }
  if (id !== state.id) return; // switched URLs while waiting
  if (res.status === 404) { forget(id); state.id = null; create('That webhook URL had expired, so here is a new one.'); return; }
  if (res.status !== 200) {
    setLive('error', 'Connection problem, retrying…');
    state.timer = setTimeout(poll, 8000);
    return;
  }
  const { bin, requests, reset } = res.data;
  state.bin = bin;
  remember(bin);
  if (reset) { state.seen.clear(); $('#list').replaceChildren(); }
  const list = $('#list');
  const firstEver = state.seen.size === 0;
  for (const r of [...requests].reverse()) { // oldest first, so the newest ends up on top
    if (state.seen.has(r.seq)) continue;
    const el = messageCard(r, !firstEver);
    state.seen.set(r.seq, { rec: r, el });
    list.prepend(h('li', {}, el));
  }
  while (list.children.length > 100) { list.lastElementChild.remove(); }
  if (requests.length) state.lastSeq = Math.max(state.lastSeq, ...requests.map((r) => r.seq));
  if (requests.length && !firstEver) state.lastArrival = Date.now();
  $('#waiting').hidden = list.children.length > 0;
  for (const w of list.querySelectorAll('.when')) w.textContent = ago(Number(w.dataset.at));
  renderMeta();
  setLive('', 'Listening');
  state.timer = setTimeout(poll, nextDelay());
}

// ---------------------------------------------------------------- wiring

function route() {
  const id = location.hash.slice(1);
  if (ID_RE.test(id)) { if (id !== state.id) openBin(id); return; }
  const recent = recentBins()[0];
  if (recent) location.replace(`#${recent.id}`);
  else create();
}

$('#newBin').addEventListener('click', () => {
  if (confirm('Create a new webhook URL? The old one keeps working until it expires, but this page will show the new one.')) create('Here is your new webhook URL. Remember to update it wherever you pasted the old one.');
});
$('#sample').addEventListener('click', (e) => sendSample(e.currentTarget));
$('#copyUrl').addEventListener('click', () => copy($('#hookUrl').value, 'Webhook URL copied'));
$('#hookUrl').addEventListener('focus', (e) => e.target.select());
$('#copyTest').addEventListener('click', () => copy([
  `curl -X POST '${hookUrl(state.id)}/test' \\`,
  `  -H 'Content-Type: application/json' \\`,
  `  -d '{"event":"test","data":{"amount":4550000,"currency":"NGN"}}'`,
].join('\n'), 'curl command copied: paste it into Terminal'));

$('#status').addEventListener('change', async (e) => {
  const status = Number(e.target.value);
  const { status: code, data } = await api(`?id=${state.id}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ status }) });
  if (code !== 200) { toast(data.error || 'Could not change the answer.'); return; }
  state.bin = { ...state.bin, status };
  toast(status < 400 ? `Now answering ${status} ${STATUS_TEXT[status]}` : `Now answering ${status} ${STATUS_TEXT[status]}. Senders will treat messages as failed and may retry.`);
});

$('#clear').addEventListener('click', async () => {
  if (!state.seen.size) return;
  if (!confirm('Delete every message this URL has caught? The URL keeps working.')) return;
  await api(`?id=${state.id}&what=requests`, { method: 'DELETE' });
  state.seen.clear();
  $('#list').replaceChildren();
  $('#waiting').hidden = false;
  toast('Messages cleared');
});

document.addEventListener('visibilitychange', () => {
  if (!document.hidden && state.id) { state.lastArrival = Math.max(state.lastArrival, Date.now() - 60e3); poll(); }
});
window.addEventListener('hashchange', route);
route();
