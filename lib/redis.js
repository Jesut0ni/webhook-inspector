// Minimal Upstash Redis client over its REST API. No npm packages needed.
// Vercel's Upstash integration sets either the UPSTASH_* or the KV_* variables.

function config() {
  const url = process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN;
  if (!url || !token) throw new Error('Redis is not configured: add Upstash Redis to this Vercel project.');
  return { url: url.replace(/\/+$/, ''), token };
}

// Runs several commands in one round trip. Returns their results in order.
export async function pipeline(commands) {
  const { url, token } = config();
  const res = await fetch(`${url}/pipeline`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(commands),
  });
  if (!res.ok) throw new Error(`Redis error ${res.status}`);
  const out = await res.json();
  return out.map((r) => {
    if (r.error) throw new Error(`Redis: ${r.error}`);
    return r.result;
  });
}

export async function command(...args) {
  return (await pipeline([args]))[0];
}
