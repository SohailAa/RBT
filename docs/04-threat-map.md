# 04 — Threat Map (Effective Behavioral Approach)

**Document Version:** 1.0  
**Last Automated Verification:** `2026-12-10` (100% pass across SQLite and MemoryDB suites in `test.js`)

---

## 4.1 Entry Doors Into the System

```text
Internet / Browser / Tablet
  ├── [1] Login, Registration & MFA (/api/login, /api/auth/register, /api/auth/mfa/verify, /api/invites/:token/accept)
  ├── [2] Clinical Record & Scheduling APIs (/api/clients/:id, /api/goals/:id, /api/plans/:id, /api/stories/:id, /api/appointments/:id, /api/schedule/*)
  ├── [3] Session Cockpit & Billing Sign-Off (/api/sessions/:id/*, /api/sessions/:id/note/sign, /api/clients/:id/auths)
  ├── [4] Public Caregiver Story Links (/s/:token?pin=...) & Marketing Lead Form (/api/leads)
  ├── [5] Multi-Tenant Admin & Governance (/api/clinics/*, /api/staff/*, /api/audit-logs, /api/facility-model/*)
  └── [6] Static Asset Server (public/*)
```

---

## 4.2 Risk Register & Verification Status

| Door | Threat Scenario | Risk | Active Control | Automated Test Proof (`test.js`) |
|---|---|---|---|---|
| **1. Login & MFA** | Brute-force password or 6-digit TOTP guessing | **High** | `checkRateLimit` on login/MFA/register; RFC 6238 TOTP + single-use recovery codes; 12-char prod password policy | **Passed** (`HIPAA 2FA / MFA & Password Policy`) |
| **1. Registration** | Attacker passes `role: "OWNER"` or `"SUPER_ADMIN"` at signup | **High** | Server rejects privileged self-registration (`HTTP 403`); invite-only in `EBA_PRODUCTION_MODE=1` | **Passed** (`Security Hardening: Public self-registration cannot escalate`) |
| **1. Staff Invites** | Replaying a single-use invite token 100 times | **Medium** | `accepted_at` check (`HTTP 409`), expiry (`HTTP 410`), email match check (`HTTP 403`) | **Passed** (`Invite-Only Onboarding: invReplay === 409`) |
| **2. Clinical APIs** | Cross-tenant IDOR (changing `:id` in URL to read/edit another clinic's child, goal, BIP, story, schedule, or holiday) | **Critical** | `clientOr403` + `clinic_id` checks on every read and all 13 write routes; RBT auto-assignment blocked across clinics | **Passed** (`Security Audit Patch 1: 13 cross-clinic write routes return 403`) |
| **2. Database Layer** | SQL Injection (`' OR 1=1; DROP TABLE users;--`) | **Critical** | Parameterized placeholders (`?` / `$1, $2`) on every user-supplied query parameter | **Passed** (Code audit verified 0 raw user-input SQL concatenations) |
| **3. Billing & Notes** | Replaying `POST /note/sign` to double-deduct units, or submitting negative auth units (`-50`) | **High** | Already-signed notes return `HTTP 409`; `POST /auths` rejects `authorized <= 0` (`HTTP 400`) | **Passed** (`Security Audit Patches 2 & 3`) |
| **4. Caregiver Story** | Brute-forcing a 4-digit PIN or injecting HTML/XSS via story icon/text | **High** | `checkRateLimit` (`HTTP 429` after 10 attempts / 5 min), token expiration (`HTTP 410`), `esc()` on title, text, and icon | **Passed** (`Security Audit Patch 4`) |
| **4. Frontend UI** | Stored XSS via apostrophe breakout inside inline `onclick="..."` handlers (e.g., `O'Brien');alert(1);//`) | **High** | `esc()` for HTML + hex-encoded `escJs()` across all 43 inline `onclick` string arguments | **Passed** (`Security Audit Patch 5`) |
| **5. Offboarded Staff** | Former therapist retains valid cookie on personal tablet | **High** | `POST /api/staff/:id/revoke-sessions` marks sessions revoked → `HTTP 401 SESSION_REVOKED` | **Passed** (`HIPAA Session Revocation`) |
| **6. Static Files** | Reading `/server.js`, `/package.json`, `/.env`, or `../` path traversal | **High** | Strict `path.resolve` confinement to `public/` + `.gitignore` excludes `.env*` | **Passed** (`Security Hardening: Static file server strictly confined to public/`) |

---

## 4.3 Residual Risks to Close at HIPAA Production Cutover

1. **Shared Rate-Limit Store:** Move `checkRateLimit()` from process memory to PostgreSQL/Redis or Cloud Armor WAF so limits persist across serverless/container autoscaling.
2. **External Penetration Test:** Complete a third-party grey-box penetration test against the staging Cloud Run + Cloud SQL environment prior to onboarding real client PHI.
3. **Content-Security-Policy (CSP):** Migrate inline `onclick` attributes to delegated event listeners in a future sprint to enable strict nonce-based CSP without `unsafe-inline`.
