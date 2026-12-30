// Replaceable Clearinghouse Adapter Interface (RCM 1.0 - Section 2)
// Supports Office Ally (Pilot Candidate) and Availity (Secondary Candidate).
// Payer routing IDs are ALWAYS resolved dynamically from the adapter's payer directory — never hardcoded in claim code.

const crypto = require('crypto');
const { generate270, parse271, parse999, parse277CA, buildSandbox835 } = require('./x12');
const { safeJsonParse } = require('./schema');

const ADAPTER_REGISTRY = {
  office_ally_sandbox: {
    id: 'office_ally_sandbox',
    vendor: 'Office Ally',
    role: 'Pilot Candidate',
    mode: 'sandbox',
    receiver_id: 'OFFICEALLY',
    supports: ['837P', '999', '277CA', '835', '270/271'],
    notes: 'Sandbox adapter mirroring Office Ally API/EDI submission, 999/277CA acks, and 835 ERA retrieval. Obtain commercial SaaS embedding & enrollment agreement before production switch.'
  },
  availity_sandbox: {
    id: 'availity_sandbox',
    vendor: 'Availity',
    role: 'Secondary Candidate',
    mode: 'sandbox',
    receiver_id: 'AVAILITY',
    supports: ['837P', '999', '277CA', '835', '270/271', '276/277', '278'],
    notes: 'Secondary sandbox adapter evaluating broader California plan connectivity (837/835/270/271/276/277/278).'
  }
};

function listAdapters() {
  return Object.values(ADAPTER_REGISTRY);
}

function getAdapter(adapterId) {
  const key = String(adapterId || 'office_ally_sandbox').trim();
  return ADAPTER_REGISTRY[key] || ADAPTER_REGISTRY.office_ally_sandbox;
}

/**
 * Resolve clearinghouse routing ID for a given payer, adapter, and transaction type
 * from the payer's clearinghouse directory configuration (never hardcoded in claim generator).
 */
function resolvePayerRoutingId(payer, adapterId, txType = '837P') {
  const adapter = getAdapter(adapterId);
  const routing = safeJsonParse(payer && payer.clearinghouse_routing_json, {});
  const byAdapter = routing[adapter.id] || routing[adapter.vendor.toLowerCase().replace(/\s+/g, '_')] || {};
  const txKey = String(txType || '837P').toUpperCase();
  const resolved = byAdapter[txKey] || byAdapter.default || byAdapter.payer_id || '';
  if (!resolved) {
    return {
      ok: false,
      payer_routing_id: '',
      error: `No ${adapter.vendor} ${txKey} routing ID is configured in the payer directory for "${(payer && payer.name) || 'Payer'}". Confirm routing with clearinghouse payer directory before submission.`
    };
  }
  return {
    ok: true,
    payer_routing_id: String(resolved),
    adapter_id: adapter.id,
    vendor: adapter.vendor,
    receiver_id: adapter.receiver_id
  };
}

/**
 * Execute X12 270/271 Eligibility Inquiry via sandbox adapter.
 */
function runEligibilityCheck({ adapterId = 'office_ally_sandbox', organization, patient, patientInsurance, payer, serviceDate }) {
  const adapter = getAdapter(adapterId);
  const routeCheck = resolvePayerRoutingId(payer, adapter.id, '270');
  const routingId = routeCheck.ok ? routeCheck.payer_routing_id : 'DIR-PENDING';
  const raw270 = generate270({
    organization,
    patient,
    patientInsurance,
    payer,
    clearinghousePayerId: routingId,
    serviceDate
  });

  const policyActive = Boolean(patientInsurance && String(patientInsurance.status || 'active') === 'active');
  const abaVerified = Boolean(patientInsurance && Number(patientInsurance.aba_benefit_verified));
  const now8 = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const segs271 = [
    `ISA*00*          *00*          *ZZ*${adapter.receiver_id.padEnd(15, ' ')}*ZZ*RBTSEPIA01     *${now8.slice(2)}*1200*^*00501*000000271*0*T*:`,
    `GS*HB*${adapter.receiver_id}*RBTSEPIA01*${now8}*1200*1*X*005010X279A1`,
    `ST*271*0001*005010X279A1`,
    `BHT*0022*11*ELIGRESP*${now8}*1200`,
    `HL*1**20*1`,
    `NM1*PR*2*${String((payer && payer.name) || 'PAYER').slice(0, 40)}*****PI*${routingId}`,
    `EB*${policyActive ? '1' : '6'}**30**${policyActive ? 'ACTIVE COVERAGE' : 'INACTIVE COVERAGE'}`,
    ...(abaVerified ? [`EB*1**MH**ABA BEHAVIORAL HEALTH BENEFIT ACTIVE`] : []),
    `EB*B**30****25.00`,
    `EB*C**30****500.00`,
    `EB*A**30*****0.20`,
    `SE*${abaVerified ? 10 : 9}*0001`,
    `GE*1*1`,
    `IEA*1*000000271`
  ];
  const raw271 = `${segs271.join('~\n')}~`;
  const normalized = parse271(raw271);
  if (!routeCheck.ok) {
    normalized.warnings.push(routeCheck.error);
  }
  return {
    adapter: adapter.id,
    vendor: adapter.vendor,
    mode: adapter.mode,
    routing_id: routingId,
    request_270_raw: raw270,
    response_271_raw: raw271,
    normalized
  };
}

/**
 * Submit an X12 837P claim payload through the selected clearinghouse adapter (sandbox).
 * Note: Successful submission means accepted by adapter transport — NOT payer adjudication or payment.
 */
function submitClaim837P({ adapterId = 'office_ally_sandbox', claim, edi837, payer, submissionMode = 'sandbox' }) {
  const adapter = getAdapter(adapterId);
  const routeCheck = resolvePayerRoutingId(payer, adapter.id, '837P');
  if (!routeCheck.ok) {
    return {
      ok: false,
      adapter: adapter.id,
      error: routeCheck.error
    };
  }
  const externalRef = `${adapter.receiver_id.slice(0, 3)}-${Date.now().toString(36).toUpperCase()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
  const submittedAt = new Date().toISOString();
  const hasSyntaxError = !String(edi837 || '').includes('ST*837*') || !String(edi837 || '').includes('CLM*');
  return {
    ok: !hasSyntaxError,
    adapter: adapter.id,
    vendor: adapter.vendor,
    submission_mode: submissionMode === 'production' ? 'sandbox' : submissionMode, // enforce sandbox until certified
    clearinghouse_payer_id: routeCheck.payer_routing_id,
    external_reference: externalRef,
    status: hasSyntaxError ? 'clearinghouse_rejected' : 'submitted',
    submitted_at: submittedAt,
    transport_note: 'Submitted to clearinghouse sandbox adapter. Await 999 / 277CA acknowledgments and 835 ERA for payer adjudication.'
  };
}

/**
 * Generate realistic sandbox 999 and 277CA acknowledgments for a submitted claim.
 */
function generateSandboxAcknowledgments({ adapterId = 'office_ally_sandbox', claim, accept = true }) {
  const adapter = getAdapter(adapterId);
  const now8 = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const pccn = `PCCN${now8}${String(claim.id || 1).padStart(4, '0')}`;
  const raw999 = [
    `ST*999*0001*005010X231A1`,
    `AK1*HC*1*005010X222A1`,
    `AK2*837*0001`,
    ...(accept ? [] : [`IK3*CLM*14**8`]),
    `AK5*${accept ? 'A' : 'R'}`,
    `AK9*${accept ? 'A' : 'R'}*1*1*${accept ? '1' : '0'}`,
    `SE*${accept ? 6 : 7}*0001`
  ].join('~\n') + '~';

  const raw277 = [
    `ST*277*0001*005010X214`,
    `BHT*0085*08*ACK-${claim.control_number}*${now8}*1200*TH`,
    `NM1*PR*2*${adapter.vendor}`,
    `TRN*2*${claim.control_number}`,
    `STC*${accept ? 'A2:20' : 'A7:128'}*${now8}*${accept ? 'WQ' : 'U'}*${Number(claim.total_charge || 0).toFixed(2)}`,
    ...(accept ? [`REF*1K*${pccn}`] : []),
    `SE*${accept ? 7 : 6}*0001`
  ].join('~\n') + '~';

  return {
    ack999: { raw: raw999, parsed: parse999(raw999) },
    ack277CA: { raw: raw277, parsed: parse277CA(raw277) }
  };
}

module.exports = {
  listAdapters,
  getAdapter,
  resolvePayerRoutingId,
  runEligibilityCheck,
  submitClaim837P,
  generateSandboxAcknowledgments,
  buildSandbox835
};
