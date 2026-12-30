// HIPAA Production PostgreSQL Adapter & SQLite-to-PostgreSQL SQL Translator
// Activates automatically when process.env.DATABASE_URL is set (e.g., Google Cloud SQL for PostgreSQL).
// Supports:
//  - Parameterized SQL translation (? -> $1, $2, ..., quoting reserved identifier "end", auto RETURNING id)
//  - Automatic versioned SQL migration runner (migrations/*.sql tracked in schema_migrations)
//  - TLS enforcement for remote TCP connections & native Unix socket support (/cloudsql/...)
//  - Drop-in synchronous prepare(sql).get/all/run API via dedicated Worker Thread pg.Pool

const fs = require('fs');
const path = require('path');
const { Worker, MessageChannel, receiveMessageOnPort } = require('worker_threads');

const TABLES_WITHOUT_SERIAL_ID = new Set(['assignments', 'user_sessions', 'schema_migrations', 'password_reset_tokens', 'mfa_consumed_challenges', 'rate_limits', 'native_sessions', 'field_mutations']);

function quoteReservedColumnEnd(sql) {
  // PostgreSQL reserves the keyword `end`; safely quote `end` when used as a column name in appointments/sessions
  return sql
    .replace(/\b(s|a|ap)\.end\b/gi, '$1."end"')
    .replace(/(\b(?:SELECT|SET|,|\()\s*)end(\s*(?:=|,|\)|\bFROM\b|\bIS\b))/gi, '$1"end"$2')
    .replace(/\bWHERE\s+end\b/gi, 'WHERE "end"');
}

function translateSqliteToPostgres(sql, { mode = 'query' } = {}) {
  const raw = String(sql || '').trim();
  if (!raw) return { skip: true, sql: '' };
  if (/^PRAGMA\b/i.test(raw)) return { skip: true, sql: '' };

  // Convert SQLite `?` bind placeholders to PostgreSQL `$1, $2, ...` while ignoring single-quoted string literals
  let paramIdx = 0;
  let inSingleQuote = false;
  let out = '';
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === "'") {
      out += ch;
      if (inSingleQuote && raw[i + 1] === "'") {
        out += raw[++i];
      } else {
        inSingleQuote = !inSingleQuote;
      }
    } else if (ch === '?' && !inSingleQuote) {
      paramIdx += 1;
      out += `$${paramIdx}`;
    } else {
      out += ch;
    }
  }

  out = quoteReservedColumnEnd(out);

  // Convert SQLite ALTER TABLE ADD COLUMN to idempotent Postgres ADD COLUMN IF NOT EXISTS
  if (/^ALTER\s+TABLE\s+\w+\s+ADD\s+COLUMN\s+/i.test(out) && !/IF\s+NOT\s+EXISTS/i.test(out)) {
    out = out.replace(/ADD\s+COLUMN\s+/i, 'ADD COLUMN IF NOT EXISTS ');
  }

  // Append RETURNING id for INSERTs into tables that have a BIGSERIAL id column
  if (mode === 'run' && /^INSERT\s+INTO\s+(\w+)/i.test(out) && !/\bRETURNING\b/i.test(out)) {
    const m = /^INSERT\s+INTO\s+(\w+)/i.exec(out);
    const tbl = m ? m[1].toLowerCase() : '';
    if (tbl && !TABLES_WITHOUT_SERIAL_ID.has(tbl)) {
      out = out.replace(/;?\s*$/, ' RETURNING id');
    }
  }

  return { skip: false, sql: out, paramCount: paramIdx };
}

function buildPostgresPoolConfig(databaseUrl) {
  const urlStr = String(databaseUrl || '').trim();
  const isCloudSqlSocket = urlStr.includes('/cloudsql/') || urlStr.includes('host=/');
  const isLocal = /@(localhost|127\.0\.0\.1)(:|\/)/i.test(urlStr);
  const disableSsl = process.env.PGSSLMODE === 'disable' || isCloudSqlSocket || isLocal;
  const rejectUnauth = process.env.PGSSL_REJECT_UNAUTHORIZED !== '0';

  return {
    connectionString: urlStr,
    max: Math.max(2, Number(process.env.PG_POOL_MAX) || 10),
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 8000,
    ssl: disableSsl ? false : { rejectUnauthorized: rejectUnauth }
  };
}

function listMigrationFiles(migrationsDir = path.join(__dirname, '..', 'migrations')) {
  if (!fs.existsSync(migrationsDir)) return [];
  return fs.readdirSync(migrationsDir)
    .filter((f) => /^\d+_.*\.sql$/i.test(f))
    .sort()
    .map((filename) => ({
      version: filename.replace(/\.sql$/i, ''),
      filename,
      fullPath: path.join(migrationsDir, filename),
      sql: fs.readFileSync(path.join(migrationsDir, filename), 'utf8')
    }));
}

function createPostgresDatabase(databaseUrl, { migrationsDir, verifySchema = false } = {}) {
  const poolConfig = buildPostgresPoolConfig(databaseUrl);
  require.resolve('pg');
  const signalBuffer = new SharedArrayBuffer(4);
  const signal = new Int32Array(signalBuffer);
  const { port1: mainPort, port2: replyPort } = new MessageChannel();

  const worker = new Worker(path.join(__dirname, 'pg-worker.js'), {
    workerData: { poolConfig, signalBuffer, replyPort },
    transferList: [replyPort]
  });
  worker.unref();

  let nextReqId = 1;
  function callWorker(cmd, sql = '', params = []) {
    const reqId = nextReqId++;
    const deadline = Date.now() + 15000;
    Atomics.store(signal, 0, 0);
    worker.postMessage({ reqId, cmd, sql, params });
    while (true) {
      let envelope = receiveMessageOnPort(mainPort);
      while (envelope && envelope.message) {
        if (envelope.message.reqId === reqId) {
          const payload = envelope.message;
          if (!payload.ok) {
            const e = new Error((payload && payload.error) || 'PostgreSQL error');
            if (payload && payload.code) e.pgCode = payload.code;
            throw e;
          }
          return payload.result;
        }
        // Discard stale reply from an earlier timed-out query
        envelope = receiveMessageOnPort(mainPort);
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error(`PostgreSQL query timed out (${cmd})`);
      }
      Atomics.store(signal, 0, 0);
      const waitStatus = Atomics.wait(signal, 0, 0, remaining);
      if (waitStatus === 'timed-out') {
        // Check once more in case the message landed right before timeout
        envelope = receiveMessageOnPort(mainPort);
        if (envelope && envelope.message && envelope.message.reqId === reqId) {
          const payload = envelope.message;
          if (!payload.ok) {
            const e = new Error((payload && payload.error) || 'PostgreSQL error');
            if (payload && payload.code) e.pgCode = payload.code;
            throw e;
          }
          return payload.result;
        }
        throw new Error(`PostgreSQL query timed out (${cmd})`);
      }
    }
  }

  const adapter = {
    engine: 'postgres',
    isPersistent: true,
    schemaManagedExternally: verifySchema,
    exec(sql) {
      const tr = translateSqliteToPostgres(sql, { mode: 'exec' });
      if (tr.skip) return this;
      // Skip bulk SQLite CREATE TABLE script from server.js once versioned Postgres migrations ran
      if (adapter._migrated && /^\s*CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS/i.test(tr.sql) && tr.sql.includes('INTEGER PRIMARY KEY')) {
        return this;
      }
      callWorker('exec', tr.sql);
      return this;
    },
    prepare(sql) {
      return {
        all: (...params) => {
          const tr = translateSqliteToPostgres(sql, { mode: 'query' });
          if (tr.skip) return [];
          return callWorker('all', tr.sql, params);
        },
        get: (...params) => {
          const tr = translateSqliteToPostgres(sql, { mode: 'query' });
          if (tr.skip) return undefined;
          return callWorker('get', tr.sql, params);
        },
        run: (...params) => {
          const tr = translateSqliteToPostgres(sql, { mode: 'run' });
          if (tr.skip) return { lastInsertRowid: 0, changes: 0 };
          return callWorker('run', tr.sql, params);
        }
      };
    },
    transaction(work) {
      callWorker('begin');
      try {
        const result = work();
        if (result && typeof result.then === 'function') throw new Error('PostgreSQL bridge transactions must be synchronous.');
        callWorker('commit');
        return result;
      } catch (error) {
        try { callWorker('rollback'); } catch {}
        throw error;
      }
    },
    runMigrations() {
      const result = callWorker('migrate', '', listMigrationFiles(migrationsDir));
      adapter._migrated = true;
      return result;
    },
    healthCheck() {
      return callWorker('health');
    },
    close() {
      try { callWorker('close'); } catch (e) {}
      try { worker.terminate(); } catch (e) {}
    }
  };

  try {
    if (verifySchema) {
      callWorker('verify-schema', '', listMigrationFiles(migrationsDir).map(({ version }) => ({ version })));
    } else {
      adapter.runMigrations();
    }
    adapter.healthCheck();
  } catch (error) {
    mainPort.close();
    worker.terminate();
    throw error;
  }
  return adapter;
}

module.exports = {
  translateSqliteToPostgres,
  buildPostgresPoolConfig,
  listMigrationFiles,
  createPostgresDatabase
};
