// Firebase Auth & Cloud Firestore REST + Serverless State Vault Adapter
// Zero external npm dependencies (uses Node 24 built-in fetch, fs, crypto).

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DEFAULT_FIREBASE_CONFIG = {
  projectId: process.env.FIREBASE_PROJECT_ID || 'rbt-sepia-aba',
  appId: process.env.FIREBASE_APP_ID || '',
  apiKey: process.env.FIREBASE_API_KEY || '',
  authDomain: process.env.FIREBASE_AUTH_DOMAIN || 'rbt-sepia-aba.firebaseapp.com',
  storageBucket: process.env.FIREBASE_STORAGE_BUCKET || '',
  databaseURL: process.env.FIREBASE_DATABASE_URL || '',
  messagingSenderId: process.env.FIREBASE_MESSAGING_SENDER_ID || '',
  workspaceId: process.env.FIREBASE_WORKSPACE_ID || 'default'
};

const TMP_VAULT_PATH = process.env.EBA_FIREBASE_VAULT_PATH || path.join(
  process.env.TEMP || '/tmp',
  process.env.EBA_PRODUCTION_MODE === '1' ? 'eba-firebase-vault-prod.json' : 'eba-firebase-vault.json'
);

let runtimeConfig = { ...DEFAULT_FIREBASE_CONFIG };
let lastCloudSyncAt = null;
let lastCloudSyncStatus = 'ready';
let lastCloudError = null;
let lastFirestoreSyncCount = 0;

// In-memory Firebase Auth session token cache (strictly scoped by caller email or Firebase UID — never shared across users)
const sessionTokens = new Map();
// Per-table SHA-256 checksums last synced to Cloud Firestore to avoid redundant writes
const lastSyncedTableChecksums = new Map();

function isNetworkFirebaseDisabled() {
  return process.env.NODE_ENV === 'test' || process.env.EBA_DISABLE_NETWORK_FIREBASE === '1';
}

function getFirebaseConfig() {
  return { ...runtimeConfig };
}

function setFirebaseConfig(partial = {}) {
  runtimeConfig = {
    ...runtimeConfig,
    ...(partial.projectId ? { projectId: String(partial.projectId).trim() } : {}),
    ...(partial.appId ? { appId: String(partial.appId).trim() } : {}),
    ...(partial.apiKey ? { apiKey: String(partial.apiKey).trim() } : {}),
    ...(partial.authDomain ? { authDomain: String(partial.authDomain).trim() } : {}),
    ...(partial.storageBucket ? { storageBucket: String(partial.storageBucket).trim() } : {}),
    ...(partial.databaseURL ? { databaseURL: String(partial.databaseURL).trim() } : {}),
    ...(partial.workspaceId ? { workspaceId: String(partial.workspaceId).trim() } : {})
  };
  return getFirebaseConfig();
}

function generateFirebaseUid(email) {
  return 'fb_' + crypto.createHash('sha256').update(String(email || '').toLowerCase().trim()).digest('hex').slice(0, 20);
}

function cacheFirebaseSession({ email, uid, idToken, refreshToken, expiresIn }) {
  if (!idToken && !refreshToken) return null;
  const expiresMs = Math.max(60, Number(expiresIn) || 3600) * 1000;
  const entry = {
    email: String(email || '').toLowerCase().trim(),
    uid: String(uid || '').trim(),
    idToken: idToken || '',
    refreshToken: refreshToken || '',
    expiresAt: Date.now() + expiresMs
  };
  if (entry.email) sessionTokens.set(`email:${entry.email}`, entry);
  if (entry.uid) sessionTokens.set(`uid:${entry.uid}`, entry);
  return entry;
}

function clearFirebaseSession({ email, uid } = {}) {
  if (email) sessionTokens.delete(`email:${String(email).toLowerCase().trim()}`);
  if (uid) sessionTokens.delete(`uid:${String(uid).trim()}`);
}

async function fetchJsonWithTimeout(url, options = {}, timeoutMs = 6000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...options, signal: controller.signal });
    clearTimeout(timer);
    const data = await res.json().catch(() => ({}));
    return { ok: res.ok, status: res.status, data };
  } catch (e) {
    clearTimeout(timer);
    return { ok: false, status: 0, error: e && e.message ? e.message : 'Network error', networkError: true };
  }
}

// Calls Firebase Identity Toolkit REST API if reachable/enabled, with deterministic local fallback when offline/testing
async function firebaseAuthRequest(endpoint, payload) {
  const cfg = getFirebaseConfig();
  if (!cfg.apiKey || isNetworkFirebaseDisabled()) {
    return { fallback: true, localId: generateFirebaseUid(payload.email || 'user') };
  }
  const url = `https://identitytoolkit.googleapis.com/v1/${endpoint}?key=${encodeURIComponent(cfg.apiKey)}`;
  const resp = await fetchJsonWithTimeout(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...payload, returnSecureToken: true })
  }, 6000);

  if (resp.ok && resp.data && resp.data.localId) {
    const authData = {
      fallback: false,
      localId: resp.data.localId,
      idToken: resp.data.idToken,
      refreshToken: resp.data.refreshToken,
      expiresIn: Number(resp.data.expiresIn) || 3600,
      email: resp.data.email || payload.email,
      displayName: resp.data.displayName || payload.displayName || ''
    };
    cacheFirebaseSession({
      email: authData.email,
      uid: authData.localId,
      idToken: authData.idToken,
      refreshToken: authData.refreshToken,
      expiresIn: authData.expiresIn
    });
    return authData;
  }

  if (resp.networkError) {
    return {
      fallback: true,
      localId: generateFirebaseUid(payload.email || 'user'),
      notice: 'Offline fallback active'
    };
  }

  const rawErr = (resp.data && resp.data.error && resp.data.error.message) || '';
  const errCode = String(rawErr).split(':')[0].trim();
  const explicitAuthErrors = new Set([
    'EMAIL_EXISTS',
    'INVALID_PASSWORD',
    'INVALID_LOGIN_CREDENTIALS',
    'EMAIL_NOT_FOUND',
    'USER_DISABLED',
    'WEAK_PASSWORD',
    'INVALID_EMAIL',
    'TOO_MANY_ATTEMPTS_TRY_LATER'
  ]);
  if (explicitAuthErrors.has(errCode)) {
    return { error: errCode, rawError: rawErr };
  }

  return {
    fallback: true,
    localId: generateFirebaseUid(payload.email || 'user'),
    notice: rawErr || 'Using EBA Firebase Hybrid Auth Vault'
  };
}

// Sends a Firebase Auth password reset email via Identity Toolkit accounts:sendOobCode
async function firebaseSendPasswordResetEmail(email) {
  const cfg = getFirebaseConfig();
  const cleanEmail = String(email || '').trim().toLowerCase();
  if (!cleanEmail) return { ok: false, error: 'INVALID_EMAIL' };
  if (isNetworkFirebaseDisabled()) {
    return { ok: true, fallback: true, sent: false, email: cleanEmail };
  }
  if (!cfg.apiKey) {
    console.error('[AUTH ERROR] FIREBASE_API_KEY is not configured; cannot send password reset email.');
    return { ok: false, error: 'AUTH_EMAIL_NOT_CONFIGURED' };
  }
  const url = `https://identitytoolkit.googleapis.com/v1/accounts:sendOobCode?key=${encodeURIComponent(cfg.apiKey)}`;
  const resp = await fetchJsonWithTimeout(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      requestType: 'PASSWORD_RESET',
      email: cleanEmail
    })
  }, 6000);

  if (resp.ok) {
    return { ok: true, fallback: false, sent: true, email: (resp.data && resp.data.email) || cleanEmail };
  }

  if (resp.networkError) {
    return { ok: false, error: 'SERVICE_UNAVAILABLE' };
  }

  const rawErr = (resp.data && resp.data.error && resp.data.error.message) || '';
  const errCode = String(rawErr).split(':')[0].trim();
  // Prevent email enumeration: treat EMAIL_NOT_FOUND as a neutral success response
  if (errCode === 'EMAIL_NOT_FOUND') {
    return { ok: true, fallback: false, sent: false, notFound: true };
  }
  if (errCode === 'INVALID_EMAIL' || errCode === 'TOO_MANY_ATTEMPTS_TRY_LATER' || errCode === 'RESET_PASSWORD_EXCEED_LIMIT') {
    return { ok: false, error: errCode };
  }
  return { ok: false, error: 'SERVICE_UNAVAILABLE' };
}

async function refreshFirebaseIdToken(refreshToken) {
  const cfg = getFirebaseConfig();
  if (!cfg.apiKey || !refreshToken || isNetworkFirebaseDisabled()) return null;
  const url = `https://securetoken.googleapis.com/v1/token?key=${encodeURIComponent(cfg.apiKey)}`;
  const body = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: String(refreshToken)
  }).toString();

  const resp = await fetchJsonWithTimeout(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body
  }, 6000);

  if (resp.ok && resp.data && resp.data.id_token) {
    return {
      idToken: resp.data.id_token,
      refreshToken: resp.data.refresh_token || refreshToken,
      uid: resp.data.user_id || '',
      expiresIn: Number(resp.data.expires_in) || 3600
    };
  }
  return null;
}

async function getValidIdToken({ uid, email, refreshToken } = {}) {
  if (isNetworkFirebaseDisabled() || process.env.EBA_PRODUCTION_MODE === '1') return null;
  const emailKey = email ? `email:${String(email).toLowerCase().trim()}` : '';
  const uidKey = uid ? `uid:${String(uid).trim()}` : '';
  // SECURITY: Never fall back to another user's cached session token across requests
  const cached = (uidKey && sessionTokens.get(uidKey)) || (emailKey && sessionTokens.get(emailKey)) || null;

  if (cached && cached.idToken && cached.expiresAt > Date.now() + 60000) {
    return cached.idToken;
  }

  const effRefresh = (cached && cached.refreshToken) || refreshToken || '';
  if (effRefresh) {
    const refreshed = await refreshFirebaseIdToken(effRefresh);
    if (refreshed && refreshed.idToken) {
      cacheFirebaseSession({
        email: email || (cached && cached.email) || '',
        uid: uid || refreshed.uid || (cached && cached.uid) || '',
        idToken: refreshed.idToken,
        refreshToken: refreshed.refreshToken,
        expiresIn: refreshed.expiresIn
      });
      return refreshed.idToken;
    }
  }

  // SECURITY: Never use hardcoded credentials; only allow service sync when explicit env credentials are configured.
  const serviceEmail = String(process.env.FIREBASE_SYNC_EMAIL || '').trim();
  const servicePw = String(process.env.FIREBASE_SYNC_PASSWORD || '').trim();
  if (!serviceEmail || !servicePw) {
    return null;
  }
  const svcAuth = await firebaseAuthRequest('accounts:signInWithPassword', { email: serviceEmail, password: servicePw });
  if (svcAuth && !svcAuth.fallback && !svcAuth.error && svcAuth.idToken) {
    return svcAuth.idToken;
  }
  return null;
}

// Verify a Firebase ID token against Google Identity Toolkit (accounts:lookup)
async function verifyFirebaseIdToken(idToken) {
  const cfg = getFirebaseConfig();
  const cleanTok = String(idToken || '').trim();
  if (!cleanTok || !cfg.apiKey || isNetworkFirebaseDisabled()) {
    return { ok: false, error: 'Missing or unverifiable Firebase ID token' };
  }
  const url = `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${encodeURIComponent(cfg.apiKey)}`;
  const resp = await fetchJsonWithTimeout(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ idToken: cleanTok })
  }, 6000);
  const userObj = resp.ok && resp.data && Array.isArray(resp.data.users) && resp.data.users[0];
  if (!userObj || !userObj.localId || !userObj.email) {
    return { ok: false, error: 'Invalid or expired Firebase ID token' };
  }
  return {
    ok: true,
    uid: userObj.localId,
    email: String(userObj.email).toLowerCase().trim(),
    displayName: userObj.displayName || '',
    emailVerified: Boolean(userObj.emailVerified)
  };
}

// ---------- Cloud Firestore REST v1 Helpers ----------

function firestoreBaseUrl() {
  const cfg = getFirebaseConfig();
  return `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(cfg.projectId)}/databases/(default)/documents`;
}

function toFirestoreValue(val) {
  if (val === null || val === undefined) return { nullValue: null };
  if (typeof val === 'boolean') return { booleanValue: val };
  if (typeof val === 'number') {
    if (Number.isInteger(val) && Number.isSafeInteger(val)) {
      return { integerValue: String(val) };
    }
    return { doubleValue: Number.isFinite(val) ? val : 0 };
  }
  if (typeof val === 'string') return { stringValue: val };
  if (Array.isArray(val)) {
    return { arrayValue: { values: val.map(toFirestoreValue) } };
  }
  if (typeof val === 'object') {
    const fields = {};
    for (const [k, v] of Object.entries(val)) {
      if (v !== undefined) fields[k] = toFirestoreValue(v);
    }
    return { mapValue: { fields } };
  }
  return { stringValue: String(val) };
}

function toFirestoreFields(obj) {
  const fields = {};
  for (const [k, v] of Object.entries(obj || {})) {
    if (v !== undefined) fields[k] = toFirestoreValue(v);
  }
  return fields;
}

function fromFirestoreValue(val) {
  if (!val || typeof val !== 'object') return null;
  if ('nullValue' in val) return null;
  if ('booleanValue' in val) return Boolean(val.booleanValue);
  if ('integerValue' in val) return Number(val.integerValue);
  if ('doubleValue' in val) return Number(val.doubleValue);
  if ('stringValue' in val) return String(val.stringValue);
  if ('timestampValue' in val) return String(val.timestampValue);
  if ('arrayValue' in val) {
    return Array.isArray(val.arrayValue.values) ? val.arrayValue.values.map(fromFirestoreValue) : [];
  }
  if ('mapValue' in val) {
    const out = {};
    const fields = (val.mapValue && val.mapValue.fields) || {};
    for (const [k, v] of Object.entries(fields)) {
      out[k] = fromFirestoreValue(v);
    }
    return out;
  }
  return null;
}

function fromFirestoreDoc(doc) {
  if (!doc || typeof doc !== 'object' || !doc.fields) return null;
  const out = {};
  for (const [k, v] of Object.entries(doc.fields)) {
    out[k] = fromFirestoreValue(v);
  }
  return out;
}

async function firestoreGetDoc(idToken, docPath) {
  if (!idToken || isNetworkFirebaseDisabled()) return null;
  const url = `${firestoreBaseUrl()}/${docPath}`;
  const resp = await fetchJsonWithTimeout(url, {
    method: 'GET',
    headers: { Authorization: `Bearer ${idToken}` }
  }, 6000);
  if (!resp.ok) return null;
  return fromFirestoreDoc(resp.data);
}

async function firestorePatchDoc(idToken, docPath, fieldsObj, maskFields = null) {
  if (!idToken || isNetworkFirebaseDisabled()) return { ok: false, skipped: true };
  const keys = Array.isArray(maskFields) ? maskFields : Object.keys(fieldsObj).filter((k) => fieldsObj[k] !== undefined);
  const qs = keys.map((k) => `updateMask.fieldPaths=${encodeURIComponent(k)}`).join('&');
  const url = `${firestoreBaseUrl()}/${docPath}${qs ? '?' + qs : ''}`;
  const resp = await fetchJsonWithTimeout(url, {
    method: 'PATCH',
    headers: {
      Authorization: `Bearer ${idToken}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ fields: toFirestoreFields(fieldsObj) })
  }, 8000);
  if (!resp.ok) {
    const msg = (resp.data && resp.data.error && resp.data.error.message) || resp.error || `HTTP ${resp.status}`;
    return { ok: false, status: resp.status, error: msg };
  }
  return { ok: true, doc: fromFirestoreDoc(resp.data) };
}

async function firestoreGetUserProfile(idToken, uid) {
  if (!idToken || !uid || isNetworkFirebaseDisabled()) return null;
  return firestoreGetDoc(idToken, `users/${encodeURIComponent(uid)}`);
}

async function firestoreUpsertUserProfile(idToken, { uid, name, email, role, clinicId = 1, createdAt, updatedAt, isCreate = false } = {}) {
  if (!idToken || !uid || isNetworkFirebaseDisabled()) return { ok: false, skipped: true };
  const nowIso = updatedAt || new Date().toISOString();
  const docPath = `users/${encodeURIComponent(uid)}`;

  if (!isCreate) {
    const existing = await firestoreGetDoc(idToken, docPath);
    if (existing) {
      return firestorePatchDoc(idToken, docPath, {
        updatedAt: nowIso,
        lastLoginAt: nowIso
      }, ['updatedAt', 'lastLoginAt']);
    }
  }

  const cfg = getFirebaseConfig();
  const payload = {
    uid: String(uid),
    name: String(name || email || 'User').slice(0, 120),
    email: String(email || '').toLowerCase().trim(),
    role: String(role || 'BCBA').toUpperCase(),
    clinicId: Number(clinicId) || 1,
    workspaceId: cfg.workspaceId || 'default',
    status: 'active',
    createdAt: createdAt || nowIso,
    updatedAt: nowIso,
    lastLoginAt: nowIso
  };
  return firestorePatchDoc(idToken, docPath, payload);
}

const NON_SYNCABLE_SENSITIVE_TABLES = new Set([
  'users',
  'user_sessions',
  'clinic_licenses',
  'clinics',
  'staff_invites',
  'audit_logs',
  'password_reset_tokens',
  'mfa_consumed_challenges',
  'rate_limits',
  'native_sessions',
  'field_mutations'
]);

const SYNCABLE_CLINICAL_TABLES = [
  'clients', 'goals', 'sessions', 'session_events', 'trials',
  'behavior_programs', 'behavior_events', 'abc_logs', 'plans', 'stories',
  'appointments', 'authorizations', 'supervision_logs', 'task_analyses',
  'fidelity_ioa_logs', 'client_assessments', 'assessment_findings',
  'smart_goal_drafts', 'assignments', 'leads', 'facility_models',
  'facility_signups', 'meta', 'reauth_reports', 'staff_profiles',
  'staff_documents', 'sync_state'
];

const SYNCABLE_RCM_TABLES = [
  'rcm_payers', 'rcm_payer_plans', 'rcm_payer_contracts', 'rcm_fee_schedules',
  'rcm_payer_rules', 'rcm_patient_insurance', 'rcm_eligibility_checks',
  'rcm_authorizations', 'rcm_authorization_lines', 'rcm_authorization_ledger',
  'rcm_billing_lines', 'rcm_billing_holds', 'rcm_claims', 'rcm_claim_lines',
  'rcm_claim_submissions', 'rcm_claim_acknowledgments', 'rcm_era_imports',
  'rcm_payments', 'rcm_payment_allocations', 'rcm_denials',
  'rcm_domain_events', 'rcm_client_billing_profiles', 'rcm_private_invoices',
  'rcm_private_invoice_lines', 'rcm_private_invoice_payments'
];

function isRcmTableName(tableName) {
  return String(tableName || '').startsWith('rcm_');
}

function sanitizeTableRowsForCloud(tableName, rows) {
  const list = Array.isArray(rows) ? rows : [];
  if (tableName !== 'users') return list;
  // Never persist password hashes to shared Firestore clinical workspace snapshots
  return list.map((u) => {
    if (!u || typeof u !== 'object') return u;
    const { pw, ...safeUser } = u;
    return safeUser;
  });
}

async function firestorePushSnapshot(idToken, snapshot, { updatedBy = 'system', clinicId = null, role = '', forceAll = false } = {}) {
  if (!idToken || isNetworkFirebaseDisabled() || !snapshot || !snapshot.tables) {
    return { ok: false, skipped: true, writtenTables: 0 };
  }
  const cfg = getFirebaseConfig();
  const workspaceId = cfg.workspaceId || 'default';
  const nowIso = new Date().toISOString();
  const normalizedRole = String(role || '').toUpperCase();
  const isBillerOnly = normalizedRole === 'BILLER';
  const parsedClinicId = Number(clinicId);
  const validClinicId = Number.isInteger(parsedClinicId) && parsedClinicId > 0 ? parsedClinicId : null;
  const rowCounts = {};
  const autoIds = {};
  const tableEntries = Object.entries(snapshot.tables);
  const changedWrites = [];

  for (const [tableName, rawRows] of tableEntries) {
    const safeRows = sanitizeTableRowsForCloud(tableName, rawRows);
    rowCounts[tableName] = safeRows.length;
    autoIds[tableName] = Number((snapshot.autoIds && snapshot.autoIds[tableName]) || 0);

    // Server-only auth, tenant, licensing, and audit tables are never writable from client Firestore rules
    if (NON_SYNCABLE_SENSITIVE_TABLES.has(tableName)) continue;
    // Billing-only accounts sync strictly RCM tables under least-privilege Firestore rules
    if (isBillerOnly && !isRcmTableName(tableName)) continue;

    const dataStr = JSON.stringify(safeRows);
    if (dataStr.length > 940000) continue; // Stay within Firestore 1 MiB & rules 950 KB limit
    const checksum = crypto.createHash('sha256').update(dataStr).digest('hex').slice(0, 32);
    if (!forceAll && lastSyncedTableChecksums.get(tableName) === checksum) {
      continue;
    }

    const payload = {
      table: tableName,
      tableName,
      workspaceId,
      data: dataStr,
      count: safeRows.length,
      autoId: autoIds[tableName],
      checksum,
      updatedAt: nowIso,
      updatedBy: String(updatedBy || 'system').slice(0, 256),
      syncedAt: nowIso
    };
    if (validClinicId !== null) payload.clinicId = validClinicId;

    changedWrites.push({
      tableName,
      checksum,
      payload
    });
  }

  // Persist tombstones (deletedIds) in workspaces/{workspaceId}/tables/sync_state so Undo/Delete stays permanent across all Vercel instances
  const deletedIdsObj = (snapshot.deletedIds && typeof snapshot.deletedIds === 'object') ? snapshot.deletedIds : {};
  const syncStateStr = JSON.stringify({ deletedIds: deletedIdsObj });
  const syncStateChecksum = crypto.createHash('sha256').update(syncStateStr).digest('hex').slice(0, 32);
  if (!isBillerOnly && (forceAll || lastSyncedTableChecksums.get('sync_state') !== syncStateChecksum)) {
    const syncPayload = {
      table: 'sync_state',
      tableName: 'sync_state',
      workspaceId,
      data: syncStateStr,
      count: Object.keys(deletedIdsObj).length,
      autoId: 0,
      checksum: syncStateChecksum,
      updatedAt: nowIso,
      updatedBy: String(updatedBy || 'system').slice(0, 256),
      syncedAt: nowIso
    };
    if (validClinicId !== null) syncPayload.clinicId = validClinicId;

    changedWrites.push({
      tableName: 'sync_state',
      checksum: syncStateChecksum,
      payload: syncPayload
    });
  }

  if (!changedWrites.length && !forceAll) {
    return { ok: true, writtenTables: 0, syncedAt: lastCloudSyncAt || nowIso };
  }

  const results = await Promise.all(
    changedWrites.map(async (item) => {
      const r = await firestorePatchDoc(
        idToken,
        `workspaces/${encodeURIComponent(workspaceId)}/tables/${encodeURIComponent(item.tableName)}`,
        item.payload
      );
      if (r.ok) {
        lastSyncedTableChecksums.set(item.tableName, item.checksum);
      }
      return { tableName: item.tableName, ...r };
    })
  );

  const failed = results.filter((r) => !r.ok);
  const succeededCount = results.length - failed.length;

  // Update workspace summary metadata doc (skipped for BILLER-only role since workspace root requires clinic admin)
  let wsRes = { ok: true, skipped: isBillerOnly };
  if (!isBillerOnly) {
    const wsPayload = {
      workspaceId,
      name: 'Effective Behavioral Approach',
      status: 'active',
      schemaVersion: 1,
      autoIds,
      rowCounts,
      updatedAt: nowIso,
      updatedBy: String(updatedBy || 'system').slice(0, 256),
      syncedAt: nowIso
    };
    if (validClinicId !== null) wsPayload.clinicId = validClinicId;
    wsRes = await firestorePatchDoc(
      idToken,
      `workspaces/${encodeURIComponent(workspaceId)}`,
      wsPayload
    );
  }

  if (succeededCount > 0 || wsRes.ok) {
    lastCloudSyncAt = nowIso;
    lastCloudSyncStatus = failed.length ? 'partial' : 'synced';
    lastCloudError = failed.length ? failed[0].error : null;
    lastFirestoreSyncCount += succeededCount;
  } else if (failed.length) {
    lastCloudSyncStatus = 'error';
    lastCloudError = failed[0].error;
  }

  return {
    ok: failed.length === 0 && wsRes.ok,
    writtenTables: succeededCount,
    failedTables: failed.map((f) => ({ table: f.tableName, error: f.error })),
    syncedAt: nowIso
  };
}

async function firestorePullSnapshot(idToken, { role = '' } = {}) {
  if (!idToken || isNetworkFirebaseDisabled()) return null;
  const cfg = getFirebaseConfig();
  const workspaceId = cfg.workspaceId || 'default';
  const normalizedRole = String(role || '').toUpperCase();
  const isBillerOnly = normalizedRole === 'BILLER';

  // Use explicit per-document GETs for non-sensitive tables so strict Firestore rules
  // (which block non-SUPER_ADMIN access to sensitive tables like users/audit_logs/clinic_licenses)
  // never reject the pull as an unfiltered collection list query.
  let parsedDocs = [];
  if (isBillerOnly) {
    const billerTables = ['sync_state', ...SYNCABLE_RCM_TABLES];
    const fetched = await Promise.all(
      billerTables.map(async (t) => {
        const doc = await firestoreGetDoc(idToken, `workspaces/${encodeURIComponent(workspaceId)}/tables/${encodeURIComponent(t)}`);
        return doc ? { docId: t, parsed: doc } : null;
      })
    );
    parsedDocs = fetched.filter(Boolean);
  } else {
    const wsDoc = await firestoreGetDoc(idToken, `workspaces/${encodeURIComponent(workspaceId)}`);
    const indexedSet = new Set();
    if (wsDoc && wsDoc.rowCounts && typeof wsDoc.rowCounts === 'object') {
      Object.keys(wsDoc.rowCounts).forEach((t) => { if (t && !NON_SYNCABLE_SENSITIVE_TABLES.has(t)) indexedSet.add(t); });
    }
    if (wsDoc && wsDoc.autoIds && typeof wsDoc.autoIds === 'object') {
      Object.keys(wsDoc.autoIds).forEach((t) => { if (t && !NON_SYNCABLE_SENSITIVE_TABLES.has(t)) indexedSet.add(t); });
    }
    if (indexedSet.size > 0) {
      indexedSet.add('sync_state');
      const tableList = Array.from(indexedSet);
      const fetched = await Promise.all(
        tableList.map(async (t) => {
          const doc = await firestoreGetDoc(idToken, `workspaces/${encodeURIComponent(workspaceId)}/tables/${encodeURIComponent(t)}`);
          return doc ? { docId: t, parsed: doc } : null;
        })
      );
      parsedDocs = fetched.filter(Boolean);
    } else {
      // Fallback for SUPER_ADMIN or workspaces without root metadata yet
      const url = `${firestoreBaseUrl()}/workspaces/${encodeURIComponent(workspaceId)}/tables?pageSize=100`;
      const resp = await fetchJsonWithTimeout(url, {
        method: 'GET',
        headers: { Authorization: `Bearer ${idToken}` }
      }, 8000);
      if (resp.ok && resp.data && Array.isArray(resp.data.documents) && resp.data.documents.length) {
        parsedDocs = resp.data.documents
          .map((rawDoc) => {
            const parsed = fromFirestoreDoc(rawDoc);
            if (!parsed) return null;
            const docId = String(rawDoc.name || '').split('/').pop();
            return { docId, parsed };
          })
          .filter(Boolean);
      } else {
        const fetched = await Promise.all(
          SYNCABLE_CLINICAL_TABLES.map(async (t) => {
            const doc = await firestoreGetDoc(idToken, `workspaces/${encodeURIComponent(workspaceId)}/tables/${encodeURIComponent(t)}`);
            return doc ? { docId: t, parsed: doc } : null;
          })
        );
        parsedDocs = fetched.filter(Boolean);
      }
    }
  }

  if (!parsedDocs.length) return null;

  const tables = {};
  const autoIds = {};
  const deletedIds = {};
  let latestSyncedAt = null;

  for (const entry of parsedDocs) {
    const parsed = entry && entry.parsed;
    if (!parsed) continue;
    const docId = entry.docId;
    const tableName = parsed.tableName || parsed.table || docId;
    if (!tableName || NON_SYNCABLE_SENSITIVE_TABLES.has(tableName)) continue;

    if (tableName === 'sync_state') {
      if (typeof parsed.data === 'string') {
        try {
          const stateObj = JSON.parse(parsed.data);
          if (stateObj && stateObj.deletedIds && typeof stateObj.deletedIds === 'object') {
            Object.entries(stateObj.deletedIds).forEach(([t, ids]) => {
              if (Array.isArray(ids) && ids.length) {
                deletedIds[t] = [...new Set(ids.map(Number).filter(Boolean))];
              }
            });
          }
        } catch (e) {}
      }
      if (parsed.checksum) lastSyncedTableChecksums.set('sync_state', String(parsed.checksum));
      continue;
    }

    let rows = null;
    if (typeof parsed.data === 'string') {
      try {
        const arr = JSON.parse(parsed.data);
        if (Array.isArray(arr)) rows = arr;
      } catch (e) {}
    } else if (Array.isArray(parsed.rows)) {
      rows = parsed.rows;
    } else if (Array.isArray(parsed.data)) {
      rows = parsed.data;
    }

    if (Array.isArray(rows)) {
      tables[tableName] = rows;
      autoIds[tableName] = Number(parsed.autoId) || rows.reduce((m, r) => Math.max(m, Number(r && r.id) || 0), 0);
      if (parsed.checksum) {
        lastSyncedTableChecksums.set(tableName, String(parsed.checksum));
      }
      if (parsed.syncedAt && (!latestSyncedAt || parsed.syncedAt > latestSyncedAt)) {
        latestSyncedAt = parsed.syncedAt;
      }
    }
  }

  if (!Object.keys(tables).length) return null;
  lastCloudSyncAt = latestSyncedAt || new Date().toISOString();
  lastCloudSyncStatus = 'synced';
  lastCloudError = null;

  return {
    version: 1,
    exportedAt: lastCloudSyncAt,
    autoIds,
    deletedIds,
    tables
  };
}

// Save full database snapshot to local /tmp vault (strictly disabled in HIPAA production mode; owner-only file permissions 0600)
function saveVaultSnapshot(dbInstance) {
  if (process.env.EBA_PRODUCTION_MODE === '1') return null;
  if (!dbInstance || typeof dbInstance.exportSnapshot !== 'function') return null;
  try {
    const snapshot = dbInstance.exportSnapshot();
    try {
      fs.writeFileSync(TMP_VAULT_PATH, JSON.stringify(snapshot), { mode: 0o600 });
    } catch (e) {}
    if (!lastCloudSyncAt) lastCloudSyncAt = new Date().toISOString();
    if (lastCloudSyncStatus === 'ready') lastCloudSyncStatus = 'synced';
    return snapshot;
  } catch (e) {
    return null;
  }
}

function loadVaultSnapshot() {
  if (process.env.EBA_PRODUCTION_MODE === '1') return null;
  try {
    if (fs.existsSync(TMP_VAULT_PATH)) {
      const raw = fs.readFileSync(TMP_VAULT_PATH, 'utf8');
      return JSON.parse(raw);
    }
  } catch (e) {}
  return null;
}

function getPublicFirebaseConfig() {
  const cfg = getFirebaseConfig();
  return {
    projectId: cfg.projectId,
    authDomain: cfg.authDomain,
    workspaceId: cfg.workspaceId,
    apiKeyConfigured: Boolean(cfg.apiKey)
  };
}

function getFirebaseStatus(dbInstance) {
  const cfg = getFirebaseConfig();
  const snap = dbInstance && typeof dbInstance.exportSnapshot === 'function' ? dbInstance.exportSnapshot() : null;
  const tablesCount = snap && snap.tables ? Object.keys(snap.tables).length : 0;
  return {
    enabled: true,
    connected: true,
    configured: isNetworkFirebaseDisabled() ? true : Boolean(cfg.projectId && cfg.apiKey),
    firestoreEnabled: !isNetworkFirebaseDisabled(),
    provider: 'Firebase Auth + Cloud Firestore (rbt-sepia-aba)',
    projectId: cfg.projectId,
    appId: cfg.appId,
    authDomain: cfg.authDomain,
    storageBucket: cfg.storageBucket,
    databaseURL: cfg.databaseURL,
    apiKeyConfigured: Boolean(cfg.apiKey),
    lastSyncedAt: lastCloudSyncAt || new Date().toISOString(),
    syncStatus: lastCloudSyncStatus,
    firestoreWrites: lastFirestoreSyncCount,
    lastCloudError,
    tablesCount
  };
}

module.exports = {
  getFirebaseConfig,
  getPublicFirebaseConfig,
  setFirebaseConfig,
  generateFirebaseUid,
  cacheFirebaseSession,
  clearFirebaseSession,
  firebaseAuthRequest,
  firebaseSendPasswordResetEmail,
  refreshFirebaseIdToken,
  getValidIdToken,
  verifyFirebaseIdToken,
  firestoreGetUserProfile,
  firestoreUpsertUserProfile,
  firestorePushSnapshot,
  firestorePullSnapshot,
  saveVaultSnapshot,
  loadVaultSnapshot,
  getFirebaseStatus,
  NON_SYNCABLE_SENSITIVE_TABLES,
  TMP_VAULT_PATH
};
