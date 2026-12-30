// Request filtering, rate limits, outbound allow-list, field encryption, signed URLs, admin gateway.
const crypto = require('crypto');

// ---- 1. Request filter (a basic in-app firewall; not a replacement for an edge WAF) ----
const PROBE = /(\/\.(env|git|aws|ssh)|wp-(admin|login)|\.php$|etc\/passwd|\.\.[\/\\]|%2e%2e|%00)/i;
const UPLOAD = /^\/api\/(complaints(\/[^/]+\/(action|answers))?|acc\/complaints\/|policy\/activate)/;
function waf(req, res, next) {
  const deny = (code = 403) => res.status(code).json({ ok: false, error: 'Request blocked.' });
if (!['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'].includes(req.method)) return deny(405);
  if (req.originalUrl.length > 2000) return deny(414);
  if (PROBE.test(req.originalUrl) || /<script|%3cscript/i.test(req.originalUrl)) return deny();
  if (!UPLOAD.test(req.path) && Number(req.headers['content-length'] || 0) > 64 * 1024) return deny(413);
  next();
}
function bodyGuard(req, res, next) {
  const bad = (v, depth = 0) => v && typeof v === 'object' && (depth > 8 ||
    Object.keys(v).some(k => ['__proto__', 'constructor', 'prototype'].includes(k) || bad(v[k], depth + 1)));
  return bad(req.body) ? res.status(403).json({ ok: false, error: 'Request blocked.' }) : next();
}

// ---- 2 & 13. Fixed-window limiter keyed by anything (IP or customer). In memory, per instance. ----
function rate(max, ms, keyFn = req => req.ip) {
  const hits = new Map();
  setInterval(() => { const now = Date.now(); for (const [k, h] of hits) if (h.until < now) hits.delete(k); }, ms).unref();
  return (req, res, next) => {
    const key = keyFn(req), now = Date.now();
    let h = hits.get(key);
    if (!h || h.until < now) hits.set(key, h = { n: 0, until: now + ms });
    if (++h.n > max) {
      res.set('Retry-After', String(Math.ceil((h.until - now) / 1000)));
      return res.status(429).json({ ok: false, error: 'Too many requests. Please wait a moment.' });
    }
    next();
  };
}

// ---- 3 & 10. Server-side requests may only reach these hosts, over HTTPS, without redirects. ----
function allowedHosts() {
  const hosts = ['generativelanguage.googleapis.com'];
  try { hosts.push(new URL(process.env.SUPABASE_URL).hostname); } catch {}
  return hosts;
}
async function safeFetch(url, options = {}) {
  const u = new URL(url);
  if (u.protocol !== 'https:' || u.username || u.password || (u.port && u.port !== '443') || !allowedHosts().includes(u.hostname))
    throw new Error(`Outbound request blocked: ${u.hostname}`);
  return fetch(u, { signal: AbortSignal.timeout(20000), ...options, redirect: 'error' });
}

// ---- 4. AES-256-GCM for sensitive columns. Without DATA_KEY values pass through unchanged. ----
const dataKey = () => /^[a-f0-9]{64}$/i.test(process.env.DATA_KEY || '') ? Buffer.from(process.env.DATA_KEY, 'hex') : null;
// searchable = same input gives same output, so phone uniqueness and lookups keep working.
function enc(value, searchable = false) {
  const key = dataKey();
  if (value == null || value === '' || !key || String(value).startsWith('enc:v1:')) return value;
  const iv = searchable ? crypto.createHmac('sha256', key).update('iv|' + value).digest().subarray(0, 12) : crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([c.update(String(value), 'utf8'), c.final()]);
  return 'enc:v1:' + Buffer.concat([iv, c.getAuthTag(), body]).toString('base64');
}
function dec(value) {
  if (typeof value !== 'string' || !value.startsWith('enc:v1:')) return value;
  try {
    const raw = Buffer.from(value.slice(7), 'base64');
    const d = crypto.createDecipheriv('aes-256-gcm', dataKey(), raw.subarray(0, 12), { authTagLength: 16 });
    d.setAuthTag(raw.subarray(12, 28));
    return Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString('utf8');
  } catch { console.error('[CivicSetu] Could not decrypt a field. Check DATA_KEY.'); return null; }
}

// ---- 6. Signed photo links. Stable within an hour so browsers can cache; valid 1-2 hours. ----
let fallbackKey;
const signKey = () => process.env.URL_SIGNING_KEY || (fallbackKey ||= crypto.randomBytes(32).toString('hex'));
const sign = (path, exp) => crypto.createHmac('sha256', signKey()).update(`${path}|${exp}`).digest('base64url');
function signedUrl(path) {
  const exp = (Math.floor(Date.now() / 3600000) + 2) * 3600;
  return `${path}?exp=${exp}&sig=${sign(path, exp)}`;
}
function validSignature(path, exp, sig) {
  const want = Buffer.from(sign(path, exp)), got = Buffer.from(String(sig || ''));
  return Number(exp) > Date.now() / 1000 && want.length === got.length && crypto.timingSafeEqual(want, got);
}

// ---- 9. Admin gateway: optional IP allow-list, and every attempt is reported to the audit log. ----
function adminGateway(audit) {
  return (req, res, next) => {
    const allow = (process.env.ADMIN_IPS || '').split(',').map(s => s.trim()).filter(Boolean);
    const blocked = allow.length && !allow.includes(req.ip.replace(/^::ffff:/, ''));
    res.on('finish', () => audit(`ip:${req.ip}`, blocked ? 'ADMIN_BLOCKED' : 'ADMIN_REQUEST', `${req.method} ${req.baseUrl}${req.path} ${res.statusCode}`));
    return blocked ? res.status(403).json({ ok: false, error: 'Admin access is not allowed from this network.' }) : next();
  };
}

module.exports = { waf, bodyGuard, rate, safeFetch, enc, dec, signedUrl, validSignature, adminGateway };
