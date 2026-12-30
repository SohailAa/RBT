// Integrated ABA Billing Module MVP (California-First) UI
// Mounted on window.RcmUI and rendered via #billing route in public/app.js.

(function () {
  if (typeof window === 'undefined') return;

  const state = {
    tab: 'dashboard',
    adapter: 'office_ally_sandbox',
    entryStatusFilter: 'all',
    entryTypeFilter: 'all',
    paymentSection: 'insurance', // 'insurance' | 'private_pay'
    showNewAuthForm: false,
    showNewInsForm: false,
    showNewPayerForm: false,
    showNewFeeForm: false,
    showNewRuleForm: false,
    showNewInvoiceForm: false,
    showManualPayForm: false,
    editEntryModal: null,
    editClientBillingModal: null,
    recordInvPayModal: null,
    inspectModal: null,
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

  function fmtDate(iso) {
    const s = String(iso || '').slice(0, 10);
    if (!s || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return s || 'None';
    const [y, m, d] = s.split('-');
    return `${m}/${d}/${y}`;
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

  function statusPill(st) {
    const k = String(st || 'ready').toLowerCase();
    const map = {
      draft: ['is-neutral', 'Draft'],
      needs_correction: ['is-bad', 'Needs Correction'],
      ready: ['is-ok', 'Ready'],
      on_claim: ['is-info', 'On Claim'],
      validated: ['is-ok', 'Ready'],
      validated_with_warnings: ['is-warn', 'Ready (Warn)'],
      on_hold: ['is-bad', 'Needs Correction'],
      submitted: ['is-info', 'Submitted'],
      clearinghouse_accepted: ['is-info', 'CH Accepted'],
      clearinghouse_rejected: ['is-bad', 'Rejected'],
      payer_received: ['is-info', 'Payer Received'],
      adjudicated: ['is-warn', 'Adjudicated'],
      partial_paid: ['is-warn', 'Partial Paid'],
      partially_paid: ['is-warn', 'Partially Paid'],
      sent: ['is-info', 'Sent'],
      overdue: ['is-bad', 'Overdue'],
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
      unmatched_exceptions: ['is-bad', 'Unmatched'],
      approved: ['is-ok', 'Approved'],
      active: ['is-ok', 'Active'],
      verified: ['is-ok', 'Verified'],
      unverified: ['is-warn', 'Unverified'],
      posted: ['is-ok', 'Posted'],
      reversed: ['is-neutral', 'Reversed'],
      expired: ['is-bad', 'Expired'],
      expiring_soon: ['is-warn', 'Expiring Soon'],
      exhausted: ['is-bad', 'Exhausted'],
      low_units: ['is-warn', 'Low Units'],
      insurance: ['is-info', 'Insurance'],
      private_pay: ['is-ok', 'Private Pay'],
      mixed: ['is-warn', 'Mixed']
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
    if (typeof window.__ebaRcmRender === 'function') window.__ebaRcmRender();
  }

  function notify(msg) {
    if (typeof window.__ebaRcmToast === 'function') window.__ebaRcmToast(msg);
  }

  function downloadCsvBlob(filename, csvText) {
    const blob = new Blob([csvText], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  // ==================== MODALS ====================
  function renderModals(ov) {
    let html = '';

    if (state.inspectModal) {
      const m = state.inspectModal;
      html += `
        <div class="rcm-modal-backdrop" onclick="window.RcmUI.closeModal()">
          <div class="rcm-modal" onclick="event.stopPropagation()">
            <div class="rcm-modal-head">
              <div>
                <h3 style="margin:0">${esc(m.title)}</h3>
                <div class="rcm-sub">${esc(m.subtitle || '')}</div>
              </div>
              <div style="display:flex;gap:8px;align-items:center">
                <button type="button" class="sec" style="padding:6px 11px;min-height:34px" onclick="window.RcmUI.copyInspectCode()">Copy</button>
                <button type="button" class="sec" style="padding:6px 11px;min-height:34px" onclick="window.RcmUI.closeModal()">Close</button>
              </div>
            </div>
            <pre id="rcm_inspect_pre" class="rcm-edi-pre">${esc(m.code || '')}</pre>
          </div>
        </div>`;
    }

    if (state.editEntryModal) {
      const e = state.editEntryModal;
      const cpts = (ov.payersBundle && ov.payersBundle.cptCatalog) || [];
      const posList = (ov.payersBundle && ov.payersBundle.posCatalog) || [];
      const clientAuths = (ov.authorizations || []).filter((a) => Number(a.client_id) === Number(e.client_id));
      html += `
        <div class="rcm-modal-backdrop" onclick="window.RcmUI.closeModal()">
          <div class="rcm-modal" style="max-width:620px" onclick="event.stopPropagation()">
            <div class="rcm-modal-head">
              <div>
                <h3 style="margin:0">Edit &amp; Re-Validate Billing Entry #${Number(e.id)}</h3>
                <div class="rcm-sub">${esc(e.client_name)} · Session #${e.session_id || 'Manual'} · ${fmtDate(e.service_date)}</div>
              </div>
              <button type="button" class="sec" style="padding:5px 10px;min-height:32px" onclick="window.RcmUI.closeModal()">Close</button>
            </div>
            <div class="rcm-form-grid">
              <div>
                <label>Billing Channel</label>
                <select id="rcm_ee_type">
                  <option value="insurance" ${e.billing_type !== 'private_pay' ? 'selected' : ''}>Insurance Claim</option>
                  <option value="private_pay" ${e.billing_type === 'private_pay' ? 'selected' : ''}>Private Pay (Self-Pay)</option>
                </select>
              </div>
              <div>
                <label>CPT Code</label>
                <select id="rcm_ee_cpt">
                  ${cpts.map((c) => `<option value="${esc(c.code)}" ${e.cpt_code === c.code ? 'selected' : ''}>${esc(c.code)} : ${esc(c.name)}</option>`).join('')}
                </select>
              </div>
              <div>
                <label>Place of Service (POS)</label>
                <select id="rcm_ee_pos">
                  ${posList.map((p) => `<option value="${esc(p.code)}" ${String(e.place_of_service) === String(p.code) ? 'selected' : ''}>${esc(p.code)} : ${esc(p.label)}</option>`).join('')}
                </select>
              </div>
              <div>
                <label>Modifiers (comma separated)</label>
                <input id="rcm_ee_mod" value="${esc((e.modifiers || []).join(', '))}" placeholder="e.g. 95, HO">
              </div>
              <div>
                <label>Diagnosis (ICD-10)</label>
                <input id="rcm_ee_diag" value="${esc(e.diagnosis_code || 'F84.0')}">
              </div>
              <div>
                <label>Linked Authorization</label>
                <select id="rcm_ee_auth">
                  <option value="">Auto-resolve active auth</option>
                  ${clientAuths.map((a) => `<option value="${Number(a.id)}" ${Number(e.authorization_id) === Number(a.id) ? 'selected' : ''}>${esc(a.auth_number)} (${fmtDate(a.effective_to)})</option>`).join('')}
                </select>
              </div>
            </div>
            <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:6px">
              <button type="button" class="sec" onclick="window.RcmUI.closeModal()">Cancel</button>
              <button type="button" class="ok" onclick="window.RcmUI.saveRevalidateEntry(${Number(e.id)})">Save &amp; Re-Validate</button>
            </div>
          </div>
        </div>`;
    }

    if (state.editClientBillingModal) {
      const cb = state.editClientBillingModal;
      html += `
        <div class="rcm-modal-backdrop" onclick="window.RcmUI.closeModal()">
          <div class="rcm-modal" style="max-width:640px" onclick="event.stopPropagation()">
            <div class="rcm-modal-head">
              <div>
                <h3 style="margin:0">Client Billing Profile : ${esc(cb.client_name)}</h3>
                <div class="rcm-sub">Configure billing responsibility, billing address, private-pay rate, and family invoice preferences.</div>
              </div>
              <button type="button" class="sec" style="padding:5px 10px;min-height:32px" onclick="window.RcmUI.closeModal()">Close</button>
            </div>
            <div class="rcm-form-grid">
              <div>
                <label>Billing Responsibility</label>
                <select id="rcm_cb_resp">
                  <option value="insurance" ${cb.billing_responsibility === 'insurance' ? 'selected' : ''}>Insurance Primary</option>
                  <option value="private_pay" ${cb.billing_responsibility === 'private_pay' ? 'selected' : ''}>Private Pay (Self-Pay)</option>
                  <option value="mixed" ${cb.billing_responsibility === 'mixed' ? 'selected' : ''}>Mixed (Insurance + Self-Pay)</option>
                </select>
              </div>
              <div>
                <label>Private-Pay Rate ($ / 15m Unit)</label>
                <input id="rcm_cb_rate" type="number" step="0.50" value="${Number(cb.private_pay_rate || 22)}">
              </div>
              <div>
                <label>Invoice Recipient Name</label>
                <input id="rcm_cb_recip" value="${esc(cb.invoice_recipient_name || '')}">
              </div>
              <div>
                <label>Invoice Email</label>
                <input id="rcm_cb_email" type="email" value="${esc(cb.invoice_email || '')}" placeholder="family@example.com">
              </div>
              <div>
                <label>Invoice Frequency</label>
                <select id="rcm_cb_freq">
                  ${['per_session', 'weekly', 'biweekly', 'monthly'].map((f) => `<option value="${f}" ${cb.invoice_frequency === f ? 'selected' : ''}>${f.replace(/_/g, ' ')}</option>`).join('')}
                </select>
              </div>
              <div>
                <label>Payment Terms (Days)</label>
                <input id="rcm_cb_terms" type="number" min="0" max="90" value="${Number(cb.payment_terms_days || 15)}">
              </div>
            </div>
            <div>
              <label>Billing Address</label>
              <input id="rcm_cb_addr" value="${esc(cb.billing_address || '')}" placeholder="Street, City, State, ZIP">
            </div>
            <div>
              <label>Billing Notes</label>
              <input id="rcm_cb_notes" value="${esc(cb.notes || '')}" placeholder="e.g. Send monthly statements on the 1st">
            </div>
            <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:4px">
              <button type="button" class="sec" onclick="window.RcmUI.closeModal()">Cancel</button>
              <button type="button" class="ok" onclick="window.RcmUI.saveClientBilling(${Number(cb.client_id)})">Save Billing Profile</button>
            </div>
          </div>
        </div>`;
    }

    if (state.recordInvPayModal) {
      const inv = state.recordInvPayModal;
      html += `
        <div class="rcm-modal-backdrop" onclick="window.RcmUI.closeModal()">
          <div class="rcm-modal" style="max-width:520px" onclick="event.stopPropagation()">
            <div class="rcm-modal-head">
              <div>
                <h3 style="margin:0">Record Private-Pay Payment</h3>
                <div class="rcm-sub">${esc(inv.invoice_number)} · ${esc(inv.client_name)} · Remaining Balance ${money(inv.balance_due)}</div>
              </div>
              <button type="button" class="sec" style="padding:5px 10px;min-height:32px" onclick="window.RcmUI.closeModal()">Close</button>
            </div>
            <div class="rcm-form-grid">
              <div>
                <label>Amount Received ($)</label>
                <input id="rcm_ip_amt" type="number" step="0.01" min="0.01" value="${Number(inv.balance_due || 0).toFixed(2)}">
              </div>
              <div>
                <label>Payment Method</label>
                <select id="rcm_ip_method">
                  <option value="card">Card (Processor Ref Only)</option>
                  <option value="ach">ACH / Bank Transfer</option>
                  <option value="check">Check</option>
                  <option value="cash">Cash</option>
                  <option value="other">Other</option>
                </select>
              </div>
              <div>
                <label>Payment Date</label>
                <input id="rcm_ip_date" type="date" value="${new Date().toISOString().slice(0, 10)}">
              </div>
              <div>
                <label>Reference / Confirmation #</label>
                <input id="rcm_ip_ref" placeholder="e.g. CHK-4412 or Stripe token ref">
              </div>
            </div>
            <div>
              <label>Note</label>
              <input id="rcm_ip_note" placeholder="Optional receipt note">
            </div>
            <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:4px">
              <button type="button" class="sec" onclick="window.RcmUI.closeModal()">Cancel</button>
              <button type="button" class="ok" onclick="window.RcmUI.submitInvoicePayment(${Number(inv.id)})">Post Payment</button>
            </div>
          </div>
        </div>`;
    }

    return html;
  }

  // ==================== 1. BILLING DASHBOARD ====================
  function renderDashboardTab(ov) {
    const fin = ov.financial || {};
    const entries = ov.billingEntries || [];
    const readyEntries = entries.filter((e) => !e.claim_id && !e.invoice_id && e.review_status === 'ready');
    const needsFixEntries = entries.filter((e) => !e.claim_id && !e.invoice_id && (e.review_status === 'needs_correction' || e.review_status === 'draft'));
    const authWarnings = ov.authWarnings || [];
    const openDenials = (ov.denials || []).filter((d) => !['resolved', 'written_off'].includes(d.status));
    const openInvoices = (ov.invoices || []).filter((i) => !['paid', 'voided'].includes(i.status));
    const statusBreakdown = fin.claims_by_status || [];

    return `
      ${(authWarnings.length || openDenials.length || needsFixEntries.length) ? `
      <div class="rcm-warn-banner" style="margin-bottom:16px">
        <div>
          <b>Action Required in Billing Queue:</b>
          <span>
            ${needsFixEntries.length ? `${needsFixEntries.length} session entry(s) need review/signature` : ''}
            ${needsFixEntries.length && (authWarnings.length || openDenials.length) ? ' · ' : ''}
            ${authWarnings.length ? `${authWarnings.length} authorization warning(s)` : ''}
            ${authWarnings.length && openDenials.length ? ' · ' : ''}
            ${openDenials.length ? `${openDenials.length} open denial(s) (${money(fin.open_denials_amount)})` : ''}
          </span>
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap">
          ${needsFixEntries.length ? `<button type="button" class="sec" style="padding:4px 10px;min-height:30px;font-size:0.78rem" onclick="window.RcmUI.setTab('entries')">Review Entries</button>` : ''}
          ${authWarnings.length ? `<button type="button" class="sec" style="padding:4px 10px;min-height:30px;font-size:0.78rem" onclick="window.RcmUI.setTab('authorizations')">Check Auths</button>` : ''}
          ${openDenials.length ? `<button type="button" class="bad" style="padding:4px 10px;min-height:30px;font-size:0.78rem" onclick="window.RcmUI.setTab('denials')">Work Denials</button>` : ''}
        </div>
      </div>` : ''}

      <div class="rcm-two-col" style="margin-bottom:16px">
        <div class="rcm-panel">
          <div class="flex-between" style="margin-bottom:10px">
            <div>
              <h3 style="margin:0 0 2px">Ready-to-Bill Queue (${readyEntries.length})</h3>
              <div class="rcm-sub">Verified clinical sessions ready for 837P claims or private-pay invoices (${money(fin.ready_to_bill_value)}).</div>
            </div>
            <button type="button" class="sec" style="padding:5px 10px;min-height:32px;font-size:0.78rem" onclick="window.RcmUI.setTab('entries')">Open Entries</button>
          </div>
          <div class="table-responsive">
            <table>
              <thead>
                <tr><th>Date</th><th>Client</th><th>CPT</th><th>Channel</th><th class="rcm-num">Amount</th></tr>
              </thead>
              <tbody>
                ${readyEntries.slice(0, 5).map((e) => `
                  <tr>
                    <td class="rcm-num">${fmtDate(e.service_date)}</td>
                    <td><b>${esc(e.client_name)}</b><div class="rcm-sub">Sess #${e.session_id || 'Man'}</div></td>
                    <td class="rcm-num">${esc(e.cpt_code)} (${Number(e.calculated_units)}u)</td>
                    <td>${statusPill(e.billing_type)}</td>
                    <td class="rcm-num"><b>${money(e.charge_amount)}</b></td>
                  </tr>
                `).join('') || `<tr><td colspan="5" style="text-align:center;color:var(--slate-500);padding:14px">No unbilled ready entries right now.</td></tr>`}
              </tbody>
            </table>
          </div>
        </div>

        <div class="rcm-panel">
          <div class="flex-between" style="margin-bottom:10px">
            <div>
              <h3 style="margin:0 0 2px">Insurance Claims by Status</h3>
              <div class="rcm-sub">Insurance AR: <b>${money(fin.insurance_ar_balance)}</b> · Collected: <b>${money(fin.total_paid)}</b></div>
            </div>
            <button type="button" class="sec" style="padding:5px 10px;min-height:32px;font-size:0.78rem" onclick="window.RcmUI.setTab('claims')">View Claims</button>
          </div>
          <div class="table-responsive">
            <table>
              <thead>
                <tr><th>Status</th><th class="rcm-num">Claims</th><th class="rcm-num">Billed</th><th class="rcm-num">Paid</th><th class="rcm-num">Balance</th></tr>
              </thead>
              <tbody>
                ${statusBreakdown.length ? statusBreakdown.map((s) => `
                  <tr>
                    <td>${statusPill(s.status)}</td>
                    <td class="rcm-num">${Number(s.count)}</td>
                    <td class="rcm-num">${money(s.billed)}</td>
                    <td class="rcm-num">${money(s.paid)}</td>
                    <td class="rcm-num"><b>${money(s.balance)}</b></td>
                  </tr>
                `).join('') : `<tr><td colspan="5" style="text-align:center;color:var(--slate-500);padding:14px">No insurance claims submitted yet.</td></tr>`}
              </tbody>
            </table>
          </div>
        </div>
      </div>

      <div class="rcm-two-col">
        <div class="rcm-panel">
          <div class="flex-between" style="margin-bottom:10px">
            <div>
              <h3 style="margin:0 0 2px">Private-Pay Receivables (${openInvoices.length} Open)</h3>
              <div class="rcm-sub">Private-Pay AR: <b>${money(fin.private_pay_ar_balance)}</b> · Collected: <b>${money(fin.private_pay_paid)}</b> (tracked separately from insurance)</div>
            </div>
            <button type="button" class="sec" style="padding:5px 10px;min-height:32px;font-size:0.78rem" onclick="window.RcmUI.openPrivatePayTab()">Open Invoices</button>
          </div>
          <div class="table-responsive">
            <table>
              <thead>
                <tr><th>Invoice #</th><th>Client</th><th>Due</th><th class="rcm-num">Balance</th><th>Status</th></tr>
              </thead>
              <tbody>
                ${openInvoices.slice(0, 5).map((inv) => `
                  <tr>
                    <td class="rcm-num"><b>${esc(inv.invoice_number)}</b></td>
                    <td>${esc(inv.client_name)}</td>
                    <td class="rcm-num">${fmtDate(inv.due_date)}</td>
                    <td class="rcm-num"><b>${money(inv.balance_due)}</b></td>
                    <td>${statusPill(inv.status)}</td>
                  </tr>
                `).join('') || `<tr><td colspan="5" style="text-align:center;color:var(--slate-500);padding:14px">No open private-pay invoices.</td></tr>`}
              </tbody>
            </table>
          </div>
        </div>

        <div class="rcm-panel">
          <div class="flex-between" style="margin-bottom:10px">
            <div>
              <h3 style="margin:0 0 2px">Authorization Utilization &amp; Expiry Alerts</h3>
              <div class="rcm-sub">Monitors upcoming 30-day expirations and ≥ 80% unit consumption across active clients.</div>
            </div>
            <button type="button" class="sec" style="padding:5px 10px;min-height:32px;font-size:0.78rem" onclick="window.RcmUI.setTab('authorizations')">Manage Auths</button>
          </div>
          ${authWarnings.length ? authWarnings.map((a) => `
            <div style="padding:8px 10px;border:1px solid #fde68a;background:#fffbeb;border-radius:8px;margin-bottom:8px;font-size:0.8rem">
              <b>${esc(a.client_name)}</b> (${esc(a.auth_number)} · ${esc(a.payer_name)})
              <div style="color:#92400e;margin-top:2px">${esc((a.warning_messages || []).join(' | '))}</div>
            </div>
          `).join('') : `<div style="padding:14px;text-align:center;color:var(--slate-500);font-size:0.84rem">All active authorizations are within valid dates and healthy unit balances.</div>`}
        </div>
      </div>`;
  }

  // ==================== 2. BILLING ENTRIES (AUTO-SYNCED FROM COMPLETED SESSIONS) ====================
  function renderEntriesTab(ov) {
    const canWrite = Boolean(ov.canWriteFinancial);
    const canOverride = Boolean(ov.canApproveOverrides);
    const allEntries = ov.billingEntries || [];
    const filtered = allEntries.filter((e) => {
      if (state.entryStatusFilter !== 'all' && e.review_status !== state.entryStatusFilter) return false;
      if (state.entryTypeFilter !== 'all' && e.billing_type !== state.entryTypeFilter) return false;
      return true;
    });

    const authHoldCodes = new Set(['AUTHORIZATION_MISSING', 'AUTHORIZATION_DATE_OUT_OF_RANGE', 'AUTHORIZATION_UNITS_EXCEEDED', 'AUTHORIZATION_CPT_MISMATCH']);

    return `
      <div class="rcm-section-head">
        <div>
          <h2 style="margin:0 0 2px">Billing Entries (${filtered.length} of ${allEntries.length})</h2>
          <p class="rcm-sub" style="margin:0">Completed clinical sessions appear here automatically linked to source session, provider, authorization, and claim or invoice status.</p>
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
          <select style="margin:0;min-height:34px;width:auto" onchange="window.RcmUI.setEntryFilter('status',this.value)">
            <option value="all" ${state.entryStatusFilter === 'all' ? 'selected' : ''}>All Review States</option>
            ${['ready', 'needs_correction', 'draft', 'on_claim', 'submitted', 'paid', 'denied', 'voided'].map((s) => `<option value="${s}" ${state.entryStatusFilter === s ? 'selected' : ''}>${s.replace(/_/g, ' ')}</option>`).join('')}
          </select>
          <select style="margin:0;min-height:34px;width:auto" onchange="window.RcmUI.setEntryFilter('type',this.value)">
            <option value="all" ${state.entryTypeFilter === 'all' ? 'selected' : ''}>All Channels</option>
            <option value="insurance" ${state.entryTypeFilter === 'insurance' ? 'selected' : ''}>Insurance</option>
            <option value="private_pay" ${state.entryTypeFilter === 'private_pay' ? 'selected' : ''}>Private Pay</option>
          </select>
          ${canWrite ? `<button type="button" class="sec" style="min-height:34px;padding:5px 11px;font-size:0.8rem" onclick="window.RcmUI.syncSessions()">Sync Sessions</button>` : ''}
        </div>
      </div>

      <div class="rcm-panel">
        <div class="table-responsive">
          <table>
            <thead>
              <tr>
                <th>Date &amp; Source</th>
                <th>Client &amp; Provider</th>
                <th>CPT / POS / Channel</th>
                <th class="rcm-num">Units &amp; Rate</th>
                <th>Auth &amp; Validation</th>
                <th>Review Status</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>
              ${filtered.length ? filtered.map((e) => {
                const openHolds = e.open_holds || [];
                const hasAuthHold = openHolds.some((h) => authHoldCodes.has(h.reason_code));
                const isUnlinked = !e.claim_id && !e.invoice_id && e.review_status !== 'voided';
                const canBuildClaim = canWrite && isUnlinked && e.billing_type !== 'private_pay' && Number(e.claim_eligible) === 1;
                const canBuildInv = canWrite && isUnlinked && e.billing_type === 'private_pay' && Number(e.claim_eligible) === 1;
                return `
                <tr>
                  <td class="rcm-num">
                    <b>${fmtDate(e.service_date)}</b>
                    <div class="rcm-sub">${e.start_time && e.end_time ? `${esc(e.start_time)}-${esc(e.end_time)} · ` : ''}Session #${e.session_id || 'Man'}</div>
                  </td>
                  <td>
                    <b>${esc(e.client_name)}</b>
                    <div class="rcm-sub">${esc(e.provider_name || 'Provider')}${e.supervisor_name ? ` · Sup: ${esc(e.supervisor_name)}` : ''}</div>
                  </td>
                  <td>
                    <span class="rcm-num"><b>${esc(e.cpt_code)}</b></span>${(e.modifiers || []).length ? ` <span class="rcm-num">:${esc(e.modifiers.join(','))}</span>` : ''} · POS ${esc(e.place_of_service)}
                    <div style="margin-top:3px">${statusPill(e.billing_type)} <span class="rcm-sub">${esc(e.payer_name)}</span></div>
                  </td>
                  <td class="rcm-num">
                    <b>${money(e.charge_amount)}</b>
                    <div class="rcm-sub">${Number(e.calculated_units)}u @ ${money(e.contracted_rate)}</div>
                  </td>
                  <td style="max-width:250px">
                    ${e.authorization_number ? `<div class="rcm-num" style="font-size:0.78rem">Auth ${esc(e.authorization_number)}</div>` : ''}
                    ${e.override_by ? `<div class="rcm-sub" style="color:#92400e">Override by ${esc(e.override_by)}: ${esc(e.override_reason)}</div>` : ''}
                    ${openHolds.length ? openHolds.map((h) => `<div class="rcm-sub" style="color:#991b1b">• ${esc(h.message)}</div>`).join('') : `<div class="rcm-sub" style="color:#065f46">All validation checks passed</div>`}
                  </td>
                  <td>
                    ${statusPill(e.review_status)}
                    ${e.claim_control_number ? `<div class="rcm-sub rcm-num">${esc(e.claim_control_number)} (${esc(e.claim_status)})</div>` : ''}
                    ${e.invoice_number ? `<div class="rcm-sub rcm-num">${esc(e.invoice_number)} (${esc(e.invoice_status)})</div>` : ''}
                  </td>
                  <td>
                    <div class="rcm-action-stack">
                      ${canBuildClaim ? `<button type="button" class="ok" style="padding:4px 9px;min-height:30px;font-size:0.75rem" onclick="window.RcmUI.createClaimFromLine(${Number(e.id)})">Create Claim</button>` : ''}
                      ${canBuildInv ? `<button type="button" class="ok" style="padding:4px 9px;min-height:30px;font-size:0.75rem" onclick="window.RcmUI.createInvoiceFromEntry(${Number(e.id)},${Number(e.client_id)})">Create Invoice</button>` : ''}
                      ${(canWrite && isUnlinked) ? `<button type="button" class="sec" style="padding:4px 9px;min-height:30px;font-size:0.75rem" onclick="window.RcmUI.openEditEntry(${Number(e.id)})">Edit / Re-Check</button>` : ''}
                      ${(canOverride && isUnlinked && hasAuthHold) ? `<button type="button" class="sec" style="padding:4px 9px;min-height:30px;font-size:0.75rem;color:#92400e;border-color:#fde68a" onclick="window.RcmUI.overrideAuthHold(${Number(e.id)})">Owner Override</button>` : ''}
                    </div>
                  </td>
                </tr>`;
              }).join('') : `<tr><td colspan="7" style="text-align:center;color:var(--slate-500);padding:20px">No billing entries match this filter.</td></tr>`}
            </tbody>
          </table>
        </div>
      </div>`;
  }

  // ==================== 3. CLAIMS ====================
  function renderClaimsTab(ov) {
    const canWrite = Boolean(ov.canWriteFinancial);
    const claims = ov.claims || [];
    const adapters = (ov.payersBundle && ov.payersBundle.adapters) || [];

    return `
      <div class="rcm-section-head">
        <div>
          <h2 style="margin:0 0 2px">Insurance Claims (${claims.length})</h2>
          <p class="rcm-sub" style="margin:0">Review X12 837P payloads before submission. Acknowledgments (999 / 277CA) confirm receipt only and never auto-post payment.</p>
        </div>
        <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
          <label style="margin:0;font-size:0.78rem;color:var(--slate-600)">Clearinghouse</label>
          <select id="rcm_adapter_sel" style="margin:0;min-height:34px;width:auto" onchange="window.RcmUI.setAdapter(this.value)">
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
                <th>Actions</th>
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
                  <td class="rcm-num"><b>${esc(c.control_number)}</b><div class="rcm-sub">${esc(freqLabel)}</div></td>
                  <td><b>${esc(c.client_name)}</b><div class="rcm-sub">${esc(c.payer_name)}</div></td>
                  <td class="rcm-num">${fmtDate(c.service_from)}<div class="rcm-sub">${(c.lines || []).map((l) => `${l.cpt_code} (${l.units}u)`).join(', ')}</div></td>
                  <td class="rcm-num"><b>${money(c.total_charge)}</b></td>
                  <td class="rcm-num">${money(c.total_paid)}<div class="rcm-sub">Allow ${money(c.total_allowed)}</div></td>
                  <td class="rcm-num"><b>${money(c.balance_due)}</b></td>
                  <td>
                    ${statusPill(c.status)}
                    ${ackSummary ? `<div class="rcm-sub">${esc(ackSummary)}</div>` : ''}
                    ${c.payer_claim_control_number ? `<div class="rcm-sub rcm-num">PCCN ${esc(c.payer_claim_control_number)}</div>` : ''}
                  </td>
                  <td>
                    <div class="rcm-action-stack">
                      ${canSub ? `<button type="button" class="ok" style="padding:4px 9px;min-height:30px;font-size:0.75rem" onclick="window.RcmUI.submitClaim(${Number(c.id)})">Submit 837P</button>` : ''}
                      ${canAck ? `<button type="button" class="sec" style="padding:4px 9px;min-height:30px;font-size:0.75rem" onclick="window.RcmUI.processAck(${Number(c.id)})">Process 999/277CA</button>` : ''}
                      <button type="button" class="sec" style="padding:4px 9px;min-height:30px;font-size:0.75rem" onclick="window.RcmUI.inspectEdi(${Number(c.id)})">View 837P</button>
                      ${canMod ? `<button type="button" class="sec" style="padding:4px 9px;min-height:30px;font-size:0.75rem" onclick="window.RcmUI.correctClaim(${Number(c.id)})">Correct</button>` : ''}
                      ${canMod ? `<button type="button" class="sec" style="padding:4px 9px;min-height:30px;font-size:0.75rem;color:#991b1b" onclick="window.RcmUI.voidClaim(${Number(c.id)})">Void</button>` : ''}
                    </div>
                  </td>
                </tr>`;
              }).join('') : `<tr><td colspan="8" style="text-align:center;color:var(--slate-500);padding:20px">No insurance claims created yet. Go to Billing Entries to build a claim from a Ready session.</td></tr>`}
            </tbody>
          </table>
        </div>
      </div>`;
  }

  // ==================== 4. PAYMENTS & PRIVATE-PAY INVOICES ====================
  function renderPaymentsTab(ov) {
    const canWrite = Boolean(ov.canWriteFinancial);
    const claims = (ov.claims || []).filter((c) => c.status !== 'voided');
    const eras = ov.eras || [];
    const payments = ov.payments || [];
    const invoices = ov.invoices || [];
    const clients = ov.clients || [];
    const readyPpEntries = (ov.billingEntries || []).filter((e) => !e.invoice_id && !e.claim_id && e.billing_type === 'private_pay' && Number(e.claim_eligible) === 1);

    return `
      <div class="rcm-section-head">
        <div>
          <h2 style="margin:0 0 2px">Payments &amp; Private-Pay Invoices</h2>
          <p class="rcm-sub" style="margin:0">Insurance remittances and private-pay family invoices are tracked in separate receivables ledgers.</p>
        </div>
        <div class="rcm-subtabs" role="tablist">
          <button type="button" class="rcm-tab-btn ${state.paymentSection === 'insurance' ? 'is-active' : ''}" onclick="window.RcmUI.setPaymentSection('insurance')">Insurance Payments &amp; 835 (${payments.length})</button>
          <button type="button" class="rcm-tab-btn ${state.paymentSection === 'private_pay' ? 'is-active' : ''}" onclick="window.RcmUI.setPaymentSection('private_pay')">Private-Pay Invoices (${invoices.length})</button>
        </div>
      </div>

      ${state.paymentSection === 'insurance' ? `
        ${canWrite ? `
        <div style="display:flex;justify-content:flex-end;margin-bottom:10px">
          <button type="button" class="ok" style="min-height:34px;font-size:0.8rem" onclick="window.RcmUI.toggleForm('showManualPayForm')">${state.showManualPayForm ? 'Hide Manual Payment Form' : '+ Post Manual Insurance Payment'}</button>
        </div>

        ${state.showManualPayForm ? `
        <div class="rcm-panel" style="margin-bottom:16px;border-color:var(--primary)">
          <h3 style="margin:0 0 8px">Manual Insurance Payment &amp; Adjustment Posting</h3>
          <p class="rcm-sub" style="margin:0 0 10px">Allocate EFT/check payments, contractual adjustments, and patient responsibility directly to a claim.</p>
          <div class="rcm-form-grid">
            <div>
              <label>Claim</label>
              <select id="rcm_mp_claim">
                ${claims.length ? claims.map((c) => `<option value="${Number(c.id)}">${esc(c.control_number)} : ${esc(c.client_name)} (Bal ${money(c.balance_due)})</option>`).join('') : '<option value="">No claims available</option>'}
              </select>
            </div>
            <div><label>EFT / Check Reference</label><input id="rcm_mp_ref" placeholder="e.g. EFT-992014"></div>
            <div><label>Payment Date</label><input id="rcm_mp_date" type="date" value="${new Date().toISOString().slice(0, 10)}"></div>
            <div><label>Allowed Amount ($)</label><input id="rcm_mp_allowed" type="number" step="0.01" value="150.00"></div>
            <div><label>Paid Amount ($)</label><input id="rcm_mp_paid" type="number" step="0.01" value="125.00"></div>
            <div><label>Contractual Adj CO-45 ($)</label><input id="rcm_mp_co" type="number" step="0.01" value="0.00"></div>
            <div><label>Patient Responsibility PR ($)</label><input id="rcm_mp_pr" type="number" step="0.01" value="25.00"></div>
            <div><label>Other Adjustment ($)</label><input id="rcm_mp_other" type="number" step="0.01" value="0.00"></div>
          </div>
          <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:10px">
            <button type="button" class="ok" ${claims.length ? '' : 'disabled'} onclick="window.RcmUI.postManualPayment()">Post Payment Allocation</button>
          </div>
        </div>` : ''}

        <div class="rcm-two-col" style="margin-bottom:16px">
          <div class="rcm-panel">
            <h3 style="margin:0 0 8px">Sandbox 835 ERA Remittance Runner</h3>
            <p class="rcm-sub" style="margin:0 0 10px">Generates a standards-compliant X12 835 ERA and posts line-level allocations.</p>
            <div style="display:grid;gap:8px">
              <div>
                <label>Target Claim</label>
                <select id="rcm_era_claim">
                  ${claims.length ? claims.map((c) => `<option value="${Number(c.id)}">${esc(c.control_number)} : ${esc(c.client_name)} (${money(c.total_charge)}, ${esc(c.status)})</option>`).join('') : '<option value="">No claims available</option>'}
                </select>
              </div>
              <div>
                <label>Remittance Scenario</label>
                <select id="rcm_era_scenario">
                  <option value="paid_full">Paid in Full at Contracted Rate</option>
                  <option value="contractual_adj_pr">Contractual Adj (CO-45 12%) + Copay (PR-3)</option>
                  <option value="partial_denied">Denied Line (CO-197 Auth Missing -> Denials)</option>
                  <option value="unmatched_exception">Unmatched Control Number -> Exception Queue</option>
                </select>
              </div>
              <button type="button" class="ok" ${claims.length ? '' : 'disabled'} onclick="window.RcmUI.importSandbox835()">Import &amp; Reconcile Sandbox 835</button>
            </div>
          </div>

          <div class="rcm-panel">
            <h3 style="margin:0 0 8px">Paste Raw X12 835 EDI File</h3>
            <p class="rcm-sub" style="margin:0 0 10px">SHA-256 deduplicated; unmatched lines never auto-close claims.</p>
            <textarea id="rcm_raw_835" rows="5" placeholder="ISA*00*...~ST*835*0001*005010X221A1~BPR*...~TRN*1*...~CLP*...~"></textarea>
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
                <tr><th>Trace #</th><th>Date</th><th class="rcm-num">Total Paid</th><th class="rcm-num">Matched / Unmatched</th><th>Status</th><th>Action</th></tr>
              </thead>
              <tbody>
                ${eras.length ? eras.map((e) => `
                  <tr>
                    <td class="rcm-num"><b>${esc(e.trace_number || e.eft_reference)}</b></td>
                    <td class="rcm-num">${fmtDate(e.check_date)}</td>
                    <td class="rcm-num"><b>${money(e.total_paid_amount)}</b></td>
                    <td class="rcm-num">${Number(e.matched_claims_count)} / ${Number(e.unmatched_claims_count)}</td>
                    <td>${statusPill(e.processing_status)}</td>
                    <td><button type="button" class="sec" style="padding:4px 9px;min-height:30px;font-size:0.75rem" onclick="window.RcmUI.inspectEra(${Number(e.id)})">View 835</button></td>
                  </tr>
                  ${(e.unmatched_exceptions || []).length ? `
                  <tr><td colspan="6" style="background:#fef2f2;color:#991b1b;font-size:0.8rem"><b>Unmatched Exception:</b> ${e.unmatched_exceptions.map((u) => `${esc(u.claim_control_number)} (${money(u.paid_amount)}): ${esc(u.reason)}`).join(' | ')}</td></tr>` : ''}
                `).join('') : `<tr><td colspan="6" style="text-align:center;color:var(--slate-500);padding:14px">No 835 remittances imported yet.</td></tr>`}
              </tbody>
            </table>
          </div>
        </div>

        <div class="rcm-panel">
          <h3 style="margin:0 0 10px">Immutable Insurance Payment Ledger (${payments.length})</h3>
          <div class="table-responsive">
            <table>
              <thead>
                <tr><th>EFT / Check Ref</th><th>Date</th><th class="rcm-num">Amount</th><th>Type</th><th>Status</th><th>Posted By</th><th>Action</th></tr>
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
                    <td>${(canWrite && !Number(p.is_reversal) && p.status !== 'reversed') ? `<button type="button" class="sec" style="padding:4px 9px;min-height:30px;font-size:0.75rem;color:#991b1b" onclick="window.RcmUI.reversePayment(${Number(p.id)})">Reverse Entry</button>` : '<span class="rcm-sub">Immutable</span>'}</td>
                  </tr>
                `).join('') : `<tr><td colspan="7" style="text-align:center;color:var(--slate-500);padding:14px">No insurance payments posted yet.</td></tr>`}
              </tbody>
            </table>
          </div>
        </div>
      ` : `
        ${canWrite ? `
        <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;margin-bottom:10px">
          <div class="rcm-sub">${readyPpEntries.length} approved self-pay billing entry(s) waiting to be invoiced.</div>
          <button type="button" class="ok" style="min-height:34px;font-size:0.8rem" onclick="window.RcmUI.toggleForm('showNewInvoiceForm')">${state.showNewInvoiceForm ? 'Hide Invoice Builder' : '+ New Private-Pay Invoice'}</button>
        </div>

        ${state.showNewInvoiceForm ? `
        <div class="rcm-panel" style="margin-bottom:16px;border-color:var(--primary)">
          <h3 style="margin:0 0 10px">Generate Private-Pay Family Invoice</h3>
          <div class="rcm-form-grid">
            <div><label>Client</label><select id="rcm_inv_client">${clients.map((c) => `<option value="${Number(c.id)}">${esc(c.name)}</option>`).join('')}</select></div>
            <div><label>Service Date</label><input id="rcm_inv_dos" type="date" value="${new Date().toISOString().slice(0, 10)}"></div>
            <div><label>CPT / Service Code</label><input id="rcm_inv_cpt" value="97153"></div>
            <div><label>Description</label><input id="rcm_inv_desc" value="Direct 1:1 ABA Therapy (Private Pay)"></div>
            <div><label>Units (15m)</label><input id="rcm_inv_units" type="number" min="1" value="8"></div>
            <div><label>Rate per Unit ($)</label><input id="rcm_inv_rate" type="number" step="0.50" value="22.00"></div>
            <div><label>Adjustment / Discount ($)</label><input id="rcm_inv_adj" type="number" step="0.50" value="0.00"></div>
            <div><label>Due Date</label><input id="rcm_inv_due" type="date" value="${new Date(Date.now() + 15 * 86400000).toISOString().slice(0, 10)}"></div>
          </div>
          <div style="display:flex;justify-content:flex-end;margin-top:10px">
            <button type="button" class="ok" onclick="window.RcmUI.createManualInvoice()">Generate Draft Invoice</button>
          </div>
        </div>` : ''}` : ''}

        <div class="rcm-panel">
          <h3 style="margin:0 0 10px">Private-Pay Invoices (${invoices.length})</h3>
          <div class="table-responsive">
            <table>
              <thead>
                <tr>
                  <th>Invoice #</th>
                  <th>Client &amp; Recipient</th>
                  <th>Issued / Due</th>
                  <th class="rcm-num">Total</th>
                  <th class="rcm-num">Paid</th>
                  <th class="rcm-num">Balance</th>
                  <th>Status</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                ${invoices.length ? invoices.map((inv) => `
                  <tr>
                    <td class="rcm-num"><b>${esc(inv.invoice_number)}</b><div class="rcm-sub">${(inv.lines || []).length} line(s)</div></td>
                    <td><b>${esc(inv.client_name)}</b><div class="rcm-sub">${esc(inv.recipient_name || '')}</div></td>
                    <td class="rcm-num">${fmtDate(inv.issue_date)}<div class="rcm-sub">Due ${fmtDate(inv.due_date)}</div></td>
                    <td class="rcm-num"><b>${money(inv.total_amount)}</b>${Number(inv.adjustments_total) > 0 ? `<div class="rcm-sub">Adj -${money(inv.adjustments_total)}</div>` : ''}</td>
                    <td class="rcm-num">${money(inv.amount_paid)}</td>
                    <td class="rcm-num"><b>${money(inv.balance_due)}</b></td>
                    <td>${statusPill(inv.status)}</td>
                    <td>
                      <div class="rcm-action-stack">
                        ${(canWrite && inv.status === 'draft') ? `<button type="button" class="sec" style="padding:4px 9px;min-height:30px;font-size:0.75rem" onclick="window.RcmUI.sendInvoice(${Number(inv.id)})">Mark Sent</button>` : ''}
                        ${(canWrite && !['paid', 'voided'].includes(inv.status)) ? `<button type="button" class="ok" style="padding:4px 9px;min-height:30px;font-size:0.75rem" onclick="window.RcmUI.openRecordInvPay(${Number(inv.id)})">Record Payment</button>` : ''}
                        <button type="button" class="sec" style="padding:4px 9px;min-height:30px;font-size:0.75rem" onclick="window.RcmUI.printInvoice(${Number(inv.id)})">Statement</button>
                        ${(canWrite && inv.status !== 'voided' && Number(inv.amount_paid || 0) === 0) ? `<button type="button" class="sec" style="padding:4px 9px;min-height:30px;font-size:0.75rem;color:#991b1b" onclick="window.RcmUI.voidInvoice(${Number(inv.id)})">Void</button>` : ''}
                      </div>
                    </td>
                  </tr>
                `).join('') : `<tr><td colspan="8" style="text-align:center;color:var(--slate-500);padding:20px">No private-pay invoices created yet. Configure a client as Private Pay or click + New Private-Pay Invoice.</td></tr>`}
              </tbody>
            </table>
          </div>
        </div>
      `}`;
  }

  // ==================== 5. DENIALS & REJECTIONS ====================
  function renderDenialsTab(ov) {
    const canWrite = Boolean(ov.canWriteFinancial);
    const denials = ov.denials || [];

    return `
      <div class="rcm-section-head">
        <div>
          <h2 style="margin:0 0 2px">Denials &amp; Rejections Queue (${denials.length})</h2>
          <p class="rcm-sub" style="margin:0">Track CARC/RARC denial reasons, appeal deadlines, assigned follow-up owners, and auditable resolution history.</p>
        </div>
      </div>

      <div class="rcm-panel">
        <div class="table-responsive">
          <table>
            <thead>
              <tr><th>Claim / Client</th><th>CARC / RARC</th><th>Category &amp; Detail</th><th class="rcm-num">Denied Amt</th><th class="rcm-num">Appeal Due</th><th>Status</th><th>Update</th></tr>
            </thead>
            <tbody>
              ${denials.length ? denials.map((d) => `
                <tr>
                  <td><b>${esc(d.control_number)}</b><div class="rcm-sub">${esc(d.client_name)} · ${esc(d.payer_name)}</div></td>
                  <td class="rcm-num"><b>${esc(d.carc_code)}</b>${d.rarc_code ? `<div class="rcm-sub">${esc(d.rarc_code)}</div>` : ''}</td>
                  <td style="max-width:260px"><b>${esc(d.category)}</b><div class="rcm-sub">${esc(d.description)}</div></td>
                  <td class="rcm-num"><b>${money(d.denied_amount)}</b></td>
                  <td class="rcm-num">${fmtDate(d.appeal_deadline)}</td>
                  <td>${statusPill(d.status)}</td>
                  <td>
                    ${canWrite ? `
                    <div style="display:flex;gap:6px;align-items:center">
                      <select id="rcm_den_st_${Number(d.id)}" style="margin:0;min-height:30px;padding:3px 6px;font-size:0.75rem;width:auto">
                        ${['open', 'in_review', 'appealed', 'resubmitted', 'resolved', 'written_off'].map((st) => `<option value="${st}" ${d.status === st ? 'selected' : ''}>${st.replace(/_/g, ' ')}</option>`).join('')}
                      </select>
                      <button type="button" class="sec" style="padding:4px 9px;min-height:30px;font-size:0.75rem" onclick="window.RcmUI.updateDenial(${Number(d.id)})">Save</button>
                    </div>` : '<span class="rcm-sub">Read-only</span>'}
                  </td>
                </tr>
              `).join('') : `<tr><td colspan="7" style="text-align:center;color:var(--slate-500);padding:20px">No denials or rejections in queue.</td></tr>`}
            </tbody>
          </table>
        </div>
      </div>`;
  }

  // ==================== 6. AUTHORIZATIONS ====================
  function renderAuthorizationsTab(ov) {
    const canWrite = Boolean(ov.canWriteFinancial);
    const auths = ov.authorizations || [];
    const clients = ov.clients || [];
    const payers = (ov.payersBundle && ov.payersBundle.payers) || [];

    return `
      <div class="rcm-section-head">
        <div>
          <h2 style="margin:0 0 2px">Authorizations &amp; Unit Ledger (${auths.length})</h2>
          <p class="rcm-sub" style="margin:0">Approved, reserved, consumed, and remaining units reconcile atomically with automatic expiration and low-unit warnings.</p>
        </div>
        ${canWrite ? `<button type="button" class="ok" style="min-height:34px;font-size:0.8rem" onclick="window.RcmUI.toggleForm('showNewAuthForm')">${state.showNewAuthForm ? 'Hide Form' : '+ New Authorization'}</button>` : ''}
      </div>

      ${(canWrite && state.showNewAuthForm) ? `
      <div class="rcm-panel" style="margin-bottom:14px;border-color:var(--primary)">
        <h3 style="margin:0 0 10px">Add Prior Authorization</h3>
        <div class="rcm-form-grid">
          <div><label>Client</label><select id="rcm_na_client">${clients.map((c) => `<option value="${Number(c.id)}">${esc(c.name)}</option>`).join('')}</select></div>
          <div><label>Payer</label><select id="rcm_na_payer">${payers.map((p) => `<option value="${Number(p.id)}">${esc(p.name)}</option>`).join('')}</select></div>
          <div><label>Auth Number</label><input id="rcm_na_num" placeholder="e.g. AUTH-CA-2027-01"></div>
          <div><label>Start Date</label><input id="rcm_na_from" type="date" value="${new Date().toISOString().slice(0, 10)}"></div>
          <div><label>End Date</label><input id="rcm_na_to" type="date" value="2027-12-31"></div>
          <div><label>CPT Code</label><input id="rcm_na_cpt" value="97153"></div>
          <div><label>Approved Units (15m)</label><input id="rcm_na_units" type="number" min="1" value="360"></div>
          <div><label>Diagnosis (ICD-10)</label><input id="rcm_na_diag" value="F84.0"></div>
        </div>
        <div style="display:flex;justify-content:flex-end;margin-top:10px">
          <button type="button" class="ok" onclick="window.RcmUI.createAuthorization()">Save Authorization</button>
        </div>
      </div>` : ''}

      <div class="rcm-auth-grid">
        ${auths.length ? auths.map((a) => `
          <div class="rcm-panel" style="${a.has_warning ? 'border-color:#f59e0b' : ''}">
            <div class="flex-between" style="gap:8px;margin-bottom:8px">
              <div>
                <b>${esc(a.client_name)}</b> · <span class="rcm-num">${esc(a.auth_number)}</span>
                <div class="rcm-sub">${esc(a.payer_name)} · ${fmtDate(a.effective_from)} to ${fmtDate(a.effective_to)} · Dx ${esc(a.diagnosis_code)}</div>
              </div>
              <div style="display:flex;gap:4px;flex-wrap:wrap">
                ${a.expiry_warning !== 'ok' ? statusPill(a.expiry_warning) : statusPill(a.status)}
                ${a.units_warning !== 'ok' ? statusPill(a.units_warning) : ''}
              </div>
            </div>
            ${(a.warning_messages || []).length ? `<div style="padding:6px 9px;background:#fffbeb;border:1px solid #fde68a;border-radius:6px;font-size:0.78rem;color:#92400e;margin-bottom:8px">${esc(a.warning_messages.join(' | '))}</div>` : ''}
            <div class="table-responsive">
              <table>
                <thead>
                  <tr><th>CPT</th><th class="rcm-num">Approved</th><th class="rcm-num">Reserved</th><th class="rcm-num">Used</th><th class="rcm-num">Remaining</th></tr>
                </thead>
                <tbody>
                  ${(a.lines || []).map((l) => `
                    <tr>
                      <td class="rcm-num"><b>${esc(l.cpt_code)}</b></td>
                      <td class="rcm-num">${Number(l.approved_units)}</td>
                      <td class="rcm-num">${Number(l.reserved_units)}</td>
                      <td class="rcm-num">${Number(l.consumed_units)}</td>
                      <td class="rcm-num"><b>${Number(l.available_units)}</b> ${l.units_warning !== 'ok' ? statusPill(l.units_warning) : ''}</td>
                    </tr>
                  `).join('')}
                </tbody>
              </table>
            </div>
          </div>
        `).join('') : `<div class="rcm-panel">No authorizations recorded yet.</div>`}
      </div>`;
  }

  // ==================== 7. CLIENT BILLING PROFILES & ELIGIBILITY ====================
  function renderClientBillingTab(ov) {
    const canWrite = Boolean(ov.canWriteFinancial);
    const profiles = ov.clientBillingProfiles || [];
    const insList = ov.patientInsurances || [];
    const eligList = ov.eligibilityChecks || [];
    const clients = ov.clients || [];
    const payers = (ov.payersBundle && ov.payersBundle.payers) || [];

    return `
      <div class="rcm-section-head">
        <div>
          <h2 style="margin:0 0 2px">Client Billing Profiles (${profiles.length})</h2>
          <p class="rcm-sub" style="margin:0">Manage billing responsibility (Insurance vs. Private Pay), billing address, self-pay rates, and invoice preferences.</p>
        </div>
        ${canWrite ? `<button type="button" class="sec" style="min-height:34px;font-size:0.8rem" onclick="window.RcmUI.toggleForm('showNewInsForm')">${state.showNewInsForm ? 'Hide Insurance Form' : '+ Add Insurance Policy'}</button>` : ''}
      </div>

      ${(canWrite && state.showNewInsForm) ? `
      <div class="rcm-panel" style="margin-bottom:14px;border-color:var(--primary)">
        <h3 style="margin:0 0 10px">Add Patient Insurance Coverage</h3>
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
          <button type="button" class="ok" onclick="window.RcmUI.createInsurance()">Save Coverage</button>
        </div>
      </div>` : ''}

      <div class="rcm-panel" style="margin-bottom:16px">
        <div class="table-responsive">
          <table>
            <thead>
              <tr><th>Client</th><th>Responsibility</th><th>Billing Address &amp; Invoice Prefs</th><th class="rcm-num">Self-Pay Rate</th><th class="rcm-num">Private Balance</th><th>Action</th></tr>
            </thead>
            <tbody>
              ${profiles.map((p) => `
                <tr>
                  <td><b>${esc(p.client_name)}</b><div class="rcm-sub">${(p.insurances || []).length} policy(s) · ${Number(p.authorizations_count || 0)} auth(s)</div></td>
                  <td>${statusPill(p.billing_responsibility)}</td>
                  <td>
                    <div>${esc(p.billing_address || 'No billing address set')}</div>
                    <div class="rcm-sub">${esc(p.invoice_recipient_name || '')}${p.invoice_email ? ` · ${esc(p.invoice_email)}` : ''} · ${esc(p.invoice_frequency)} (Net ${Number(p.payment_terms_days || 15)})</div>
                  </td>
                  <td class="rcm-num"><b>${money(p.private_pay_rate)}</b>/u</td>
                  <td class="rcm-num"><b>${money(p.private_pay_balance)}</b></td>
                  <td>${canWrite ? `<button type="button" class="sec" style="padding:4px 9px;min-height:30px;font-size:0.75rem" onclick="window.RcmUI.openEditClientBilling(${Number(p.client_id)})">Edit Profile</button>` : '<span class="rcm-sub">Read-only</span>'}</td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>
      </div>

      <div class="rcm-panel" style="margin-bottom:16px">
        <h3 style="margin:0 0 10px">Insurance Policies &amp; 270/271 Eligibility (${insList.length})</h3>
        <div class="table-responsive">
          <table>
            <thead>
              <tr><th>Client</th><th>Payer &amp; Plan</th><th class="rcm-num">Member ID</th><th class="rcm-num">COB</th><th>Coverage Dates</th><th>ABA Benefit</th><th>Action</th></tr>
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
                  <td>${canWrite ? `<button type="button" class="sec" style="padding:4px 9px;min-height:30px;font-size:0.75rem" onclick="window.RcmUI.runEligibility(${Number(pi.client_id)},${Number(pi.id)})">Verify 270/271</button>` : '<span class="rcm-sub">Read-only</span>'}</td>
                </tr>
              `).join('') : `<tr><td colspan="7" style="text-align:center;color:var(--slate-500);padding:14px">No insurance policies on file.</td></tr>`}
            </tbody>
          </table>
        </div>
      </div>

      ${eligList.length ? `
      <div class="rcm-panel">
        <h3 style="margin:0 0 10px">Recent 270/271 Eligibility Checks (${eligList.length})</h3>
        <div class="table-responsive">
          <table>
            <thead>
              <tr><th>Checked</th><th>Client</th><th>Coverage</th><th>ABA Benefit</th><th class="rcm-num">Copay / Deductible</th><th>Notice</th></tr>
            </thead>
            <tbody>
              ${eligList.map((el) => `
                <tr>
                  <td class="rcm-num">${fmtDate(el.checked_at)}</td>
                  <td><b>${esc(el.client_name)}</b></td>
                  <td>${statusPill(el.coverage_status)}</td>
                  <td>${Number(el.aba_benefit_detected) ? 'Detected' : 'Verify separately'}</td>
                  <td class="rcm-num">${money(el.copay_amount)} / ${money(el.deductible_remaining)}</td>
                  <td class="rcm-sub" style="max-width:300px">${esc((el.warnings || [])[0] || '')}</td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>
      </div>` : ''}`;
  }

  // ==================== 8. PAYERS & FEE SCHEDULES ====================
  function renderPayersTab(ov) {
    const canWrite = Boolean(ov.canWriteFinancial);
    const payers = (ov.payersBundle && ov.payersBundle.payers) || [];
    const fees = ov.feeSchedules || [];
    const rules = ov.payerRules || [];
    const allContracts = payers.flatMap((p) => (p.contracts || []).map((c) => ({ ...c, payer_name: p.name })));

    return `
      <div class="rcm-section-head">
        <div>
          <h2 style="margin:0 0 2px">Payers &amp; Fee Schedules (${payers.length})</h2>
          <p class="rcm-sub" style="margin:0">California-first payer contracts, effective-dated fee schedules, clearinghouse routing IDs, and configurable payer rules.</p>
        </div>
        ${canWrite ? `
        <div style="display:flex;gap:8px;flex-wrap:wrap">
          <button type="button" class="sec" style="min-height:34px;font-size:0.8rem" onclick="window.RcmUI.toggleForm('showNewPayerForm')">+ Add Payer</button>
          <button type="button" class="sec" style="min-height:34px;font-size:0.8rem" onclick="window.RcmUI.toggleForm('showNewFeeForm')">+ Add Rate</button>
          <button type="button" class="ok" style="min-height:34px;font-size:0.8rem" onclick="window.RcmUI.toggleForm('showNewRuleForm')">+ Draft Rule</button>
        </div>` : ''}
      </div>

      ${(canWrite && state.showNewPayerForm) ? `
      <div class="rcm-panel" style="margin-bottom:14px;border-color:var(--primary)">
        <h3 style="margin:0 0 10px">Add Payer</h3>
        <div class="rcm-form-grid">
          <div><label>Payer Name</label><input id="rcm_np_name" placeholder="e.g. Blue Shield of California"></div>
          <div><label>Payer Type</label><select id="rcm_np_type"><option value="commercial">Commercial PPO</option><option value="medi_cal_managed_care">Medi-Cal Managed Care</option><option value="commercial_hmo">Commercial HMO</option><option value="tricare">TRICARE</option></select></div>
          <div><label>State</label><input id="rcm_np_state" value="CA" maxlength="2"></div>
          <div><label>Timely Filing (Days)</label><input id="rcm_np_tf" type="number" value="180"></div>
          <div><label>Office Ally 837P Routing ID</label><input id="rcm_np_oa" placeholder="Directory ID"></div>
          <div><label>Availity 837P Routing ID</label><input id="rcm_np_av" placeholder="Directory ID"></div>
        </div>
        <div style="display:flex;justify-content:flex-end;margin-top:10px">
          <button type="button" class="ok" onclick="window.RcmUI.createPayer()">Save Payer</button>
        </div>
      </div>` : ''}

      ${(canWrite && state.showNewFeeForm) ? `
      <div class="rcm-panel" style="margin-bottom:14px;border-color:var(--primary)">
        <h3 style="margin:0 0 10px">Add Contracted Fee Schedule Rate</h3>
        <div class="rcm-form-grid">
          <div><label>Contract</label><select id="rcm_nf_ctr">${allContracts.map((c) => `<option value="${Number(c.id)}">${esc(c.payer_name)} : ${esc(c.contract_reference)}</option>`).join('')}</select></div>
          <div><label>CPT Code</label><input id="rcm_nf_cpt" value="97154"></div>
          <div><label>Provider Type</label><select id="rcm_nf_prov"><option value="RBT">RBT</option><option value="BCBA">BCBA</option><option value="BCaBA">BCaBA</option><option value="*">Any (*)</option></select></div>
          <div><label>POS</label><input id="rcm_nf_pos" value="*"></div>
          <div><label>Rate ($ / Unit)</label><input id="rcm_nf_rate" type="number" step="0.25" value="14.50"></div>
          <div><label>Unit Rule</label><select id="rcm_nf_rule"><option value="cms_8_min">CMS 8-Minute Rule</option><option value="15_min_floor">15-Min Floor</option><option value="15_min_exact">Exact Quarter-Hour</option><option value="60_min_hour">Hourly</option></select></div>
          <div><label>Effective From</label><input id="rcm_nf_from" type="date" value="2026-01-01"></div>
          <div><label>Effective To</label><input id="rcm_nf_to" type="date" value="2028-12-31"></div>
        </div>
        <div style="display:flex;justify-content:flex-end;margin-top:10px">
          <button type="button" class="ok" onclick="window.RcmUI.createFeeSchedule()">Save Rate</button>
        </div>
      </div>` : ''}

      ${(canWrite && state.showNewRuleForm) ? `
      <div class="rcm-panel" style="margin-bottom:14px;border-color:var(--primary)">
        <h3 style="margin:0 0 10px">Draft Versioned Payer Rule</h3>
        <div class="rcm-form-grid">
          <div><label>Payer</label><select id="rcm_nr_payer">${payers.map((p) => `<option value="${Number(p.id)}">${esc(p.name)}</option>`).join('')}</select></div>
          <div><label>Category</label><select id="rcm_nr_cat"><option value="authorization">Authorization</option><option value="coding">Coding / Modifiers</option><option value="provider">Provider</option><option value="location">Location / POS</option><option value="units">Units / Caps</option><option value="documentation">Documentation</option></select></div>
          <div><label>CPT (* for all)</label><input id="rcm_nr_cpt" value="97153"></div>
          <div><label>Severity</label><select id="rcm_nr_sev"><option value="blocking">Blocking</option><option value="warning">Warning</option></select></div>
          <div><label>Conditions JSON</label><input id="rcm_nr_cond" value='{"max_units_per_session":24}'></div>
          <div><label>Source Reference</label><input id="rcm_nr_src" placeholder="Payer Manual / Contract Sec."></div>
        </div>
        <div style="display:flex;justify-content:flex-end;margin-top:10px">
          <button type="button" class="ok" onclick="window.RcmUI.createRule()">Create Draft Rule</button>
        </div>
      </div>` : ''}

      <div class="rcm-panel" style="margin-bottom:16px">
        <div class="table-responsive">
          <table>
            <thead>
              <tr><th>Payer</th><th>Type / State</th><th class="rcm-num">Timely Filing</th><th>Clearinghouse Directory Routing</th><th class="rcm-num">Rates / Rules</th></tr>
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
          <h3 style="margin:0 0 10px">Fee Schedules (${fees.length})</h3>
          <div class="table-responsive">
            <table>
              <thead><tr><th>Payer</th><th>CPT</th><th>Provider</th><th class="rcm-num">Rate</th><th>Unit Rule</th></tr></thead>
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
          <h3 style="margin:0 0 10px">Payer Rules (${rules.length})</h3>
          <div class="table-responsive">
            <table>
              <thead><tr><th>Payer</th><th>Category / CPT</th><th>Ver</th><th>Status</th><th>Action</th></tr></thead>
              <tbody>
                ${rules.map((r) => `
                  <tr>
                    <td><b>${esc(r.payer_name)}</b><div class="rcm-sub">${esc(r.source_reference || 'No source ref')}</div></td>
                    <td>${esc(r.category)} <span class="rcm-num">(${esc(r.service_code)})</span></td>
                    <td class="rcm-num">v${Number(r.version)}</td>
                    <td>${statusPill(r.status)}</td>
                    <td>${(canWrite && r.status === 'draft') ? `<button type="button" class="ok" style="padding:4px 9px;min-height:28px;font-size:0.74rem" onclick="window.RcmUI.approveRule(${Number(r.id)})">Approve</button>` : `<span class="rcm-sub">${esc(r.approved_by || 'Active')}</span>`}</td>
                  </tr>
                `).join('')}
              </tbody>
            </table>
          </div>
        </div>
      </div>`;
  }

  // ==================== 9. REPORTS & EXPORTS ====================
  function renderReportsTab(ov) {
    const fin = ov.financial || {};
    const perf = ov.payerPerformance || [];
    const auths = ov.authorizations || [];
    const events = ov.events || [];
    const canWrite = Boolean(ov.canWriteFinancial);

    return `
      <div class="rcm-section-head">
        <div>
          <h2 style="margin:0 0 2px">Financial Reports &amp; CSV Exports</h2>
          <p class="rcm-sub" style="margin:0">Combined Collected: <b>${money(fin.combined_collected)}</b> (Insurance ${money(fin.total_paid)} + Private Pay ${money(fin.private_pay_paid)}) · Combined AR: <b>${money(fin.combined_ar_balance)}</b>.</p>
        </div>
        ${canWrite ? `
        <div style="display:flex;gap:6px;flex-wrap:wrap">
          <button type="button" class="sec" style="min-height:32px;padding:4px 10px;font-size:0.78rem" onclick="window.RcmUI.exportCsv('billing_entries')">Billing Entries CSV</button>
          <button type="button" class="sec" style="min-height:32px;padding:4px 10px;font-size:0.78rem" onclick="window.RcmUI.exportCsv('claims')">Claims CSV</button>
          <button type="button" class="sec" style="min-height:32px;padding:4px 10px;font-size:0.78rem" onclick="window.RcmUI.exportCsv('payments')">Payments CSV</button>
          <button type="button" class="sec" style="min-height:32px;padding:4px 10px;font-size:0.78rem" onclick="window.RcmUI.exportCsv('invoices')">Private-Pay CSV</button>
          <button type="button" class="sec" style="min-height:32px;padding:4px 10px;font-size:0.78rem" onclick="window.RcmUI.exportCsv('authorizations')">Authorizations CSV</button>
        </div>` : ''}
      </div>

      <div class="rcm-panel" style="margin-bottom:16px">
        <h3 style="margin:0 0 10px">Insurance Revenue &amp; Collections by Payer</h3>
        <div class="table-responsive">
          <table>
            <thead>
              <tr><th>Payer</th><th class="rcm-num">Claims</th><th class="rcm-num">Billed</th><th class="rcm-num">Paid</th><th class="rcm-num">Insurance AR</th><th class="rcm-num">Denial Rate</th><th class="rcm-num">Collection Rate</th></tr>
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

      <div class="rcm-two-col">
        <div class="rcm-panel">
          <h3 style="margin:0 0 10px">Authorization Utilization Summary</h3>
          <div class="table-responsive">
            <table>
              <thead><tr><th>Client / Auth</th><th>Expires</th><th class="rcm-num">Used / Approved</th><th>Status</th></tr></thead>
              <tbody>
                ${auths.map((a) => `
                  <tr>
                    <td><b>${esc(a.client_name)}</b><div class="rcm-sub rcm-num">${esc(a.auth_number)}</div></td>
                    <td class="rcm-num">${fmtDate(a.effective_to)}</td>
                    <td class="rcm-num">${Number((a.totals && a.totals.consumed_units) || 0) + Number((a.totals && a.totals.reserved_units) || 0)} / ${Number((a.totals && a.totals.approved_units) || 0)}u</td>
                    <td>${a.expiry_warning !== 'ok' ? statusPill(a.expiry_warning) : (a.units_warning !== 'ok' ? statusPill(a.units_warning) : statusPill('active'))}</td>
                  </tr>
                `).join('')}
              </tbody>
            </table>
          </div>
        </div>

        <div class="rcm-panel">
          <h3 style="margin:0 0 10px">Auditable Financial Event Log (${events.length})</h3>
          <div class="table-responsive">
            <table>
              <thead><tr><th>Timestamp</th><th>Event</th><th>Resource</th></tr></thead>
              <tbody>
                ${events.slice(0, 12).map((ev) => `
                  <tr>
                    <td class="rcm-num">${esc(String(ev.created_at || '').slice(0, 16).replace('T', ' '))}</td>
                    <td class="rcm-num"><b>${esc(ev.event_name)}</b></td>
                    <td class="rcm-sub">${esc(ev.resource_type)}</td>
                  </tr>
                `).join('') || `<tr><td colspan="3" style="text-align:center;color:var(--slate-500);padding:14px">Events stream here as claims, payments, and invoices are processed.</td></tr>`}
              </tbody>
            </table>
          </div>
        </div>
      </div>`;
  }

  // ==================== MAIN SHELL ====================
  async function renderBillingView() {
    const ov = await req('GET', '/api/v1/rcm/overview');
    state.lastOverview = ov;
    const fin = ov.financial || {};
    const openHoldsCount = (ov.holds || []).filter((h) => h.status === 'open').length;
    const authWarnCount = (ov.authWarnings || []).length;

    const tabs = [
      ['dashboard', 'Dashboard'],
      ['entries', `Entries (${(ov.billingEntries || []).length})`],
      ['claims', `Claims (${(ov.claims || []).length})`],
      ['payments', `Payments & Invoices`],
      ['denials', `Denials (${Number(fin.open_denials_count || 0)})`],
      ['authorizations', `Auths (${(ov.authorizations || []).length}${authWarnCount ? '!' : ''})`],
      ['clients', 'Client Billing'],
      ['payers', 'Payers & Rates'],
      ['reports', 'Reports']
    ];

    let tabBody = '';
    if (state.tab === 'dashboard') tabBody = renderDashboardTab(ov);
    else if (state.tab === 'entries') tabBody = renderEntriesTab(ov);
    else if (state.tab === 'claims') tabBody = renderClaimsTab(ov);
    else if (state.tab === 'payments') tabBody = renderPaymentsTab(ov);
    else if (state.tab === 'denials') tabBody = renderDenialsTab(ov);
    else if (state.tab === 'authorizations') tabBody = renderAuthorizationsTab(ov);
    else if (state.tab === 'clients') tabBody = renderClientBillingTab(ov);
    else if (state.tab === 'payers') tabBody = renderPayersTab(ov);
    else tabBody = renderReportsTab(ov);

    return `
      <div class="rcm-wrap">
        <div class="rcm-head">
          <div>
            <h1 style="margin:0 0 3px">ABA Billing &amp; Receivables</h1>
            <p class="rcm-sub" style="margin:0">Integrated insurance claims, private-pay invoices, authorization tracking, and remittance reconciliation built on completed sessions.</p>
          </div>
          ${!ov.canWriteFinancial ? `<div class="rcm-pill is-info">Clinical Read-Only Scope</div>` : ''}
        </div>

        <div class="kpi-metric-strip" style="margin-bottom:14px">
          <div class="kpi-metric-cell is-link" onclick="window.RcmUI.setTab('entries')">
            <div class="kpi-metric-head"><span class="kpi-dot is-ok"></span>Ready to Bill</div>
            <div class="kpi-metric-val rcm-num">${money(fin.ready_to_bill_value)}</div>
            <div class="kpi-metric-foot">${Number(fin.ready_to_bill_count || 0)} verified entry(s) · ${openHoldsCount} open hold(s)</div>
          </div>
          <div class="kpi-metric-cell is-link" onclick="window.RcmUI.setTab('claims')">
            <div class="kpi-metric-head"><span class="kpi-dot is-sup"></span>Insurance AR</div>
            <div class="kpi-metric-val rcm-num">${money(fin.insurance_ar_balance)}</div>
            <div class="kpi-metric-foot">Collected: ${money(fin.total_paid)} · Clean ${Number(fin.clean_claim_rate_pct || 0)}%</div>
          </div>
          <div class="kpi-metric-cell is-link" onclick="window.RcmUI.openPrivatePayTab()">
            <div class="kpi-metric-head"><span class="kpi-dot is-ok"></span>Private-Pay AR</div>
            <div class="kpi-metric-val rcm-num">${money(fin.private_pay_ar_balance)}</div>
            <div class="kpi-metric-foot">Collected: ${money(fin.private_pay_paid)} · ${Number(fin.private_pay_overdue_count || 0)} overdue</div>
          </div>
          <div class="kpi-metric-cell is-link" onclick="window.RcmUI.setTab('denials')">
            <div class="kpi-metric-head"><span class="kpi-dot ${Number(fin.open_denials_count || 0) > 0 || authWarnCount > 0 ? 'is-bad' : 'is-warn'}"></span>Exceptions</div>
            <div class="kpi-metric-val rcm-num">${Number(fin.open_denials_count || 0) + authWarnCount}</div>
            <div class="kpi-metric-foot">${Number(fin.open_denials_count || 0)} denial(s) · ${authWarnCount} auth warning(s)</div>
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
        ${renderModals(ov)}
      </div>`;
  }

  window.RcmUI = {
    renderBillingView,
    setTab: (tab) => { state.tab = tab; rerender(); },
    openPrivatePayTab: () => { state.tab = 'payments'; state.paymentSection = 'private_pay'; rerender(); },
    setPaymentSection: (sec) => { state.paymentSection = sec; rerender(); },
    setAdapter: (adapterId) => { state.adapter = adapterId; },
    setEntryFilter: (field, value) => {
      if (field === 'status') state.entryStatusFilter = value || 'all';
      else if (field === 'type') state.entryTypeFilter = value || 'all';
      rerender();
    },
    toggleForm: (key) => { state[key] = !state[key]; rerender(); },
    closeModal: () => {
      state.inspectModal = null;
      state.editEntryModal = null;
      state.editClientBillingModal = null;
      state.recordInvPayModal = null;
      rerender();
    },
    copyInspectCode: () => {
      const pre = document.getElementById('rcm_inspect_pre');
      if (pre && navigator.clipboard) {
        navigator.clipboard.writeText(pre.textContent || '').then(() => notify('Copied to clipboard.')).catch(() => {});
      }
    },
    syncSessions: async () => {
      try {
        const res = await req('POST', '/api/v1/billing-entries/sync', {});
        notify(`Synced completed sessions (${res.synced_count || 0} new billing entry(s)).`);
        rerender();
      } catch (e) { alert(e.message); }
    },
    openEditEntry: (entryId) => {
      const found = ((state.lastOverview && state.lastOverview.billingEntries) || []).find((e) => Number(e.id) === Number(entryId));
      if (!found) return;
      state.editEntryModal = found;
      rerender();
    },
    saveRevalidateEntry: async (entryId) => {
      try {
        const mods = valOf('rcm_ee_mod').split(',').map((s) => s.trim().toUpperCase()).filter(Boolean);
        const authVal = valOf('rcm_ee_auth');
        const res = await req('PUT', `/api/v1/billing-entries/${Number(entryId)}/revalidate`, {
          billing_type: valOf('rcm_ee_type', 'insurance'),
          cpt_code: valOf('rcm_ee_cpt', '97153'),
          place_of_service: valOf('rcm_ee_pos', '11'),
          modifiers: mods,
          diagnosis_code: valOf('rcm_ee_diag', 'F84.0'),
          authorization_id: authVal ? Number(authVal) : null
        });
        state.editEntryModal = null;
        notify(res.claim_eligible ? `Entry #${entryId} re-validated and is Ready.` : `Entry #${entryId} updated (${(res.holds || []).length} open issue(s)).`);
        rerender();
      } catch (e) { alert(e.message); }
    },
    overrideAuthHold: async (entryId) => {
      const reason = prompt('Owner/Admin Authorization Override Justification (required, min 8 chars):');
      if (!reason || reason.trim().length < 8) return alert('A documented justification (at least 8 characters) is required.');
      try {
        await req('POST', `/api/v1/billing-entries/${Number(entryId)}/override-auth`, { reason: reason.trim() });
        notify(`Documented Owner/Admin authorization override recorded on Entry #${entryId}.`);
        rerender();
      } catch (e) { alert(e.message); }
    },
    createClaimFromLine: async (lineId) => {
      try {
        const clm = await req('POST', '/api/v1/claims', { billing_line_ids: [Number(lineId)], clearinghouse_adapter: state.adapter });
        state.tab = 'claims';
        notify(`Generated Claim ${clm.control_number} (${money(clm.total_charge)}).`);
        rerender();
      } catch (e) { alert(e.message); }
    },
    createInvoiceFromEntry: async (entryId, clientId) => {
      try {
        const inv = await req('POST', '/api/v1/invoices', { client_id: Number(clientId), billing_line_ids: [Number(entryId)] });
        state.tab = 'payments';
        state.paymentSection = 'private_pay';
        notify(`Created Private-Pay Invoice ${inv.invoice_number} (${money(inv.total_amount)}).`);
        rerender();
      } catch (e) { alert(e.message); }
    },
    createManualInvoice: async () => {
      try {
        const inv = await req('POST', '/api/v1/invoices', {
          client_id: Number(valOf('rcm_inv_client')),
          due_date: valOf('rcm_inv_due'),
          lines: [{
            service_date: valOf('rcm_inv_dos'),
            cpt_code: valOf('rcm_inv_cpt', '97153'),
            description: valOf('rcm_inv_desc', 'Direct 1:1 ABA Therapy (Private Pay)'),
            units: Number(valOf('rcm_inv_units', '8')),
            rate: Number(valOf('rcm_inv_rate', '22')),
            adjustment: Number(valOf('rcm_inv_adj', '0'))
          }]
        });
        state.showNewInvoiceForm = false;
        notify(`Generated Draft Invoice ${inv.invoice_number} (${money(inv.total_amount)}).`);
        rerender();
      } catch (e) { alert(e.message); }
    },
    sendInvoice: async (invId) => {
      try {
        const inv = await req('POST', `/api/v1/invoices/${Number(invId)}/send`, {});
        notify(`Invoice ${inv.invoice_number} marked Sent.`);
        rerender();
      } catch (e) { alert(e.message); }
    },
    openRecordInvPay: (invId) => {
      const inv = ((state.lastOverview && state.lastOverview.invoices) || []).find((i) => Number(i.id) === Number(invId));
      if (!inv) return;
      state.recordInvPayModal = inv;
      rerender();
    },
    submitInvoicePayment: async (invId) => {
      try {
        const res = await req('POST', `/api/v1/invoices/${Number(invId)}/payments`, {
          amount: Number(valOf('rcm_ip_amt')),
          method: valOf('rcm_ip_method', 'card'),
          payment_date: valOf('rcm_ip_date'),
          reference: valOf('rcm_ip_ref'),
          note: valOf('rcm_ip_note')
        });
        state.recordInvPayModal = null;
        notify(`Posted payment to ${res.invoice.invoice_number}; balance ${money(res.invoice.balance_due)}.`);
        rerender();
      } catch (e) { alert(e.message); }
    },
    voidInvoice: async (invId) => {
      if (!confirm('Void this unpaid private-pay invoice and release its linked billing entries?')) return;
      try {
        await req('POST', `/api/v1/invoices/${Number(invId)}/void`, { reason: 'Voided from Billing Workbench' });
        notify('Invoice voided.');
        rerender();
      } catch (e) { alert(e.message); }
    },
    printInvoice: (invId) => {
      const inv = ((state.lastOverview && state.lastOverview.invoices) || []).find((i) => Number(i.id) === Number(invId));
      if (!inv) return;
      const linesTxt = (inv.lines || []).map((l) => `${fmtDate(l.service_date)}  |  ${l.cpt_code}  |  ${l.description}  |  ${l.units}u x ${money(l.rate)}  |  Adj -${money(l.adjustment)}  |  ${money(l.line_total)}`).join('\n');
      const paysTxt = (inv.payments || []).map((p) => `${fmtDate(p.payment_date)}  |  ${String(p.method || '').toUpperCase()}  |  Ref ${p.reference}  |  ${money(p.amount)}`).join('\n') || 'No payments recorded yet.';
      state.inspectModal = {
        title: `Family Private-Pay Statement : ${inv.invoice_number}`,
        subtitle: `${inv.client_name} · Status: ${inv.status.toUpperCase()} · Balance Due: ${money(inv.balance_due)}`,
        code: [
          `EFFECTIVE BEHAVIORAL APPROACH - PRIVATE-PAY FAMILY STATEMENT`,
          `Invoice #: ${inv.invoice_number}`,
          `Issue Date: ${fmtDate(inv.issue_date)}    Due Date: ${fmtDate(inv.due_date)}`,
          `Bill To: ${inv.recipient_name || inv.client_name}`,
          inv.billing_address ? `Address: ${inv.billing_address}` : '',
          ``,
          `SERVICES`,
          `------------------------------------------------------------------------`,
          linesTxt,
          `------------------------------------------------------------------------`,
          `Subtotal: ${money(inv.subtotal)}`,
          `Adjustments: -${money(inv.adjustments_total)}`,
          `Total Due: ${money(inv.total_amount)}`,
          `Amount Paid: ${money(inv.amount_paid)}`,
          `REMAINING BALANCE: ${money(inv.balance_due)}`,
          ``,
          `PAYMENT RECEIPTS`,
          paysTxt
        ].filter(Boolean).join('\n')
      };
      rerender();
    },
    postManualPayment: async () => {
      try {
        const cid = Number(valOf('rcm_mp_claim'));
        if (!cid) return alert('Select a claim first.');
        const res = await req('POST', '/api/v1/payments/post', {
          claim_id: cid,
          eft_reference: valOf('rcm_mp_ref'),
          payment_date: valOf('rcm_mp_date'),
          allowed_amount: Number(valOf('rcm_mp_allowed')),
          paid_amount: Number(valOf('rcm_mp_paid')),
          contractual_adjustment: Number(valOf('rcm_mp_co')),
          patient_responsibility: Number(valOf('rcm_mp_pr')),
          other_adjustment: Number(valOf('rcm_mp_other'))
        }, { 'Idempotency-Key': `manual-pay-${cid}-${Date.now()}` });
        state.showManualPayForm = false;
        notify(`Payment posted. Claim status: ${res.claim_status} (Balance ${money(res.balance_due)}).`);
        rerender();
      } catch (e) { alert(e.message); }
    },
    submitClaim: async (claimId) => {
      try {
        const res = await req('POST', `/api/v1/claims/${Number(claimId)}/submit`, {
          clearinghouse_connection_id: state.adapter,
          submission_mode: 'sandbox'
        }, { 'Idempotency-Key': `ui-sub-${claimId}-${Date.now()}` });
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
        subtitle: `Check Date ${fmtDate(era.check_date)} · Total ${money(era.total_paid_amount)}`,
        code: era.raw_payload
      };
      rerender();
    },
    voidClaim: async (claimId) => {
      if (!confirm('Issue a Frequency-8 Void claim and reverse consumed authorization units?')) return;
      try {
        const res = await req('POST', `/api/v1/claims/${Number(claimId)}/void`, { reason: 'Voided from Billing Workbench' });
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
        const res = await req('POST', '/api/v1/era/import', { clearinghouse_connection_id: state.adapter, sandbox_claim_id: cid, sandbox_scenario: scenario });
        notify(`Imported 835 ${res.trace_number}: ${res.matched_claims.length} matched, ${res.unmatched_exceptions.length} exceptions, ${res.denials_created.length} denial(s).`);
        rerender();
      } catch (e) { alert(e.message); }
    },
    importRaw835: async () => {
      try {
        const raw = valOf('rcm_raw_835');
        if (!raw) return alert('Paste a raw X12 835 payload first.');
        const res = await req('POST', '/api/v1/era/import', { clearinghouse_connection_id: state.adapter, raw_835: raw, format: 'X12_835' });
        notify(`Imported 835 ${res.trace_number}: ${res.matched_claims.length} matched, ${res.unmatched_exceptions.length} exceptions.`);
        rerender();
      } catch (e) { alert(e.message); }
    },
    reversePayment: async (paymentId) => {
      if (!confirm('Create an immutable negative reversal entry for this payment?')) return;
      try {
        await req('POST', `/api/v1/payments/${Number(paymentId)}/reverse`, { reason: 'Billing desk reversal' });
        notify('Immutable payment reversal recorded.');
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
        notify('Prior authorization saved.');
        rerender();
      } catch (e) { alert(e.message); }
    },
    openEditClientBilling: (clientId) => {
      const found = ((state.lastOverview && state.lastOverview.clientBillingProfiles) || []).find((p) => Number(p.client_id) === Number(clientId));
      if (!found) return;
      state.editClientBillingModal = found;
      rerender();
    },
    saveClientBilling: async (clientId) => {
      try {
        await req('PUT', `/api/v1/client-billing/${Number(clientId)}`, {
          billing_responsibility: valOf('rcm_cb_resp', 'insurance'),
          private_pay_rate: Number(valOf('rcm_cb_rate', '22')),
          invoice_recipient_name: valOf('rcm_cb_recip'),
          invoice_email: valOf('rcm_cb_email'),
          invoice_frequency: valOf('rcm_cb_freq', 'monthly'),
          payment_terms_days: Number(valOf('rcm_cb_terms', '15')),
          billing_address: valOf('rcm_cb_addr'),
          notes: valOf('rcm_cb_notes')
        });
        state.editClientBillingModal = null;
        notify('Client billing profile updated.');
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
        notify('Patient insurance coverage saved.');
        rerender();
      } catch (e) { alert(e.message); }
    },
    runEligibility: async (clientId, insId) => {
      try {
        const res = await req('POST', '/api/v1/eligibility/check', { client_id: Number(clientId), patient_insurance_id: Number(insId), adapter: state.adapter });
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
        notify('Payer saved.');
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
        notify('Draft payer rule created.');
        rerender();
      } catch (e) { alert(e.message); }
    },
    approveRule: async (ruleId) => {
      try {
        await req('POST', `/api/v1/payer-rules/${Number(ruleId)}/approve`, {});
        notify('Payer rule approved.');
        rerender();
      } catch (e) { alert(e.message); }
    },
    exportCsv: async (type) => {
      try {
        const res = await req('GET', `/api/v1/reports/export-csv?type=${encodeURIComponent(type)}`);
        downloadCsvBlob(`eba-${type}-${new Date().toISOString().slice(0, 10)}.csv`, res.csv || '');
        notify(`Exported ${type} CSV.`);
      } catch (e) { alert(e.message); }
    }
  };
})();
