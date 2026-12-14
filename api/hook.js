// Catches every request sent to /h/<bin>/<anything>, stores it, and answers the sender.
import { pipeline, command } from '../lib/redis.js';
import { LIMITS, ID_RE, keys, buildRecord, splitHookUrl, handshakeReply } from '../lib/bins.js';

export const config = { runtime: 'edge' };

const json = (status, data) => new Response(status === 204 ? null : JSON.stringify(data), {
  status,
  headers: {
    'content-type': 'application/json',
    'cache-control': 'no-store',
    'access-control-allow-origin': '*',
  },
});

export default async function handler(request) {
  const { bin, path, query } = splitHookUrl(request.url);
  if (!bin || !ID_RE.test(bin)) return json(404, { error: 'Unknown webhook URL.' });

  const k = keys(bin);
  const raw = await command('GET', k.meta);
  if (!raw) return json(404, { error: 'This webhook URL does not exist or has expired. Create a new one.' });
  const meta = JSON.parse(raw);

  const declared = Number(request.headers.get('content-length') || 0);
  if (declared > LIMITS.maxBodyBytes) return json(413, { error: `Body too large. The limit is ${LIMITS.maxBodyBytes / 1024} KB.` });
  const bytes = await request.arrayBuffer();
  if (bytes.byteLength > LIMITS.maxBodyBytes) return json(413, { error: `Body too large. The limit is ${LIMITS.maxBodyBytes / 1024} KB.` });

  const expiresAt = Math.floor(meta.expires / 1000);
  const [seq] = await pipeline([['INCR', k.count], ['EXPIREAT', k.count, expiresAt]]);
  if (seq > LIMITS.maxRequestsPerBin) {
    return json(429, { error: `This webhook URL has received its limit of ${LIMITS.maxRequestsPerBin} requests. Create a new one.` });
  }

  const record = buildRecord({ seq, method: request.method, path, query, headers: request.headers, bytes });
  const handshake = handshakeReply({
    method: record.method,
    headers: request.headers,
    query,
    bodyText: record.encoding === 'utf8' ? record.body : '',
  });
  if (handshake) record.handshake = handshake.name;
  await pipeline([
    ['LPUSH', k.list, JSON.stringify(record)],
    ['LTRIM', k.list, 0, LIMITS.keepRequests - 1],
    ['EXPIREAT', k.list, expiresAt],
  ]);

  if (handshake) {
    return new Response(handshake.body, {
      status: handshake.status,
      headers: { 'content-type': handshake.contentType, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', ...handshake.headers },
    });
  }

  // Answer with the status the bin is set to, so you can test how the sender handles failures.
  return json(meta.status || 200, { ok: meta.status < 400, received: seq });
}
