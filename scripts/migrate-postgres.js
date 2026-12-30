const { Client } = require('pg');
const { buildPostgresPoolConfig, listMigrationFiles } = require('../lib/postgres');
const { applyMigrations, configureRuntimeRole } = require('../lib/pg-migrations');

async function main() {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('The migration job requires DATABASE_URL.');
  const client = new Client(buildPostgresPoolConfig(url));
  try {
    await client.connect();
    const { total, newlyApplied } = await applyMigrations(client, listMigrationFiles());
    if (process.env.EBA_POSTGRES_RUNTIME_ROLE) {
      await configureRuntimeRole(client, process.env.EBA_POSTGRES_RUNTIME_ROLE);
    }
    console.log(`PostgreSQL schema ready. Applied ${newlyApplied} of ${total} migrations.`);
  } finally {
    await client.end();
  }
}

main().catch(error => {
  console.error('PostgreSQL migration failed.', error.code ? `SQLSTATE ${error.code}` : '');
  process.exitCode = 1;
});
