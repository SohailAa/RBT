const assert = require('node:assert/strict');
const http = require('node:http');
const { randomUUID } = require('node:crypto');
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
  async function api(method, path, { body, cookie, token, key, status = 200 } = {}) {
    const response = await fetch(base + path, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(cookie ? { cookie } : {}),
        ...(token ? { Authorization: 'Bearer ' + token } : {}),
        ...(key ? { 'Idempotency-Key': key } : {})
      },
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
      return post('/api/invites/accept', { token: invite.json.token, password });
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

    if (process.env.EBA_ENABLE_NATIVE === '1') {
      const email = 'synthetic-rbt@eba.test';
      const invited = await invite('RBT', email);
      const signedIn = await enroll(invited.cookie);
      const identity = (await get('/api/v1/me', signedIn.cookie)).json;
      const clientId = created.json.id;
      await pool.query('INSERT INTO assignments(client_id,user_id) VALUES($1,$2)', [clientId, identity.id]);
      const goal = (await pool.query('INSERT INTO goals(client_id,title) VALUES($1,$2) RETURNING id', [clientId, 'Synthetic trial target'])).rows[0];
      const day = new Date().toISOString().slice(0, 10);
      const appointment = (await pool.query('INSERT INTO appointments(client_id,user_id,start,"end") VALUES($1,$2,$3,$4) RETURNING id',
        [clientId, identity.id, day + 'T13:00', day + 'T14:00'])).rows[0];
      const native = await post('/api/v1/native/login', { email, password });
      assert.equal(native.cookie, '');
      assert.equal(native.json.mfa_required, true);
      await post('/api/auth/mfa/verify', { mfa_challenge: native.json.mfa_challenge, code: signedIn.recovery[0] }, null, 401);
      const verified = await post('/api/v1/native/mfa', { mfa_challenge: native.json.mfa_challenge, code: signedIn.recovery[0] });
      assert.equal(verified.cookie, '');
      const token = verified.json.access_token;
      const readField = (path, status) => api('GET', path, { token, status });
      assert.equal((await readField('/api/v1/me')).json.id, identity.id);
      assert.equal((await readField('/api/v1/clients')).json.items.length, 1);
      const schedule = (await readField('/api/v1/appointments?start=' + day + '&end=' + day)).json.items;
      assert.ok(schedule.some(item => item.id === Number(appointment.id)));
      await readField('/api/clients', 401);
      const mutate = (path, body, key = randomUUID(), status = 200) => api('POST', path, { body, token, key, status });
      const started = await mutate('/api/v1/appointments/' + appointment.id + '/start', {});
      const sid = started.json.session_id;
      const sessionPath = '/api/v1/sessions/' + sid;
      assert.ok((await readField('/api/v1/sessions/active')).json.items.some(item => item.id === sid));
      assert.equal((await readField(sessionPath)).json.client.id, clientId);
      const requestKey = randomUUID();
      const trialBody = { goal_id: Number(goal.id), level: 'I' };
      const [firstTrial, sameTrial] = await Promise.all([
        mutate(sessionPath + '/trials', trialBody, requestKey),
        mutate(sessionPath + '/trials', trialBody, requestKey)
      ]);
      assert.equal(firstTrial.json.id, sameTrial.json.id);
      await mutate(sessionPath + '/trials', { ...trialBody, level: 'V' }, requestKey, 409);
      await mutate(sessionPath + '/undo', { target_table: 'trials', target_id: firstTrial.json.id });
      await mutate(sessionPath + '/pause', { action: 'start' });
      assert.equal((await readField(sessionPath)).json.paused, true);
      await mutate(sessionPath + '/pause', { action: 'end' });
      const abcKey = randomUUID();
      const abcBody = { antecedent: 'Synthetic cue', behavior: 'Synthetic observation', consequence: 'Synthetic response', perceived_function: 'Escape' };
      const abc = await mutate(sessionPath + '/abc', abcBody, abcKey);
      await mutate(sessionPath + '/end', {});
      assert.ok((await readField(sessionPath)).json.end);
      assert.deepEqual((await readField('/api/v1/sessions/active')).json.items, []);
      assert.equal((await mutate(sessionPath + '/abc', abcBody, abcKey)).json.id, abc.json.id);
      await mutate(sessionPath + '/abc', abcBody, randomUUID(), 409);
      const originalRefresh = verified.json.refresh_token;
      const refreshed = await post('/api/v1/native/refresh', { refresh_token: originalRefresh });
      await readField('/api/v1/me', 401);
      await post('/api/v1/native/refresh', { refresh_token: originalRefresh }, null, 401);
      await api('GET', '/api/v1/me', { token: refreshed.json.access_token, status: 401 });
      console.log('Native MFA, device token replay, field workflow, and retry tests passed.');
    }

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
