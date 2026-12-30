# EBA web, API, and mobile system design

**Status** · The web and API split, the RBT pilot workspace and the release configuration are implemented in the repository. The cloud project remains at the prelaunch foundation. Use the [split release runbook](SPLIT_DELIVERY_RUNBOOK.md) for the synthetic rehearsal and promotion steps.

## 1. Recommended decisions

| Decision | Recommendation |
|---|---|
| Web and API | Two independently deployable services, one clinical origin. The web service serves the browser application and static assets. The API service owns authentication, authorization, clinical rules, audit, and all database access. |
| Cloud | Keep Google Cloud. Use Cloud Run with request-based billing for both services and private Cloud SQL for PostgreSQL. Provision the environment through Terraform. |
| Mobile | Build a native iOS and Android app with Expo, React Native, and TypeScript. Reuse the API, terminology, and design tokens across platforms. |
| Repository | Keep one repo with separate build targets for the API, web, and mobile. Share a versioned API contract and client code. |
| Delivery | Pull requests run checks. Merges to `main` automatically deploy to staging. Merges to a protected `production` branch promote approved, previously tested releases. App Store and Play Store releases use a separate promotion workflow. |
| Secrets | Use Google Secret Manager for runtime secrets. Use GitHub OIDC for cloud access and GitHub environment secrets for CI-only credentials where federation is unavailable. |

**Why Cloud Run for EBA.** It gives us the operational model you want from Lambda — managed execution, autoscaling, and request-based billing — and runs EBA's existing Node HTTP server as a container. AWS Lambda with API Gateway and RDS PostgreSQL is a viable alternative. It would require adapting the HTTP handler to the Lambda integration, redesigning startup and connection handling, and verifying the AWS account and BAA. AWS recommends RDS Proxy for production Lambda connections. The existing GCP Terraform and private PostgreSQL design make Cloud Run the shorter path. Revisit AWS if the clinic requires AWS ownership or an agreed cost comparison favors a move. [Cloud Run overview](https://docs.cloud.google.com/run/docs/overview/what-is-cloud-run) · [Cloud Run billing settings](https://docs.cloud.google.com/run/docs/configuring/billing-settings) · [Lambda with Amazon RDS](https://docs.aws.amazon.com/lambda/latest/dg/services-rds.html) · [AWS HIPAA eligible services](https://aws.amazon.com/compliance/hipaa-eligible-services-reference/)

## 2. Request routing and cloud topology

```mermaid
flowchart LR
    W["Browser<br/>app.effectivebehavioralapproach.com"]
    M["React Native<br/>iOS and Android"]
    subgraph P["Dedicated Google Cloud project per environment"]
        E["Managed HTTPS edge<br/>Load balancer and Cloud Armor"]
        F["Cloud Run web<br/>HTML, CSS, JS, images"]
        A["Cloud Run API<br/>Node.js, access controls, audit"]
        J["Cloud Run migration job<br/>Separate deploy-time identity"]
        D[("Private Cloud SQL<br/>PostgreSQL")]
        S["Google Secret Manager"]
        I["Artifact Registry"]
        L["Cloud Logging and Monitoring"]
        E -->|"Web routes and assets"| F
        E -->|"/api and /api/*"| A
        A -->|"Private VPC and Cloud SQL Auth Proxy"| D
        J -->|"Private VPC and Cloud SQL Auth Proxy"| D
        S --> A
        S --> J
        I --> A
        I --> F
        A --> L
        D --> L
    end
    W -->|"HTTPS, same-origin cookie"| E
    M -->|"HTTPS, native session bearer"| E
```

Use one clinical hostname, subject to DNS ownership confirmation. The browser loads its assets from that origin and continues using relative API paths. Mobile uses the same origin and calls `/api/v1` directly. Independent deployment happens behind the edge. A separate API hostname remains an option if a partner integration or public API needs one. [Google Cloud URL maps](https://docs.cloud.google.com/load-balancing/docs/url-map) · [Serverless network endpoint groups](https://docs.cloud.google.com/load-balancing/docs/negs/serverless-neg-concepts)

| Route or asset | Target and behavior |
|---|---|
| `/`, HTML, and static assets | Web service. Serve the application shell and keep existing browser routes and deep links working. Cache content-hashed static assets. Revalidate the application shell so browser updates ship independently. |
| `/api` and `/api/*` | API service, including legacy web routes, mobile v1, health, login, MFA, and invitation acceptance. Preserve the path and request method. Clinical responses and credentials use `Cache-Control: no-store`. |
| Former public story paths | Preserve the production denial for legacy links. The signed-in caregiver portal serves approved content through the API. |
| Marketing and demos | A separate public site and synthetic environment. Marketing links to the clinical sign-in. Clinical routes, secrets, and patient data stay inside the clinical environment. |

Use separate serverless NEGs and backend services. Protect the API paths with Cloud Armor, restrict Cloud Run ingress to the load balancer, disable default service URLs, verify allowed hosts and proxy headers, and ensure the web fallback cannot swallow API failures. Route setup and account recovery through the clinical origin. Move new invitation and reset secrets out of URLs visible to request logs. Use a fragment-to-POST exchange or an equivalent reviewed flow, then clear the token from device history.

### Managed components and cost

- **Compute** · Start synthetic staging with zero minimum instances. Use the same in production if measured cold-start latency meets the clinical target. Configure separate instance and concurrency limits for web and API. Measure node event-loop delay and database connections under simultaneous sessions before increasing them.
- **Database** · Keep one authoritative relational record in private Cloud SQL. Use backups, point-in-time recovery, deletion protection, encrypted transport, and regional HA for real clinical use. Use separate runtime and migration database roles. Start with one region. Approve the backup location and test regional recovery before committing to an outage target.
- **Build and release** · GitHub Actions runs tests and orchestrates deployment. Artifact Registry stores immutable web and API images. Cloud Run Jobs runs one versioned migration at a time under a dedicated identity. Build and deploy identities receive only the permissions they need.
- **Operations** · Cloud Logging and Monitoring capture sanitized operational signals and send alerts. Cloud SQL remains the source for clinical audit events. Add alerts for audit writes, API errors, latency, saturation, failed migrations, backup health, unexpected authentication activity, and spending.
- **Costs** · Cloud Run can idle at zero instances. Cloud SQL compute, HA, backups, load balancing, Cloud Armor, and retained logs still need a budget. Price a synthetic rehearsal and a regional-HA pilot separately after region, data volume, traffic, and retention are confirmed. Configure budget alerts and autoscaling limits. Budget alerts do not guarantee a spending cap. [Cloud Run pricing](https://cloud.google.com/run/pricing) · [Cloud SQL pricing](https://cloud.google.com/sql/pricing)

### Before there are active users

Apply just the prelaunch Terraform foundation in the separate GCP project. Keep the database, Cloud Run revisions, public edge, and Cloud Armor unprovisioned. This avoids idle application compute, Cloud SQL instance charges, and hourly public forwarding-rule charges. Small state and artifact storage or API usage charges can still apply. Continue using local development, synthetic CI, and local review builds. Enable a private database and a restricted edge only for a scheduled rehearsal with an approved budget.

Google's standard Cloud SQL can be stopped manually, but it stays unavailable until started and storage charges continue. Google Cloud SQL Developer edition can auto-pause, but it lacks private networking and backup and recovery and cannot be created by Terraform. Firestore is usage-based, but this app's SQL data model, migrations, access controls, and clinical and billing transactions would require redesign and revalidation. Keep PostgreSQL and defer provisioning. If automatic idle database scaling is a strict requirement after real users are onboarded, revisit the database choice before signing a production cost commitment. [Cloud SQL start and stop](https://docs.cloud.google.com/sql/docs/postgres/start-stop-restart-instance) · [Cloud SQL Developer edition](https://docs.cloud.google.com/sql/docs/postgres/ai-assisted-coding-and-cloud-sql) · [Firestore pricing](https://cloud.google.com/firestore/pricing) · [Cloud load balancing pricing](https://cloud.google.com/vpc/network-pricing)

### Environment and ownership

Use a dedicated production project in the approved organization. Use a separate synthetic staging project, separate identity federation rules, separate Secret Manager secrets, different database users, and separate Terraform state. Use restricted, versioned remote state and validate plans in CI. Check the signed BAA and eligible services for the actual deployment, including the HTTPS edge, logs, backups, and future integrations. Keep real patient data out of build systems, staging, screenshots, issue trackers, and app-store review accounts. [Google Cloud HIPAA guidance](https://docs.cloud.google.com/docs/security/compliance/hipaa) · [HHS cloud and BAA guidance](https://www.hhs.gov/hipaa/for-professionals/special-topics/health-information-technology/cloud-computing/index.html)

## 3. API, data integrity, and authentication

### The shared API

Preserve existing browser endpoints during migration. Some billing endpoints already use `/api/v1`. Extend that namespace intentionally and record new and existing versioned contracts in OpenAPI. Generate TypeScript request and response types. Web and mobile use a shared client where practical, with platform-specific authentication and secure storage adapters. The API is authoritative for clinic, client, caseload, role, license, and clinical approval rules.

| First mobile capability | Contract expectation |
|---|---|
| Account and session | Sign in and complete MFA, read the current role and assigned clinic, refresh, and sign out. Friendly errors use stable codes. |
| Schedule and caseload | Date-windowed appointments and paginated assigned clients. Return only fields needed for the selected view. |
| Active session | Read server-confirmed timer state, start or resume, pause, and end. Store timer state in PostgreSQL so it survives reloads and device changes. |
| Clinical entries | Record trials, behavior observations, and ABC events. Return the saved record and stable ID. Undo uses the same server policy and audit history as web. |
| Submissions | Save and submit draft notes when in scope. Continue BCBA approval and export workflows on web for the first pilot. |

Proposed additions include `GET /api/v1/me`, `GET /api/v1/appointments`, `GET /api/v1/clients`, `GET /api/v1/sessions/{id}`, and scoped writes such as `POST /api/v1/sessions/{id}/trials` and `POST /api/v1/sessions/{id}/abc`. Confirm exact paths against the existing router before adding them. Web and mobile adapters call the same service functions for a clinical action, including validation, writes, and audit events. Return stable error codes for access denied, MFA required, session ended, stale version, invalid input, and service outage.

Use backward-compatible changes within v1. Add fields safely, version breaking behavior, and define a minimum mobile version policy before retiring compatibility. Remove browser auto-reload dependence on the API build identifier by versioning browser assets separately and testing current and previous supported clients. Use server IDs and ISO timestamps. Store timezone-aware scheduling data and render clinic-local time. Give important writes an idempotency key scoped to actor, clinic, and operation. Store the outcome with the clinical write so retries after a lost response return the original result and do not duplicate trials, signatures, or billing units. Test concurrent edits and state transitions with transactions and explicit conflict responses.

Move migration execution out of service startup. The migration job applies tracked, backward-compatible versions under a privileged database role. A normal API revision checks required versions and fails readiness when the database or mandatory schema is unavailable. The runtime role gets required clinical DML, authorized audit reads and inserts, and no schema or audit mutation privilege. Load-test the current synchronous worker bridge. Keep it for the compatibility split if it meets targets, then convert high-traffic access to asynchronous pooled queries in a measured change. [Cloud SQL Auth Proxy](https://docs.cloud.google.com/sql/docs/postgres/connect-auth-proxy)

### Web and native sessions

- **Web** · Keep existing HTTPS, HttpOnly, secure same-origin cookies and staff MFA. Keep CSRF checks for cookie-authenticated writes. The standalone web service has no database credentials. Strip cookie and authorization headers on the web-service route at the edge, and verify that the API route retains them. Set browser clinical cookies explicitly and test logout across the split. Keep real users' clinical content out of shared caches and browser persistent storage.
- **Mobile** · Start with first-party login against the existing clinic accounts over TLS. Reuse the same password, MFA challenge, recovery and account lockout rules through a shared backend auth service. Add native-specific endpoints that issue short-lived opaque access tokens and rotating refresh tokens only after required factors are verified. Store token hashes and revocable per-device sessions server-side. Keep access tokens in memory and refresh credentials in platform secure storage. Mobile holds no privileged app secret. Logout, staff deactivation, lost-device revocation, and idle lock apply to both platforms. Staff can complete initial enrollment and account recovery on the clinical web flow for the first mobile release.
- **Token handling** · Proposed defaults are five-minute access tokens, an eight-hour absolute shift session, and the existing 15-minute clinical idle lock. Refresh on foreground use and serialize refresh calls. Reject replay server-side and require reauthentication after lost or invalid credentials. Clear in-memory views at sign-out and require a session check when returning from the background. Test secure-storage behavior on real devices, including reinstall and device migration. If EBA later adopts SSO, evaluate an approved identity provider and use system-browser authorization code with PKCE. [Expo SecureStore](https://docs.expo.dev/versions/latest/sdk/securestore/) · [Expo authentication guidance](https://docs.expo.dev/guides/authentication/)

### Clinical and privacy boundaries

Use synthetic fixtures exclusively for engineering. Keep the initial app **online-first**. Explicitly show a disconnected state, pending versus saved actions, and last confirmed data. Keep retry state in memory, preserve authoritative timer state on the server, and offer clinic-approved downtime procedures. A durable on-device PHI queue is a separate decision that needs device policy, encryption, revocation, retention, and conflict-resolution review. Avoid PHI in push notifications, analytics, crash payloads, OS app-switcher previews where feasible, and release screenshots. Keep exports and caregiver functions on managed paths. Test account revocation and clinic isolation across both transports. Document clinical interruption and audit-outage behavior.

## 4. One repository, three release targets

Recommended logical structure after an incremental split:

```text
apps/
  api/               Node API and clinical services
  web/               Responsive web workspace, HTML/CSS/JS
  mobile/            Expo React Native, TypeScript
packages/
  api-contract/      OpenAPI, compatibility tests, generated types
  api-client/        Shared transport and endpoint wrappers
  design-tokens/     Color, type roles, spacing, and semantic states
infra/terraform/     Environment modules and service release stacks
.github/workflows/  CI, staging releases, production promotion, mobile release
```

Start by producing separate images from today's layout. Move files only when build and test boundaries are explicit. Use workspaces once mobile and shared packages exist. Keep the API runtime lightweight and pin its dependencies; isolate Expo dependencies to the mobile workspace. Maintain distinct owners and change-based builds for each target. Reconsider a separate mobile repo if ownership or access boundaries diverge enough to justify independent contract releases. [Expo monorepo support](https://docs.expo.dev/guides/monorepos/) · [Expo builds in a monorepo](https://docs.expo.dev/build-reference/build-with-monorepos/)

## 5. Mobile product and responsive web design

- **RBT mobile pilot** · Start with Today, assigned clients, and a focused active session. Show the current session, elapsed time, and save state at a glance. Make trial logging, prompt selection, and undo easy to reach with one hand. Capture ABC events through a short guided sheet with clear submission feedback. Use subtle haptics and text labels for clinical states.
- **Responsive layout** · On phones, use a compact bottom navigation and a persistent session action area. On tablets, use a list-and-detail layout with a stable trial or ABC panel. Respect safe areas, larger text, landscape use, screen readers, and reduced motion. Design around 44-point iOS and 48-dp Android touch targets. Use VoiceOver and TalkBack on physical devices.
- **Visual system** · Keep EBA's identity and define semantic tokens for hierarchy, focus, destructive actions, and clinical status. Prototype Today, Live Session, and ABC capture before implementation. Use generous spacing, legible typography, sparse surfaces, and a consistent clinical vocabulary. Each state needs a usable empty, loading, denied, and disconnected view.
- **Web continuity** · Preserve the BCBA, owner, and billing workflows. Validate the existing interface on desktop, tablet, and narrow phone widths. Improve responsive patterns and accessibility incrementally while the native app is built. Keep deep administrative screens and exports on the web until mobile usage evidence warrants them.
- **Release** · Start with controlled iOS and Android testing. Use synthetic screenshots and test accounts for build and review systems. Complete Apple privacy disclosures and Google Play health and data safety disclosures before submissions. Choose clinic-managed distribution or public store availability with the clinic. Keep store promotion separate from API and web releases. [Expo build profiles](https://docs.expo.dev/build/eas-json/) · [Apple App Privacy Details](https://developer.apple.com/app-store/app-privacy-details/) · [Google Play Health apps declaration](https://support.google.com/googleplay/android-developer/answer/14738291)

## 6. Delivery, secrets, and service objectives

| Event | Pipeline |
|---|---|
| Pull request | Lint, syntax and contract checks, current SQLite and MemoryDB tests, PostgreSQL integration, preview mobile tests when touched, Terraform checks, and dependency and secret scanning. Use synthetic data. |
| Merge to `main` | Build affected targets once. Record image digests, contract version, migration version, and commit in a release manifest. Deploy staging automatically and run edge and clinical smoke checks. |
| Merge to protected `production` | Promote the exact staging-tested artifacts from a reviewed release manifest. Serialize production deployments. Run the schema job, deploy compatible API revision and then web as applicable, test the candidate, and shift traffic. Keep the known-good revisions available. |
| Mobile release | Build signed release candidates from a reviewed tag. Promote internal builds after device and privacy checks. Release through the approved store track or clinic distribution channel. |
| Infrastructure change | Review Terraform plan separately from routine app releases. Keep foundation and independently promoted service configurations in separate state. The release workflow updates approved image and traffic inputs in the service stacks without granting foundation or billing permissions to routine app deploys. |

Use Workload Identity Federation bound to the GitHub repository, environment, and authorized branch or workflow. Use separate least-privilege cloud identities for build, migration execution, web release, API release, and Terraform administration. Store runtime credentials, session and MFA keys, and vendor credentials in GSM and pass only references and approved versions to Cloud Run. Store non-sensitive endpoint and project identifiers in environment variables. Pin runtime secret versions for predictable rollouts. Rotate the session signing key separately from the MFA encryption key and rehearse both changes. GitHub environment secrets are for CI-only signing or integration credentials; web bundles, Expo public config, Terraform state, and build output contain no runtime secrets. Confirm the GitHub plan supports the chosen deployment controls. [GCP Workload Identity Federation](https://docs.cloud.google.com/iam/docs/workload-identity-federation-with-deployment-pipelines) · [Cloud Run secrets](https://docs.cloud.google.com/run/docs/configuring/services/secrets) · [GitHub deployment environments](https://docs.github.com/en/actions/how-tos/deploy/configure-and-manage-deployments/control-deployments)

Pilot targets to validate with the clinic are p95 under 500 ms for warm clinical reads and saves under normal load, under two seconds for the first cold clinical action, 99.9% service availability, a 15-minute recovery point, and a four-hour recovery time for a recoverable incident. Track cold starts and patient-data service errors separately. Prove these targets with synthetic load, outage, and restore drills. Roll back traffic to a known-good compatible image digest. Restore data into a separate private target only through the incident runbook. [Cloud Run rollouts and rollback](https://docs.cloud.google.com/run/docs/rollouts-rollbacks-traffic-migration)

The [implementation plan](NEXT_PLATFORM_IMPLEMENTATION_PLAN.md) defines the work sequence, acceptance checks, and approval gates.
