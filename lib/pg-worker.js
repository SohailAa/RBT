// PostgreSQL Worker Thread Pool for drop-in synchronous DB bridge (Node.js 24 worker_threads + pg.Pool)
// Used ONLY when DATABASE_URL is configured (e.g., Google Cloud Run + Cloud SQL PostgreSQL).

const { parentPort, workerData } = require('worker_threads');
const { applyMigrations, verifyRuntimeRole } = require('./pg-migrations');

let Pool;
try {
  ({ Pool } = require('pg'));
} catch (err) {
  parentPort.on('message', () => {
    Atomics.store(new Int32Array(workerData.signalBuffer), 0, 1);
    Atomics.notify(new Int32Array(workerData.signalBuffer), 0, 1);
  });
  throw new Error('PostgreSQL driver "pg" is not installed. Run `npm install pg` before starting with DATABASE_URL.');
}

const signal = new Int32Array(workerData.signalBuffer);
const replyPort = workerData.replyPort;
const pool = new Pool(workerData.poolConfig);
let transactionClient = null;

const BIGINT_INT_KEYS = new Set(['id', 'c', 'x', 'mfa_last_step', 'mfa_enabled', 'require_mfa', 'phi_access', 'units', 'used', 'authorized']);
function normalizeRow(row) {
  if (!row || typeof row !== 'object') return row;
  const out = {};
  for (const [k, v] of Object.entries(row)) {
    // PostgreSQL returns BIGINT/COUNT(*) as string by default; coerce safe numeric IDs and counts for parity
    const isNumericEpoch = (k === 'expires_at' || k === 'updated_at') && typeof v === 'string' && /^\d+$/.test(v);
    if (typeof v === 'string' && /^-?\d+$/.test(v) && (BIGINT_INT_KEYS.has(k) || k.endsWith('_id') || k.endsWith('_count') || isNumericEpoch)) {
      const n = Number(v);
      out[k] = Number.isSafeInteger(n) ? n : v;
    } else {
      out[k] = v;
    }
  }
  return out;
}

parentPort.on('message', async (msg) => {
  const reqId = msg && msg.reqId;
  try {
    const connection = transactionClient || pool;
    if (msg.cmd === 'begin') {
      if (transactionClient) throw new Error('A transaction is already active.');
      const client = await pool.connect();
      try {
        await client.query("BEGIN; SET LOCAL statement_timeout = '10s'; SET LOCAL idle_in_transaction_session_timeout = '15s'");
        transactionClient = client;
      } catch (error) {
        client.release(error);
        throw error;
      }
      replyPort.postMessage({ reqId, ok: true });
    } else if (msg.cmd === 'commit' || msg.cmd === 'rollback') {
      if (!transactionClient) throw new Error('No transaction is active.');
      const client = transactionClient;
      transactionClient = null;
      try {
        const result = await client.query(msg.cmd === 'commit' ? 'COMMIT' : 'ROLLBACK');
        if (msg.cmd === 'commit' && result.command !== 'COMMIT') throw new Error('The transaction did not commit.');
      } catch (error) {
        client.release(error);
        throw error;
      }
      client.release();
      replyPort.postMessage({ reqId, ok: true });
    } else if (msg.cmd === 'exec') {
      await connection.query(msg.sql);
      replyPort.postMessage({ reqId, ok: true, result: true });
    } else if (msg.cmd === 'all') {
      const res = await connection.query(msg.sql, msg.params || []);
      replyPort.postMessage({ reqId, ok: true, result: (res.rows || []).map(normalizeRow) });
    } else if (msg.cmd === 'get') {
      const res = await connection.query(msg.sql, msg.params || []);
      replyPort.postMessage({ reqId, ok: true, result: res.rows && res.rows[0] ? normalizeRow(res.rows[0]) : undefined });
    } else if (msg.cmd === 'run') {
      const res = await connection.query(msg.sql, msg.params || []);
      const insertedId = res.rows && res.rows[0] && res.rows[0].id !== undefined ? Number(res.rows[0].id) : 0;
      replyPort.postMessage({ reqId, ok: true, result: { lastInsertRowid: insertedId, changes: res.rowCount || 0 } });
    } else if (msg.cmd === 'migrate' || msg.cmd === 'verify-schema') {
      const client = await pool.connect();
      try {
        const result = msg.cmd === 'migrate'
          ? await applyMigrations(client, msg.params)
          : await verifyRuntimeRole(client, msg.params);
        replyPort.postMessage({ reqId, ok: true, result });
      } finally {
        client.release();
      }
    } else if (msg.cmd === 'health') {
      const res = await pool.query('SELECT NOW() AS server_time, current_database() AS db_name');
      replyPort.postMessage({ reqId, ok: true, result: res.rows && res.rows[0] ? res.rows[0] : { ok: true } });
    } else if (msg.cmd === 'close') {
      await pool.end();
      replyPort.postMessage({ reqId, ok: true, result: true });
    } else {
      replyPort.postMessage({ reqId, ok: false, error: `Unknown worker command: ${msg.cmd}` });
    }
  } catch (err) {
    replyPort.postMessage({
      reqId,
      ok: false,
      error: err && err.message ? err.message : 'PostgreSQL query failed',
      code: err && err.code ? err.code : ''
    });
  } finally {
    Atomics.store(signal, 0, 1);
    Atomics.notify(signal, 0, 1);
  }
});
