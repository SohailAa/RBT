// Centralized Deterministic Multi-Payer Rules Engine (RCM 1.0 - Section 5)
// Strictly versioned, effective-dated, approved-only rules. Zero payer-specific if/else hacks.
// Evaluation order:
//   1. Resolve payer, plan & contract for date of service
//   2. Load approved rule version(s) effective on date of service (draft rules never run in production)
//   3. Validate coverage & ABA benefit
//   4. Validate authorization & available units
//   5. Validate provider, CPT, modifiers & POS
//   6. Calculate billable units & contracted charge from effective fee schedule
//   7. Validate documentation, timely filing, COB & duplicate service
//   8. Return claim-ready result or structured blocking/warning billing holds

const {
  ABA_CPT_CATALOG,
  CMS_POS_CATALOG,
  roundMoney,
  roundUnits,
  safeJsonParse
} = require('./schema');

const VALID_CPT_SET = new Set(ABA_CPT_CATALOG.map((c) => c.code));
const VALID_POS_SET = new Set(CMS_POS_CATALOG.map((p) => p.code));

function isDateInRange(dos, from, to) {
  const d = String(dos || '').slice(0, 10);
  if (!d) return false;
  const f = String(from || '').slice(0, 10);
  const t = String(to || '').slice(0, 10);
  if (f && d < f) return false;
  if (t && d > t) return false;
  return true;
}

function daysBetween(startIso, endIso) {
  const a = new Date(`${String(startIso || '').slice(0, 10)}T00:00:00Z`).getTime();
  const b = new Date(`${String(endIso || '').slice(0, 10)}T00:00:00Z`).getTime();
  if (!Number.isFinite(a) || !Number.isFinite(b)) return 0;
  return Math.floor((b - a) / 86400000);
}

/**
 * Deterministic contracted unit conversion (RCM-010).
 * Supports cms_8_min (CMS 8-minute midpoint rule), 15_min_floor (full 15m increments),
 * 15_min_exact (decimal quarter-hours), and 60_min_hour (hourly units).
 */
function calculateBillableUnits(durationMinutes, unitType = '15_min', unitRule = 'cms_8_min') {
  const mins = Math.max(0, Number(durationMinutes) || 0);
  if (mins <= 0) return 0;
  const uType = String(unitType || '15_min').toLowerCase();
  const rule = String(unitRule || 'cms_8_min').toLowerCase();

  if (uType === 'hour' || uType === '60_min' || rule === '60_min_hour') {
    return roundUnits(mins / 60);
  }
  if (uType === 'encounter' || uType === 'session' || rule === 'per_session') {
    return 1;
  }
  // Standard 15-minute ABA CPT units
  if (rule === '15_min_floor') {
    return Math.floor(mins / 15);
  }
  if (rule === '15_min_exact') {
    return roundUnits(mins / 15);
  }
  // Default CMS 8-minute rule: < 8 min = 0 units, 8-22 = 1, 23-37 = 2, ...
  if (mins < 8) return 0;
  return Math.floor((mins + 7) / 15);
}

/**
 * Resolve active fee schedule matching contract + CPT + modifier + provider_type + POS on service_date.
 * Returns the most specific match (exact modifier + exact provider_type + exact POS wins over wildcard/blank).
 */
function resolveEffectiveFeeSchedule(feeSchedules, { contractId, payerId, planId, cptCode, modifiers = [], providerType = 'RBT', placeOfService = '11', serviceDate }) {
  const modsUpper = (Array.isArray(modifiers) ? modifiers : []).map((m) => String(m || '').trim().toUpperCase()).filter(Boolean);
  const provUpper = String(providerType || 'RBT').trim().toUpperCase();
  const posStr = String(placeOfService || '11').trim();
  const cptStr = String(cptCode || '').trim();

  const candidates = (feeSchedules || []).filter((fs) => {
    if (String(fs.status || 'active') !== 'active') return false;
    if (contractId && Number(fs.contract_id) !== Number(contractId)) return false;
    if (!contractId && payerId && Number(fs.payer_id) !== Number(payerId)) return false;
    if (String(fs.cpt_code || '').trim() !== cptStr) return false;
    if (!isDateInRange(serviceDate, fs.effective_from, fs.effective_to)) return false;
    const fsMod = String(fs.modifier || '').trim().toUpperCase();
    if (fsMod && fsMod !== '*' && !modsUpper.includes(fsMod)) return false;
    const fsProv = String(fs.provider_type || '').trim().toUpperCase();
    if (fsProv && fsProv !== '*' && fsProv !== provUpper) return false;
    const fsPos = String(fs.place_of_service || '').trim();
    if (fsPos && fsPos !== '*' && fsPos !== posStr) return false;
    return true;
  });

  if (!candidates.length) return null;

  const score = (fs) => {
    let s = 0;
    if (contractId && Number(fs.contract_id) === Number(contractId)) s += 100;
    if (planId && Number(fs.plan_id) === Number(planId)) s += 20;
    if (String(fs.modifier || '').trim() && String(fs.modifier).trim() !== '*') s += 10;
    if (String(fs.provider_type || '').trim() && String(fs.provider_type).trim() !== '*') s += 8;
    if (String(fs.place_of_service || '').trim() && String(fs.place_of_service).trim() !== '*') s += 5;
    return s;
  };

  candidates.sort((a, b) => score(b) - score(a) || String(b.effective_from || '').localeCompare(String(a.effective_from || '')));
  return candidates[0];
}

/**
 * Load ONLY approved rules effective on serviceDate for this payer / plan / contract / CPT.
 * Draft or retired rules are strictly ignored so unapproved edits never affect production claims.
 */
function selectApprovedRules(allRules, { payerId, planId, contractId, cptCode, serviceDate }) {
  const cptStr = String(cptCode || '').trim();
  const matching = (allRules || []).filter((r) => {
    if (String(r.status || '').toLowerCase() !== 'approved') return false;
    if (Number(r.payer_id) !== Number(payerId)) return false;
    if (r.plan_id && planId && Number(r.plan_id) !== Number(planId)) return false;
    if (r.contract_id && contractId && Number(r.contract_id) !== Number(contractId)) return false;
    const sc = String(r.service_code || '*').trim();
    if (sc !== '*' && sc !== cptStr) return false;
    if (!isDateInRange(serviceDate, r.effective_from, r.effective_to)) return false;
    return true;
  });
  // Keep latest approved version per (category, service_code, action)
  const latestByKey = new Map();
  matching.forEach((r) => {
    const key = `${r.category}|${r.service_code || '*'}|${r.action || 'validate'}`;
    const prev = latestByKey.get(key);
    if (!prev || Number(r.version) > Number(prev.version) || Number(r.id) > Number(prev.id)) {
      latestByKey.set(key, r);
    }
  });
  return Array.from(latestByKey.values());
}

/**
 * Execute the full 8-step deterministic billing validation pipeline.
 */
function evaluateBillingLine(input) {
  const {
    serviceDate,
    durationMinutes,
    cptCode,
    modifiers = [],
    diagnosisCode = 'F84.0',
    placeOfService = '11',
    todayIso = new Date().toISOString().slice(0, 10),
    patientInsurance = null,
    allPatientInsurances = [],
    payer = null,
    plan = null,
    contract = null,
    feeSchedules = [],
    payerRules = [],
    authorization = null,
    authorizationLine = null,
    authorizationBalance = null,
    renderingProvider = null,
    renderingProviderProfile = null,
    supervisingProvider = null,
    clinicalSession = null,
    existingBillingLines = [],
    currentBillingLineId = null,
    sourceMode = 'integrated_session'
  } = input;

  const holds = [];
  const passedChecks = [];
  const addHold = ({ category, reason_code, message, severity = 'blocking', hard_restriction = true, rule_id = null }) => {
    holds.push({
      category,
      reason_code,
      message,
      severity,
      hard_restriction: hard_restriction ? 1 : 0,
      rule_id
    });
  };

  // Step 1: Resolve payer, plan & contract for date of service
  if (!payer) {
    addHold({
      category: 'coverage',
      reason_code: 'PAYER_MISSING',
      message: 'No active insurance payer could be resolved for this patient on the date of service.',
      severity: 'blocking',
      hard_restriction: true
    });
  } else {
    passedChecks.push({ category: 'coverage', check: 'payer_resolved', detail: payer.name });
  }

  if (payer && (!contract || String(contract.status || 'active') !== 'active' || !isDateInRange(serviceDate, contract.effective_from, contract.effective_to))) {
    addHold({
      category: 'pricing',
      reason_code: 'CONTRACT_INACTIVE_OR_MISSING',
      message: `No active agency contract with ${payer.name} covers service date ${serviceDate}.`,
      severity: 'blocking',
      hard_restriction: true
    });
  } else if (contract) {
    passedChecks.push({ category: 'pricing', check: 'contract_effective', detail: contract.contract_reference || `Contract #${contract.id}` });
  }

  // Step 2: Load approved rule versions effective on DOS
  const activeRules = payer
    ? selectApprovedRules(payerRules, {
        payerId: payer.id,
        planId: plan ? plan.id : null,
        contractId: contract ? contract.id : null,
        cptCode,
        serviceDate
      })
    : [];

  const rulesByCategory = new Map();
  activeRules.forEach((r) => {
    const cat = String(r.category || '').toLowerCase();
    if (!rulesByCategory.has(cat)) rulesByCategory.set(cat, []);
    rulesByCategory.get(cat).push({ ...r, conditions: safeJsonParse(r.conditions_json, {}) });
  });

  const ruleVersionSnapshot = activeRules.map((r) => ({
    rule_id: r.uuid || String(r.id),
    category: r.category,
    service_code: r.service_code,
    version: Number(r.version) || 1,
    source_reference: r.source_reference || '',
    approved_by: r.approved_by || ''
  }));

  // Step 3: Validate coverage & ABA benefit
  if (!patientInsurance || String(patientInsurance.status || 'active') !== 'active') {
    addHold({
      category: 'coverage',
      reason_code: 'COVERAGE_MISSING',
      message: 'Patient has no active insurance policy record on file.',
      severity: 'blocking',
      hard_restriction: true
    });
  } else if (!isDateInRange(serviceDate, patientInsurance.effective_from, patientInsurance.effective_to)) {
    addHold({
      category: 'coverage',
      reason_code: 'COVERAGE_INACTIVE_ON_DOS',
      message: `Patient insurance policy (${patientInsurance.effective_from || '?'} to ${patientInsurance.effective_to || 'open'}) is not active on ${serviceDate}.`,
      severity: 'blocking',
      hard_restriction: true
    });
  } else {
    passedChecks.push({ category: 'coverage', check: 'policy_active_on_dos', detail: `COB #${patientInsurance.cob_order || 1}` });
  }

  const benefitRules = rulesByCategory.get('benefits') || [];
  const requireAbaBenefit = benefitRules.some((r) => r.conditions.aba_benefit_verified_required === true);
  if (patientInsurance && !Number(patientInsurance.aba_benefit_verified)) {
    addHold({
      category: 'benefits',
      reason_code: 'ABA_BENEFIT_UNVERIFIED',
      message: 'ABA therapy benefit has not been explicitly verified on this policy (active eligibility alone does not guarantee ABA coverage).',
      severity: requireAbaBenefit ? 'blocking' : 'warning',
      hard_restriction: requireAbaBenefit
    });
  } else if (patientInsurance) {
    passedChecks.push({ category: 'benefits', check: 'aba_benefit_verified', detail: 'Verified' });
  }

  // Step 5a (pre-pricing): CPT, modifiers, POS, Provider
  const cptStr = String(cptCode || '').trim();
  const modsUpper = (Array.isArray(modifiers) ? modifiers : []).map((m) => String(m || '').trim().toUpperCase()).filter(Boolean);
  const posStr = String(placeOfService || '').trim();

  if (!VALID_CPT_SET.has(cptStr)) {
    addHold({
      category: 'coding',
      reason_code: 'INVALID_CPT_CODE',
      message: `Service code "${cptStr}" is not in the approved ABA CPT/HCPCS reference catalog.`,
      severity: 'blocking',
      hard_restriction: true
    });
  } else {
    passedChecks.push({ category: 'coding', check: 'cpt_valid', detail: cptStr });
  }

  if (!diagnosisCode || !/^[A-TV-Z][0-9][0-9A-Z](\.[0-9A-Z]{1,4})?$/i.test(String(diagnosisCode).trim())) {
    addHold({
      category: 'coding',
      reason_code: 'INVALID_DIAGNOSIS_CODE',
      message: `Primary ICD-10 diagnosis code "${diagnosisCode || ''}" is missing or malformed (e.g., F84.0).`,
      severity: 'blocking',
      hard_restriction: true
    });
  } else {
    passedChecks.push({ category: 'coding', check: 'diagnosis_valid', detail: diagnosisCode });
  }

  // Evaluate payer-specific coding rules (e.g. required modifiers for CPT/POS)
  (rulesByCategory.get('coding') || []).forEach((r) => {
    const cond = r.conditions || {};
    if (Array.isArray(cond.required_modifiers) && cond.required_modifiers.length) {
      const missingMods = cond.required_modifiers.filter((m) => !modsUpper.includes(String(m).toUpperCase()));
      if (missingMods.length) {
        addHold({
          category: 'coding',
          reason_code: 'REQUIRED_MODIFIER_MISSING',
          message: `Payer rule v${r.version} requires modifier(s) ${missingMods.join(', ')} for CPT ${cptStr}.`,
          severity: r.severity || 'blocking',
          hard_restriction: Number(r.hard_restriction) !== 0,
          rule_id: r.uuid
        });
      }
    }
    if (cond.telehealth_modifier && ['02', '10'].includes(posStr) && !modsUpper.includes(String(cond.telehealth_modifier).toUpperCase())) {
      addHold({
        category: 'coding',
        reason_code: 'TELEHEALTH_MODIFIER_MISSING',
        message: `Payer rule v${r.version} requires modifier ${cond.telehealth_modifier} for Telehealth POS ${posStr}.`,
        severity: r.severity || 'blocking',
        hard_restriction: Number(r.hard_restriction) !== 0,
        rule_id: r.uuid
      });
    }
  });

  // Location / POS validation
  if (!VALID_POS_SET.has(posStr)) {
    addHold({
      category: 'location',
      reason_code: 'INVALID_POS',
      message: `Place of Service "${posStr}" is not a valid CMS POS code.`,
      severity: 'blocking',
      hard_restriction: true
    });
  } else {
    let posBlocked = false;
    (rulesByCategory.get('location') || []).forEach((r) => {
      const allowed = r.conditions && Array.isArray(r.conditions.allowed_pos) ? r.conditions.allowed_pos.map(String) : null;
      if (allowed && allowed.length && !allowed.includes(posStr)) {
        posBlocked = true;
        addHold({
          category: 'location',
          reason_code: 'POS_NOT_ALLOWED_BY_PAYER',
          message: `POS ${posStr} is not permitted under payer rule v${r.version} (allowed: ${allowed.join(', ')}).`,
          severity: r.severity || 'blocking',
          hard_restriction: Number(r.hard_restriction) !== 0,
          rule_id: r.uuid
        });
      }
    });
    if (!posBlocked) passedChecks.push({ category: 'location', check: 'pos_valid', detail: `POS ${posStr}` });
  }

  // Provider validation (NPI, credentials, payer enrollment, supervising BCBA)
  const providerType = (renderingProviderProfile && renderingProviderProfile.role_template) || (renderingProvider && renderingProvider.role) || 'RBT';
  if (!renderingProvider) {
    addHold({
      category: 'provider',
      reason_code: 'PROVIDER_MISSING',
      message: 'Rendering clinician is required on every billable service line.',
      severity: 'blocking',
      hard_restriction: true
    });
  } else {
    const provRules = rulesByCategory.get('provider') || [];
    const npiRequired = provRules.length ? provRules.some((r) => r.conditions.npi_required !== false) : true;
    const enrollmentRequired = provRules.some((r) => r.conditions.payer_enrollment_required === true);
    const npiVal = String((renderingProviderProfile && renderingProviderProfile.npi_number) || '').replace(/\D/g, '');
    if (npiRequired && npiVal.length !== 10 && providerType === 'BCBA') {
      addHold({
        category: 'provider',
        reason_code: 'PROVIDER_NPI_INVALID',
        message: `Rendering QHP (${renderingProvider.name}) is missing a valid 10-digit NPI on their Clinical Staff Profile.`,
        severity: 'blocking',
        hard_restriction: true
      });
    } else if (npiRequired && npiVal.length !== 10 && providerType === 'RBT' && provRules.some((r) => r.conditions.rbt_npi_required === true)) {
      addHold({
        category: 'provider',
        reason_code: 'RBT_NPI_REQUIRED',
        message: `Payer requires rendering RBT (${renderingProvider.name}) to have a 10-digit NPI on file.`,
        severity: 'blocking',
        hard_restriction: true
      });
    }
    if (renderingProviderProfile && String(renderingProviderProfile.cert_status || '') === 'expired') {
      addHold({
        category: 'provider',
        reason_code: 'PROVIDER_CREDENTIAL_EXPIRED',
        message: `Rendering provider ${renderingProvider.name} has an expired professional credential.`,
        severity: 'blocking',
        hard_restriction: true
      });
    }
    if (enrollmentRequired && renderingProviderProfile && !['enrolled_active', 'not_required'].includes(String(renderingProviderProfile.payer_enrollment_status || ''))) {
      addHold({
        category: 'provider',
        reason_code: 'PROVIDER_NOT_ENROLLED_WITH_PAYER',
        message: `Provider ${renderingProvider.name} payer enrollment status is "${renderingProviderProfile.payer_enrollment_status || 'pending'}", not active/enrolled.`,
        severity: 'blocking',
        hard_restriction: true
      });
    }
    if (providerType === 'RBT' && !supervisingProvider && !(renderingProviderProfile && renderingProviderProfile.supervising_bcba_id)) {
      addHold({
        category: 'provider',
        reason_code: 'SUPERVISING_BCBA_MISSING',
        message: `RBT rendering provider ${renderingProvider.name} requires an assigned supervising BCBA.`,
        severity: 'blocking',
        hard_restriction: true
      });
    }
    if (!holds.some((h) => h.category === 'provider')) {
      passedChecks.push({ category: 'provider', check: 'provider_qualified', detail: `${renderingProvider.name} (${providerType})` });
    }
  }

  // Step 6: Resolve effective contracted fee schedule & calculate billable units
  const matchedFee = resolveEffectiveFeeSchedule(feeSchedules, {
    contractId: contract ? contract.id : null,
    payerId: payer ? payer.id : null,
    planId: plan ? plan.id : null,
    cptCode: cptStr,
    modifiers: modsUpper,
    providerType,
    placeOfService: posStr,
    serviceDate
  });

  const unitRules = rulesByCategory.get('units') || [];
  const ruleUnitMethod = (unitRules[0] && unitRules[0].conditions && unitRules[0].conditions.unit_rule) || null;
  const unitType = (matchedFee && matchedFee.unit_type) || '15_min';
  const unitRuleApplied = ruleUnitMethod || (matchedFee && matchedFee.unit_rule) || 'cms_8_min';
  const calculatedUnits = calculateBillableUnits(durationMinutes, unitType, unitRuleApplied);

  if (calculatedUnits <= 0) {
    addHold({
      category: 'units',
      reason_code: 'ZERO_BILLABLE_UNITS',
      message: `Session duration (${durationMinutes} min) yields 0 billable units under "${unitRuleApplied}".`,
      severity: 'blocking',
      hard_restriction: true
    });
  } else {
    let unitBlocked = false;
    unitRules.forEach((r) => {
      const maxPerSession = Number(r.conditions && r.conditions.max_units_per_session) || 0;
      if (maxPerSession > 0 && calculatedUnits > maxPerSession) {
        unitBlocked = true;
        addHold({
          category: 'units',
          reason_code: 'MAX_SESSION_UNITS_EXCEEDED',
          message: `Calculated ${calculatedUnits} units exceeds payer limit of ${maxPerSession} units per session (rule v${r.version}).`,
          severity: r.severity || 'blocking',
          hard_restriction: Number(r.hard_restriction) !== 0,
          rule_id: r.uuid
        });
      }
    });
    if (!unitBlocked) {
      passedChecks.push({ category: 'units', check: 'units_calculated', detail: `${calculatedUnits} units (${unitRuleApplied})` });
    }
  }

  let contractedRate = 0;
  let chargeAmount = 0;
  let feeScheduleSnapshot = {};
  if (!matchedFee) {
    addHold({
      category: 'pricing',
      reason_code: 'FEE_SCHEDULE_MISSING',
      message: `No active fee schedule rate found for CPT ${cptStr} (${providerType}, POS ${posStr}) on ${serviceDate}. Rates are never hardcoded.`,
      severity: 'blocking',
      hard_restriction: true
    });
  } else {
    contractedRate = roundMoney(matchedFee.rate);
    chargeAmount = roundMoney(calculatedUnits * contractedRate);
    feeScheduleSnapshot = {
      fee_schedule_id: matchedFee.id,
      fee_schedule_uuid: matchedFee.uuid,
      contract_id: matchedFee.contract_id,
      cpt_code: matchedFee.cpt_code,
      modifier: matchedFee.modifier || '',
      provider_type: matchedFee.provider_type || '',
      place_of_service: matchedFee.place_of_service || '',
      rate: contractedRate,
      unit_type: matchedFee.unit_type || '15_min',
      unit_rule: unitRuleApplied,
      effective_from: matchedFee.effective_from || '',
      effective_to: matchedFee.effective_to || ''
    };
    passedChecks.push({ category: 'pricing', check: 'fee_schedule_matched', detail: `$${contractedRate.toFixed(2)}/${unitType} -> $${chargeAmount.toFixed(2)}` });
  }

  // Step 4: Validate authorization & transactional available units
  const authRules = rulesByCategory.get('authorization') || [];
  const authRequired = authRules.length ? authRules.some((r) => r.conditions.authorization_required !== false) : true;
  if (authRequired) {
    if (!authorization || String(authorization.status || '') !== 'active') {
      addHold({
        category: 'authorization',
        reason_code: 'AUTHORIZATION_MISSING',
        message: `Active prior authorization is required for CPT ${cptStr} with ${payer ? payer.name : 'payer'}.`,
        severity: 'blocking',
        hard_restriction: true
      });
    } else if (!isDateInRange(serviceDate, authorization.effective_from, authorization.effective_to)) {
      addHold({
        category: 'authorization',
        reason_code: 'AUTHORIZATION_DATE_OUT_OF_RANGE',
        message: `Authorization ${authorization.auth_number} (${authorization.effective_from} to ${authorization.effective_to}) does not cover service date ${serviceDate}.`,
        severity: 'blocking',
        hard_restriction: true
      });
    } else if (!authorizationLine || String(authorizationLine.cpt_code || '') !== cptStr) {
      addHold({
        category: 'authorization',
        reason_code: 'AUTHORIZATION_CPT_MISMATCH',
        message: `Authorization ${authorization.auth_number} has no approved service line for CPT ${cptStr}.`,
        severity: 'blocking',
        hard_restriction: true
      });
    } else {
      const avail = authorizationBalance ? Number(authorizationBalance.available_units) : 0;
      if (calculatedUnits > avail) {
        addHold({
          category: 'authorization',
          reason_code: 'AUTHORIZATION_UNITS_EXCEEDED',
          message: `Insufficient available authorization units on ${authorization.auth_number} for CPT ${cptStr}: need ${calculatedUnits}, only ${avail} available.`,
          severity: 'blocking',
          hard_restriction: true
        });
      } else {
        passedChecks.push({ category: 'authorization', check: 'authorization_valid', detail: `${authorization.auth_number} (${avail} avail)` });
      }
    }
  }

  // Step 7a: Documentation & signature validation
  const docRules = rulesByCategory.get('documentation') || [];
  const requireSignedNote = docRules.length ? docRules.some((r) => r.conditions.signed_note_required !== false) : true;
  if (sourceMode === 'integrated_session') {
    if (!clinicalSession) {
      addHold({
        category: 'documentation',
        reason_code: 'CLINICAL_SESSION_NOT_FOUND',
        message: 'Linked clinical session record was not found.',
        severity: 'blocking',
        hard_restriction: true
      });
    } else {
      if (!clinicalSession.end) {
        addHold({
          category: 'documentation',
          reason_code: 'SESSION_IN_PROGRESS',
          message: 'Clinical session has not been completed/ended yet.',
          severity: 'blocking',
          hard_restriction: true
        });
      }
      if (requireSignedNote && String(clinicalSession.note_status || '') !== 'signed') {
        addHold({
          category: 'documentation',
          reason_code: 'NOTE_SIGNATURE_REQUIRED',
          message: `Clinical session note status is "${clinicalSession.note_status || 'none'}". BCBA co-signature is required before claim generation.`,
          severity: 'blocking',
          hard_restriction: true
        });
      } else {
        passedChecks.push({ category: 'documentation', check: 'clinical_note_signed', detail: clinicalSession.signed_by || 'Signed' });
      }
    }
  } else {
    passedChecks.push({ category: 'documentation', check: 'standalone_attestation', detail: 'Standalone source' });
  }

  // Step 7b: Timely filing deadline validation
  const filingDays = Number((contract && contract.timely_filing_days) || (payer && payer.timely_filing_days) || 180);
  const ageDays = daysBetween(serviceDate, todayIso);
  if (ageDays > filingDays) {
    addHold({
      category: 'filing',
      reason_code: 'TIMELY_FILING_EXPIRED',
      message: `Service date ${serviceDate} is ${ageDays} days old, exceeding the ${filingDays}-day timely filing deadline.`,
      severity: 'blocking',
      hard_restriction: true
    });
  } else {
    passedChecks.push({ category: 'filing', check: 'within_timely_filing', detail: `${Math.max(0, filingDays - ageDays)}d remaining` });
  }

  // Step 7c: Coordination of Benefits (COB) check
  const activePolicies = (allPatientInsurances || []).filter((pi) => String(pi.status || 'active') === 'active' && isDateInRange(serviceDate, pi.effective_from, pi.effective_to));
  if (patientInsurance && Number(patientInsurance.cob_order) > 1 && activePolicies.some((pi) => Number(pi.cob_order) === 1)) {
    addHold({
      category: 'cob',
      reason_code: 'PRIMARY_COB_MUST_BILL_FIRST',
      message: 'Selected policy is Secondary (COB #2) while an active Primary (COB #1) policy exists. Bill primary payer first.',
      severity: 'blocking',
      hard_restriction: true
    });
  } else {
    passedChecks.push({ category: 'cob', check: 'cob_order_valid', detail: patientInsurance ? `COB #${patientInsurance.cob_order || 1}` : 'Single' });
  }

  // Step 7d: Duplicate service detection (ignore voided, cancelled, superseded, or failed on_hold attempts)
  const dup = (existingBillingLines || []).find((bl) => {
    if (currentBillingLineId && Number(bl.id) === Number(currentBillingLineId)) return false;
    if (['voided', 'cancelled', 'on_hold', 'superseded'].includes(String(bl.status || ''))) return false;
    if (clinicalSession && bl.session_id && Number(bl.session_id) === Number(clinicalSession.id) && String(bl.cpt_code) === cptStr) {
      return true;
    }
    return String(bl.service_date || '').slice(0, 10) === String(serviceDate || '').slice(0, 10) &&
      String(bl.cpt_code || '') === cptStr &&
      Number(bl.rendering_provider_id || 0) === Number((renderingProvider && renderingProvider.id) || 0) &&
      Number(bl.duration_minutes || 0) === Number(durationMinutes || 0);
  });
  if (dup) {
    addHold({
      category: 'duplicate',
      reason_code: 'DUPLICATE_SERVICE_DETECTED',
      message: `Duplicate service detected for CPT ${cptStr} on ${serviceDate} (matches billing line #${dup.id}${dup.claim_id ? ` on claim #${dup.claim_id}` : ''}).`,
      severity: 'blocking',
      hard_restriction: true
    });
  } else {
    passedChecks.push({ category: 'duplicate', check: 'no_duplicate_service', detail: 'Unique' });
  }

  const blockingHolds = holds.filter((h) => h.severity === 'blocking');
  const warningHolds = holds.filter((h) => h.severity !== 'blocking');
  const claimEligible = blockingHolds.length === 0;

  return {
    validation_status: claimEligible ? (warningHolds.length ? 'validated_with_warnings' : 'validated') : 'on_hold',
    claim_eligible: claimEligible,
    calculated_units: calculatedUnits,
    unit_type: unitType,
    unit_rule_applied: unitRuleApplied,
    contracted_rate: contractedRate,
    charge_amount: chargeAmount,
    fee_schedule_id: matchedFee ? matchedFee.id : null,
    fee_schedule_snapshot: feeScheduleSnapshot,
    rule_version_snapshot: ruleVersionSnapshot,
    passed_checks: passedChecks,
    holds,
    blocking_count: blockingHolds.length,
    warning_count: warningHolds.length
  };
}

module.exports = {
  isDateInRange,
  daysBetween,
  calculateBillableUnits,
  resolveEffectiveFeeSchedule,
  selectApprovedRules,
  evaluateBillingLine
};
