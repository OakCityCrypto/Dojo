// Dojo profile sync — Cloudflare Worker + one KV namespace bound as DOJO.
// POST /load {name, pin}            → 200 {name, progress} | 404 {new:true} | 401 wrong PIN
// POST /save {name, pin, progress, create?} → 200 {name, progress}  (server merges, never loses belts)
// Progress = {x: xp, e: [earned belt ids], b: {beltId: best}, m: {missTag: count}}

const ALLOWED = ['https://oakcitycrypto.github.io', 'null', 'http://localhost:8787', 'http://127.0.0.1:8787'];
const MAX_BODY = 20000, TRIES_PER_MIN = 20;

const cors = origin => ({
  'Access-Control-Allow-Origin': ALLOWED.includes(origin) ? origin : ALLOWED[0],
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Max-Age': '86400',
  'Vary': 'Origin'
});
const json = (body, status, origin) => new Response(JSON.stringify(body), {status, headers: {'Content-Type': 'application/json', ...cors(origin)}});

async function sha256(s) {
  const b = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, '0')).join('');
}
const cleanName = n => String(n || '').trim().replace(/\s+/g, ' ').slice(0, 20);
const userKey = n => 'u:' + n.toLowerCase();

function clean(p) {
  const o = {x: 0, e: [], b: {}, m: {}};
  if (!p || typeof p !== 'object') return o;
  const id = /^[a-z0-9-]{1,20}$/, tag = /^[a-z]{1,12}$/;
  if (Number.isFinite(+p.x)) o.x = Math.max(0, Math.min(1e6, Math.floor(+p.x)));
  if (Array.isArray(p.e)) o.e = [...new Set(p.e.filter(x => typeof x === 'string' && id.test(x)))].slice(0, 100);
  for (const [k, v] of Object.entries(p.b || {})) if (id.test(k) && Number.isFinite(+v)) o.b[k] = Math.max(0, Math.min(5, Math.floor(+v)));
  for (const [k, v] of Object.entries(p.m || {})) if (tag.test(k) && Number.isFinite(+v)) o.m[k] = Math.max(0, Math.min(1e6, Math.floor(+v)));
  return o;
}
function merge(a, b) {
  const o = clean(a), n = clean(b);
  o.x = Math.max(o.x, n.x);
  o.e = [...new Set([...o.e, ...n.e])];
  for (const [k, v] of Object.entries(n.b)) o.b[k] = Math.max(o.b[k] || 0, v);
  for (const [k, v] of Object.entries(n.m)) o.m[k] = Math.max(o.m[k] || 0, v);
  return o;
}

async function limited(env, req) {
  const ip = req.headers.get('CF-Connecting-IP') || 'local';
  const k = 'rl:' + ip + ':' + Math.floor(Date.now() / 60000);
  const n = +(await env.DOJO.get(k)) || 0;
  if (n >= TRIES_PER_MIN) return true;
  await env.DOJO.put(k, String(n + 1), {expirationTtl: 120});
  return false;
}

export default {
  async fetch(req, env) {
    const origin = req.headers.get('Origin') || 'null';
    if (req.method === 'OPTIONS') return new Response(null, {status: 204, headers: cors(origin)});
    const path = new URL(req.url).pathname;
    if (req.method === 'GET' && path === '/') return json({ok: true, service: 'dojo-sync'}, 200, origin);
    if (req.method !== 'POST' || !['/load', '/save'].includes(path)) return json({error: 'not found'}, 404, origin);
    const text = await req.text();
    if (text.length > MAX_BODY) return json({error: 'too big'}, 413, origin);
    let body; try { body = JSON.parse(text); } catch { return json({error: 'bad json'}, 400, origin); }
    const name = cleanName(body.name), pin = String(body.pin || '');
    if (!name || !/^\d{4}$/.test(pin)) return json({error: 'name and 4-digit PIN required'}, 400, origin);
    if (await limited(env, req)) return json({error: 'Too many tries. Wait a minute.'}, 429, origin);

    const key = userKey(name), pinHash = await sha256((env.SALT || 'dojo') + '|' + name.toLowerCase() + '|' + pin);
    const rec = await env.DOJO.get(key, 'json');
    if (rec && rec.pinHash !== pinHash) return json({error: 'Wrong PIN'}, 401, origin);

    if (path === '/load') {
      if (!rec) return json({new: true}, 404, origin);
      return json({name: rec.name, progress: rec.progress}, 200, origin);
    }
    if (!rec && !body.create) return json({new: true}, 404, origin);
    const progress = merge(rec ? rec.progress : null, body.progress);
    await env.DOJO.put(key, JSON.stringify({name: rec ? rec.name : name, pinHash, progress, updated: Date.now()}));
    return json({name: rec ? rec.name : name, progress}, 200, origin);
  }
};
