// Private-Pay Invoices, Client Billing Profiles & MVP Financial Reporting Service
// Keeps Private-Pay receivables strictly distinct from Insurance Claims AR.
// Zero raw card numbers or CVV stored — processor references/tokens only.

const {
  ABA_CPT_CATALOG,
  newUuid,
  roundMoney,
  roundUnits,
  safeJsonParse
} = require('./schema');

const CPT_NAME_MAP = Object.fromEntries(ABA_CPT_CATALOG.map((c) => [c.code, c.name]));

function createPrivatePayModule({ all, get, run, bad, resolveClinicId, findRowByIdOrUuid, emitDomainEvent, logAudit, nowIso, todayIso, addDaysIso, isProductionMode = () => false }) {
  function getOrDefaultClientBillingProfile(client, clinicId) {
    const existing = all('SELECT * FROM rcm_client_billing_profiles')
      .find((p) => Number(p.clinic_id) === Number(clinicId) && Number(p.client_id) === Number(client.id));
    if (existing) {
      return {
        ...existing,
        client_name: client.name,
        private_pay_cpt_rates: safeJsonParse(existing.private_pay_cpt_rates_json, { '97151': 42, '97153': 22, '97155': 38, '97156': 35 })
      };
    }
    return {
      id: null,
      uuid: '',
      clinic_id: Number(clinicId),
      client_id: Number(client.id),
      client_name: client.name,
      billing_responsibility: 'insurance',
      billing_address: client.address || '',
      invoice_recipient_name: client.guardian || `${client.name} Family`,
      invoice_email: '',
      invoice_frequency: 'monthly',
      payment_terms_days: 15,
      private_pay_rate: 22.00,
      private_pay_cpt_rates: { '97151': 42, '97153': 22, '97155': 38, '97156': 35 },
      notes: '',
      updated_by: '',
      updated_at: ''
    };
  }

  function listClientBillingProfiles(u, insList = [], authList = []) {
    const clinicId = resolveClinicId(u);
    const clients = all('SELECT id,name,guardian,address,insurance,status,clinic_id FROM clients')
      .filter((c) => Number(c.clinic_id || 1) === Number(clinicId) && String(c.status || 'active') !== 'archived');
    const invoices = all('SELECT * FROM rcm_private_invoices')
      .filter((inv) => Number(inv.clinic_id) === Number(clinicId) && inv.status !== 'voided');

    return clients.map((c) => {
      const prof = getOrDefaultClientBillingProfile(c, clinicId);
      const cIns = insList.filter((i) => Number(i.client_id) === Number(c.id));
      const cAuths = authList.filter((a) => Number(a.client_id) === Number(c.id));
      const cInvs = invoices.filter((inv) => Number(inv.client_id) === Number(c.id));
      const privateBalance = roundMoney(cInvs.reduce((s, inv) => s + Number(inv.balance_due || 0), 0));
      return {
        ...prof,
        insurances: cIns,
        authorizations_count: cAuths.length,
        private_pay_balance: privateBalance,
        invoices_count: cInvs.length
      };
    });
  }

  function upsertClientBillingProfile(u, clientIdParam, b = {}) {
    const clinicId = resolveClinicId(u);
    const client = all('SELECT * FROM clients')
      .find((c) => Number(c.id) === Number(clientIdParam) && Number(c.clinic_id || 1) === Number(clinicId));
    if (!client) bad(404, 'Client not found in your clinic.');

    const resp = ['insurance', 'private_pay', 'mixed'].includes(String(b.billing_responsibility || ''))
      ? String(b.billing_responsibility)
      : 'insurance';
    const freq = ['per_session', 'weekly', 'biweekly', 'monthly'].includes(String(b.invoice_frequency || ''))
      ? String(b.invoice_frequency)
      : 'monthly';
    const terms = Math.max(0, Math.min(90, Number(b.payment_terms_days) || 15));
    const ppRate = roundMoney(Number(b.private_pay_rate) > 0 ? b.private_pay_rate : 22);
    const defaultCpts = { '97151': 42, '97153': ppRate, '97155': 38, '97156': 35 };
    const cptRates = (b.private_pay_cpt_rates && typeof b.private_pay_cpt_rates === 'object')
      ? { ...defaultCpts, ...b.private_pay_cpt_rates }
      : defaultCpts;
    const addr = String(b.billing_address !== undefined ? b.billing_address : (client.address || '')).trim();
    const recip = String(b.invoice_recipient_name !== undefined ? b.invoice_recipient_name : (client.guardian || '')).trim();
    const email = String(b.invoice_email || '').trim().toLowerCase();
    const notes = String(b.notes || '').trim();
    const ts = nowIso();

    const existing = all('SELECT * FROM rcm_client_billing_profiles')
      .find((p) => Number(p.clinic_id) === Number(clinicId) && Number(p.client_id) === Number(client.id));
    if (existing) {
      run(
        `UPDATE rcm_client_billing_profiles SET
          billing_responsibility=?, billing_address=?, invoice_recipient_name=?, invoice_email=?,
          invoice_frequency=?, payment_terms_days=?, private_pay_rate=?, private_pay_cpt_rates_json=?,
          notes=?, updated_by=?, updated_at=?
        WHERE id=?`,
        resp, addr, recip, email, freq, terms, ppRate, JSON.stringify(cptRates), notes, u.name, ts, existing.id
      );
      logAudit(u, { client_id: client.id, entity_type: 'rcm_client_billing_profile', entity_id: existing.id, action: 'RCM_UPDATE_CLIENT_BILLING', details: `Updated ${client.name} billing profile (${resp}, self-pay $${ppRate.toFixed(2)}/unit)`, phi_access: 1 });
      return getOrDefaultClientBillingProfile(client, clinicId);
    }

    const pUuid = newUuid();
    const r = run(
      `INSERT INTO rcm_client_billing_profiles(
        uuid,clinic_id,client_id,billing_responsibility,billing_address,invoice_recipient_name,invoice_email,
        invoice_frequency,payment_terms_days,private_pay_rate,private_pay_cpt_rates_json,notes,updated_by,updated_at
      ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      pUuid, clinicId, client.id, resp, addr, recip, email, freq, terms, ppRate, JSON.stringify(cptRates), notes, u.name, ts
    );
    logAudit(u, { client_id: client.id, entity_type: 'rcm_client_billing_profile', entity_id: Number(r.lastInsertRowid), action: 'RCM_CREATE_CLIENT_BILLING', details: `Configured ${client.name} billing profile (${resp}, self-pay $${ppRate.toFixed(2)}/unit)`, phi_access: 1 });
    return getOrDefaultClientBillingProfile(client, clinicId);
  }

  function computeInvoiceEffectiveStatus(inv) {
    if (!inv) return 'draft';
    if (inv.status === 'voided' || inv.status === 'draft') return inv.status;
    const bal = roundMoney(inv.balance_due);
    const paid = roundMoney(inv.amount_paid);
    if (bal <= 0.01 && Number(inv.total_amount || 0) > 0) return 'paid';
    const isPastDue = Boolean(inv.due_date && String(inv.due_date).slice(0, 10) < todayIso() && bal > 0.01);
    if (isPastDue) return 'overdue';
    if (paid > 0) return 'partially_paid';
    return 'sent';
  }

  function hydrateInvoice(inv, clinicId) {
    if (!inv) return null;
    const lines = all('SELECT * FROM rcm_private_invoice_lines')
      .filter((l) => Number(l.clinic_id) === Number(clinicId) && Number(l.invoice_id) === Number(inv.id))
      .sort((a, b) => String(a.service_date || '').localeCompare(String(b.service_date || '')));
    const payments = all('SELECT * FROM rcm_private_invoice_payments')
      .filter((p) => Number(p.clinic_id) === Number(clinicId) && Number(p.invoice_id) === Number(inv.id))
      .sort((a, b) => String(b.recorded_at || '').localeCompare(String(a.recorded_at || '')));
    const client = get('SELECT id,name,guardian,address FROM clients WHERE id=?', inv.client_id);
    const effectiveStatus = computeInvoiceEffectiveStatus(inv);
    return {
      ...inv,
      status: effectiveStatus,
      client_name: (client && client.name) || `Client #${inv.client_id}`,
      lines,
      payments,
      history: safeJsonParse(inv.history_json, [])
    };
  }

  function recalculateInvoiceTotals(invoiceId, clinicId) {
    const inv = get('SELECT * FROM rcm_private_invoices WHERE id=?', Number(invoiceId));
    if (!inv) return null;
    const lines = all('SELECT * FROM rcm_private_invoice_lines')
      .filter((l) => Number(l.clinic_id) === Number(clinicId) && Number(l.invoice_id) === Number(inv.id));
    const payments = all('SELECT * FROM rcm_private_invoice_payments')
      .filter((p) => Number(p.clinic_id) === Number(clinicId) && Number(p.invoice_id) === Number(inv.id));

    const subtotal = roundMoney(lines.reduce((s, l) => s + roundMoney(Number(l.units || 0) * Number(l.rate || 0)), 0));
    const adjTotal = roundMoney(lines.reduce((s, l) => s + roundMoney(Number(l.adjustment || 0)), 0));
    const totalAmt = roundMoney(Math.max(0, subtotal - adjTotal));
    const amtPaid = roundMoney(payments.reduce((s, p) => s + roundMoney(Number(p.amount || 0)), 0));
    const balDue = inv.status === 'voided' ? 0 : roundMoney(Math.max(0, totalAmt - amtPaid));
    const nextStatus = computeInvoiceEffectiveStatus({ ...inv, total_amount: totalAmt, amount_paid: amtPaid, balance_due: balDue });

    run(
      'UPDATE rcm_private_invoices SET subtotal=?, adjustments_total=?, total_amount=?, amount_paid=?, balance_due=?, status=?, updated_at=? WHERE id=?',
      subtotal, adjTotal, totalAmt, amtPaid, balDue, nextStatus, nowIso(), inv.id
    );

    // Sync linked private-pay billing lines review_status
    lines.forEach((l) => {
      if (l.billing_line_id) {
        const blStatus = nextStatus === 'voided' ? 'ready' : (nextStatus === 'paid' ? 'paid' : 'submitted');
        run('UPDATE rcm_billing_lines SET review_status=?, status=?, updated_at=? WHERE id=?', blStatus, blStatus === 'paid' ? 'paid' : 'invoiced', nowIso(), l.billing_line_id);
      }
    });

    return hydrateInvoice(get('SELECT * FROM rcm_private_invoices WHERE id=?', inv.id), clinicId);
  }

  function listInvoices(u, q = {}) {
    const clinicId = resolveClinicId(u);
    const statusFilter = String(q.status || '').toLowerCase();
    const clientId = q.client_id ? Number(q.client_id) : 0;
    return all('SELECT * FROM rcm_private_invoices')
      .filter((inv) => Number(inv.clinic_id) === Number(clinicId) && (!clientId || Number(inv.client_id) === clientId))
      .map((inv) => hydrateInvoice(inv, clinicId))
      .filter((inv) => !statusFilter || statusFilter === 'all' || String(inv.status).toLowerCase() === statusFilter)
      .sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')));
  }

  function createInvoice(u, b = {}) {
    const clinicId = resolveClinicId(u);
    const client = all('SELECT * FROM clients')
      .find((c) => Number(c.id) === Number(b.client_id) && Number(c.clinic_id || 1) === Number(clinicId));
    if (!client) bad(404, 'Client not found in your clinic.');
    const prof = getOrDefaultClientBillingProfile(client, clinicId);

    const billingLineIds = Array.isArray(b.billing_line_ids) ? b.billing_line_ids : (b.billing_line_id ? [b.billing_line_id] : []);
    const customLines = Array.isArray(b.lines) ? b.lines : [];
    const preparedLines = [];

    billingLineIds.forEach((blId) => {
      const bl = findRowByIdOrUuid('rcm_billing_lines', blId, clinicId);
      if (!bl) bad(404, `Billing entry #${blId} not found.`);
      if (Number(bl.client_id) !== Number(client.id)) bad(400, `Billing entry #${bl.id} belongs to a different client.`);
      if (bl.invoice_id) bad(409, `Billing entry #${bl.id} is already attached to Invoice #${bl.invoice_id}.`);
      if (bl.claim_id) bad(409, `Billing entry #${bl.id} is attached to Insurance Claim #${bl.claim_id} and cannot be double-billed as private pay.`);
      const rate = roundMoney(Number(bl.contracted_rate) > 0 ? bl.contracted_rate : (prof.private_pay_cpt_rates[bl.cpt_code] || prof.private_pay_rate || 22));
      const units = roundUnits(bl.calculated_units || 1);
      const adj = roundMoney(b.line_adjustment || 0);
      preparedLines.push({
        billing_line_id: bl.id,
        session_id: bl.session_id || null,
        service_date: bl.service_date || todayIso(),
        cpt_code: bl.cpt_code || '97153',
        description: `${CPT_NAME_MAP[bl.cpt_code] || 'ABA Therapy Service'} (CPT ${bl.cpt_code || '97153'})`,
        units,
        rate,
        adjustment: adj,
        line_total: roundMoney(Math.max(0, units * rate - adj))
      });
    });

    customLines.forEach((cl) => {
      const units = roundUnits(cl.units || 1);
      const cpt = String(cl.cpt_code || '97153').trim();
      const rate = roundMoney(cl.rate !== undefined ? cl.rate : (prof.private_pay_cpt_rates[cpt] || prof.private_pay_rate || 22));
      const adj = roundMoney(cl.adjustment || 0);
      if (units <= 0 || rate <= 0) bad(400, 'Invoice line units and rate must be greater than zero.');
      preparedLines.push({
        billing_line_id: null,
        session_id: cl.session_id ? Number(cl.session_id) : null,
        service_date: String(cl.service_date || todayIso()).slice(0, 10),
        cpt_code: cpt,
        description: String(cl.description || CPT_NAME_MAP[cpt] || 'Private-Pay ABA Service').trim(),
        units,
        rate,
        adjustment: adj,
        line_total: roundMoney(Math.max(0, units * rate - adj))
      });
    });

    if (!preparedLines.length) bad(400, 'Select at least one approved billing entry or add a service line to generate an invoice.');

    const ts = nowIso();
    const issueDate = String(b.issue_date || todayIso()).slice(0, 10);
    const dueDate = String(b.due_date || addDaysIso(issueDate, Number(prof.payment_terms_days) || 15)).slice(0, 10);
    const seq = all('SELECT id FROM rcm_private_invoices').length + 1;
    const invNum = `INV-${issueDate.replace(/-/g, '')}-${String(seq).padStart(4, '0')}`;
    const invUuid = newUuid();
    const subtotal = roundMoney(preparedLines.reduce((s, l) => s + roundMoney(l.units * l.rate), 0));
    const adjTotal = roundMoney(preparedLines.reduce((s, l) => s + roundMoney(l.adjustment), 0));
    const totalAmt = roundMoney(Math.max(0, subtotal - adjTotal));
    const initHist = [{ ts, actor: u.name, action: 'CREATED', note: `Created private-pay invoice ${invNum} ($${totalAmt.toFixed(2)})` }];

    const ir = run(
      `INSERT INTO rcm_private_invoices(
        uuid,clinic_id,client_id,invoice_number,issue_date,due_date,subtotal,adjustments_total,total_amount,amount_paid,balance_due,
        status,recipient_name,billing_address,invoice_email,notes,sent_at,voided_at,void_reason,history_json,created_by,created_at,updated_at
      ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      invUuid, clinicId, client.id, invNum, issueDate, dueDate, subtotal, adjTotal, totalAmt, 0, totalAmt,
      'draft', String(b.recipient_name || prof.invoice_recipient_name || client.guardian || client.name).trim(),
      String(b.billing_address || prof.billing_address || client.address || '').trim(),
      String(b.invoice_email || prof.invoice_email || '').trim(),
      String(b.notes || '').trim(), '', '', '', JSON.stringify(initHist), u.name, ts, ts
    );
    const invId = Number(ir.lastInsertRowid);

    preparedLines.forEach((ln) => {
      run(
        'INSERT INTO rcm_private_invoice_lines(uuid,clinic_id,invoice_id,billing_line_id,session_id,service_date,cpt_code,description,units,rate,adjustment,line_total) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',
        newUuid(), clinicId, invId, ln.billing_line_id, ln.session_id, ln.service_date, ln.cpt_code, ln.description, ln.units, ln.rate, ln.adjustment, ln.line_total
      );
      if (ln.billing_line_id) {
        run('UPDATE rcm_billing_lines SET invoice_id=?, billing_type=?, review_status=?, status=?, updated_at=? WHERE id=?', invId, 'private_pay', 'on_claim', 'invoiced', ts, ln.billing_line_id);
      }
    });

    logAudit(u, { client_id: client.id, entity_type: 'rcm_private_invoice', entity_id: invId, action: 'RCM_CREATE_INVOICE', details: `Created Private-Pay Invoice ${invNum} for ${client.name} ($${totalAmt.toFixed(2)})`, phi_access: 1 });
    return hydrateInvoice(get('SELECT * FROM rcm_private_invoices WHERE id=?', invId), clinicId);
  }

  function sendInvoice(u, invIdOrUuid, b = {}) {
    const clinicId = resolveClinicId(u);
    const inv = findRowByIdOrUuid('rcm_private_invoices', invIdOrUuid, clinicId);
    if (!inv) bad(404, 'Invoice not found in your clinic.');
    if (inv.status === 'voided') bad(409, 'Cannot send a voided invoice.');
    const ts = nowIso();
    const hist = safeJsonParse(inv.history_json, []);
    hist.push({ ts, actor: u.name, action: 'SENT', note: String(b.note || `Invoice issued to ${inv.recipient_name || 'family'}`) });
    const nextSt = computeInvoiceEffectiveStatus({ ...inv, status: 'sent' });
    run('UPDATE rcm_private_invoices SET status=?, sent_at=?, history_json=?, updated_at=? WHERE id=?', nextSt, ts, JSON.stringify(hist), ts, inv.id);
    logAudit(u, { client_id: inv.client_id, entity_type: 'rcm_private_invoice', entity_id: inv.id, action: 'RCM_SEND_INVOICE', details: `Marked Invoice ${inv.invoice_number} as Sent` });
    return hydrateInvoice(get('SELECT * FROM rcm_private_invoices WHERE id=?', inv.id), clinicId);
  }

  function recordInvoicePayment(u, invIdOrUuid, b = {}) {
    const clinicId = resolveClinicId(u);
    const inv = findRowByIdOrUuid('rcm_private_invoices', invIdOrUuid, clinicId);
    if (!inv) bad(404, 'Invoice not found in your clinic.');
    if (inv.status === 'voided') bad(409, 'Cannot record payment on a voided invoice.');
    const amt = roundMoney(b.amount);
    if (amt <= 0) bad(400, 'Payment amount must be greater than $0.00.');
    const method = ['card', 'ach', 'check', 'cash', 'other'].includes(String(b.method || 'card').toLowerCase()) ? String(b.method).toLowerCase() : 'card';
    const ts = nowIso();
    const pUuid = newUuid();
    const payDate = String(b.payment_date || todayIso()).slice(0, 10);
    const ref = String(b.reference || `PP-${Date.now().toString(36).toUpperCase()}`).trim();
    const pr = run(
      'INSERT INTO rcm_private_invoice_payments(uuid,clinic_id,invoice_id,payment_date,amount,method,reference,note,is_reversal,reversed_payment_id,recorded_by,recorded_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',
      pUuid, clinicId, inv.id, payDate, amt, method, ref, String(b.note || '').trim(), 0, null, u.name, ts
    );
    const hist = safeJsonParse(inv.history_json, []);
    hist.push({ ts, actor: u.name, action: 'PAYMENT_RECORDED', note: `Recorded $${amt.toFixed(2)} via ${method.toUpperCase()} (Ref ${ref})` });
    // Auto-transition draft invoice out of draft when payment arrives
    if (inv.status === 'draft') {
      run('UPDATE rcm_private_invoices SET status=?, sent_at=?, history_json=? WHERE id=?', 'sent', ts, JSON.stringify(hist), inv.id);
    } else {
      run('UPDATE rcm_private_invoices SET history_json=? WHERE id=?', JSON.stringify(hist), inv.id);
    }
    const updated = recalculateInvoiceTotals(inv.id, clinicId);
    if (updated.status === 'paid') {
      emitDomainEvent(clinicId, 'invoice.paid', 'private_invoice', inv.uuid, { invoice_number: inv.invoice_number, total_paid: updated.amount_paid });
    }
    logAudit(u, { client_id: inv.client_id, entity_type: 'rcm_private_invoice', entity_id: inv.id, action: 'RCM_INVOICE_PAYMENT', details: `Posted $${amt.toFixed(2)} (${method}) to Invoice ${inv.invoice_number}; balance $${updated.balance_due.toFixed(2)}` });
    return { payment_id: pUuid, payment_row_id: Number(pr.lastInsertRowid), invoice: updated };
  }

  function voidInvoice(u, invIdOrUuid, b = {}) {
    const clinicId = resolveClinicId(u);
    const inv = findRowByIdOrUuid('rcm_private_invoices', invIdOrUuid, clinicId);
    if (!inv) bad(404, 'Invoice not found in your clinic.');
    if (inv.status === 'voided') bad(409, 'Invoice is already voided.');
    if (Number(inv.amount_paid || 0) > 0) bad(409, 'Cannot void an invoice with posted payments. Reverse or refund payments first.');
    const ts = nowIso();
    const reason = String(b.reason || 'Voided by billing administrator').trim();
    const hist = safeJsonParse(inv.history_json, []);
    hist.push({ ts, actor: u.name, action: 'VOIDED', note: reason });
    run('UPDATE rcm_private_invoices SET status=?, balance_due=?, voided_at=?, void_reason=?, history_json=?, updated_at=? WHERE id=?', 'voided', 0, ts, reason, JSON.stringify(hist), ts, inv.id);
    // Detach billing lines so they can be re-invoiced cleanly if needed
    const lines = all('SELECT * FROM rcm_private_invoice_lines').filter((l) => Number(l.clinic_id) === Number(clinicId) && Number(l.invoice_id) === Number(inv.id));
    lines.forEach((l) => {
      if (l.billing_line_id) {
        run('UPDATE rcm_billing_lines SET invoice_id=?, review_status=?, status=?, updated_at=? WHERE id=?', null, 'ready', 'ready', ts, l.billing_line_id);
      }
    });
    logAudit(u, { client_id: inv.client_id, entity_type: 'rcm_private_invoice', entity_id: inv.id, action: 'RCM_VOID_INVOICE', details: `Voided Invoice ${inv.invoice_number}: ${reason}` });
    return hydrateInvoice(get('SELECT * FROM rcm_private_invoices WHERE id=?', inv.id), clinicId);
  }

  function buildCsvExport(type, overview) {
    const csvEsc = (v) => `"${String(v == null ? '' : v).replace(/"/g, '""')}"`;
    const toCsv = (headers, rows) => [headers.map(csvEsc).join(','), ...rows.map((r) => r.map(csvEsc).join(','))].join('\n');
    const t = String(type || 'claims').toLowerCase();

    if (t === 'billing_entries') {
      return toCsv(
        ['Entry ID', 'Session ID', 'Service Date', 'Client', 'Provider', 'Billing Type', 'CPT', 'POS', 'Units', 'Rate', 'Amount', 'Review Status', 'Claim #', 'Invoice #'],
        (overview.billingEntries || []).map((b) => [
          b.id, b.session_id || '', b.service_date, b.client_name, b.provider_name, b.billing_type || 'insurance',
          b.cpt_code, b.place_of_service, b.calculated_units, Number(b.contracted_rate || 0).toFixed(2),
          Number(b.charge_amount || 0).toFixed(2), b.review_status, b.claim_control_number || '', b.invoice_number || ''
        ])
      );
    }
    if (t === 'invoices') {
      return toCsv(
        ['Invoice #', 'Client', 'Issue Date', 'Due Date', 'Subtotal', 'Adjustments', 'Total', 'Paid', 'Balance', 'Status'],
        (overview.invoices || []).map((inv) => [
          inv.invoice_number, inv.client_name, inv.issue_date, inv.due_date,
          Number(inv.subtotal || 0).toFixed(2), Number(inv.adjustments_total || 0).toFixed(2),
          Number(inv.total_amount || 0).toFixed(2), Number(inv.amount_paid || 0).toFixed(2),
          Number(inv.balance_due || 0).toFixed(2), inv.status
        ])
      );
    }
    if (t === 'payments') {
      const insRows = (overview.payments || []).map((p) => ['Insurance (835/Manual)', p.eft_reference, p.payment_date, Number(p.amount || 0).toFixed(2), p.status, p.posted_by]);
      const ppRows = (overview.invoices || []).flatMap((inv) =>
        (inv.payments || []).map((p) => [`Private Pay (${inv.invoice_number})`, p.reference, p.payment_date, Number(p.amount || 0).toFixed(2), p.method, p.recorded_by])
      );
      return toCsv(['Channel', 'Reference', 'Date', 'Amount', 'Status/Method', 'Recorded By'], [...insRows, ...ppRows]);
    }
    if (t === 'authorizations') {
      const rows = (overview.authorizations || []).flatMap((a) =>
        (a.lines || []).map((l) => [a.client_name, a.payer_name, a.auth_number, a.effective_from, a.effective_to, l.cpt_code, l.approved_units, l.reserved_units, l.consumed_units, l.available_units, a.expiry_warning || 'ok', l.units_warning || 'ok'])
      );
      return toCsv(['Client', 'Payer', 'Auth #', 'Start', 'End', 'CPT', 'Approved', 'Reserved', 'Consumed', 'Available', 'Expiry Status', 'Units Status'], rows);
    }
    // default: claims
    return toCsv(
      ['Control #', 'Frequency', 'Client', 'Payer', 'Service From', 'Service To', 'Billed', 'Allowed', 'Paid', 'Contractual Adj', 'Patient Resp', 'Balance', 'Status'],
      (overview.claims || []).map((c) => [
        c.control_number, c.frequency_code, c.client_name, c.payer_name, c.service_from, c.service_to,
        Number(c.total_charge || 0).toFixed(2), Number(c.total_allowed || 0).toFixed(2),
        Number(c.total_paid || 0).toFixed(2), Number(c.total_contractual_adj || 0).toFixed(2),
        Number(c.total_patient_resp || 0).toFixed(2), Number(c.balance_due || 0).toFixed(2), c.status
      ])
    );
  }

  return {
    getOrDefaultClientBillingProfile,
    listClientBillingProfiles,
    upsertClientBillingProfile,
    listInvoices,
    createInvoice,
    sendInvoice,
    recordInvoicePayment,
    voidInvoice,
    hydrateInvoice,
    buildCsvExport
  };
}

module.exports = { createPrivatePayModule };
