# 05 — Pre-Launch Checklist & Sign-Off (Effective Behavioral Approach)

**Document Version:** 1.0  
**Target Environment:** Production HIPAA Cloud (`EBA_PRODUCTION_MODE=1` + Managed PostgreSQL with TLS + Signed Cloud BAA)

---

## 5.1 Technical & Security Proof Checklist

| # | Requirement | Proof / Evidence | Status |
|---|---|---|---|
| 1 | **01 Security Rules** — Parameterized SQL, input bounds, `escJs`/`escJsonAttr` XSS hardening, CSP/security headers, MFA AES-256-GCM encryption at rest, zero hardcoded secrets/models in git or `public/` | Code audit + `test.js` Stage 2A suite + CI Secret & Public-Asset Hygiene Guard | **Verified** |
| 2 | **02 Login Rules** — Role RBAC, 15-min idle lock, fail-closed revocable 4-part tokens, RFC 6238 MFA with single-use challenge burn & TOTP replay defense, Firebase prod block, invite-only signup | `test.js` (`RBAC`, `HIPAA 2FA/MFA`, `Session Revocation`, `Stage 2A Auth & Session Hardening`) | **Verified** |
| 3 | **03 Data Rules** — Strict multi-tenant `clinic_id` isolation (incl. per-clinic `schedule_config`), HMAC-signed demo vault with sensitive-table stripping, PostgreSQL TLS adapter, BAA/MSA/EULA contracts | `test.js` (`Multi-Tenant PHI Isolation`, `Stage 2A Signed Vault Integrity`, `PostgreSQL Production Adapter`) | **Verified** |
| 4 | **04 Threat Map** — All 29 cross-clinic & caseload IDOR write/read routes blocked (`403`), double-sign replay blocked (`409`), RBT `minutes_override` blocked (`403`), POST story PIN + rate-limit (`429`), static jail & default-deny `firestore.rules` | `test.js` (`Security Audit Patches 1–5` + `Stage 2A Regression Suite`, 100% pass on SQLite & MemoryDB) + `firebase deploy --only firestore:rules --dry-run` | **Verified** |
| 5 | **Clinical Guardrails** — AI drafts locked behind BCBA sign-off, CMS 8-minute unit rule, BACB 5% supervision radar, recurring schedule conflict/buffer/holiday/auth previews, Carol Gray 10.2 Living Social Stories | `test.js` (`Recurring Calendar`, `Session KPI Spec`, `BCBA Co-Sign`, `Living Social Stories`) | **Verified** |
| 6 | **Responsive Web, Mobile QA & SEO Launch Guard** — Desktop (`1440px`) and phone (`390px`) layouts verified; `robots.txt`, `sitemap.xml`, canonical tags, JSON-LD, and Vercel security headers configured | `seo-launch-guard` audit + `vercel.json` + real browser screenshot review | **Verified** |

---

## 5.2 Production Cutover Checklist (Complete Before First Real Client PHI)

- [ ] Provision managed HIPAA-eligible PostgreSQL instance (Google Cloud SQL / AWS RDS) under a signed Cloud BAA and run `migrations/001_hipaa_postgres_schema.sql`, `migrations/002_reauth_reports.sql`, `migrations/003_hipaa_production_hardening.sql`, and `migrations/004_clinical_staff_profiles.sql`.
- [ ] Set `EBA_PRODUCTION_MODE=1`, `DATABASE_URL` (with TLS), `SESSION_SECRET` (≥32 chars), and a **distinct** `EBA_MFA_ENCRYPTION_KEY` (≥32 chars) in Cloud Secret Manager.
- [ ] Run `node scripts/hipaa-preflight.js --url "https://app.yourbrand.com"` and verify 0 failures.
- [ ] Confirm mandatory staff 2FA enrollment gate, executed BAA gate, minimum-necessary Care Team assignment, and Archive/Discharge retention are active.
- [ ] Confirm demo sandbox endpoints and demo login shortcuts are hidden (`GET /api/config/public` returns `productionMode: true`).
- [ ] Configure shared WAF (Cloud Armor) in front of `/api/login`, `/api/auth/mfa/verify`, and `/s/:token` alongside the built-in PostgreSQL `rate_limits` store.
- [ ] Execute counter-signed B2B MSA, HIPAA BAA (`45 CFR §164.504(e)`), and Clinical EULA with the onboarding Practice Owner.
- [ ] Enable automated daily encrypted database backups and verify restore drill.

---

## 5.3 Launch Sign-Off

| Role | Name | Signature / Approval | Date |
|---|---|---|---|
| **Lead Engineer / Builder** | _______________________ | _______________________ | ____-__-__ |
| **Practice Owner / Privacy Officer** | _______________________ | _______________________ | ____-__-__ |
| **Clinical Director (BCBA)** | _______________________ | _______________________ | ____-__-__ |
