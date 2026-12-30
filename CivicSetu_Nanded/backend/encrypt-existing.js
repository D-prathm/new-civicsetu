// Run once after setting DATA_KEY: node encrypt-existing.js   (back up the database first)
const { pool } = require('./db');
const { enc } = require('./protect');
(async () => {
  if (!/^[a-f0-9]{64}$/i.test(process.env.DATA_KEY || '')) throw new Error('Set DATA_KEY (64 hex characters) first.');
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    for (const [table, column, searchable] of [['users', 'phone', true], ['users', 'address', false], ['tickets', 'reporter_phone', true], ['user_activities', 'phone', true]]) {
      const rows = (await db.query(`SELECT id, ${column} AS v FROM public.${table} WHERE ${column} IS NOT NULL AND ${column} NOT LIKE 'enc:v1:%'`)).rows;
      for (const r of rows) await db.query(`UPDATE public.${table} SET ${column} = $2 WHERE id = $1`, [r.id, enc(r.v, searchable)]);
      console.log(`${table}.${column}: ${rows.length} encrypted`);
    }
    await db.query('COMMIT');
  } catch (e) { await db.query('ROLLBACK'); throw e; }
  finally { db.release(); await pool.end(); }
})().catch(e => { console.error(e.message); process.exit(1); });
