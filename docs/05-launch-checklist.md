# 05 — Pre-Launch Checklist & Sign-Off (Effective Behavioral Approach)

**Document Version:** 1.0  
**Target Environment:** Production HIPAA Cloud (`EBA_PRODUCTION_MODE=1` + Managed PostgreSQL with TLS + Signed Cloud BAA)

---

## 5.1 Technical & Security Proof Checklist

| # | Requirement | Proof / Evidence | Status |
|---|---|---|---|
| 1 | **01 Security Rules** — Parameterized SQL, input bounds, `escJs` XSS hardening, zero secrets in git | Code audit + `test.js` Patches 2, 4, 5 + `.gitignore` & `git log` check | **Verified** |
| 2 | **02 Login Rules** — Role RBAC, 15-min idle lock, RFC 6238 MFA, instant session revocation, invite-only prod signup | `test.js` (`RBAC`, `HIPAA 2FA/MFA`, `Session Revocation`, `Invite-Only Onboarding`) | **Verified** |
| 3 | **03 Data Rules** — Strict multi-tenant `clinic_id` isolation, zero-PHI sandbox, PostgreSQL TLS adapter, BAA/MSA/EULA contracts | `test.js` (`Multi-Tenant PHI Isolation`, `Bidirectional Tenant Isolation`, `PostgreSQL Production Adapter`) | **Verified** |
| 4 | **04 Threat Map** — All 13 cross-clinic IDOR write routes blocked (`403`), double-sign replay blocked (`409`), story PIN rate-limited (`429`), static jail enforced | `test.js` (`Security Audit Patches 1–5`, 100% pass on both SQLite & MemoryDB) | **Verified** |
| 5 | **Clinical Guardrails** — AI drafts locked behind BCBA sign-off, CMS 8-minute unit rule, BACB 5% supervision radar, recurring schedule conflict/buffer/holiday/auth previews | `test.js` (`Recurring Calendar`, `Session KPI Spec`, `BCBA Co-Sign`) | **Verified** |
| 6 | **Responsive Web & Mobile QA** — Desktop (`1440px`) and phone (`390px`) layouts verified with zero horizontal clipping or letter-smashing | Impeccable detector + Taste `copy-lint` + real browser screenshot review | **Verified** |

---

## 5.2 Production Cutover Checklist (Complete Before First Real Client PHI)

- [ ] Provision managed HIPAA-eligible PostgreSQL instance (Google Cloud SQL / AWS RDS) under a signed Cloud BAA and run `migrations/001_hipaa_postgres_schema.sql`.
- [ ] Set `EBA_PRODUCTION_MODE=1`, `DATABASE_URL` (with TLS), and cryptographically random session/license secrets in Cloud Secret Manager.
- [ ] Confirm demo sandbox endpoints and demo login shortcuts are hidden (`GET /api/config/public` returns `productionMode: true`).
- [ ] Configure shared WAF / rate-limiting (Cloud Armor or Redis-backed rate limits) in front of `/api/login`, `/api/auth/mfa/verify`, and `/s/:token`.
- [ ] Execute counter-signed B2B MSA, HIPAA BAA (`45 CFR §164.504(e)`), and Clinical EULA with the onboarding Practice Owner.
- [ ] Enable automated daily encrypted database backups and verify restore drill.

---

## 5.3 Launch Sign-Off

| Role | Name | Signature / Approval | Date |
|---|---|---|---|
| **Lead Engineer / Builder** | _______________________ | _______________________ | ____-__-__ |
| **Practice Owner / Privacy Officer** | _______________________ | _______________________ | ____-__-__ |
| **Clinical Director (BCBA)** | _______________________ | _______________________ | ____-__-__ |
