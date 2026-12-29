# Annual HIPAA Security Risk Analysis (SRA) & Risk Management Plan

> **HIPAA Requirement (`45 CFR §164.308(a)(1)(ii)(A)` & `(B)`):** Conduct an accurate and thorough assessment of potential risks and vulnerabilities to the confidentiality, integrity, and availability of electronic Protected Health Information (ePHI), and implement security measures sufficient to reduce risks to a reasonable and appropriate level. Review **annually** and after any major infrastructure or architecture change.

**Organization:** Effective Behavioral Approach (EBA)  
**Assessment Period:** `YYYY-MM-DD` to `YYYY-MM-DD`  
**HIPAA Security Officer:** `____________________________`  
**Production Environment:** Google Cloud Run (`eba-clinical-prod`) + Google Cloud SQL PostgreSQL 16 (Private VPC) + Google Secret Manager  
**Upstream BAA:** Google Cloud HIPAA BAA (Executed Date: `YYYY-MM-DD`, stored in `01-Upstream-Cloud-BAAs/`)

---

## 1. System & ePHI Data Flow Inventory

| Component | Stores / Processes ePHI? | Encryption in Transit | Encryption at Rest | Access Boundary |
|---|---|---|---|---|
| **Marketing Site (`yourbrand.com`, Vercel)** | **No** (Zero PHI) | TLS 1.2+ / HSTS | N/A | Public static marketing only |
| **Sales Sandbox (`demo.yourbrand.com`)** | **No** (Synthetic only) | TLS 1.2+ / HSTS | N/A | Isolated from production; zero real PHI policy |
| **Clinical App (`app.yourbrand.com`, Cloud Run)** | **Yes** (In-memory processing only) | TLS 1.2+ / HSTS | Ephemeral container; no local DB | Dedicated least-privilege SA (`eba-cloudrun-sa`), non-root container |
| **Cloud SQL PostgreSQL 16 (`eba-pg-prod`)** | **Yes** (Primary ePHI store) | `/cloudsql/` Unix socket + `--require-ssl` | AES-256 disk + encrypted backups + AES-256-GCM MFA secrets | Private VPC IP only (`--no-assign-ip`), deletion protection, 30-day PITR |
| **Google Secret Manager** | **No** (Secrets only) | TLS 1.2+ | AES-256 | Per-secret `secretAccessor` IAM binding |
| **Clinician Tablets / Browsers** | **View-only** (`localStorage` PHI cache hard-disabled in prod) | TLS 1.2+ / HSTS | Device passcode / MDM (Clinic responsibility) | 15-min idle auto-logoff + revocable `user_sessions` + mandatory 2FA |

---

## 2. Implemented Safeguards Verification Summary

### Technical Safeguards (`45 CFR §164.312`)
- **Access Control (`§164.312(a)(1)`):** Strict `clinic_id` multi-tenant isolation, 6-role RBAC (`SUPER_ADMIN`, `OWNER`, `ADMIN`, `BCBA`, `RBT`, `PARENT`), invite-only production signup, minimum-necessary Care Team assignment (zero auto-assign of RBTs in production), BAA execution gate (`BAA_REQUIRED`), and license lockout.
- **Automatic Logoff (`§164.312(a)(2)(iii)`):** 15-minute idle lock (13-min warning + server-side expiration) and 1-click session revocation (`Revoke`) / account deactivation (`Deactivate`).
- **Audit Controls (`§164.312(b)`):** Append-only `audit_logs` enforced by PostgreSQL trigger `trg_audit_logs_immutable` (blocks `UPDATE`/`DELETE`), capturing PHI reads, exports, logins, failed attempts, 2FA events, CSRF blocks, 403 denials, and clinical writes; CSV export available.
- **Integrity (`§164.312(c)(1)`):** Parameterized SQL, CSRF origin checks, signed BCBA SOAP note immutability, Discharge & Archive retention lock (prevents hard-deletion of clinical histories).
- **Authentication (`§164.312(d)`):** 12+ character complex password policy, mandatory RFC 6238 TOTP 2FA enrollment gate for all staff, DB-backed replay protection, dedicated `EBA_MFA_ENCRYPTION_KEY`, single-use 30-min password reset tokens.
- **Transmission Security (`§164.312(e)(1)`):** HTTPS/HSTS enforced, CSP, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer` on shared caregiver links, `EBA_DISABLE_NETWORK_FIREBASE=1` blocking non-BAA third-party auth/DB calls.

### Administrative & Physical Safeguards (`45 CFR §§164.308, 164.310`)
- [ ] Signed Google Cloud HIPAA BAA archived in Compliance Binder.
- [ ] Attorney-reviewed Client BAA, MSA, and Clinical EULA executed with every live clinic.
- [ ] Pre-launch `scripts/hipaa-preflight.js` passed with 0 failures.
- [ ] Pre-launch & quarterly Cloud SQL Backup Restore Drills executed and logged (`02-backup-restore-drill-log.md`).
- [ ] Super-Admin 2FA enrolled and 8 recovery codes stored in encrypted company password manager.
- [ ] Monthly audit log & 2FA compliance reviews scheduled (SOP 6).
- [ ] CI automated HIPAA & multi-tenant regression suite (`.github/workflows/ci-hipaa.yml`) green on `main`.

---

## 3. Threat & Risk Assessment Matrix

*Scoring: Likelihood (1=Low, 2=Medium, 3=High) × Impact (1=Low, 2=Medium, 3=High) → Risk Score (1–2 Low, 3–4 Moderate, 6–9 High).*

| ID | Threat / Vulnerability | Existing Controls | L | I | Score | Residual Risk Action / Owner | Target Date | Status |
|---|---|---|---|:-:|:-:|---|---|---|
| R-01 | Compromised staff password or phishing | Mandatory 2FA enrollment gate, 12+ char policy, rate limiting, failed-login audit trail | 2 | 3 | 6 → **2** (Mitigated) | Verify 100% 2FA adoption monthly (SOP 6) | Ongoing | Mitigated |
| R-02 | Lost or stolen clinic iPad / phone | Zero browser `localStorage` PHI cache, 15-min idle lock, 1-click Revoke/Deactivate | 2 | 3 | 6 → **2** (Mitigated) | Clinics enforce tablet passcodes & MDM remote wipe (SOP 3) | Per clinic | Mitigated |
| R-03 | Cross-tenant PHI leakage (IDOR) | Strict `clinic_id` filtering across all routes, automated cross-tenant tests in CI | 1 | 3 | 3 → **1** (Mitigated) | Require green `ci-hipaa.yml` before every prod deploy | Ongoing | Mitigated |
| R-04 | Departed employee retains access | Same-day `Deactivate` button immediately revokes sessions (`401`) & blocks login (`403`) | 2 | 3 | 6 → **2** (Mitigated) | Practice Owner follows SOP 2 same-day checklist | Ongoing | Mitigated |
| R-05 | Database corruption or ransomware | Private VPC-only Cloud SQL, deletion protection, daily backups + 30-day PITR | 1 | 3 | 3 → **1** (Mitigated) | Execute quarterly restore drill (`02-backup-restore-drill-log.md`) | Quarterly | Active |
| R-06 | Brute-force / DDoS against login or share links | PostgreSQL-backed `rate_limits` store + Cloud Run concurrency caps | 2 | 2 | 4 → **2** (Moderate) | Add Google Cloud Armor WAF as clinic count scales beyond pilot | Phase 2 | Planned |
| R-07 | Real PHI accidentally entered in demo sandbox | Separate domains (`app.` vs `demo.`), zero-PHI EULA clause, banner separation | 2 | 3 | 6 → **2** (Mitigated) | Reinforce rule during Clinic #1 Launch Call (Stage C) | Per clinic | Mitigated |
| R-08 | Accidental `ROTATE_MFA_KEY=1` during deploy | Script guards `eba-mfa-encryption-key` from `ROTATE_SECRETS=1` | 1 | 2 | 2 → **1** (Low) | Follow SOP 6 deploy rule; never set `ROTATE_MFA_KEY=1` unintentionally | Ongoing | Mitigated |

---

## 4. Annual Sign-Off

| Role | Name | Signature | Date |
|---|---|---|---|
| **HIPAA Security Officer** | | | |
| **Platform Founder / Technical Lead** | | | |
