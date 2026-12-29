const assert = require('node:assert/strict');
const http = require('node:http');
const { Pool } = require('pg');
const { generateTotp } = require('../lib/mfa');

async function main() {
  assert.equal(process.env.EBA_PRODUCTION_MODE, '1');
  assert.ok(process.env.DATABASE_URL, 'Use a disposable PostgreSQL database with synthetic data.');
  const database = new URL(process.env.DATABASE_URL);
  assert.ok(
    database.protocol === 'postgresql:' && database.hostname === '127.0.0.1' &&
    database.pathname === '/eba_test' && !database.search && !database.hash,
    'The production smoke test requires the disposable local eba_test database.'
  );
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  const server = http.createServer(require('../server'));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const password = 'Synthetic!Clinic2026';
  async function api(method, path, { body, cookie, status = 200 } = {}) {
    const response = await fetch(base + path, {
      method,
      headers: { 'Content-Type': 'application/json', ...(cookie ? { cookie } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    const json = await response.json();
    assert.equal(response.status, status, `${method} ${path.replace(/inv_[a-z0-9]+/g, ':token')}: ${json.error || response.status}`);
    return { json, cookie: (response.headers.get('set-cookie') || '').split(';')[0] };
  }
  const post = (path, body, cookie, status) => api('POST', path, { body, cookie, status });
  const get = (path, cookie, status) => api('GET', path, { cookie, status });

  async function enroll(cookie) {
    assert.equal((await get('/api/me', cookie)).json.mfa_enrollment_required, true);
    await get('/api/clients', cookie, 403);
    const setup = await post('/api/auth/mfa/setup', {}, cookie);
    const code = generateTotp(setup.json.secret);
    const enabled = await post('/api/auth/mfa/enable', { code }, cookie);
    assert.equal(enabled.json.recoveryCodes.length, 8);
    assert.ok(enabled.cookie);
    await get('/api/me', cookie, 401);
    return { cookie: enabled.cookie, code, recovery: enabled.json.recoveryCodes };
  }

  try {
    const health = (await get('/api/health')).json;
    assert.ok(health.ok && health.productionMode && health.hipaa.clientVaultDisabled);
    assert.equal(health.database, undefined);
    await post('/api/login', { email: 'owner@eba.test', password: 'password' }, null, 401);
    await post('/api/auth/register', { email: 'uninvited@eba.test', password }, null, 403);
    await post('/api/auth/firebase', { idToken: 'fake' }, null, 403);

    const loginBody = {
      email: process.env.EBA_SUPER_ADMIN_EMAIL,
      password: process.env.EBA_SUPER_ADMIN_PASSWORD
    };
    const enrollment = await post('/api/login', loginBody);
    assert.equal(enrollment.json.mfa_enrollment_required, true);
    assert.equal((await get('/api/health', enrollment.cookie)).json.dbEngine, undefined);
    const admin = await enroll(enrollment.cookie);
    assert.equal((await get('/api/health', admin.cookie)).json.dbEngine, 'postgres');
    await post('/api/clients/reindex', {}, admin.cookie, 403);
    await post('/api/auth/mfa/disable', {}, admin.cookie, 403);
    await post('/api/auth/mfa/setup', {}, admin.cookie, 409);

    const challenge = await post('/api/login', loginBody);
    assert.equal(challenge.cookie, '');
    const verify = (attempt, code, status) => post('/api/auth/mfa/verify', {
      mfa_challenge: attempt.json.mfa_challenge, code
    }, null, status);
    await verify(challenge, admin.code, 401);
    await verify(challenge, admin.recovery[0]);
    await verify(challenge, admin.recovery[1], 401);
    const nextChallenge = await post('/api/login', loginBody);
    await verify(nextChallenge, admin.recovery[0], 401);
    await verify(nextChallenge, admin.recovery[1]);

    const clinic = (await pool.query("INSERT INTO clinics(name,baa_status) VALUES ('Synthetic Clinic','executed') RETURNING id")).rows[0].id;
    async function invite(role, email) {
      const invite = await post('/api/invites', { role, email, name: role, clinic_id: clinic }, admin.cookie);
      return post(`/api/invites/${invite.json.token}/accept`, { password });
    }

    const clinician = await invite('BCBA', 'synthetic-bcba@eba.test');
    const bcba = await enroll(clinician.cookie);
    const caregiver = await invite('PARENT', 'synthetic-caregiver@eba.test');
    const otherCaregiver = await invite('PARENT', 'synthetic-other-caregiver@eba.test');
    const created = await post('/api/clients', { name: 'Synthetic Learner' }, bcba.cookie);
    const clientPath = `/api/clients/${created.json.id}`;
    const draft = await post(`${clientPath}/stories/generate`, { situation: 'Taking turns' }, bcba.cookie);
    const storyPath = `/api/stories/${draft.json.id}`;
    await post(`${storyPath}/share`, {}, bcba.cookie, 400);
    await post(`${storyPath}/approve`, {}, bcba.cookie);
    await post(`${storyPath}/share`, {}, bcba.cookie, 409);
    await get(clientPath, caregiver.cookie, 403);
    await get('/s/synthetic-old-link?pin=1234', null, 410);
    await post('/s/synthetic-old-link/read-log', {}, null, 410);

    const link = (body, status) => api('PUT', `${clientPath}/caregiver`, { body, cookie: bcba.cookie, status });
    await link({ email: 'synthetic-caregiver@eba.test' }, 400);
    await link({ email: 'synthetic-caregiver@eba.test', authority_verified: true });
    const share = await post(`${storyPath}/share`, {}, bcba.cookie);
    assert.equal(share.json.portal, true);
    assert.equal(share.json.url, undefined);
    assert.equal((await get(clientPath, caregiver.cookie)).json.stories.length, 1);
    await get(clientPath, otherCaregiver.cookie, 403);
    await get(`${clientPath}/abc`, caregiver.cookie, 403);
    await post(`${storyPath}/read-log`, {}, caregiver.cookie);
    await post(`${storyPath}/revoke-share`, {}, bcba.cookie);
    assert.deepEqual((await get(clientPath, caregiver.cookie)).json.stories, []);
    await post(`${storyPath}/read-log`, {}, caregiver.cookie, 403);
    await post(`${storyPath}/share`, {}, bcba.cookie);
    await link({ revoke: true });
    await get(clientPath, caregiver.cookie, 403);
    await link({ email: 'synthetic-other-caregiver@eba.test', authority_verified: true });
    assert.deepEqual((await get(clientPath, otherCaregiver.cookie)).json.stories, []);
    await post(`${storyPath}/share`, {}, bcba.cookie);
    await pool.query('UPDATE stories SET expires_at=$1 WHERE id=$2', ['2000-01-01T00:00:00.000Z', draft.json.id]);
    assert.deepEqual((await get(clientPath, otherCaregiver.cookie)).json.stories, []);

    await get('/api/notes', bcba.cookie);
    const audit = await pool.query("SELECT action, details FROM audit_logs WHERE clinic_id=$1", [clinic]);
    assert.ok(audit.rows.some((entry) => entry.action === 'PHI_READ' && entry.details.startsWith('GET /api/notes ')));
    assert.ok(audit.rows.some((entry) => entry.action === 'API_WRITE_ATTEMPT'));
    assert.ok(audit.rows.some((entry) => entry.action === 'GRANT_CAREGIVER_ACCESS'));
    assert.ok(audit.rows.every((entry) => !entry.details.includes('Synthetic Learner')));

    await pool.query('ALTER TABLE audit_logs RENAME TO test_unavailable_audit_logs');
    try {
      await get('/api/health', null, 503);
      await get('/api/notes', bcba.cookie, 503);
      await post('/api/clients', { name: 'Blocked Synthetic Write' }, bcba.cookie, 503);
      const blocked = await pool.query("SELECT id FROM clients WHERE name='Blocked Synthetic Write'");
      assert.equal(blocked.rowCount, 0);
    } finally {
      await pool.query('ALTER TABLE test_unavailable_audit_logs RENAME TO audit_logs');
    }
    console.log('Production PostgreSQL MFA, caregiver access, audit coverage, and audit outage checks passed.');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await pool.end();
  }
}

main().then(() => process.exit(0), (error) => {
  console.error(error);
  process.exit(1);
});
