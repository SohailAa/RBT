// Zero-Dependency RFC 6238 TOTP (2FA / MFA) + Recovery Codes + HIPAA Password Strength Engine
// Uses Node.js 24 built-in crypto only (compatible with Google Authenticator, Authy, 1Password, Microsoft Authenticator).

const crypto = require('crypto');

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function base32Encode(buf) {
  let bits = 0;
  let value = 0;
  let output = '';
  for (let i = 0; i < buf.length; i++) {
    value = (value << 8) | buf[i];
    bits += 8;
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }
  return output;
}

function base32Decode(str) {
  const clean = String(str || '').toUpperCase().replace(/[^A-Z2-7]/g, '');
  let bits = 0;
  let value = 0;
  const out = [];
  for (let i = 0; i < clean.length; i++) {
    const idx = BASE32_ALPHABET.indexOf(clean[i]);
    if (idx === -1) continue;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

function generateMfaSecret(numBytes = 20) {
  return base32Encode(crypto.randomBytes(numBytes));
}

function generateTotp(secretBase32, timestampMs = Date.now(), stepSec = 30, digits = 6) {
  const key = base32Decode(secretBase32);
  if (!key.length) return '';
  const counter = Math.floor(timestampMs / 1000 / stepSec);
  const counterBuf = Buffer.alloc(8);
  counterBuf.writeUInt32BE(Math.floor(counter / 0x100000000), 0);
  counterBuf.writeUInt32BE(counter >>> 0, 4);
  const hmac = crypto.createHmac('sha1', key).update(counterBuf).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const binCode = ((hmac[offset] & 0x7f) << 24)
    | ((hmac[offset + 1] & 0xff) << 16)
    | ((hmac[offset + 2] & 0xff) << 8)
    | (hmac[offset + 3] & 0xff);
  return String(binCode % (10 ** digits)).padStart(digits, '0');
}

function timingSafeEqualStr(a, b) {
  const ba = Buffer.from(String(a || ''), 'utf8');
  const bb = Buffer.from(String(b || ''), 'utf8');
  if (ba.length !== bb.length || !ba.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

const usedTotpSteps = new Map();

function verifyTotpWithStep(secretBase32, code, { window = 1, timestampMs = Date.now(), stepSec = 30, digits = 6, userKey = '', lastStep = 0 } = {}) {
  const cleanCode = String(code || '').replace(/[\s-]+/g, '');
  if (!/^\d{6,8}$/.test(cleanCode)) return { ok: false, step: null };
  const baseCounter = Math.floor(timestampMs / 1000 / stepSec);
  const memLastStep = userKey ? usedTotpSteps.get(String(userKey)) : undefined;
  const lastAcceptedStep = Math.max(Number(lastStep) || 0, Number(memLastStep) || 0);
  for (let delta = -window; delta <= window; delta++) {
    const step = baseCounter + delta;
    const candidate = generateTotp(secretBase32, timestampMs + delta * stepSec * 1000, stepSec, digits);
    if (timingSafeEqualStr(cleanCode, candidate)) {
      if (lastAcceptedStep > 0 && step <= lastAcceptedStep) {
        return { ok: false, step: null }; // Replay defense: reject TOTP code already accepted in this or an earlier window
      }
      if (userKey) {
        if (usedTotpSteps.size > 5000) usedTotpSteps.clear();
        usedTotpSteps.set(String(userKey), step);
      }
      return { ok: true, step };
    }
  }
  return { ok: false, step: null };
}

function verifyTotp(secretBase32, code, opts = {}) {
  return verifyTotpWithStep(secretBase32, code, opts).ok;
}

function deriveMfaEncryptionKey(keyMaterial) {
  return crypto.createHash('sha256').update(`eba-mfa-at-rest-v1:${String(keyMaterial || '')}`, 'utf8').digest();
}

function encryptMfaSecret(secretBase32, keyMaterial) {
  const plain = String(secretBase32 || '').trim();
  if (!plain || !keyMaterial) return plain;
  const key = deriveMfaEncryptionKey(keyMaterial);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `enc:v1:${iv.toString('hex')}:${tag.toString('hex')}:${enc.toString('hex')}`;
}

function decryptMfaSecret(stored, keyMaterial) {
  const val = String(stored || '').trim();
  if (!val) return '';
  if (!val.startsWith('enc:v1:')) return val; // Legacy plaintext fallback
  if (!keyMaterial) return '';
  try {
    const parts = val.split(':');
    if (parts.length !== 5) return '';
    const [, , ivHex, tagHex, ctHex] = parts;
    const key = deriveMfaEncryptionKey(keyMaterial);
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivHex, 'hex'));
    decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
    return Buffer.concat([decipher.update(Buffer.from(ctHex, 'hex')), decipher.final()]).toString('utf8');
  } catch (e) {
    return '';
  }
}

function buildOtpAuthUri({ issuer = 'Effective Behavioral Approach', email, secret }) {
  const encIssuer = encodeURIComponent(issuer);
  const encAccount = encodeURIComponent(`${issuer}:${email}`);
  return `otpauth://totp/${encAccount}?secret=${encodeURIComponent(secret)}&issuer=${encIssuer}&algorithm=SHA1&digits=6&period=30`;
}

function hashRecoveryCode(code) {
  const normalized = String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  return crypto.createHash('sha256').update(`eba-mfa-rc:${normalized}`, 'utf8').digest('hex');
}

function generateRecoveryCodes(count = 8) {
  const codes = [];
  const hashes = [];
  for (let i = 0; i < count; i++) {
    const raw = crypto.randomBytes(4).toString('hex').toUpperCase();
    const formatted = `${raw.slice(0, 4)}-${raw.slice(4, 8)}`;
    codes.push(formatted);
    hashes.push(hashRecoveryCode(formatted));
  }
  return { codes, hashes };
}

function consumeRecoveryCode(code, hashedList = []) {
  const h = hashRecoveryCode(code);
  const idx = Array.isArray(hashedList) ? hashedList.findIndex((item) => timingSafeEqualStr(item, h)) : -1;
  if (idx === -1) return { matched: false, remaining: hashedList };
  const remaining = hashedList.slice(0, idx).concat(hashedList.slice(idx + 1));
  return { matched: true, remaining };
}

function validatePasswordStrength(password, productionMode = false) {
  const pw = String(password || '');
  if (!productionMode) {
    if (pw.length < 6) return { ok: false, error: 'Password must be at least 6 characters.' };
    return { ok: true };
  }
  if (pw.length < 12) return { ok: false, error: 'HIPAA production policy requires passwords of at least 12 characters.' };
  if (!/[A-Z]/.test(pw)) return { ok: false, error: 'Password must include at least one uppercase letter.' };
  if (!/[a-z]/.test(pw)) return { ok: false, error: 'Password must include at least one lowercase letter.' };
  if (!/[0-9]/.test(pw)) return { ok: false, error: 'Password must include at least one number.' };
  if (!/[^A-Za-z0-9]/.test(pw)) return { ok: false, error: 'Password must include at least one special character.' };
  return { ok: true };
}

module.exports = {
  base32Encode,
  base32Decode,
  generateMfaSecret,
  generateTotp,
  timingSafeEqualStr,
  verifyTotp,
  verifyTotpWithStep,
  encryptMfaSecret,
  decryptMfaSecret,
  buildOtpAuthUri,
  generateRecoveryCodes,
  hashRecoveryCode,
  consumeRecoveryCode,
  validatePasswordStrength
};
