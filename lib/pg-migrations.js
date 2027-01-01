// The migration job and legacy startup mode use the same serialized runner.
const SCHEMA_LOCK = 284132001;

async function applyMigrations(client, migrations) {
  await client.query('SELECT pg_advisory_lock($1)', [SCHEMA_LOCK]);
  try {
    await client.query('CREATE TABLE IF NOT EXISTS schema_migrations (version TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW())');
    const applied = new Set((await client.query('SELECT version FROM schema_migrations')).rows.map(row => row.version));
    let newlyApplied = 0;
    for (const migration of migrations) {
      if (applied.has(migration.version)) continue;
      await client.query('BEGIN');
      try {
        await client.query(migration.sql);
        await client.query('INSERT INTO schema_migrations(version) VALUES($1)', [migration.version]);
        await client.query('COMMIT');
        newlyApplied++;
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      }
    }
    return { total: migrations.length, newlyApplied };
  } finally {
    await client.query('SELECT pg_advisory_unlock($1)', [SCHEMA_LOCK]);
  }
}

async function verifyRuntimeRole(client, migrations) {
  const { rows } = await client.query('SELECT version FROM schema_migrations');
  const versions = new Set(rows.map(row => row.version));
  if (migrations.some(({ version }) => !versions.has(version))) {
    throw new Error('The deployment migration job must apply all required schema versions before starting the API.');
  }
  const { rows: [privileges] } = await client.query(`
    SELECT has_schema_privilege(current_schema(), 'CREATE') AS schema_create,
           has_table_privilege('audit_logs', 'INSERT') AS audit_insert,
           has_table_privilege('audit_logs', 'SELECT') AS audit_read,
           has_table_privilege('audit_logs', 'UPDATE,DELETE,TRUNCATE,TRIGGER') AS audit_mutation,
           EXISTS (
             SELECT 1 FROM pg_trigger
             WHERE tgrelid = 'audit_logs'::regclass AND tgname = 'trg_audit_logs_immutable' AND tgenabled IN ('O','A')
           ) AS audit_trigger,
           has_table_privilege('schema_migrations', 'INSERT,UPDATE,DELETE,TRUNCATE,TRIGGER') AS migration_mutation
  `);
  if (privileges.schema_create || !privileges.audit_insert || !privileges.audit_read ||
      privileges.audit_mutation || privileges.migration_mutation || !privileges.audit_trigger) {
    throw new Error('PostgreSQL API role must have limited schema and append-only audit permissions.');
  }
}

function quoteIdentifier(value) {
  return '"' + value.replaceAll('"', '""') + '"';
}

async function configureRuntimeRole(client, runtimeRole) {
  const { rows: [owner] } = await client.query('SELECT current_user AS role, current_schema() AS schema');
  if (!runtimeRole || owner.role === runtimeRole) throw new Error('Use a separate runtime role.');
  const role = quoteIdentifier(runtimeRole);
  const schema = quoteIdentifier(owner.schema);
  const qualify = name => schema + '.' + quoteIdentifier(name);
  await client.query('BEGIN');
  try {
    const { rows: tables } = await client.query(
      "SELECT tablename FROM pg_tables WHERE schemaname=current_schema() AND tableowner=current_user"
    );
    const clinicalTables = tables
      .filter(({ tablename }) => !['schema_migrations', 'audit_logs'].includes(tablename))
      .map(({ tablename }) => qualify(tablename)).join(', ');
    if (!clinicalTables) throw new Error('The migration job must own the clinical tables before granting runtime access.');
    const { rows: [hasCloudSqlSuperuser] } = await client.query(
      "SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'cloudsqlsuperuser') AS ok"
    );
    if (hasCloudSqlSuperuser && hasCloudSqlSuperuser.ok) {
      await client.query(`REVOKE cloudsqlsuperuser FROM ${role}`);
    }
    await client.query(`REVOKE CREATE ON SCHEMA ${schema} FROM PUBLIC`);
    await client.query(`REVOKE CREATE ON SCHEMA ${schema} FROM ${role}`);
    await client.query(`GRANT USAGE ON SCHEMA ${schema} TO ${role}`);
    await client.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE ${clinicalTables} TO ${role}`);
    await client.query(`GRANT USAGE ON ALL SEQUENCES IN SCHEMA ${schema} TO ${role}`);
    await client.query(`REVOKE ALL ON TABLE ${qualify('audit_logs')}, ${qualify('schema_migrations')} FROM ${role}`);
    await client.query(`GRANT SELECT, INSERT ON TABLE ${qualify('audit_logs')} TO ${role}`);
    await client.query(`GRANT SELECT ON TABLE ${qualify('schema_migrations')} TO ${role}`);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
}

module.exports = { applyMigrations, verifyRuntimeRole, configureRuntimeRole };
