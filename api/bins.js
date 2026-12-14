// Creates bins, lists what they caught, changes their response, and deletes them.
//   POST   /api/bins                      create a bin
//   GET    /api/bins?id=…&after=<seq>     the bin and any requests newer than <seq>
//   PATCH  /api/bins?id=…   {"status":500} change the status code webhooks get back
//   DELETE /api/bins?id=…&what=requests   clear requests (what=bin deletes the bin)
import { pipeline, command } from '../lib/redis.js';
import { LIMITS, ID_RE, keys, newBinId, newMeta, senderIp, RESPONSE_STATUSES } from '../lib/bins.js';

export const config = { runtime: 'edge' };

const json = (status, data) => new Response(JSON.stringify(data), {
  status,
  headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
});

async function create(request) {
  const ip = senderIp(request.headers) || 'unknown';
  const bucket = `rl:create:${ip}:${Math.floor(Date.now() / 3600000)}`;
  const [made] = await pipeline([['INCR', bucket], ['EXPIRE', bucket, 3600]]);
  if (made > LIMITS.binsPerIpPerHour) return json(429, { error: 'Too many webhook URLs created from your network. Try again in an hour.' });

  for (let attempt = 0; attempt < 3; attempt++) {
    const id = newBinId();
    const meta = newMeta();
    const ok = await command('SET', keys(id).meta, JSON.stringify(meta), 'EX', LIMITS.ttlSeconds, 'NX');
    if (ok === 'OK') return json(201, { id, ...meta });
  }
  return json(500, { error: 'Could not create a webhook URL. Try again.' });
}

async function read(id, after) {
  const k = keys(id);
  // One command per poll: the page asks every few seconds, so this keeps usage low.
  const [raw, countRaw] = await command('MGET', k.meta, k.count);
  if (!raw) return json(404, { error: 'This webhook URL does not exist or has expired.' });
  const total = Number(countRaw || 0);
  let requests = [];
  let reset = false;
  if (after > total) reset = true; // the client is ahead of us, so send everything again
  const wanted = reset ? LIMITS.keepRequests : Math.min(total - after, LIMITS.keepRequests);
  if (wanted > 0) {
    const items = await command('LRANGE', k.list, 0, wanted - 1);
    requests = items.map((s) => JSON.parse(s)).filter((r) => reset || r.seq > after);
  }
  return json(200, { bin: { id, ...JSON.parse(raw), total }, requests, reset });
}

async function update(id, request) {
  let body;
  try { body = await request.json(); } catch { return json(400, { error: 'Send JSON, e.g. {"status": 500}.' }); }
  const status = Number(body?.status);
  if (!RESPONSE_STATUSES.includes(status)) return json(400, { error: `status must be one of ${RESPONSE_STATUSES.join(', ')}.` });
  const k = keys(id);
  const raw = await command('GET', k.meta);
  if (!raw) return json(404, { error: 'This webhook URL does not exist or has expired.' });
  const meta = { ...JSON.parse(raw), status };
  await command('SET', k.meta, JSON.stringify(meta), 'KEEPTTL', 'XX');
  return json(200, { id, ...meta });
}

async function remove(id, what) {
  const k = keys(id);
  if (what === 'bin') await command('DEL', k.meta, k.list, k.count);
  else await command('DEL', k.list);
  return json(200, { ok: true });
}

export default async function handler(request) {
  try {
    const url = new URL(request.url);
    if (request.method === 'POST') return await create(request);
    const id = url.searchParams.get('id') || '';
    if (!ID_RE.test(id)) return json(404, { error: 'Unknown webhook URL.' });
    if (request.method === 'GET') return await read(id, Math.max(0, Number(url.searchParams.get('after')) || 0));
    if (request.method === 'PATCH') return await update(id, request);
    if (request.method === 'DELETE') return await remove(id, url.searchParams.get('what'));
    return json(405, { error: 'Method not allowed.' });
  } catch (e) {
    return json(500, { error: String(e.message || e) });
  }
}
