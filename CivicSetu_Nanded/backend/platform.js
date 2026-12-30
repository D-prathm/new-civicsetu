// Cache, job lanes, live events and the audit chain.
const crypto = require('crypto');

// ---- 14. Short cache where concurrent misses share one load (no stampede). ----
function singleFlight(ttlMs, load) {
  let value, expires = 0, pending = null, generation = 0;
  return {
    async get() {
      if (Date.now() < expires) return value;
      if (pending) return pending;
      const g = generation;
      const p = load().then(v => { if (g === generation) { value = v; expires = Date.now() + ttlMs; } return v; })
        .finally(() => { if (pending === p) pending = null; });
      return (pending = p);
    },
    bust() { generation++; expires = 0; pending = null; }
  };
}

// ---- 15 & 19. Each job type has its own lane (pool); within a lane, lower number runs first. ----
const PRIORITY = { high: 0, normal: 1, low: 2 };
function lane(name, concurrency, maxQueue = 100) {
  const queue = []; let active = 0;
  const next = () => {
    if (active >= concurrency || !queue.length) return;
    const job = queue.shift(); active++;
    Promise.resolve().then(job.fn).then(job.ok, job.fail).finally(() => { active--; next(); });
  };
  return {
    run(fn, priority = 'normal') {
      return new Promise((ok, fail) => {
        if (queue.length >= maxQueue) return fail(new Error(`${name} queue is full`));
        queue.push({ fn, ok, fail, p: PRIORITY[priority] });
        queue.sort((a, b) => a.p - b.p);
        next();
      });
    }
  };
}
const lanes = { sla: lane('sla', 1), ai: lane('ai', 2), maintenance: lane('maintenance', 1) };

// ---- 16. Live updates over Server-Sent Events (single instance). ----
const clients = new Set();
function subscribe(req, res) {
  const mine = [...clients].filter(c => c.userId === req.user.id);
  if (mine.length >= 3) mine[0].res.end();
  res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' });
  res.flushHeaders();
  res.write(': connected\n\n');
  const client = { res, userId: req.user.id, sessionId: String(req.user.session_id) };
  clients.add(client);
  // Reconnecting every 10 minutes makes the server check the session again.
  const beat = setInterval(() => res.write(': ping\n\n'), 25000), max = setTimeout(() => res.end(), 600000);
  res.on('close', () => { clearInterval(beat); clearTimeout(max); clients.delete(client); });
}
const publish = type => { for (const c of clients) c.res.write(`data: ${JSON.stringify({ type })}\n\n`); };
const disconnect = sessionId => { for (const c of clients) if (c.sessionId === String(sessionId)) c.res.end(); };

// ---- 11. Append-only audit chain. Set AUDIT_KEY so entries cannot be re-forged from the database alone. ----
const mac = text => (process.env.AUDIT_KEY ? crypto.createHmac('sha256', process.env.AUDIT_KEY) : crypto.createHash('sha256')).update(text).digest('hex');
const line = (prev, e) => JSON.stringify([prev, String(e.ts), e.actor, e.action, e.target]);
// Must run inside a transaction.
async function appendAudit(db, actor, action, target = '') {
  await db.query('SELECT pg_advisory_xact_lock(814002)');
  const prev = (await db.query('SELECT hash FROM public.audit_log ORDER BY id DESC LIMIT 1')).rows[0]?.hash || 'GENESIS';
  const e = { ts: Date.now(), actor: String(actor), action, target: String(target).slice(0, 300) };
  await db.query('INSERT INTO public.audit_log (ts, actor, action, target, hash) VALUES ($1,$2,$3,$4,$5)',
    [e.ts, e.actor, e.action, e.target, mac(line(prev, e))]);
}
async function verifyAudit(db) {
  let prev = 'GENESIS', last = 0, count = 0;
  for (;;) {
    const rows = (await db.query('SELECT * FROM public.audit_log WHERE id > $1 ORDER BY id LIMIT 1000', [last])).rows;
    if (!rows.length) return { intact: true, count, head: prev, keyed: Boolean(process.env.AUDIT_KEY) };
    for (const e of rows) {
      if (mac(line(prev, e)) !== e.hash) return { intact: false, count, brokenAt: Number(e.id) };
      prev = e.hash; last = e.id; count++;
    }
  }
}

// ---- 17 & 20. Archive (nothing is deleted from complaints) and refresh statistics. ----
async function archive(db) {
  const days = Math.max(30, Number(process.env.ARCHIVE_DAYS) || 180);
  await db.query(`UPDATE public.tickets SET archived_at = NOW() WHERE archived_at IS NULL AND status IN ('Verified Fixed','Resolved') AND updated_at < NOW() - make_interval(days => $1)`, [days]);
  await db.query(`DELETE FROM public.user_sessions WHERE expires_at < NOW() - INTERVAL '30 days'`);
}
const refreshStats = db => db.query('REFRESH MATERIALIZED VIEW CONCURRENTLY public.department_stats');

module.exports = { singleFlight, lane, lanes, subscribe, publish, disconnect, appendAudit, verifyAudit, archive, refreshStats };
