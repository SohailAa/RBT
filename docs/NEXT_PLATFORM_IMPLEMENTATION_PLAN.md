# EBA implementation and rollout plan

**Status** · The application split and initial RBT field workflows are implemented locally. Staging deployment, physical-device acceptance, clinic-local scheduling verification, and the live rollback rehearsal are pending. The cloud project remains at the prelaunch foundation.

Read this with the [system design](NEXT_PLATFORM_SYSTEM_DESIGN.md). The plan keeps the current clinical workflows available throughout the migration.

## Phase 0. Confirm decisions and establish the baseline

**Owners** · Product owner, engineering, clinical lead, and privacy lead.

1. Confirm Google Cloud as the default provider, organization and project ownership with Azim, approved region, two environment hostnames, and the spending authority. Inventory Azim's resources read-only and confirm the existing project is separate. Reuse only approved resources that fit the target environment.
2. Confirm how clinic staff and caregivers use the current web application, the first pilot clinic, and the most used devices. Confirm the initial native audience is RBTs, with BCBA review, caregiver access, and billing on web for the first release.
3. Record the current route inventory, web asset dependencies, role matrix, application build behavior, migration ordering, deploy workflow, and actual environment variables. Capture the test baseline and browser screenshots using synthetic data.
4. Obtain agreement on the first mobile workflows, application owners, branch names, pilot success criteria, the cost ceiling for rehearsal, and who controls DNS and the BAA. Keep production credentials and personal data out of planning artifacts.

**Exit** · Approved decisions, baseline tests captured, and a reviewed map of routes and permissions. Apply only the foundation after cloud access and the dedicated target project are confirmed. Keep `deploy_database`, `deploy_revision`, and `deploy_edge` false. Local application implementation can start after design approval while cloud access is arranged.

## Phase 1. Split the web and API with compatibility intact

**Owners** · API and web engineering.

| Work | Deliverable and verification |
|---|---|
| Separate build outputs | Two independent images from the current repository. Web serves static assets with the app's headers and content-security policy. API starts without web assets and serves the route manifest. Separate processes also run locally for development and smoke tests. |
| Split routing | Route the exact API prefix and API descendants to the API. Keep the browser origin, login cookies, logout, CSRF defenses, portal, health, invitation acceptance, legacy story-link denial, and exports working through the new edge. Return API errors as JSON. Keep SPA fallbacks confined to web navigation. |
| Separate release versions | Replace the browser/API build-ID comparison with an independently versioned web asset manifest and explicit API compatibility. Test older active browser tabs against a newly deployed API and a new web build against the supported previous API. |
| Database readiness and roles | Extract migration execution into a serial job and validate schema versions at API startup. Ensure the private migration job's proxy lifecycle ends when the migration exits. Grant the runtime only required table access. Verify it can insert audit rows and cannot change or delete them or disable audit controls. |
| Document the first contract | Inventory existing routes and billing v1 compatibility. Add low-risk mobile contracts for session identity, assigned schedule and caseload, and define errors, pagination, dates, and version rules. Lock dependencies where separate builds depend on them. |

**Exit** · Independent image build verified locally. All existing SQLite and MemoryDB tests pass. PostgreSQL migration, security, and contract smoke tests pass. Browser desktop and tablet flows match the intended production behavior. Phase 1 does not require a visual rewrite or a mobile app to start.

## Phase 2. Provision synthetic staging and automate releases

**Owners** · Platform engineering and Azim or the approved cloud operator.

1. Evolve the existing Terraform foundation into per-environment state and separate release stacks. Reuse the network, Cloud SQL, Secret Manager metadata, registry, and monitoring modules where suitable. Add separate web and API service deployments and a two-target HTTPS URL map. Introduce least-privilege build, deploy, migration, and database identities. Keep Cloud Run direct URLs disabled.
2. Configure GitHub OIDC federation and protected refs. Prepare a branch and environment policy allowing automatic deployment after the reviewed branch merge. Bind cloud credentials to the intended repository and deploy environment. Use ephemeral credentials and approval for Terraform plans that create billable infrastructure or change exposure. Create runtime secret versions outside Terraform.
3. For the scheduled synthetic rehearsal, explicitly enable the private database and tester-restricted edge after cost and IAM review. Run the real Terraform plan, apply, build the images, route requests, and execute the first staging migration-and-deploy cycle. Publish the hostname after certificate and routing checks. Review current and proposed recurring spend.
4. Wire PR checks, `main` deployment, and a production rehearsal pipeline using saved release manifests. Add checks for dependency locking, secret leakage, API compatibility, Terraform drift, stale candidate revisions, and concurrent deployments. If any upload, migration, or health check fails, keep the prior staged traffic target.
5. Rehearse rollback, audit failure, Cloud SQL restore, and false-positive edge throttling. Record timings and incident owners. Verify edge client IP attribution, request-log redaction, permissions for GSM, and clinical egress. Pin approved IAM attributes and image digests.

**Exit** · A staging branch merge builds, tests, deploys, and runs synthetic smoke checks without manual server work. A web-only release and an API-only release each leave the other service's image unchanged. The team can recover a database into an isolated target and roll back a known-good release. The production deployment identity has no access to the synthetic database and vice versa.

## Phase 3. Prototype and build the native RBT pilot

**Owners** · Product design, React Native engineering, API engineering, and clinical lead.

### 3A. Design approval for the core experience

Deliver a clickable prototype of **Today**, **Live Session**, and **ABC Capture** for a phone and a tablet. Walk through one-handed use with an RBT using synthetic data. Validate tap targets, prompt readability, save feedback, accidental double taps, undo, and resume behavior. Use EBA colors and shared status tokens. Confirm responsive web improvements separately for the schedule and session screens.

### 3B. Establish secure API access

Create the Expo workspace and the versioned API client. Add a shared server-side auth service for existing clinic credentials, staff MFA, and revocable device sessions. Build native login with onboarding to the existing web enrollment flow. Add secure storage, foreground timeout, and logout. The approval gate includes hands-on token and access testing on iOS and Android. Simulate clinician deactivation, caregiver revocation where applicable, revoked clinics, replay, session expiry, and stale client versions.

### 3C. Deliver the first field workflow

1. **Today and caseload** · View approved appointments, assigned clients, clear empty states, refresh, and a status-aware clinical record summary.
2. **Active session** · Start, resume, pause, and end. Use persistent server timer state and a reliable last-confirmed timestamp. Show running state across web and mobile.
3. **Clinical logging** · Log skill trials, prompt levels, behavior events, and ABC observations. Support one-step undo with audit history. Prove a lost response, duplicate tap, or reconnect cannot duplicate an event or billable units.
4. **Handoff** · Show session completion and saved work. If the pilot needs quick draft notes, implement draft save and submit using the existing approval policy. Keep final signatures, complex assessments, caregiver workflows, admin, exports, and billing on web through the pilot.
5. **Disconnected behavior** · Display connection and save states distinctly. Keep unfinished send attempts in memory. Confirm the clinic's fallback procedure for an interruption. Review whether durable offline clinical work is worth a separate privacy and device-security effort.

**Exit** · Named synthetic participants finish representative sessions on physical iOS and Android devices. Tests cover compact phones, tablet split views, landscape, large text, screen readers, low-connectivity retry, and switching the same active session between web and mobile. Clinical observers approve the workflow and wording.

## Phase 4. Run the controlled pilot and promote

**Owners** · Clinical director, privacy/security lead, product owner, and release operator.

1. Review signed vendor and clinic agreements, the risk analysis, role and audit evidence, deployment/restore drills, and approved data retention and device procedures. Confirm budget and regional HA. Require clinical leadership approval before entering real patient data. Use a separate review gate for any expansion in pilot scope.
2. Rehearse an exact production release with synthetic data behind restricted access. Verify database grants, secrets rotation, WAF, direct ingress denial, no clinical cache, no raw PHI in telemetry, managed TLS, and alarm delivery. Confirm the Apple and Google testing accounts, signed builds, and store privacy information.
3. Approve a release manifest through the protected `production` branch. Deploy the backward-compatible API first, then web if changed. Keep old traffic available until the guard checks pass. Distribute the native app to pilot devices through the approved track.
4. Monitor first live sessions with an identified escalation owner. Record errors and usability feedback with synthetic reproduction. Expand role coverage or clinic count when the pilot acceptance criteria and support process are stable.

**Exit** · Confirmed live production health, first-clinic sign-off, a release record linking Git commit to deployed digests and schema, restoration evidence, and an assigned incident owner.

## Cross-phase acceptance checklist

| Area | Evidence required |
|---|---|
| Independent deployments | Frontend releases change only the web revision; backend releases preserve supported web and mobile clients. Correct API paths never fall through to the web service. Build outputs contain only their required files. |
| Clinical consistency | A trial saved from mobile appears on web, pause/resume moves between devices, undo preserves audit history, and signatures or billable units cannot be duplicated by retries. BCBA approval rules still apply. |
| Isolation and authentication | Two synthetic clinics test different tenants, caseloads, roles, caregiver grants, expired links, MFA, session expiry, and deactivation. API permissions are checked on both cookie and bearer requests. |
| Secret availability and privacy | Only authorized workloads resolve the required GSM secret versions. CI lacks runtime secrets. Health results and logs do not expose credentials or patient content. Secrets rotate with a tested recovery plan. |
| Release evidence | SQLite, MemoryDB, PostgreSQL, contract, end-to-end, Terraform, and mobile build checks where applicable. A known-good revision and schema migration state are recoverable. Rollout halts on failed smoke tests or thresholds. |
| Service and device behavior | Test latency and data availability under expected pilot load, connection limits, backup restore, disconnects, device revocation, accessible controls, and users on both phone and tablet. |

## Risks and decisions to track

| Risk | Planned response |
|---|---|
| Two deployables drift or move out of sync | Shared versioned contracts plus current and prior supported client testing. Promote a compatible manifest and keep deploy states separate. |
| Cloud Run cold starts or a synchronous database bridge slow live collection | Observe before raising concurrency. Set connection budgets, test warm and cold paths, and migrate the hot path to asynchronous queries if the pilot data warrants it. |
| Native retry creates duplicated clinical entries | Use durable idempotency and transactional guards. Test retries, parallel devices, app termination, and expired sessions. |
| Users expect offline operation | Design explicit loss-of-connectivity behavior and a clinic downtime procedure. Keep encrypted offline PHI handling as a separate approved initiative. |
| Infrastructure is managed but still incurs fixed baseline costs | Approve a real pricing estimate and capacity limits before apply. Use scale-to-zero staging and budget alerts. Review Cloud SQL HA, edge, backup, and logging separately. |
| Contract, BAA, operator access, or store accounts delay launch | Begin local app and contract work after approval. Assign owners for GCP and app-store accounts early. Keep synthetic work separate from live onboarding. |

## Review requested

Approve or revise these defaults before implementation:

1. **Cloud** · Google Cloud Run and Cloud SQL, with a dedicated project and Terraform. AWS remains an alternative if you want to standardize on it.
2. **Release** · `main` deploys staging and a protected `production` branch promotes staging-tested web and API artifacts.
3. **Mobile** · Same repository, Expo React Native for iOS and Android, RBT-first and online-first. Start with Today, caseload, live session, trial and ABC capture, and undo.
4. **Scope after approval** · Begin Phase 1 with separate web and API build targets, an inventory of the versioned contract, and regression tests. Cloud provisioning, real data, and store submissions follow their phase gates.

An approval can be as simple as **“Yes, start Phase 1 with these defaults.”**
