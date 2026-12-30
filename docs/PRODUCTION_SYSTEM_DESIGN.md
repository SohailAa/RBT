# EBA production system design

**Recommendation.** Run the existing Node.js application as a single service on Google Cloud Run, backed by regional Cloud SQL for PostgreSQL 16. Keep clinic and caregiver traffic on the same clinical origin and put Google Cloud’s external HTTPS load balancer and Cloud Armor in front of it. Start with one U.S. region and one pilot clinic. Use a dedicated organization-owned clinical project, a separate synthetic environment, and a separate public marketing site.

Google’s BAA applies to eligible services used under the agreement. The clinic and EBA still own the application controls, operating procedures, and risk analysis. Review the current covered-products list for every service in the PHI path, including edge, database, secrets, logs, backup destinations, and any future integrations. [Google Cloud HIPAA guidance](https://docs.cloud.google.com/docs/security/compliance/hipaa) · [HHS guidance on cloud computing](https://www.hhs.gov/hipaa/for-professionals/special-topics/health-information-technology/cloud-computing/index.html)

## 1. Topology and trust boundaries

```mermaid
flowchart LR
    U["Clinic staff and verified caregivers"]
    P["Public marketing and synthetic demo"]
    subgraph GCP["Dedicated clinical Google Cloud project"]
        L["Clinical HTTPS load balancer<br/>Managed certificate and Cloud Armor"]
        N["Serverless NEG"]
        subgraph R["Cloud Run revision"]
            A["EBA Node.js API and web UI"]
            X["Cloud SQL Auth Proxy<br/>Loopback port 5432"]
        end
        V["Dedicated VPC<br/>Direct VPC egress"]
        D[("Cloud SQL PostgreSQL 16<br/>Private IP and regional HA")]
        B[("Encrypted backups and PITR")]
        S["Secret Manager<br/>Versioned credentials"]
        O["Restricted Cloud Logging<br/>Monitoring and alerts"]
        I["Artifact Registry<br/>Immutable image digests"]
        L --> N --> A --> X --> V --> D --> B
        S --> A
        A --> O
        D --> O
        I --> A
    end
    U -->|"TLS on clinical hostname"| L
```

| Layer | Design and launch settings |
|---|---|
| Public site and demo | Publish marketing as static content. Keep any demo login, database, and Firebase configuration in the synthetic environment. Direct the public sign-in link to the clinical hostname once cutover is approved. |
| Clinical ingress | Use a reserved HTTPS frontend, managed certificate, Global External Application Load Balancer, and a regional serverless NEG. Attach Cloud Armor to the clinical backend. Disable the default Cloud Run URL, use internal-and-load-balancing ingress, keep Cloud CDN off for this backend, and avoid direct domain mapping to Cloud Run. |
| App runtime | Use a non-root Node 24 image from an immutable digest. Start with 1 vCPU, 512 MiB, concurrency 4, and at most four Cloud Run instances. Terraform uses zero warm instances for rehearsal. For a clinical pilot, evaluate one warm instance against first-request latency and budget. |
| Database transport | Give the revision Direct VPC egress into a dedicated regional subnet. The app connects on loopback to a Cloud SQL Auth Proxy sidecar using `--private-ip`. Create private services access for Cloud SQL. Configure the sidecar readiness probe and the application’s `/api/health` probe. |
| Database | Cloud SQL PostgreSQL 16, regional HA, private IP, encrypted transport, deletion protection, SSD autoscaling, daily backups, and point-in-time recovery. Start with a small dedicated-core instance and adjust after a realistic concurrency and recovery test. |
| Secrets and identities | Pin Secret Manager versions for the database URL, session signing secret, separate MFA encryption key, and bootstrap administrator password. Keep build, release, runtime, database migration, and audit administration privileges distinct. Use short-lived operator and CI credentials. |
| Audit and monitoring | Protect PostgreSQL application audit records through least-privilege grants. Route sanitized logs to a restricted logging bucket. Alert on `EBA_AUDIT_WRITE_FAILED`, service errors, database availability, storage, connections, backup failures, unusual auth activity, certificate expiry, and budget thresholds. |

Cloud Armor supports the serverless NEG backend. Restrict ingress to prevent a direct route around the edge. The Cloud SQL proxy needs VPC access to a private-IP instance and uses public IP by default unless explicitly configured for private IP. [Google Cloud Armor integration](https://docs.cloud.google.com/armor/docs/integrating-cloud-armor) · [Cloud Run ingress](https://docs.cloud.google.com/run/docs/securing/ingress) · [Cloud Run Direct VPC egress](https://docs.cloud.google.com/run/docs/configuring/vpc-direct-vpc) · [Cloud SQL Auth Proxy](https://docs.cloud.google.com/sql/docs/postgres/connect-auth-proxy)

## 2. Data and access

- PostgreSQL is the authoritative record for clinics, client profiles, schedules, ABA programs and trials, ABC observations, notes, authorizations, caregiver grants, sessions, and audit events. Keep all ePHI, including exports, backup copies, and restoration workspaces, inside approved boundaries. Keep application generators local. Require a vendor review and agreement before adding any external processor of clinical data.
- Enforce clinic and caseload scope on protected operations. Staff enroll in MFA before opening the workspace. Clinic staff verify caregiver authority and grant access to the correct client. BCBAs publish approved stories through the caregiver portal. Make provider support access time-limited, logged, and subject to clinic policy. Retain a separate documented emergency-access procedure for outages.
- Carry tenant and actor IDs in audit events. Avoid logging patient identifiers in URLs, raw request bodies, story content, credentials, or access links. Load balancer and Cloud Run request logs include URL metadata, so keep query parameters free of clinical content and access credentials where possible. Move invite secrets out of query strings or verify the logging exclusion and downstream behavior before launch. Keep logging destinations covered and access restricted regardless.
- Remove third-party font requests from the clinical origin before real use. Keep marketing analytics and third-party integrations out of the authenticated origin. Verify this with browser network inspection.
- Store downloaded reports only on approved managed devices or clinic systems. Agree on device encryption, access revocation, secure disposal, amendment handling, patient access, retention, and incident response with the clinic privacy lead. [HHS Security Rule summary](https://www.hhs.gov/hipaa/for-professionals/security/laws-regulations/index.html) · [HHS risk analysis guidance](https://www.hhs.gov/hipaa/for-professionals/security/guidance/guidance-risk-analysis/index.html)

## 3. Release and migration model

1. Build from the reviewed Git commit in CI after the SQLite, MemoryDB, and PostgreSQL jobs pass. Build from a clean committed source archive to exclude local databases and secrets from Cloud Build uploads. Lock dependency versions, record the image digest and commit, and verify the Node image, `pg`, and proxy image against the approved software inventory.
2. Apply schema changes in a single migration step with a dedicated migration identity. For the first synthetic rehearsal, the current image can bootstrap an empty disposable database using its existing startup migration runner. Before real PHI, add a verify-only runtime mode and a separate migration job. The steady-state runtime database role should have only the application’s required table operations, including audit inserts and authorized reads. Prove it cannot alter schema, update or delete audit rows, or disable the audit trigger.
3. Promote the exact tested image digest. Create a revision without moving live traffic. Rehearse with synthetic users through an isolated hostname or edge rule. On a first deployment, keep the clinical DNS record or public edge rule closed until smoke tests pass. Verify certificate, hostname, backend, scope, and audit before routing traffic.
4. Change the traffic split at the Cloud Run service only after sign-off. Keep the prior revision and use backward-compatible database migrations so traffic can be restored without deleting clinical records. Confirm the previous revision is healthy against the current schema before rolling back. For a data incident, recover into a separate private instance and reconcile records and audit history before changing the database pointer. [Cloud Run rollout and rollback](https://docs.cloud.google.com/run/docs/rollouts-rollbacks-traffic-migration) · [Cloud SQL recovery recommendations](https://docs.cloud.google.com/sql/docs/postgres/best-practices)

## 4. Provisioning sequence

| Step | Work and evidence |
|---|---|
| 1. Confirm ownership | Confirm the GCP organization, project ID, billing, budget, region, production DNS ownership, and the upstream and clinic BAAs. Use an authorized operator account. Keep the production project empty of real patient data during rehearsal. |
| 2. Create network and database | Apply the Terraform foundation to enable APIs and create the dedicated VPC, regional subnet, private services access, Artifact Registry, and private Cloud SQL. Verify the database has no public endpoint. Use a zonal instance only during a synthetic rehearsal if that suits the budget. |
| 3. Establish identity and secrets | Terraform creates the Cloud Run runtime service account with Cloud SQL Client access and access to the four required secrets only. Set the database URL to `postgresql://<user>:<password>@127.0.0.1:5432/<database>` in Secret Manager. The app connects only to the sidecar on loopback, and the sidecar uses encrypted transport to Cloud SQL. Preserve the MFA encryption key across session signing key rotations. |
| 4. Build and stage the revision | Push the committed build to the dedicated Artifact Registry. Resolve the digest for both the app and official Cloud SQL Auth Proxy. Enable the Terraform revision only after publishing the approved build and adding the required secret versions. Verify readiness and record the revision name and image digests. |
| 5. Add the edge | Enable the Terraform edge to create the serverless NEG, load balancer, managed certificate, and Cloud Armor policy. Publish the DNS address and restrict the rehearsal to the approved tester IP ranges. Verify direct Cloud Run access is blocked. Configure per-source login and MFA throttling at the edge. |
| 6. Exercise the service | Run the release acceptance tests below using synthetic data. Demonstrate database recovery and paging. Set up the platform admin’s MFA and practice code recovery. Record the evidence and residual risks. |
| 7. Pilot cutover | After clinic, privacy/security, and engineering sign-off, allow the approved clinic users, publish the clinical hostname and marketing sign-in link, and monitor the first sessions. Add additional clinics after the pilot is stable. |

The current app uses the last forwarded address for request attribution, and the external load balancer can append proxy addresses. Before live traffic, make the application consume a dedicated edge-overwritten client IP header only on the trusted clinical ingress. Test forged inputs and shared clinic networks. Use Cloud Armor’s source IP at the edge and the app’s shared per-account limits for authentication. [Google Cloud forwarded headers](https://docs.cloud.google.com/load-balancing/docs/https) · [Load balancer custom headers](https://docs.cloud.google.com/load-balancing/docs/https/custom-headers)

### Terraform deployment

The [Terraform deployment guide](../infra/terraform/README.md) covers optional project and state bootstrap, the foundation, the build and secret setup, the private revision, the tester-only edge, and promotion. Terraform stores secret references and version numbers. Add secret contents through Secret Manager outside Terraform. Keep the state bucket restricted and versioned.

Use a separate project from Azim’s existing workload. Inventory his current setup before deciding what can be reused. Retain shared domain management if appropriate and import only matching resources already in the approved target project. Use on-demand billing and review recurring database and edge charges independently from Cloud Run’s scale-to-zero behavior.

## 5. Acceptance and incident recovery

| Area | Required evidence before clinical use |
|---|---|
| Edge and identity | Valid managed certificate, approved DNS, no direct Cloud Run ingress, edge throttling, expected IP attribution, role isolation, offboarding, mandatory staff MFA, recovery procedures, and caregiver revocation. |
| Clinical workflows | Two synthetic clinics, one clinician and caregiver in each, and an RBT session from start through an approved note. Exercise cross-clinic denials, scheduling, pause/resume, session observation, signature, report export, and payer-specific unit rules. Verify the app handles network loss safely and plan a clinical downtime procedure. |
| Audit and privacy | Correlate read, write, export, and access-denial events to actors and tenants. Simulate an audit failure in the synthetic environment and confirm blocked access and alert delivery. Verify effective database grants, approved log visibility and retention, and browser storage and network calls. |
| Availability | Rehearse a healthy rolling deployment, application rollback, and PostgreSQL backup or point-in-time restore into a fresh private target. Verify tenant and audit data integrity and rehearse returning traffic. Document measured recovery times and the manual clinical downtime workflow. |
| Operations | Assign an on-call owner and a backup. Confirm endpoint monitoring, alert recipients, incident and breach procedures, budgets, maintenance, access reviews, and the clinic’s operational sign-off. [HHS breach notification guidance](https://www.hhs.gov/hipaa/for-professionals/breach-notification/index.html) |

Proposed pilot targets for the clinic to approve are a 15-minute recovery point and a four-hour recovery time for a recoverable incident. Measure both during the restore drill. Regional HA is designed to tolerate a zonal failure. For a regional outage, test restoring into a second approved U.S. region from a backup location that survives the primary region. Add a cross-region replica if the clinic requires shorter regional recovery and approves the cost. [Cloud SQL recovery recommendations](https://docs.cloud.google.com/sql/docs/postgres/best-practices)

## 6. Sizing and costs

Start the estimate with 730 database hours per month, one regional HA database, 20 GB of starting storage, backup and PITR retention, a load balancer plus Cloud Armor, the planned Cloud Run warm instances and sidecar, Artifact Registry, secret access, logging retention, and egress. Cloud SQL remains provisioned through low usage. Load-test the app’s synchronous PostgreSQL bridge with simultaneous tablet users before increasing concurrency. The initial service ceiling of four instances and three pool slots per instance gives up to twelve application database connections, plus allowances for migration jobs, failover, and operators. Check this against the database’s live connection budget.

Set separate monthly budget alerts for synthetic rehearsal and production. Price the chosen region, HA tier, and traffic estimate before provisioning. [Cloud SQL pricing](https://cloud.google.com/sql/pricing) · [Google Cloud pricing calculator](https://cloud.google.com/products/calculator)
