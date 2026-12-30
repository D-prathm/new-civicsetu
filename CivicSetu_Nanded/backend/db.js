const path = require('path');
const { Pool } = require('pg');
require('dotenv').config({ path: path.join(__dirname, '.env') });

const connectionString = (process.env.DATABASE_URL || '').trim();

function isDatabaseConfigured() {
  return Boolean(connectionString);
}

if (!connectionString) {
  console.warn('[CivicSetu] WARNING: DATABASE_URL is not set. Copy backend/.env.example to backend/.env and add your Supabase Session Pooler URI.');
} else if (connectionString.includes('[YOUR-PASSWORD]') || /:\[[^\]]+\]@/.test(connectionString)) {
  console.error('[CivicSetu] ERROR: DATABASE_URL still contains square brackets around the password. Remove [ and ] around your password.');
}

const isLocal =
  !connectionString ||
  connectionString.includes('localhost') ||
  connectionString.includes('127.0.0.1');

// 5. TLS to the database. DB_CA_CERT verifies the server; adding a client cert and key makes it mutual TLS.
const pem = name => (process.env[name] || '').replace(/\\n/g, '\n') || undefined;
const ssl = isLocal ? false : pem('DB_CA_CERT')
  ? { rejectUnauthorized: true, ca: pem('DB_CA_CERT'), cert: pem('DB_CLIENT_CERT'), key: pem('DB_CLIENT_KEY') }
  : { rejectUnauthorized: false };
if (ssl && !ssl.rejectUnauthorized) console.warn('[CivicSetu] Database certificate is NOT verified. Set DB_CA_CERT.');

function makePool(max = 10) {
  const p = new Pool({
    connectionString: connectionString || undefined,
    ssl,
    max,
    idleTimeoutMillis: 15000,
    connectionTimeoutMillis: 15000,
    keepAlive: true,
    keepAliveInitialDelayMillis: 10000
  });
  p.on('error', (err) => console.error('[CivicSetu] Unexpected PostgreSQL pool error:', err.message));
  p.on('connect', (client) => {
    client.on('error', (err) => console.error('[CivicSetu] PostgreSQL client error:', err.message));
  });
  return p;
}
const pool = makePool(10);

async function verifyConnection(targetPool = pool) {
  if (!connectionString && targetPool === pool) {
    throw new Error('DATABASE_URL environment variable is not configured.');
  }
  const client = await targetPool.connect();
  try {
    await client.query('SELECT 1 AS ok');
    return true;
  } finally {
    client.release();
  }
}

module.exports = {
  pool,
  makePool,
  verifyConnection,
  isDatabaseConfigured
};
