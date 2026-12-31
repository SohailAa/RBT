// Shared Multi-Payer ABA Revenue Cycle Management (RCM 1.0) Core Service
// Powers BOTH Integrated Billing inside EBA Clinical AND Standalone RCM workflows.
// Enforces:
//   - Strict multi-tenant clinic_id isolation across all 21 RCM tables
//   - Versioned approved-only payer rules engine (zero hardcoded payer rates/IDs)
//   - Atomic transactional authorization unit ledger (no negative available units)
//   - Idempotent financial writes (claims submission, ERA import, payment posting)
//   - Immutable posted financial records (reversals only, zero destructive edits)
//   - Append-only signed domain event outbox

const crypto = require('crypto');
const {
  ABA_CPT_CATALOG,
  ABA_MODIFIER_CATALOG,
  CMS_POS_CATALOG,
  SETTING_TO_POS,
  CARC_CATALOG,
  newUuid,
  roundMoney,
  roundUnits,
  encryptIdentifier,
  decryptIdentifier,
  maskIdentifier,
  safeJsonParse
} = require('./schema');
const { evaluateBillingLine, isDateInRange, calculateBillableUnits } = require('./rules-engine');
const { generate837P, parse835, parse999, parse277CA } = require('./x12');
const clearinghouse = require('./clearinghouse');
const { createPrivatePayModule } = require('./private-pay');

function createRcmService({
  all,
  get,
  run,
  bad,
  getUserClinicId,
  logAudit,
  encSecret,
  eventSigningSecret,
  isDemoMode = () => false,
  isProductionMode = () => false
}) {
  const nowIso = () => new Date().toISOString();
  const todayIso = () => new Date().toISOString().slice(0, 10);

  function addDaysIso(iso, days) {
    const d = new Date(`${String(iso || todayIso()).slice(0, 10)}T12:00:00Z`);
    d.setUTCDate(d.getUTCDate() + Number(days || 0));
    return d.toISOString().slice(0, 10);
  }

  function resolveClinicId(u, explicitClinicId) {
    if (u && u.role === 'SUPER_ADMIN' && explicitClinicId) return Number(explicitClinicId) || 1;
    return getUserClinicId(u);
  }

  function findRowByIdOrUuid(table, idOrUuid, clinicId) {
    const raw = String(idOrUuid || '').trim();
    if (!raw) return null;
    const rows = all(`SELECT * FROM ${table}`).filter((r) => Number(r.clinic_id) === Number(clinicId));
    if (/^\d+$/.test(raw)) {
      return rows.find((r) => Number(r.id) === Number(raw)) || null;
    }
    return rows.find((r) => String(r.uuid || '') === raw) || null;
  }

  function scrubDomainEventPayload(obj) {
    if (!isProductionMode() || !obj || typeof obj !== 'object') return obj;
    if (Array.isArray(obj)) return obj.map(scrubDomainEventPayload);
    const blocked = new Set([
      'client_name', 'subscriber_name', 'invoice_recipient_name',
      'invoice_email', 'billing_address', 'patient_name', 'guardian', 'subscriber_dob'
    ]);
    const clean = {};
    for (const [k, v] of Object.entries(obj)) {
      if (blocked.has(k)) continue;
      clean[k] = (v && typeof v === 'object') ? scrubDomainEventPayload(v) : v;
    }
    return clean;
  }

  function emitDomainEvent(clinicId, eventName, resourceType, resourceId, payload = {}) {
    const evtUuid = newUuid();
    const ts = nowIso();
    const bodyStr = JSON.stringify({
      event_id: evtUuid,
      event_name: eventName,
      schema_version: '1.0',
      clinic_id: Number(clinicId),
      resource_type: resourceType,
      resource_id: String(resourceId || ''),
      timestamp: ts,
      data: scrubDomainEventPayload(payload)
    });
    const sig = crypto
      .createHmac('sha256', String(eventSigningSecret || encSecret || 'rcm-event-key'))
      .update(bodyStr)
      .digest('hex');
    run(
      'INSERT INTO rcm_domain_events(uuid,clinic_id,event_name,schema_version,resource_type,resource_id,payload_json,signature_hmac,delivery_status,retry_count,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
      evtUuid, Number(clinicId), eventName, '1.0', resourceType, String(resourceId || ''), bodyStr, sig, 'recorded', 0, ts
    );
    return { event_id: evtUuid, event_name: eventName, signature_hmac: sig, created_at: ts };
  }

  const pp = createPrivatePayModule({
    all, get, run, bad, resolveClinicId, findRowByIdOrUuid, emitDomainEvent, logAudit, nowIso, todayIso, addDaysIso, isProductionMode
  });

  // ==================== AUTHORIZATION LEDGER ENGINE ====================
  function computeAuthLineBalance(authLine, clinicId) {
    if (!authLine) return { approved_units: 0, reserved_units: 0, consumed_units: 0, available_units: 0 };
    const entries = all('SELECT * FROM rcm_authorization_ledger')
      .filter((e) => Number(e.clinic_id) === Number(clinicId) && Number(e.authorization_line_id) === Number(authLine.id));
    let reserved = 0;
    let consumed = 0;
    entries.forEach((e) => {
      const u = Number(e.units) || 0;
      if (e.event_type === 'reserve') reserved += u;
      else if (e.event_type === 'release') reserved -= u;
      else if (e.event_type === 'consume') consumed += u;
      else if (e.event_type === 'reverse') consumed -= u;
    });
    reserved = Math.max(0, roundUnits(reserved));
    consumed = Math.max(0, roundUnits(consumed));
    const approved = roundUnits(authLine.approved_units);
    const available = roundUnits(Math.max(0, approved - reserved - consumed));
    return {
      authorization_line_id: authLine.id,
      authorization_line_uuid: authLine.uuid,
      cpt_code: authLine.cpt_code,
      modifier: authLine.modifier || '',
      unit_type: authLine.unit_type || '15_min',
      approved_units: approved,
      reserved_units: reserved,
      consumed_units: consumed,
      available_units: available,
      utilization_pct: approved > 0 ? Math.min(100, Math.round(((reserved + consumed) / approved) * 100)) : 0
    };
  }

  function recordAuthLedgerEvent(u, clinicId, { authorization_id, authorization_line_id, billing_line_id = null, claim_id = null, event_type, units, reason = '' }) {
    const validTypes = new Set(['reserve', 'consume', 'release', 'reverse']);
    if (!validTypes.has(event_type)) bad(400, `Invalid authorization ledger event type "${event_type}".`);
    const qty = roundUnits(units);
    if (qty <= 0) bad(400, 'Ledger units must be greater than zero.');
    const authLine = all('SELECT * FROM rcm_authorization_lines').find((l) => Number(l.id) === Number(authorization_line_id) && Number(l.clinic_id) === Number(clinicId));
    if (!authLine) bad(404, 'Authorization service line not found in your clinic.');
    const curBal = computeAuthLineBalance(authLine, clinicId);
    if ((event_type === 'reserve' || event_type === 'consume') && qty > curBal.available_units) {
      bad(409, `Insufficient authorization units for CPT ${authLine.cpt_code}: requested ${qty}, available ${curBal.available_units}. Negative authorization balances are prohibited.`);
    }
    const ts = nowIso();
    const idUuid = newUuid();
    const r = run(
      'INSERT INTO rcm_authorization_ledger(uuid,clinic_id,authorization_id,authorization_line_id,billing_line_id,claim_id,event_type,units,reason,actor_name,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
      idUuid, Number(clinicId), Number(authorization_id || authLine.authorization_id), Number(authLine.id),
      billing_line_id ? Number(billing_line_id) : null, claim_id ? Number(claim_id) : null,
      event_type, qty, String(reason || '').trim(), (u && u.name) || 'System', ts
    );
    const updatedBal = computeAuthLineBalance(authLine, clinicId);
    emitDomainEvent(clinicId, 'authorization.status_changed', 'authorization', authorization_id || authLine.authorization_id, {
      authorization_line_id: authLine.id,
      cpt_code: authLine.cpt_code,
      event_type,
      units: qty,
      balance: updatedBal
    });
    return { id: Number(r.lastInsertRowid), uuid: idUuid, event_type, units: qty, balance: updatedBal };
  }

  // ==================== CALIFORNIA LAUNCH DEMO SEED (DEMO MODE ONLY) ====================
  function seedDemoRcmIfNeeded(clinicId = 1) {
    if (!isDemoMode() || isProductionMode()) return;
    const existingPayers = all('SELECT * FROM rcm_payers').filter((p) => Number(p.clinic_id) === Number(clinicId));
    if (existingPayers.length > 0) return;

    const ts = nowIso();
    const effFrom = '2026-01-01';
    const effTo = '2028-12-31';

    const seedPayer = ({ name, payer_type, timely_filing_days, routing, notes, planName, product, contractRef, rates, rules }) => {
      const pRes = run(
        'INSERT INTO rcm_payers(uuid,clinic_id,name,payer_type,state_code,timely_filing_days,clearinghouse_routing_json,status,notes,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
        newUuid(), clinicId, name, payer_type, 'CA', timely_filing_days, JSON.stringify(routing), 'active', notes, ts, ts
      );
      const payerId = Number(pRes.lastInsertRowid);
      const plRes = run(
        'INSERT INTO rcm_payer_plans(uuid,clinic_id,payer_id,name,product,network_type,effective_from,effective_to,requirements_json,status,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
        newUuid(), clinicId, payerId, planName, product, 'in_network', effFrom, effTo, JSON.stringify({ aba_prior_auth_required: true, california_launch_plan: true }), 'active', ts
      );
      const planId = Number(plRes.lastInsertRowid);
      const ctRes = run(
        'INSERT INTO rcm_payer_contracts(uuid,clinic_id,payer_id,plan_id,contract_reference,effective_from,effective_to,timely_filing_days,billing_npi,tax_id_ref,status,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',
        newUuid(), clinicId, payerId, planId, contractRef, effFrom, effTo, timely_filing_days, '1234567893', '94-3829104', 'active', ts
      );
      const contractId = Number(ctRes.lastInsertRowid);

      rates.forEach((rt) => {
        run(
          'INSERT INTO rcm_fee_schedules(uuid,clinic_id,contract_id,payer_id,plan_id,cpt_code,modifier,provider_type,place_of_service,rate,unit_type,unit_rule,effective_from,effective_to,status,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
          newUuid(), clinicId, contractId, payerId, planId, rt.cpt, rt.modifier || '', rt.provider_type || '*', rt.pos || '*',
          roundMoney(rt.rate), rt.unit_type || '15_min', rt.unit_rule || 'cms_8_min', effFrom, effTo, 'active', ts
        );
      });

      rules.forEach((rl) => {
        run(
          'INSERT INTO rcm_payer_rules(uuid,clinic_id,payer_id,plan_id,contract_id,category,service_code,conditions_json,action,severity,hard_restriction,effective_from,effective_to,version,status,source_reference,test_evidence,approved_by,approved_at,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
          newUuid(), clinicId, payerId, planId, contractId, rl.category, rl.service_code || '*',
          JSON.stringify(rl.conditions || {}), rl.action || 'validate', rl.severity || 'blocking',
          rl.hard_restriction === false ? 0 : 1, effFrom, effTo, 1, 'approved',
          rl.source_reference, 'California RCM 1.0 sandbox baseline verified', 'Sarah Jenkins (Owner)', ts, ts
        );
      });
      return { payerId, planId, contractId };
    };

    const aetna = seedPayer({
      name: 'Aetna PPO (California)',
      payer_type: 'commercial',
      timely_filing_days: 180,
      routing: {
        office_ally_sandbox: { '837P': '60054', '270': '60054', '835': '60054' },
        availity_sandbox: { '837P': '60054', '270': '60054', '835': '60054' }
      },
      notes: 'California Commercial PPO launch payer. Confirm exact member plan, ABA benefit, and clearinghouse directory ID prior to production.',
      planName: 'Aetna Open Choice PPO — CA Behavioral Health',
      product: 'PPO',
      contractRef: 'CA-AETNA-ABA-2026-01',
      rates: [
        { cpt: '97151', provider_type: 'BCBA', pos: '*', rate: 34.00, unit_rule: 'cms_8_min' },
        { cpt: '97153', provider_type: 'RBT', pos: '*', rate: 18.50, unit_rule: 'cms_8_min' },
        { cpt: '97153', provider_type: 'BCBA', pos: '*', rate: 24.00, unit_rule: 'cms_8_min' },
        { cpt: '97155', provider_type: 'BCBA', pos: '*', rate: 32.00, unit_rule: 'cms_8_min' },
        { cpt: '97156', provider_type: 'BCBA', pos: '*', rate: 30.00, unit_rule: 'cms_8_min' }
      ],
      rules: [
        { category: 'authorization', service_code: '*', conditions: { authorization_required: true }, action: 'validate_authorization', severity: 'blocking', source_reference: 'Aetna ABA Clinical Policy Bulletin & CA Provider Contract' },
        { category: 'documentation', service_code: '*', conditions: { signed_note_required: true }, action: 'validate_signature', severity: 'blocking', source_reference: 'Aetna Behavioral Health Documentation Standards' },
        { category: 'units', service_code: '97153', conditions: { unit_rule: 'cms_8_min', max_units_per_session: 32 }, action: 'calculate_units', severity: 'blocking', source_reference: 'Aetna ABA Unit & Daily Cap Policy' },
        { category: 'coding', service_code: '*', conditions: { telehealth_modifier: '95' }, action: 'validate_modifiers', severity: 'blocking', source_reference: 'Aetna Telehealth Modifier Companion Guide' },
        { category: 'provider', service_code: '*', conditions: { npi_required: true, payer_enrollment_required: false }, action: 'validate_provider', severity: 'blocking', source_reference: 'Aetna Credentialing Manual' }
      ]
    });

    const alameda = seedPayer({
      name: 'Alameda Alliance for Health (Medi-Cal)',
      payer_type: 'medi_cal_managed_care',
      timely_filing_days: 180,
      routing: {
        office_ally_sandbox: { '837P': 'AAHCA', '270': 'AAHCA', '835': 'AAHCA' },
        availity_sandbox: { '837P': 'AAHCA', '270': 'AAHCA', '835': 'AAHCA' }
      },
      notes: 'Medi-Cal Managed Care (Alameda County, CA). Confirm EDI routing and enrollment directly with Alameda Alliance EDI support; do not assume Medi-Cal FFS rules apply.',
      planName: 'Alameda Alliance Medi-Cal Managed Care — BHT/ABA',
      product: 'Medi-Cal Managed Care',
      contractRef: 'CA-AAH-BHT-2026-01',
      rates: [
        { cpt: '97151', provider_type: 'BCBA', pos: '*', rate: 31.50, unit_rule: 'cms_8_min' },
        { cpt: '97153', provider_type: 'RBT', pos: '*', rate: 16.75, unit_rule: 'cms_8_min' },
        { cpt: '97155', provider_type: 'BCBA', pos: '*', rate: 29.50, unit_rule: 'cms_8_min' },
        { cpt: '97156', provider_type: 'BCBA', pos: '*', rate: 28.00, unit_rule: 'cms_8_min' }
      ],
      rules: [
        { category: 'authorization', service_code: '*', conditions: { authorization_required: true }, action: 'validate_authorization', severity: 'blocking', source_reference: 'Alameda Alliance BHT Provider Manual' },
        { category: 'documentation', service_code: '*', conditions: { signed_note_required: true }, action: 'validate_signature', severity: 'blocking', source_reference: 'Alameda Alliance Medi-Cal Managed Care Audit Guidelines' },
        { category: 'location', service_code: '*', conditions: { allowed_pos: ['11', '12', '03', '10', '02', '99'] }, action: 'validate_pos', severity: 'blocking', source_reference: 'Alameda Alliance BHT Setting Matrix' },
        { category: 'provider', service_code: '*', conditions: { npi_required: true, payer_enrollment_required: true }, action: 'validate_provider', severity: 'blocking', source_reference: 'Alameda Alliance Provider Enrollment Requirement' }
      ]
    });

    seedPayer({
      name: 'Kaiser Permanente Northern California',
      payer_type: 'commercial_hmo',
      timely_filing_days: 90,
      routing: {
        office_ally_sandbox: { '837P': '94135', '270': '94135', '835': '94135' },
        availity_sandbox: { '837P': '94135', '270': '94135', '835': '94135' }
      },
      notes: 'California HMO plan. Validate specific Kaiser regional contract, referral pathway, and 90-day timely filing deadline.',
      planName: 'Kaiser Permanente NCAL HMO — Behavioral Health',
      product: 'HMO',
      contractRef: 'CA-KPNCAL-ABA-2026-01',
      rates: [
        { cpt: '97151', provider_type: 'BCBA', pos: '*', rate: 33.00, unit_rule: '15_min_floor' },
        { cpt: '97153', provider_type: 'RBT', pos: '*', rate: 19.25, unit_rule: '15_min_floor' },
        { cpt: '97155', provider_type: 'BCBA', pos: '*', rate: 31.00, unit_rule: '15_min_floor' },
        { cpt: '97156', provider_type: 'BCBA', pos: '*', rate: 29.00, unit_rule: '15_min_floor' }
      ],
      rules: [
        { category: 'authorization', service_code: '*', conditions: { authorization_required: true }, action: 'validate_authorization', severity: 'blocking', source_reference: 'Kaiser NCAL Referral & Authorization Companion Guide' },
        { category: 'documentation', service_code: '*', conditions: { signed_note_required: true }, action: 'validate_signature', severity: 'blocking', source_reference: 'Kaiser NCAL Clinical Documentation Policy' },
        { category: 'units', service_code: '*', conditions: { unit_rule: '15_min_floor', max_units_per_session: 24 }, action: 'calculate_units', severity: 'blocking', source_reference: 'Kaiser NCAL ABA Unit Rounding Addendum' }
      ]
    });

    // Seed primary insurance & transactional authorization for active Clinic #1 demo clients
    const clinicClients = all('SELECT * FROM clients').filter((c) => Number(c.clinic_id || 1) === Number(clinicId) && String(c.status || 'active') !== 'archived');
    clinicClients.forEach((c, idx) => {
      const targetPayer = idx % 2 === 0 ? aetna : alameda;
      const memberPlain = idx % 2 === 0 ? `W2049184${String(10 + idx)}` : `AAH90148${String(20 + idx)}`;
      run(
        'INSERT INTO rcm_patient_insurance(uuid,clinic_id,client_id,payer_id,plan_id,encrypted_member_id,member_id_last4,group_number,subscriber_name,subscriber_dob,subscriber_relation,cob_order,effective_from,effective_to,verification_status,aba_benefit_verified,last_verified_at,status,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
        newUuid(), clinicId, c.id, targetPayer.payerId, targetPayer.planId,
        encryptIdentifier(memberPlain, encSecret), memberPlain.slice(-4), idx % 2 === 0 ? 'GRP-88412' : 'MCAL-ALAMEDA',
        c.guardian || `${c.name} Guardian`, '1986-05-14', 'child', 1, effFrom, effTo,
        'verified', 1, ts, 'active', ts
      );
      const authRes = run(
        'INSERT INTO rcm_authorizations(uuid,clinic_id,client_id,payer_id,plan_id,auth_number,effective_from,effective_to,diagnosis_code,status,source_document,notes,created_by,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
        newUuid(), clinicId, c.id, targetPayer.payerId, targetPayer.planId,
        `AUTH-CA-2026-${String(100 + c.id)}`, effFrom, effTo, 'F84.0', 'active',
        'Payer_ABA_Prior_Auth_2026.pdf', '6-month ABA treatment authorization', 'Sarah Jenkins (Owner)', ts
      );
      const authId = Number(authRes.lastInsertRowid);
      const authCpts = [
        { cpt: '97153', units: 480 },
        { cpt: '97155', units: 64 },
        { cpt: '97156', units: 32 },
        { cpt: '97151', units: 32 }
      ];
      authCpts.forEach((ac) => {
        run(
          'INSERT INTO rcm_authorization_lines(uuid,clinic_id,authorization_id,cpt_code,modifier,approved_units,unit_type,provider_restriction,location_restriction,status) VALUES(?,?,?,?,?,?,?,?,?,?)',
          newUuid(), clinicId, authId, ac.cpt, '', ac.units, '15_min', '', '', 'active'
        );
      });
    });
  }

  // ==================== PAYERS, PLANS, CONTRACTS, FEE SCHEDULES, RULES ====================
  function listPayers(u) {
    const clinicId = resolveClinicId(u);
    seedDemoRcmIfNeeded(clinicId);
    const payers = all('SELECT * FROM rcm_payers').filter((p) => Number(p.clinic_id) === Number(clinicId));
    const plans = all('SELECT * FROM rcm_payer_plans').filter((p) => Number(p.clinic_id) === Number(clinicId));
    const contracts = all('SELECT * FROM rcm_payer_contracts').filter((p) => Number(p.clinic_id) === Number(clinicId));
    const fees = all('SELECT * FROM rcm_fee_schedules').filter((p) => Number(p.clinic_id) === Number(clinicId));
    const rules = all('SELECT * FROM rcm_payer_rules').filter((p) => Number(p.clinic_id) === Number(clinicId));

    return {
      payers: payers.map((p) => ({
        ...p,
        clearinghouse_routing: safeJsonParse(p.clearinghouse_routing_json, {}),
        plans: plans.filter((pl) => Number(pl.payer_id) === Number(p.id)).map((pl) => ({ ...pl, requirements: safeJsonParse(pl.requirements_json, {}) })),
        contracts: contracts.filter((ct) => Number(ct.payer_id) === Number(p.id)),
        fee_schedules_count: fees.filter((f) => Number(f.payer_id) === Number(p.id) && f.status === 'active').length,
        approved_rules_count: rules.filter((r) => Number(r.payer_id) === Number(p.id) && r.status === 'approved').length,
        draft_rules_count: rules.filter((r) => Number(r.payer_id) === Number(p.id) && r.status === 'draft').length
      })),
      adapters: clearinghouse.listAdapters(),
      cptCatalog: ABA_CPT_CATALOG,
      modifierCatalog: ABA_MODIFIER_CATALOG,
      posCatalog: CMS_POS_CATALOG
    };
  }

  function createPayer(u, b) {
    const clinicId = resolveClinicId(u);
    const name = String((b && b.name) || '').trim();
    if (!name) bad(400, 'Payer name is required.');
    const ts = nowIso();
    const idUuid = newUuid();
    const routing = (b && b.clearinghouse_routing && typeof b.clearinghouse_routing === 'object') ? b.clearinghouse_routing : {};
    const r = run(
      'INSERT INTO rcm_payers(uuid,clinic_id,name,payer_type,state_code,timely_filing_days,clearinghouse_routing_json,status,notes,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
      idUuid, clinicId, name, String(b.payer_type || 'commercial').trim(),
      String(b.state_code || 'CA').trim().toUpperCase().slice(0, 2),
      Math.max(30, Number(b.timely_filing_days) || 180),
      JSON.stringify(routing), 'active', String(b.notes || '').trim(), ts, ts
    );
    const id = Number(r.lastInsertRowid);
    logAudit(u, { entity_type: 'rcm_payer', entity_id: id, action: 'RCM_CREATE_PAYER', details: `Created payer "${name}" (${b.payer_type || 'commercial'})` });
    return { id, uuid: idUuid, name, payer_type: b.payer_type || 'commercial', clearinghouse_routing: routing };
  }

  function listPlans(u, q = {}) {
    const clinicId = resolveClinicId(u);
    seedDemoRcmIfNeeded(clinicId);
    const payerId = q.payer_id ? Number(q.payer_id) : 0;
    return all('SELECT * FROM rcm_payer_plans')
      .filter((pl) => Number(pl.clinic_id) === Number(clinicId) && (!payerId || Number(pl.payer_id) === payerId))
      .map((pl) => ({ ...pl, requirements: safeJsonParse(pl.requirements_json, {}) }));
  }

  function createPlan(u, b) {
    const clinicId = resolveClinicId(u);
    const payer = findRowByIdOrUuid('rcm_payers', b && b.payer_id, clinicId);
    if (!payer) bad(404, 'Payer not found in your clinic.');
    const name = String((b && b.name) || '').trim();
    if (!name) bad(400, 'Plan name is required.');
    const ts = nowIso();
    const idUuid = newUuid();
    const r = run(
      'INSERT INTO rcm_payer_plans(uuid,clinic_id,payer_id,name,product,network_type,effective_from,effective_to,requirements_json,status,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
      idUuid, clinicId, payer.id, name, String(b.product || 'PPO').trim(), String(b.network_type || 'in_network').trim(),
      String(b.effective_from || todayIso()).slice(0, 10), String(b.effective_to || '').slice(0, 10),
      JSON.stringify(b.requirements || {}), 'active', ts
    );
    const id = Number(r.lastInsertRowid);
    logAudit(u, { entity_type: 'rcm_payer_plan', entity_id: id, action: 'RCM_CREATE_PLAN', details: `Created plan "${name}" under ${payer.name}` });
    return { id, uuid: idUuid, payer_id: payer.id, name };
  }

  function listContracts(u, q = {}) {
    const clinicId = resolveClinicId(u);
    seedDemoRcmIfNeeded(clinicId);
    const payerId = q.payer_id ? Number(q.payer_id) : 0;
    const payersById = Object.fromEntries(all('SELECT * FROM rcm_payers').filter((p) => Number(p.clinic_id) === Number(clinicId)).map((p) => [Number(p.id), p]));
    return all('SELECT * FROM rcm_payer_contracts')
      .filter((c) => Number(c.clinic_id) === Number(clinicId) && (!payerId || Number(c.payer_id) === payerId))
      .map((c) => ({ ...c, payer_name: (payersById[Number(c.payer_id)] && payersById[Number(c.payer_id)].name) || 'Payer' }));
  }

  function createContract(u, b) {
    const clinicId = resolveClinicId(u);
    const payer = findRowByIdOrUuid('rcm_payers', b && b.payer_id, clinicId);
    if (!payer) bad(404, 'Payer not found in your clinic.');
    const plan = b && b.plan_id ? findRowByIdOrUuid('rcm_payer_plans', b.plan_id, clinicId) : null;
    const ts = nowIso();
    const idUuid = newUuid();
    const ref = String((b && b.contract_reference) || `CTR-${payer.id}-${Date.now().toString(36).toUpperCase()}`).trim();
    const r = run(
      'INSERT INTO rcm_payer_contracts(uuid,clinic_id,payer_id,plan_id,contract_reference,effective_from,effective_to,timely_filing_days,billing_npi,tax_id_ref,status,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',
      idUuid, clinicId, payer.id, plan ? plan.id : null, ref,
      String(b.effective_from || todayIso()).slice(0, 10), String(b.effective_to || '').slice(0, 10),
      Math.max(30, Number(b.timely_filing_days) || Number(payer.timely_filing_days) || 180),
      String(b.billing_npi || '1234567893').trim(), String(b.tax_id_ref || '94-3829104').trim(), 'active', ts
    );
    const id = Number(r.lastInsertRowid);
    logAudit(u, { entity_type: 'rcm_payer_contract', entity_id: id, action: 'RCM_CREATE_CONTRACT', details: `Created contract ${ref} with ${payer.name}` });
    return { id, uuid: idUuid, payer_id: payer.id, plan_id: plan ? plan.id : null, contract_reference: ref };
  }

  function listFeeSchedules(u, q = {}) {
    const clinicId = resolveClinicId(u);
    seedDemoRcmIfNeeded(clinicId);
    const contractId = q.contract_id ? Number(q.contract_id) : 0;
    const payerId = q.payer_id ? Number(q.payer_id) : 0;
    const payersById = Object.fromEntries(all('SELECT * FROM rcm_payers').filter((p) => Number(p.clinic_id) === Number(clinicId)).map((p) => [Number(p.id), p]));
    return all('SELECT * FROM rcm_fee_schedules')
      .filter((f) => Number(f.clinic_id) === Number(clinicId) && (!contractId || Number(f.contract_id) === contractId) && (!payerId || Number(f.payer_id) === payerId))
      .map((f) => ({ ...f, payer_name: (payersById[Number(f.payer_id)] && payersById[Number(f.payer_id)].name) || 'Payer' }));
  }

  function createFeeSchedule(u, b) {
    const clinicId = resolveClinicId(u);
    const contract = findRowByIdOrUuid('rcm_payer_contracts', b && b.contract_id, clinicId);
    if (!contract) bad(404, 'Payer contract not found in your clinic.');
    const cpt = String((b && b.cpt_code) || '').trim();
    if (!cpt) bad(400, 'CPT code is required.');
    const rate = roundMoney(b && b.rate);
    if (rate <= 0) bad(400, 'Contracted fee schedule rate must be greater than $0.00.');
    const mod = String((b && b.modifier) || '').trim().toUpperCase();
    const provType = String((b && b.provider_type) || 'RBT').trim().toUpperCase();
    const pos = String((b && b.place_of_service) || '*').trim();
    const effFrom = String((b && b.effective_from) || contract.effective_from || todayIso()).slice(0, 10);
    const effTo = String((b && b.effective_to) || '').slice(0, 10);

    // Enforce Database Constraint (Section 4): No overlapping active fee schedules for identical dimensions
    const overlap = all('SELECT * FROM rcm_fee_schedules').find((f) => {
      if (Number(f.clinic_id) !== Number(clinicId) || String(f.status || 'active') !== 'active') return false;
      if (Number(f.contract_id) !== Number(contract.id)) return false;
      if (String(f.cpt_code) !== cpt || String(f.modifier || '').toUpperCase() !== mod) return false;
      if (String(f.provider_type || '').toUpperCase() !== provType || String(f.place_of_service || '') !== pos) return false;
      const aEnd = effTo || '9999-12-31';
      const bStart = String(f.effective_from || '0000-01-01').slice(0, 10);
      const bEnd = String(f.effective_to || '9999-12-31').slice(0, 10);
      return effFrom <= bEnd && bStart <= aEnd;
    });
    if (overlap) {
      bad(409, `Overlapping active fee schedule exists (#${overlap.id}) for CPT ${cpt} (${provType}, POS ${pos}) during ${effFrom}..${effTo || 'open'}. Retire or end-date the prior schedule first.`);
    }

    const ts = nowIso();
    const idUuid = newUuid();
    const r = run(
      'INSERT INTO rcm_fee_schedules(uuid,clinic_id,contract_id,payer_id,plan_id,cpt_code,modifier,provider_type,place_of_service,rate,unit_type,unit_rule,effective_from,effective_to,status,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      idUuid, clinicId, contract.id, contract.payer_id, contract.plan_id || null,
      cpt, mod, provType, pos, rate, String(b.unit_type || '15_min'), String(b.unit_rule || 'cms_8_min'),
      effFrom, effTo, 'active', ts
    );
    const id = Number(r.lastInsertRowid);
    logAudit(u, { entity_type: 'rcm_fee_schedule', entity_id: id, action: 'RCM_CREATE_FEE_SCHEDULE', details: `Added fee schedule CPT ${cpt} (${provType}) at $${rate.toFixed(2)}` });
    return { id, uuid: idUuid, contract_id: contract.id, cpt_code: cpt, rate };
  }

  function listPayerRules(u, q = {}) {
    const clinicId = resolveClinicId(u);
    seedDemoRcmIfNeeded(clinicId);
    const payerId = q.payer_id ? Number(q.payer_id) : 0;
    const status = String(q.status || '').trim().toLowerCase();
    const payersById = Object.fromEntries(all('SELECT * FROM rcm_payers').filter((p) => Number(p.clinic_id) === Number(clinicId)).map((p) => [Number(p.id), p]));
    return all('SELECT * FROM rcm_payer_rules')
      .filter((r) => Number(r.clinic_id) === Number(clinicId) && (!payerId || Number(r.payer_id) === payerId) && (!status || String(r.status).toLowerCase() === status))
      .map((r) => ({
        ...r,
        payer_name: (payersById[Number(r.payer_id)] && payersById[Number(r.payer_id)].name) || 'Payer',
        conditions: safeJsonParse(r.conditions_json, {})
      }));
  }

  function createPayerRule(u, b) {
    const clinicId = resolveClinicId(u);
    const payer = findRowByIdOrUuid('rcm_payers', b && b.payer_id, clinicId);
    if (!payer) bad(404, 'Payer not found in your clinic.');
    const category = String((b && b.category) || '').trim().toLowerCase();
    const validCats = new Set(['coverage', 'benefits', 'authorization', 'coding', 'provider', 'location', 'documentation', 'units', 'pricing', 'filing', 'cob', 'duplicate']);
    if (!validCats.has(category)) bad(400, `Invalid rule category "${category}".`);
    const serviceCode = String((b && b.service_code) || '*').trim();
    const existingVersions = all('SELECT * FROM rcm_payer_rules').filter((r) => Number(r.clinic_id) === Number(clinicId) && Number(r.payer_id) === Number(payer.id) && r.category === category && r.service_code === serviceCode);
    const nextVersion = existingVersions.reduce((m, r) => Math.max(m, Number(r.version) || 0), 0) + 1;
    const ts = nowIso();
    const idUuid = newUuid();
    // Section 5: New rules start as 'draft' and require source_reference + approval before affecting production claims
    const r = run(
      'INSERT INTO rcm_payer_rules(uuid,clinic_id,payer_id,plan_id,contract_id,category,service_code,conditions_json,action,severity,hard_restriction,effective_from,effective_to,version,status,source_reference,test_evidence,approved_by,approved_at,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      idUuid, clinicId, payer.id, b.plan_id ? Number(b.plan_id) : null, b.contract_id ? Number(b.contract_id) : null,
      category, serviceCode, JSON.stringify((b && b.conditions) || {}), String(b.action || `validate_${category}`),
      String(b.severity || 'blocking'), b.hard_restriction === false ? 0 : 1,
      String(b.effective_from || todayIso()).slice(0, 10), String(b.effective_to || '').slice(0, 10),
      nextVersion, 'draft', String(b.source_reference || '').trim(), String(b.test_evidence || '').trim(), '', '', ts
    );
    const id = Number(r.lastInsertRowid);
    logAudit(u, { entity_type: 'rcm_payer_rule', entity_id: id, action: 'RCM_CREATE_RULE_DRAFT', details: `Created draft rule v${nextVersion} (${category}/${serviceCode}) for ${payer.name}` });
    return { id, uuid: idUuid, version: nextVersion, status: 'draft', category, service_code: serviceCode };
  }

  function approvePayerRule(u, idOrUuid, b = {}) {
    const clinicId = resolveClinicId(u);
    const rule = findRowByIdOrUuid('rcm_payer_rules', idOrUuid, clinicId);
    if (!rule) bad(404, 'Payer rule not found in your clinic.');
    const srcRef = String(b.source_reference || rule.source_reference || '').trim();
    if (!srcRef) bad(400, 'Authoritative source_reference (payer companion guide or contract clause) is required before approving a production rule.');
    const ts = nowIso();
    const testEvidence = String(b.test_evidence || rule.test_evidence || 'Verified in RCM sandbox').trim();
    run(
      'UPDATE rcm_payer_rules SET status=?, source_reference=?, test_evidence=?, approved_by=?, approved_at=? WHERE id=?',
      'approved', srcRef, testEvidence, u.name, ts, rule.id
    );
    logAudit(u, { entity_type: 'rcm_payer_rule', entity_id: rule.id, action: 'RCM_APPROVE_RULE', details: `Approved rule v${rule.version} (${rule.category}/${rule.service_code}) with source "${srcRef}"` });
    return { id: rule.id, uuid: rule.uuid, status: 'approved', approved_by: u.name, approved_at: ts, source_reference: srcRef };
  }

  // ==================== PATIENT INSURANCE & 270/271 ELIGIBILITY ====================
  function listPatientInsurance(u, q = {}) {
    const clinicId = resolveClinicId(u);
    seedDemoRcmIfNeeded(clinicId);
    const clientId = q.client_id ? Number(q.client_id) : 0;
    const clientsById = Object.fromEntries(all('SELECT id,name,clinic_id FROM clients').filter((c) => Number(c.clinic_id || 1) === Number(clinicId)).map((c) => [Number(c.id), c]));
    const payersById = Object.fromEntries(all('SELECT id,name,payer_type,clinic_id FROM rcm_payers').filter((p) => Number(p.clinic_id) === Number(clinicId)).map((p) => [Number(p.id), p]));
    const plansById = Object.fromEntries(all('SELECT id,name,product,clinic_id FROM rcm_payer_plans').filter((p) => Number(p.clinic_id) === Number(clinicId)).map((p) => [Number(p.id), p]));

    return all('SELECT * FROM rcm_patient_insurance')
      .filter((pi) => Number(pi.clinic_id) === Number(clinicId) && (!clientId || Number(pi.client_id) === clientId))
      .sort((a, b) => Number(a.client_id) - Number(b.client_id) || Number(a.cob_order) - Number(b.cob_order))
      .map((pi) => ({
        id: pi.id,
        uuid: pi.uuid,
        clinic_id: pi.clinic_id,
        client_id: pi.client_id,
        client_name: (clientsById[Number(pi.client_id)] && clientsById[Number(pi.client_id)].name) || `Client #${pi.client_id}`,
        payer_id: pi.payer_id,
        payer_name: (payersById[Number(pi.payer_id)] && payersById[Number(pi.payer_id)].name) || 'Payer',
        plan_id: pi.plan_id,
        plan_name: (plansById[Number(pi.plan_id)] && plansById[Number(pi.plan_id)].name) || '',
        member_id_masked: maskIdentifier(pi.member_id_last4),
        group_number: pi.group_number,
        subscriber_name: pi.subscriber_name,
        subscriber_relation: pi.subscriber_relation,
        cob_order: Number(pi.cob_order) || 1,
        effective_from: pi.effective_from,
        effective_to: pi.effective_to,
        verification_status: pi.verification_status,
        aba_benefit_verified: Boolean(Number(pi.aba_benefit_verified)),
        last_verified_at: pi.last_verified_at,
        status: pi.status
      }));
  }

  function createPatientInsurance(u, b) {
    const clinicId = resolveClinicId(u);
    const client = all('SELECT * FROM clients').find((c) => Number(c.id) === Number(b && b.client_id) && Number(c.clinic_id || 1) === Number(clinicId));
    if (!client) bad(404, 'Client not found in your clinic.');
    const payer = findRowByIdOrUuid('rcm_payers', b && b.payer_id, clinicId);
    if (!payer) bad(404, 'Payer not found in your clinic.');
    const plan = b && b.plan_id ? findRowByIdOrUuid('rcm_payer_plans', b.plan_id, clinicId) : null;
    const memberPlain = String((b && b.member_id) || '').trim();
    if (!memberPlain) bad(400, 'Insurance Member ID is required.');
    const ts = nowIso();
    const idUuid = newUuid();
    const r = run(
      'INSERT INTO rcm_patient_insurance(uuid,clinic_id,client_id,payer_id,plan_id,encrypted_member_id,member_id_last4,group_number,subscriber_name,subscriber_dob,subscriber_relation,cob_order,effective_from,effective_to,verification_status,aba_benefit_verified,last_verified_at,status,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      idUuid, clinicId, client.id, payer.id, plan ? plan.id : null,
      encryptIdentifier(memberPlain, encSecret), memberPlain.slice(-4),
      String(b.group_number || '').trim(), String(b.subscriber_name || client.guardian || client.name).trim(),
      String(b.subscriber_dob || '').slice(0, 10), String(b.subscriber_relation || 'child').trim(),
      Math.max(1, Number(b.cob_order) || 1), String(b.effective_from || todayIso()).slice(0, 10),
      String(b.effective_to || '').slice(0, 10), b.aba_benefit_verified ? 'verified' : 'unverified',
      b.aba_benefit_verified ? 1 : 0, b.aba_benefit_verified ? ts : '', String(b.status || 'active'), ts
    );
    const id = Number(r.lastInsertRowid);
    logAudit(u, { entity_type: 'rcm_patient_insurance', entity_id: id, action: 'RCM_CREATE_INSURANCE', details: `Added COB #${Number(b.cob_order) || 1} policy (${payer.name}) for ${client.name}`, phi_access: 1 });
    return { id, uuid: idUuid, client_id: client.id, payer_id: payer.id, member_id_masked: maskIdentifier(memberPlain.slice(-4)), cob_order: Number(b.cob_order) || 1 };
  }

  function runEligibility(u, b) {
    const clinicId = resolveClinicId(u);
    seedDemoRcmIfNeeded(clinicId);
    const client = all('SELECT * FROM clients').find((c) => Number(c.id) === Number(b && b.client_id) && Number(c.clinic_id || 1) === Number(clinicId));
    if (!client) bad(404, 'Client not found in your clinic.');
    const piList = all('SELECT * FROM rcm_patient_insurance').filter((x) => Number(x.clinic_id) === Number(clinicId) && Number(x.client_id) === Number(client.id) && x.status === 'active');
    const pi = (b && b.patient_insurance_id)
      ? findRowByIdOrUuid('rcm_patient_insurance', b.patient_insurance_id, clinicId)
      : piList.sort((a, b2) => Number(a.cob_order) - Number(b2.cob_order))[0];
    if (!pi) bad(400, 'No active patient insurance record found to verify.');
    const payer = findRowByIdOrUuid('rcm_payers', pi.payer_id, clinicId);
    if (!payer) bad(404, 'Payer record not found.');
    const clinic = get('SELECT * FROM clinics WHERE id=?', clinicId) || { name: 'Effective Behavioral Approach Clinic' };
    const dos = String((b && b.service_date) || todayIso()).slice(0, 10);
    const adapterId = String((b && b.adapter) || 'office_ally_sandbox');

    const res = clearinghouse.runEligibilityCheck({
      adapterId,
      organization: { name: clinic.name, billing_npi: '1234567893' },
      patient: client,
      patientInsurance: { ...pi, decrypted_member_id: decryptIdentifier(pi.encrypted_member_id, encSecret) },
      payer,
      serviceDate: dos
    });
    const ts = nowIso();
    const idUuid = newUuid();
    const r = run(
      'INSERT INTO rcm_eligibility_checks(uuid,clinic_id,client_id,patient_insurance_id,payer_id,adapter,service_date,coverage_status,aba_benefit_detected,copay_amount,deductible_remaining,coinsurance_pct,warnings_json,request_270_raw,response_271_raw,normalized_json,checked_by,checked_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      idUuid, clinicId, client.id, pi.id, payer.id, res.adapter, dos,
      res.normalized.coverage_status, res.normalized.aba_benefit_detected ? 1 : 0,
      res.normalized.copay_amount, res.normalized.deductible_remaining, res.normalized.coinsurance_pct,
      JSON.stringify(res.normalized.warnings), res.request_270_raw, res.response_271_raw,
      JSON.stringify(res.normalized), u.name, ts
    );
    const id = Number(r.lastInsertRowid);
    // Update verification timestamp on insurance record, while preserving ABA benefit distinction
    run('UPDATE rcm_patient_insurance SET verification_status=?, last_verified_at=? WHERE id=?', res.normalized.coverage_status === 'active' ? 'verified' : 'inactive', ts, pi.id);
    emitDomainEvent(clinicId, 'eligibility.response_received', 'eligibility_check', idUuid, {
      client_id: client.id,
      payer_id: payer.id,
      coverage_status: res.normalized.coverage_status,
      aba_benefit_detected: res.normalized.aba_benefit_detected
    });
    logAudit(u, { entity_type: 'rcm_eligibility_check', entity_id: id, action: 'RCM_ELIGIBILITY_CHECK', details: `Ran 270/271 via ${res.vendor} for ${client.name}: ${res.normalized.coverage_status}`, phi_access: 1 });
    return {
      id,
      uuid: idUuid,
      client_id: client.id,
      client_name: client.name,
      payer_name: payer.name,
      adapter: res.adapter,
      service_date: dos,
      ...res.normalized,
      request_270_raw: res.request_270_raw,
      response_271_raw: res.response_271_raw,
      checked_at: ts
    };
  }

  // ==================== AUTHORIZATIONS & TRANSACTIONAL UNIT LEDGER ====================
  function hydrateAuthorization(auth, clinicId) {
    const lines = all('SELECT * FROM rcm_authorization_lines').filter((l) => Number(l.clinic_id) === Number(clinicId) && Number(l.authorization_id) === Number(auth.id));
    const ledger = all('SELECT * FROM rcm_authorization_ledger')
      .filter((e) => Number(e.clinic_id) === Number(clinicId) && Number(e.authorization_id) === Number(auth.id))
      .sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')));
    const client = get('SELECT id,name FROM clients WHERE id=?', auth.client_id);
    const payer = all('SELECT id,name FROM rcm_payers').find((p) => Number(p.id) === Number(auth.payer_id));
    const hydratedLines = lines.map((l) => {
      const bal = computeAuthLineBalance(l, clinicId);
      let unitsWarn = 'ok';
      if (bal.available_units <= 0) unitsWarn = 'exhausted';
      else if (bal.utilization_pct >= 80 || bal.available_units <= 16) unitsWarn = 'low_units';
      return { ...l, ...bal, units_warning: unitsWarn };
    });
    const totals = hydratedLines.reduce((acc, l) => {
      acc.approved_units = roundUnits(acc.approved_units + l.approved_units);
      acc.reserved_units = roundUnits(acc.reserved_units + l.reserved_units);
      acc.consumed_units = roundUnits(acc.consumed_units + l.consumed_units);
      acc.available_units = roundUnits(acc.available_units + l.available_units);
      return acc;
    }, { approved_units: 0, reserved_units: 0, consumed_units: 0, available_units: 0 });
    let daysToExpiry = null;
    let expiryWarning = 'ok';
    if (auth.effective_to) {
      const tMs = new Date(`${todayIso()}T00:00:00Z`).getTime();
      const eMs = new Date(`${String(auth.effective_to).slice(0, 10)}T00:00:00Z`).getTime();
      if (Number.isFinite(tMs) && Number.isFinite(eMs)) {
        daysToExpiry = Math.floor((eMs - tMs) / 86400000);
        if (daysToExpiry < 0) expiryWarning = 'expired';
        else if (daysToExpiry <= 30) expiryWarning = 'expiring_soon';
      }
    }
    const unitsWarning = hydratedLines.some((l) => l.units_warning === 'exhausted')
      ? 'exhausted'
      : (hydratedLines.some((l) => l.units_warning === 'low_units') ? 'low_units' : 'ok');
    const warningMessages = [];
    if (expiryWarning === 'expired') warningMessages.push(`Expired ${Math.abs(daysToExpiry)} day(s) ago (${auth.effective_to})`);
    else if (expiryWarning === 'expiring_soon') warningMessages.push(`Expires in ${daysToExpiry} day(s) (${auth.effective_to})`);
    hydratedLines.forEach((l) => {
      if (l.units_warning === 'exhausted') warningMessages.push(`CPT ${l.cpt_code}: 0 units remaining`);
      else if (l.units_warning === 'low_units') warningMessages.push(`CPT ${l.cpt_code}: only ${l.available_units} units left (${l.utilization_pct}% used)`);
    });
    return {
      ...auth,
      client_name: (client && client.name) || `Client #${auth.client_id}`,
      payer_name: (payer && payer.name) || 'Payer',
      lines: hydratedLines,
      totals,
      days_to_expiry: daysToExpiry,
      expiry_warning: expiryWarning,
      units_warning: unitsWarning,
      has_warning: expiryWarning !== 'ok' || unitsWarning !== 'ok',
      warning_messages: warningMessages,
      ledger: ledger.slice(0, 30)
    };
  }

  function listAuthorizations(u, q = {}) {
    const clinicId = resolveClinicId(u);
    seedDemoRcmIfNeeded(clinicId);
    const clientId = q.client_id ? Number(q.client_id) : 0;
    return all('SELECT * FROM rcm_authorizations')
      .filter((a) => Number(a.clinic_id) === Number(clinicId) && (!clientId || Number(a.client_id) === clientId))
      .map((a) => hydrateAuthorization(a, clinicId));
  }

  function createAuthorization(u, b) {
    const clinicId = resolveClinicId(u);
    const client = all('SELECT * FROM clients').find((c) => Number(c.id) === Number(b && b.client_id) && Number(c.clinic_id || 1) === Number(clinicId));
    if (!client) bad(404, 'Client not found in your clinic.');
    const payer = findRowByIdOrUuid('rcm_payers', b && b.payer_id, clinicId);
    if (!payer) bad(404, 'Payer not found in your clinic.');
    const authNum = String((b && b.auth_number) || '').trim();
    if (!authNum) bad(400, 'Authorization number is required.');
    const linesInput = Array.isArray(b && b.lines) && b.lines.length ? b.lines : (b && b.cpt_code ? [{ cpt_code: b.cpt_code, approved_units: b.approved_units }] : []);
    if (!linesInput.length) bad(400, 'At least one authorized CPT service line is required.');
    const ts = nowIso();
    const idUuid = newUuid();
    const r = run(
      'INSERT INTO rcm_authorizations(uuid,clinic_id,client_id,payer_id,plan_id,auth_number,effective_from,effective_to,diagnosis_code,status,source_document,notes,created_by,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      idUuid, clinicId, client.id, payer.id, b.plan_id ? Number(b.plan_id) : null, authNum,
      String(b.effective_from || todayIso()).slice(0, 10), String(b.effective_to || addDaysIso(todayIso(), 180)).slice(0, 10),
      String(b.diagnosis_code || 'F84.0').trim(), 'active', String(b.source_document || '').trim(),
      String(b.notes || '').trim(), u.name, ts
    );
    const authId = Number(r.lastInsertRowid);
    linesInput.forEach((ln) => {
      const units = roundUnits(ln.approved_units);
      if (units <= 0) bad(400, `Approved units for CPT ${ln.cpt_code} must be > 0.`);
      run(
        'INSERT INTO rcm_authorization_lines(uuid,clinic_id,authorization_id,cpt_code,modifier,approved_units,unit_type,provider_restriction,location_restriction,status) VALUES(?,?,?,?,?,?,?,?,?,?)',
        newUuid(), clinicId, authId, String(ln.cpt_code || '97153').trim(), String(ln.modifier || '').trim().toUpperCase(),
        units, String(ln.unit_type || '15_min'), String(ln.provider_restriction || '').trim(), String(ln.location_restriction || '').trim(), 'active'
      );
    });
    logAudit(u, { entity_type: 'rcm_authorization', entity_id: authId, action: 'RCM_CREATE_AUTH', details: `Created authorization ${authNum} for ${client.name} (${linesInput.length} CPT line(s))`, phi_access: 1 });
    return hydrateAuthorization(get('SELECT * FROM rcm_authorizations WHERE id=?', authId), clinicId);
  }

  function getAuthorizationBalance(u, idOrUuid) {
    const clinicId = resolveClinicId(u);
    const auth = findRowByIdOrUuid('rcm_authorizations', idOrUuid, clinicId);
    if (!auth) bad(404, 'Authorization not found in your clinic.');
    return hydrateAuthorization(auth, clinicId);
  }

  // ==================== SESSION-TO-CLAIM & BILLING VALIDATION ====================
  function resolveBillingContext({ clinicId, clientId, serviceDate, cptCode, modifiers = [], renderingProviderId, authorizationId, patientInsuranceId, durationMinutes, placeOfService, diagnosisCode, clinicalSession, sourceMode, currentBillingLineId = null }) {
    const allInsurances = all('SELECT * FROM rcm_patient_insurance').filter((pi) => Number(pi.clinic_id) === Number(clinicId) && Number(pi.client_id) === Number(clientId));
    const patientInsurance = patientInsuranceId
      ? allInsurances.find((pi) => Number(pi.id) === Number(patientInsuranceId) || String(pi.uuid) === String(patientInsuranceId))
      : allInsurances.filter((pi) => pi.status === 'active').sort((a, b) => Number(a.cob_order) - Number(b.cob_order))[0] || null;
    const payer = patientInsurance ? all('SELECT * FROM rcm_payers').find((p) => Number(p.id) === Number(patientInsurance.payer_id) && Number(p.clinic_id) === Number(clinicId)) : null;
    const plan = patientInsurance && patientInsurance.plan_id
      ? all('SELECT * FROM rcm_payer_plans').find((pl) => Number(pl.id) === Number(patientInsurance.plan_id) && Number(pl.clinic_id) === Number(clinicId))
      : (payer ? all('SELECT * FROM rcm_payer_plans').find((pl) => Number(pl.payer_id) === Number(payer.id) && Number(pl.clinic_id) === Number(clinicId)) : null);
    const contracts = payer ? all('SELECT * FROM rcm_payer_contracts').filter((ct) => Number(ct.clinic_id) === Number(clinicId) && Number(ct.payer_id) === Number(payer.id) && ct.status === 'active') : [];
    const contract = contracts.find((ct) => (!ct.plan_id || (plan && Number(ct.plan_id) === Number(plan.id))) && isDateInRange(serviceDate, ct.effective_from, ct.effective_to)) || contracts[0] || null;
    const feeSchedules = all('SELECT * FROM rcm_fee_schedules').filter((f) => Number(f.clinic_id) === Number(clinicId));
    const payerRules = all('SELECT * FROM rcm_payer_rules').filter((r) => Number(r.clinic_id) === Number(clinicId));

    const clientAuths = all('SELECT * FROM rcm_authorizations').filter((a) => Number(a.clinic_id) === Number(clinicId) && Number(a.client_id) === Number(clientId));
    let authorization = authorizationId
      ? clientAuths.find((a) => Number(a.id) === Number(authorizationId) || String(a.uuid) === String(authorizationId))
      : clientAuths.find((a) => a.status === 'active' && (!payer || Number(a.payer_id) === Number(payer.id)) && isDateInRange(serviceDate, a.effective_from, a.effective_to)) || clientAuths[0] || null;
    const authLines = authorization ? all('SELECT * FROM rcm_authorization_lines').filter((l) => Number(l.clinic_id) === Number(clinicId) && Number(l.authorization_id) === Number(authorization.id)) : [];
    const authorizationLine = authLines.find((l) => String(l.cpt_code) === String(cptCode)) || null;
    const authorizationBalance = authorizationLine ? computeAuthLineBalance(authorizationLine, clinicId) : null;

    const renderingProvider = renderingProviderId ? get('SELECT id,name,email,role,clinic_id FROM users WHERE id=?', Number(renderingProviderId)) : null;
    const renderingProviderProfile = renderingProvider ? get('SELECT * FROM staff_profiles WHERE user_id=?', Number(renderingProvider.id)) : null;
    const supervisingProvider = (renderingProviderProfile && renderingProviderProfile.supervising_bcba_id)
      ? get('SELECT id,name,role FROM users WHERE id=?', Number(renderingProviderProfile.supervising_bcba_id))
      : null;

    const existingBillingLines = all('SELECT * FROM rcm_billing_lines').filter((bl) => Number(bl.clinic_id) === Number(clinicId) && Number(bl.client_id) === Number(clientId));

    const evalRes = evaluateBillingLine({
      serviceDate,
      durationMinutes,
      cptCode,
      modifiers,
      diagnosisCode: diagnosisCode || (authorization && authorization.diagnosis_code) || 'F84.0',
      placeOfService,
      todayIso: todayIso(),
      patientInsurance,
      allPatientInsurances: allInsurances,
      payer,
      plan,
      contract,
      feeSchedules,
      payerRules,
      authorization,
      authorizationLine,
      authorizationBalance,
      renderingProvider,
      renderingProviderProfile,
      supervisingProvider,
      clinicalSession,
      existingBillingLines,
      currentBillingLineId,
      sourceMode
    });

    return {
      patientInsurance,
      payer,
      plan,
      contract,
      authorization,
      authorizationLine,
      authorizationBalance,
      renderingProvider,
      supervisingProvider,
      evalRes
    };
  }

  function validateBillingPayload(u, b) {
    const clinicId = resolveClinicId(u);
    seedDemoRcmIfNeeded(clinicId);
    const client = all('SELECT * FROM clients').find((c) => Number(c.id) === Number(b && b.client_id) && Number(c.clinic_id || 1) === Number(clinicId));
    if (!client) bad(404, 'Client not found in your clinic.');
    const session = b && b.session_id ? get('SELECT * FROM sessions WHERE id=?', Number(b.session_id)) : null;
    const service = (Array.isArray(b && b.services) && b.services[0]) ? b.services[0] : (b || {});
    const serviceDate = String(b.service_date || (session && session.start ? session.start.slice(0, 10) : todayIso())).slice(0, 10);
    const durationMinutes = Number(service.duration_minutes || b.duration_minutes || (session ? (Number(session.units || 0) * 15) : 0));
    const cptCode = String(service.cpt_code || b.cpt_code || '97153').trim();
    const pos = String(service.place_of_service || b.place_of_service || '11').trim();
    const mods = Array.isArray(service.modifiers) ? service.modifiers : (Array.isArray(b.modifiers) ? b.modifiers : []);
    const renderingProviderId = Number(b.rendering_provider_id || (session && session.user_id) || 0);

    const ctxRes = resolveBillingContext({
      clinicId,
      clientId: client.id,
      serviceDate,
      cptCode,
      modifiers: mods,
      renderingProviderId,
      authorizationId: service.authorization_id || b.authorization_id,
      patientInsuranceId: b.patient_insurance_id,
      durationMinutes,
      placeOfService: pos,
      diagnosisCode: service.diagnosis_code || b.diagnosis_code || 'F84.0',
      clinicalSession: session,
      sourceMode: session ? 'integrated_session' : 'standalone'
    });
    return {
      client_id: client.id,
      payer_name: ctxRes.payer ? ctxRes.payer.name : null,
      contract_reference: ctxRes.contract ? ctxRes.contract.contract_reference : null,
      authorization_number: ctxRes.authorization ? ctxRes.authorization.auth_number : null,
      ...ctxRes.evalRes
    };
  }

  function billSession(u, sessionIdParam, b = {}) {
    const clinicId = resolveClinicId(u);
    seedDemoRcmIfNeeded(clinicId);
    const isStandalone = String(sessionIdParam || '').toLowerCase() === 'standalone' || String(b.source_mode || '') === 'standalone';
    let session = null;
    let client = null;

    if (!isStandalone) {
      session = get('SELECT * FROM sessions WHERE id=?', Number(sessionIdParam));
      if (!session) bad(404, 'Clinical session not found.');
      client = all('SELECT * FROM clients').find((c) => Number(c.id) === Number(session.client_id) && Number(c.clinic_id || 1) === Number(clinicId));
      if (!client) bad(403, 'Session belongs to another clinic.');
    } else {
      client = all('SELECT * FROM clients').find((c) => Number(c.id) === Number(b.client_id) && Number(c.clinic_id || 1) === Number(clinicId));
      if (!client) bad(404, 'Client not found in your clinic.');
    }

    const appt = session && session.appointment_id ? get('SELECT * FROM appointments WHERE id=?', Number(session.appointment_id)) : null;
    const providerId = Number(b.rendering_provider_id || (session && session.user_id) || 0);
    const providerUser = providerId ? get('SELECT id,name,role FROM users WHERE id=?', providerId) : null;
    const defaultCpt = (providerUser && providerUser.role === 'BCBA') ? '97155' : '97153';
    const defaultPos = SETTING_TO_POS[String((appt && appt.setting) || b.setting || 'Clinic').toLowerCase()] || '11';

    let computedDurMin = Number(b.duration_minutes) || 0;
    if (!computedDurMin && session) {
      if (session.start && session.end) {
        const ms = new Date(session.end).getTime() - new Date(session.start).getTime();
        const pauseSec = (Number(session.total_break_sec) || 0) + (Number(session.total_pause_sec) || 0);
        if (Number.isFinite(ms) && ms > 0) computedDurMin = Math.max(0, Math.round((ms / 1000 - pauseSec) / 60));
      }
      if (!computedDurMin && Number(session.units) > 0) computedDurMin = Number(session.units) * 15;
    }

    const servicesInput = Array.isArray(b.services) && b.services.length
      ? b.services
      : [{
          cpt_code: b.cpt_code || defaultCpt,
          duration_minutes: computedDurMin,
          authorization_id: b.authorization_id || null,
          place_of_service: b.place_of_service || defaultPos,
          modifiers: Array.isArray(b.modifiers) ? b.modifiers : [],
          diagnosis_code: b.diagnosis_code || 'F84.0'
        }];

    const serviceDate = String(b.service_date || (session && session.start ? session.start.slice(0, 10) : todayIso())).slice(0, 10);
    const results = [];

    servicesInput.forEach((svc) => {
      const cptCode = String(svc.cpt_code || defaultCpt).trim();
      const durMin = Math.max(0, Number(svc.duration_minutes || computedDurMin) || 0);
      const pos = String(svc.place_of_service || defaultPos).trim();
      const mods = Array.isArray(svc.modifiers) ? svc.modifiers.map((m) => String(m).trim().toUpperCase()).filter(Boolean) : [];
      const diag = String(svc.diagnosis_code || 'F84.0').trim();

      const ctxRes = resolveBillingContext({
        clinicId,
        clientId: client.id,
        serviceDate,
        cptCode,
        modifiers: mods,
        renderingProviderId: providerId,
        authorizationId: svc.authorization_id || b.authorization_id,
        patientInsuranceId: b.patient_insurance_id,
        durationMinutes: durMin,
        placeOfService: pos,
        diagnosisCode: diag,
        clinicalSession: session,
        sourceMode: isStandalone ? 'standalone' : 'integrated_session'
      });

      const ev = ctxRes.evalRes;
      const ts = nowIso();
      const blUuid = newUuid();
      const cbp = pp.getOrDefaultClientBillingProfile(client, clinicId);
      const requestedType = String(b.billing_type || (cbp.billing_responsibility === 'private_pay' ? 'private_pay' : 'insurance'));
      const isPrivatePay = requestedType === 'private_pay';
      let calcUnits = ev.calculated_units;
      let rateVal = ev.contracted_rate;
      let chargeVal = ev.charge_amount;
      let eligible = ev.claim_eligible;
      let valStatus = ev.validation_status;
      let finalHolds = ev.holds.slice();
      if (isPrivatePay) {
        calcUnits = calculateBillableUnits(durMin, '15_min', 'cms_8_min');
        rateVal = roundMoney((cbp.private_pay_cpt_rates && cbp.private_pay_cpt_rates[cptCode]) || cbp.private_pay_rate || 22);
        chargeVal = roundMoney(calcUnits * rateVal);
        finalHolds = [];
        if (session && !session.end) {
          finalHolds.push({ category: 'documentation', reason_code: 'SESSION_IN_PROGRESS', message: 'Clinical session has not ended yet.', severity: 'blocking', hard_restriction: 1 });
        }
        if (session && String(session.note_status || '') !== 'signed') {
          finalHolds.push({ category: 'documentation', reason_code: 'NOTE_SIGNATURE_REQUIRED', message: `Clinical session note status is "${session.note_status || 'none'}". BCBA co-signature is required before invoicing.`, severity: 'blocking', hard_restriction: 1 });
        }
        if (calcUnits <= 0) {
          finalHolds.push({ category: 'units', reason_code: 'ZERO_BILLABLE_UNITS', message: 'Session duration yields 0 billable units.', severity: 'blocking', hard_restriction: 1 });
        }
        eligible = finalHolds.filter((h) => h.severity === 'blocking').length === 0;
        valStatus = eligible ? 'validated' : 'on_hold';
      }
      const status = eligible ? 'ready' : 'on_hold';
      const reviewStatus = eligible
        ? 'ready'
        : (finalHolds.some((h) => h.reason_code === 'NOTE_SIGNATURE_REQUIRED' || h.reason_code === 'SESSION_IN_PROGRESS') ? 'draft' : 'needs_correction');
      const ins = run(
        `INSERT INTO rcm_billing_lines(
          uuid,clinic_id,session_id,appointment_id,client_id,rendering_provider_id,supervising_provider_id,
          payer_id,plan_id,contract_id,patient_insurance_id,authorization_id,authorization_line_id,
          billing_type,review_status,invoice_id,override_reason,override_by,override_at,
          service_date,start_time,end_time,duration_minutes,cpt_code,modifiers_json,diagnosis_code,place_of_service,
          calculated_units,unit_type,unit_rule_applied,contracted_rate,charge_amount,
          fee_schedule_id,fee_schedule_snapshot_json,rule_version_snapshot_json,
          validation_status,claim_eligible,claim_id,source_mode,status,created_by,created_at,updated_at
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        blUuid, clinicId, session ? session.id : null, (session && session.appointment_id) ? Number(session.appointment_id) : null, client.id, providerId || null,
        ctxRes.supervisingProvider ? ctxRes.supervisingProvider.id : null,
        isPrivatePay ? null : (ctxRes.payer ? ctxRes.payer.id : null),
        isPrivatePay ? null : (ctxRes.plan ? ctxRes.plan.id : null),
        isPrivatePay ? null : (ctxRes.contract ? ctxRes.contract.id : null),
        isPrivatePay ? null : (ctxRes.patientInsurance ? ctxRes.patientInsurance.id : null),
        isPrivatePay ? null : (ctxRes.authorization ? ctxRes.authorization.id : null),
        isPrivatePay ? null : (ctxRes.authorizationLine ? ctxRes.authorizationLine.id : null),
        isPrivatePay ? 'private_pay' : 'insurance', reviewStatus, null, '', '', '',
        serviceDate, session && session.start ? String(session.start).slice(11, 16) : '', session && session.end ? String(session.end).slice(11, 16) : '',
        durMin, cptCode, JSON.stringify(mods), diag, pos,
        calcUnits, ev.unit_type, ev.unit_rule_applied, rateVal, chargeVal,
        isPrivatePay ? null : ev.fee_schedule_id,
        JSON.stringify(isPrivatePay ? { private_pay: true, rate: rateVal, cpt_code: cptCode } : ev.fee_schedule_snapshot),
        JSON.stringify(isPrivatePay ? [] : ev.rule_version_snapshot),
        valStatus, eligible ? 1 : 0, null, String(b._source_mode_override || (isStandalone ? 'standalone' : 'integrated_session')),
        status, u.name, ts, ts
      );
      const blId = Number(ins.lastInsertRowid);

      // Persist structured holds
      const createdHolds = [];
      finalHolds.forEach((h) => {
        const hUuid = newUuid();
        const hr = run(
          'INSERT INTO rcm_billing_holds(uuid,clinic_id,billing_line_id,claim_id,category,reason_code,message,severity,hard_restriction,assigned_user_id,assigned_user_name,status,resolution_note,resolved_by,resolved_at,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
          hUuid, clinicId, blId, null, h.category, h.reason_code, h.message, h.severity,
          h.hard_restriction ? 1 : 0, u.id, u.name, 'open', '', '', '', ts
        );
        createdHolds.push({ id: Number(hr.lastInsertRowid), uuid: hUuid, ...h, status: 'open' });
      });

      // Atomically reserve authorization units when insurance line is claim_eligible
      let ledgerEntry = null;
      if (!isPrivatePay && eligible && ctxRes.authorization && ctxRes.authorizationLine && calcUnits > 0) {
        ledgerEntry = recordAuthLedgerEvent(u, clinicId, {
          authorization_id: ctxRes.authorization.id,
          authorization_line_id: ctxRes.authorizationLine.id,
          billing_line_id: blId,
          event_type: 'reserve',
          units: calcUnits,
          reason: `Reserved for billing line #${blId} (${cptCode} on ${serviceDate})`
        });
      }

      results.push({
        billing_record_id: blId,
        billing_record_uuid: blUuid,
        session_id: session ? session.id : null,
        client_id: client.id,
        client_name: client.name,
        payer_name: isPrivatePay ? 'Private Pay (Self-Pay)' : (ctxRes.payer ? ctxRes.payer.name : null),
        billing_type: isPrivatePay ? 'private_pay' : 'insurance',
        review_status: reviewStatus,
        cpt_code: cptCode,
        service_date: serviceDate,
        validation_status: valStatus,
        claim_eligible: eligible,
        calculated_units: calcUnits,
        unit_rule_applied: ev.unit_rule_applied,
        contracted_rate: rateVal,
        charge_amount: chargeVal,
        fee_schedule_reference: isPrivatePay ? { private_pay: true, rate: rateVal } : ev.fee_schedule_snapshot,
        rule_version: isPrivatePay ? [] : ev.rule_version_snapshot,
        holds: createdHolds,
        authorization_reservation: ledgerEntry
      });
    });

    logAudit(u, {
      entity_type: 'rcm_billing_line',
      entity_id: results[0] ? results[0].billing_record_id : 0,
      action: 'RCM_BILL_SESSION',
      details: `Evaluated ${results.length} service line(s) for ${client.name} (${results.filter((x) => x.claim_eligible).length} claim-ready, ${results.filter((x) => !x.claim_eligible).length} held)`,
      phi_access: 1
    });

    return results.length === 1 ? results[0] : { results };
  }

  function listBillingHolds(u, q = {}) {
    const clinicId = resolveClinicId(u);
    seedDemoRcmIfNeeded(clinicId);
    const statusFilter = String(q.status || 'open').toLowerCase();
    const blById = Object.fromEntries(all('SELECT * FROM rcm_billing_lines').filter((b) => Number(b.clinic_id) === Number(clinicId)).map((b) => [Number(b.id), b]));
    const clientsById = Object.fromEntries(all('SELECT id,name FROM clients').map((c) => [Number(c.id), c]));
    return all('SELECT * FROM rcm_billing_holds')
      .filter((h) => Number(h.clinic_id) === Number(clinicId) && (statusFilter === 'all' || String(h.status).toLowerCase() === statusFilter))
      .sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')))
      .map((h) => {
        const bl = blById[Number(h.billing_line_id)] || null;
        return {
          ...h,
          hard_restriction: Boolean(Number(h.hard_restriction)),
          client_id: bl ? bl.client_id : null,
          client_name: bl && clientsById[Number(bl.client_id)] ? clientsById[Number(bl.client_id)].name : '',
          cpt_code: bl ? bl.cpt_code : '',
          service_date: bl ? bl.service_date : '',
          session_id: bl ? bl.session_id : null
        };
      });
  }

  function resolveBillingHold(u, holdIdOrUuid, b = {}) {
    const clinicId = resolveClinicId(u);
    const hold = findRowByIdOrUuid('rcm_billing_holds', holdIdOrUuid, clinicId);
    if (!hold) bad(404, 'Billing hold not found in your clinic.');
    // Section 5: Hard legal or payer restrictions CANNOT be bypassed by a manual override
    if (Number(hold.hard_restriction) === 1 && String(hold.severity) === 'blocking' && String(b.action || 'override') === 'override') {
      bad(403, `Hard legal or payer restriction (${hold.reason_code}) cannot be bypassed by a manual override. Correct the underlying record and re-validate.`);
    }
    const ts = nowIso();
    const nextStatus = String(b.action || 'resolved') === 'override' ? 'overridden' : 'resolved';
    run('UPDATE rcm_billing_holds SET status=?, resolution_note=?, resolved_by=?, resolved_at=? WHERE id=?', nextStatus, String(b.resolution_note || 'Resolved by billing administrator').trim(), u.name, ts, hold.id);
    logAudit(u, { entity_type: 'rcm_billing_hold', entity_id: hold.id, action: 'RCM_RESOLVE_HOLD', details: `${nextStatus} hold ${hold.reason_code}` });
    return { id: hold.id, uuid: hold.uuid, status: nextStatus, resolved_by: u.name, resolved_at: ts };
  }

  // ==================== CLAIMS CONSTRUCTION, 837P, SUBMISSION, ACKS, VOID/CORRECT ====================
  function hydrateClaim(claim, clinicId) {
    if (!claim) return null;
    const lines = all('SELECT * FROM rcm_claim_lines')
      .filter((l) => Number(l.clinic_id) === Number(clinicId) && Number(l.claim_id) === Number(claim.id))
      .sort((a, b) => Number(a.line_number) - Number(b.line_number))
      .map((l) => ({
        ...l,
        modifiers: safeJsonParse(l.modifiers_json, []),
        fee_schedule_snapshot: safeJsonParse(l.fee_schedule_snapshot_json, {}),
        rule_version_snapshot: safeJsonParse(l.rule_version_snapshot_json, [])
      }));
    const submissions = all('SELECT * FROM rcm_claim_submissions')
      .filter((s) => Number(s.clinic_id) === Number(clinicId) && Number(s.claim_id) === Number(claim.id))
      .sort((a, b) => Number(b.attempt_number) - Number(a.attempt_number))
      .map((s) => ({ ...s, response_payload: safeJsonParse(s.response_payload_json, {}) }));
    const acknowledgments = all('SELECT * FROM rcm_claim_acknowledgments')
      .filter((a) => Number(a.clinic_id) === Number(clinicId) && Number(a.claim_id) === Number(claim.id))
      .sort((a, b) => String(b.received_at || '').localeCompare(String(a.received_at || '')))
      .map((a) => ({ ...a, reason_codes: safeJsonParse(a.reason_codes_json, []), parsed: safeJsonParse(a.parsed_json, {}) }));
    const allocations = all('SELECT * FROM rcm_payment_allocations')
      .filter((a) => Number(a.clinic_id) === Number(clinicId) && Number(a.claim_id) === Number(claim.id))
      .sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')));
    const denials = all('SELECT * FROM rcm_denials')
      .filter((d) => Number(d.clinic_id) === Number(clinicId) && Number(d.claim_id) === Number(claim.id));
    const client = get('SELECT id,name FROM clients WHERE id=?', claim.client_id);
    const payer = all('SELECT id,name,payer_type FROM rcm_payers').find((p) => Number(p.id) === Number(claim.payer_id));
    return {
      ...claim,
      client_name: (client && client.name) || `Client #${claim.client_id}`,
      payer_name: (payer && payer.name) || 'Payer',
      lines,
      submissions,
      acknowledgments,
      allocations,
      denials
    };
  }

  function buildEdiForClaim(claim, claimLines, clinicId, adapterId) {
    const clinic = get('SELECT * FROM clinics WHERE id=?', clinicId) || { name: 'Effective Behavioral Approach Clinic' };
    const client = get('SELECT * FROM clients WHERE id=?', claim.client_id) || {};
    const payer = all('SELECT * FROM rcm_payers').find((p) => Number(p.id) === Number(claim.payer_id)) || {};
    const piRaw = claim.patient_insurance_id ? get('SELECT * FROM rcm_patient_insurance WHERE id=?', claim.patient_insurance_id) : null;
    const pi = piRaw ? { ...piRaw, decrypted_member_id: decryptIdentifier(piRaw.encrypted_member_id, encSecret) } : {};
    const contract = claim.contract_id ? get('SELECT * FROM rcm_payer_contracts WHERE id=?', claim.contract_id) : null;
    const firstAuthId = claimLines.find((l) => l.authorization_id)?.authorization_id;
    const auth = firstAuthId ? get('SELECT * FROM rcm_authorizations WHERE id=?', firstAuthId) : null;
    const route = clearinghouse.resolvePayerRoutingId(payer, adapterId || claim.clearinghouse_adapter || 'office_ally_sandbox', '837P');
    const adapter = clearinghouse.getAdapter(adapterId || claim.clearinghouse_adapter);

    const renderingProvidersById = {};
    claimLines.forEach((l) => {
      if (l.rendering_provider_id) {
        const uRow = get('SELECT id,name,role FROM users WHERE id=?', Number(l.rendering_provider_id));
        const sp = get('SELECT npi_number FROM staff_profiles WHERE user_id=?', Number(l.rendering_provider_id));
        if (uRow) renderingProvidersById[Number(l.rendering_provider_id)] = { ...uRow, npi_number: (sp && sp.npi_number) || '' };
      }
    });

    return generate837P({
      claim,
      claimLines,
      organization: {
        name: clinic.name,
        billing_npi: (contract && contract.billing_npi) || '1234567893',
        tax_id_ref: (contract && contract.tax_id_ref) || '943829104',
        address: '100 Clinical Way',
        city: 'Oakland',
        state: 'CA',
        zip: '94612'
      },
      patient: client,
      patientInsurance: pi,
      payer,
      clearinghousePayerId: route.ok ? route.payer_routing_id : 'DIR-PENDING',
      receiverId: adapter.receiver_id,
      authNumber: auth ? auth.auth_number : '',
      renderingProvidersById,
      usageIndicator: 'T'
    });
  }

  function listClaims(u, q = {}) {
    const clinicId = resolveClinicId(u);
    seedDemoRcmIfNeeded(clinicId);
    const statusFilter = String(q.status || '').toLowerCase();
    const payerId = q.payer_id ? Number(q.payer_id) : 0;
    const clientId = q.client_id ? Number(q.client_id) : 0;
    return all('SELECT * FROM rcm_claims')
      .filter((c) => Number(c.clinic_id) === Number(clinicId) && (!statusFilter || statusFilter === 'all' || String(c.status).toLowerCase() === statusFilter) && (!payerId || Number(c.payer_id) === payerId) && (!clientId || Number(c.client_id) === clientId))
      .sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')))
      .map((c) => hydrateClaim(c, clinicId));
  }

  function createClaim(u, b = {}) {
    const clinicId = resolveClinicId(u);
    seedDemoRcmIfNeeded(clinicId);
    const rawIds = Array.isArray(b.billing_line_ids) ? b.billing_line_ids : (b.billing_line_id ? [b.billing_line_id] : []);
    if (!rawIds.length) bad(400, 'At least one validated billing_line_id is required to create a claim.');

    const billLines = rawIds.map((idVal) => {
      const bl = findRowByIdOrUuid('rcm_billing_lines', idVal, clinicId);
      if (!bl) bad(404, `Billing line "${idVal}" not found in your clinic.`);
      if (!Number(bl.claim_eligible)) bad(409, `Billing line #${bl.id} is on hold and not eligible for claim generation. Resolve all blocking holds first.`);
      if (bl.claim_id) bad(409, `Billing line #${bl.id} is already attached to Claim #${bl.claim_id}. Duplicate claim generation is blocked.`);
      return bl;
    });

    const clientId = Number(billLines[0].client_id);
    const payerId = Number(billLines[0].payer_id);
    if (!billLines.every((bl) => Number(bl.client_id) === clientId && Number(bl.payer_id) === payerId)) {
      bad(400, 'All service lines grouped into a single 837P claim must belong to the same patient and payer.');
    }

    const dates = billLines.map((bl) => bl.service_date).filter(Boolean).sort();
    const totalCharge = roundMoney(billLines.reduce((s, bl) => s + (Number(bl.charge_amount) || 0), 0));
    const ts = nowIso();
    const clmUuid = newUuid();
    const seq = all('SELECT id FROM rcm_claims').length + 1;
    const controlNumber = `EBA-${todayIso().replace(/-/g, '')}-${String(seq).padStart(4, '0')}`;
    const adapterId = String(b.clearinghouse_adapter || 'office_ally_sandbox');

    const cr = run(
      `INSERT INTO rcm_claims(
        uuid,clinic_id,client_id,payer_id,plan_id,contract_id,patient_insurance_id,
        claim_type,frequency_code,control_number,original_claim_id,original_control_number,payer_claim_control_number,
        service_from,service_to,total_charge,total_expected,total_allowed,total_paid,total_contractual_adj,total_other_adj,total_patient_resp,balance_due,
        status,clearinghouse_adapter,edi_payload,approved_by,created_by,created_at,updated_at
      ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      clmUuid, clinicId, clientId, payerId, billLines[0].plan_id || null, billLines[0].contract_id || null, billLines[0].patient_insurance_id || null,
      '837P', '1', controlNumber, null, '', '',
      dates[0] || todayIso(), dates[dates.length - 1] || todayIso(),
      totalCharge, totalCharge, 0, 0, 0, 0, 0, totalCharge,
      'ready', adapterId, '', u.name, u.name, ts, ts
    );
    const claimId = Number(cr.lastInsertRowid);

    const createdLines = [];
    billLines.forEach((bl, idx) => {
      const lnUuid = newUuid();
      const lr = run(
        `INSERT INTO rcm_claim_lines(
          uuid,clinic_id,claim_id,billing_line_id,line_number,service_date,cpt_code,modifiers_json,
          diagnosis_pointer,diagnosis_code,place_of_service,rendering_provider_id,authorization_id,authorization_line_id,
          units,unit_type,charge_amount,expected_amount,allowed_amount,paid_amount,contractual_adjustment,other_adjustment,patient_responsibility,
          fee_schedule_id,fee_schedule_snapshot_json,rule_version_snapshot_json,status
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        lnUuid, clinicId, claimId, bl.id, idx + 1, bl.service_date, bl.cpt_code, bl.modifiers_json || '[]',
        '1', bl.diagnosis_code || 'F84.0', bl.place_of_service || '11', bl.rendering_provider_id || null,
        bl.authorization_id || null, bl.authorization_line_id || null,
        bl.calculated_units, bl.unit_type || '15_min', bl.charge_amount, bl.charge_amount, 0, 0, 0, 0, 0,
        bl.fee_schedule_id || null, bl.fee_schedule_snapshot_json || '{}', bl.rule_version_snapshot_json || '[]', 'ready'
      );
      createdLines.push(get('SELECT * FROM rcm_claim_lines WHERE id=?', Number(lr.lastInsertRowid)));
      run('UPDATE rcm_billing_lines SET claim_id=?, review_status=?, status=?, updated_at=? WHERE id=?', claimId, 'on_claim', 'claimed', ts, bl.id);

      // Convert reservation into consumption in transactional authorization ledger
      if (bl.authorization_id && bl.authorization_line_id && Number(bl.calculated_units) > 0) {
        const priorRes = all('SELECT * FROM rcm_authorization_ledger')
          .find((e) => Number(e.clinic_id) === Number(clinicId) && Number(e.billing_line_id) === Number(bl.id) && e.event_type === 'reserve');
        if (priorRes) {
          recordAuthLedgerEvent(u, clinicId, {
            authorization_id: bl.authorization_id,
            authorization_line_id: bl.authorization_line_id,
            billing_line_id: bl.id,
            claim_id: claimId,
            event_type: 'release',
            units: bl.calculated_units,
            reason: `Released reservation upon moving billing line #${bl.id} to Claim ${controlNumber}`
          });
        }
        recordAuthLedgerEvent(u, clinicId, {
          authorization_id: bl.authorization_id,
          authorization_line_id: bl.authorization_line_id,
          billing_line_id: bl.id,
          claim_id: claimId,
          event_type: 'consume',
          units: bl.calculated_units,
          reason: `Consumed by Claim ${controlNumber} (${bl.cpt_code} on ${bl.service_date})`
        });
      }
    });

    const claimRow = get('SELECT * FROM rcm_claims WHERE id=?', claimId);
    const edi = buildEdiForClaim(claimRow, createdLines, clinicId, adapterId);
    run('UPDATE rcm_claims SET edi_payload=?, updated_at=? WHERE id=?', edi, nowIso(), claimId);

    logAudit(u, { entity_type: 'rcm_claim', entity_id: claimId, action: 'RCM_CREATE_CLAIM', details: `Created 837P Claim ${controlNumber} ($${totalCharge.toFixed(2)}, ${createdLines.length} line(s))`, phi_access: 1 });
    return hydrateClaim(get('SELECT * FROM rcm_claims WHERE id=?', claimId), clinicId);
  }

  function submitClaim(u, claimIdOrUuid, b = {}, headers = {}) {
    const clinicId = resolveClinicId(u);
    const claim = findRowByIdOrUuid('rcm_claims', claimIdOrUuid, clinicId);
    if (!claim) bad(404, 'Claim not found in your clinic.');
    if (['voided', 'paid'].includes(String(claim.status))) {
      bad(409, `Claim ${claim.control_number} is already "${claim.status}" and cannot be submitted.`);
    }

    const idempKey = String(headers['idempotency-key'] || b.idempotency_key || `sub-${claim.uuid}-${Date.now()}`).trim();
    const existingSub = all('SELECT * FROM rcm_claim_submissions')
      .find((s) => Number(s.clinic_id) === Number(clinicId) && String(s.idempotency_key) === idempKey);
    if (existingSub) {
      return {
        idempotent_replay: true,
        submission_id: existingSub.uuid,
        claim_id: claim.uuid,
        control_number: claim.control_number,
        status: existingSub.status,
        clearinghouse_reference: existingSub.external_reference,
        submitted_at: existingSub.submitted_at
      };
    }

    const adapterId = String(b.clearinghouse_connection_id || b.adapter || claim.clearinghouse_adapter || 'office_ally_sandbox');
    const claimLines = all('SELECT * FROM rcm_claim_lines').filter((l) => Number(l.clinic_id) === Number(clinicId) && Number(l.claim_id) === Number(claim.id));
    const payer = all('SELECT * FROM rcm_payers').find((p) => Number(p.id) === Number(claim.payer_id));
    const edi = buildEdiForClaim(claim, claimLines, clinicId, adapterId);

    const subRes = clearinghouse.submitClaim837P({
      adapterId,
      claim,
      edi837: edi,
      payer,
      submissionMode: String(b.submission_mode || 'sandbox')
    });
    if (!subRes.ok) bad(422, subRes.error || 'Clearinghouse submission failed.');

    const attemptNumber = all('SELECT id FROM rcm_claim_submissions').filter((s) => Number(s.claim_id) === Number(claim.id)).length + 1;
    const subUuid = newUuid();
    const sr = run(
      `INSERT INTO rcm_claim_submissions(
        uuid,clinic_id,claim_id,adapter,submission_mode,attempt_number,idempotency_key,external_reference,
        clearinghouse_payer_id,status,request_payload,response_payload_json,approval_reference,submitted_by,submitted_at
      ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      subUuid, clinicId, claim.id, subRes.adapter, subRes.submission_mode, attemptNumber, idempKey, subRes.external_reference,
      subRes.clearinghouse_payer_id, subRes.status, edi, JSON.stringify(subRes),
      String(b.approval_reference || u.name), u.name, subRes.submitted_at
    );
    const subId = Number(sr.lastInsertRowid);
    run('UPDATE rcm_claims SET status=?, clearinghouse_adapter=?, edi_payload=?, updated_at=? WHERE id=?', subRes.status, subRes.adapter, edi, subRes.submitted_at, claim.id);
    // Sync linked billing entries to 'submitted'
    all('SELECT id FROM rcm_billing_lines').filter((bl) => Number(bl.claim_id) === Number(claim.id)).forEach((bl) => {
      run('UPDATE rcm_billing_lines SET review_status=?, updated_at=? WHERE id=?', 'submitted', subRes.submitted_at, bl.id);
    });

    emitDomainEvent(clinicId, 'claim.submitted', 'claim', claim.uuid, {
      control_number: claim.control_number,
      submission_id: subUuid,
      adapter: subRes.adapter,
      external_reference: subRes.external_reference
    });
    logAudit(u, { entity_type: 'rcm_claim', entity_id: claim.id, action: 'RCM_SUBMIT_CLAIM', details: `Submitted ${claim.control_number} via ${subRes.vendor} (ref ${subRes.external_reference}, key ${idempKey})`, phi_access: 1 });

    // Optionally auto-process sandbox 999 / 277CA if requested
    let acks = null;
    if (b.auto_ack_sandbox === true) {
      acks = processSandboxAcknowledgments(u, claim.id, { submission_id: subId, accept: b.sandbox_reject !== true });
    }

    return {
      idempotent_replay: false,
      submission_id: subUuid,
      submission_row_id: subId,
      claim_id: claim.uuid,
      claim_row_id: claim.id,
      control_number: claim.control_number,
      adapter: subRes.adapter,
      clearinghouse_payer_id: subRes.clearinghouse_payer_id,
      clearinghouse_reference: subRes.external_reference,
      status: acks ? acks.claim_status : subRes.status,
      submitted_at: subRes.submitted_at,
      transport_note: subRes.transport_note,
      acknowledgments: acks ? acks.acknowledgments : []
    };
  }

  function processSandboxAcknowledgments(u, claimIdOrUuid, b = {}) {
    const clinicId = resolveClinicId(u);
    const claim = findRowByIdOrUuid('rcm_claims', claimIdOrUuid, clinicId);
    if (!claim) bad(404, 'Claim not found in your clinic.');
    const subs = all('SELECT * FROM rcm_claim_submissions')
      .filter((s) => Number(s.clinic_id) === Number(clinicId) && Number(s.claim_id) === Number(claim.id))
      .sort((a, b2) => Number(b2.attempt_number) - Number(a.attempt_number));
    const sub = b.submission_id ? subs.find((s) => Number(s.id) === Number(b.submission_id) || String(s.uuid) === String(b.submission_id)) : subs[0];
    if (!sub) bad(400, 'Claim has not been submitted yet.');

    const accept = b.accept !== false;
    const raw999Input = b.raw_999 ? { raw: b.raw_999, parsed: parse999(b.raw_999) } : null;
    const raw277Input = b.raw_277ca ? { raw: b.raw_277ca, parsed: parse277CA(b.raw_277ca) } : null;
    const gen = clearinghouse.generateSandboxAcknowledgments({ adapterId: sub.adapter, claim, accept });
    const ack999 = raw999Input || gen.ack999;
    const ack277 = raw277Input || gen.ack277CA;

    const ts = nowIso();
    const recorded = [];
    const insertAck = (ackObj) => {
      const aUuid = newUuid();
      const ar = run(
        'INSERT INTO rcm_claim_acknowledgments(uuid,clinic_id,claim_id,submission_id,transaction_type,external_status,reason_codes_json,raw_payload,parsed_json,received_at) VALUES(?,?,?,?,?,?,?,?,?,?)',
        aUuid, clinicId, claim.id, sub.id, ackObj.parsed.transaction_type, ackObj.parsed.external_status,
        JSON.stringify(ackObj.parsed.reason_codes || []), ackObj.raw, JSON.stringify(ackObj.parsed), ts
      );
      recorded.push({ id: Number(ar.lastInsertRowid), uuid: aUuid, ...ackObj.parsed, received_at: ts });
    };

    insertAck(ack999);
    if (ack999.parsed.accepted || raw277Input) {
      insertAck(ack277);
    }

    // Architecture rule (Section 3): NEVER allow an acknowledgment to mark a claim adjudicated or paid!
    let nextStatus = ack999.parsed.accepted ? 'clearinghouse_accepted' : 'clearinghouse_rejected';
    let pccn = claim.payer_claim_control_number || '';
    if (ack999.parsed.accepted && recorded.length > 1) {
      nextStatus = ack277.parsed.accepted ? 'payer_received' : 'clearinghouse_rejected';
      if (ack277.parsed.payer_claim_control_number) pccn = ack277.parsed.payer_claim_control_number;
    }

    run('UPDATE rcm_claims SET status=?, payer_claim_control_number=?, updated_at=? WHERE id=?', nextStatus, pccn, ts, claim.id);
    emitDomainEvent(clinicId, nextStatus === 'clearinghouse_rejected' ? 'claim.rejected' : 'claim.accepted', 'claim', claim.uuid, {
      control_number: claim.control_number,
      status: nextStatus,
      payer_claim_control_number: pccn
    });
    logAudit(u, { entity_type: 'rcm_claim', entity_id: claim.id, action: 'RCM_PROCESS_ACK', details: `Processed ${recorded.map((x) => x.transaction_type).join(' + ')} for ${claim.control_number} -> ${nextStatus}` });
    return { claim_id: claim.uuid, control_number: claim.control_number, claim_status: nextStatus, payer_claim_control_number: pccn, acknowledgments: recorded };
  }

  function voidClaim(u, claimIdOrUuid, b = {}) {
    const clinicId = resolveClinicId(u);
    const orig = findRowByIdOrUuid('rcm_claims', claimIdOrUuid, clinicId);
    if (!orig) bad(404, 'Claim not found in your clinic.');
    if (orig.status === 'voided') bad(409, 'Claim is already voided.');
    const origLines = all('SELECT * FROM rcm_claim_lines').filter((l) => Number(l.clinic_id) === Number(clinicId) && Number(l.claim_id) === Number(orig.id));
    const ts = nowIso();
    const voidUuid = newUuid();
    const voidCtrl = `${orig.control_number}-V${Date.now().toString(36).slice(-3).toUpperCase()}`;

    const vr = run(
      `INSERT INTO rcm_claims(
        uuid,clinic_id,client_id,payer_id,plan_id,contract_id,patient_insurance_id,
        claim_type,frequency_code,control_number,original_claim_id,original_control_number,payer_claim_control_number,
        service_from,service_to,total_charge,total_expected,total_allowed,total_paid,total_contractual_adj,total_other_adj,total_patient_resp,balance_due,
        status,clearinghouse_adapter,edi_payload,approved_by,created_by,created_at,updated_at
      ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      voidUuid, clinicId, orig.client_id, orig.payer_id, orig.plan_id, orig.contract_id, orig.patient_insurance_id,
      '837P', '8', voidCtrl, orig.id, orig.control_number, orig.payer_claim_control_number || '',
      orig.service_from, orig.service_to, orig.total_charge, 0, 0, 0, 0, 0, 0, 0,
      'ready', orig.clearinghouse_adapter, '', u.name, u.name, ts, ts
    );
    const voidId = Number(vr.lastInsertRowid);
    const clonedLines = [];
    origLines.forEach((ln) => {
      const lr = run(
        `INSERT INTO rcm_claim_lines(
          uuid,clinic_id,claim_id,billing_line_id,line_number,service_date,cpt_code,modifiers_json,
          diagnosis_pointer,diagnosis_code,place_of_service,rendering_provider_id,authorization_id,authorization_line_id,
          units,unit_type,charge_amount,expected_amount,allowed_amount,paid_amount,contractual_adjustment,other_adjustment,patient_responsibility,
          fee_schedule_id,fee_schedule_snapshot_json,rule_version_snapshot_json,status
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        newUuid(), clinicId, voidId, ln.billing_line_id, ln.line_number, ln.service_date, ln.cpt_code, ln.modifiers_json,
        ln.diagnosis_pointer, ln.diagnosis_code, ln.place_of_service, ln.rendering_provider_id, ln.authorization_id, ln.authorization_line_id,
        ln.units, ln.unit_type, ln.charge_amount, 0, 0, 0, 0, 0, 0,
        ln.fee_schedule_id, ln.fee_schedule_snapshot_json, ln.rule_version_snapshot_json, 'void_ready'
      );
      clonedLines.push(get('SELECT * FROM rcm_claim_lines WHERE id=?', Number(lr.lastInsertRowid)));

      // Reverse consumed authorization units back to available
      if (ln.authorization_id && ln.authorization_line_id && Number(ln.units) > 0) {
        recordAuthLedgerEvent(u, clinicId, {
          authorization_id: ln.authorization_id,
          authorization_line_id: ln.authorization_line_id,
          billing_line_id: ln.billing_line_id,
          claim_id: orig.id,
          event_type: 'reverse',
          units: ln.units,
          reason: `Reversed units upon voiding Claim ${orig.control_number}: ${String(b.reason || 'Void requested').trim()}`
        });
      }
      if (ln.billing_line_id) {
        run('UPDATE rcm_billing_lines SET claim_id=?, review_status=?, status=?, updated_at=? WHERE id=?', null, 'voided', 'voided', ts, ln.billing_line_id);
      }
    });

    const voidRow = get('SELECT * FROM rcm_claims WHERE id=?', voidId);
    const voidEdi = buildEdiForClaim(voidRow, clonedLines, clinicId, orig.clearinghouse_adapter);
    run('UPDATE rcm_claims SET edi_payload=?, updated_at=? WHERE id=?', voidEdi, ts, voidId);
    run('UPDATE rcm_claims SET status=?, balance_due=?, updated_at=? WHERE id=?', 'voided', 0, ts, orig.id);

    logAudit(u, { entity_type: 'rcm_claim', entity_id: orig.id, action: 'RCM_VOID_CLAIM', details: `Voided Claim ${orig.control_number}; created Freq-8 Void claim ${voidCtrl}`, phi_access: 1 });
    return { original_claim_id: orig.uuid, void_claim: hydrateClaim(get('SELECT * FROM rcm_claims WHERE id=?', voidId), clinicId) };
  }

  function correctClaim(u, claimIdOrUuid, b = {}) {
    const clinicId = resolveClinicId(u);
    const orig = findRowByIdOrUuid('rcm_claims', claimIdOrUuid, clinicId);
    if (!orig) bad(404, 'Claim not found in your clinic.');
    if (orig.status === 'voided') bad(409, 'Cannot issue a corrected claim against a voided claim.');
    const origLines = all('SELECT * FROM rcm_claim_lines').filter((l) => Number(l.clinic_id) === Number(clinicId) && Number(l.claim_id) === Number(orig.id));
    const ts = nowIso();
    const corrUuid = newUuid();
    const corrCtrl = `${orig.control_number}-C${Date.now().toString(36).slice(-3).toUpperCase()}`;

    const cr = run(
      `INSERT INTO rcm_claims(
        uuid,clinic_id,client_id,payer_id,plan_id,contract_id,patient_insurance_id,
        claim_type,frequency_code,control_number,original_claim_id,original_control_number,payer_claim_control_number,
        service_from,service_to,total_charge,total_expected,total_allowed,total_paid,total_contractual_adj,total_other_adj,total_patient_resp,balance_due,
        status,clearinghouse_adapter,edi_payload,approved_by,created_by,created_at,updated_at
      ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      corrUuid, clinicId, orig.client_id, orig.payer_id, orig.plan_id, orig.contract_id, orig.patient_insurance_id,
      '837P', '7', corrCtrl, orig.id, orig.control_number, orig.payer_claim_control_number || '',
      orig.service_from, orig.service_to, orig.total_charge, orig.total_expected, 0, 0, 0, 0, 0, orig.total_charge,
      'ready', orig.clearinghouse_adapter, '', u.name, u.name, ts, ts
    );
    const corrId = Number(cr.lastInsertRowid);
    const clonedLines = [];
    origLines.forEach((ln) => {
      const nextMods = Array.isArray(b.modifiers) ? JSON.stringify(b.modifiers) : ln.modifiers_json;
      const nextDiag = String(b.diagnosis_code || ln.diagnosis_code || 'F84.0');
      const lr = run(
        `INSERT INTO rcm_claim_lines(
          uuid,clinic_id,claim_id,billing_line_id,line_number,service_date,cpt_code,modifiers_json,
          diagnosis_pointer,diagnosis_code,place_of_service,rendering_provider_id,authorization_id,authorization_line_id,
          units,unit_type,charge_amount,expected_amount,allowed_amount,paid_amount,contractual_adjustment,other_adjustment,patient_responsibility,
          fee_schedule_id,fee_schedule_snapshot_json,rule_version_snapshot_json,status
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        newUuid(), clinicId, corrId, ln.billing_line_id, ln.line_number, ln.service_date, ln.cpt_code, nextMods,
        ln.diagnosis_pointer, nextDiag, String(b.place_of_service || ln.place_of_service || '11'), ln.rendering_provider_id, ln.authorization_id, ln.authorization_line_id,
        ln.units, ln.unit_type, ln.charge_amount, ln.expected_amount, 0, 0, 0, 0, 0,
        ln.fee_schedule_id, ln.fee_schedule_snapshot_json, ln.rule_version_snapshot_json, 'ready'
      );
      clonedLines.push(get('SELECT * FROM rcm_claim_lines WHERE id=?', Number(lr.lastInsertRowid)));
    });
    const corrRow = get('SELECT * FROM rcm_claims WHERE id=?', corrId);
    const corrEdi = buildEdiForClaim(corrRow, clonedLines, clinicId, orig.clearinghouse_adapter);
    run('UPDATE rcm_claims SET edi_payload=?, updated_at=? WHERE id=?', corrEdi, ts, corrId);
    run('UPDATE rcm_claims SET status=?, updated_at=? WHERE id=?', 'corrected', ts, orig.id);

    logAudit(u, { entity_type: 'rcm_claim', entity_id: corrId, action: 'RCM_CORRECT_CLAIM', details: `Created Freq-7 Corrected Claim ${corrCtrl} referencing ${orig.control_number}`, phi_access: 1 });
    return { original_claim_id: orig.uuid, corrected_claim: hydrateClaim(get('SELECT * FROM rcm_claims WHERE id=?', corrId), clinicId) };
  }

  // ==================== X12 835 ERA IMPORT, IMMUTABLE PAYMENT POSTING & DENIALS ====================
  function recalculateClaimFinancials(claimId, clinicId) {
    const claim = get('SELECT * FROM rcm_claims WHERE id=?', Number(claimId));
    if (!claim) return null;
    const allocs = all('SELECT * FROM rcm_payment_allocations')
      .filter((a) => Number(a.clinic_id) === Number(clinicId) && Number(a.claim_id) === Number(claim.id));
    const lines = all('SELECT * FROM rcm_claim_lines')
      .filter((l) => Number(l.clinic_id) === Number(clinicId) && Number(l.claim_id) === Number(claim.id));

    let totalAllowed = 0;
    let totalPaid = 0;
    let totalCo = 0;
    let totalOther = 0;
    let totalPr = 0;

    lines.forEach((ln) => {
      const lnAllocs = allocs.filter((a) => Number(a.claim_line_id) === Number(ln.id));
      const lnAllowed = roundMoney(lnAllocs.reduce((s, a) => s + Number(a.allowed_amount || 0), 0));
      const lnPaid = roundMoney(lnAllocs.reduce((s, a) => s + Number(a.paid_amount || 0), 0));
      const lnCo = roundMoney(lnAllocs.reduce((s, a) => s + Number(a.contractual_adjustment || 0), 0));
      const lnOther = roundMoney(lnAllocs.reduce((s, a) => s + Number(a.other_adjustment || 0), 0));
      const lnPr = roundMoney(lnAllocs.reduce((s, a) => s + Number(a.patient_responsibility || 0), 0));
      const lnStatus = lnAllocs.length === 0 ? ln.status : (lnPaid <= 0 && (lnCo > 0 || lnOther > 0) ? 'denied' : (lnPaid >= roundMoney(ln.charge_amount - lnCo - lnPr) ? 'paid' : 'partial_paid'));
      run(
        'UPDATE rcm_claim_lines SET allowed_amount=?, paid_amount=?, contractual_adjustment=?, other_adjustment=?, patient_responsibility=?, status=? WHERE id=?',
        lnAllowed, lnPaid, lnCo, lnOther, lnPr, lnStatus, ln.id
      );
      totalAllowed = roundMoney(totalAllowed + lnAllowed);
      totalPaid = roundMoney(totalPaid + lnPaid);
      totalCo = roundMoney(totalCo + lnCo);
      totalOther = roundMoney(totalOther + lnOther);
      totalPr = roundMoney(totalPr + lnPr);
    });

    const openDenials = all('SELECT * FROM rcm_denials').filter((d) => Number(d.clinic_id) === Number(clinicId) && Number(d.claim_id) === Number(claim.id) && !['resolved', 'written_off'].includes(d.status));
    const balanceDue = roundMoney(Math.max(0, Number(claim.total_charge || 0) - totalPaid - totalCo - totalOther - totalPr));
    let nextStatus = claim.status;
    if (allocs.length > 0 && claim.status !== 'voided') {
      if (openDenials.length > 0 && totalPaid <= 0) nextStatus = 'denied';
      else if (balanceDue <= 0.01 && openDenials.length === 0 && totalPaid > 0) nextStatus = 'paid';
      else if (totalPaid > 0) nextStatus = 'partial_paid';
      else nextStatus = 'adjudicated';
    }
    run(
      'UPDATE rcm_claims SET total_allowed=?, total_paid=?, total_contractual_adj=?, total_other_adj=?, total_patient_resp=?, balance_due=?, status=?, updated_at=? WHERE id=?',
      totalAllowed, totalPaid, totalCo, totalOther, totalPr, balanceDue, nextStatus, nowIso(), claim.id
    );
    // Sync linked billing entries review_status to reflect payer outcome (paid / denied / submitted)
    const entryRevStatus = nextStatus === 'paid' ? 'paid' : (nextStatus === 'denied' ? 'denied' : (nextStatus === 'voided' ? 'voided' : null));
    if (entryRevStatus) {
      all('SELECT id FROM rcm_billing_lines').filter((bl) => Number(bl.claim_id) === Number(claim.id)).forEach((bl) => {
        run('UPDATE rcm_billing_lines SET review_status=?, updated_at=? WHERE id=?', entryRevStatus, nowIso(), bl.id);
      });
    }
    return get('SELECT * FROM rcm_claims WHERE id=?', claim.id);
  }

  function importEra835(u, b = {}) {
    const clinicId = resolveClinicId(u);
    seedDemoRcmIfNeeded(clinicId);
    let raw835 = String(b.raw_835 || '').trim();
    let scenarioUsed = '';

    // Allow 1-click sandbox 835 generation against a specific claim for Milestone 1 testing
    if (!raw835 && b.sandbox_claim_id) {
      const targetClm = findRowByIdOrUuid('rcm_claims', b.sandbox_claim_id, clinicId);
      if (!targetClm) bad(404, 'Claim not found for sandbox 835 generation.');
      const targetLines = all('SELECT * FROM rcm_claim_lines').filter((l) => Number(l.clinic_id) === Number(clinicId) && Number(l.claim_id) === Number(targetClm.id));
      const targetPayer = all('SELECT * FROM rcm_payers').find((p) => Number(p.id) === Number(targetClm.payer_id)) || {};
      scenarioUsed = String(b.sandbox_scenario || 'paid_full');
      raw835 = clearinghouse.buildSandbox835({
        claim: targetClm,
        claimLines: targetLines,
        payer: targetPayer,
        scenario: scenarioUsed,
        traceSuffix: String(b.trace_suffix || '')
      });
    }
    if (!raw835) bad(400, 'raw_835 EDI payload (or sandbox_claim_id) is required.');

    const fileHash = crypto.createHash('sha256').update(raw835).digest('hex');
    const dupEra = all('SELECT * FROM rcm_era_imports').find((e) => Number(e.clinic_id) === Number(clinicId) && String(e.file_hash) === fileHash);
    if (dupEra) {
      bad(409, `Duplicate 835 ERA file detected (hash ${fileHash.slice(0, 12)}, trace ${dupEra.trace_number}). Duplicate remittance postings are prohibited.`);
    }

    const parsed = parse835(raw835);
    if (!parsed.claims.length) bad(422, 'No CLP claim payment blocks detected in X12 835 payload.');
    if (parsed.trace_number) {
      const dupTrace = all('SELECT * FROM rcm_era_imports').find((e) => Number(e.clinic_id) === Number(clinicId) && String(e.trace_number) === String(parsed.trace_number));
      if (dupTrace) bad(409, `Duplicate ERA trace number "${parsed.trace_number}" already imported.`);
    }

    const ts = nowIso();
    const eraUuid = newUuid();
    const matchedClaims = [];
    const unmatchedExceptions = [];
    const createdDenials = [];
    let resolvedPayerId = b.payer_id ? Number(b.payer_id) : null;

    const clinicClaims = all('SELECT * FROM rcm_claims').filter((c) => Number(c.clinic_id) === Number(clinicId));
    const eraRes = run(
      `INSERT INTO rcm_era_imports(
        uuid,clinic_id,payer_id,clearinghouse_connection_id,source,file_hash,trace_number,eft_reference,
        check_date,total_paid_amount,detected_claims_count,matched_claims_count,unmatched_claims_count,
        unmatched_exceptions_json,raw_payload,processing_status,imported_by,imported_at
      ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      eraUuid, clinicId, resolvedPayerId, String(b.clearinghouse_connection_id || 'office_ally_sandbox'),
      String(b.format || 'X12_835'), fileHash, parsed.trace_number, parsed.eft_reference,
      parsed.check_date, parsed.total_paid_amount, parsed.claims.length, 0, 0, '[]', raw835, 'processing', u.name, ts
    );
    const eraId = Number(eraRes.lastInsertRowid);

    emitDomainEvent(clinicId, 'era.received', 'era_import', eraUuid, {
      trace_number: parsed.trace_number,
      total_paid_amount: parsed.total_paid_amount,
      detected_claims: parsed.claims.length
    });

    // Create immutable payment header when payment > 0 (or zero-pay adjudication remittance)
    const payUuid = newUuid();
    const payRes = run(
      'INSERT INTO rcm_payments(uuid,clinic_id,era_import_id,payer_id,eft_reference,payment_date,amount,status,idempotency_key,is_reversal,reversed_payment_id,posted_by,posted_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)',
      payUuid, clinicId, eraId, resolvedPayerId, parsed.eft_reference || `ERA-${eraId}`,
      parsed.check_date, parsed.total_paid_amount, 'posted', `era-${fileHash.slice(0, 24)}`, 0, null, u.name, ts
    );
    const paymentId = Number(payRes.lastInsertRowid);

    parsed.claims.forEach((clp) => {
      const matched = clinicClaims.find((c) =>
        String(c.control_number) === String(clp.claim_control_number) ||
        (clp.payer_claim_control_number && String(c.payer_claim_control_number) === String(clp.payer_claim_control_number))
      );
      if (!matched) {
        unmatchedExceptions.push({
          claim_control_number: clp.claim_control_number,
          payer_claim_control_number: clp.payer_claim_control_number,
          billed_amount: clp.billed_amount,
          paid_amount: clp.paid_amount,
          reason: 'No matching claim control number found in this clinic. Routed to Unmatched Exception Queue (never auto-closed).'
        });
        emitDomainEvent(clinicId, 'payment.reconciliation_failed', 'era_import', eraUuid, {
          claim_control_number: clp.claim_control_number,
          paid_amount: clp.paid_amount
        });
        return;
      }

      if (!resolvedPayerId) resolvedPayerId = matched.payer_id;
      if (clp.payer_claim_control_number && !matched.payer_claim_control_number) {
        run('UPDATE rcm_claims SET payer_claim_control_number=? WHERE id=?', clp.payer_claim_control_number, matched.id);
      }

      const dbLines = all('SELECT * FROM rcm_claim_lines').filter((l) => Number(l.clinic_id) === Number(clinicId) && Number(l.claim_id) === Number(matched.id));
      const usedLineIds = new Set();
      const lineSummary = [];

      const svcLines = clp.lines.length ? clp.lines : [{
        cpt_code: dbLines[0] ? dbLines[0].cpt_code : '',
        service_date: dbLines[0] ? dbLines[0].service_date : '',
        billed_amount: clp.billed_amount,
        allowed_amount: roundMoney(clp.billed_amount - clp.contractual_adjustment),
        paid_amount: clp.paid_amount,
        contractual_adjustment: clp.contractual_adjustment,
        other_adjustment: clp.other_adjustment,
        patient_responsibility: clp.patient_responsibility,
        adjustments: clp.adjustments,
        rarc_codes: []
      }];

      svcLines.forEach((svc) => {
        const matchLine = dbLines.find((dl) => !usedLineIds.has(dl.id) && String(dl.cpt_code) === String(svc.cpt_code) && (!svc.service_date || String(dl.service_date).slice(0, 10) === String(svc.service_date).slice(0, 10)))
          || dbLines.find((dl) => !usedLineIds.has(dl.id) && String(dl.cpt_code) === String(svc.cpt_code));
        if (!matchLine) {
          unmatchedExceptions.push({
            claim_control_number: clp.claim_control_number,
            cpt_code: svc.cpt_code,
            paid_amount: svc.paid_amount,
            reason: `Service line CPT ${svc.cpt_code} on ERA could not be matched unambiguously to a claim line.`
          });
          return;
        }
        usedLineIds.add(matchLine.id);

        const expectedAmt = roundMoney(matchLine.expected_amount || matchLine.charge_amount);
        const allowedAmt = roundMoney(svc.allowed_amount);
        const paidAmt = roundMoney(svc.paid_amount);
        const coAdj = roundMoney(svc.contractual_adjustment);
        const otherAdj = roundMoney(svc.other_adjustment);
        const prAmt = roundMoney(svc.patient_responsibility);
        const varianceAmt = roundMoney(allowedAmt - expectedAmt);
        const carcs = (svc.adjustments || []).map((a) => `${a.group}-${a.carc}`);
        const rarcs = svc.rarc_codes || [];

        run(
          `INSERT INTO rcm_payment_allocations(
            uuid,clinic_id,payment_id,claim_id,claim_line_id,
            expected_amount,allowed_amount,paid_amount,contractual_adjustment,other_adjustment,patient_responsibility,variance_amount,
            carc_codes_json,rarc_codes_json,is_reversal,reversed_allocation_id,created_at
          ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          newUuid(), clinicId, paymentId, matched.id, matchLine.id,
          expectedAmt, allowedAmt, paidAmt, coAdj, otherAdj, prAmt, varianceAmt,
          JSON.stringify(carcs), JSON.stringify(rarcs), 0, null, ts
        );

        // Detect denials (non-CO-45 denial adjustments or zero-paid adjudication with CARC)
        const denialAdjs = (svc.adjustments || []).filter((a) => a.group !== 'PR' && !(a.group === 'CO' && a.carc === '45') && a.amount > 0);
        if (denialAdjs.length > 0 || (paidAmt <= 0 && String(clp.claim_status_code) === '4')) {
          const primaryAdj = denialAdjs[0] || { group: 'CO', carc: '16', amount: expectedAmt, category: 'documentation', description: 'Claim line denied by payer.' };
          const dUuid = newUuid();
          const appealDue = addDaysIso(parsed.check_date || todayIso(), 90);
          const hist = [{ ts, actor: u.name, action: 'CREATED_FROM_835', note: `Auto-routed from ERA ${parsed.trace_number} (${primaryAdj.group}-${primaryAdj.carc})` }];
          const dr = run(
            `INSERT INTO rcm_denials(
              uuid,clinic_id,claim_id,claim_line_id,era_import_id,carc_code,rarc_code,category,description,
              denied_amount,appeal_deadline,assigned_user_id,assigned_user_name,status,action_history_json,created_at,updated_at
            ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
            dUuid, clinicId, matched.id, matchLine.id, eraId,
            `${primaryAdj.group}-${primaryAdj.carc}`, rarcs[0] || '', primaryAdj.category || 'other', primaryAdj.description,
            roundMoney(primaryAdj.amount || expectedAmt), appealDue, u.id, u.name, 'open', JSON.stringify(hist), ts, ts
          );
          createdDenials.push({ id: Number(dr.lastInsertRowid), uuid: dUuid, claim_control_number: matched.control_number, carc_code: `${primaryAdj.group}-${primaryAdj.carc}`, denied_amount: roundMoney(primaryAdj.amount || expectedAmt), appeal_deadline: appealDue });
          emitDomainEvent(clinicId, 'claim.denied', 'denial', dUuid, {
            claim_id: matched.uuid,
            control_number: matched.control_number,
            carc_code: `${primaryAdj.group}-${primaryAdj.carc}`,
            denied_amount: roundMoney(primaryAdj.amount || expectedAmt)
          });
        }

        lineSummary.push({
          claim_line_id: matchLine.id,
          cpt_code: matchLine.cpt_code,
          expected_amount: expectedAmt,
          allowed_amount: allowedAmt,
          paid_amount: paidAmt,
          contractual_adjustment: coAdj,
          other_adjustment: otherAdj,
          patient_responsibility: prAmt,
          variance_amount: varianceAmt
        });
      });

      const updatedClaim = recalculateClaimFinancials(matched.id, clinicId);
      matchedClaims.push({
        claim_id: matched.uuid,
        control_number: matched.control_number,
        claim_status: updatedClaim.status,
        total_paid: updatedClaim.total_paid,
        balance_due: updatedClaim.balance_due,
        lines: lineSummary
      });

      emitDomainEvent(clinicId, 'claim.adjudicated', 'claim', matched.uuid, {
        control_number: matched.control_number,
        status: updatedClaim.status,
        total_paid: updatedClaim.total_paid,
        balance_due: updatedClaim.balance_due
      });
    });

    const procStatus = unmatchedExceptions.length > 0
      ? (matchedClaims.length > 0 ? 'partial_exceptions' : 'unmatched_exceptions')
      : 'reconciled';

    run(
      'UPDATE rcm_era_imports SET payer_id=?, matched_claims_count=?, unmatched_claims_count=?, unmatched_exceptions_json=?, processing_status=? WHERE id=?',
      resolvedPayerId, matchedClaims.length, unmatchedExceptions.length, JSON.stringify(unmatchedExceptions), procStatus, eraId
    );
    if (resolvedPayerId) run('UPDATE rcm_payments SET payer_id=? WHERE id=?', resolvedPayerId, paymentId);

    emitDomainEvent(clinicId, 'payment.posted', 'payment', payUuid, {
      era_import_id: eraUuid,
      eft_reference: parsed.eft_reference,
      amount: parsed.total_paid_amount,
      matched_claims: matchedClaims.length,
      unmatched_exceptions: unmatchedExceptions.length
    });
    logAudit(u, {
      entity_type: 'rcm_era_import',
      entity_id: eraId,
      action: 'RCM_IMPORT_835',
      details: `Imported 835 ERA ${parsed.trace_number} ($${parsed.total_paid_amount.toFixed(2)}): ${matchedClaims.length} matched, ${unmatchedExceptions.length} exceptions, ${createdDenials.length} denial(s)`,
      phi_access: 1
    });

    return {
      era_import_id: eraUuid,
      era_row_id: eraId,
      payment_id: payUuid,
      payment_row_id: paymentId,
      trace_number: parsed.trace_number,
      check_date: parsed.check_date,
      total_paid_amount: parsed.total_paid_amount,
      processing_status: procStatus,
      scenario: scenarioUsed || 'raw_835',
      detected_claims: parsed.claims.length,
      matched_claims: matchedClaims,
      unmatched_exceptions: unmatchedExceptions,
      denials_created: createdDenials
    };
  }

  function postManualPayment(u, b = {}, headers = {}) {
    const clinicId = resolveClinicId(u);
    const claim = findRowByIdOrUuid('rcm_claims', b.claim_id, clinicId);
    if (!claim) bad(404, 'Claim not found in your clinic.');
    const idempKey = String(headers['idempotency-key'] || b.idempotency_key || `pay-${claim.uuid}-${Date.now()}`).trim();
    const dup = all('SELECT * FROM rcm_payments').find((p) => Number(p.clinic_id) === Number(clinicId) && String(p.idempotency_key) === idempKey);
    if (dup) return { idempotent_replay: true, payment_id: dup.uuid, amount: dup.amount, status: dup.status };

    const paidAmt = roundMoney(b.paid_amount);
    const coAdj = roundMoney(b.contractual_adjustment || 0);
    const otherAdj = roundMoney(b.other_adjustment || 0);
    const prAmt = roundMoney(b.patient_responsibility || 0);
    const allowedAmt = b.allowed_amount !== undefined ? roundMoney(b.allowed_amount) : roundMoney(paidAmt + prAmt);
    const claimLines = all('SELECT * FROM rcm_claim_lines').filter((l) => Number(l.clinic_id) === Number(clinicId) && Number(l.claim_id) === Number(claim.id));
    const targetLine = b.claim_line_id ? claimLines.find((l) => Number(l.id) === Number(b.claim_line_id)) : claimLines[0];
    if (!targetLine) bad(400, 'Claim has no service lines to allocate payment.');

    const ts = nowIso();
    const payUuid = newUuid();
    const pr = run(
      'INSERT INTO rcm_payments(uuid,clinic_id,era_import_id,payer_id,eft_reference,payment_date,amount,status,idempotency_key,is_reversal,reversed_payment_id,posted_by,posted_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)',
      payUuid, clinicId, null, claim.payer_id, String(b.eft_reference || `CHK-${Date.now().toString(36).toUpperCase()}`).trim(),
      String(b.payment_date || todayIso()).slice(0, 10), paidAmt, 'posted', idempKey, 0, null, u.name, ts
    );
    const paymentId = Number(pr.lastInsertRowid);
    const expectedAmt = roundMoney(targetLine.expected_amount || targetLine.charge_amount);
    run(
      `INSERT INTO rcm_payment_allocations(
        uuid,clinic_id,payment_id,claim_id,claim_line_id,
        expected_amount,allowed_amount,paid_amount,contractual_adjustment,other_adjustment,patient_responsibility,variance_amount,
        carc_codes_json,rarc_codes_json,is_reversal,reversed_allocation_id,created_at
      ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      newUuid(), clinicId, paymentId, claim.id, targetLine.id,
      expectedAmt, allowedAmt, paidAmt, coAdj, otherAdj, prAmt, roundMoney(allowedAmt - expectedAmt),
      JSON.stringify(b.carc_codes || []), JSON.stringify(b.rarc_codes || []), 0, null, ts
    );
    const updatedClaim = recalculateClaimFinancials(claim.id, clinicId);
    emitDomainEvent(clinicId, 'payment.posted', 'payment', payUuid, { claim_id: claim.uuid, amount: paidAmt });
    logAudit(u, { entity_type: 'rcm_payment', entity_id: paymentId, action: 'RCM_POST_PAYMENT', details: `Posted $${paidAmt.toFixed(2)} on Claim ${claim.control_number}`, phi_access: 1 });
    return { idempotent_replay: false, payment_id: payUuid, payment_row_id: paymentId, claim_status: updatedClaim.status, balance_due: updatedClaim.balance_due };
  }

  function reversePayment(u, paymentIdOrUuid, b = {}) {
    const clinicId = resolveClinicId(u);
    const origPay = findRowByIdOrUuid('rcm_payments', paymentIdOrUuid, clinicId);
    if (!origPay) bad(404, 'Payment not found in your clinic.');
    if (Number(origPay.is_reversal) === 1 || origPay.status === 'reversed') {
      bad(409, 'Payment is already a reversal or has already been reversed.');
    }
    const origAllocs = all('SELECT * FROM rcm_payment_allocations')
      .filter((a) => Number(a.clinic_id) === Number(clinicId) && Number(a.payment_id) === Number(origPay.id) && Number(a.is_reversal) === 0);
    const ts = nowIso();
    const revUuid = newUuid();
    const revRes = run(
      'INSERT INTO rcm_payments(uuid,clinic_id,era_import_id,payer_id,eft_reference,payment_date,amount,status,idempotency_key,is_reversal,reversed_payment_id,posted_by,posted_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)',
      revUuid, clinicId, origPay.era_import_id, origPay.payer_id, `REV-${origPay.eft_reference}`,
      todayIso(), roundMoney(-Math.abs(Number(origPay.amount || 0))), 'posted', `rev-${origPay.uuid}`, 1, origPay.id, u.name, ts
    );
    const revPayId = Number(revRes.lastInsertRowid);
    const touchedClaims = new Set();
    origAllocs.forEach((a) => {
      touchedClaims.add(Number(a.claim_id));
      run(
        `INSERT INTO rcm_payment_allocations(
          uuid,clinic_id,payment_id,claim_id,claim_line_id,
          expected_amount,allowed_amount,paid_amount,contractual_adjustment,other_adjustment,patient_responsibility,variance_amount,
          carc_codes_json,rarc_codes_json,is_reversal,reversed_allocation_id,created_at
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        newUuid(), clinicId, revPayId, a.claim_id, a.claim_line_id,
        0, roundMoney(-Number(a.allowed_amount || 0)), roundMoney(-Number(a.paid_amount || 0)),
        roundMoney(-Number(a.contractual_adjustment || 0)), roundMoney(-Number(a.other_adjustment || 0)),
        roundMoney(-Number(a.patient_responsibility || 0)), 0,
        a.carc_codes_json, a.rarc_codes_json, 1, a.id, ts
      );
    });
    run('UPDATE rcm_payments SET status=? WHERE id=?', 'reversed', origPay.id);
    touchedClaims.forEach((cid) => recalculateClaimFinancials(cid, clinicId));
    logAudit(u, { entity_type: 'rcm_payment', entity_id: revPayId, action: 'RCM_REVERSE_PAYMENT', details: `Created immutable reversal for payment #${origPay.id}: ${String(b.reason || 'Adjustment reversal').trim()}` });
    return { reversal_payment_id: revUuid, reversed_payment_id: origPay.uuid, affected_claims: Array.from(touchedClaims) };
  }

  // ==================== DENIALS WORK QUEUE ====================
  function listDenials(u, q = {}) {
    const clinicId = resolveClinicId(u);
    seedDemoRcmIfNeeded(clinicId);
    const statusFilter = String(q.status || '').toLowerCase();
    const claimsById = Object.fromEntries(all('SELECT * FROM rcm_claims').filter((c) => Number(c.clinic_id) === Number(clinicId)).map((c) => [Number(c.id), c]));
    const clientsById = Object.fromEntries(all('SELECT id,name FROM clients').map((c) => [Number(c.id), c]));
    const payersById = Object.fromEntries(all('SELECT id,name FROM rcm_payers').map((p) => [Number(p.id), p]));
    return all('SELECT * FROM rcm_denials')
      .filter((d) => Number(d.clinic_id) === Number(clinicId) && (!statusFilter || statusFilter === 'all' || String(d.status).toLowerCase() === statusFilter))
      .sort((a, b) => String(a.appeal_deadline || '9999').localeCompare(String(b.appeal_deadline || '9999')))
      .map((d) => {
        const clm = claimsById[Number(d.claim_id)] || {};
        return {
          ...d,
          control_number: clm.control_number || '',
          client_name: (clientsById[Number(clm.client_id)] && clientsById[Number(clm.client_id)].name) || '',
          payer_name: (payersById[Number(clm.payer_id)] && payersById[Number(clm.payer_id)].name) || '',
          action_history: safeJsonParse(d.action_history_json, [])
        };
      });
  }

  function updateDenial(u, denialIdOrUuid, b = {}) {
    const clinicId = resolveClinicId(u);
    const denial = findRowByIdOrUuid('rcm_denials', denialIdOrUuid, clinicId);
    if (!denial) bad(404, 'Denial record not found in your clinic.');
    const validStatuses = new Set(['open', 'in_review', 'appealed', 'resubmitted', 'resolved', 'written_off']);
    const nextStatus = b.status && validStatuses.has(String(b.status)) ? String(b.status) : denial.status;
    const hist = safeJsonParse(denial.action_history_json, []);
    const ts = nowIso();
    hist.push({
      ts,
      actor: u.name,
      action: `STATUS_${nextStatus.toUpperCase()}`,
      note: String(b.note || `Updated status to ${nextStatus}`).trim()
    });
    const assignedName = String(b.assigned_user_name || denial.assigned_user_name || u.name);
    run(
      'UPDATE rcm_denials SET status=?, assigned_user_name=?, action_history_json=?, updated_at=? WHERE id=?',
      nextStatus, assignedName, JSON.stringify(hist), ts, denial.id
    );
    recalculateClaimFinancials(denial.claim_id, clinicId);
    logAudit(u, { entity_type: 'rcm_denial', entity_id: denial.id, action: 'RCM_UPDATE_DENIAL', details: `Denial #${denial.id} (${denial.carc_code}) -> ${nextStatus}` });
    return { id: denial.id, uuid: denial.uuid, status: nextStatus, action_history: hist };
  }

  // ==================== AUTO-SYNC BILLING ENTRIES, RE-VALIDATION & OWNER/ADMIN OVERRIDE ====================
  function syncCompletedSessionsToBillingEntries(u, clinicId) {
    const clients = all('SELECT id,name,status,clinic_id FROM clients')
      .filter((c) => Number(c.clinic_id || 1) === Number(clinicId) && String(c.status || 'active') !== 'archived');
    const clientIds = new Set(clients.map((c) => Number(c.id)));
    const existingLines = all('SELECT * FROM rcm_billing_lines').filter((bl) => Number(bl.clinic_id) === Number(clinicId));
    const existingSessionIds = new Set(existingLines.filter((bl) => bl.session_id && bl.status !== 'voided').map((bl) => Number(bl.session_id)));

    const endedSessions = all('SELECT * FROM sessions')
      .filter((s) => clientIds.has(Number(s.client_id)) && Boolean(s.end) && !existingSessionIds.has(Number(s.id)));

    const created = [];
    endedSessions.forEach((s) => {
      try {
        const res = billSession(u, s.id, { _source_mode_override: 'auto_session_sync' });
        created.push(res);
      } catch {
        // Ignore sessions that cannot be evaluated yet
      }
    });

    // Auto-refresh draft entries whose source session has since been BCBA-signed
    existingLines
      .filter((bl) => bl.session_id && !bl.claim_id && !bl.invoice_id && String(bl.review_status || '') === 'draft' && bl.status !== 'voided')
      .forEach((bl) => {
        const sess = get('SELECT * FROM sessions WHERE id=?', Number(bl.session_id));
        if (sess && String(sess.note_status || '') === 'signed') {
          try { revalidateBillingEntry(u, bl.id, {}); } catch {}
        }
      });

    return { synced_count: created.length, created };
  }

  function revalidateBillingEntry(u, entryIdOrUuid, b = {}) {
    const clinicId = resolveClinicId(u);
    const entry = findRowByIdOrUuid('rcm_billing_lines', entryIdOrUuid, clinicId);
    if (!entry) bad(404, 'Billing entry not found in your clinic.');
    if (entry.claim_id || entry.invoice_id) bad(409, 'Billing entry is already linked to a claim or invoice and cannot be edited directly.');

    const client = get('SELECT * FROM clients WHERE id=?', Number(entry.client_id));
    if (!client) bad(404, 'Linked client not found.');
    const session = entry.session_id ? get('SELECT * FROM sessions WHERE id=?', Number(entry.session_id)) : null;
    const cptCode = String(b.cpt_code || entry.cpt_code || '97153').trim();
    const pos = String(b.place_of_service || entry.place_of_service || '11').trim();
    const diag = String(b.diagnosis_code || entry.diagnosis_code || 'F84.0').trim();
    const durMin = Number(b.duration_minutes || entry.duration_minutes || (session ? Number(session.units || 0) * 15 : 0));
    const mods = Array.isArray(b.modifiers) ? b.modifiers.map((m) => String(m).trim().toUpperCase()).filter(Boolean) : safeJsonParse(entry.modifiers_json, []);
    const billingType = ['insurance', 'private_pay'].includes(String(b.billing_type || '')) ? String(b.billing_type) : String(entry.billing_type || 'insurance');
    const authId = b.authorization_id !== undefined ? b.authorization_id : entry.authorization_id;
    const ts = nowIso();

    // Release any prior reservation on this entry before re-evaluating
    const priorRes = all('SELECT * FROM rcm_authorization_ledger')
      .filter((e) => Number(e.clinic_id) === Number(clinicId) && Number(e.billing_line_id) === Number(entry.id));
    const netReserved = priorRes.reduce((s, e) => s + (e.event_type === 'reserve' ? Number(e.units || 0) : (e.event_type === 'release' ? -Number(e.units || 0) : 0)), 0);
    if (netReserved > 0 && entry.authorization_id && entry.authorization_line_id) {
      recordAuthLedgerEvent(u, clinicId, {
        authorization_id: entry.authorization_id,
        authorization_line_id: entry.authorization_line_id,
        billing_line_id: entry.id,
        event_type: 'release',
        units: netReserved,
        reason: `Released prior reservation during billing entry #${entry.id} re-validation`
      });
    }

    // Close existing open holds on this entry before writing fresh evaluation results
    all('SELECT * FROM rcm_billing_holds')
      .filter((h) => Number(h.clinic_id) === Number(clinicId) && Number(h.billing_line_id) === Number(entry.id) && h.status === 'open')
      .forEach((h) => {
        run('UPDATE rcm_billing_holds SET status=?, resolution_note=?, resolved_by=?, resolved_at=? WHERE id=?', 'resolved', 'Superseded by re-validation', u.name, ts, h.id);
      });

    const cbp = pp.getOrDefaultClientBillingProfile(client, clinicId);
    const isPrivatePay = billingType === 'private_pay';
    let eligible = false;
    let valStatus = 'on_hold';
    let calcUnits = 0;
    let rateVal = 0;
    let chargeVal = 0;
    let finalHolds = [];
    let ctxRes = null;

    if (isPrivatePay) {
      calcUnits = calculateBillableUnits(durMin, '15_min', 'cms_8_min');
      rateVal = roundMoney((cbp.private_pay_cpt_rates && cbp.private_pay_cpt_rates[cptCode]) || cbp.private_pay_rate || 22);
      chargeVal = roundMoney(calcUnits * rateVal);
      if (session && !session.end) finalHolds.push({ category: 'documentation', reason_code: 'SESSION_IN_PROGRESS', message: 'Clinical session has not ended yet.', severity: 'blocking', hard_restriction: 1 });
      if (session && String(session.note_status || '') !== 'signed') finalHolds.push({ category: 'documentation', reason_code: 'NOTE_SIGNATURE_REQUIRED', message: 'BCBA co-signature is required before invoicing.', severity: 'blocking', hard_restriction: 1 });
      if (calcUnits <= 0) finalHolds.push({ category: 'units', reason_code: 'ZERO_BILLABLE_UNITS', message: 'Session duration yields 0 billable units.', severity: 'blocking', hard_restriction: 1 });
      eligible = finalHolds.filter((h) => h.severity === 'blocking').length === 0;
      valStatus = eligible ? 'validated' : 'on_hold';
    } else {
      ctxRes = resolveBillingContext({
        clinicId,
        clientId: client.id,
        serviceDate: entry.service_date || todayIso(),
        cptCode,
        modifiers: mods,
        renderingProviderId: entry.rendering_provider_id,
        authorizationId: authId,
        patientInsuranceId: entry.patient_insurance_id,
        durationMinutes: durMin,
        placeOfService: pos,
        diagnosisCode: diag,
        clinicalSession: session,
        sourceMode: session ? 'integrated_session' : 'standalone',
        currentBillingLineId: entry.id
      });
      const ev = ctxRes.evalRes;
      calcUnits = ev.calculated_units;
      rateVal = ev.contracted_rate;
      chargeVal = ev.charge_amount;
      eligible = ev.claim_eligible;
      valStatus = ev.validation_status;
      finalHolds = ev.holds;
    }

    const reviewStatus = eligible
      ? 'ready'
      : (finalHolds.some((h) => h.reason_code === 'NOTE_SIGNATURE_REQUIRED' || h.reason_code === 'SESSION_IN_PROGRESS') ? 'draft' : 'needs_correction');

    run(
      `UPDATE rcm_billing_lines SET
        billing_type=?, review_status=?, cpt_code=?, modifiers_json=?, diagnosis_code=?, place_of_service=?,
        duration_minutes=?, calculated_units=?, contracted_rate=?, charge_amount=?,
        payer_id=?, plan_id=?, contract_id=?, patient_insurance_id=?, authorization_id=?, authorization_line_id=?,
        fee_schedule_id=?, fee_schedule_snapshot_json=?, rule_version_snapshot_json=?,
        validation_status=?, claim_eligible=?, status=?, updated_at=?
      WHERE id=?`,
      billingType, reviewStatus, cptCode, JSON.stringify(mods), diag, pos,
      durMin, calcUnits, rateVal, chargeVal,
      isPrivatePay ? null : (ctxRes.payer ? ctxRes.payer.id : null),
      isPrivatePay ? null : (ctxRes.plan ? ctxRes.plan.id : null),
      isPrivatePay ? null : (ctxRes.contract ? ctxRes.contract.id : null),
      isPrivatePay ? null : (ctxRes.patientInsurance ? ctxRes.patientInsurance.id : null),
      isPrivatePay ? null : (ctxRes.authorization ? ctxRes.authorization.id : null),
      isPrivatePay ? null : (ctxRes.authorizationLine ? ctxRes.authorizationLine.id : null),
      isPrivatePay ? null : ctxRes.evalRes.fee_schedule_id,
      JSON.stringify(isPrivatePay ? { private_pay: true, rate: rateVal, cpt_code: cptCode } : ctxRes.evalRes.fee_schedule_snapshot),
      JSON.stringify(isPrivatePay ? [] : ctxRes.evalRes.rule_version_snapshot),
      valStatus, eligible ? 1 : 0, eligible ? 'ready' : 'on_hold', ts, entry.id
    );

    const createdHolds = [];
    finalHolds.forEach((h) => {
      const hUuid = newUuid();
      const hr = run(
        'INSERT INTO rcm_billing_holds(uuid,clinic_id,billing_line_id,claim_id,category,reason_code,message,severity,hard_restriction,assigned_user_id,assigned_user_name,status,resolution_note,resolved_by,resolved_at,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
        hUuid, clinicId, entry.id, null, h.category, h.reason_code, h.message, h.severity,
        h.hard_restriction ? 1 : 0, u.id, u.name, 'open', '', '', '', ts
      );
      createdHolds.push({ id: Number(hr.lastInsertRowid), uuid: hUuid, ...h, status: 'open' });
    });

    if (!isPrivatePay && eligible && ctxRes && ctxRes.authorization && ctxRes.authorizationLine && calcUnits > 0) {
      recordAuthLedgerEvent(u, clinicId, {
        authorization_id: ctxRes.authorization.id,
        authorization_line_id: ctxRes.authorizationLine.id,
        billing_line_id: entry.id,
        event_type: 'reserve',
        units: calcUnits,
        reason: `Reserved after re-validating billing entry #${entry.id}`
      });
    }

    logAudit(u, { client_id: client.id, entity_type: 'rcm_billing_line', entity_id: entry.id, action: 'RCM_REVALIDATE_ENTRY', details: `Re-validated billing entry #${entry.id} (${billingType}, CPT ${cptCode}) -> ${reviewStatus}` });
    return {
      ...get('SELECT * FROM rcm_billing_lines WHERE id=?', entry.id),
      claim_eligible: eligible,
      holds: createdHolds
    };
  }

  function overrideAuthorizationHold(u, entryIdOrUuid, b = {}) {
    if (!['OWNER', 'ADMIN', 'SUPER_ADMIN'].includes(u.role)) {
      bad(403, 'Only a Practice Owner or Administrator can approve exceptional authorization overrides.');
    }
    const clinicId = resolveClinicId(u);
    const entry = findRowByIdOrUuid('rcm_billing_lines', entryIdOrUuid, clinicId);
    if (!entry) bad(404, 'Billing entry not found in your clinic.');
    if (entry.claim_id) bad(409, 'Billing entry is already on a claim.');
    const reason = String((b && b.reason) || '').trim();
    if (reason.length < 8) bad(400, 'A written justification (at least 8 characters) is required for an Owner/Admin authorization override.');

    const openHolds = all('SELECT * FROM rcm_billing_holds')
      .filter((h) => Number(h.clinic_id) === Number(clinicId) && Number(h.billing_line_id) === Number(entry.id) && h.status === 'open');
    const authCodes = new Set(['AUTHORIZATION_MISSING', 'AUTHORIZATION_DATE_OUT_OF_RANGE', 'AUTHORIZATION_UNITS_EXCEEDED', 'AUTHORIZATION_CPT_MISMATCH']);
    const authHolds = openHolds.filter((h) => authCodes.has(String(h.reason_code || '')));
    if (!authHolds.length) bad(400, 'No open authorization holds exist on this billing entry to override.');
    const nonAuthBlocking = openHolds.filter((h) => !authCodes.has(String(h.reason_code || '')) && h.severity === 'blocking');
    if (nonAuthBlocking.length) {
      bad(409, `Cannot release entry to Ready while non-authorization blocking hold(s) remain: ${nonAuthBlocking.map((h) => h.reason_code).join(', ')}.`);
    }

    const ts = nowIso();
    authHolds.forEach((h) => {
      run('UPDATE rcm_billing_holds SET status=?, resolution_note=?, resolved_by=?, resolved_at=? WHERE id=?', 'overridden', `Owner/Admin Override: ${reason}`, u.name, ts, h.id);
    });
    run(
      'UPDATE rcm_billing_lines SET claim_eligible=?, validation_status=?, review_status=?, status=?, override_reason=?, override_by=?, override_at=?, updated_at=? WHERE id=?',
      1, 'validated_with_warnings', 'ready', 'ready', reason, u.name, ts, ts, entry.id
    );
    logAudit(u, { client_id: entry.client_id, entity_type: 'rcm_billing_line', entity_id: entry.id, action: 'RCM_OWNER_AUTH_OVERRIDE', details: `${u.role} ${u.name} documented authorization override on entry #${entry.id}: ${reason}`, phi_access: 1 });
    return { id: entry.id, uuid: entry.uuid, review_status: 'ready', claim_eligible: true, override_by: u.name, override_at: ts, override_reason: reason, overridden_holds: authHolds.length };
  }

  function listBillingEntries(u, q = {}) {
    const clinicId = resolveClinicId(u);
    seedDemoRcmIfNeeded(clinicId);
    if (q.sync !== '0') syncCompletedSessionsToBillingEntries(u, clinicId);

    const clientsById = Object.fromEntries(all('SELECT id,name FROM clients').map((c) => [Number(c.id), c]));
    const usersById = Object.fromEntries(all('SELECT id,name,role FROM users').map((x) => [Number(x.id), x]));
    const payersById = Object.fromEntries(all('SELECT id,name FROM rcm_payers').map((p) => [Number(p.id), p]));
    const claimsById = Object.fromEntries(all('SELECT id,control_number,status,payer_claim_control_number FROM rcm_claims').map((c) => [Number(c.id), c]));
    const invsById = Object.fromEntries(all('SELECT id,invoice_number,status,balance_due FROM rcm_private_invoices').map((i) => [Number(i.id), i]));
    const authsById = Object.fromEntries(all('SELECT id,auth_number FROM rcm_authorizations').map((a) => [Number(a.id), a]));
    const openHoldsByLine = {};
    all('SELECT * FROM rcm_billing_holds')
      .filter((h) => Number(h.clinic_id) === Number(clinicId) && h.status === 'open')
      .forEach((h) => {
        const lid = Number(h.billing_line_id);
        if (!openHoldsByLine[lid]) openHoldsByLine[lid] = [];
        openHoldsByLine[lid].push(h);
      });

    const revFilter = String(q.review_status || '').toLowerCase();
    const typeFilter = String(q.billing_type || '').toLowerCase();

    return all('SELECT * FROM rcm_billing_lines')
      .filter((bl) => Number(bl.clinic_id) === Number(clinicId))
      .map((bl) => {
        const clm = bl.claim_id ? claimsById[Number(bl.claim_id)] : null;
        const inv = bl.invoice_id ? invsById[Number(bl.invoice_id)] : null;
        let derivedReview = String(bl.review_status || '');
        if (!derivedReview) {
          if (bl.status === 'voided') derivedReview = 'voided';
          else if (clm) derivedReview = clm.status === 'paid' ? 'paid' : (clm.status === 'denied' ? 'denied' : (['submitted', 'clearinghouse_accepted', 'payer_received', 'adjudicated', 'partial_paid'].includes(clm.status) ? 'submitted' : 'on_claim'));
          else if (Number(bl.claim_eligible)) derivedReview = 'ready';
          else derivedReview = 'needs_correction';
        }
        return {
          ...bl,
          billing_type: bl.billing_type || 'insurance',
          review_status: derivedReview,
          client_name: (clientsById[Number(bl.client_id)] && clientsById[Number(bl.client_id)].name) || `Client #${bl.client_id}`,
          provider_name: (usersById[Number(bl.rendering_provider_id)] && usersById[Number(bl.rendering_provider_id)].name) || '',
          supervisor_name: (usersById[Number(bl.supervising_provider_id)] && usersById[Number(bl.supervising_provider_id)].name) || '',
          payer_name: (bl.billing_type === 'private_pay') ? 'Private Pay' : ((payersById[Number(bl.payer_id)] && payersById[Number(bl.payer_id)].name) || 'Unassigned'),
          authorization_number: (authsById[Number(bl.authorization_id)] && authsById[Number(bl.authorization_id)].auth_number) || '',
          claim_control_number: clm ? clm.control_number : '',
          claim_status: clm ? clm.status : '',
          invoice_number: inv ? inv.invoice_number : '',
          invoice_status: inv ? inv.status : '',
          modifiers: safeJsonParse(bl.modifiers_json, []),
          fee_schedule_snapshot: safeJsonParse(bl.fee_schedule_snapshot_json, {}),
          rule_version_snapshot: safeJsonParse(bl.rule_version_snapshot_json, []),
          open_holds: openHoldsByLine[Number(bl.id)] || []
        };
      })
      .filter((bl) => (!revFilter || revFilter === 'all' || bl.review_status === revFilter) && (!typeFilter || typeFilter === 'all' || bl.billing_type === typeFilter))
      .sort((a, b) => String(b.service_date || '').localeCompare(String(a.service_date || '')) || Number(b.id) - Number(a.id));
  }

  // ==================== ANALYTICS, FINANCIAL REPORTS & WORKBENCH OVERVIEW ====================
  function getFinancialReport(u) {
    const clinicId = resolveClinicId(u);
    seedDemoRcmIfNeeded(clinicId);
    const claims = all('SELECT * FROM rcm_claims').filter((c) => Number(c.clinic_id) === Number(clinicId) && c.status !== 'voided');
    const holds = all('SELECT * FROM rcm_billing_holds').filter((h) => Number(h.clinic_id) === Number(clinicId) && h.status === 'open');
    const denials = all('SELECT * FROM rcm_denials').filter((d) => Number(d.clinic_id) === Number(clinicId));
    const eras = all('SELECT * FROM rcm_era_imports').filter((e) => Number(e.clinic_id) === Number(clinicId));
    const allocs = all('SELECT * FROM rcm_payment_allocations').filter((a) => Number(a.clinic_id) === Number(clinicId));
    const invoices = pp.listInvoices(u, {}).filter((inv) => inv.status !== 'voided');
    const readyEntries = all('SELECT * FROM rcm_billing_lines').filter((bl) => Number(bl.clinic_id) === Number(clinicId) && !bl.claim_id && !bl.invoice_id && Number(bl.claim_eligible) === 1 && bl.status !== 'voided');

    const totalBilled = roundMoney(claims.reduce((s, c) => s + Number(c.total_charge || 0), 0));
    const totalExpected = roundMoney(claims.reduce((s, c) => s + Number(c.total_expected || 0), 0));
    const totalAllowed = roundMoney(claims.reduce((s, c) => s + Number(c.total_allowed || 0), 0));
    const totalPaid = roundMoney(claims.reduce((s, c) => s + Number(c.total_paid || 0), 0));
    const totalContractualAdj = roundMoney(claims.reduce((s, c) => s + Number(c.total_contractual_adj || 0), 0));
    const totalPatientResp = roundMoney(claims.reduce((s, c) => s + Number(c.total_patient_resp || 0), 0));
    const totalArBalance = roundMoney(claims.reduce((s, c) => s + Number(c.balance_due || 0), 0));
    const totalVariance = roundMoney(allocs.reduce((s, a) => s + Number(a.variance_amount || 0), 0));
    const openDenials = denials.filter((d) => !['resolved', 'written_off'].includes(d.status));
    const submittedOrBeyond = claims.filter((c) => !['draft', 'ready', 'on_hold'].includes(c.status));
    const cleanClaims = submittedOrBeyond.filter((c) => !['clearinghouse_rejected', 'denied'].includes(c.status));
    const cleanClaimRatePct = submittedOrBeyond.length ? Math.round((cleanClaims.length / submittedOrBeyond.length) * 100) : 100;
    const unmatchedExceptionsCount = eras.reduce((s, e) => s + (Number(e.unmatched_claims_count) || 0), 0);

    const ppInvoiced = roundMoney(invoices.reduce((s, i) => s + Number(i.total_amount || 0), 0));
    const ppPaid = roundMoney(invoices.reduce((s, i) => s + Number(i.amount_paid || 0), 0));
    const ppArBalance = roundMoney(invoices.reduce((s, i) => s + Number(i.balance_due || 0), 0));
    const ppOverdueCount = invoices.filter((i) => i.status === 'overdue').length;

    const claimsByStatus = {};
    claims.forEach((c) => {
      const k = c.status || 'ready';
      if (!claimsByStatus[k]) claimsByStatus[k] = { status: k, count: 0, billed: 0, paid: 0, balance: 0 };
      claimsByStatus[k].count += 1;
      claimsByStatus[k].billed = roundMoney(claimsByStatus[k].billed + Number(c.total_charge || 0));
      claimsByStatus[k].paid = roundMoney(claimsByStatus[k].paid + Number(c.total_paid || 0));
      claimsByStatus[k].balance = roundMoney(claimsByStatus[k].balance + Number(c.balance_due || 0));
    });

    return {
      total_claims: claims.length,
      total_billed: totalBilled,
      total_expected: totalExpected,
      total_allowed: totalAllowed,
      total_paid: totalPaid,
      total_contractual_adj: totalContractualAdj,
      total_patient_resp: totalPatientResp,
      total_ar_balance: totalArBalance,
      insurance_ar_balance: totalArBalance,
      private_pay_invoiced: ppInvoiced,
      private_pay_paid: ppPaid,
      private_pay_ar_balance: ppArBalance,
      private_pay_overdue_count: ppOverdueCount,
      combined_collected: roundMoney(totalPaid + ppPaid),
      combined_ar_balance: roundMoney(totalArBalance + ppArBalance),
      ready_to_bill_count: readyEntries.length,
      ready_to_bill_value: roundMoney(readyEntries.reduce((s, b) => s + Number(b.charge_amount || 0), 0)),
      claims_by_status: Object.values(claimsByStatus),
      contract_variance: totalVariance,
      clean_claim_rate_pct: cleanClaimRatePct,
      open_holds_count: holds.length,
      open_denials_count: openDenials.length,
      open_denials_amount: roundMoney(openDenials.reduce((s, d) => s + Number(d.denied_amount || 0), 0)),
      era_imports_count: eras.length,
      unmatched_exceptions_count: unmatchedExceptionsCount
    };
  }

  function getPayerPerformance(u) {
    const clinicId = resolveClinicId(u);
    seedDemoRcmIfNeeded(clinicId);
    const payers = all('SELECT * FROM rcm_payers').filter((p) => Number(p.clinic_id) === Number(clinicId));
    const claims = all('SELECT * FROM rcm_claims').filter((c) => Number(c.clinic_id) === Number(clinicId) && c.status !== 'voided');
    const denials = all('SELECT * FROM rcm_denials').filter((d) => Number(d.clinic_id) === Number(clinicId));

    return payers.map((p) => {
      const pClaims = claims.filter((c) => Number(c.payer_id) === Number(p.id));
      const pClaimIds = new Set(pClaims.map((c) => Number(c.id)));
      const pDenials = denials.filter((d) => pClaimIds.has(Number(d.claim_id)));
      const billed = roundMoney(pClaims.reduce((s, c) => s + Number(c.total_charge || 0), 0));
      const paid = roundMoney(pClaims.reduce((s, c) => s + Number(c.total_paid || 0), 0));
      const ar = roundMoney(pClaims.reduce((s, c) => s + Number(c.balance_due || 0), 0));
      return {
        payer_id: p.id,
        payer_uuid: p.uuid,
        payer_name: p.name,
        payer_type: p.payer_type,
        claims_count: pClaims.length,
        total_billed: billed,
        total_paid: paid,
        ar_balance: ar,
        denials_count: pDenials.length,
        denial_rate_pct: pClaims.length ? Math.round((pDenials.length / pClaims.length) * 100) : 0,
        collection_rate_pct: billed > 0 ? Math.round((paid / billed) * 100) : 0
      };
    });
  }

  function getWorkbenchOverview(u, opts = {}) {
    const clinicId = resolveClinicId(u);
    seedDemoRcmIfNeeded(clinicId);
    if (opts.autoSync !== false) {
      syncCompletedSessionsToBillingEntries(u, clinicId);
    }

    const clients = all('SELECT id,name,diagnosis,status,clinic_id FROM clients').filter((c) => Number(c.clinic_id || 1) === Number(clinicId) && String(c.status || 'active') !== 'archived');
    const clientsById = Object.fromEntries(clients.map((c) => [Number(c.id), c]));
    const billingEntries = listBillingEntries(u, { sync: '0' });
    const readyBillingLines = billingEntries.filter((bl) => !bl.claim_id && !bl.invoice_id && bl.status !== 'voided');

    const eras = all('SELECT * FROM rcm_era_imports')
      .filter((e) => Number(e.clinic_id) === Number(clinicId))
      .sort((a, b) => String(b.imported_at || '').localeCompare(String(a.imported_at || '')))
      .map((e) => ({ ...e, unmatched_exceptions: safeJsonParse(e.unmatched_exceptions_json, []) }));
    const payments = all('SELECT * FROM rcm_payments')
      .filter((p) => Number(p.clinic_id) === Number(clinicId))
      .sort((a, b) => String(b.posted_at || '').localeCompare(String(a.posted_at || '')));
    const eligibilityChecks = all('SELECT * FROM rcm_eligibility_checks')
      .filter((e) => Number(e.clinic_id) === Number(clinicId))
      .sort((a, b) => String(b.checked_at || '').localeCompare(String(a.checked_at || '')))
      .slice(0, 20)
      .map((e) => ({
        ...e,
        client_name: (clientsById[Number(e.client_id)] && clientsById[Number(e.client_id)].name) || `Client #${e.client_id}`,
        warnings: safeJsonParse(e.warnings_json, [])
      }));
    const events = all('SELECT * FROM rcm_domain_events')
      .filter((e) => Number(e.clinic_id) === Number(clinicId))
      .sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')))
      .slice(0, 40)
      .map((e) => ({ ...e, payload: safeJsonParse(e.payload_json, {}) }));

    const authorizations = listAuthorizations(u, {});
    const patientInsurances = listPatientInsurance(u, {});
    const clientBillingProfiles = pp.listClientBillingProfiles(u, patientInsurances, authorizations);
    const invoices = pp.listInvoices(u, {});
    const authWarnings = authorizations.filter((a) => a.has_warning);

    return {
      financial: getFinancialReport(u),
      payerPerformance: getPayerPerformance(u),
      unbilledSessions: [],
      billingEntries,
      readyBillingLines,
      holds: listBillingHolds(u, { status: 'all' }),
      claims: listClaims(u, {}),
      eras,
      payments,
      denials: listDenials(u, {}),
      authorizations,
      authWarnings,
      patientInsurances,
      clientBillingProfiles,
      invoices,
      eligibilityChecks,
      payersBundle: listPayers(u),
      feeSchedules: listFeeSchedules(u, {}),
      payerRules: listPayerRules(u, {}),
      clients,
      providers: all('SELECT id,name,role,clinic_id,status FROM users')
        .filter((usr) => ['RBT', 'BCBA'].includes(usr.role) && String(usr.status || 'active') !== 'disabled' && Number(usr.clinic_id || 1) === Number(clinicId))
        .map(({ id, name, role }) => ({ id, name, role })),
      events,
      canWriteFinancial: ['OWNER', 'ADMIN', 'BILLER', 'SUPER_ADMIN'].includes(u.role),
      canApproveOverrides: ['OWNER', 'ADMIN', 'SUPER_ADMIN'].includes(u.role)
    };
  }

  return {
    seedDemoRcmIfNeeded,
    listPayers,
    createPayer,
    listPlans,
    createPlan,
    listContracts,
    createContract,
    listFeeSchedules,
    createFeeSchedule,
    listPayerRules,
    createPayerRule,
    approvePayerRule,
    listPatientInsurance,
    createPatientInsurance,
    runEligibility,
    listAuthorizations,
    createAuthorization,
    getAuthorizationBalance,
    recordAuthLedgerEvent,
    validateBillingPayload,
    billSession,
    syncCompletedSessionsToBillingEntries,
    listBillingEntries,
    revalidateBillingEntry,
    overrideAuthorizationHold,
    listBillingHolds,
    resolveBillingHold,
    listClaims,
    createClaim,
    submitClaim,
    processSandboxAcknowledgments,
    voidClaim,
    correctClaim,
    importEra835,
    postManualPayment,
    reversePayment,
    listDenials,
    updateDenial,
    getFinancialReport,
    getPayerPerformance,
    getWorkbenchOverview,
    listClientBillingProfiles: (u) => pp.listClientBillingProfiles(u, listPatientInsurance(u, {}), listAuthorizations(u, {})),
    upsertClientBillingProfile: pp.upsertClientBillingProfile,
    listInvoices: pp.listInvoices,
    createInvoice: pp.createInvoice,
    sendInvoice: pp.sendInvoice,
    recordInvoicePayment: pp.recordInvoicePayment,
    voidInvoice: pp.voidInvoice,
    exportReportCsv: (u, type) => ({
      type: String(type || 'claims'),
      csv: pp.buildCsvExport(type, getWorkbenchOverview(u))
    }),
    findClaimById: (u, idOrUuid) => {
      const clinicId = resolveClinicId(u);
      const clm = findRowByIdOrUuid('rcm_claims', idOrUuid, clinicId);
      if (!clm) bad(404, 'Claim not found in your clinic.');
      return hydrateClaim(clm, clinicId);
    }
  };
}

module.exports = { createRcmService };
