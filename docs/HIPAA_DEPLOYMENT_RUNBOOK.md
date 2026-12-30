# Effective Behavioral Approach (EBA) — HIPAA Production Deployment Runbook

This runbook walks through deploying **Effective Behavioral Approach** professionally for real pediatric ABA clinics — **without any payment gateway yet** — using a split-origin HIPAA architecture:

- **Marketing Website (`yourbrand.com` — `public/website.html`)**: Hosted on **Vercel** (zero PHI, global static CDN).
- **Clinical SaaS Application (`app.yourbrand.com` — `server.js` + `public/app.js`)**: Hosted on **Google Cloud Run** backed by **Google Cloud SQL for PostgreSQL 16** under a signed **\$0 Google Cloud HIPAA BAA**.

---

## Step 1: Execute Your Upstream HIPAA BAAs (Before Any Real PHI)

1. **Google Cloud Platform (GCP) HIPAA BAA (\$0):**
   - Go to **Google Cloud Console → IAM & Admin → Settings / Compliance** (or Organization Compliance).
   - Review and electronically accept the **Google Cloud HIPAA Business Associate Agreement (BAA)** covering Cloud Run, Cloud SQL, Secret Manager, Cloud Logging, and Cloud Storage.
   - Keep a copy of the signed BAA confirmation for clinic procurement reviews.
2. **Keep Two Strictly Separate Environments:**
   - **Staging / Demo (`demo.yourbrand.com`):** Synthetic demo data only (Eleanor, Leon). Never enter real client names or DOBs here.
   - **Production (`app.yourbrand.com`):** Dedicated GCP project (`eba-clinical-prod`) with `EBA_PRODUCTION_MODE=1`. Zero demo users, zero hardcoded passwords, zero browser `localStorage` PHI caching.

---

## Step 2: Rehearse the clinical deployment on Google Cloud

Use the [production system design](PRODUCTION_SYSTEM_DESIGN.md) for provisioning, the synthetic rehearsal, and pilot acceptance. The [Terraform deployment guide](../infra/terraform/README.md) provisions the environment, stages an image by digest with a private Cloud SQL proxy, and opens the load balancer to approved testers. Use Terraform for the clinical rollout. The older shell script targets a different network and ingress model.

After attaching the HTTPS edge with access restricted to testers, verify the app with synthetic data:

```bash
curl --fail --silent --show-error https://app.yourbrand.com/api/health
node scripts/hipaa-preflight.js --url https://app.yourbrand.com
```

Confirm `"ok": true`, `"productionMode": true`, and `hipaa.clientVaultDisabled: true`. An MFA-authenticated platform administrator can also verify `"dbEngine": "postgres"` and `"persistentStorage": true`. Record the image digest, revision, database instance, deployment timestamp, and test evidence.

---

## Step 3: Split Your Custom Domains

| Domain | Target Host | Purpose | PHI? |
| :--- | :--- | :--- | :---: |
| `yourbrand.com` / `www.yourbrand.com` | Vercel (`public/website.html`) | Marketing, ROI Calculator, Pilot Inquiry Form | **No** |
| `app.yourbrand.com` | Google HTTPS load balancer → private-ingress Cloud Run | Live Multi-Tenant Clinical EHR & Data Collection | **Yes** |
| `demo.yourbrand.com` | Vercel or separate Staging Cloud Run | Synthetic Sales Sandbox (Optional) | **No** |

---

## Step 4: Activate Super-Admin 2FA Immediately

1. Sign into `https://app.yourbrand.com` with `SUPER_ADMIN_EMAIL` and `SUPER_ADMIN_PASSWORD`.
2. Follow the staff MFA setup screen, enter the setup key in your authenticator app, and verify the six-digit code.
3. Save the eight one-time recovery codes in the company password manager before continuing into the workspace.

---

## Step 5: White-Glove Pilot Clinic Onboarding (No Payment System Needed)

1. Execute your attorney-reviewed **Client HIPAA BAA + MSA** with the pilot clinic (via DocuSign/PDF or inside EBA's 21 CFR Part 11 e-signature vault).
2. In **HIPAA Security & Clinics HQ**, click **🏥 Provision New Pilot Clinic**:
   - Enter the clinic's legal name, Practice Owner's name & work email, and tier capacity caps (Starter/Growth/Enterprise).
   - EBA creates an isolated `clinic_id` tenant, issues a unique HMAC-SHA256 license key, and generates a **7-day single-use Owner Invite Link**.
3. Send the Owner Invite Link directly to the Practice Owner. When they accept:
   - They create their own HIPAA-compliant 12+ character password (no shared passwords!).
   - They complete MFA enrollment before opening the workspace, then invite their team and caregivers via **Invite Clinic Staff**. Invited staff also enroll before accessing clinical records.
4. Handle pilot invoicing offline via ACH/check until you decide to activate automated billing in a later phase.

---

## Step 6: Built-In HIPAA Technical Safeguards Verified in Code

- **Access Control (§164.312(a)(1)):** Strict `clinic_id` tenant isolation, RBAC, invite-only production onboarding, seat/client caps, and per-clinic Hard Lockout.
- **Automatic Logoff (§164.312(a)(2)(iii)):** Server-side revocable sessions (`user_sessions`) + **15-minute idle lock** (client warning at 13 min, automatic server & client logout at 15 min) + instant **"Revoke Sessions"** offboarding button for lost tablets or terminated staff.
- **Authentication (§164.312(d)):** 12+ char complex password policy in production + **mandatory RFC 6238 TOTP 2FA enrollment gate** for all clinic staff (`OWNER`, `ADMIN`, `BCBA`, `RBT`, `SUPER_ADMIN`) with DB-persisted replay defense, separate `EBA_MFA_ENCRYPTION_KEY` AES-256-GCM encryption at rest, admin 2FA reset, single-use 30-minute admin password reset links, and self-service password change.
- **BAA Execution & Record Retention:** Creating clients/appointments/sessions in production is blocked until the clinic's HIPAA BAA is executed (`baa_status === 'executed'`). Clients with clinical history cannot be hard-deleted (`403`) — use **Discharge & Archive** to preserve 6-year HIPAA & state pediatric retention records.
- **Minimum Necessary Access (§164.502(b)):** Production clients require explicit clinician assignments. Confirm caregiver authority under **Client Info → Caregiver portal access**.
- **Audit Controls & Portability (§164.312(b)):** Append-only `audit_logs` recording PHI reads (including roster, notes, schedules, timelines, and exports), logins, failed logins, CSRF blocks, MFA events, 403 denials, session revocations, and clinical edits (enforced immutable via PostgreSQL trigger). Includes filtered Audit Log CSV export and per-clinic portable JSON backup export. Monitor `EBA_AUDIT_WRITE_FAILED` for audit failures.
- **Caregiver portal:** BCBAs share approved stories to the verified caregiver account with an expiry. Staff can revoke the caregiver's access, and BCBAs can stop sharing individual stories. Production public story links are disabled.

---

## Step 7: Pre-Launch Backup Restore Drill (Required Before Clinic #1)

Before onboarding your first real client (and quarterly thereafter per SOP 6):
1. Run the automated restore drill helper (or perform manually in GCP Console → Cloud SQL → `eba-pg-prod` → Backups):
   ```bash
   export GCP_PROJECT_ID="eba-clinical-prod"
   export GCP_REGION="us-central1"
   export CLOUD_SQL_INSTANCE="eba-clinical-pg"
   bash scripts/gcp-backup-restore-drill.sh
   ```
2. Verify `schema_migrations` (versions `001` through `006`), `SELECT COUNT(*) FROM clinics;`, `SELECT COUNT(*) FROM audit_logs;`, and `trg_audit_logs_immutable`.
3. Confirm the temporary instance is deleted and paste the output row into [docs/compliance-binder/02-backup-restore-drill-log.md](compliance-binder/02-backup-restore-drill-log.md) (archived in your HIPAA Compliance Binder).
