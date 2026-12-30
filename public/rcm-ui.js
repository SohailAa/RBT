// Integrated Multi-Payer ABA Billing & Revenue Cycle Management (RCM 1.0 - Milestone 1) UI
// Clean modular frontend mounted on window.RcmUI and invoked by #billing route in public/app.js.

(function () {
  if (typeof window === 'undefined') return;

  const state = {
    tab: 'sessions',
    adapter: 'office_ally_sandbox',
    showStandaloneForm: false,
    showNewAuthForm: false,
    showNewInsForm: false,
    showNewPayerForm: false,
    showNewFeeForm: false,
    showNewRuleForm: false,
    inspectModal: null, // { title, subtitle, code }
    lastOverview: null
  };

  function esc(v) {
    return String(v == null ? '' : v)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function money(n) {
    const val = Number(n) || 0;
    const sign = val < 0 ? '-' : '';
    return `${sign}$${Math.abs(val).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  }

  function fmtPayerType(pt) {
    const map = {
      commercial: 'Commercial PPO',
      commercial_hmo: 'Commercial HMO',
      medi_cal_managed_care: 'Medi-Cal Managed Care',
      tricare: 'TRICARE'
    };
    return map[String(pt || '').toLowerCase()] || String(pt || '').replace(/_/g, ' ');
  }

  function fmtDate(iso) {
    const s = String(iso || '').slice(0, 10);
    if (!s || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return s || 'None';
    const [y, m, d] = s.split('-');
    return `${m}/${d}/${y}`;
  }

  function statusPill(st) {
    const k = String(st || 'ready').toLowerCase();
    const map = {
      ready: ['is-neutral', 'Ready'],
      validated: ['is-ok', 'Claim Ready'],
      validated_with_warnings: ['is-warn', 'Ready (Warn)'],
      on_hold: ['is-bad', 'On Hold'],
      submitted: ['is-info', 'Submitted'],
      clearinghouse_accepted: ['is-info', 'CH Accepted'],
      clearinghouse_rejected: ['is-bad', 'CH Rejected'],
      payer_received: ['is-info', 'Payer Received'],
      adjudicated: ['is-warn', 'Adjudicated'],
      partial_paid: ['is-warn', 'Partial Paid'],
      paid: ['is-ok', 'Paid'],
      denied: ['is-bad', 'Denied'],
      voided: ['is-neutral', 'Voided'],
      corrected: ['is-neutral', 'Corrected'],
      open: ['is-bad', 'Open'],
      in_review: ['is-warn', 'In Review'],
      appealed: ['is-info', 'Appealed'],
      resubmitted: ['is-info', 'Resubmitted'],
      resolved: ['is-ok', 'Resolved'],
      written_off: ['is-neutral', 'Written Off'],
      reconciled: ['is-ok', 'Reconciled'],
      partial_exceptions: ['is-warn', 'Partial Exceptions'],
      unmatched_exceptions: ['is-bad', 'Unmatched Exceptions'],
      approved: ['is-ok', 'Approved'],
      draft: ['is-warn', 'Draft'],
      active: ['is-ok', 'Active'],
      verified: ['is-ok', 'Verified'],
      unverified: ['is-warn', 'Unverified'],
      posted: ['is-ok', 'Posted'],
      reversed: ['is-neutral', 'Reversed']
    };
    const [cls, label] = map[k] || ['is-neutral', k.replace(/_/g, ' ')];
    return `<span class="rcm-pill ${cls}">${esc(label)}</span>`;
  }

  function valOf(id, fallback = '') {
    const el = document.getElementById(id);
    return el ? String(el.value || '').trim() : fallback;
  }

  async function req(method, path, body, extraHeaders = {}) {
    if (typeof window.__ebaRcmApi === 'function') {
      return window.__ebaRcmApi(method, path, body, extraHeaders);
    }
    const opts = {
      method,
      headers: { 'Content-Type': 'application/json', ...extraHeaders }
    };
    if (body !== undefined) opts.body = JSON.stringify(body);
    const res = await fetch(path, opts);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
    return data;
  }

  function rerender() {
    if (typeof window.__ebaRcmRender === 'function') {
      window.__ebaRcmRender();
    }
  }

  function notify(msg) {
    if (typeof window.__ebaRcmToast === 'function') {
      window.__ebaRcmToast(msg);
    }
  }

  function renderInspectModal() {
    if (!state.inspectModal) return '';
    const m = state.inspectModal;
    return `
      <div class="rcm-modal-backdrop" onclick="window.RcmUI.closeInspect()">
        <div class="rcm-modal" onclick="event.stopPropagation()">
          <div class="rcm-modal-head">
            <div>
              <h3 style="margin:0">${esc(m.title)}</h3>
              <div class="rcm-sub">${esc(m.subtitle || '')}</div>
            </div>
            <div style="display:flex;gap:8px;align-items:center">
              <button type="button" class="sec" style="padding:6px 11px;min-height:34px" onclick="window.RcmUI.copyInspectCode()">Copy EDI</button>
              <button type="button" class="sec" style="padding:6px 11px;min-height:34px" onclick="window.RcmUI.closeInspect()">Close</button>
            </div>
          </div>
          <pre id="rcm_inspect_pre" class="rcm-edi-pre">${esc(m.code || '')}</pre>
        </div>
      </div>`;
  }

  function renderSessionsTab(ov) {
    const canWrite = Boolean(ov.canWriteFinancial);
    const sessions = ov.unbilledSessions || [];
    const lines = ov.readyBillingLines || [];
    const openHolds = (ov.holds || []).filter((h) => h.status === 'open');
    const clients = ov.clients || [];
    const providers = ov.providers || [];
    const cpts = (ov.payersBundle && ov.payersBundle.cptCatalog) || [];
    const posList = (ov.payersBundle && ov.payersBundle.posCatalog) || [];

    return `
      <div class="rcm-section-head">
        <div>
          <h2 style="margin:0 0 2px">Completed Clinical Sessions Ready to Bill</h2>
          <p class="rcm-sub" style="margin:0">Convert signed EBA sessions into validated claim lines without re-entering clinical data, or enter a standalone service line.</p>
        </div>
        ${canWrite ? `<button type="button" class="sec" style="min-height:36px" onclick="window.RcmUI.toggleForm('showStandaloneForm')">${state.showStandaloneForm ? 'Hide Standalone Entry' : '+ Standalone Service Line'}</button>` : ''}
      </div>

      ${(canWrite && state.showStandaloneForm) ? `
      <div class="rcm-panel" style="margin-bottom:14px;border-color:var(--primary)">
        <h3 style="margin:0 0 10px">Standalone / External Session Billing Entry</h3>
        <div class="rcm-form-grid">
          <div>
            <label>Client</label>
            <select id="rcm_st_client">${clients.map((c) => `<option value="${Number(c.id)}">${esc(c.name)}</option>`).join('')}</select>
          </div>
          <div>
            <label>Rendering Provider</label>
            <select id="rcm_st_prov">${providers.map((p) => `<option value="${Number(p.id)}">${esc(p.name)} (${esc(p.role)})</option>`).join('')}</select>
          </div>
          <div>
            <label>Service Date</label>
            <input id="rcm_st_dos" type="date" value="${new Date().toISOString().slice(0, 10)}">
          </div>
          <div>
            <label>CPT Code</label>
            <select id="rcm_st_cpt">${cpts.map((c) => `<option value="${esc(c.code)}">${esc(c.code)} : ${esc(c.name)}</option>`).join('')}</select>
          </div>
          <div>
            <label>Duration (Minutes)</label>
            <input id="rcm_st_dur" type="number" min="8" step="15" value="120">
          </div>
          <div>
            <label>Place of Service (POS)</label>
            <select id="rcm_st_pos">${posList.map((p) => `<option value="${esc(p.code)}">${esc(p.code)} : ${esc(p.label)}</option>`).join('')}</select>
          </div>
          <div>
            <label>Modifiers (comma separated)</label>
            <input id="rcm_st_mod" placeholder="e.g. 95, HO">
          </div>
          <div>
            <label>Diagnosis (ICD-10)</label>
            <input id="rcm_st_diag" value="F84.0">
          </div>
        </div>
        <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:10px">
          <button type="button" class="ok" onclick="window.RcmUI.billStandalone()">Validate &amp; Create Billing Line</button>
        </div>
      </div>` : ''}

      <div class="rcm-panel" style="margin-bottom:16px">
        <div class="table-responsive">
          <table>
            <thead>
              <tr>
                <th>Date</th>
                <th>Client</th>
                <th>Rendering Clinician</th>
                <th>Suggested CPT</th>
                <th>Setting</th>
                <th class="rcm-num">Duration / Units</th>
                <th>Clinical Note</th>
                <th>Action</th>
              </tr>
            </thead>
            <tbody>
              ${sessions.length ? sessions.map((s) => `
                <tr>
                  <td class="rcm-num">${fmtDate(s.service_date)}</td>
                  <td><b>${esc(s.client_name)}</b></td>
                  <td>${esc(s.provider_name)} (${esc(s.provider_role)})</td>
                  <td class="rcm-num"><b>${esc(s.suggested_cpt)}</b></td>
                  <td>${esc(s.setting)}</td>
                  <td class="rcm-num">${Number(s.duration_minutes)}m (${Number(s.units)}u)</td>
                  <td>${statusPill(s.note_status === 'signed' ? 'verified' : 'on_hold')} <span class="rcm-sub">${esc(s.note_status)}</span></td>
                  <td>
                    ${canWrite ? `<button type="button" class="ok" style="padding:5px 11px;min-height:32px;font-size:0.78rem" onclick="window.RcmUI.billSession(${Number(s.id)})">Validate &amp; Bill</button>` : '<span class="rcm-sub">Read-only</span>'}
                  </td>
                </tr>
              `).join('') : `<tr><td colspan="8" style="text-align:center;color:var(--slate-500);padding:18px">All completed clinical sessions have already been billed, or no ended sessions exist yet.</td></tr>`}
            </tbody>
          </table>
        </div>
      </div>

      <div class="rcm-section-head">
        <div>
          <h2 style="margin:0 0 2px">Validated Billing Lines (${lines.length})</h2>
          <p class="rcm-sub" style="margin:0">Each claim-ready line snapshots the effective contracted fee schedule and approved payer rule version.</p>
        </div>
      </div>

      <div class="rcm-panel" style="margin-bottom:16px">
        <div class="table-responsive">
          <table>
            <thead>
              <tr>
                <th>Line</th>
                <th>Date</th>
                <th>Client</th>
                <th>CPT / POS</th>
                <th class="rcm-num">Units (Rule)</th>
                <th class="rcm-num">Contracted Rate</th>
                <th class="rcm-num">Charge</th>
                <th>Validation</th>
                <th>Action</th>
              </tr>
            </thead>
            <tbody>
              ${lines.length ? lines.map((bl) => `
                <tr>
                  <td class="rcm-num">#${Number(bl.id)}</td>
                  <td class="rcm-num">${fmtDate(bl.service_date)}</td>
                  <td><b>${esc(bl.client_name)}</b><div class="rcm-sub">${esc(bl.provider_name)}</div></td>
                  <td class="rcm-num"><b>${esc(bl.cpt_code)}</b>${(bl.modifiers || []).length ? ` : ${esc(bl.modifiers.join(','))}` : ''}<div class="rcm-sub">POS ${esc(bl.place_of_service)}</div></td>
                  <td class="rcm-num">${Number(bl.calculated_units)} <div class="rcm-sub">${esc(bl.unit_rule_applied)}</div></td>
                  <td class="rcm-num">${money(bl.contracted_rate)}</td>
                  <td class="rcm-num"><b>${money(bl.charge_amount)}</b></td>
                  <td>${statusPill(bl.validation_status)}</td>
                  <td>
                    ${(canWrite && Number(bl.claim_eligible)) ? `<button type="button" class="ok" style="padding:5px 11px;min-height:32px;font-size:0.78rem" onclick="window.RcmUI.createClaimFromLine(${Number(bl.id)})">Build 837P Claim</button>` : `<span class="rcm-sub">${Number(bl.claim_eligible) ? 'Read-only' : 'Resolve holds'}</span>`}
                  </td>
                </tr>
              `).join('') : `<tr><td colspan="9" style="text-align:center;color:var(--slate-500);padding:16px">No unbilled service lines waiting for claim assembly.</td></tr>`}
            </tbody>
          </table>
        </div>
      </div>

      <div class="rcm-section-head">
        <div>
          <h2 style="margin:0 0 2px">Billing Holds &amp; Exception Queue (${openHolds.length} Open)</h2>
          <p class="rcm-sub" style="margin:0">Hard legal and payer restrictions cannot be manually bypassed; fix the underlying authorization, signature, or rule gap and re-validate.</p>
        </div>
      </div>

      <div class="rcm-panel">
        <div class="table-responsive">
          <table>
            <thead>
              <tr>
                <th>Severity</th>
                <th>Category / Code</th>
                <th>Client &amp; Service</th>
                <th>Rule Finding</th>
                <th>Owner</th>
                <th>Action</th>
              </tr>
            </thead>
            <tbody>
              ${openHolds.length ? openHolds.map((h) => `
                <tr>
                  <td>${statusPill(h.severity === 'blocking' ? 'on_hold' : 'validated_with_warnings')}</td>
                  <td><b>${esc(h.category)}</b><div class="rcm-sub rcm-num">${esc(h.reason_code)}</div></td>
                  <td><b>${esc(h.client_name || 'Client')}</b><div class="rcm-sub">${esc(h.cpt_code)} on ${fmtDate(h.service_date)}</div></td>
                  <td style="max-width:340px">${esc(h.message)}</td>
                  <td>${esc(h.assigned_user_name || 'Billing')}</td>
                  <td>
                    ${canWrite ? (h.hard_restriction && h.severity === 'blocking'
                      ? `<span class="rcm-sub">Hard block (fix source)</span>`
                      : `<button type="button" class="sec" style="padding:4px 9px;min-height:30px;font-size:0.76rem" onclick="window.RcmUI.resolveHold(${Number(h.id)},'resolved')">Resolve</button>`)
                    : '<span class="rcm-sub">Read-only</span>'}
                  </td>
                </tr>
              `).join('') : `<tr><td colspan="6" style="text-align:center;color:var(--slate-500);padding:16px">Zero open billing holds.</td></tr>`}
            </tbody>
          </table>
        </div>
      </div>`;
  }

  function renderClaimsTab(ov) {
    const canWrite = Boolean(ov.canWriteFinancial);
    const claims = ov.claims || [];
    const adapters = (ov.payersBundle && ov.payersBundle.adapters) || [];

    return `
      <div class="rcm-section-head">
        <div>
          <h2 style="margin:0 0 2px">X12 837P Claims Lifecycle (${claims.length})</h2>
          <p class="rcm-sub" style="margin:0">Idempotent submission via replaceable clearinghouse adapters. Acknowledgments (999 / 277CA) are strictly separated from payer adjudication (835).</p>
        </div>
        <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
          <label style="margin:0;font-size:0.78rem;color:var(--slate-600)">Clearinghouse Adapter</label>
          <select id="rcm_adapter_sel" style="margin:0;min-height:36px;width:auto" onchange="window.RcmUI.setAdapter(this.value)">
            ${adapters.map((a) => `<option value="${esc(a.id)}" ${state.adapter === a.id ? 'selected' : ''}>${esc(a.vendor)} (${esc(a.role)})</option>`).join('')}
          </select>
        </div>
      </div>

      <div class="rcm-panel">
        <div class="table-responsive">
          <table>
            <thead>
              <tr>
                <th>Control #</th>
                <th>Client &amp; Payer</th>
                <th>DOS &amp; Lines</th>
                <th class="rcm-num">Billed</th>
                <th class="rcm-num">Allowed / Paid</th>
                <th class="rcm-num">Balance</th>
                <th>Status &amp; Acks</th>
                <th>Workflow Actions</th>
              </tr>
            </thead>
            <tbody>
              ${claims.length ? claims.map((c) => {
                const freqLabel = c.frequency_code === '7' ? 'Corrected (7)' : (c.frequency_code === '8' ? 'Void (8)' : 'Original (1)');
                const ackSummary = (c.acknowledgments || []).map((a) => `${a.transaction_type}:${a.external_status}`).join(', ');
                const canSub = canWrite && ['ready', 'clearinghouse_rejected'].includes(c.status);
                const canAck = canWrite && ['submitted', 'clearinghouse_accepted'].includes(c.status);
                const canMod = canWrite && !['voided', 'corrected'].includes(c.status) && c.frequency_code !== '8';
                return `
                <tr>
                  <td class="rcm-num">
                    <b>${esc(c.control_number)}</b>
                    <div class="rcm-sub">${esc(freqLabel)}</div>
                  </td>
                  <td>
                    <b>${esc(c.client_name)}</b>
                    <div class="rcm-sub">${esc(c.payer_name)}</div>
                  </td>
                  <td class="rcm-num">
                    ${fmtDate(c.service_from)}
                    <div class="rcm-sub">${(c.lines || []).map((l) => `${l.cpt_code} (${l.units}u)`).join(', ')}</div>
                  </td>
                  <td class="rcm-num"><b>${money(c.total_charge)}</b></td>
                  <td class="rcm-num">
                    ${money(c.total_paid)}
                    <div class="rcm-sub">Allow ${money(c.total_allowed)}</div>
                  </td>
                  <td class="rcm-num"><b>${money(c.balance_due)}</b></td>
                  <td>
                    ${statusPill(c.status)}
                    ${ackSummary ? `<div class="rcm-sub">${esc(ackSummary)}</div>` : ''}
                    ${c.payer_claim_control_number ? `<div class="rcm-sub rcm-num">PCCN ${esc(c.payer_claim_control_number)}</div>` : ''}
                  </td>
                  <td>
                    <div class="rcm-action-stack">
                      ${canSub ? `<button type="button" class="ok" style="padding:4px 9px;min-height:30px;font-size:0.76rem" onclick="window.RcmUI.submitClaim(${Number(c.id)})">Submit 837P</button>` : ''}
                      ${canAck ? `<button type="button" class="sec" style="padding:4px 9px;min-height:30px;font-size:0.76rem" onclick="window.RcmUI.processAck(${Number(c.id)})">Process 999/277CA</button>` : ''}
                      <button type="button" class="sec" style="padding:4px 9px;min-height:30px;font-size:0.76rem" onclick="window.RcmUI.inspectEdi(${Number(c.id)})">View 837P EDI</button>
                      ${canMod ? `<button type="button" class="sec" style="padding:4px 9px;min-height:30px;font-size:0.76rem" onclick="window.RcmUI.correctClaim(${Number(c.id)})">Correct (7)</button>` : ''}
                      ${canMod ? `<button type="button" class="sec" style="padding:4px 9px;min-height:30px;font-size:0.76rem;color:#991b1b" onclick="window.RcmUI.voidClaim(${Number(c.id)})">Void (8)</button>` : ''}
                    </div>
                  </td>
                </tr>`;
              }).join('') : `<tr><td colspan="8" style="text-align:center;color:var(--slate-500);padding:20px">No 837P claims generated yet. Validate a completed session in the Sessions &amp; Holds tab first.</td></tr>`}
            </tbody>
          </table>
        </div>
      </div>`;
  }

  function renderEraTab(ov) {
    const canWrite = Boolean(ov.canWriteFinancial);
    const claims = (ov.claims || []).filter((c) => c.status !== 'voided');
    const eras = ov.eras || [];
    const payments = ov.payments || [];

    return `
      <div class="rcm-section-head">
        <div>
          <h2 style="margin:0 0 2px">X12 835 ERA Remittance Import &amp; Reconciliation</h2>
          <p class="rcm-sub" style="margin:0">Ingest raw X12 835 files or run sandbox remittance scenarios. Duplicate hashes are rejected; unmatched items route to exceptions and never auto-close claims.</p>
        </div>
      </div>

      ${canWrite ? `
      <div class="rcm-two-col" style="margin-bottom:16px">
        <div class="rcm-panel">
          <h3 style="margin:0 0 8px">Sandbox 835 Remittance Runner</h3>
          <p class="rcm-sub" style="margin:0 0 10px">Generates a real ANSI X12 835 payload for the selected claim and runs line-level reconciliation.</p>
          <div style="display:grid;gap:8px">
            <div>
              <label>Target Claim</label>
              <select id="rcm_era_claim">
                ${claims.length ? claims.map((c) => `<option value="${Number(c.id)}">${esc(c.control_number)} : ${esc(c.client_name)} (${money(c.total_charge)}, ${esc(c.status)})</option>`).join('') : '<option value="">No eligible claims yet</option>'}
              </select>
            </div>
            <div>
              <label>Adjudication Scenario</label>
              <select id="rcm_era_scenario">
                <option value="paid_full">Paid in Full at Contracted Rate</option>
                <option value="contractual_adj_pr">Contractual Adj (CO-45 12%) + Copay (PR-3)</option>
                <option value="partial_denied">Denied Line (CO-197 Auth Missing -> Denial Queue)</option>
                <option value="unmatched_exception">Unmatched Control Number -> Exception Queue</option>
              </select>
            </div>
            <button type="button" class="ok" ${claims.length ? '' : 'disabled'} onclick="window.RcmUI.importSandbox835()">Run &amp; Reconcile Sandbox 835</button>
          </div>
        </div>

        <div class="rcm-panel">
          <h3 style="margin:0 0 8px">Paste Raw X12 835 EDI File</h3>
          <p class="rcm-sub" style="margin:0 0 10px">Deduplicated by SHA-256 file hash and TRN trace number.</p>
          <textarea id="rcm_raw_835" rows="5" placeholder="ISA*00*...~ST*835*0001*005010X221A1~BPR*...~TRN*1*...~CLP*...~SVC*...~SE*...~"></textarea>
          <div style="display:flex;justify-content:flex-end;margin-top:8px">
            <button type="button" class="sec" onclick="window.RcmUI.importRaw835()">Ingest Raw X12 835</button>
          </div>
        </div>
      </div>` : ''}

      <div class="rcm-panel" style="margin-bottom:16px">
        <h3 style="margin:0 0 10px">Imported 835 Remittances (${eras.length})</h3>
        <div class="table-responsive">
          <table>
            <thead>
              <tr>
                <th>Trace # / EFT</th>
                <th>Check Date</th>
                <th class="rcm-num">Total Paid</th>
                <th class="rcm-num">Matched / Unmatched</th>
                <th>Status</th>
                <th>SHA-256 Hash</th>
                <th>Payload</th>
              </tr>
            </thead>
            <tbody>
              ${eras.length ? eras.map((e) => `
                <tr>
                  <td class="rcm-num"><b>${esc(e.trace_number || e.eft_reference)}</b></td>
                  <td class="rcm-num">${fmtDate(e.check_date)}</td>
                  <td class="rcm-num"><b>${money(e.total_paid_amount)}</b></td>
                  <td class="rcm-num">${Number(e.matched_claims_count)} matched / ${Number(e.unmatched_claims_count)} unmatched</td>
                  <td>${statusPill(e.processing_status)}</td>
                  <td class="rcm-num rcm-sub">${esc(String(e.file_hash || '').slice(0, 12))}</td>
                  <td>
                    <button type="button" class="sec" style="padding:4px 9px;min-height:30px;font-size:0.76rem" onclick="window.RcmUI.inspectEra(${Number(e.id)})">View 835</button>
                  </td>
                </tr>
                ${(e.unmatched_exceptions || []).length ? `
                <tr>
                  <td colspan="7" style="background:#fef2f2;color:#991b1b;font-size:0.8rem">
                    <b>Unmatched Exception Queue:</b>
                    ${e.unmatched_exceptions.map((u) => `${esc(u.claim_control_number || 'Unknown')} (${money(u.paid_amount)}): ${esc(u.reason)}`).join(' | ')}
                  </td>
                </tr>` : ''}
              `).join('') : `<tr><td colspan="7" style="text-align:center;color:var(--slate-500);padding:16px">No 835 remittances imported yet.</td></tr>`}
            </tbody>
          </table>
        </div>
      </div>

      <div class="rcm-panel">
        <h3 style="margin:0 0 10px">Immutable Payment Ledger (${payments.length})</h3>
        <div class="table-responsive">
          <table>
            <thead>
              <tr>
                <th>EFT / Check Ref</th>
                <th>Date</th>
                <th class="rcm-num">Amount</th>
                <th>Type</th>
                <th>Status</th>
                <th>Posted By</th>
                <th>Action</th>
              </tr>
            </thead>
            <tbody>
              ${payments.length ? payments.map((p) => `
                <tr>
                  <td class="rcm-num"><b>${esc(p.eft_reference)}</b></td>
                  <td class="rcm-num">${fmtDate(p.payment_date)}</td>
                  <td class="rcm-num"><b>${money(p.amount)}</b></td>
                  <td>${Number(p.is_reversal) ? 'Reversal Entry' : 'Payment Posting'}</td>
                  <td>${statusPill(p.status)}</td>
                  <td>${esc(p.posted_by)}</td>
                  <td>
                    ${(canWrite && !Number(p.is_reversal) && p.status !== 'reversed')
                      ? `<button type="button" class="sec" style="padding:4px 9px;min-height:30px;font-size:0.76rem;color:#991b1b" onclick="window.RcmUI.reversePayment(${Number(p.id)})">Reverse Entry</button>`
                      : '<span class="rcm-sub">Immutable</span>'}
                  </td>
                </tr>
              `).join('') : `<tr><td colspan="7" style="text-align:center;color:var(--slate-500);padding:16px">No payments posted yet.</td></tr>`}
            </tbody>
          </table>
        </div>
      </div>`;
  }

  function renderDenialsTab(ov) {
    const canWrite = Boolean(ov.canWriteFinancial);
    const denials = ov.denials || [];

    return `
      <div class="rcm-section-head">
        <div>
          <h2 style="margin:0 0 2px">Denial Work Queue &amp; Appeals (${denials.length})</h2>
          <p class="rcm-sub" style="margin:0">Every denied claim line tracks CARC/RARC codes, appeal deadlines, assigned owner, and auditable workflow transitions.</p>
        </div>
      </div>

      <div class="rcm-panel">
        <div class="table-responsive">
          <table>
            <thead>
              <tr>
                <th>Claim / Client</th>
                <th>CARC / RARC</th>
                <th>Category &amp; Description</th>
                <th class="rcm-num">Denied Amt</th>
                <th class="rcm-num">Appeal Due</th>
                <th>Status</th>
                <th>Workflow Update</th>
              </tr>
            </thead>
            <tbody>
              ${denials.length ? denials.map((d) => `
                <tr>
                  <td><b>${esc(d.control_number)}</b><div class="rcm-sub">${esc(d.client_name)} · ${esc(d.payer_name)}</div></td>
                  <td class="rcm-num"><b>${esc(d.carc_code)}</b>${d.rarc_code ? `<div class="rcm-sub">${esc(d.rarc_code)}</div>` : ''}</td>
                  <td style="max-width:280px"><b>${esc(d.category)}</b><div class="rcm-sub">${esc(d.description)}</div></td>
                  <td class="rcm-num"><b>${money(d.denied_amount)}</b></td>
                  <td class="rcm-num">${fmtDate(d.appeal_deadline)}</td>
                  <td>${statusPill(d.status)}</td>
                  <td>
                    ${canWrite ? `
                    <div style="display:flex;gap:6px;align-items:center">
                      <select id="rcm_den_st_${Number(d.id)}" style="margin:0;min-height:30px;padding:3px 6px;font-size:0.76rem;width:auto">
                        ${['open', 'in_review', 'appealed', 'resubmitted', 'resolved', 'written_off'].map((st) => `<option value="${st}" ${d.status === st ? 'selected' : ''}>${st.replace(/_/g, ' ')}</option>`).join('')}
                      </select>
                      <button type="button" class="sec" style="padding:4px 9px;min-height:30px;font-size:0.76rem" onclick="window.RcmUI.updateDenial(${Number(d.id)})">Save</button>
                    </div>` : '<span class="rcm-sub">Read-only</span>'}
                  </td>
                </tr>
              `).join('') : `<tr><td colspan="7" style="text-align:center;color:var(--slate-500);padding:20px">No denials in queue. Denied lines from 835 ERA imports appear here automatically.</td></tr>`}
            </tbody>
          </table>
        </div>
      </div>`;
  }

  function renderAuthorizationsTab(ov) {
    const canWrite = Boolean(ov.canWriteFinancial);
    const auths = ov.authorizations || [];
    const insList = ov.patientInsurances || [];
    const eligList = ov.eligibilityChecks || [];
    const clients = ov.clients || [];
    const payers = (ov.payersBundle && ov.payersBundle.payers) || [];

    return `
      <div class="rcm-section-head">
        <div>
          <h2 style="margin:0 0 2px">Transactional Authorization Unit Ledger (${auths.length})</h2>
          <p class="rcm-sub" style="margin:0">Approved, reserved, consumed, and available units reconcile atomically with zero negative balances.</p>
        </div>
        ${canWrite ? `<button type="button" class="ok" style="min-height:36px" onclick="window.RcmUI.toggleForm('showNewAuthForm')">${state.showNewAuthForm ? 'Hide Form' : '+ New Authorization'}</button>` : ''}
      </div>

      ${(canWrite && state.showNewAuthForm) ? `
      <div class="rcm-panel" style="margin-bottom:14px;border-color:var(--primary)">
        <h3 style="margin:0 0 10px">Add Prior Authorization</h3>
        <div class="rcm-form-grid">
          <div><label>Client</label><select id="rcm_na_client">${clients.map((c) => `<option value="${Number(c.id)}">${esc(c.name)}</option>`).join('')}</select></div>
          <div><label>Payer</label><select id="rcm_na_payer">${payers.map((p) => `<option value="${Number(p.id)}">${esc(p.name)}</option>`).join('')}</select></div>
          <div><label>Auth Number</label><input id="rcm_na_num" placeholder="e.g. AUTH-CA-2027-01"></div>
          <div><label>Effective From</label><input id="rcm_na_from" type="date" value="${new Date().toISOString().slice(0, 10)}"></div>
          <div><label>Effective To</label><input id="rcm_na_to" type="date" value="2027-12-31"></div>
          <div><label>CPT Code</label><input id="rcm_na_cpt" value="97153"></div>
          <div><label>Approved Units (15m)</label><input id="rcm_na_units" type="number" min="1" value="360"></div>
          <div><label>Diagnosis (ICD-10)</label><input id="rcm_na_diag" value="F84.0"></div>
        </div>
        <div style="display:flex;justify-content:flex-end;margin-top:10px">
          <button type="button" class="ok" onclick="window.RcmUI.createAuthorization()">Save Authorization</button>
        </div>
      </div>` : ''}

      <div class="rcm-auth-grid" style="margin-bottom:18px">
        ${auths.length ? auths.map((a) => `
          <div class="rcm-panel">
            <div class="flex-between" style="gap:8px;margin-bottom:8px">
              <div>
                <b>${esc(a.client_name)}</b> · <span class="rcm-num">${esc(a.auth_number)}</span>
                <div class="rcm-sub">${esc(a.payer_name)} · ${fmtDate(a.effective_from)} to ${fmtDate(a.effective_to)} · Dx ${esc(a.diagnosis_code)}</div>
              </div>
              ${statusPill(a.status)}
            </div>
            <div class="table-responsive">
              <table>
                <thead>
                  <tr>
                    <th>CPT</th>
                    <th class="rcm-num">Approved</th>
                    <th class="rcm-num">Reserved</th>
                    <th class="rcm-num">Consumed</th>
                    <th class="rcm-num">Available</th>
                  </tr>
                </thead>
                <tbody>
                  ${(a.lines || []).map((l) => `
                    <tr>
                      <td class="rcm-num"><b>${esc(l.cpt_code)}</b></td>
                      <td class="rcm-num">${Number(l.approved_units)}</td>
                      <td class="rcm-num">${Number(l.reserved_units)}</td>
                      <td class="rcm-num">${Number(l.consumed_units)}</td>
                      <td class="rcm-num"><b>${Number(l.available_units)}</b></td>
                    </tr>
                  `).join('')}
                </tbody>
              </table>
            </div>
          </div>
        `).join('') : `<div class="rcm-panel">No authorizations recorded yet.</div>`}
      </div>

      <div class="rcm-section-head">
        <div>
          <h2 style="margin:0 0 2px">Patient Insurance Coverage &amp; 270/271 Eligibility</h2>
          <p class="rcm-sub" style="margin:0">Member IDs are AES-256-GCM encrypted at rest. Active eligibility does not guarantee ABA benefits or prior authorization.</p>
        </div>
        ${canWrite ? `<button type="button" class="sec" style="min-height:36px" onclick="window.RcmUI.toggleForm('showNewInsForm')">${state.showNewInsForm ? 'Hide Insurance Form' : '+ Add Coverage Record'}</button>` : ''}
      </div>

      ${(canWrite && state.showNewInsForm) ? `
      <div class="rcm-panel" style="margin-bottom:14px;border-color:var(--primary)">
        <h3 style="margin:0 0 10px">Add Patient Insurance Policy</h3>
        <div class="rcm-form-grid">
          <div><label>Client</label><select id="rcm_ni_client">${clients.map((c) => `<option value="${Number(c.id)}">${esc(c.name)}</option>`).join('')}</select></div>
          <div><label>Payer</label><select id="rcm_ni_payer">${payers.map((p) => `<option value="${Number(p.id)}">${esc(p.name)}</option>`).join('')}</select></div>
          <div><label>Member ID (Encrypted)</label><input id="rcm_ni_mem" placeholder="e.g. W20948122"></div>
          <div><label>Group #</label><input id="rcm_ni_grp" placeholder="e.g. GRP-5501"></div>
          <div><label>COB Order</label><select id="rcm_ni_cob"><option value="1">1 : Primary</option><option value="2">2 : Secondary</option></select></div>
          <div><label>Effective From</label><input id="rcm_ni_from" type="date" value="${new Date().toISOString().slice(0, 10)}"></div>
          <div><label>Effective To</label><input id="rcm_ni_to" type="date" value="2027-12-31"></div>
          <div><label>ABA Benefit Verified</label><select id="rcm_ni_aba"><option value="1">Yes (Verified)</option><option value="0">Not Yet Verified</option></select></div>
        </div>
        <div style="display:flex;justify-content:flex-end;margin-top:10px">
          <button type="button" class="ok" onclick="window.RcmUI.createInsurance()">Save Policy</button>
        </div>
      </div>` : ''}

      <div class="rcm-panel" style="margin-bottom:16px">
        <div class="table-responsive">
          <table>
            <thead>
              <tr>
                <th>Client</th>
                <th>Payer &amp; Plan</th>
                <th class="rcm-num">Member ID</th>
                <th class="rcm-num">COB</th>
                <th>Coverage Dates</th>
                <th>ABA Benefit</th>
                <th>Action</th>
              </tr>
            </thead>
            <tbody>
              ${insList.length ? insList.map((pi) => `
                <tr>
                  <td><b>${esc(pi.client_name)}</b></td>
                  <td>${esc(pi.payer_name)}<div class="rcm-sub">${esc(pi.plan_name)}</div></td>
                  <td class="rcm-num">${esc(pi.member_id_masked)}</td>
                  <td class="rcm-num">#${Number(pi.cob_order)}</td>
                  <td class="rcm-num">${fmtDate(pi.effective_from)} to ${fmtDate(pi.effective_to)}</td>
                  <td>${statusPill(pi.aba_benefit_verified ? 'verified' : 'unverified')}</td>
                  <td>
                    ${canWrite ? `<button type="button" class="sec" style="padding:4px 10px;min-height:30px;font-size:0.76rem" onclick="window.RcmUI.runEligibility(${Number(pi.client_id)},${Number(pi.id)})">Run 270/271</button>` : '<span class="rcm-sub">Read-only</span>'}
                  </td>
                </tr>
              `).join('') : `<tr><td colspan="7" style="text-align:center;color:var(--slate-500);padding:16px">No patient insurance records found.</td></tr>`}
            </tbody>
          </table>
        </div>
      </div>

      ${eligList.length ? `
      <div class="rcm-panel">
        <h3 style="margin:0 0 10px">Recent 270/271 Eligibility Responses (${eligList.length})</h3>
        <div class="table-responsive">
          <table>
            <thead>
              <tr>
                <th>Checked</th>
                <th>Client</th>
                <th>Coverage</th>
                <th>ABA Detected</th>
                <th class="rcm-num">Copay / Deductible</th>
                <th>Warnings</th>
              </tr>
            </thead>
            <tbody>
              ${eligList.map((el) => `
                <tr>
                  <td class="rcm-num">${fmtDate(el.checked_at)}</td>
                  <td><b>${esc(el.client_name)}</b></td>
                  <td>${statusPill(el.coverage_status)}</td>
                  <td>${Number(el.aba_benefit_detected) ? 'Detected' : 'Not explicitly returned'}</td>
                  <td class="rcm-num">${money(el.copay_amount)} / ${money(el.deductible_remaining)}</td>
                  <td class="rcm-sub" style="max-width:340px">${esc((el.warnings || [])[0] || '')}</td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>
      </div>` : ''}`;
  }

  function renderPayersTab(ov) {
    const canWrite = Boolean(ov.canWriteFinancial);
    const payers = (ov.payersBundle && ov.payersBundle.payers) || [];
    const fees = ov.feeSchedules || [];
    const rules = ov.payerRules || [];
    const allContracts = payers.flatMap((p) => (p.contracts || []).map((c) => ({ ...c, payer_name: p.name })));

    return `
      <div class="rcm-section-head">
        <div>
          <h2 style="margin:0 0 2px">California Launch Payers &amp; Clearinghouse Directory (${payers.length})</h2>
          <p class="rcm-sub" style="margin:0">Payer routing IDs are resolved from directory config per adapter, never hardcoded in claim construction.</p>
        </div>
        ${canWrite ? `
        <div style="display:flex;gap:8px;flex-wrap:wrap">
          <button type="button" class="sec" style="min-height:36px" onclick="window.RcmUI.toggleForm('showNewPayerForm')">+ Add Payer</button>
          <button type="button" class="sec" style="min-height:36px" onclick="window.RcmUI.toggleForm('showNewFeeForm')">+ Add Fee Schedule</button>
          <button type="button" class="ok" style="min-height:36px" onclick="window.RcmUI.toggleForm('showNewRuleForm')">+ Draft Payer Rule</button>
        </div>` : ''}
      </div>

      ${(canWrite && state.showNewPayerForm) ? `
      <div class="rcm-panel" style="margin-bottom:14px;border-color:var(--primary)">
        <h3 style="margin:0 0 10px">Register Payer</h3>
        <div class="rcm-form-grid">
          <div><label>Payer Name</label><input id="rcm_np_name" placeholder="e.g. Blue Shield of California"></div>
          <div><label>Payer Type</label><select id="rcm_np_type"><option value="commercial">Commercial PPO/EPO</option><option value="medi_cal_managed_care">Medi-Cal Managed Care</option><option value="commercial_hmo">Commercial HMO</option><option value="tricare">TRICARE</option></select></div>
          <div><label>State</label><input id="rcm_np_state" value="CA" maxlength="2"></div>
          <div><label>Timely Filing (Days)</label><input id="rcm_np_tf" type="number" value="180"></div>
          <div><label>Office Ally 837P Routing ID</label><input id="rcm_np_oa" placeholder="Verify with directory"></div>
          <div><label>Availity 837P Routing ID</label><input id="rcm_np_av" placeholder="Verify with directory"></div>
        </div>
        <div style="display:flex;justify-content:flex-end;margin-top:10px">
          <button type="button" class="ok" onclick="window.RcmUI.createPayer()">Save Payer</button>
        </div>
      </div>` : ''}

      ${(canWrite && state.showNewFeeForm) ? `
      <div class="rcm-panel" style="margin-bottom:14px;border-color:var(--primary)">
        <h3 style="margin:0 0 10px">Add Effective-Dated Fee Schedule</h3>
        <div class="rcm-form-grid">
          <div><label>Contract</label><select id="rcm_nf_ctr">${allContracts.map((c) => `<option value="${Number(c.id)}">${esc(c.payer_name)} : ${esc(c.contract_reference)}</option>`).join('')}</select></div>
          <div><label>CPT Code</label><input id="rcm_nf_cpt" value="97154"></div>
          <div><label>Provider Type</label><select id="rcm_nf_prov"><option value="RBT">RBT</option><option value="BCBA">BCBA</option><option value="BCaBA">BCaBA</option><option value="*">Any (*)</option></select></div>
          <div><label>Place of Service</label><input id="rcm_nf_pos" value="*"></div>
          <div><label>Contracted Rate ($)</label><input id="rcm_nf_rate" type="number" step="0.25" value="14.50"></div>
          <div><label>Unit Rule</label><select id="rcm_nf_rule"><option value="cms_8_min">CMS 8-Minute Rule</option><option value="15_min_floor">15-Min Floor</option><option value="15_min_exact">Exact Quarter-Hour</option><option value="60_min_hour">Hourly</option></select></div>
          <div><label>Effective From</label><input id="rcm_nf_from" type="date" value="2026-01-01"></div>
          <div><label>Effective To</label><input id="rcm_nf_to" type="date" value="2028-12-31"></div>
        </div>
        <div style="display:flex;justify-content:flex-end;margin-top:10px">
          <button type="button" class="ok" onclick="window.RcmUI.createFeeSchedule()">Save Fee Schedule</button>
        </div>
      </div>` : ''}

      ${(canWrite && state.showNewRuleForm) ? `
      <div class="rcm-panel" style="margin-bottom:14px;border-color:var(--primary)">
        <h3 style="margin:0 0 10px">Draft Versioned Payer Rule</h3>
        <div class="rcm-form-grid">
          <div><label>Payer</label><select id="rcm_nr_payer">${payers.map((p) => `<option value="${Number(p.id)}">${esc(p.name)}</option>`).join('')}</select></div>
          <div><label>Category</label><select id="rcm_nr_cat"><option value="authorization">Authorization</option><option value="coding">Coding / Modifiers</option><option value="provider">Provider / Enrollment</option><option value="location">Location / POS</option><option value="units">Units / Caps</option><option value="documentation">Documentation</option><option value="benefits">Benefits</option></select></div>
          <div><label>CPT Code (* for all)</label><input id="rcm_nr_cpt" value="97153"></div>
          <div><label>Severity</label><select id="rcm_nr_sev"><option value="blocking">Blocking</option><option value="warning">Warning</option></select></div>
          <div><label>Conditions JSON</label><input id="rcm_nr_cond" value='{"max_units_per_session":24}'></div>
          <div><label>Source Reference</label><input id="rcm_nr_src" placeholder="Payer Companion Guide / Contract Sec."></div>
        </div>
        <div style="display:flex;justify-content:flex-end;margin-top:10px">
          <button type="button" class="ok" onclick="window.RcmUI.createRule()">Create Draft Rule</button>
        </div>
      </div>` : ''}

      <div class="rcm-panel" style="margin-bottom:16px">
        <div class="table-responsive">
          <table>
            <thead>
              <tr>
                <th>Payer</th>
                <th>Type / State</th>
                <th class="rcm-num">Timely Filing</th>
                <th>Clearinghouse Directory Routing</th>
                <th class="rcm-num">Rates / Rules</th>
              </tr>
            </thead>
            <tbody>
              ${payers.map((p) => {
                const rt = p.clearinghouse_routing || {};
                const oaId = (rt.office_ally_sandbox && rt.office_ally_sandbox['837P']) || 'Pending';
                const avId = (rt.availity_sandbox && rt.availity_sandbox['837P']) || 'Pending';
                return `
                <tr>
                  <td><b>${esc(p.name)}</b><div class="rcm-sub">${esc(p.notes)}</div></td>
                  <td>${esc(fmtPayerType(p.payer_type))} · ${esc(p.state_code)}</td>
                  <td class="rcm-num">${Number(p.timely_filing_days)}d</td>
                  <td class="rcm-num">Office Ally: <b>${esc(oaId)}</b><div class="rcm-sub">Availity: ${esc(avId)}</div></td>
                  <td class="rcm-num">${Number(p.fee_schedules_count)} rates · ${Number(p.approved_rules_count)} approved (${Number(p.draft_rules_count)} draft)</td>
                </tr>`;
              }).join('')}
            </tbody>
          </table>
        </div>
      </div>

      <div class="rcm-two-col">
        <div class="rcm-panel">
          <h3 style="margin:0 0 10px">Effective-Dated Fee Schedules (${fees.length})</h3>
          <div class="table-responsive">
            <table>
              <thead>
                <tr><th>Payer</th><th>CPT</th><th>Provider</th><th class="rcm-num">Rate</th><th>Unit Rule</th></tr>
              </thead>
              <tbody>
                ${fees.map((f) => `
                  <tr>
                    <td>${esc(f.payer_name)}</td>
                    <td class="rcm-num"><b>${esc(f.cpt_code)}</b></td>
                    <td>${esc(f.provider_type)}</td>
                    <td class="rcm-num"><b>${money(f.rate)}</b></td>
                    <td class="rcm-sub">${esc(f.unit_rule)}</td>
                  </tr>
                `).join('')}
              </tbody>
            </table>
          </div>
        </div>

        <div class="rcm-panel">
          <h3 style="margin:0 0 10px">Versioned Payer Rules (${rules.length})</h3>
          <div class="table-responsive">
            <table>
              <thead>
                <tr><th>Payer</th><th>Category / CPT</th><th>Ver</th><th>Status</th><th>Action</th></tr>
              </thead>
              <tbody>
                ${rules.map((r) => `
                  <tr>
                    <td><b>${esc(r.payer_name)}</b><div class="rcm-sub">${esc(r.source_reference || 'No source ref')}</div></td>
                    <td>${esc(r.category)} <span class="rcm-num">(${esc(r.service_code)})</span></td>
                    <td class="rcm-num">v${Number(r.version)}</td>
                    <td>${statusPill(r.status)}</td>
                    <td>
                      ${(canWrite && r.status === 'draft')
                        ? `<button type="button" class="ok" style="padding:4px 9px;min-height:28px;font-size:0.74rem" onclick="window.RcmUI.approveRule(${Number(r.id)})">Approve</button>`
                        : `<span class="rcm-sub">${esc(r.approved_by || 'Locked')}</span>`}
                    </td>
                  </tr>
                `).join('')}
              </tbody>
            </table>
          </div>
        </div>
      </div>`;
  }

  function renderAnalyticsTab(ov) {
    const perf = ov.payerPerformance || [];
    const events = ov.events || [];
    const fin = ov.financial || {};

    return `
      <div class="rcm-section-head">
        <div>
          <h2 style="margin:0 0 2px">Payer Performance &amp; Contract Reconciliation</h2>
          <p class="rcm-sub" style="margin:0">Expected contract variance: <b>${money(fin.contract_variance)}</b> across ${Number(fin.total_claims || 0)} active claims.</p>
        </div>
      </div>

      <div class="rcm-panel" style="margin-bottom:16px">
        <div class="table-responsive">
          <table>
            <thead>
              <tr>
                <th>Payer</th>
                <th class="rcm-num">Claims</th>
                <th class="rcm-num">Billed</th>
                <th class="rcm-num">Paid</th>
                <th class="rcm-num">AR Balance</th>
                <th class="rcm-num">Denial Rate</th>
                <th class="rcm-num">Collection Rate</th>
              </tr>
            </thead>
            <tbody>
              ${perf.map((p) => `
                <tr>
                  <td><b>${esc(p.payer_name)}</b><div class="rcm-sub">${esc(fmtPayerType(p.payer_type))}</div></td>
                  <td class="rcm-num">${Number(p.claims_count)}</td>
                  <td class="rcm-num">${money(p.total_billed)}</td>
                  <td class="rcm-num"><b>${money(p.total_paid)}</b></td>
                  <td class="rcm-num">${money(p.ar_balance)}</td>
                  <td class="rcm-num">${Number(p.denial_rate_pct)}%</td>
                  <td class="rcm-num"><b>${Number(p.collection_rate_pct)}%</b></td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>
      </div>

      <div class="rcm-panel">
        <h3 style="margin:0 0 10px">Append-Only RCM Domain Event Outbox (${events.length})</h3>
        <div class="table-responsive">
          <table>
            <thead>
              <tr>
                <th>Timestamp</th>
                <th>Event Name</th>
                <th>Resource</th>
                <th>HMAC Signature</th>
              </tr>
            </thead>
            <tbody>
              ${events.length ? events.map((ev) => `
                <tr>
                  <td class="rcm-num">${esc(String(ev.created_at || '').slice(0, 19).replace('T', ' '))}</td>
                  <td class="rcm-num"><b>${esc(ev.event_name)}</b></td>
                  <td class="rcm-sub">${esc(ev.resource_type)} : ${esc(String(ev.resource_id || '').slice(0, 16))}</td>
                  <td class="rcm-num rcm-sub">${esc(String(ev.signature_hmac || '').slice(0, 16))}</td>
                </tr>
              `).join('') : `<tr><td colspan="4" style="text-align:center;color:var(--slate-500);padding:16px">Domain events will stream here as claims, eligibility checks, and 835 remittances are processed.</td></tr>`}
            </tbody>
          </table>
        </div>
      </div>`;
  }

  async function renderBillingView() {
    const ov = await req('GET', '/api/v1/rcm/overview');
    state.lastOverview = ov;
    const fin = ov.financial || {};
    const openHoldsCount = (ov.holds || []).filter((h) => h.status === 'open').length;

    const tabs = [
      ['sessions', `Sessions (${(ov.unbilledSessions || []).length + openHoldsCount})`],
      ['claims', `Claims 837P (${(ov.claims || []).length})`],
      ['era', `ERA 835 (${(ov.eras || []).length})`],
      ['denials', `Denials (${Number(fin.open_denials_count || 0)})`],
      ['authorizations', `Auths & Elig (${(ov.authorizations || []).length})`],
      ['payers', `Payers & Rules (${((ov.payersBundle && ov.payersBundle.payers) || []).length})`],
      ['analytics', 'Analytics']
    ];

    let tabBody = '';
    if (state.tab === 'sessions') tabBody = renderSessionsTab(ov);
    else if (state.tab === 'claims') tabBody = renderClaimsTab(ov);
    else if (state.tab === 'era') tabBody = renderEraTab(ov);
    else if (state.tab === 'denials') tabBody = renderDenialsTab(ov);
    else if (state.tab === 'authorizations') tabBody = renderAuthorizationsTab(ov);
    else if (state.tab === 'payers') tabBody = renderPayersTab(ov);
    else tabBody = renderAnalyticsTab(ov);

    return `
      <div class="rcm-wrap">
        <div class="rcm-head">
          <div>
            <h1 style="margin:0 0 3px">Multi-Payer ABA Billing &amp; RCM</h1>
            <p class="rcm-sub" style="margin:0">California-ready X12 837P claims, transactional authorization unit ledger, versioned payer rules, and 835 ERA reconciliation.</p>
          </div>
          ${!ov.canWriteFinancial ? `<div class="rcm-pill is-info">Clinical Read-Only Scope</div>` : ''}
        </div>

        <div class="kpi-metric-strip" style="margin-bottom:16px">
          <div class="kpi-metric-cell">
            <div class="kpi-metric-head"><span class="kpi-dot is-ok"></span>Total Billed</div>
            <div class="kpi-metric-val rcm-num">${money(fin.total_billed)}</div>
            <div class="kpi-metric-foot">AR Balance: ${money(fin.total_ar_balance)}</div>
          </div>
          <div class="kpi-metric-cell">
            <div class="kpi-metric-head"><span class="kpi-dot is-ok"></span>835 Collected</div>
            <div class="kpi-metric-val rcm-num">${money(fin.total_paid)}</div>
            <div class="kpi-metric-foot">Contractual Adj: ${money(fin.total_contractual_adj)}</div>
          </div>
          <div class="kpi-metric-cell">
            <div class="kpi-metric-head"><span class="kpi-dot is-sup"></span>Clean Claim Rate</div>
            <div class="kpi-metric-val rcm-num">${Number(fin.clean_claim_rate_pct || 0)}%</div>
            <div class="kpi-metric-foot">${openHoldsCount} open billing hold${openHoldsCount === 1 ? '' : 's'}</div>
          </div>
          <div class="kpi-metric-cell">
            <div class="kpi-metric-head"><span class="kpi-dot ${Number(fin.open_denials_count || 0) > 0 ? 'is-bad' : 'is-warn'}"></span>Open Denials</div>
            <div class="kpi-metric-val rcm-num">${Number(fin.open_denials_count || 0)}</div>
            <div class="kpi-metric-foot">${money(fin.open_denials_amount)} at risk · ${Number(fin.unmatched_exceptions_count || 0)} unmatched</div>
          </div>
        </div>

        <div class="rcm-tabs" role="tablist">
          ${tabs.map(([id, label]) => `
            <button type="button" role="tab" aria-selected="${state.tab === id ? 'true' : 'false'}" class="rcm-tab-btn ${state.tab === id ? 'is-active' : ''}" onclick="window.RcmUI.setTab('${id}')">${esc(label)}</button>
          `).join('')}
        </div>

        <div class="rcm-tab-body">
          ${tabBody}
        </div>
        ${renderInspectModal()}
      </div>`;
  }

  window.RcmUI = {
    renderBillingView,
    setTab: (tab) => {
      state.tab = tab;
      rerender();
    },
    setAdapter: (adapterId) => {
      state.adapter = adapterId;
    },
    toggleForm: (key) => {
      state[key] = !state[key];
      rerender();
    },
    closeInspect: () => {
      state.inspectModal = null;
      rerender();
    },
    copyInspectCode: () => {
      const pre = document.getElementById('rcm_inspect_pre');
      if (pre && navigator.clipboard) {
        navigator.clipboard.writeText(pre.textContent || '').then(() => notify('Copied X12 EDI payload to clipboard.')).catch(() => {});
      }
    },
    billSession: async (sessionId) => {
      try {
        const res = await req('POST', `/api/v1/sessions/${Number(sessionId)}/bill`, {});
        notify(res.claim_eligible
          ? `Session #${sessionId} validated (${res.calculated_units} units, ${money(res.charge_amount)}) and ready for 837P.`
          : `Session #${sessionId} placed on hold (${(res.holds || []).length} rule check(s)).`);
        rerender();
      } catch (e) { alert(e.message); }
    },
    billStandalone: async () => {
      try {
        const mods = valOf('rcm_st_mod').split(',').map((s) => s.trim().toUpperCase()).filter(Boolean);
        const res = await req('POST', '/api/v1/sessions/standalone/bill', {
          source_mode: 'standalone',
          client_id: Number(valOf('rcm_st_client')),
          rendering_provider_id: Number(valOf('rcm_st_prov')),
          service_date: valOf('rcm_st_dos'),
          services: [{
            cpt_code: valOf('rcm_st_cpt'),
            duration_minutes: Number(valOf('rcm_st_dur')),
            place_of_service: valOf('rcm_st_pos'),
            modifiers: mods,
            diagnosis_code: valOf('rcm_st_diag', 'F84.0')
          }]
        });
        state.showStandaloneForm = false;
        notify(res.claim_eligible
          ? `Standalone line validated (${res.calculated_units} units, ${money(res.charge_amount)}).`
          : `Standalone line placed on hold (${(res.holds || []).length} issue(s)).`);
        rerender();
      } catch (e) { alert(e.message); }
    },
    resolveHold: async (holdId, action) => {
      try {
        await req('POST', `/api/v1/billing/holds/${Number(holdId)}/resolve`, { action });
        notify('Billing hold updated.');
        rerender();
      } catch (e) { alert(e.message); }
    },
    createClaimFromLine: async (lineId) => {
      try {
        const clm = await req('POST', '/api/v1/claims', {
          billing_line_ids: [Number(lineId)],
          clearinghouse_adapter: state.adapter
        });
        state.tab = 'claims';
        notify(`Generated X12 837P Claim ${clm.control_number} (${money(clm.total_charge)}).`);
        rerender();
      } catch (e) { alert(e.message); }
    },
    submitClaim: async (claimId) => {
      try {
        const idempKey = `ui-sub-${claimId}-${Date.now()}`;
        const res = await req('POST', `/api/v1/claims/${Number(claimId)}/submit`, {
          clearinghouse_connection_id: state.adapter,
          submission_mode: 'sandbox'
        }, { 'Idempotency-Key': idempKey });
        notify(`Submitted ${res.control_number} via ${res.adapter} (Ref ${res.clearinghouse_reference}).`);
        rerender();
      } catch (e) { alert(e.message); }
    },
    processAck: async (claimId) => {
      try {
        const res = await req('POST', `/api/v1/claims/${Number(claimId)}/ack`, { accept: true });
        notify(`Processed 999 + 277CA for ${res.control_number}: status is now "${res.claim_status}".`);
        rerender();
      } catch (e) { alert(e.message); }
    },
    inspectEdi: async (claimId) => {
      try {
        const res = await req('GET', `/api/v1/claims/${Number(claimId)}/edi`);
        state.inspectModal = {
          title: `X12 837P EDI : ${res.control_number}`,
          subtitle: `ANSI X12 005010X222A1 (Frequency Code ${res.frequency_code})`,
          code: res.edi_837p
        };
        rerender();
      } catch (e) { alert(e.message); }
    },
    inspectEra: (eraId) => {
      const era = ((state.lastOverview && state.lastOverview.eras) || []).find((e) => Number(e.id) === Number(eraId));
      if (!era) return;
      state.inspectModal = {
        title: `X12 835 ERA : ${era.trace_number || era.eft_reference}`,
        subtitle: `ANSI X12 005010X221A1 · Check Date ${fmtDate(era.check_date)} · Total ${money(era.total_paid_amount)}`,
        code: era.raw_payload
      };
      rerender();
    },
    voidClaim: async (claimId) => {
      if (!confirm('Issue a Frequency-8 Void claim and reverse consumed authorization units?')) return;
      try {
        const res = await req('POST', `/api/v1/claims/${Number(claimId)}/void`, { reason: 'Voided from RCM Workbench' });
        notify(`Created Void Claim ${res.void_claim.control_number} and reversed auth units.`);
        rerender();
      } catch (e) { alert(e.message); }
    },
    correctClaim: async (claimId) => {
      try {
        const res = await req('POST', `/api/v1/claims/${Number(claimId)}/correct`, {});
        notify(`Created Corrected (Freq-7) Claim ${res.corrected_claim.control_number}.`);
        rerender();
      } catch (e) { alert(e.message); }
    },
    importSandbox835: async () => {
      try {
        const cid = Number(valOf('rcm_era_claim'));
        const scenario = valOf('rcm_era_scenario', 'paid_full');
        if (!cid) return alert('Select a claim first.');
        const res = await req('POST', '/api/v1/era/import', {
          clearinghouse_connection_id: state.adapter,
          sandbox_claim_id: cid,
          sandbox_scenario: scenario
        });
        notify(`Imported 835 ${res.trace_number}: ${res.matched_claims.length} matched, ${res.unmatched_exceptions.length} exceptions, ${res.denials_created.length} denial(s).`);
        rerender();
      } catch (e) { alert(e.message); }
    },
    importRaw835: async () => {
      try {
        const raw = valOf('rcm_raw_835');
        if (!raw) return alert('Paste a raw X12 835 payload first.');
        const res = await req('POST', '/api/v1/era/import', {
          clearinghouse_connection_id: state.adapter,
          raw_835: raw,
          format: 'X12_835'
        });
        notify(`Imported 835 ${res.trace_number}: ${res.matched_claims.length} matched, ${res.unmatched_exceptions.length} exceptions.`);
        rerender();
      } catch (e) { alert(e.message); }
    },
    reversePayment: async (paymentId) => {
      if (!confirm('Create an immutable negative reversal entry for this payment?')) return;
      try {
        await req('POST', `/api/v1/payments/${Number(paymentId)}/reverse`, { reason: 'Billing desk reversal' });
        notify('Immutable payment reversal recorded and claim balances recalculated.');
        rerender();
      } catch (e) { alert(e.message); }
    },
    updateDenial: async (denialId) => {
      try {
        const st = valOf(`rcm_den_st_${denialId}`, 'in_review');
        await req('PATCH', `/api/v1/denials/${Number(denialId)}`, { status: st, note: `Updated from Denial Queue to ${st}` });
        notify(`Denial #${denialId} updated to ${st}.`);
        rerender();
      } catch (e) { alert(e.message); }
    },
    createAuthorization: async () => {
      try {
        await req('POST', '/api/v1/authorizations', {
          client_id: Number(valOf('rcm_na_client')),
          payer_id: Number(valOf('rcm_na_payer')),
          auth_number: valOf('rcm_na_num'),
          effective_from: valOf('rcm_na_from'),
          effective_to: valOf('rcm_na_to'),
          diagnosis_code: valOf('rcm_na_diag', 'F84.0'),
          lines: [{ cpt_code: valOf('rcm_na_cpt', '97153'), approved_units: Number(valOf('rcm_na_units')) }]
        });
        state.showNewAuthForm = false;
        notify('Prior authorization saved to transactional ledger.');
        rerender();
      } catch (e) { alert(e.message); }
    },
    createInsurance: async () => {
      try {
        await req('POST', '/api/v1/patient-insurance', {
          client_id: Number(valOf('rcm_ni_client')),
          payer_id: Number(valOf('rcm_ni_payer')),
          member_id: valOf('rcm_ni_mem'),
          group_number: valOf('rcm_ni_grp'),
          cob_order: Number(valOf('rcm_ni_cob', '1')),
          effective_from: valOf('rcm_ni_from'),
          effective_to: valOf('rcm_ni_to'),
          aba_benefit_verified: valOf('rcm_ni_aba') === '1'
        });
        state.showNewInsForm = false;
        notify('Patient insurance policy saved with encrypted Member ID.');
        rerender();
      } catch (e) { alert(e.message); }
    },
    runEligibility: async (clientId, insId) => {
      try {
        const res = await req('POST', '/api/v1/eligibility/check', {
          client_id: Number(clientId),
          patient_insurance_id: Number(insId),
          adapter: state.adapter
        });
        notify(`270/271 Result: ${res.coverage_status} (ABA benefit ${res.aba_benefit_detected ? 'detected' : 'verify separately'}).`);
        rerender();
      } catch (e) { alert(e.message); }
    },
    createPayer: async () => {
      try {
        const oa = valOf('rcm_np_oa');
        const av = valOf('rcm_np_av');
        await req('POST', '/api/v1/payers', {
          name: valOf('rcm_np_name'),
          payer_type: valOf('rcm_np_type', 'commercial'),
          state_code: valOf('rcm_np_state', 'CA'),
          timely_filing_days: Number(valOf('rcm_np_tf', '180')),
          clearinghouse_routing: {
            office_ally_sandbox: oa ? { '837P': oa, '270': oa, '835': oa } : {},
            availity_sandbox: av ? { '837P': av, '270': av, '835': av } : {}
          }
        });
        state.showNewPayerForm = false;
        notify('Payer added to directory.');
        rerender();
      } catch (e) { alert(e.message); }
    },
    createFeeSchedule: async () => {
      try {
        await req('POST', '/api/v1/fee-schedules', {
          contract_id: Number(valOf('rcm_nf_ctr')),
          cpt_code: valOf('rcm_nf_cpt'),
          provider_type: valOf('rcm_nf_prov', 'RBT'),
          place_of_service: valOf('rcm_nf_pos', '*'),
          rate: Number(valOf('rcm_nf_rate')),
          unit_rule: valOf('rcm_nf_rule', 'cms_8_min'),
          effective_from: valOf('rcm_nf_from'),
          effective_to: valOf('rcm_nf_to')
        });
        state.showNewFeeForm = false;
        notify('Contracted fee schedule saved.');
        rerender();
      } catch (e) { alert(e.message); }
    },
    createRule: async () => {
      try {
        let cond = {};
        try { cond = JSON.parse(valOf('rcm_nr_cond', '{}')); } catch { return alert('Conditions must be valid JSON.'); }
        await req('POST', '/api/v1/payer-rules', {
          payer_id: Number(valOf('rcm_nr_payer')),
          category: valOf('rcm_nr_cat', 'authorization'),
          service_code: valOf('rcm_nr_cpt', '*'),
          severity: valOf('rcm_nr_sev', 'blocking'),
          conditions: cond,
          source_reference: valOf('rcm_nr_src')
        });
        state.showNewRuleForm = false;
        notify('Draft payer rule created. Approve with source reference before it affects production claims.');
        rerender();
      } catch (e) { alert(e.message); }
    },
    approveRule: async (ruleId) => {
      try {
        await req('POST', `/api/v1/payer-rules/${Number(ruleId)}/approve`, {});
        notify('Payer rule approved and activated.');
        rerender();
      } catch (e) { alert(e.message); }
    }
  };
})();
