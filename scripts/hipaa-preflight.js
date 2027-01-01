#!/usr/bin/env node
// Effective Behavioral Approach (EBA) — HIPAA Production Pre-Flight Verifier
// Checks environment configuration, PostgreSQL schema/trigger integrity (if DATABASE_URL is set),
// and live HTTPS endpoint guardrails (if --url https://app.yourbrand.com is passed).
// Exits 0 only if all checked safeguards pass; exits 1 with remediation hints otherwise.

const path = require('path');
const MFA = require(path.join(__dirname, '..', 'lib', 'mfa'));
const PG = require(path.join(__dirname, '..', 'lib', 'postgres'));

const args = process.argv.slice(2);
const urlFlagIdx = args.indexOf('--url');
const targetUrl = urlFlagIdx !== -1 && args[urlFlagIdx + 1] ? String(args[urlFlagIdx + 1]).replace(/\/+$/, '') : '';
const forceEnvCheck = args.includes('--check-env');
const allowNonPg = args.includes('--allow-non-pg');
const remoteOnlyMode = Boolean(targetUrl && !forceEnvCheck && process.env.EBA_PRODUCTION_MODE !== '1');

let failures = 0;
let passed = 0;

function check(label, ok, detail = '') {
  if (ok) {
    passed += 1;
    console.log(`PASS  ${label}${detail ? ' — ' + detail : ''}`);
  } else {
    failures += 1;
    console.error(`FAIL  ${label}${detail ? ' — ' + detail : ''}`);
  }
}

async function verifyEnv() {
  if (remoteOnlyMode) {
    console.log('\n=== [1/3] Local Environment & Secret Hygiene (SKIPPED — remote --url mode; server-side env verified via live HTTPS checks; pass --check-env to audit local env) ===');
    return;
  }
  console.log('\n=== [1/3] Environment & Secret Hygiene ===');
  const prod = process.env.EBA_PRODUCTION_MODE === '1';
  check('EBA_PRODUCTION_MODE=1', prod, prod ? 'Production mode enabled' : 'Set EBA_PRODUCTION_MODE=1');

  const dbUrl = String(process.env.DATABASE_URL || '').trim();
  const isPg = /^postgres(?:ql)?:\/\//i.test(dbUrl);
  check('DATABASE_URL (PostgreSQL)', isPg, isPg ? 'PostgreSQL URL configured' : 'Set DATABASE_URL to Google Cloud SQL PostgreSQL');

  const sessSecret = String(process.env.SESSION_SECRET || '').trim();
  check('SESSION_SECRET >= 32 chars', sessSecret.length >= 32, sessSecret.length >= 32 ? `Length ${sessSecret.length}` : 'Generate 32+ byte random secret');

  const mfaKey = String(process.env.EBA_MFA_ENCRYPTION_KEY || '').trim();
  check('EBA_MFA_ENCRYPTION_KEY >= 32 chars', mfaKey.length >= 32, mfaKey.length >= 32 ? `Length ${mfaKey.length}` : 'Set dedicated MFA encryption key in Secret Manager');
  check('EBA_MFA_ENCRYPTION_KEY !== SESSION_SECRET', Boolean(mfaKey && mfaKey !== sessSecret), mfaKey && mfaKey !== sessSecret ? 'Keys are isolated' : 'Use a distinct secret so session rotation does not break 2FA');

  const saEmail = String(process.env.EBA_SUPER_ADMIN_EMAIL || '').trim().toLowerCase();
  check('EBA_SUPER_ADMIN_EMAIL configured', Boolean(saEmail && saEmail.includes('@') && !saEmail.endsWith('@eba.test')), saEmail || 'Set founder work email');

  const saPw = String(process.env.EBA_SUPER_ADMIN_PASSWORD || '').trim();
  const pwCheck = MFA.validatePasswordStrength(saPw, true);
  check('EBA_SUPER_ADMIN_PASSWORD HIPAA strength', pwCheck.ok, pwCheck.ok ? 'Meets 12+ char complexity policy' : pwCheck.error);

  check('EBA_DISABLE_NETWORK_FIREBASE=1', process.env.EBA_DISABLE_NETWORK_FIREBASE === '1', 'Blocks non-BAA Firebase Auth/Firestore network calls');

  const appBase = String(process.env.APP_BASE_URL || targetUrl || '').trim();
  check('APP_BASE_URL uses HTTPS', appBase.startsWith('https://'), appBase || 'Set APP_BASE_URL=https://app.yourbrand.com');
}

async function verifyDatabase() {
  const dbUrl = String(process.env.DATABASE_URL || '').trim();
  if (!/^postgres(?:ql)?:\/\//i.test(dbUrl)) {
    console.log('\n=== [2/3] PostgreSQL Integrity (SKIPPED — DATABASE_URL not set) ===');
    return;
  }
  console.log('\n=== [2/3] PostgreSQL Integrity & Migrations ===');
  let pgMod;
  try {
    pgMod = require('pg');
  } catch (e) {
    check('Optional driver `pg` installed', false, 'Run npm install pg');
    return;
  }
  const poolCfg = PG.buildPostgresPoolConfig(dbUrl);
  const client = new pgMod.Client(poolCfg);
  try {
    await client.connect();
    check('PostgreSQL connection established', true, poolCfg.ssl ? 'TLS enforced' : 'Private socket/local');

    const migRes = await client.query('SELECT version FROM schema_migrations ORDER BY version');
    const versions = new Set((migRes.rows || []).map((r) => r.version));
    const expectedMigrations = PG.listMigrationFiles();
    for (const m of expectedMigrations) {
      check(`Migration ${m.version} applied`, versions.has(m.version), m.filename);
    }

    const trigRes = await client.query("SELECT trigger_name FROM information_schema.triggers WHERE event_object_table = 'audit_logs' AND trigger_name = 'trg_audit_logs_immutable'");
    check('Immutable audit_logs trigger active', (trigRes.rows || []).length > 0, 'Prevents UPDATE/DELETE on audit_logs');

    const demoUsers = await client.query("SELECT COUNT(*)::int AS c FROM users WHERE LOWER(email) LIKE '%@eba.test'");
    const demoCnt = demoUsers.rows && demoUsers.rows[0] ? Number(demoUsers.rows[0].c) : 0;
    check('Zero synthetic @eba.test accounts', demoCnt === 0, `Found ${demoCnt}`);
  } catch (err) {
    check('PostgreSQL live audit', false, err && err.message ? err.message : 'Connection failed');
  } finally {
    try { await client.end(); } catch (e) {}
  }
}

async function verifyLiveUrl() {
  if (!targetUrl) {
    console.log('\n=== [3/3] Live HTTPS Endpoint Verification (SKIPPED — pass --url https://...) ===');
    return;
  }
  console.log(`\n=== [3/3] Live HTTPS Endpoint Verification (${targetUrl}) ===`);
  check('Target URL uses HTTPS', targetUrl.startsWith('https://'), targetUrl);

  try {
    const hRes = await fetch(`${targetUrl}/api/health`);
    const hJson = await hRes.json().catch(() => ({}));
    check('GET /api/health returns 200 ok', hRes.ok && hJson.ok === true);
    check('Health confirms productionMode=true', hJson.productionMode === true);
    check('Health confirms clientVaultDisabled=true', Boolean(hJson.hipaa && hJson.hipaa.clientVaultDisabled));
    check('Health confirms strongPasswordPolicy=true', Boolean(hJson.hipaa && hJson.hipaa.strongPasswordPolicy));
    check('Health confirms HIPAA idle timeout <= 15 min', Boolean(hJson.hipaa && Number(hJson.hipaa.idleTimeoutMinutes) > 0 && Number(hJson.hipaa.idleTimeoutMinutes) <= 15), hJson.hipaa ? `${hJson.hipaa.idleTimeoutMinutes} min` : '');
    if (!allowNonPg) {
      check('Health confirms PostgreSQL immutable audit logs active', Boolean(hJson.hipaa && hJson.hipaa.auditLogImmutable), 'Requires PostgreSQL DATABASE_URL');
    }
    check('HSTS header present', Boolean(hRes.headers.get('strict-transport-security')));
    check('CSP header present', Boolean(hRes.headers.get('content-security-policy')));
    check('Referrer-Policy header present', Boolean(hRes.headers.get('referrer-policy')));
    check('X-Frame-Options: DENY', String(hRes.headers.get('x-frame-options') || '').toUpperCase() === 'DENY');
    check('X-Content-Type-Options: nosniff', String(hRes.headers.get('x-content-type-options') || '').toLowerCase() === 'nosniff');

    const cfgRes = await fetch(`${targetUrl}/api/config/public`);
    const cfgJson = await cfgRes.json().catch(() => ({}));
    check('GET /api/config/public hides demo vault', cfgRes.ok && cfgJson.productionMode === true && cfgJson.allowClientVault === false && cfgJson.demoMode === false);

    const demoLogin = await fetch(`${targetUrl}/api/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'owner@eba.test', password: 'password' })
    });
    check('Demo login owner@eba.test blocked (401)', demoLogin.status === 401, `HTTP ${demoLogin.status}`);

    const pubReg = await fetch(`${targetUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Test', email: 'probe@example.com', password: 'StrongPassword!123', role: 'BCBA' })
    });
    check('Public self-registration blocked (403)', pubReg.status === 403, `HTTP ${pubReg.status}`);

    const fbAuth = await fetch(`${targetUrl}/api/auth/firebase`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ idToken: 'fake' })
    });
    check('Firebase token exchange blocked (403)', fbAuth.status === 403, `HTTP ${fbAuth.status}`);

    const reindex = await fetch(`${targetUrl}/api/clients/reindex`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    check('Unauthenticated /api/clients/reindex blocked (401/403)', reindex.status === 401 || reindex.status === 403, `HTTP ${reindex.status}`);

    const rootRes = await fetch(`${targetUrl}/`);
    const rootHtml = await rootRes.text().catch(() => '');
    const rootCsp = String(rootRes.headers.get('content-security-policy') || '');
    check('Root HTML has zero third-party Google Fonts links', !/fonts\.googleapis\.com|fonts\.gstatic\.com/i.test(rootHtml));
    check('Production CSP blocks external font/Firebase hosts', !/fonts\.googleapis\.com|fonts\.gstatic\.com|firestore\.googleapis\.com|identitytoolkit\.googleapis\.com/i.test(rootCsp));

    const storyLink = await fetch(`${targetUrl}/s/probe-token`);
    check('Legacy public story link /s/* disabled (410)', storyLink.status === 410, `HTTP ${storyLink.status}`);
  } catch (err) {
    check('Live HTTPS checks', false, err && err.message ? err.message : 'Request failed');
  }
}

(async () => {
  console.log('EBA HIPAA Production Pre-Flight Verifier');
  await verifyEnv();
  await verifyDatabase();
  await verifyLiveUrl();
  console.log(`\nSummary: ${passed} passed, ${failures} failed.`);
  if (failures > 0) {
    console.error('NOT READY FOR REAL PATIENT PHI — resolve every FAIL item above before onboarding real clients.');
    process.exit(1);
  }
  console.log('PRE-FLIGHT PASSED — technical safeguards verified.');
})();
