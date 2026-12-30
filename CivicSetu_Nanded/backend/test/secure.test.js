// Needs DATABASE_URL pointing to a disposable database.
const assert = require('assert'), crypto = require('crypto');
process.env.DATA_KEY = crypto.randomBytes(32).toString('hex'); process.env.AUDIT_KEY = 'test'; process.env.COMPLAINTS_PER_DAY = '2';
const { hashPasscode } = require('../security');
process.env.STAFF_PASSCODES = JSON.stringify({ 'AMC-SO-2001': hashPasscode('SENIOR123456'), 'AMC-FO-1003': hashPasscode('ABCDEF123456') });
const { initDatabase } = require('../initDb'), { pool } = require('../db'), { createApp } = require('../server');
const guard = require('../protect'), run = require('../platform');
(async () => {
  await initDatabase({ closePool: false });
  await initDatabase({ closePool: false }); // migrations must be repeatable
  const app = createApp(pool), s = app.listen(0), root = `http://localhost:${s.address().port}`;
  const call = async (p, tok, body, method) => { const r = await fetch(root + '/api/' + p, { method: method || (body ? 'POST' : 'GET'), headers: { 'content-type': 'application/json', authorization: 'Bearer ' + tok }, body: body && JSON.stringify(body) }); return { s: r.status, ...await r.json().catch(() => ({})) }; };

  // firewall
  assert.strictEqual((await fetch(root + '/.env')).status, 403);
  assert.strictEqual((await fetch(root + '/api/health', { method: 'PATCH' })).status, 405);
  // outbound allow-list
  for (const u of ['http://169.254.169.254/', 'https://127.0.0.1/', 'https://evil.example/']) await assert.rejects(guard.safeFetch(u), /blocked/);
  // one login text
  const bad = await call('auth/login', '', { role: 'officer', staff_id: 'AMC-FO-1003', password: 'x' });
  const wrongRole = await call('auth/login', '', { role: 'senior', staff_id: 'AMC-FO-1003', password: 'ABCDEF123456' });
  assert(bad.s === 401 && wrongRole.s === 401 && bad.error === wrongRole.error);
  // encryption
  const phone = '9876543210';
  assert(guard.enc(phone, true) === guard.enc(phone, true) && guard.enc('a') !== guard.enc('a') && guard.dec(guard.enc(phone, true)) === phone);
  const uid = (await pool.query(`INSERT INTO users(name,role,phone,email,auth_user_id) VALUES('Test Person','citizen',$1,'s@x.in',gen_random_uuid()) RETURNING id`, [guard.enc(phone, true)])).rows[0].id;
  for (const t of ['v2.one', 'v2.two']) await pool.query(`INSERT INTO user_sessions(token,user_id,role,expires_at) VALUES($1,$2,'citizen',NOW()+interval '1 day')`, [t, uid]);
  const officer = (await call('auth/login', '', { role: 'officer', staff_id: 'AMC-FO-1003', password: 'ABCDEF123456' })).token;
  const senior = (await call('auth/login', '', { role: 'senior', staff_id: 'AMC-SO-2001', password: 'SENIOR123456' })).token;
  // live events, signed photos, stored ciphertext
  const stream = await fetch(root + '/api/events', { headers: { authorization: 'Bearer ' + officer } });
  const reader = stream.body.getReader(); await reader.read();
  await call('state', officer); // warm the cache
  const photo = { url: 'data:image/png;base64,iVBORw0KGgo=' };
  const made = await call('complaints', 'v2.one', { summary: 'Pothole one', originalText: 'pothole', department: 'Roads & Infrastructure', ward: 'W1', proofs: [photo] });
  assert.strictEqual(made.s, 201, JSON.stringify(made));
  assert(new TextDecoder().decode((await reader.read()).value).includes('changed'));
  await reader.cancel();
  assert((await call('state', officer)).tickets.some(t => t.id === made.complaintId), 'cache cleared by the write');
  assert((await pool.query('SELECT reporter_phone p FROM tickets WHERE id=$1', [made.complaintId])).rows[0].p.startsWith('enc:v1:'));
  const url = made.ticket.proofs[0].url;
  assert(url.startsWith('/api/photos/'));
  const img = await fetch(root + url);
  assert(img.status === 200 && img.headers.get('content-type') === 'image/png');
  assert.strictEqual((await fetch(root + url.replace(/sig=./, 'sig=~'))).status, 403);
  assert.strictEqual((await fetch(root + url.replace(/exp=\d+/, 'exp=1'))).status, 403);
  assert.strictEqual((await call(`complaints/${made.complaintId}/action`, officer, { action: 'accept' })).s, 200, 'road officer can act');
  // daily limit
  const file = n => call('complaints', 'v2.one', { summary: n, originalText: n, department: 'Roads', ward: 'W1' });
  assert.strictEqual((await file('two')).s, 201);
  assert.strictEqual((await file('three')).s, 429);
  // devices
  const list = (await call('sessions', 'v2.one')).sessions;
  assert(list.length === 2 && list.filter(x => x.current).length === 1);
  assert.strictEqual((await call('sessions/others', 'v2.one', null, 'DELETE')).revoked, 1);
  assert.strictEqual((await call('state', 'v2.two')).s, 401);
  // admin gateway
  process.env.ADMIN_IPS = '10.0.0.1';
  assert.strictEqual((await call('audit/verify', senior)).s, 403);
  delete process.env.ADMIN_IPS;
  assert.strictEqual((await call('audit/verify', officer)).s, 403);
  // archive and statistics
  await pool.query("UPDATE tickets SET status='Verified Fixed', updated_at=NOW()-interval '400 days' WHERE id=$1", [made.complaintId]);
  const jobs = app.locals.jobs(pool); await jobs.archive(); await jobs.stats(); await jobs.escalate();
  assert(!(await call('state', officer)).tickets.some(t => t.id === made.complaintId));
  assert.strictEqual((await call('complaints/' + made.complaintId, officer)).s, 200);
  assert((await call('stats', senior)).departments.length >= 1);
  // job priority
  const order = [], l = run.lane('t', 1);
  await Promise.all([['a', 'normal'], ['b', 'low'], ['c', 'high']].map(([n, p]) => l.run(async () => order.push(n), p)));
  assert.strictEqual(order.join(''), 'acb');
  // no stampede
  let loads = 0; const cache = run.singleFlight(1000, async () => ++loads);
  await Promise.all(Array.from({ length: 20 }, () => cache.get()));
  assert.strictEqual(loads, 1);
  // audit log
  assert((await call('audit/verify', senior)).intact);
  for (const q of ['UPDATE audit_log SET action = $$x$$', 'DELETE FROM audit_log', 'TRUNCATE audit_log']) await assert.rejects(pool.query(q), /append-only/);
  await pool.query('ALTER TABLE audit_log DISABLE TRIGGER trg_audit_rows');
  await pool.query("UPDATE audit_log SET target='forged' WHERE id=2");
  assert.strictEqual((await call('audit/verify', senior)).intact, false);
  console.log('PASS secure + reliable checks'); s.close(); await pool.end(); process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
