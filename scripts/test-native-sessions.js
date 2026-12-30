const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createHmac } = require('node:crypto');
const { createNativeSessions } = require('../lib/native-sessions');

function harness() {
  const jti = 'ses_mfa_' + 'a'.repeat(24);
  const base = { jti, user_id: 5, clinic_id: 2, revoked_at: '', last_activity_at: new Date().toISOString(),
    expires_at: new Date(Date.now() + 3600000).toISOString() };
  let session;
  const sessions = createNativeSessions({
    sign: value => createHmac('sha256', 'synthetic-test-key').update(value).digest('hex'),
    idleTimeoutMs: 900000,
    rejectSession: () => { throw new Error('rejected'); },
    get: (sql, value) => {
      const match = sql.includes('WHERE n.access_hash=?') ? session?.access_hash === value : jti === value;
      return match && session ? { ...session, ...base } : undefined;
    },
    run: (sql, ...values) => {
      if (sql.startsWith('INSERT INTO native_sessions')) {
        const [, access_hash, access_expires_at, refresh_hash] = values;
        session = { access_hash, access_expires_at, refresh_hash };
        return { changes: 1 };
      }
      if (sql.startsWith('UPDATE native_sessions') && values[4] === session.refresh_hash) {
        const [access_hash, access_expires_at, refresh_hash] = values;
        session = { access_hash, access_expires_at, refresh_hash };
        return { changes: 1 };
      }
      if (sql.startsWith('UPDATE user_sessions SET revoked_at')) base.revoked_at = values[0];
      if (sql.startsWith('UPDATE user_sessions SET last_activity_at')) base.last_activity_at = values[0];
      return { changes: 0 };
    }
  });
  return { jti, sessions, base, credentials: () => session };
}
const user = row => ({ id: row.user_id });

test('native credentials rotate and replay revokes the device session', () => {
  const { jti, sessions, base, credentials } = harness();
  const first = sessions.issue(jti);
  assert.equal(first.expires_in, 300);
  assert.notEqual(credentials().refresh_hash, first.refresh_token);
  assert.notEqual(credentials().access_hash, first.access_token);
  assert.deepEqual(sessions.authenticate(first.access_token, user).user, { id: 5 });
  const next = sessions.refresh(first.refresh_token, user);
  assert.throws(() => sessions.authenticate(first.access_token, user), /rejected/);
  assert.throws(() => sessions.refresh(first.refresh_token.replace(/.$/, 'x'), user), /rejected/);
  assert.equal(base.revoked_at, '');
  assert.throws(() => sessions.refresh(first.refresh_token, user), /rejected/);
  assert.ok(base.revoked_at);
  assert.throws(() => sessions.authenticate(next.access_token, user), /rejected/);
});

test('device authentication respects idle, expiry, account validation and logout', () => {
  const { jti, sessions, base, credentials } = harness();
  const first = sessions.issue(jti);
  base.last_activity_at = new Date(Date.now() - 901000).toISOString();
  assert.throws(() => sessions.authenticate(first.access_token, user), /rejected/);
  assert.throws(() => sessions.refresh(first.refresh_token, user), /rejected/);
  base.last_activity_at = new Date().toISOString();
  credentials().access_expires_at = Date.now() - 1;
  assert.throws(() => sessions.authenticate(first.access_token, user), /rejected/);
  const next = sessions.refresh(first.refresh_token, user);
  assert.throws(() => sessions.authenticate(next.access_token, () => { throw new Error('disabled'); }), /disabled/);
  sessions.logout(next.refresh_token);
  assert.throws(() => sessions.refresh(next.refresh_token, user), /rejected/);
});
