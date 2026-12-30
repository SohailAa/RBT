const { randomBytes, createHash, timingSafeEqual } = require('node:crypto');

const ACCESS_TTL_MS = 5 * 60 * 1000;
const tokenHash = token => createHash('sha256').update(token).digest('hex');
const nonce = () => randomBytes(32).toString('base64url');

function createNativeSessions({ get, run, sign, idleTimeoutMs, rejectSession }) {
  function refreshToken(jti) {
    const payload = `${jti}.${nonce()}`;
    return `${payload}.${sign('native-refresh.' + payload)}`;
  }

  function refreshIdentity(token) {
    if (typeof token !== 'string' || token.length > 200) return null;
    const match = /^(ses_mfa_[a-f0-9]{24})\.([\w-]{43})\.([a-f0-9]{64})$/.exec(token);
    if (!match) return null;
    const [, jti, random, sig] = match;
    const expected = sign(`native-refresh.${jti}.${random}`);
    return timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(sig, 'hex')) ? jti : null;
  }

  function mint(jti) {
    const access = nonce();
    const refresh = refreshToken(jti);
    return {
      access_token: access, refresh_token: refresh, expires_in: ACCESS_TTL_MS / 1000
    };
  }

  function revoke(jti) {
    run("UPDATE user_sessions SET revoked_at=? WHERE jti=? AND revoked_at=''", new Date().toISOString(), jti);
  }

  function rowFor(sql, value) {
    return get(`SELECT n.jti, n.access_expires_at, n.refresh_hash,
      s.user_id, s.clinic_id, s.expires_at, s.last_activity_at, s.revoked_at
      FROM native_sessions n JOIN user_sessions s ON s.jti=n.jti WHERE ${sql}=?`, value);
  }

  function usable(row, now) {
    return row && !row.revoked_at && Date.parse(row.expires_at) > now &&
      now - Date.parse(row.last_activity_at) < idleTimeoutMs;
  }

  function touch(jti, now) {
    const last = new Date(now).toISOString();
    run("UPDATE user_sessions SET last_activity_at=? WHERE jti=? AND last_activity_at < ? AND revoked_at=''", last, jti, last);
  }

  return {
    issue(jti) {
      const credentials = mint(jti);
      run('INSERT INTO native_sessions(jti,access_hash,access_expires_at,refresh_hash) VALUES(?,?,?,?)',
        jti, tokenHash(credentials.access_token), Date.now() + ACCESS_TTL_MS, tokenHash(credentials.refresh_token));
      return credentials;
    },
    authenticate(access, validateUser) {
      if (typeof access !== 'string' || !/^[\w-]{43}$/.test(access)) rejectSession();
      const now = Date.now();
      const row = rowFor('n.access_hash', tokenHash(access));
      if (!usable(row, now) || Number(row.access_expires_at) <= now) rejectSession();
      const user = validateUser(row);
      if (now - Date.parse(row.last_activity_at) > 15000) touch(row.jti, now);
      return { jti: row.jti, user };
    },
    refresh(token, validateUser) {
      const jti = refreshIdentity(token);
      if (!jti) rejectSession();
      const row = rowFor('n.jti', jti);
      const now = Date.now();
      if (!usable(row, now)) rejectSession();
      validateUser(row);
      const credentials = mint(jti);
      const rotated = run('UPDATE native_sessions SET access_hash=?, access_expires_at=?, refresh_hash=? WHERE jti=? AND refresh_hash=?',
        tokenHash(credentials.access_token), now + ACCESS_TTL_MS, tokenHash(credentials.refresh_token), jti, tokenHash(token));
      if (rotated.changes !== 1) {
        revoke(jti);
        rejectSession();
      }
      touch(jti, now);
      return credentials;
    },
    logout(token) {
      const jti = refreshIdentity(token);
      if (jti) revoke(jti);
    }
  };
}

module.exports = { createNativeSessions };
