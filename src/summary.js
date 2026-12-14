// Turns a captured webhook into a plain-English line: who sent it, what happened, and the key facts.
import { detectProvider } from './signatures.js';

const EVENTS = {
  // Paystack
  'charge.success': 'Payment succeeded',
  'charge.dispute.create': 'Dispute opened',
  'charge.dispute.resolve': 'Dispute resolved',
  'transfer.success': 'Transfer succeeded',
  'transfer.failed': 'Transfer failed',
  'transfer.reversed': 'Transfer reversed',
  'refund.processed': 'Refund processed',
  'refund.failed': 'Refund failed',
  'refund.pending': 'Refund pending',
  'subscription.create': 'Subscription created',
  'subscription.disable': 'Subscription cancelled',
  'subscription.not_renew': 'Subscription will not renew',
  'invoice.create': 'Invoice created',
  'invoice.update': 'Invoice updated',
  'invoice.payment_failed': 'Invoice payment failed',
  'paymentrequest.success': 'Payment request paid',
  'customeridentification.success': 'Customer identity verified',
  'customeridentification.failed': 'Customer identity check failed',
  'dedicatedaccount.assign.success': 'Dedicated account assigned',
  // Stripe
  'payment_intent.succeeded': 'Payment succeeded',
  'payment_intent.payment_failed': 'Payment failed',
  'payment_intent.created': 'Payment started',
  'payment_intent.canceled': 'Payment cancelled',
  'checkout.session.completed': 'Checkout completed',
  'checkout.session.expired': 'Checkout expired',
  'charge.succeeded': 'Charge succeeded',
  'charge.failed': 'Charge failed',
  'charge.refunded': 'Charge refunded',
  'invoice.paid': 'Invoice paid',
  'customer.subscription.created': 'Subscription created',
  'customer.subscription.updated': 'Subscription updated',
  'customer.subscription.deleted': 'Subscription cancelled',
  'customer.created': 'Customer created',
};

// Currencies with no smaller unit, so amounts are not divided by 100.
const ZERO_DECIMAL = new Set(['bif', 'clp', 'djf', 'gnf', 'jpy', 'kmf', 'krw', 'mga', 'pyg', 'rwf', 'ugx', 'vnd', 'vuv', 'xaf', 'xof', 'xpf']);

export function money(amount, currency, minorUnits) {
  const n = Number(amount);
  if (!Number.isFinite(n) || !currency) return null;
  const code = String(currency).toUpperCase();
  const value = minorUnits && !ZERO_DECIMAL.has(code.toLowerCase()) ? n / 100 : n;
  try {
    return new Intl.NumberFormat('en-NG', { style: 'currency', currency: code, minimumFractionDigits: Number.isInteger(value) ? 0 : 2, maximumFractionDigits: 2 }).format(value);
  } catch {
    return `${code} ${value.toLocaleString('en')}`;
  }
}

export function humanise(event) {
  if (!event) return null;
  const s = String(event);
  if (EVENTS[s]) return EVENTS[s];
  const words = s.replace(/[._/-]+/g, ' ').trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

function json(rec) {
  if (rec.encoding === 'base64' || !rec.body) return null;
  try { return JSON.parse(rec.body); } catch { /* not JSON */ }
  if (/x-www-form-urlencoded/.test(rec.contentType || '')) {
    const payload = new URLSearchParams(rec.body).get('payload');
    if (payload) { try { return JSON.parse(payload); } catch { /* plain form */ } }
  }
  return null;
}

const failedWord = /fail|declin|revers|disput|cancel|expired|error|abandon/i;
const toneOf = (text) => (failedWord.test(text || '') ? 'error' : 'success');

function paystack(j) {
  const d = j.data || {};
  return {
    title: humanise(j.event),
    facts: [money(d.amount, d.currency, true), d.reference, d.channel, d.gateway_response && d.gateway_response !== 'Successful' ? d.gateway_response : null],
  };
}

function flutterwave(j) {
  const d = j.data || {};
  const status = String(d.status || '').toLowerCase();
  const kind = /transfer/.test(j.event || j['event.type'] || '') ? 'Transfer' : 'Payment';
  const title = status === 'successful' ? `${kind} succeeded` : status ? `${kind} ${status}` : humanise(j.event);
  return { title, facts: [money(d.amount, d.currency, false), d.tx_ref || d.reference, d.payment_type] };
}

function stripe(j) {
  const o = j.data?.object || {};
  const amount = o.amount_total ?? o.amount_received ?? o.amount_paid ?? o.amount;
  return { title: humanise(j.type), facts: [money(amount, o.currency, true), o.id, j.livemode === false ? 'test mode' : null] };
}

function github(rec, j) {
  const event = rec.headers['x-github-event'];
  const what = { pull_request: 'pull request', issues: 'issue', issue_comment: 'issue comment', push: 'push', ping: 'ping', release: 'release', workflow_run: 'workflow run', star: 'star' }[event] || humanise(event)?.toLowerCase();
  let title = j?.action ? `${humanise(what)} ${String(j.action).replace(/_/g, ' ')}` : humanise(what);
  if (event === 'push') title = `Push to ${String(j?.ref || '').replace('refs/heads/', '') || 'a branch'}`;
  if (event === 'ping') title = 'Ping: the webhook is connected';
  const facts = [j?.repository?.full_name, j?.pull_request?.title || j?.issue?.title, event === 'push' && j?.commits ? `${j.commits.length} commit${j.commits.length === 1 ? '' : 's'}` : null];
  return { title, facts };
}

function mono(j) {
  const d = j.data || {};
  const account = d.account || d;
  const event = String(j.event || '').replace(/^mono\.events\./, '');
  return { title: humanise(event), facts: [account.institution?.name, account.name, d.amount != null ? money(d.amount, d.currency || 'NGN', true) : null, account._id || account.id] };
}

function shopify(rec, j) {
  const topic = rec.headers['x-shopify-topic'] || '';
  return { title: humanise(topic), facts: [j?.name, money(j?.total_price, j?.currency, false), rec.headers['x-shopify-shop-domain']] };
}

// Returns { source, title, facts[], tone }.
export function summarise(rec) {
  if (rec.handshake) {
    return { source: rec.handshake, title: 'URL check answered', facts: [`${rec.handshake} checked this URL before sending to it, and it was answered automatically`], tone: 'success' };
  }
  const j = json(rec);
  const provider = detectProvider(rec);
  let source = provider?.name || null;
  let out = null;

  if (rec.headers['x-github-event']) { source = 'GitHub'; out = github(rec, j); }
  else if (rec.headers['x-shopify-topic']) { source = 'Shopify'; out = shopify(rec, j); }
  else if (j && typeof j === 'object') {
    if (source === 'Mono' || /^mono\./.test(j.event || '')) { source = 'Mono'; out = mono(j); }
    else if (source === 'Stripe' || (j.object === 'event' && j.type && j.data?.object)) { source = 'Stripe'; out = stripe(j); }
    else if (source === 'Paystack' || (j.event && j.data && ('reference' in j.data || 'domain' in j.data))) { source = source || 'Paystack'; out = paystack(j); }
    else if (source === 'Flutterwave' || (j.event && j.data && ('flw_ref' in j.data || 'tx_ref' in j.data))) { source = source || 'Flutterwave'; out = flutterwave(j); }
    else if (source === 'Slack' || (j.type && (j.team || j.team_id || j.api_app_id))) { source = 'Slack'; out = { title: humanise(j.event?.type || j.type), facts: [] }; }
    else {
      const event = typeof j.event === 'object' ? j.event?.type : j.event || j.type || j.event_type || j.eventType || j.action || j.topic;
      out = { title: typeof event === 'string' ? humanise(event) : null, facts: [] };
    }
  }

  const facts = (out?.facts || []).filter((f) => f != null && f !== '').map(String);
  const fallback = rec.size ? `${rec.method} ${rec.path}` : `${rec.method} ${rec.path} (empty)`;
  const title = out?.title || fallback;
  return { source, title, facts, tone: out?.title ? toneOf(title) : 'neutral' };
}
