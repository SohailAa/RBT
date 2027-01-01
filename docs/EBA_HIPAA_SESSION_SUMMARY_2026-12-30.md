# Effective Behavioral Approach (EBA / RBT) — HIPAA Compliance Audit, Branch Split & Session Summary

**Date:** December 30, 2026  
**Repository:** `https://github.com/SohailAa/RBT`  
**Demo Branch (`main` — untouched):** `b550061` (live on `https://rbt-sepia.vercel.app`)  
**HIPAA Hardening Branch (new):** `hipaa-production-ready`  
**Privacy Notice:** This document contains **zero real patient health information (PHI)**. Live Firestore references are limited to structural metadata only.

---

## 1. Executive Summary

- **Live Repo & Hosting Reconciled (`main` at `b550061`):** Rebased 4 local architecture commits (split web/API runtime, separated PostgreSQL migrations & RBT field API, Expo mobile pilot, split Cloud Run/GitHub Actions) cleanly on top of the live Vercel Billing Module MVP commit (`bd9128e`), hardened Firebase/Firestore sync for the 25 `rcm_*` tables and `BILLER` role, and deployed updated `firestore.rules` to Firebase project `rbt-sepia-aba`.
- **Live Firestore Audit (`rbt-sepia-aba`):** Confirmed **only 1 client record** exists in Cloud Firestore (`workspaces/default/tables/clients`; no top-level `clients` collection, no other workspaces, and zero clients in `deletedIds`). No additional client records were added by Durriya Anwar (`durriya2008@live.com` appears only in `users` as a `BCBA` account). No sensitive PHI fields were transcribed.
- **Database & Hosting Decision:** The current Vercel Hobby + Firebase demo stack is **not** HIPAA-compliant and must never store real PHI. Real clinical production runs on **Google Cloud Run + Private Cloud SQL for PostgreSQL 16** under Google Cloud's \$0 HIPAA BAA (Terraform rollout flags remain `false` until approved).
- **Separate Branch Created (`hipaa-production-ready`):** All HIPAA technical-safeguard and zero-fake-metrics code changes were implemented and verified on the separate `hipaa-production-ready` branch so `main` (`b550061`) and the live promotional demo (`rbt-sepia.vercel.app`) remain completely untouched and frozen.

---

## 2. Live Vercel & Firebase Findings

| Component | Current State | HIPAA Status |
| --- | --- | --- |
| Vercel Project (`rbt`) | `https://rbt-sepia.vercel.app` (Hobby plan, Node 24.x, `b550061`, 0 runtime errors) | Demo only (no BAA on Hobby/Pro) |
| Firebase Project (`rbt-sepia-aba`) | Auth (Identity Toolkit) + Cloud Firestore (`nam5`), updated `firestore.rules` deployed | Demo only (non-BAA Identity Toolkit + serialized JSON table snapshots) |
| GCP Prelaunch Foundation | `eba-clinical-c0e876` (VPC, Artifact Registry, Secret Manager containers, state bucket; Cloud SQL/Run/LB kept **off**) | Ready for staged synthetic rehearsal once budget is approved |
| Separate HIPAA Branch | `hipaa-production-ready` (branched off `b550061`) | Code-level technical safeguards verified locally |

### Firestore Audit Summary (Metadata Only)
- **Top-level collections:** `users` (5 docs) and `workspaces` (`default` only).
- **Total clients:** `1` (`workspaces/default/tables/clients`; last updated `2026-12-28T03:29:00Z` by `owner@eba.test`). Zero other clients exist anywhere in Firestore.
- **RCM billing tables (`rcm_*`):** `0` rows across all 20 synced keys.
- **Staff accounts:** Durriya Anwar (`durriya2008@live.com`, `BCBA`) and Aazim Sohail (`aazimsohail@gmail.com`, `BCBA`) are listed alongside demo accounts in `users`.
- **Follow-up note for demo sync:** Existing `/users/*` docs and `/workspaces/default` in `rbt-sepia-aba` predate `clinicId` tenant scoping; if you continue using the demo workspace with synthetic data, backfill `clinicId: 1` so strict `firestore.rules` permit writes. If the single client record in the demo refers to a real patient, stop entering PHI immediately and move to the HIPAA GCP stack.

---

## 3. Why Migration Is Required for HIPAA Compliance

1. **No BAA on Vercel Hobby:** Vercel offers HIPAA BAAs only on Enterprise plans.
2. **Non-BAA Auth & Client Vault on Demo Stack:** Standard Firebase Auth (Identity Toolkit) is outside Google Cloud's HIPAA BAA, and Sandbox mode caches JSON snapshots in browser `localStorage`.
3. **Target Production Stack (Already Built in Repo):** Google Cloud Run (split `web` and `api` containers, private ingress, Cloud Armor) + **Private Cloud SQL for PostgreSQL 16** (Regional HA, encrypted backups + PITR, immutable `audit_logs` trigger, restricted runtime DB role) with `EBA_PRODUCTION_MODE=1`.
4. **Clean Cutover Rule:** Do **not** migrate demo Firestore blobs into HIPAA production. Provision production PostgreSQL empty (zero `@eba.test` users, zero demo clients) and onboard clinics via single-use invites after BAAs are signed.

---

## 4. App & Website Hosting Scaling Roadmap

| Surface | Target Host | Domain Example | PHI? | Scaling Approach |
| --- | --- | --- | --- | --- |
| Public Marketing Website (`public/website.html`) | Vercel | `yourbrand.com` | No | Global static CDN, low/zero cost |
| Synthetic Sales Demo | Vercel + Firebase (`main` / `demo` branch) | `demo.yourbrand.com` | No (synthetic only) | Isolated from real clinics |
| Clinical Web UI (`apps/web/Dockerfile`) | Google Cloud Run (behind HTTPS LB + Cloud Armor) | `app.yourbrand.com` | No DB creds | Independent container deploys, scales 0 to N |
| Clinical API (`Dockerfile.api`, Web + Expo Mobile) | Google Cloud Run (Direct VPC egress) | `app.yourbrand.com/api/*` | Yes | Request-based autoscaling sized to DB connection pool |
| Clinical Database | Private Cloud SQL (PostgreSQL 16) | Private VPC only | Yes | Regional HA, SSD autoscaling, PITR, read replicas as clinics grow |

**Rollout Phases:**
1. **Now ($0 GCP spend):** Keep Cloud SQL, Cloud Run, and the load balancer **off** (`deploy_* = false`). Accept Google Cloud's $0 HIPAA BAA on the GCP org/billing account and confirm custom domains.
2. **Stage 1 — Synthetic Staging Rehearsal:** Separate staging GCP project with a ZONAL Cloud SQL instance, Cloud Armor IP allowlist, GitHub OIDC (`staging` environment), migration job, rollback & restore drills, and signed Expo iOS/Android pilot builds.
3. **Stage 2 — HIPAA Production Launch (Clinic #1):** Dedicated production GCP project with Regional HA Cloud SQL, pinned Secret Manager versions, monitoring alerts (`EBA_AUDIT_WRITE_FAILED`, DB/backup/error alerts), `hipaa-preflight.js` pass, Super-Admin 2FA, and signed clinic BAA + MSA.
4. **Stage 3 — Multi-Clinic Scale:** Set `warm_instances = 1` on the API service to remove cold starts during active sessions, scale `max_instances` alongside PostgreSQL pool limits, and convert high-frequency clinical paths (`trials`, `abc_logs`, `sessions`) from the synchronous worker bridge to async pooled queries as concurrency grows.

---

## 5. HIPAA & Zero-Fake-Metrics Code Changes (`hipaa-production-ready`)

Every fake review, fabricated metric, and demo default has been removed from production paths and restricted strictly to the promotional demo (`DEMO_MODE && !PRODUCTION_MODE`):

1. **Zero Fake Reviews / Fabricated Clinical & Billing Metrics (`server.js`, `public/app.js`, `public/website.html`):**
   - Replaced hardcoded RBT review quote and `100%` fidelity score with actual latest row from `fidelity_ioa_logs` (`null` / `''` when none).
   - Replaced hardcoded BCBA average `100%` fidelity / `92%` IOA with real means from clinic-scoped `fidelity_ioa_logs` (`null` when empty).
   - Replaced fabricated ABC trend (`-25%`, `'Decreasing'`, `'Escape / Avoidance'`) and fake `10:00 AM` peak window with `null` when `caseloadAbcSummary.total === 0`.
   - Replaced hardcoded `avgTurnaroundHours: 2.4` with real mean of `bcba_signed_at - end` (`null` when none) and `realizationRate: 100` with `null` when 0 sessions exist.
   - Changed missing staff compliance fallback from `'active_verified'` to `'pending_verification'`, and missing production license fallback to fail-closed (`allAgreementsSigned: false`, `status: 'pending'`, `paymentStatus: 'pending'`).
   - Updated `buildClientBillingSnapshot` to read real `rcm_patient_insurance`, `rcm_payers`, `rcm_payer_plans`, and `rcm_authorizations` rows (masking member ID as `••••last4`, returning `'Not on file'` / `'Verify via eligibility check'` in production instead of fabricated BlueCross IDs and `id % 2` copays).
   - Updated `public/app.js` KPI cards to render `—` / `'No observations recorded yet.'` for `null` values, added a persistent amber warning banner in non-production demo mode (**`SYNTHETIC DEMO SANDBOX — DO NOT ENTER REAL PATIENT INFORMATION (PHI).`**), and hid/blocked `#presentation` and `#facility` routes in `productionMode`.
   - Labeled `public/website.html` interactive preview and ROI calculator as illustrative/modeled sample data and made `directLogin()` redirect to `/` when `productionMode === true`.
2. **Cross-Clinic Dashboard Leak Fixes (`server.js`):**
   - Scoped `bcbaTodaySessions` strictly by `clinicClientIds` and `canSeeClient(u, a.client_id)`.
   - Scoped `taskAnalysesList` strictly by `clinicClientIds` (and `assignedClientIds` for RBTs).
3. **Trusted Edge Client IP (`server.js`, `infra/terraform/revision.tf`):**
   - Updated `extractClientIp(req)` to prefer IPv4/IPv6-validated `X-EBA-Client-IP` when `PRODUCTION_MODE` or `EBA_TRUST_EDGE_IP_HEADER=1` is set (matching `infra/terraform/edge.tf`), and added `EBA_TRUST_EDGE_IP_HEADER = "1"` to `revision.tf`.
4. **URL-Safe Fragment Invite/Reset Tokens & Hashed Invites at Rest (`server.js`, `public/app.js`, `migrations/010_hipaa_hardening.sql`):**
   - Added `migrations/010_hipaa_hardening.sql` adding `staff_invites.token_hash` (unique index) plus production indexes on `audit_logs(clinic_id, ts DESC)` and `user_sessions(user_id, revoked_at)`.
   - Switched generated links to `/#invite=...` and `/#reset=...` URL fragments (never transmitted in HTTP request logs), hashed invite tokens with SHA-256 (empty plaintext `token` in production), added POST-body endpoints (`POST /api/invites/inspect`, `POST /api/invites/accept`, `POST /api/auth/password-reset/inspect`, `POST /api/auth/password-reset/confirm`), and returned `410` on legacy URL-path token routes in `PRODUCTION_MODE`.
   - Updated `public/app.js` to read fragment tokens, immediately scrub URLs via `history.replaceState`, and use the POST-body endpoints.
5. **Zero Third-Party Requests on Clinical Origin & Logout Hygiene (`public/index.html`, `lib/http-headers.js`, `server.js`):**
   - Removed Google Fonts `<link>` tags from `public/index.html`.
   - Tightened production CSP in `lib/http-headers.js` to `style-src 'self' 'unsafe-inline'` and `font-src 'self' data:` (zero external hosts).
   - Added `Clear-Site-Data: "cache", "storage"` header on `POST /api/logout`.
6. **RCM BAA Gate, Complete Audit Logging, Domain-Event Scrubbing & Vercel Prod Guard (`server.js`, `lib/rcm/service.js`, `lib/rcm/private-pay.js`):**
   - Added `assertClinicBaaExecuted(u)` on every patient/financial write route under `/api/v1/*`.
   - Expanded `PHI_EXPORT` classification (`export-csv`, `edi`, `837p`, `-report`, `billing-snapshot`, `clinics/:id/export`, `audit-logs/export`, `goal-summary`) and `isPhiReadAuditPath`.
   - Scrubbed patient/subscriber/recipient free-text fields from `rcm_domain_events.payload_json` when `isProductionMode()` is true.
   - Added fail-closed boot guard refusing `ON_VERCEL && PRODUCTION_MODE` without `EBA_VERCEL_BAA_EXECUTED=1`.
   - Passed `clinicId` and `role` on the remaining non-prod post-write `FB.firestorePushSnapshot` hook and added `native_sessions` / `field_mutations` to `CLIENT_VAULT_BLOCKED_TABLES`.
7. **Pre-Flight Verifier Upgrade (`scripts/hipaa-preflight.js`):**
   - Dynamically checks every migration returned by `PG.listMigrationFiles()` (`001`–`010`), verifies zero third-party Google Fonts links or external CSP domains on `/`, and verifies `/s/probe-token` returns `410`.

---

## 6. Verification Results (Branch: `hipaa-production-ready`)

| Check | Result |
| --- | --- |
| `node test.js` (Native SQLite — clinical, HIPAA, RCM 1.0, Billing MVP, Stage 3 zero fake metrics, cross-clinic isolation, `X-EBA-Client-IP`, fragment+POST invites, `Clear-Site-Data`, CSP) | **ALL PASSED** |
| `VERCEL=1 node test.js` (Stateless MemoryDB) | **ALL PASSED** |
| `node --test scripts/test-split.js scripts/test-native-sessions.js` | **PASSED (4/4)** |
| `bash scripts/test-cloud-release.sh` | **PASSED** |
| `apps/mobile` `npm run typecheck` | **PASSED** |
| `terraform -chdir=infra/terraform fmt -check -recursive` | **PASSED** |
| Syntax checks (`node --check` on all modified JS modules) | **PASSED** |

*Note: All GCP Terraform rollout flags (`deploy_database`, `deploy_revision`, `deploy_edge`, `deploy_split_web`, `enable_native`, `allow_public_traffic`) remain `false`.*

---

## 7. Next Steps (Non-Code HIPAA Gates)

1. Confirm whether the single client record in `rbt-sepia-aba` is synthetic test data or a real patient (if real, pause demo use immediately and accelerate GCP launch).
2. Execute the **$0 Google Cloud HIPAA BAA** in GCP Console.
3. Approve a scheduled synthetic staging rehearsal (per `docs/SPLIT_DELIVERY_RUNBOOK.md`) with a separate staging project, ZONAL Cloud SQL, DNS, GitHub OIDC, restore drill, and signed physical-device Expo mobile tests.
4. Before onboarding real patient data, complete attorney-reviewed clinic BAAs/MSAs, Risk Analysis, and `docs/compliance-binder/` operational sign-offs, then promote `hipaa-production-ready` → `main` → protected `production` branch.
