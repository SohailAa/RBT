const assert = require('node:assert/strict');
const { Client } = require('pg');
const { buildPostgresPoolConfig, listMigrationFiles, createPostgresDatabase } = require('../lib/postgres');
const { applyMigrations, configureRuntimeRole, verifyRuntimeRole } = require('../lib/pg-migrations');

async function main() {
  const ownerUrl = process.env.EBA_TEST_POSTGRES_OWNER_URL;
  const runtimeUrl = process.env.EBA_TEST_POSTGRES_RUNTIME_URL;
  if (!ownerUrl || !runtimeUrl) throw new Error('Supply a disposable database and isolated test roles.');
  const runtimeRole = decodeURIComponent(new URL(runtimeUrl).username);
  const owner = new Client(buildPostgresPoolConfig(ownerUrl));
  const runtime = new Client(buildPostgresPoolConfig(runtimeUrl));
  await owner.connect();
  try {
    const migrations = listMigrationFiles();
    assert.ok(migrations.length > 0);
    const competingOwner = new Client(buildPostgresPoolConfig(ownerUrl));
    await competingOwner.connect();
    try {
      const results = await Promise.all([applyMigrations(owner, migrations), applyMigrations(competingOwner, migrations)]);
      assert.deepEqual(results.map(result => result.newlyApplied).sort(), [0, migrations.length]);
    } finally {
      await competingOwner.end();
    }
    await assert.rejects(() => applyMigrations(owner, [{
      version: 'synthetic_failure',
      sql: 'CREATE TABLE should_rollback (id integer); SELECT definitely_not_a_column FROM should_rollback'
    }]));
    const rollback = await owner.query("SELECT to_regclass('should_rollback') AS rolled_back");
    assert.equal(rollback.rows[0].rolled_back, null);
    await assert.rejects(() => verifyRuntimeRole(owner, migrations), /limited schema/);
    await configureRuntimeRole(owner, runtimeRole);
    await runtime.connect();
    await verifyRuntimeRole(runtime, migrations);
    await assert.rejects(() => verifyRuntimeRole(runtime, [...migrations, { version: 'missing_migration' }]), /migration job/);
    await runtime.query("INSERT INTO audit_logs(ts,action) VALUES('synthetic', 'SMOKE_TEST')");
    for (const sql of [
      'UPDATE audit_logs SET action=\'changed\'',
      'DELETE FROM audit_logs',
      'TRUNCATE audit_logs',
      'ALTER TABLE audit_logs DISABLE TRIGGER trg_audit_logs_immutable',
      'CREATE TABLE should_be_denied (id integer)',
      'DELETE FROM schema_migrations'
    ]) await assert.rejects(() => runtime.query(sql), { code: '42501' });
    const db = createPostgresDatabase(runtimeUrl, { verifySchema: true });
    try {
      assert.equal(db.schemaManagedExternally, true);
      assert.equal(db.prepare("SELECT COUNT(*) c FROM audit_logs WHERE action='SMOKE_TEST'").get().c, 1);
    } finally {
      db.close();
    }
    console.log('PostgreSQL migrations, rollback, startup schema check, and runtime audit grants passed.');
  } finally {
    await Promise.all([runtime.end(), owner.end()]);
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
