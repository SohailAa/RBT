const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync } = require('child_process');
const {
  DEFAULT_FACILITY_MODELS,
  SAN_RAMON_COMPETITIVE_MOAT,
  calculateFacilityModel
} = require('../lib/generators');

const rootDir = path.join(__dirname, '..');

// Keep generated financial models private at repo root only (gitignored & never copied to public/)

// Primary Scenario: San Ramon Lean Clinical-First Launch (2,500 sq ft)
const leanModel = DEFAULT_FACILITY_MODELS.find((m) => m.config && m.config.instrumentFirstMode) || DEFAULT_FACILITY_MODELS[0];
const phase2Model = DEFAULT_FACILITY_MODELS[0];
const pf = calculateFacilityModel(leanModel.config);
const pf2 = calculateFacilityModel(phase2Model.config);
const sp = pf.space;
const cx = pf.capex;
const ue = pf.unitEconomics;
const kp = pf.kpis;

// 1. Generate Excel-ready 36-Month Business Model & Pro-Forma CSV
const rows = [
  ['EFFECTIVE BEHAVIORAL APPROACH (EBA) — SAN RAMON BUSINESS MODEL & 36-MONTH FINANCIAL PRO FORMA'],
  ['Market', SAN_RAMON_COMPETITIVE_MOAT.market],
  ['Primary Scenario (Phase 1)', leanModel.name],
  ['Subtitle', leanModel.subtitle],
  [],
  ['1. WHY SAN RAMON FAMILIES CHOOSE US (COMPETITIVE MOAT & FINANCIAL IMPACT)'],
  ['Pillar', 'Key Advantage Badge', 'Why Families Choose Us', 'Local San Ramon Gap Solved', 'Direct Financial Impact'],
  ...SAN_RAMON_COMPETITIVE_MOAT.pillars.map((p) => [p.title, p.badge, p.clientBenefit, p.competitorGapSolved, p.financialImpact]),
  [],
  ['2. SAN RAMON LOCAL COMPETITOR AUDIT'],
  ['Competitor / Facility', 'Location', 'Services Offered', 'Insurance Model', 'Gap / Weakness', 'Our Winning Edge / Strategy'],
  ...SAN_RAMON_COMPETITIVE_MOAT.competitors.map((c) => [c.name, c.location, c.offers, c.insurance, c.gap, c.ourEdge]),
  [],
  ['3. PHASE 1 (SAN RAMON 2,500 SF INSTRUMENT-FIRST) VS PHASE 2 (6,000 SF FULL GYM) SUMMARY'],
  ['Metric', 'Phase 1: San Ramon Lean Launch (2,500 sf)', 'Phase 2: Flagship Gym Expansion (6,000 sf)'],
  ['Gross Buildout & Clinical Instruments ($)', cx.grossBuildoutCapEx, pf2.capex.grossBuildoutCapEx],
  ['Less: Landlord TI Allowance Credit ($)', -cx.landlordTiCredit, -pf2.capex.landlordTiCredit],
  ['Working Capital Reserve ($)', cx.workingCapitalReserve, pf2.capex.workingCapitalReserve],
  ['Total Net Capital Required ($)', cx.totalCapitalRequired, pf2.capex.totalCapitalRequired],
  ['Upfront Owner Equity Cash (20% SBA Down) ($)', cx.upfrontEquityCash, pf2.capex.upfrontEquityCash],
  ['SBA 7(a) Monthly Debt Service ($)', cx.monthlyDebtService, pf2.capex.monthlyDebtService],
  ['Max Active Client Capacity', sp.maxClinicClientCapacity, pf2.space.maxClinicClientCapacity],
  ['Break-Even Client Census', kp.breakEvenClientsCashFlow, pf2.kpis.breakEvenClientsCashFlow],
  ['Full Equity Payback Month', `Month ${kp.paybackMonth}`, `Month ${pf2.kpis.paybackMonth}`],
  ['Steady-State Annual Revenue ($)', kp.steadyStateAnnualRev, pf2.kpis.steadyStateAnnualRev],
  ['Steady-State Annual EBITDA ($)', kp.steadyStateAnnualEbitda, pf2.kpis.steadyStateAnnualEbitda],
  ['Steady-State EBITDA Margin %', `${kp.steadyStateEbitdaMarginPct}%`, `${pf2.kpis.steadyStateEbitdaMarginPct}%`],
  ['3-Year Cumulative Net Cash Position ($)', kp.threeYearCumulativeNetCash, pf2.kpis.threeYearCumulativeNetCash],
  [],
  ['4. ITEMIZED PHASE 1 CLINICAL THERAPY INSTRUMENTS, FIT-OUT & SBA 7(a) STACK'],
  ['Line Item', 'Amount ($)', 'Clinical & Compliance Specification'],
  ['Light Second-Gen Clinical Fit-Out (TI)', cx.grossTiConstruction, `${sp.totalSqFt} sq ft @ $${cx.tiCostPerSqFt}/sq ft`],
  ['Less: Landlord TI Allowance Credit', -cx.landlordTiCredit, `$${cx.landlordTiAllowancePerSqFt}/sq ft San Ramon landlord credit`],
  ['Net Out-of-Pocket TI Fit-Out', cx.netTiConstruction, 'Net leasehold fit-out after landlord credit'],
  ...cx.gymEquipmentItems.map((i) => [i.label, i.cost, i.note]),
  ['Total Clinical Assessments, AAC & Modular Sensory/Motor Instruments', cx.totalGymEquipment, 'Portable, hospital-grade antimicrobial vinyl — zero roof demolition'],
  ...cx.clinicalTechItems.map((i) => [i.label, i.cost, i.note]),
  ['Working Capital & 60-90 Day Insurance Lag Reserve', cx.workingCapitalReserve, 'Initial San Ramon rent, BCBA/RBT payroll & clearinghouse lag buffer'],
  ['Total Net Capital Required', cx.totalCapitalRequired, 'Net Setup CapEx + Working Capital'],
  ['SBA 7(a) Loan Principal Financed (80%)', cx.loanPrincipal, `${cx.loanInterestRatePct}% interest, ${cx.loanTermYears}-yr amortization ($${cx.monthlyDebtService}/mo)`],
  ['Upfront Owner Equity Cash Required (20%)', cx.upfrontEquityCash, 'Initial cash outlay at Month 0 ($41,720 if $0 TI)'],
  [],
  ['5. 3-YEAR ANNUAL PRO-FORMA P&L SUMMARY (SAN RAMON PHASE 1)'],
  ['Line Item', 'Year 1 (M1-M12)', 'Year 2 (M13-M24)', 'Year 3 (M25-M36)', '3-Year Total'],
  ['Ending Active Client Census', pf.years[0].endClients, pf.years[1].endClients, pf.years[2].endClients, '-'],
  ['Ending Capacity Utilization %', `${pf.years[0].endUtilizationPct}%`, `${pf.years[1].endUtilizationPct}%`, `${pf.years[2].endUtilizationPct}%`, '-'],
  ['Net ABA Therapy Revenue (CPT 97153/55/56/51/58)', pf.years[0].netAbaRevenue, pf.years[1].netAbaRevenue, pf.years[2].netAbaRevenue, pf.years.reduce((s, y) => s + y.netAbaRevenue, 0)],
  ['SRVUSD Social-Motor Club & OT/SLP Sublease', pf.years[0].ancillaryGymRevenue, pf.years[1].ancillaryGymRevenue, pf.years[2].ancillaryGymRevenue, pf.years.reduce((s, y) => s + y.ancillaryGymRevenue, 0)],
  ['Total Operating Revenue', pf.years[0].totalRevenue, pf.years[1].totalRevenue, pf.years[2].totalRevenue, pf.years.reduce((s, y) => s + y.totalRevenue, 0)],
  ['Total East Bay Clinical Labor (RBT + BCBA Loaded)', -pf.years[0].totalClinicalLabor, -pf.years[1].totalClinicalLabor, -pf.years[2].totalClinicalLabor, -pf.years.reduce((s, y) => s + y.totalClinicalLabor, 0)],
  ['Gross Profit', pf.years[0].grossProfit, pf.years[1].grossProfit, pf.years[2].grossProfit, pf.years.reduce((s, y) => s + y.grossProfit, 0)],
  ['San Ramon Rent ($31/sf + CAM), Admin, Insurance & Supplies', -pf.years[0].totalFacilityOpEx, -pf.years[1].totalFacilityOpEx, -pf.years[2].totalFacilityOpEx, -pf.years.reduce((s, y) => s + y.totalFacilityOpEx, 0)],
  ['EBITDA (Operating Cash Flow)', pf.years[0].ebitda, pf.years[1].ebitda, pf.years[2].ebitda, pf.years.reduce((s, y) => s + y.ebitda, 0)],
  ['EBITDA Margin %', `${pf.years[0].ebitdaMarginPct}%`, `${pf.years[1].ebitdaMarginPct}%`, `${pf.years[2].ebitdaMarginPct}%`, '-'],
  ['SBA 7(a) Debt Service (P&I)', -pf.years[0].debtService, -pf.years[1].debtService, -pf.years[2].debtService, -pf.years.reduce((s, y) => s + y.debtService, 0)],
  ['Net Cash Flow After Debt', pf.years[0].netIncome, pf.years[1].netIncome, pf.years[2].netIncome, pf.years.reduce((s, y) => s + y.netIncome, 0)],
  ['Ending Cumulative Cash Position', pf.years[0].endingCumulativeCash, pf.years[1].endingCumulativeCash, pf.years[2].endingCumulativeCash, pf.years[2].endingCumulativeCash],
  [],
  ['6. MONTH-BY-MONTH 36-MONTH PRO-FORMA SCHEDULE (SAN RAMON PHASE 1)'],
  ['Month', 'Year', 'Active Clients', 'Utilization %', 'CPT 97153 (1:1 ABA)', 'CPT 97155 (BCBA Sup)', 'CPT 97156 (Parent)', 'CPT 97151 (Assess)', 'CPT 97158 (Group)', 'Net ABA Revenue', 'Ancillary Revenue', 'Total Revenue', 'RBT Staff', 'BCBA Staff', 'Total Clinical Labor', 'Gross Profit', 'Facility Rent & OpEx', 'EBITDA', 'EBITDA Margin %', 'SBA Debt Service', 'Net Cash Flow', 'Cumulative Cash Flow']
];

pf.months.forEach((m) => {
  rows.push([
    `Month ${m.month}`, `Year ${m.year}`, m.activeClients, `${m.utilizationPct}%`,
    m.cpt97153Rev, m.cpt97155Rev, m.cpt97156Rev, m.cpt97151Rev, m.cpt97158Rev,
    m.netAbaRevenue, m.ancillaryGymRevenue, m.totalRevenue,
    m.rbtHeadcount, m.bcbaHeadcount, m.totalClinicalLabor, m.grossProfit,
    m.totalFacilityOpEx, m.ebitda, `${m.ebitdaMarginPct}%`,
    m.debtService, m.netCashFlow, m.cumulativeCashFlow
  ]);
});

const csvContent = rows.map((r) => r.map((v) => `"${String(v ?? '').replace(/"/g, '""')}"`).join(',')).join('\n');
fs.writeFileSync(path.join(rootDir, 'Clinic_Sensory_Gym_Financial_Model_36Mo.csv'), csvContent, 'utf8');

// 2. Generate clean UTF-8 PDF for WhatsApp sharing
const srcHtml = fs.readFileSync(path.join(rootDir, 'Clinic_Sensory_Gym_Financial_Model.html'), 'utf8');
const pdfHtml = srcHtml.replace("if (location.search.includes('pdf=1'))", 'if (true)');
const tmpHtmlPath = path.join(rootDir, 'temp_pdf_render.html');
fs.writeFileSync(tmpHtmlPath, '\uFEFF' + pdfHtml, 'utf8');

const edgeCandidates = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'
];
const edgeExe = edgeCandidates.find((p) => fs.existsSync(p));
if (edgeExe) {
  const outPdf = path.join(rootDir, 'Clinic_Gym_Financial_Model.pdf');
  const tmpProfile = path.join(os.tmpdir(), 'eba_edge_pdf_' + Date.now());
  execFileSync(edgeExe, [
    '--headless=new',
    '--disable-gpu',
    `--user-data-dir=${tmpProfile}`,
    '--no-pdf-header-footer',
    `--print-to-pdf=${outPdf}`,
    tmpHtmlPath
  ]);
}
try { fs.unlinkSync(tmpHtmlPath); } catch (e) {}

console.log('Exported upgraded San Ramon Business Model HTML, CSV, and UTF-8 PDF files successfully.');
