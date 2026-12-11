# 03 — Data Rules (Effective Behavioral Approach)

**Document Version:** 1.0  
**Compliance Alignment:** HIPAA Privacy & Security Rules (`45 CFR Parts 160 & 164`), `45 CFR §164.504(e)` Business Associate Agreement (BAA), 21 CFR Part 11 Electronic Signatures, BACB Ethics Code.

---

## 3.1 What Data the Platform Keeps

| Data Category | Stored? | Protection & Scope |
|---|---|---|
| **Staff Identity** (name, email, role, clinic_id, MFA status) | Yes | Scoped to `clinic_id`; salted password hashes; TOTP secret never exposed after setup |
| **Pediatric Client Clinical Record** (vitals, communication, sensory profile, crisis plan, goals, DTT/NET trials, ABC logs, BIPs, SOAP notes, CPT authorizations, schedules) | Yes (Production Cloud SQL only) | Tenant-isolated by `clinic_id` + `clientOr403` RBAC on every read/write; **strictly zero real PHI in demo sandboxes or git** |
| **Immutable Audit Logs** (`PHI_READ`, `ACCESS_DENIED`, `START_SESSION`, `COSIGN_NOTE`, `CREATE_RECURRING_SERIES`, `UPDATE_APPOINTMENT`) | Yes | Append-only per `clinic_id` with actor, role, IP, timestamp, and entity reference |
| **Caregiver Shared Social Stories** (`/s/:token`) | Approved text only | Expiring tokens (default 14 days, max 90), optional rate-limited PIN, `no-referrer`, `noindex` |
| **Credit Card / Bank Account Numbers** | **Never stored** | Self-serve payment processing is intentionally disabled (`paymentsDisabled: true`); invoicing is offline |
| **Social Security Numbers (SSN)** | **Never stored** | Not collected anywhere in the schema |

---

## 3.2 How Data Is Processed, Encrypted, and Deleted

1. **In Transit:** All production traffic uses HTTPS / TLS 1.2+ with HSTS (`Strict-Transport-Security: max-age=31536000; includeSubDomains`). PostgreSQL connections enforce TLS (`ssl: { rejectUnauthorized: true }` when configured via `DATABASE_URL`).
2. **At Rest:** Production HIPAA deployment runs on managed PostgreSQL (Google Cloud SQL / AWS RDS) with AES-256 disk & automated backup encryption under a signed Cloud BAA. Local SQLite (`eba.db`) and Vercel `MemoryDB` are restricted exclusively to synthetic zero-PHI development and preview demos.
3. **Client Vault Sync Disabled in Production:** Browser-side vault hydration (`POST /api/firebase/sync`) is automatically disabled when `EBA_PRODUCTION_MODE=1` so zero PHI is cached in browser `localStorage`.
4. **Retention & Deletion:**
   - **Clinical & Audit Records:** Retained for at least **6 years** from date of creation or last effective date (or longer per state pediatric medical-record statutes, typically until age 18–21).
   - **Clinic Offboarding:** Upon written Practice Owner request, the clinic's full structured dataset (CSV/JSON clinical export) is delivered securely and tenant records are purged from active tables and rotated out of backups per the BAA retention schedule.
   - **Shared Caregiver Links:** Automatically expire after their configured window (`1–90` days) and immediately return `HTTP 410 Gone`.

---

## 3.3 Regulatory Jurisdiction Matrix

| Jurisdiction | Governing Framework | Platform Readiness |
|---|---|---|
| **United States (Federal)** | HIPAA Privacy/Security/Breach Notification Rules, 21 CFR Part 11, CMS 8-Minute Rule | BAA template, dual co-sign locks, audit trails, 15-min idle lock, MFA, tenant isolation implemented |
| **United States (State Pediatric Laws)** | State medical-record retention (e.g., CA CCPA/CMIA, NY, TX pediatric retention through age of majority) | Clinic-configurable retention & export; BAA governs state-specific retention addenda |
| **International Expansion (Future)** | GDPR (EU) / UK GDPR / PIPEDA (Canada) | Requires regional database residency (EU/CA Cloud SQL region) and DPA addendum prior to onboarding outside the US |
