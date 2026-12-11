# 02 — Login Rules (Effective Behavioral Approach)

**Document Version:** 1.0  
**Compliance Alignment:** HIPAA Security Rule — Access Control (`45 CFR §164.312(a)`), Person/Entity Authentication (`§164.312(d)`), Audit Controls (`§164.312(b)`).

---

## 2.1 Who Signs In

- **One Individual Account Per Person:** Shared clinic logins are prohibited. Every staff member or caregiver authenticates with a unique email and password.
- **Invite-Only Production Onboarding:** When `EBA_PRODUCTION_MODE=1`, public self-registration is disabled (`HTTP 403`). New staff join only via single-use, expiring clinic invitation tokens issued by their Practice Owner (`POST /api/invites` → `POST /api/invites/:token/accept`).
- **Privilege Escalation Prevention:** Public registration strictly blocks `SUPER_ADMIN`, `OWNER`, and `ADMIN` roles (`HTTP 403`).
- **Two-Factor Authentication (MFA):** Built-in RFC 6238 TOTP authenticator app setup (`POST /api/auth/mfa/setup`), 2-step login verification (`POST /api/auth/mfa/verify`), and single-use hashed recovery codes.

---

## 2.2 Session Lifetime & Instant Revocation

| Control | Policy | Technical Enforcement |
|---|---|---|
| **Session Cookie** | Server-issued `HttpOnly`, `SameSite=Lax`, `Secure` (HTTPS) | `user_sessions` table + cookie validator in `server.js` |
| **Inactivity Auto-Lock** | **15 minutes** of inactivity (warning banner at 13 minutes) | Client inactivity monitor (`public/app.js`) + server session expiry |
| **Brute-Force Rate Limits** | Login: 15/min (prod); MFA: 10/min; Registration: 12/min; Caregiver PIN: 10 per 5 min | `checkRateLimit()` in `server.js` *(move to Redis / Cloud Armor at multi-instance production cutover)* |
| **Instant Offboarding Revocation** | Practice Owner revokes all active sessions for a departed clinician across all devices immediately | `POST /api/staff/:id/revoke-sessions` → existing cookies immediately fail with `401 SESSION_REVOKED` |
| **License Enforcement** | Expired or suspended clinic license enforces non-owner lockout until renewed | Server auth middleware (`LOGIN_LOCKED_OUT`) |

---

## 2.3 What Each Role Can See and Do

| Role | Client Records | Clinical Notes & Plans | Scheduling | Admin / Multi-Tenant Scope |
|---|---|---|---|---|
| **SUPER_ADMIN** | Platform governance only | Platform governance | Platform governance | Provisions new clinics, views vendor leads & licenses |
| **OWNER** | All clients in **own clinic** (`clinic_id`) | Full view + licensing/BAA/P&L | Full agency calendar & recurring series | Invites staff, revokes sessions, signs MSA/BAA/EULA |
| **ADMIN** | Clients in **own clinic** | Missing-note tracking & billing ops | Full agency calendar, availability, holidays | Operational dashboards (cannot access other clinics) |
| **BCBA** | Clients in **own clinic** | Create/approve goals, BIPs, stories; co-sign SOAP notes | Full agency calendar, recurring builder, supervision | Strict `clientOr403` tenant isolation on all writes |
| **RBT** | **Assigned clients only** in own clinic | Log DTT/NET/ABC; submit draft SOAP notes (cannot sign) | Own Day/Week/Month calendar only | Cannot create clients, change goal mastery, or view agency admin |
| **PARENT** | **Own child only** | Read-only approved social stories & skill progress | None | Raw ABC logs, BIPs, CPT billing, and unapproved drafts scrubbed |
