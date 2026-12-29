# Effective Behavioral Approach (EBA) — HIPAA Compliance Binder Index

> **Storage Rule:** Keep this template structure in git (**zero real PHI, zero signed client PDFs, zero credentials**). Mirror the folder tree below inside your **encrypted Google Drive (Google Workspace under BAA) or Notion workspace** to archive executed PDFs, signed BAAs, audit CSVs, and incident logs.

---

## Recommended Encrypted Compliance Binder Folder Structure

```text
EBA-HIPAA-Compliance-Binder/
├── 01-Upstream-Cloud-BAAs/
│   └── Google-Cloud-HIPAA-BAA-Confirmation-YYYY-MM-DD.pdf
├── 02-Executed-Client-Agreements/
│   └── Clinic-001-<LegalName>/
│       ├── Executed-Client-HIPAA-BAA.pdf
│       ├── Executed-MSA-and-EULA.pdf
│       └── Signed-EBA_Client_Onboarding_Requirements-Page4.pdf
├── 03-Legal-Review-Templates/
│   ├── 01-legal-attorney-review-packet.md
│   ├── Template-Client-HIPAA-BAA-Attorney-Approved.docx
│   ├── Template-MSA-Attorney-Approved.docx
│   └── Template-Clinical-EULA-Attorney-Approved.docx
├── 04-Backup-Restore-Drill-Logs/
│   └── 02-backup-restore-drill-log.md
├── 05-Annual-Security-Risk-Analysis/
│   └── 03-security-risk-analysis-sra.md
├── 06-Operations-SOPs-and-Audit-Reviews/
│   ├── 04-hipaa-operations-sops.md
│   └── Monthly-Audit-Exports/   # Encrypted CSV exports (restricted access)
└── 07-Incident-and-Breach-Response/
    └── Incident-Tickets/
```

---

## Included Templates in This Repository

| Document | Purpose | Stage / SOP |
|---|---|---|
| [01-legal-attorney-review-packet.md](01-legal-attorney-review-packet.md) | Healthcare attorney review brief for Client HIPAA BAA, MSA, Clinical EULA & pediatric retention laws | Stage A |
| [02-backup-restore-drill-log.md](02-backup-restore-drill-log.md) | Pre-launch & quarterly Cloud SQL backup restore drill log + verification queries | Stage B & SOP 6 |
| [03-security-risk-analysis-sra.md](03-security-risk-analysis-sra.md) | Annual HIPAA Security Risk Analysis (`45 CFR §164.308(a)(1)(ii)(A)`) & risk register | Stage A & Annual |
| [04-hipaa-operations-sops.md](04-hipaa-operations-sops.md) | Guided Clinic #1 Launch Call script (60–90 min) + Ongoing HIPAA SOPs 1–6 + Monthly Audit & Incident logs | Stage C & Part 2 |

Related repository files:
- Onboarding PDF for Practice Owners: [docs/EBA_Client_Onboarding_Requirements.pdf](../EBA_Client_Onboarding_Requirements.pdf)
- Deployment Runbook: [docs/HIPAA_DEPLOYMENT_RUNBOOK.md](../HIPAA_DEPLOYMENT_RUNBOOK.md)
- Pre-Launch Technical Sign-Off: [docs/05-launch-checklist.md](../05-launch-checklist.md)
- GCP Production Provisioner: [infra/gcp-hipaa-deploy.sh](../../infra/gcp-hipaa-deploy.sh)
- Automated Pre-Flight Verifier: [scripts/hipaa-preflight.js](../../scripts/hipaa-preflight.js)
- Automated Backup Restore Drill Helper: [scripts/gcp-backup-restore-drill.sh](../../scripts/gcp-backup-restore-drill.sh)

---

## Split-Domain Production Architecture Decision Record

Fill in once finalized before running `infra/gcp-hipaa-deploy.sh`:

| Role | Domain | Hosting Target | Real PHI? | Notes |
|---|---|---|---|---|
| **Marketing Website** | `https://<yourbrand.com>` | Vercel (`public/website.html`) | **No** | Zero PHI; SEO & pilot inquiry only |
| **Live Clinical EHR** | `https://app.<yourbrand.com>` | Google Cloud Run + Cloud SQL PG16 | **Yes** | Dedicated GCP project under signed Google Cloud HIPAA BAA |
| **Sales Demo Sandbox** *(optional)* | `https://demo.<yourbrand.com>` | Separate Vercel or Staging Cloud Run | **No** | 100% synthetic data only (Eleanor, Leon) |

---

## Stage A Ready-to-Send WhatsApp Message (Attach `EBA_Client_Onboarding_Requirements.pdf`)

> Hi [Practice Owner Name], here is our **EBA Clinic Onboarding & HIPAA Go-Live Requirements** guide. It lays out the 1–2 week timeline, our HIPAA safeguards (dedicated Google Cloud production environment, mandatory 2FA, immutable audit logs, and BAA execution), and the exact checklist of clinic items to gather (staff roster, client profiles, active CPT authorizations, and caseload mappings) before our guided launch call. Take a quick look and let me know a good time to walk through Phase 1 together!
