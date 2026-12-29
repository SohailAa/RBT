# Stage A — Healthcare Attorney Legal Review Packet (BAA, MSA, EULA & Pediatric Retention)

> **Disclaimer:** This document is an operational scoping brief prepared to streamline review by licensed healthcare counsel. It is **not** legal advice. Do not onboard real patient PHI until qualified legal counsel approves your final Client HIPAA BAA, Master Subscription Agreement (MSA), and Clinical EULA.

---

## 1. Agreements to Finalize with Healthcare Counsel

### A. Client HIPAA Business Associate Agreement (`45 CFR §164.504(e)`)
Confirm your BAA covers:
- [ ] **Permitted Uses & Disclosures:** Strictly limited to operating, maintaining, and supporting the EBA clinical platform for the Covered Entity (ABA clinic).
- [ ] **Safeguards:** Commitment to administrative, physical, and technical safeguards compliant with the HIPAA Security Rule (`45 CFR Part 164 Subpart C`).
- [ ] **Subcontractor Flow-Down (`§164.502(e)(1)(ii)`):** Explicit authorization to use HIPAA-compliant cloud infrastructure subcontractors under downstream BAAs (**Google Cloud Platform** — Cloud Run, Cloud SQL, Secret Manager, Cloud Logging).
- [ ] **Breach & Security Incident Reporting (`§164.410`):** Clear notification timeline (e.g., within 5–10 business days of discovery, never exceeding the statutory 60-day outer limit) and exclusion of routine unsuccessful security probes (pings, port scans, blocked login attempts).
- [ ] **Minimum Necessary & Access Controls:** Clinic's responsibility to maintain unique staff credentials, enforce mandatory 2FA, assign RBTs only to their authorized caseloads, and deactivate departing staff promptly.
- [ ] **Return or Destruction of PHI Upon Termination:** EBA provides tenant-scoped JSON backup export (`Export Clinic Backup (JSON)`) for data portability, followed by scheduled deletion/purge upon written authorization once legal retention holds are satisfied.
- [ ] **De-Identified Data (Optional):** Clarify whether strictly de-identified usage metrics (`45 CFR §164.514(b)`) may be used for system reliability/analytics (never train external LLMs on PHI).

### B. Master Subscription Agreement (MSA)
Confirm your MSA covers:
- [ ] **Pilot & Commercial Terms:** Tier capacity caps (clients/staff seats), offline pilot invoicing (ACH/check while payment gateway is deferred), renewal and termination notice periods.
- [ ] **Zero-PHI Sandbox Clause:** Explicit prohibition against entering real patient names, DOBs, or health records into marketing or sales demo environments (`demo.yourbrand.com`).
- [ ] **Data Ownership & Portability:** Clinic owns 100% of its clinical data; EBA grants export rights in portable JSON/CSV format upon termination.
- [ ] **Availability, Support & Liability:** Reasonable commercial uptime target, scheduled maintenance windows, consequential damages waiver, and liability cap (with counsel-advised carve-out structure for HIPAA breaches if negotiated).

### C. Clinical End-User License Agreement (EULA)
Confirm your EULA covers:
- [ ] **Clinical Judgment & AI Draft Guardrail:** All AI-assisted drafts (SOAP notes, BIPs, re-authorization reports, social stories) are decision-support drafts only; licensed BCBAs remain solely responsible for clinical review, accuracy, medical necessity, CPT coding, and co-signature.
- [ ] **Device & Account Hygiene:** One unique login per human user (no shared clinic iPad accounts), mandatory 2FA enrollment, passcode-locked devices, and immediate reporting of lost/stolen tablets.
- [ ] **Billing & Coding Compliance:** Clinic is solely responsible for verifying CPT authorization units (`97151`, `97153`, `97155`, `97156`), CMS 8-minute rule payer nuances, and state Medicaid billing rules.

---

## 2. State Pediatric Record-Retention Rules (Verify with Counsel per Clinic State)

Federal HIPAA (`45 CFR §164.530(j)`) requires **6 years** for HIPAA policies, BAAs, authorizations, and audit documentation — **not** medical record retention, which is governed by **state law** (and is significantly longer for minors!).

EBA enforces **Discharge & Archive** (blocking hard deletion of clients with clinical history) to support long-term retention. Ask counsel to confirm exact retention rules for every state where you onboard clinics:

| Jurisdiction | Typical Pediatric Record-Retention Benchmark *(Counsel to Verify)* | Counsel Verified? | Notes |
|---|---|:-:|---|
| **Federal (HIPAA Documentation)** | 6 years from creation or last effective date (`45 CFR §164.530(j)`) | [ ] | Applies to BAAs, audit trails, policies, SRA |
| **California (CA)** | Minors: at least until age **19** (1 year after age 18) or **7 years** post-last service, whichever is later (Medicaid/Medi-Cal often **10 years**) | [ ] | Verify B&P Code / Medi-Cal & BACB rules |
| **Texas (TX)** | Minors: until age **21** or **7 years** from last treatment, whichever is later (`22 TAC §165.1`) | [ ] | Verify Texas Medicaid & behavior analyst board rules |
| **New York (NY)** | Minors: until age **21** (or 1 year after age 21 / at least **6 years** after last visit, whichever is longer) | [ ] | Verify NYSED / NY Medicaid LBA requirements |
| **Clinic #1 Home State:** `________` | `___________________________________________________` | [ ] | Record exact statute citation here |

---

## 3. Attorney Sign-Off Tracker

| Document | Law Firm / Attorney | Review Date | Version Approved | Stored in Binder? |
|---|---|---|---|:-:|
| Client HIPAA BAA | | | | [ ] |
| Master Subscription Agreement (MSA) | | | | [ ] |
| Clinical EULA | | | | [ ] |
| State Pediatric Retention Memo | | | | [ ] |
