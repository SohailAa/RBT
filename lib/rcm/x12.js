// ANSI X12 EDI Generators & Parsers for Multi-Payer ABA RCM 1.0
// Implements standards-aligned structures for:
//   - X12 837P (005010X222A1) Professional Claims (Original, Corrected Freq 7, Void Freq 8)
//   - X12 270 / 271 (005010X279A1) Eligibility Inquiry & Normalized Response
//   - X12 999 Functional Acknowledgment & X12 277CA Claim Acknowledgment
//   - X12 835 (005010X221A1) Electronic Remittance Advice (ERA) Parser & Sandbox Builder

const { roundMoney, CARC_CATALOG } = require('./schema');

function padRight(s, len) {
  return String(s || '').slice(0, len).padEnd(len, ' ');
}

function padZero(n, len) {
  return String(Math.abs(Math.floor(Number(n) || 0))).padStart(len, '0').slice(-len);
}

function ediDate8(iso) {
  const clean = String(iso || new Date().toISOString().slice(0, 10)).replace(/[^0-9]/g, '');
  return clean.length >= 8 ? clean.slice(0, 8) : new Date().toISOString().slice(0, 10).replace(/-/g, '');
}

function ediDate6(iso) {
  return ediDate8(iso).slice(2, 8);
}

function ediTime4(dateObj = new Date()) {
  return `${padZero(dateObj.getUTCHours(), 2)}${padZero(dateObj.getUTCMinutes(), 2)}`;
}

function sanitizeEdiText(s, maxLen = 60) {
  return String(s || '').replace(/[~*^:]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, maxLen);
}

function splitName(fullName) {
  const parts = sanitizeEdiText(fullName, 60).replace(/,.*$/, '').trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return { first: 'UNKNOWN', last: 'PATIENT' };
  if (parts.length === 1) return { first: parts[0], last: parts[0] };
  return { first: parts[0], last: parts[parts.length - 1] };
}

/**
 * Generate ANSI X12 837P (005010X222A1) Professional Claim Payload.
 * Payer routing ID is supplied dynamically from the clearinghouse adapter directory (never hardcoded).
 */
function generate837P({
  claim,
  claimLines = [],
  organization = {},
  patient = {},
  patientInsurance = {},
  payer = {},
  clearinghousePayerId = '',
  submitterId = 'RBTSEPIA01',
  receiverId = 'OFFICEALLY',
  authNumber = '',
  renderingProvidersById = {},
  usageIndicator = 'T' // 'T' = Test/Sandbox, 'P' = Production
}) {
  const now = new Date();
  const isaCtrl = padZero(Number(claim.id) || Math.floor(Math.random() * 900000000), 9);
  const gsCtrl = padZero(Number(claim.id) || 1, 6);
  const stCtrl = padZero(Number(claim.id) || 1, 4);

  const billingName = sanitizeEdiText(organization.name || 'Effective Behavioral Approach Clinic', 60);
  const billingNpi = String(organization.billing_npi || '1234567893').replace(/\D/g, '').slice(0, 10) || '1234567893';
  const billingTaxId = String(organization.tax_id_ref || '941234567').replace(/\D/g, '').slice(0, 9) || '941234567';
  const billingAddr = sanitizeEdiText(organization.address || '100 Clinical Way', 55);
  const billingCity = sanitizeEdiText(organization.city || 'Oakland', 30);
  const billingState = sanitizeEdiText(organization.state || 'CA', 2).toUpperCase();
  const billingZip = String(organization.zip || '94612').replace(/\D/g, '').slice(0, 9) || '94612';

  const patName = splitName(patient.name || 'Patient');
  const subName = splitName(patientInsurance.subscriber_name || patient.guardian || patient.name || 'Subscriber');
  const memberId = sanitizeEdiText(patientInsurance.decrypted_member_id || patientInsurance.member_id || `MEM${patient.id || 1}`, 30);
  const payerName = sanitizeEdiText(payer.name || 'Insurance Payer', 60);
  const payerRoutingId = sanitizeEdiText(clearinghousePayerId || 'UNROUTED', 20);
  const freqCode = String(claim.frequency_code || '1'); // 1=Original, 7=Replacement/Corrected, 8=Void
  const primaryPos = (claimLines[0] && claimLines[0].place_of_service) || '11';
  const primaryDiag = sanitizeEdiText((claimLines[0] && claimLines[0].diagnosis_code) || 'F84.0', 12).replace(/\./g, '');
  const totalCharge = roundMoney(claim.total_charge || claimLines.reduce((s, l) => s + (Number(l.charge_amount) || 0), 0)).toFixed(2);
  const cobCode = Number(patientInsurance.cob_order) === 2 ? 'S' : 'P';

  const txSegments = [];
  txSegments.push(`ST*837*${stCtrl}*005010X222A1`);
  txSegments.push(`BHT*0019*00*${sanitizeEdiText(claim.control_number, 30)}*${ediDate8(now.toISOString())}*${ediTime4(now)}*CH`);
  // Loop 1000A Submitter
  txSegments.push(`NM1*41*2*${billingName}*****46*${sanitizeEdiText(submitterId, 20)}`);
  txSegments.push(`PER*IC*BILLING DESK*TE*5105550199`);
  // Loop 1000B Receiver (Clearinghouse)
  txSegments.push(`NM1*40*2*${sanitizeEdiText(receiverId, 40)}*****46*${sanitizeEdiText(receiverId, 20)}`);
  // Loop 2000A Billing Provider HL
  txSegments.push(`HL*1**20*1`);
  txSegments.push(`PRV*BI*PXC*103K00000X`);
  txSegments.push(`NM1*85*2*${billingName}*****XX*${billingNpi}`);
  txSegments.push(`N3*${billingAddr}`);
  txSegments.push(`N4*${billingCity}*${billingState}*${billingZip}`);
  txSegments.push(`REF*EI*${billingTaxId}`);
  // Loop 2000B Subscriber / Patient HL
  txSegments.push(`HL*2*1*22*0`);
  txSegments.push(`SBR*${cobCode}*18*${sanitizeEdiText(patientInsurance.group_number || '', 20)}******CI`);
  txSegments.push(`NM1*IL*1*${subName.last}*${subName.first}****MI*${memberId}`);
  txSegments.push(`N3*${sanitizeEdiText(patient.address || '200 Family Ln', 55)}`);
  txSegments.push(`N4*${billingCity}*${billingState}*${billingZip}`);
  txSegments.push(`DMG*D8*${ediDate8(patient.dob || '2019-01-01')}*U`);
  // Loop 2010BB Payer
  txSegments.push(`NM1*PR*2*${payerName}*****PI*${payerRoutingId}`);
  // Loop 2300 Claim
  txSegments.push(`CLM*${sanitizeEdiText(claim.control_number, 38)}*${totalCharge}***${primaryPos}:B:${freqCode}*Y*A*Y*Y`);
  if ((freqCode === '7' || freqCode === '8') && (claim.original_control_number || claim.payer_claim_control_number)) {
    txSegments.push(`REF*F8*${sanitizeEdiText(claim.payer_claim_control_number || claim.original_control_number, 35)}`);
  }
  if (authNumber) {
    txSegments.push(`REF*G1*${sanitizeEdiText(authNumber, 35)}`);
  }
  txSegments.push(`HI*ABK:${primaryDiag}`);

  // Loop 2400 Service Lines
  claimLines.forEach((line, idx) => {
    const lineNum = Number(line.line_number) || (idx + 1);
    const mods = Array.isArray(line.modifiers)
      ? line.modifiers
      : (() => { try { return JSON.parse(line.modifiers_json || '[]'); } catch { return []; } })();
    const sv1Proc = ['HC', sanitizeEdiText(line.cpt_code, 10), ...mods.map((m) => sanitizeEdiText(m, 4)).filter(Boolean)].join(':');
    const lineCharge = roundMoney(line.charge_amount).toFixed(2);
    const lineUnits = Number(line.units) || 1;
    const linePos = sanitizeEdiText(line.place_of_service || primaryPos, 2);
    txSegments.push(`LX*${lineNum}`);
    txSegments.push(`SV1*${sv1Proc}*${lineCharge}*UN*${lineUnits}*${linePos}**1`);
    txSegments.push(`DTP*472*D8*${ediDate8(line.service_date)}`);
    const rend = line.rendering_provider_id ? renderingProvidersById[Number(line.rendering_provider_id)] : null;
    if (rend && rend.npi_number) {
      const rName = splitName(rend.name);
      const rendNpi = String(rend.npi_number).replace(/\D/g, '').slice(0, 10);
      if (rendNpi.length === 10) {
        txSegments.push(`NM1*82*1*${rName.last}*${rName.first}****XX*${rendNpi}`);
      }
    }
  });

  // SE count includes ST and SE themselves
  txSegments.push(`SE*${txSegments.length + 1}*${stCtrl}`);

  const envelope = [
    `ISA*00*          *00*          *ZZ*${padRight(submitterId, 15)}*ZZ*${padRight(receiverId, 15)}*${ediDate6(now.toISOString())}*${ediTime4(now)}*^*00501*${isaCtrl}*0*${usageIndicator}*:`,
    `GS*HC*${sanitizeEdiText(submitterId, 15)}*${sanitizeEdiText(receiverId, 15)}*${ediDate8(now.toISOString())}*${ediTime4(now)}*${gsCtrl}*X*005010X222A1`,
    ...txSegments,
    `GE*1*${gsCtrl}`,
    `IEA*1*${isaCtrl}`
  ];

  return `${envelope.join('~\n')}~`;
}

/**
 * Generate X12 270 Eligibility Inquiry & parse X12 271 Response.
 */
function generate270({ organization = {}, patient = {}, patientInsurance = {}, payer = {}, clearinghousePayerId = '', serviceDate = '' }) {
  const now = new Date();
  const ctrl = padZero(Math.floor(Math.random() * 900000000) + 100000000, 9);
  const billingNpi = String(organization.billing_npi || '1234567893').replace(/\D/g, '').slice(0, 10) || '1234567893';
  const subName = splitName(patientInsurance.subscriber_name || patient.name || 'Subscriber');
  const memberId = sanitizeEdiText(patientInsurance.decrypted_member_id || `MEM${patient.id || 1}`, 30);
  const segs = [
    `ISA*00*          *00*          *ZZ*${padRight('RBTSEPIA01', 15)}*ZZ*${padRight('CLEARINGHOUSE', 15)}*${ediDate6(now.toISOString())}*${ediTime4(now)}*^*00501*${ctrl}*0*T*:`,
    `GS*HS*RBTSEPIA01*CLEARINGHOUSE*${ediDate8(now.toISOString())}*${ediTime4(now)}*1*X*005010X279A1`,
    `ST*270*0001*005010X279A1`,
    `BHT*0022*13*ELIG-${ctrl}*${ediDate8(now.toISOString())}*${ediTime4(now)}`,
    `HL*1**20*1`,
    `NM1*PR*2*${sanitizeEdiText(payer.name || 'PAYER', 60)}*****PI*${sanitizeEdiText(clearinghousePayerId || 'UNROUTED', 20)}`,
    `HL*2*1*21*1`,
    `NM1*1P*2*${sanitizeEdiText(organization.name || 'EBA CLINIC', 60)}*****XX*${billingNpi}`,
    `HL*3*2*22*0`,
    `NM1*IL*1*${subName.last}*${subName.first}****MI*${memberId}`,
    `DTP*291*D8*${ediDate8(serviceDate || now.toISOString().slice(0, 10))}`,
    `EQ*30**FAM`,
    `EQ*MH`, // Mental Health / Behavioral Health inquiry
    `SE*12*0001`,
    `GE*1*1`,
    `IEA*1*${ctrl}`
  ];
  return `${segs.join('~\n')}~`;
}

function parse271(raw271) {
  const segs = String(raw271 || '').split('~').map((s) => s.trim()).filter(Boolean).map((s) => s.split('*'));
  let coverageStatus = 'unknown';
  let abaBenefitDetected = false;
  let copayAmount = 0;
  let deductibleRemaining = 0;
  let coinsurancePct = 0;
  const warnings = [
    'Active eligibility confirms policy enrollment only; it is NOT proof of ABA therapy benefit or prior authorization.'
  ];

  segs.forEach((el) => {
    if (el[0] === 'EB') {
      const code = el[1];
      const serviceTypes = String(el[3] || '').split('^');
      if (code === '1') coverageStatus = 'active';
      if (code === '6') coverageStatus = 'inactive';
      if (code === '1' && (serviceTypes.includes('MH') || serviceTypes.includes('A4') || String(el[5] || '').toUpperCase().includes('ABA'))) {
        abaBenefitDetected = true;
      }
      if (code === 'B' && el[7]) copayAmount = roundMoney(el[7]);
      if (code === 'C' && el[7]) deductibleRemaining = roundMoney(el[7]);
      if (code === 'A' && el[8]) coinsurancePct = Math.round(Number(el[8]) * 100);
    }
    if (el[0] === 'AAA') {
      warnings.push(`271 Reject/Validation Alert: ${el[3] || 'Unknown code'}`);
    }
  });

  if (!abaBenefitDetected) {
    warnings.push('No explicit ABA / Mental Health benefit line returned in 271 response; verify ABA benefit and prior authorization directly with payer.');
  }

  return {
    coverage_status: coverageStatus,
    aba_benefit_detected: abaBenefitDetected,
    copay_amount: copayAmount,
    deductible_remaining: deductibleRemaining,
    coinsurance_pct: coinsurancePct,
    warnings
  };
}

/**
 * Parse X12 999 Functional Acknowledgment.
 */
function parse999(raw999) {
  const segs = String(raw999 || '').split('~').map((s) => s.trim()).filter(Boolean).map((s) => s.split('*'));
  let ackCode = 'A';
  const reasonCodes = [];
  segs.forEach((el) => {
    if (el[0] === 'AK9' && el[1]) ackCode = el[1];
    if (el[0] === 'IK3' || el[0] === 'IK4') {
      reasonCodes.push(`${el[0]}:${el.slice(1).join(':')}`);
    }
  });
  const accepted = ackCode === 'A' || ackCode === 'E';
  return {
    transaction_type: '999',
    ack_code: ackCode,
    external_status: accepted ? 'clearinghouse_accepted' : 'clearinghouse_rejected',
    accepted,
    reason_codes: reasonCodes,
    note: '999 confirms EDI syntax acceptance at clearinghouse only — NOT payer adjudication or payment.'
  };
}

/**
 * Parse X12 277CA Claim Acknowledgment.
 */
function parse277CA(raw277) {
  const segs = String(raw277 || '').split('~').map((s) => s.trim()).filter(Boolean).map((s) => s.split('*'));
  let externalStatus = 'payer_received';
  let accepted = true;
  let payerClaimControlNumber = '';
  const reasonCodes = [];
  segs.forEach((el) => {
    if (el[0] === 'STC' && el[1]) {
      const cat = String(el[1]).split(':')[0];
      const stCode = String(el[1]).split(':')[1] || '';
      reasonCodes.push(`${cat}:${stCode}`);
      if (cat === 'A7' || cat === 'A8' || el[3] === 'U' || el[3] === 'R') {
        accepted = false;
        externalStatus = 'clearinghouse_rejected';
      } else if (cat === 'A1' || cat === 'A2') {
        externalStatus = 'payer_received';
      }
    }
    if (el[0] === 'REF' && el[1] === '1K' && el[2]) {
      payerClaimControlNumber = el[2];
    }
  });
  return {
    transaction_type: '277CA',
    external_status: externalStatus,
    accepted,
    payer_claim_control_number: payerClaimControlNumber,
    reason_codes: reasonCodes,
    note: '277CA confirms claim receipt/acceptance or front-end rejection — NOT final payer payment.'
  };
}

/**
 * Parse ANSI X12 835 (005010X221A1) Electronic Remittance Advice.
 */
function parse835(raw835) {
  const segs = String(raw835 || '').split('~').map((s) => s.trim()).filter(Boolean).map((s) => s.split('*'));
  let traceNumber = '';
  let eftReference = '';
  let checkDate = '';
  let totalPaid = 0;
  let payerName = '';
  const claims = [];
  let curClaim = null;
  let curLine = null;

  const applyCas = (target, el) => {
    const group = String(el[1] || '').toUpperCase();
    for (let i = 2; i < el.length; i += 3) {
      const carc = String(el[i] || '').trim();
      const amt = roundMoney(el[i + 1] || 0);
      if (!carc) continue;
      target.adjustments.push({
        group,
        carc,
        amount: amt,
        description: (CARC_CATALOG[carc] && CARC_CATALOG[carc].desc) || `Adjustment code ${group}-${carc}`,
        category: (CARC_CATALOG[carc] && CARC_CATALOG[carc].category) || 'other'
      });
      if (group === 'CO') target.contractual_adjustment = roundMoney(target.contractual_adjustment + amt);
      else if (group === 'PR') target.patient_responsibility = roundMoney(target.patient_responsibility + amt);
      else target.other_adjustment = roundMoney(target.other_adjustment + amt);
    }
  };

  segs.forEach((el) => {
    const tag = el[0];
    if (tag === 'BPR') {
      totalPaid = roundMoney(el[2] || 0);
      if (el[16] && el[16].length === 8) {
        checkDate = `${el[16].slice(0, 4)}-${el[16].slice(4, 6)}-${el[16].slice(6, 8)}`;
      }
    } else if (tag === 'TRN') {
      traceNumber = String(el[2] || '').trim();
      eftReference = traceNumber;
    } else if (tag === 'N1' && el[1] === 'PR') {
      payerName = String(el[2] || '').trim();
    } else if (tag === 'CLP') {
      curLine = null;
      curClaim = {
        claim_control_number: String(el[1] || '').trim(),
        claim_status_code: String(el[2] || '1').trim(), // 1=Primary Paid, 4=Denied, 22=Reversal
        billed_amount: roundMoney(el[3] || 0),
        paid_amount: roundMoney(el[4] || 0),
        patient_responsibility: roundMoney(el[5] || 0),
        payer_claim_control_number: String(el[7] || '').trim(),
        contractual_adjustment: 0,
        other_adjustment: 0,
        adjustments: [],
        lines: []
      };
      claims.push(curClaim);
    } else if (tag === 'SVC' && curClaim) {
      const procParts = String(el[1] || '').split(':');
      curLine = {
        cpt_code: procParts[1] || procParts[0] || '',
        modifiers: procParts.slice(2).filter(Boolean),
        billed_amount: roundMoney(el[2] || 0),
        paid_amount: roundMoney(el[3] || 0),
        units: Number(el[5] || 1),
        service_date: '',
        allowed_amount: null,
        contractual_adjustment: 0,
        other_adjustment: 0,
        patient_responsibility: 0,
        adjustments: [],
        rarc_codes: []
      };
      curClaim.lines.push(curLine);
    } else if (tag === 'DTM' && curLine && (el[1] === '472' || el[1] === '150') && el[2] && el[2].length === 8) {
      curLine.service_date = `${el[2].slice(0, 4)}-${el[2].slice(4, 6)}-${el[2].slice(6, 8)}`;
    } else if (tag === 'CAS') {
      if (curLine) applyCas(curLine, el);
      else if (curClaim) applyCas(curClaim, el);
    } else if (tag === 'AMT' && el[1] === 'B6' && curLine) {
      curLine.allowed_amount = roundMoney(el[2] || 0);
    } else if (tag === 'LQ' && el[1] === 'HE' && curLine && el[2]) {
      curLine.rarc_codes.push(String(el[2]).trim());
    }
  });

  // Compute allowed_amount fallback where AMT*B6 wasn't explicitly emitted
  claims.forEach((cl) => {
    cl.lines.forEach((ln) => {
      if (ln.allowed_amount === null) {
        ln.allowed_amount = roundMoney(Math.max(0, ln.billed_amount - ln.contractual_adjustment));
      }
    });
  });

  return {
    trace_number: traceNumber,
    eft_reference: eftReference,
    check_date: checkDate || new Date().toISOString().slice(0, 10),
    payer_name: payerName,
    total_paid_amount: totalPaid,
    claims
  };
}

/**
 * Build a realistic ANSI X12 835 ERA payload for sandbox testing.
 * Scenarios: 'paid_full' | 'contractual_adj_pr' | 'partial_denied' | 'unmatched_exception'
 */
function buildSandbox835({ claim, claimLines = [], payer = {}, scenario = 'paid_full', traceSuffix = '' }) {
  const now = new Date();
  const date8 = ediDate8(now.toISOString());
  const trace = `TRN${date8}${traceSuffix || padZero(Math.floor(Math.random() * 99999), 5)}`;
  const pccn = scenario === 'unmatched_exception'
    ? `UNKNOWN-PCCN-${padZero(Math.floor(Math.random() * 99999), 5)}`
    : `PCCN${date8}${padZero(Number(claim.id) || 1, 4)}`;
  const ctrlNum = scenario === 'unmatched_exception' ? `UNKNOWN-CLM-${padZero(Math.floor(Math.random() * 9999), 4)}` : claim.control_number;

  let claimPaid = 0;
  let claimPr = 0;
  let clpStatus = '1';
  const lineSegs = [];
  const totalCharge = roundMoney(claim.total_charge || claimLines.reduce((s, l) => s + Number(l.charge_amount || 0), 0));

  claimLines.forEach((ln, idx) => {
    const billed = roundMoney(ln.charge_amount);
    const units = Number(ln.units) || 1;
    const mods = Array.isArray(ln.modifiers) ? ln.modifiers : (() => { try { return JSON.parse(ln.modifiers_json || '[]'); } catch { return []; } })();
    const proc = ['HC', ln.cpt_code, ...mods].join(':');
    const dos8 = ediDate8(ln.service_date || claim.service_from);

    if (scenario === 'partial_denied' && idx === 0) {
      clpStatus = claimLines.length === 1 ? '4' : '1';
      lineSegs.push(`SVC*${proc}*${billed.toFixed(2)}*0.00**${units}`);
      lineSegs.push(`DTM*472*${dos8}`);
      lineSegs.push(`CAS*CO*197*${billed.toFixed(2)}`);
      lineSegs.push(`AMT*B6*0.00`);
      lineSegs.push(`LQ*HE*N432`);
    } else if (scenario === 'contractual_adj_pr') {
      const coAdj = roundMoney(billed * 0.12);
      const prAmt = roundMoney(Math.min(25, billed - coAdj));
      const paid = roundMoney(Math.max(0, billed - coAdj - prAmt));
      const allowed = roundMoney(billed - coAdj);
      claimPaid = roundMoney(claimPaid + paid);
      claimPr = roundMoney(claimPr + prAmt);
      lineSegs.push(`SVC*${proc}*${billed.toFixed(2)}*${paid.toFixed(2)}**${units}`);
      lineSegs.push(`DTM*472*${dos8}`);
      lineSegs.push(`CAS*CO*45*${coAdj.toFixed(2)}`);
      if (prAmt > 0) lineSegs.push(`CAS*PR*3*${prAmt.toFixed(2)}`);
      lineSegs.push(`AMT*B6*${allowed.toFixed(2)}`);
    } else {
      // paid_full (or unmatched_exception with paid_full amounts)
      claimPaid = roundMoney(claimPaid + billed);
      lineSegs.push(`SVC*${proc}*${billed.toFixed(2)}*${billed.toFixed(2)}**${units}`);
      lineSegs.push(`DTM*472*${dos8}`);
      lineSegs.push(`AMT*B6*${billed.toFixed(2)}`);
    }
  });

  const body = [
    `ST*835*0001*005010X221A1`,
    `BPR*I*${claimPaid.toFixed(2)}*C*ACH*CCP*************${date8}`,
    `TRN*1*${trace}*1999999999`,
    `N1*PR*${sanitizeEdiText(payer.name || 'INSURANCE PAYER', 60)}`,
    `CLP*${sanitizeEdiText(ctrlNum, 38)}*${clpStatus}*${totalCharge.toFixed(2)}*${claimPaid.toFixed(2)}*${claimPr.toFixed(2)}*CI*${pccn}*11*1`,
    ...lineSegs
  ];
  body.push(`SE*${body.length + 1}*0001`);

  const isaCtrl = padZero(Math.floor(Math.random() * 900000000) + 100000000, 9);
  const full = [
    `ISA*00*          *00*          *ZZ*${padRight('PAYER835', 15)}*ZZ*${padRight('RBTSEPIA01', 15)}*${ediDate6(now.toISOString())}*${ediTime4(now)}*^*00501*${isaCtrl}*0*T*:`,
    `GS*HP*PAYER835*RBTSEPIA01*${date8}*${ediTime4(now)}*1*X*005010X221A1`,
    ...body,
    `GE*1*1`,
    `IEA*1*${isaCtrl}`
  ];
  return `${full.join('~\n')}~`;
}

module.exports = {
  generate837P,
  generate270,
  parse271,
  parse999,
  parse277CA,
  parse835,
  buildSandbox835
};
