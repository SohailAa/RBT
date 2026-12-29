# Effective Behavioral Approach (EBA) — Clinic Onboarding & HIPAA Go-Live Requirements

**Audience:** Practice Owners, Clinical Directors (BCBAs), and Clinic HIPAA Privacy/Security Officers  
**Estimated Time to Go-Live:** 1–2 weeks from executed agreement to first real patient session  
**Document Version:** 1.0 · **Date:** December 2026

> **Important Rule:** Zero real patient information (names, DOBs, diagnoses, insurance IDs, or session notes) may be entered into any demo or sandbox environment. Real patient data (PHI) is entered **only** after your clinic's dedicated HIPAA production workspace is provisioned and your Business Associate Agreement (BAA) is fully executed.

---

## Onboarding Roadmap at a Glance

| Phase | Owner | Target Window | Goal |
|---|---|---|---|
| **Phase 1: Legal, Compliance & Hosting** | Practice Owner + EBA | Days 1–3 | Execute MSA/BAA/EULA, designate HIPAA Officer, provision isolated production environment |
| **Phase 2: Security & Device Readiness** | Clinic Admin + All Staff | Days 3–5 | Prepare tablets/browsers, install authenticator apps, confirm policies |
| **Phase 3: Clinical & Scheduling Data Prep** | BCBA + Admin | Days 4–8 | Gather staff roster, client profiles, CPT auths, caseload mappings, goals & schedules |
| **Phase 4: Verification, Training & Sign-Off** | Both Teams | Days 8–10 | Pre-flight check, backup restore drill, staff 2FA enrollment, training & Go-Live sign-off |

---

## Phase 1 — Legal, Compliance & Hosting Prerequisites

- [ ] **Execute Commercial & HIPAA Agreements**
  - Counter-signed **Master Subscription Agreement (MSA)**
  - Executed **HIPAA Business Associate Agreement (BAA)** (`45 CFR §164.504(e)`)
  - Accepted **Clinical End-User License Agreement (EULA)**
  - *Built-in guardrail:* EBA enforces electronic execution in-app and automatically **blocks client, appointment, and session creation** until your clinic's BAA is marked executed.
- [ ] **Designate a Clinic HIPAA Privacy & Security Officer**
  - One named point of contact responsible for approving new staff invites, reviewing audit exports, managing lost-device reports, and overseeing staff offboarding.
- [ ] **Provision Isolated Production Environment (Separate from Demo)**
  - Hosted on **Google Cloud Run + Cloud SQL for PostgreSQL 16** under Google Cloud's **$0 HIPAA BAA**.
  - Dedicated private database with daily encrypted backups, 30-day Point-in-Time Recovery (PITR), and tenant-isolated access.
  - **Typical pilot infrastructure cost:** **~$15–$35/month** (scale-to-zero Cloud Run + `db-f1-micro` or `db-g1-small` Cloud SQL; scales smoothly as your caseload grows).
  - *Note:* Standard demo/marketing links use synthetic data only and never touch your production workspace.

---

## Phase 2 — Security & Device Readiness

### Staff Account & Authentication Rules
- [ ] **One Unique Account Per Person** — Shared logins (e.g., `frontdesk@clinic.com` or shared iPad logins) are strictly prohibited under HIPAA.
- [ ] **Invite-Only Onboarding** — Public sign-up is disabled in production. Staff join exclusively through single-use, 7-day invitation links issued by your Practice Owner or Administrator.
- [ ] **Mandatory Two-Factor Authentication (2FA)** — Every clinic staff member (`Owner`, `Admin`, `BCBA`, `RBT`) must install an RFC 6238 authenticator app (**Google Authenticator**, **Authy**, **1Password**, or **Microsoft Authenticator**) before accessing any patient record.
  - Each user must store their **8 one-time recovery codes** securely (e.g., clinic password manager—never taped to a tablet or written on a sticky note).
- [ ] **HIPAA Password Policy** — Minimum **12 characters** including uppercase, lowercase, number, and special character.
- [ ] **Automatic 15-Minute Idle Lock** — Inactive sessions show a warning at 13 minutes and automatically lock and clear screen state at 15 minutes (active therapy timers stay safely saved on the server).

### Clinic Tablet & Workstation Hygiene Checklist
- [ ] Every clinic tablet/laptop has a **screen passcode/biometric lock** and auto-lock enabled.
- [ ] Operating systems and web browsers (Chrome, Safari, or Edge) are updated to current supported versions.
- [ ] Clinic/home Wi-Fi uses **WPA2/WPA3 encryption**; staff avoid unencrypted public Wi-Fi without a VPN.
- [ ] Staff policy prohibits saving screenshots, photos, or exported CSVs of patient data to personal camera rolls, personal email, or unapproved cloud drives.
- [ ] Lost/stolen device & termination protocol documented: contact the Practice Owner/Admin immediately for **1-click Session Revocation** or **Account Deactivation**.

### Built-In Technical Safeguards Included with EBA
- **Encryption:** TLS 1.2+/HSTS in transit; AES-256 disk, backup, and MFA-secret encryption at rest.
- **Zero Browser PHI Caching:** Local browser storage caching of clinical records is disabled in production.
- **Immutable Audit Trail:** Append-only database logs (enforced at the PostgreSQL trigger level) capturing PHI reads, exports, logins, failed attempts, 2FA events, CSRF blocks, and access denials—with one-click CSV export.
- **Records Retention & Portability:** Clients with clinical history cannot be hard-deleted; use **Discharge & Archive** to satisfy HIPAA 6-year and state pediatric retention requirements. Full clinic data export (JSON/CSV) available anytime.
- **Clinical Guardrails:** AI-drafted notes, BIPs, and Social Stories remain in `draft` status until approved/co-signed by a BCBA. Shared caregiver story links expire automatically and support PIN protection.

---

## Phase 3 — What Your Clinic Needs to Prepare (Data Checklist)

Have these items ready in a secure location before live onboarding begins:

### 1. Staff Roster
- [ ] Full name and credentials (e.g., `MS, BCBA, LBA` or `RBT`)
- [ ] Unique work email address for each staff member
- [ ] Assigned role: `OWNER`, `ADMIN`, `BCBA`, or `RBT`

### 2. Client Intake Profiles (Per Child)
- [ ] Full name, date of birth, primary diagnosis
- [ ] Parent/guardian name, emergency contact name & phone
- [ ] Service address(es), school/clinic setting details, arrival/meeting-point instructions
- [ ] Communication modality (vocal, PECS, AAC, sign)
- [ ] Sensory profile, reinforcer hierarchy, known triggers/setting events, and safety/crisis protocol

### 3. Insurance & Active Authorizations
- [ ] Payer name, plan type, member ID, prior authorization number, copay/coverage details
- [ ] Active **CPT codes** (`97151`, `97153`, `97155`, `97156`) with exact approved units and expiration dates
- [ ] Current balance of already-used units (if migrating mid-authorization period)

### 4. Minimum-Necessary Caseload Mapping (`45 CFR §164.502(b)`)
- [ ] Exact list of **which RBTs** are assigned to each client (*new production clients default to zero assigned RBTs until explicitly mapped*)
- [ ] Caregiver/parent email addresses to link each `PARENT` account **only** to their own child's portal

### 5. Clinical Plans & Schedules
- [ ] Active skill acquisition goals (domain, baseline, mastery criterion, prompt hierarchy)
- [ ] Target behaviors for reduction (operational definition, onset/offset, examples/non-examples, measurement type)
- [ ] Current Behavior Intervention Plans (BIPs) and task analyses (if applicable)
- [ ] Recurring weekly session schedules (days, times, clinician, setting, buffer/drive time)
- [ ] Agency holidays, clinician unavailability/PTO, and drive-time pay/mileage rates (if using sequential drive-time tracking)

---

## Phase 4 — Pre-Launch Verification & Go-Live Sign-Off

### Technical & Operational Verification
- [ ] **EBA Team:** Automated HIPAA pre-flight check passed (`scripts/hipaa-preflight.js` — 0 failures)
- [ ] **EBA Team:** Cloud SQL backup & restore drill completed and logged in the SRA binder
- [ ] **Practice Owner:** Completed initial sign-in, 2FA enrollment, and recovery-code storage
- [ ] **Practice Owner:** Electronically signed MSA, HIPAA BAA, and Clinical EULA inside the platform
- [ ] **All Staff:** Accepted invite links, set 12+ character passwords, and completed mandatory 2FA enrollment
- [ ] **Clinical Lead (BCBA):** Entered first pilot client(s), verified real CPT auths, assigned specific RBTs, and tested one sample workflow (start session → log trial/ABC → end session → RBT submit note → BCBA co-sign)
- [ ] **Caregiver Portal (Optional):** Verified linked parent account can view only their own child's approved goals and shared social stories

### Shared Responsibility Summary

| Responsibility | EBA Platform | Your Clinic |
|---|---|---|
| Encrypted cloud hosting, PostgreSQL DB, TLS, AES-256 & daily backups | **Owned** | — |
| App-level RBAC, tenant isolation, mandatory 2FA gate, 15-min idle lock & immutable audit logs | **Owned** | — |
| BAA with cloud infrastructure provider (Google Cloud) | **Owned** | — |
| Executing client BAA/MSA, designating Privacy/Security Officer | Shared | **Owned** |
| Inviting authorized staff only, verifying RBT-to-client assignments | — | **Owned** |
| Deactivating departed staff & reporting lost devices promptly | Tooling provided | **Owned** |
| Device passcodes, clinic Wi-Fi security, staff HIPAA training & internal SRA | — | **Owned** |
| Entering accurate CPT auths, reviewing AI drafts & BCBA co-signing SOAP notes | Guardrails provided | **Owned** |
| Reviewing audit log exports & maintaining written HIPAA/breach policies | Export tool provided | **Owned** |

---

## Go-Live Sign-Off

By signing below, both parties confirm that all technical, legal, and operational prerequisites above are complete and the clinic is approved to begin entering real patient PHI into the EBA production environment.

| Role | Printed Name | Signature | Date |
|---|---|---|---|
| **Practice Owner / HIPAA Privacy Officer** | ______________________________ | ______________________________ | ____ / ____ / ______ |
| **Clinical Director (BCBA)** | ______________________________ | ______________________________ | ____ / ____ / ______ |
| **EBA Implementation Lead** | ______________________________ | ______________________________ | ____ / ____ / ______ |

*Note: This checklist is an operational readiness guide and does not constitute legal advice. Your clinic should confirm compliance with any additional state-specific pediatric health record or payer rules.*
