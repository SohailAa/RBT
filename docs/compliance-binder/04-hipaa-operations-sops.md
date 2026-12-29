# Effective Behavioral Approach (EBA) — Clinic #1 Launch Call & Ongoing HIPAA SOPs

This operational playbook implements **Stage C (Clinic #1 Guided Launch Call)** and **Part 2 (Ongoing HIPAA Standard Operating Procedures 1–6)** using EBA's built-in controls.

---

## Part 1 — Stage C: Guided 60–90 Min Clinic #1 Launch Call Runbook

### Pre-Call Gate (Confirm Before Dialing In)
- [ ] Healthcare attorney approved Client BAA, MSA, and Clinical EULA.
- [ ] Practice Owner counter-signed BAA + MSA (or ready to e-sign inside EBA).
- [ ] `node scripts/hipaa-preflight.js --url "https://app.<yourbrand.com>"` returned **0 failures**.
- [ ] Stage B Cloud SQL Backup Restore Drill completed and logged in [02-backup-restore-drill-log.md](02-backup-restore-drill-log.md).
- [ ] Super-Admin 2FA enrolled and 8 recovery codes stored in password manager.

### Minutes 0–10: Provision Isolated Tenant (EBA Founder)
1. Sign into `https://app.<yourbrand.com>` as Super-Admin.
2. Open **Security & Provisioning → `+ Provision Clinic`**.
3. Enter:
   - Clinic Legal Name
   - Practice Owner Full Name & Work Email
   - Tier / Client Cap & Seat Cap
   - **BAA checkbox:** Leave **Offline BAA/MSA Already Executed** *unchecked* to capture in-app electronic signature, or *check* it if already counter-signed via DocuSign/PDF.
4. Click **Provision** and send the generated **7-day single-use Owner Invite Link** directly to the Practice Owner over a verified channel.

### Minutes 10–25: Practice Owner Setup (15 min)
1. Owner clicks the invite link → sets a unique **12+ character complex password**.
2. Owner completes the **Mandatory 2FA Enrollment** screen using Google Authenticator / 1Password / Authy / Microsoft Authenticator.
3. Owner saves all **8 one-time recovery codes** in the clinic password manager (never on sticky notes or shared chat).
4. If BAA was not pre-marked executed offline: Owner opens **Security & Team Access → Legal & BAA** and clicks **Execute All 3 Agreements** (MSA, HIPAA BAA, Clinical EULA) — unlocks real client creation.

### Minutes 25–40: Staff Rollout (15 min)
1. Owner opens **Security & Team Access → Invite Clinic Staff**.
2. Invite each **BCBA, RBT, Admin**, and (optionally) **Parent** using their individual work/personal email (zero shared accounts).
3. Each staff member opens their 7-day single-use invite link, creates a 12+ character password, and completes **mandatory 2FA enrollment** on their own phone/authenticator app.

### Minutes 40–70: Initial Clinical Setup (30 min with Clinical Director / BCBA)
1. Create the first real client profile(s) with complete demographics, communication modality, sensory profile, triggers, reinforcer hierarchy, and crisis protocol.
2. Enter real payer **CPT authorizations** (`97151`, `97153`, `97155`, `97156`) with exact approved units and expiration dates.
3. Open **Client Info → Care Team & Parent Portal Access** and explicitly assign **only** that child's treating RBTs (and link their Parent account, if used) per HIPAA Minimum Necessary (`45 CFR §164.502(b)`).
4. Add active skill acquisition goals, target behavior operational definitions, Behavior Intervention Plans (BIPs), and recurring weekly appointments.

### Minutes 70–90: End-to-End Dry Run & Go-Live Sign-Off (15–20 min)
1. Execute one complete clinical workflow together:
   - Start session → log 1 skill trial + 1 ABC event → end session → RBT submits draft SOAP note → BCBA reviews & co-signs → confirm authorized CPT units deducted accurately.
2. Collect signatures on **Page 4** of [EBA_Client_Onboarding_Requirements.pdf](../EBA_Client_Onboarding_Requirements.pdf) and archive in your Compliance Binder (`02-Executed-Client-Agreements/`).

---

## Part 2 — Ongoing HIPAA Standard Operating Procedures (SOPs)

### SOP 1: Hiring & Onboarding a New Clinician
1. Practice Owner/Admin opens **Security & Team Access → Invite Clinic Staff**, enters the clinician's unique work email and role (`BCBA`, `RBT`, `ADMIN`), and delivers the 7-day single-use link securely.
2. Clinician sets a unique 12+ character password and completes mandatory 2FA enrollment (saving 8 recovery codes securely).
3. BCBA/Owner assigns **only** the clinician's authorized clients under each client's **Client Info → Care Team & Parent Portal Access**.
4. Admin/BCBA completes the clinician's credential profile (BACB cert #, CPR, background check) in **Team / Staff Profiles**.

### SOP 2: Offboarding a Departing Staff Member (Same Day)
1. Practice Owner/Admin opens **Security & Team Access → Staff 2FA Status, Offboarding & Access Control**.
2. Click **Deactivate** on the departing staff member — immediately revokes all active browser/tablet sessions (`401 ACCOUNT_DISABLED`) and blocks future logins (`403`).
3. Reassign any upcoming recurring appointments on the **Schedule** and remove them from all client **Care Teams**.
4. Confirm company devices are returned and no PHI remains on personal devices.

### SOP 3: Lost or Stolen Clinic Tablet / Phone
1. **Immediate Containment (within minutes):** Click **Revoke** (or **Deactivate**) for that clinician in **Security & Team Access** — forces instant server-side logout across all devices.
2. **Device Wipe:** Trigger remote wipe via Apple MDM / Find My / Android Enterprise.
3. **Audit Verification:** Export the clinician's recent activity via **HIPAA Audit Trail → Export Audit CSV** to verify whether any unauthorized PHI access occurred between device loss and revocation.
4. **Documentation:** Log the incident in the **Security Incident Log** below and archive in the HIPAA Compliance Binder (`07-Incident-and-Breach-Response/`).

### SOP 4: Forgotten Password or Lost 2FA Authenticator Phone
- **Forgotten Password:** Owner/Admin verifies the user's identity out-of-band (phone/video/in-person), clicks **Reset Link** next to the staff member in **Security & Team Access**, and sends the **30-minute single-use `/?reset=...` link** over a verified channel. Setting a new 12+ char password automatically revokes all prior sessions.
- **Lost 2FA Device:**
  - *Option A:* User signs in once using one of their **8 recovery codes**, then sets up a new authenticator app.
  - *Option B:* Owner/Admin verifies identity out-of-band and clicks **Reset 2FA** (immediately revokes active sessions and forces fresh 2FA enrollment on next sign-in).
- **Self-Service Password Rotation:** Any signed-in user can rotate their password anytime via sidebar **Account & 2FA**.

### SOP 5: Discharging a Client or Clinic Offboarding
- **Client Discharge (Never Hard-Delete):** Open **Client Info → Discharge & Archive**. EBA blocks hard deletion for clients with clinical history so SOAP notes, trials, ABC logs, and audit trails remain preserved for HIPAA 6-year and state pediatric retention laws. Archived records remain inspectable via **Show Archived** and can be restored if the child returns.
- **Clinic Offboarding / Data Portability:**
  1. Owner (or Super-Admin) clicks **Export Clinic Backup (JSON)** in **Security & Team Access** to generate a tenant-only archive (zero password hashes, zero MFA secrets, zero cross-tenant data).
  2. Deliver the archive via an encrypted channel and obtain written receipt confirmation.
  3. Follow the executed BAA's retention & data-destruction schedule and record a Certificate of Destruction in the Compliance Binder.

### SOP 6: Routine Maintenance, Audit Reviews, Deployments & Suspected Breach Response

#### Monthly Review (15 min — Owner / Privacy Officer)
1. Open **Security & Team Access → HIPAA Audit Trail → Export Audit CSV**.
2. Inspect for spikes or anomalies in `DENIED`, `LOGIN_FAILED`, `MFA_FAILED`, `CSRF_BLOCKED`, or unexpected after-hours `PHI_READ` / export events.
3. Confirm **100% staff 2FA adoption** and confirm zero terminated staff remain `active`.
4. Record completion in the **Monthly Audit Review Log** below.

#### Quarterly Disaster Recovery Test (20 min — Platform Operator)
1. Run `bash scripts/gcp-backup-restore-drill.sh` (or GCP Console manual restore drill).
2. Verify `schema_migrations` (`001`–`004`), `clinics`, `audit_logs`, and `trg_audit_logs_immutable`.
3. Confirm temporary instance deletion and log date + duration in [02-backup-restore-drill-log.md](02-backup-restore-drill-log.md).

#### Deploying Code Updates to Production
1. Run both local regression suites sequentially before pushing:
   ```bash
   node test.js
   VERCEL=1 node test.js
   ```
2. Push clean commits to `main` and confirm GitHub Actions CI (`.github/workflows/ci-hipaa.yml`) is **green**.
3. Re-run `bash infra/gcp-hipaa-deploy.sh` (idempotent — preserves Cloud SQL database, credentials, `SESSION_SECRET`, and `EBA_MFA_ENCRYPTION_KEY`).
   > **CRITICAL:** **Never** set `ROTATE_MFA_KEY=1` unless intentionally forcing every user across all clinics to re-enroll 2FA!
4. Run `node scripts/hipaa-preflight.js --url "https://app.<yourbrand.com>"` and verify **0 failures**.

#### Suspected PHI Breach Response (`45 CFR Part 164 Subpart D`)
1. **Contain Immediately:** Revoke or deactivate affected accounts in **Security & Team Access**.
2. **Preserve Evidence:** Export relevant audit logs (`GET /api/audit-logs/export` or **Export Audit CSV**) and preserve Google Cloud Logging records (do not alter or delete logs).
3. **Escalate Promptly:** Notify your **HIPAA Privacy Officer** and **healthcare legal counsel** immediately to perform the statutory 4-factor risk assessment and evaluate HIPAA Breach Notification Rule (`45 CFR §§164.400–414`) timelines (and any stricter state breach laws).
4. **Notify Covered Entity (Clinic):** Follow the notification window specified in your executed Client HIPAA BAA.

---

## Operational Logs (Archive Completed Copies in Encrypted Binder)

### Monthly Audit & 2FA Compliance Review Log

| Month (YYYY-MM) | Reviewer | Staff 2FA % | Terminated Staff Audited? | `DENIED` / `LOGIN_FAILED` / `MFA_FAILED` / `CSRF_BLOCKED` Findings | Action Taken |
|---|---|:-:|---|---|---|
| | | | [ ] | | |
| | | | [ ] | | |
| | | | [ ] | | |

### Security Incident / Lost-Device / Breach Log

| Date (UTC) | Incident Type (Lost Device / Unauth Access / Breach Assessment) | Affected Account / Clinic | Containment Time (Revoke/Wipe) | Audit CSV Exported? | Legal / Privacy Officer Notified? | Resolution & Follow-Up |
|---|---|---|---|:-:|---|---|
| | | | | [ ] | [ ] | |
| | | | | [ ] | [ ] | |
