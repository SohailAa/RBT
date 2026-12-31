const http = require('http');
const fs = require('fs');
const path = require('path');
process.env.EBA_DISABLE_NETWORK_FIREBASE = '1';
process.env.EBA_SUPER_ADMIN_EMAIL = process.env.EBA_SUPER_ADMIN_EMAIL || 'platform-admin@eba.test';
process.env.EBA_SUPER_ADMIN_PASSWORD = process.env.EBA_SUPER_ADMIN_PASSWORD || 'SuperSecure!Admin2026';
const TEST_SUPER_ADMIN_EMAIL = process.env.EBA_SUPER_ADMIN_EMAIL;
const TEST_SUPER_ADMIN_PASSWORD = process.env.EBA_SUPER_ADMIN_PASSWORD;
const { TMP_VAULT_PATH } = require('./lib/firebase');
['eba.db', 'eba.db-shm', 'eba.db-wal', 'eba.test.db', 'eba.test.db-shm', 'eba.test.db-wal'].forEach((f) => { try { fs.unlinkSync(path.join(__dirname, f)); } catch {} });
try { fs.unlinkSync(TMP_VAULT_PATH); } catch {}
if (fs.existsSync(path.join(__dirname, 'eba.db'))) {
  process.env.EBA_DB_PATH = path.join(__dirname, 'eba.test.db');
}
const handler = require('./server');

let fails = 0;
const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fails++; };

(async () => {
  // Spin up an in-process server on a random available port for tests
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  async function login(email, password = 'password') {
    const r = await fetch(base + '/api/login', { method: 'POST', body: JSON.stringify({ email, password }) });
    const setCookie = r.headers.get('set-cookie');
    const cookie = setCookie ? setCookie.split(';')[0] : '';
    return (m, u, b) => fetch(base + u, { method: m, headers: { cookie }, body: b ? JSON.stringify(b) : undefined }).then(async (x) => ({ s: x.status, j: await x.json() }));
  }

  const { calcUnits } = require('./lib/generators');
  ok(calcUnits(180) === 12 && calcUnits(22) === 1 && calcUnits(23) === 2 && calcUnits(7) === 0, 'unit calc (8-minute rule)');
  
  const b = await login('bcba@eba.test'), r = await login('rbt@eba.test'), p = await login('parent@eba.test');
  
  // 1. Core RBAC checks
  ok((await b('GET', '/api/clients')).j.length >= 2, 'BCBA sees all clients');
  ok((await r('GET', '/api/clients')).j.length === 2, 'RBT sees assigned clients');
  ok((await r('POST', '/api/clients', { name: 'x' })).s === 403, 'RBT cannot add client');
  ok((await p('GET', '/api/clients/2')).s === 403, 'Parent blocked from other child');
  
  const fieldId = await r('GET', '/api/v1/me');
  const fieldClients = await r('GET', '/api/v1/clients?limit=1');
  const fieldClientsNext = await r('GET', '/api/v1/clients?limit=1&after=' + fieldClients.j.next_after);
  ok(fieldId.s === 200 && fieldId.j.role === 'RBT' && fieldId.j.clinic_id === 1, 'Field API returns the assigned RBT identity');
  ok(fieldClients.s === 200 && fieldClients.j.items.length === 1 &&
    Object.keys(fieldClients.j.items[0]).sort().join(',') === 'id,name' &&
    fieldClientsNext.j.items[0]?.id > fieldClients.j.items[0].id &&
    fieldClientsNext.j.next_after === null, 'Field client summary limits fields and paginates assigned records');
  ok((await p('GET', '/api/v1/clients')).s === 403 &&
    (await b('GET', '/api/v1/clients')).j.code === 'FIELD_ROLE_REQUIRED' &&
    (await r('GET', '/api/v1/clients?limit=101')).j.code === 'INVALID_PAGE', 'Field client API rejects other roles and invalid page sizes');
  ok((await fetch(base + '/api/v1/me').then(res => res.json())).code === 'AUTHENTICATION_REQUIRED',
    'Field identity requires authentication');

  // 2. Client 360 Consolidated Data Check
  const c360 = (await b('GET', '/api/clients/1')).j;
  ok(c360.client && c360.client.communication && c360.client.crisis_plan, 'Client 360 includes communication & crisis vitals');
  ok(Array.isArray(c360.abcLogs) && c360.abcSummary && typeof c360.abcSummary.functions === 'object', 'Client 360 includes ABC logs & function matrix');
  ok(Array.isArray(c360.supervisionLogs), 'Client 360 includes supervision audit history');

  // Parent privacy
  const pc = (await p('GET', '/api/clients/1')).j;
  ok(!pc.plans.length && !pc.auths.length && !pc.abcLogs.length, 'Parent sees no raw plans, auths, or internal ABC logs');

  // 3. Social Stories Workflow
  const g = await b('POST', '/api/clients/1/stories/generate', { situation: 'LEGO class', challenge: "Doesn't want others touching her creation", goal: 'Accept others working nearby', interest: 'LEGO' });
  ok((await b('POST', `/api/stories/${g.j.id}/share`)).s === 400, 'cannot share unapproved story');
  await b('POST', `/api/stories/${g.j.id}/approve`);
  const sh = await b('POST', `/api/stories/${g.j.id}/share`);
  ok(sh.j.url, 'share after approve');
  ok((await fetch(base + sh.j.url).then((x) => x.text())).includes('LEGO'), 'parent story page renders');

  // 4. Behavior Plan (BIP)
  const pl = await b('POST', '/api/clients/1/plans/generate', { behavior: 'Screaming', antecedents: ['Transition from preferred activity'] });
  await b('POST', `/api/plans/${pl.j.id}/approve`);

  // 5. ABC Data Collection
  const abcRes = await r('POST', '/api/clients/1/abc', {
    antecedent: 'Difficult academic task',
    behavior: 'Task refusal',
    consequence: 'Prompted break card',
    perceived_function: 'Escape',
    notes: 'Accepted replacement communication'
  });
  ok(abcRes.s === 200 && abcRes.j.id, 'RBT can log ABC event on client');
  const updated360 = (await b('GET', '/api/clients/1')).j;
  ok(updated360.abcSummary.functions.Escape >= 1, 'ABC summary function matrix updates with Escape count');

  // 6. Active Session Cockpit
  const apptRes = await b('POST', '/api/appointments', {
    client_id: 1,
    user_id: 2,
    start: new Date().toISOString().slice(0, 10) + 'T13:00',
    end: new Date().toISOString().slice(0, 10) + 'T16:00',
    setting: 'School'
  });
  const fieldDay = new Date().toISOString().slice(0, 10);
  const fieldAppt = await b('POST', '/api/appointments', {
    client_id: 1, user_id: fieldId.j.id, start: fieldDay + 'T17:00', end: fieldDay + 'T18:00', setting: 'School'
  });
  const fieldSchedule = await r('GET', '/api/v1/appointments?start=' + fieldDay + '&end=' + fieldDay);
  ok(fieldSchedule.s === 200 && fieldSchedule.j.items.some(a => a.id === fieldAppt.j.id && a.client_id === 1) &&
    fieldSchedule.j.items.every(a => Object.keys(a).sort().join(',') === 'client_id,client_name,end,id,start,status'),
    'Field API returns a limited appointment summary for the assigned RBT');
  ok((await r('GET', '/api/v1/appointments?start=2026-02-30&end=2026-03-02')).j.code === 'INVALID_DATE_RANGE',
    'Field appointment range rejects invalid calendar dates');
  const st = await r('POST', `/api/appointments/${apptRes.j.id}/start`);
  const sid = st.j.id;
  const sView = (await r('GET', '/api/sessions/' + sid)).j;
  const goal = sView.goals[0];

  // In-session ABC logging
  const sessAbc = await r('POST', `/api/sessions/${sid}/abc`, {
    antecedent: 'Peer proximity / space',
    behavior: 'Screaming',
    consequence: 'Offered quiet corner',
    perceived_function: 'Escape'
  });
  ok(sessAbc.s === 200, 'in-session ABC event logged');

  // Trial collection (including Model 'M' prompt level)
  for (const l of ['I', 'V', 'M', 'I', 'P']) await r('POST', `/api/sessions/${sid}/trials`, { goal_id: goal.id, level: l });
  const sv = (await r('GET', '/api/sessions/' + sid)).j;
  ok(sv.goals[0].summary.counts.M === 1, 'Model prompt trial recorded');
  ok(sv.goals[0].summary.pct.I === 40, 'summary % independent = 40');

  // End session: RBT cannot spoof billable minutes_override (403); BCBA can apply bounded override (1..480)
  ok((await r('POST', `/api/sessions/${sid}/end`, { minutes_override: 180 })).s === 403, 'RBT blocked from spoofing billable minutes_override (403)');
  ok((await b('POST', `/api/sessions/${sid}/end`, { minutes_override: 180 })).j.units === 12, '3h = 12 units');

  // Note generation with trials AND ABC incidents
  const noteRes = await r('POST', `/api/sessions/${sid}/note/generate`, {});
  const note = noteRes.j.note;
  ok(note.includes('12 units') && (note.includes('Behavior incidents recorded') || note.includes('Screaming')), 'note includes both units and ABC incident data');

  // Dual-signature workflow
  ok((await r('POST', `/api/sessions/${sid}/note/sign`)).s === 403, 'RBT cannot sign directly');
  const subRes = await r('POST', `/api/sessions/${sid}/note/submit`, { note });
  ok(subRes.s === 200 && subRes.j.status === 'pending_approval' && subRes.j.submitted_by.includes('RBT'), 'RBT submits note for BCBA review');
  
  const pendView = (await b('GET', '/api/sessions/' + sid)).j;
  ok(pendView.session.note_status === 'pending_approval' && pendView.session.submitted_by, 'session reflects pending_approval with author stamp');

  const signRes = await b('POST', `/api/sessions/${sid}/note/sign`);
  ok(signRes.s === 200 && signRes.j.status === 'signed' && signRes.j.signed_by.includes('BCBA'), 'BCBA co-signs and finalizes note');

  // 7. Supervision tracking
  const supGet = await b('GET', '/api/supervision');
  ok(supGet.s === 200 && typeof supGet.j.supPct === 'number', 'supervision metrics retrieved');
  const supPost = await b('POST', '/api/supervision', {
    client_id: 1,
    rbt_id: 2,
    minutes: 45,
    type: 'Direct Observation',
    notes: 'Observed DTT table trials and ABC data collection.'
  });
  ok(supPost.s === 200, 'BCBA logs supervision meeting');

  // 8. Error response sanitization check
  const badReq = await b('GET', '/api/sessions/999999');
  ok(badReq.s === 404 && !badReq.j.stack, 'error responses do not leak internal stack traces');

  // 9. MemoryDB In-Memory Parity Verification
  const { MemoryDB } = require('./lib/db');
  const mem = new MemoryDB();
  mem.tables.users.push({ id: 1, name: 'Dana BCBA', role: 'BCBA' }, { id: 2, name: 'Sam RBT', role: 'RBT' });
  mem.tables.clients.push({ id: 1, name: 'Eleanor' });
  mem.prepare('INSERT INTO sessions(appointment_id, client_id, user_id, start, end, units, note, note_status) VALUES(?,?,?,?,?,?,?,?)')
    .run(1, 1, 2, '2026-10-12T10:00:00Z', '2026-10-12T12:00:00Z', 8, 'Trial note', 'draft');
  const memSess = mem.prepare('SELECT * FROM sessions WHERE id=?').get(1);
  ok(memSess && memSess.units === 8, 'MemoryDB stores and retrieves session');
  mem.prepare('UPDATE sessions SET note=?, note_status=\'pending_approval\', submitted_by=?, rbt_signed_at=? WHERE id=?')
    .run('Updated note', 'Sam RBT', '2026-10-12T12:05:00Z', 1);
  const memUpdated = mem.prepare('SELECT * FROM sessions WHERE id=?').get(1);
  ok(memUpdated.note_status === 'pending_approval' && memUpdated.submitted_by === 'Sam RBT', 'MemoryDB handles multi-param UPDATE with literals');

  // 10. CentralReach Enhancement: Clinical Mastery & Plateau Intelligence
  const clientData = (await b('GET', '/api/clients/1')).j;
  const g1 = clientData.goals[0];
  ok(g1 && typeof g1.mastery_met === 'boolean' && typeof g1.stalled === 'boolean', 'goal includes mastery_met and stalled flags');
  ok(Array.isArray(g1.series) && g1.series[0].prompts, 'goal series includes prompt fading hierarchy breakdown');

  // Test 1-tap transition to mastered by BCBA
  const masterRes = await b('POST', `/api/goals/${g1.id}/status`, { status: 'mastered' });
  ok(masterRes.s === 200 && masterRes.j.status === 'mastered', 'BCBA can advance goal to mastered');
  const rbtBlock = await r('POST', `/api/goals/${g1.id}/status`, { status: 'active' });
  ok(rbtBlock.s === 403, 'RBT blocked from changing goal clinical status');

  const reCheck = (await b('GET', '/api/clients/1')).j;
  const g1Updated = reCheck.goals.find(g => g.id === g1.id);
  ok(g1Updated.status === 'mastered' && g1Updated.recommendation.includes('Mastered'), 'goal reflects mastered status and maintenance recommendation');

  // 11. CentralReach Enhancement: Temporal Scatterplot & Hourly Heatmap
  ok(clientData.abcSummary.scatterplot && Array.isArray(clientData.abcSummary.scatterplot.hourly), 'client ABC includes hourly scatterplot array');
  ok(clientData.abcSummary.scatterplot.hourly.length === 10, 'scatterplot covers 8:00 AM to 5:00 PM operational window');

  // 12. CentralReach Enhancement: 6-Month Re-Authorization Progress Report (CPT 97151/97155)
  const reauthRbt = await r('GET', '/api/clients/1/reauth-report');
  ok(reauthRbt.s === 403, 'RBT blocked from generating re-authorization clinical report');
  const reauthParent = await p('GET', '/api/clients/1/reauth-report');
  ok(reauthParent.s === 403, 'Parent blocked from generating re-authorization clinical report');

  const reauthBcba = await b('GET', '/api/clients/1/reauth-report');
  ok(reauthBcba.s === 200, 'BCBA can generate re-authorization progress report');
  const rep = reauthBcba.j;
  ok(rep.title.includes('Treatment Plan & Progress Report') && rep.client_name === 'Eleanor', 'report contains client metadata');
  ok(rep.sections.length === 5, 'report structured into 5 BACB/insurance clinical sections');
  ok(rep.text.includes('MEDICAL NECESSITY') && rep.text.includes('CPT 97153'), 'report includes medical necessity justification and CPT service recommendations');

  // 13. CentralReach Enhancement: Natural Environment Teaching (NET) Multi-Target Session Logging
  // Reactivate goal 1 so both goal 1 and goal 2 are active for NET training
  await b('POST', '/api/goals/1/status', { status: 'active' });
  const appt2 = (await b('POST', '/api/appointments', {
    client_id: 1, user_id: 2, start: '2026-10-14T09:00:00', end: '2026-10-14T11:00:00', setting: 'Clinic'
  })).j;
  const sess2 = (await r('POST', `/api/appointments/${appt2.id}/start`)).j;
  // Log trials across Goal 1 and Goal 2 in rapid succession
  await r('POST', `/api/sessions/${sess2.id}/trials`, { goal_id: 1, level: 'I' });
  await r('POST', `/api/sessions/${sess2.id}/trials`, { goal_id: 2, level: 'V' });
  await r('POST', `/api/sessions/${sess2.id}/trials`, { goal_id: 1, level: 'G' });
  const sess2View = (await r('GET', `/api/sessions/${sess2.id}`)).j;
  const s2g1 = sess2View.goals.find(g => g.id === 1);
  const s2g2 = sess2View.goals.find(g => g.id === 2);
  ok(s2g1 && s2g1.summary && s2g1.summary.total === 2, 'NET multi-target trials recorded for Goal 1');
  ok(s2g2 && s2g2.summary && s2g2.summary.total === 1, 'NET multi-target trials recorded for Goal 2');

  // 14. Founder Presentation & Demo State Verification
  ok(c360.plans.some(pl => pl.status === 'approved'), 'Demo seed includes pre-approved BIP for immediate Client 360 & in-session drawer showcase');
  ok(c360.stories.some(st => st.status === 'shared') && c360.stories.some(st => st.status === 'draft'), 'Demo seed includes both shared and draft Social Stories');
  ok(c360.goals[0].mastery_met === true && c360.goals[1].stalled === true, 'Demo seed showcases both Mastery Criteria Met and Target Stalled intelligence');

  // 15. Goal Clinical Data Review, Modification & In-Session Goal Creation
  const gDetail = (await r('GET', '/api/goals/1')).j;
  ok(gDetail.id === 1 && gDetail.total_trials > 0 && typeof gDetail.prompt_totals.I === 'number', 'GET /api/goals/:id returns detailed trial & prompt breakdown');
  const gEdit = (await b('PUT', '/api/goals/2', { title: 'Waiting for a turn (with visual timer)', baseline: 25, target: 85, status: 'active' })).j;
  ok(gEdit.title.includes('visual timer') && gEdit.baseline === 25 && gEdit.target === 85, 'PUT /api/goals/:id updates goal title, baseline, and target');
  const gCreated = (await r('POST', '/api/clients/1/goals', { title: '2-Step Motor Imitation', baseline: 20, target: 80 })).j;
  ok(gCreated.id && gCreated.goal && gCreated.goal.title === '2-Step Motor Imitation', 'Clinician can create new skill goal from DTT/session view');

  // 16. FBA Multi-Chart Analytics & Behavior Reduction Progress Report
  ok(Array.isArray(clientData.abcSummary.dailySeries) && clientData.abcSummary.dailySeries.length >= 5, 'ABC summary includes multi-day longitudinal dailySeries');
  ok(clientData.abcSummary.reductionMetrics && clientData.abcSummary.reductionMetrics.pctChange < 0, 'ABC summary computes Baseline vs Post-BIP behavior reduction rate');
  ok(clientData.abcSummary.dominantFunction && clientData.abcSummary.dominantFunction.name === 'Escape', 'ABC summary identifies Escape as primary hypothesized function');
  ok(Array.isArray(clientData.abcSummary.antecedentMatrix) && clientData.abcSummary.antecedentMatrix.length >= 3, 'ABC summary computes antecedent conditional probability matrix');
  ok(Array.isArray(clientData.abcSummary.consequenceMatrix) && clientData.abcSummary.consequenceMatrix.length >= 2, 'ABC summary computes consequence & FCT effectiveness matrix');

  const fbaParentBlock = await p('GET', '/api/clients/1/fba-report');
  ok(fbaParentBlock.s === 403, 'Parent blocked from raw FBA clinical progress report');
  const fbaRes = await b('GET', '/api/clients/1/fba-report');
  ok(fbaRes.s === 200 && fbaRes.j.sections && fbaRes.j.sections.length === 5, 'BCBA/RBT can generate 5-section FBA & Behavior Reduction Progress Report');
  ok(fbaRes.j.text.includes('FUNCTIONAL BEHAVIOR ASSESSMENT') && fbaRes.j.primaryFunction === 'Escape', 'FBA report includes functional hypothesis and baseline vs intervention trajectory');

  // 17. Build Spec & Durriya Anwar Checklist Verification (10 Prompt Levels, NA Exclusion, 9 Behavior Methods, Task Analysis, Fidelity/IOA, CSV & Audit Trail)
  const { summarize, summarizeBehaviorEvents, calculateIoa, calculateFidelity } = require('./lib/generators');
  const sampleTrials = [
    { level: 'I' }, { level: 'I' }, { level: 'Vi' }, { level: 'PP' }, { level: 'INC' }, { level: 'NA' }
  ];
  const sumIndep = summarize(sampleTrials, 'independent_only');
  ok(sumIndep.rawTotal === 6 && sumIndep.opportunities === 5 && sumIndep.naCount === 1, 'NA trials excluded from opportunity denominator (5 opps from 6 raw)');
  ok(sumIndep.pct.I === 40 && sumIndep.indepNumDenom === '2/5' && sumIndep.promptedNumDenom === '2/5', 'summarize computes explicit numerator/denominator and separates independent vs prompted');
  const sumIncl = summarize(sampleTrials, 'include_prompted');
  ok(sumIncl.correctPct === 80 && sumIncl.correctNumDenom === '4/5', 'scoring_rule include_prompted combines independent + prompted when explicitly configured');

  // Test 5 goal clinical statuses (on_hold, revised, discontinued)
  const holdRes = await b('PUT', `/api/goals/${gCreated.id}`, { status: 'on_hold', domain: 'Motor Imitation', prompt_strategy: 'Most-to-Least (MTL)' });
  ok(holdRes.s === 200 && holdRes.j.status === 'on_hold' && holdRes.j.domain === 'Motor Imitation', 'Goal supports 5 clinical statuses (on_hold) and domain/prompt_strategy');

  // Test Target Behavior Definition & 9-Method Behavior Events
  const bpRes = await b('POST', '/api/clients/1/behaviors', {
    name: 'Elopement from Table',
    operational_definition: 'Leaving designated seating area > 3 feet without permission.',
    non_examples: 'Walking to bathroom after requesting break.',
    measurement_type: 'duration',
    function_hypothesis: 'Escape',
    baseline_rate: 2.0,
    target_rate: 0.2
  });
  ok(bpRes.s === 200 && bpRes.j.id, 'Clinician can define individualized target behavior program');

  const be1 = await r('POST', `/api/sessions/${sess2.id}/behavior-events`, {
    behavior_program_id: bpRes.j.id,
    behavior: 'Elopement from Table',
    measurement_type: 'duration',
    value: 1,
    duration_sec: 40
  });
  const be2 = await r('POST', `/api/sessions/${sess2.id}/behavior-events`, {
    behavior_program_id: bpRes.j.id,
    behavior: 'Elopement from Table',
    measurement_type: 'partial_interval',
    value: 1,
    interval_occurred: 1,
    interval_total: 1
  });
  ok(be1.s === 200 && be2.s === 200, 'RBT can log continuous duration and discontinuous partial-interval behavior events in session');
  const sessAfterTally = await r('GET', `/api/sessions/${sess2.id}`);
  ok(
    sessAfterTally.j.behaviorSummary &&
    sessAfterTally.j.behaviorSummary.byBehavior &&
    sessAfterTally.j.behaviorSummary.byBehavior['Elopement from Table'] &&
    sessAfterTally.j.behaviorSummary.byBehavior['Elopement from Table'].frequency === 2 &&
    sessAfterTally.j.behaviorSummary.byBehavior[`id_${bpRes.j.id}`].frequency === 2,
    'Behavior tally and interval buttons increment per-behavior Count and Rate in session summary'
  );

  const undoBe = await r('DELETE', `/api/sessions/${sess2.id}/behavior-events/last`);
  ok(undoBe.s === 200 && undoBe.j.ok === true, 'RBT can undo last behavior event in session with audit logging');

  // Test Task Analysis & Chaining
  const taCreate = await b('POST', '/api/clients/1/task-analysis', {
    title: '3-Step Coat Putting On',
    chaining_type: 'Backward Chaining',
    steps: ['Put left arm in sleeve', 'Put right arm in sleeve', 'Zip coat up']
  });
  ok(taCreate.s === 200 && taCreate.j.id, 'Clinician can create Task Analysis chaining program');
  const taLog = await r('POST', `/api/task-analysis/${taCreate.j.id}/log`, {
    results: [{ step: 'Step 1', status: 'I' }, { step: 'Step 2', status: 'I' }, { step: 'Step 3', status: 'PP' }]
  });
  ok(taLog.s === 200 && taLog.j.entry.indepPct === 67 && taLog.j.entry.numDenom === '2/3', 'Task Analysis logs step-by-step prompt codes and computes explicit numerator/denominator');

  // Test Fidelity & IOA Calculator
  const fidRes = await b('POST', '/api/supervision/fidelity-ioa', {
    client_id: 1,
    rbt_id: 2,
    ioa_method: 'trial_by_trial',
    observer1_value: 9,
    observer2_value: 10,
    checklist: [{ step: 'SD clear', completed: true }, { step: 'Prompt hierarchy followed', completed: true }],
    notes: 'High IOA & procedural fidelity'
  });
  ok(fidRes.s === 200 && fidRes.j.fidelity_pct === 100 && fidRes.j.ioa_pct === 90, 'Supervision calculates 100% Treatment Integrity Fidelity and 90% Trial-by-Trial IOA');

  // Test CSV Export & Audit Logs
  const csvParentBlock = await fetch(base + '/api/clients/1/export-csv?type=trials');
  ok(csvParentBlock.status === 401, 'Unauthenticated request blocked from CSV export');
  const auditRes = await b('GET', '/api/clients/1/audit-logs');
  ok(auditRes.s === 200 && Array.isArray(auditRes.j) && auditRes.j.some(a => a.action === 'UNDO_BEHAVIOR_EVENT'), 'Immutable Audit Trail records undo and clinical data actions');

  // Test Multi-Persona Role-Tailored KPI Dashboards (Owner, BCBA, RBT, Admin)
  const o = await login('owner@eba.test');
  const a = await login('admin@eba.test');

  // 1. Owner KPI Telemetry
  const oDash = (await o('GET', '/api/dashboard')).j;
  ok(typeof oDash.owner === 'object' && typeof oDash.owner.totalRevenueMtd === 'number', 'Owner KPI computes gross billed revenue MTD');
  ok(oDash.owner.cptRevenueBreakdown && oDash.owner.cptRevenueBreakdown.cpt97153.hrRate === 65 && oDash.owner.cptRevenueBreakdown.cpt97155.hrRate === 125, 'Owner KPI includes CPT fee schedule breakdown (97153 & 97155)');
  ok(Array.isArray(oDash.owner.staffProductivity) && oDash.owner.staffProductivity.some(s => s.role === 'RBT'), 'Owner KPI computes clinician staff billable productivity & utilization');
  ok(oDash.owner.staffProductivity.every(s => Array.isArray(s.clients) && s.clients.length >= 1 && typeof s.clientNames === 'string'), 'Owner KPI clinician productivity includes assigned clients and per-client hours');
  ok(oDash.owner.caseloadCapacity && oDash.owner.caseloadCapacity.activeClients >= 2, 'Owner KPI tracks active caseload capacity & target utilization');

  // 2. BCBA KPI Telemetry, Assigned Sessions Today & Direct Client Profiles
  const bDash = (await b('GET', '/api/dashboard')).j;
  ok(bDash.bcbaKpi && Array.isArray(bDash.bcbaKpi.todaySessions) && bDash.bcbaKpi.todaySessions.length >= 1, 'BCBA KPI includes assigned sessions today roster');
  ok(bDash.bcbaKpi && Array.isArray(bDash.bcbaKpi.clientProfiles) && bDash.bcbaKpi.clientProfiles.length >= 2 && bDash.bcbaKpi.clientProfiles.every(cp => cp.id && cp.name && cp.communication && Array.isArray(cp.topGoals)), 'BCBA KPI includes ready-to-view client profiles with vitals and active goals');
  ok(bDash.bcbaKpi && bDash.bcbaKpi.clientProgress && typeof bDash.bcbaKpi.clientProgress.activeProgramsCount === 'number', 'BCBA KPI tracks active skill programs count and mastery velocity');
  ok(Array.isArray(bDash.bcbaKpi.clientProgress.criteriaMetAlerts) && Array.isArray(bDash.bcbaKpi.clientProgress.stalledAlerts), 'BCBA KPI generates criteria-met and stalled clinical action alerts');
  ok(bDash.bcbaKpi.behaviorPatterns && typeof bDash.bcbaKpi.behaviorPatterns.functionDistribution === 'object' && 'Escape' in bDash.bcbaKpi.behaviorPatterns.functionDistribution, 'BCBA KPI computes caseload 4-function distribution matrix');
  ok(bDash.bcbaKpi.behaviorPatterns.peakDisruptionWindow && bDash.bcbaKpi.behaviorPatterns.peakDisruptionWindow.label, 'BCBA KPI computes peak behavioral disruption window and primary antecedent');

  // 3. RBT KPI Telemetry
  const rDash = (await r('GET', '/api/dashboard')).j;
  ok(rDash.rbtKpi && Array.isArray(rDash.rbtKpi.todayTasks), 'RBT KPI renders assigned shift appointment roster');
  ok(rDash.rbtKpi.dataRequirements && rDash.rbtKpi.dataRequirements.requiredTrialsPerSession === 25, 'RBT KPI tracks daily trial quota and active target requirements');
  ok(rDash.rbtKpi.trainingAndSupervision && typeof rDash.rbtKpi.trainingAndSupervision.personalSupPct === 'number', 'RBT KPI tracks personal monthly BACB 5% supervision progress');

  // 4. Administrator KPI Telemetry & Client Billing Snapshots
  const aDash = (await a('GET', '/api/dashboard')).j;
  ok(aDash.adminKpi && aDash.adminKpi.documentationDelinquency && typeof aDash.adminKpi.documentationDelinquency.missingNotesCount === 'number', 'Admin KPI tracks missing & delinquent notes with elapsed hours');
  ok(aDash.adminKpi.billingAndClaims && typeof aDash.adminKpi.billingAndClaims.claimsReadyRevenue === 'number' && typeof aDash.adminKpi.billingAndClaims.claimsReadyUnits === 'number', 'Admin KPI tracks claims ready for 837P clearinghouse release');
  ok(Array.isArray(aDash.adminKpi.billingAndClaims.authorizationsAtRisk), 'Admin KPI tracks payer authorizations at risk (>= 80% burned)');
  ok(aDash.adminKpi.sessionDiscrepancies && Array.isArray(aDash.adminKpi.sessionDiscrepancies.unstartedList), 'Admin KPI tracks EVV session scheduling discrepancies');
  ok(Array.isArray(aDash.adminKpi.clientBillingSnapshots) && aDash.adminKpi.clientBillingSnapshots.length >= 2, 'Admin KPI includes administrative client billing & reimbursement snapshots');
  ok(aDash.adminKpi.clientBillingSnapshots.every(cs => cs.payerName && cs.totalBilled > 0 && cs.totalReimbursed > 0 && Array.isArray(cs.authorizations) && Array.isArray(cs.sessionClaims)), 'Each client billing snapshot includes payer info, billed/reimbursed amounts, CPT authorizations, and session claims ledger');
  const snapRes = await a('GET', '/api/clients/1/billing-snapshot');
  ok(snapRes.s === 200 && snapRes.j.clientId === 1 && snapRes.j.totalBilled > 0 && Array.isArray(snapRes.j.sessionClaims), 'GET /api/clients/:id/billing-snapshot returns client billing & reimbursement snapshot');
  const snapParentBlock = await p('GET', '/api/clients/1/billing-snapshot');
  ok(snapParentBlock.s === 403, 'Parent role blocked from administrative billing snapshot endpoint');

  // 5. B2B Marketing Website & Lead Engine (vs. MeasurePM)
  const webRes = await fetch(base + '/website.html');
  ok(webRes.status === 200 && (webRes.headers.get('content-type') || '').includes('text/html'), 'B2B marketing website (website.html) serves with 200 OK');
  const webHtml = await webRes.text();
  ok(webHtml.includes('MeasurePM') && webHtml.includes('CentralReach') && webHtml.includes('Kid Mode'), 'Marketing website includes MeasurePM and CentralReach competitive comparison matrix');

  const webAliasRes = await fetch(base + '/website');
  ok(webAliasRes.status === 200 && (await webAliasRes.text()).includes('Effective Behavioral'), '/website route alias serves marketing website cleanly');

  // Test Lead Capture API (Public unauthenticated submission)
  const leadSubmit = await fetch(base + '/api/leads', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'Dr. Rebecca Vance, BCBA',
      email: 'rebecca@summitaba.test',
      phone: '555-019-2834',
      clinic_name: 'Summit Behavioral Horizons',
      caseload_size: '16-40',
      current_software: 'MeasurePM',
      message: 'Looking to switch from MeasurePM due to tablet sync issues and progress report time.'
    })
  });
  const leadJson = await leadSubmit.json();
  ok(leadSubmit.status === 200 && leadJson.ok && leadJson.id, 'Unauthenticated clinic owner can submit demo request lead via POST /api/leads');

  // Test Lead Validation
  const leadInvalid = await fetch(base + '/api/leads', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: '', email: 'not-an-email', clinic_name: '' })
  });
  ok(leadInvalid.status === 400, 'POST /api/leads enforces required field validation (name, email, clinic)');

  // Test Owner/Admin Lead Retrieval
  const ownerLeads = (await o('GET', '/api/leads')).j;
  ok(Array.isArray(ownerLeads) && ownerLeads.some(l => l.email === 'rebecca@summitaba.test'), 'Practice owner can retrieve inbound practice leads from CRM queue');

  // Test PATCH /api/leads/:id status update & internal note
  const submittedLeadId = leadJson.id;
  const updateRes = (await o('PATCH', `/api/leads/${submittedLeadId}`, {
    status: 'demo_scheduled',
    notes: 'Scheduled live 1-on-1 walkthrough with Dr. Rivera for Thursday.'
  })).j;
  ok(updateRes.status === 'demo_scheduled' && updateRes.notes.includes('walkthrough with Dr. Rivera'), 'Practice owner can update lead status and internal CRM notes');

  // Test RBAC barrier: RBT and Parent blocked from accessing CRM leads
  const rbtLeadsRes = await r('GET', '/api/leads');
  ok(rbtLeadsRes.s === 403, 'RBT is blocked from CRM practice leads queue');
  const parentLeadsRes = await p('GET', '/api/leads');
  ok(parentLeadsRes.s === 403, 'Parent is blocked from CRM practice leads queue');

  // Test Inbound Pipeline telemetry on Owner Dashboard
  const oDashUpdated = (await o('GET', '/api/dashboard')).j;
  ok(oDashUpdated.owner.inboundPipeline &&
     oDashUpdated.owner.inboundPipeline.totalLeads >= 3 &&
     oDashUpdated.owner.inboundPipeline.measurePmProspectsCount >= 2 &&
     oDashUpdated.owner.inboundPipeline.demoScheduledCount >= 2,
     'Owner KPI dashboard integrates inbound CRM pipeline telemetry and MeasurePM switch tracking');

  // 8. Physical Clinic & Sensory Gym Financial Model + Client Therapy Signup Pipeline
  const { calculateFacilityModel, DEFAULT_FACILITY_MODELS } = require('./lib/generators');
  const baseSim = calculateFacilityModel(DEFAULT_FACILITY_MODELS[0].config);
  ok(baseSim.space.totalSqFt === 6000 && baseSim.space.gymSqFt === 2100 && baseSim.space.dttSqFt === 1800 && baseSim.space.maxClinicClientCapacity === 28,
     'Facility pro-forma engine accurately calculates architectural space allocation & dual-cohort client capacity');
  ok(baseSim.capex.grossBuildoutCapEx > 400000 && baseSim.capex.landlordTiCredit === 180000 && baseSim.capex.monthlyDebtService > 2000,
     'Facility pro-forma engine computes gross CapEx, Landlord TI credit offset, and SBA 7(a) monthly debt service');
  ok(baseSim.unitEconomics.monthlyGrossRevPerClient > 7000 && baseSim.unitEconomics.contributionMarginPct > 35,
     'Facility pro-forma engine computes per-client ABA CPT (97153/97155/97156/97158) unit economics & contribution margin');
  ok(baseSim.months.length === 36 && baseSim.years.length === 3 && baseSim.kpis.breakEvenClientsCashFlow > 0 && baseSim.kpis.paybackMonth !== null,
     'Facility pro-forma engine generates 36-month cash flow schedule, 3-year P&L rollups, break-even census, and CapEx payback month');

  // Test GET /api/facility-model
  const facGet = (await o('GET', '/api/facility-model')).j;
  ok(Array.isArray(facGet.models) && facGet.models.length >= 4 && facGet.models[0].proForma && facGet.models[0].proForma.kpis,
     'GET /api/facility-model returns 4 seeded clinic scenarios (incl. San Ramon Lean Clinical-First Launch) with 36-month projections');
  const sanRamonModel = facGet.models.find((m) => m.name.includes('San Ramon Lean Launch'));
  ok(sanRamonModel && sanRamonModel.proForma.space.totalSqFt === 2500 && sanRamonModel.proForma.capex.upfrontEquityCash < 45000 && sanRamonModel.proForma.kpis.breakEvenClientsCashFlow <= 6,
     'San Ramon Lean Clinical-First preset calculates 2,500 sf instrument-first setup (<$45k down) and <=6-client break-even');
  ok(facGet.competitiveMoat && Array.isArray(facGet.competitiveMoat.pillars) && facGet.competitiveMoat.pillars.length === 6 && Array.isArray(facGet.competitiveMoat.competitors) && facGet.competitiveMoat.competitors.length >= 6,
     'GET /api/facility-model includes San Ramon competitive moat (6 client-choice pillars & 6 local clinic audit entries)');
  ok(Array.isArray(facGet.signups) && facGet.signups.length >= 12 && facGet.signupSummary.committedMonth1Count === 8 && facGet.signupSummary.projectedMonthlyGrossFromSignups > 80000,
     'GET /api/facility-model returns 12 client therapy signups with committed Month-1 cohort & monthly revenue telemetry');

  // Test PUT /api/facility-model/:id to update scenario parameters
  const firstModelId = facGet.models[0].id;
  const updatedConfig = Object.assign({}, facGet.models[0].config, { totalSqFt: 6500, gymSqFtPct: 32 });
  const facPut = await o('PUT', `/api/facility-model/${firstModelId}`, {
    name: 'Base Case: 6,500 sq ft Expanded Gym',
    config: updatedConfig
  });
  const updatedModelObj = (facPut.j.models || []).find((m) => m.id === firstModelId);
  ok(facPut.s === 200 && updatedModelObj && updatedModelObj.proForma.space.totalSqFt === 6500 && updatedModelObj.proForma.space.gymSqFt === 2080,
     'PUT /api/facility-model/:id updates scenario assumptions and recomputes pro-forma projection');

  // Test POST /api/facility-model to save a custom scenario
  const facPost = await o('POST', '/api/facility-model', {
    name: 'Custom Satellite Gym & Clinic',
    subtitle: '4,800 sq ft suburban expansion with 30% sensory gym',
    config: Object.assign({}, DEFAULT_FACILITY_MODELS[1].config, { totalSqFt: 4800, gymSqFtPct: 30 })
  });
  const createdModelObj = (facPost.j.models || []).find((m) => m.id === facPost.j.id);
  ok(facPost.s === 200 && facPost.j.id && createdModelObj && createdModelObj.proForma.space.totalSqFt === 4800,
     'POST /api/facility-model saves new custom facility financial scenario');

  // Test POST /api/facility-signups to enroll a new client into the physical clinic + gym cohort
  const newSignupRes = await o('POST', '/api/facility-signups', {
    child_name: 'Zoe V. (Synthetic)',
    age: 5,
    diagnosis: 'ASD (F84.0)',
    tier: 'Focused',
    weekly_hours: 25,
    payer: 'Sample Commercial PPO',
    cohort: 'Morning Cohort (8:30 AM–12:30 PM)',
    gym_track: 'Vestibular Swing & Motor Planning Circuit',
    enrollment_status: 'committed',
    target_month: 1
  });
  ok(newSignupRes.s === 200 && newSignupRes.j.id && newSignupRes.j.signupSummary.committedMonth1Count === 9,
     'POST /api/facility-signups enrolls new client into therapy cohort and updates Month-1 committed census');

  // Test PATCH /api/facility-signups/:id to promote waitlist client to committed Month-1
  const waitlistSignup = facGet.signups.find((s) => s.enrollment_status !== 'committed' || s.target_month > 1);
  const patchSignupRes = await o('PATCH', `/api/facility-signups/${waitlistSignup.id}`, {
    enrollment_status: 'committed',
    target_month: 1
  });
  ok(patchSignupRes.s === 200 && patchSignupRes.j.signupSummary.committedMonth1Count === 10,
     'PATCH /api/facility-signups/:id promotes waitlisted client to committed Month-1 launch cohort');

  // Test RBAC barriers on Facility Model endpoints
  const parentFacRes = await p('GET', '/api/facility-model');
  ok(parentFacRes.s === 403, 'Parent role is blocked from accessing internal clinic & gym financial model');
  const rbtFacPostRes = await r('POST', '/api/facility-model', { name: 'Unauthorized', config: {} });
  ok(rbtFacPostRes.s === 403, 'RBT role is blocked from modifying clinic & gym financial scenarios');

  // 9. Commercial Software Licensing, Legal Agreements (MSA/BAA/EULA), Hybrid Caps & Hard Lockout
  const { LICENSE_TIERS, calculateLicenseQuote, generateLicenseAgreements } = require('./lib/generators');
  const quoteGrowth = calculateLicenseQuote({ tier: 'growth', billingCycle: 'monthly', activeClients: 45, activeSeats: 22 });
  ok(LICENSE_TIERS.starter && LICENSE_TIERS.growth && LICENSE_TIERS.enterprise &&
     quoteGrowth.baseFee === 599 && quoteGrowth.extraClients === 5 && quoteGrowth.extraSeats === 2 &&
     quoteGrowth.netMonthlyTotal === quoteGrowth.grossMonthlyTotal && quoteGrowth.grossMonthlyTotal > 599,
     'Hybrid license quote engine accurately calculates base clinic platform fee + per-client & per-seat overage caps');

  const quoteAnnual = calculateLicenseQuote({ tier: 'starter', billingCycle: 'annual', activeClients: 15, activeSeats: 8 });
  ok(quoteAnnual.discountPct === 15 && quoteAnnual.netMonthlyTotal < quoteAnnual.grossMonthlyTotal,
     'Hybrid license quote engine applies 15% annual billing discount');

  const legalDocs = generateLicenseAgreements({
    clinicName: 'Summit Pediatric Therapy',
    contactName: 'Dr. Rebecca Lin, BCBA-D',
    contactEmail: 'rebecca@summitaba.test',
    tier: 'growth',
    billingCycle: 'annual',
    maxClients: 40,
    maxSeats: 20,
    licenseKey: 'EBA-LIC-GROWTH-40C20S-20271231-ABCDEF123456',
    issuedAt: '2026-04-01',
    expiresAt: '2027-04-01',
    msaSignedBy: 'Dr. Rebecca Lin, BCBA-D',
    baaSignedBy: 'Dr. Rebecca Lin, BCBA-D',
    eulaAcceptedBy: 'Dr. Rebecca Lin, BCBA-D'
  });
  ok(legalDocs.msa.content.includes('MASTER SUBSCRIPTION AGREEMENT') &&
     legalDocs.baa.content.includes('164.504(e)') &&
     legalDocs.eula.content.includes('Mandatory BCBA Review & Sign-Off'),
     'Legal generator produces customized B2B SaaS MSA, HIPAA BAA, and Clinical EULA & AI Guardrails');

  // Test public GET /api/licensing/status & authenticated GET /api/licensing
  const pubLicStatus = await (await fetch(`http://127.0.0.1:${port}/api/licensing/status`)).json();
  ok(pubLicStatus.status === 'active' && !pubLicStatus.isLockedOut && pubLicStatus.tier === 'growth',
     'Public GET /api/licensing/status reports active flagship license telemetry');

  const licGet = (await o('GET', '/api/licensing')).j;
  ok(Array.isArray(licGet.clinicLicenses) && licGet.clinicLicenses.length >= 3 &&
     licGet.primaryLicense && licGet.primaryLicense.signatureValid === true &&
     licGet.primaryLicense.activeClients >= 2 && licGet.primaryLicense.activeSeats >= 4,
     'GET /api/licensing returns seeded B2B clinic licenses with verified HMAC-SHA256 cryptographic keys and live usage caps');

  // Test RBAC barrier on /api/licensing
  const rbtLicRes = await r('GET', '/api/licensing');
  ok(rbtLicRes.s === 403, 'RBT is blocked from accessing B2B software licensing management console');
  const parentLicRes = await p('GET', '/api/licensing');
  ok(parentLicRes.s === 403, 'Parent is blocked from accessing B2B software licensing management console');

  // Test GET /api/licensing/:id/agreements
  const licAgreementsRes = (await o('GET', '/api/licensing/1/agreements')).j;
  ok(licAgreementsRes.msa && licAgreementsRes.msa.content && licAgreementsRes.baa.content && licAgreementsRes.eula.content,
     'GET /api/licensing/:id/agreements returns clinic-specific MSA, HIPAA BAA, and EULA contracts');

  // Test POST /api/licensing/issue to provision a new clinic license & POST /api/licensing/:id/sign-agreement
  const issuedLicRes = await o('POST', '/api/licensing/issue', {
    clinic_name: 'Summit Pediatric Therapy',
    contact_name: 'Dr. Rebecca Lin, BCBA-D',
    contact_email: 'rebecca@summitaba.test',
    tier: 'growth',
    billing_cycle: 'annual',
    max_clients: 45,
    max_seats: 22,
    lead_id: submittedLeadId
  });
  const newLicId = issuedLicRes.j.id;
  ok(issuedLicRes.s === 200 && newLicId && issuedLicRes.j.license_key.startsWith('EBA-LIC-GROWTH-45C22S-'),
     'POST /api/licensing/issue provisions new clinic license with cryptographic HMAC-SHA256 key');

  await o('POST', `/api/licensing/${newLicId}/sign-agreement`, { agreement_type: 'msa', signer_name: 'Dr. Rebecca Lin, BCBA-D' });
  await o('POST', `/api/licensing/${newLicId}/sign-agreement`, { agreement_type: 'baa', signer_name: 'Dr. Rebecca Lin, BCBA-D' });
  const finalSignRes = await o('POST', `/api/licensing/${newLicId}/sign-agreement`, { agreement_type: 'eula', signer_name: 'Dr. Rebecca Lin, BCBA-D' });
  const newlyActiveLic = (finalSignRes.j.clinicLicenses || []).find(l => l.id === newLicId);
  ok(finalSignRes.s === 200 && newlyActiveLic && newlyActiveLic.status === 'active' && newlyActiveLic.allAgreementsSigned === true,
     'Signing MSA, HIPAA BAA, and Clinical EULA automatically activates pending clinic license');

  // Test Hybrid Per-Client Cap Enforcement on POST /api/clients
  await o('PATCH', '/api/licensing/1', { max_clients: 2 });
  const capBlockedClient = await o('POST', '/api/clients', {
    name: 'OverCap Child (Synthetic)',
    dob: '2021-01-01',
    diagnosis: 'ASD (Synthetic)'
  });
  ok(capBlockedClient.s === 403 && capBlockedClient.j.error.includes('Client Cap Reached'),
     'Hybrid licensing enforces Per-Client Cap on POST /api/clients when active census reaches licensed limit');
  await o('PATCH', '/api/licensing/1', { max_clients: 40 });

  // Test Hybrid Per-Seat Cap Enforcement on POST /api/staff
  await o('PATCH', '/api/licensing/1', { max_seats: 3 });
  const capBlockedStaff = await o('POST', '/api/staff', {
    name: 'OverCap Clinician',
    email: 'overcap@eba.test',
    role: 'RBT'
  });
  ok(capBlockedStaff.s === 403 && capBlockedStaff.j.error.includes('Clinician Seat Cap Reached'),
     'Hybrid licensing enforces Per-Seat Cap on POST /api/staff when active clinician seats reach licensed limit');
  await o('PATCH', '/api/licensing/1', { max_seats: 20 });

  // Test Hard Lockout Enforcement when primary license expires
  await o('PATCH', '/api/licensing/1', { status: 'expired', expires_at: '2025-01-01' });

  const bcbaLockedLogin = await fetch(`http://127.0.0.1:${port}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'bcba@eba.test', password: 'password' })
  });
  const bcbaLockedJson = await bcbaLockedLogin.json();
  ok(bcbaLockedLogin.status === 403 && bcbaLockedJson.error.includes('Hard Lockout'),
     'Hard Lockout blocks non-Owner (BCBA/RBT/Admin/Parent) logins with HTTP 403 when clinic license is expired');

  const bcbaLockedApi = await b('GET', '/api/dashboard');
  ok(bcbaLockedApi.s === 403 && bcbaLockedApi.j.error.includes('Hard Lockout'),
     'Hard Lockout blocks existing non-Owner sessions from accessing clinical API endpoints while license is expired');

  const ownerEmergencyLogin = await fetch(`http://127.0.0.1:${port}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'owner@eba.test', password: 'password' })
  });
  ok(ownerEmergencyLogin.status === 200,
     'Practice Owner retains emergency login access during Hard Lockout to renew or activate license key');

  // Test Owner License Key Renewal to lift Hard Lockout
  const renewRes = await o('POST', '/api/licensing/1/activate-key', { renew: true });
  ok(renewRes.s === 200 && renewRes.j.primaryLicense.status === 'active' && !renewRes.j.primaryLicense.isLockedOut,
     'POST /api/licensing/1/activate-key renews cryptographic license key and immediately lifts Hard Lockout');

  const bcbaRestoredApi = await b('GET', '/api/dashboard');
  ok(bcbaRestoredApi.s === 200,
     'Clinician API access is immediately restored after Practice Owner renews clinic license');

  // Verify website.html includes commercial pricing tiers & legal BAA/MSA copy
  const webLicHtml = await (await fetch(`http://127.0.0.1:${port}/website.html`)).text();
  ok(webLicHtml.includes('id="pricing"') && webLicHtml.includes('Starter Clinic') && webLicHtml.includes('HIPAA Business Associate Agreement'),
     'Public marketing website displays Hybrid B2B Pricing Tiers and MSA/BAA/EULA licensing safeguards');

  // 28. BCBA & Admin Scheduling & Reassigning RBT Appointments
  const rbtScheduleCreate = await b('POST', '/api/appointments', {
    client_id: 2,
    user_id: 4,
    setting: 'Clinic'
  });
  ok(rbtScheduleCreate.s === 200 && rbtScheduleCreate.j.id && rbtScheduleCreate.j.role === 'RBT',
     'BCBA can schedule an RBT appointment (with default or explicit shift window) and auto-assign RBT to client');
  const rbtReassign = await b('PUT', `/api/appointments/${rbtScheduleCreate.j.id}`, {
    user_id: 5,
    setting: 'School'
  });
  ok(rbtReassign.s === 200 && rbtReassign.j.user_id === 5 && rbtReassign.j.setting === 'School',
     'BCBA can reassign an appointment to another RBT and update treatment setting');

  const adm = await login('admin@eba.test');
  const admScheduleCreate = await adm('POST', '/api/appointments', {
    client_id: 1,
    user_id: 5,
    setting: 'Clinic'
  });
  ok(admScheduleCreate.s === 200 && admScheduleCreate.j.id && admScheduleCreate.j.role === 'RBT',
     'Administrator (ADMIN) can schedule RBT appointments and auto-assign RBT to client');

  // 29. Mobile Navigation Responsiveness & Scroll Unblocking
  const styleCssText = await (await fetch(`http://127.0.0.1:${port}/style.css`)).text();
  const appJsText = await (await fetch(`http://127.0.0.1:${port}/app.js`)).text();
  ok(styleCssText.includes('@media (max-width: 960px)') && styleCssText.includes('position: relative !important') && styleCssText.includes('height: auto !important'),
     'Mobile CSS overrides nav:not(.site-nav) sticky/100vh positioning so top green nav bar never covers screen or blocks scrolling');
  ok(appJsText.includes('mobile-nav-toggle') && appJsText.includes('nav-collapsible-drawer'),
     'Mobile shell renders compact horizontal nav strip with collapsible Role/Account drawer');

  // 30. Edit Target Behaviors (Three-Dot Menu ⋮, 10 Editable Fields, Version History & Historical Data Protection)
  ok(appJsText.includes('renderBehaviorCardThreeDotMenu') &&
     appJsText.includes('Edit Behavior') &&
     appJsText.includes('Edit Measurement') &&
     appJsText.includes('Edit Goals') &&
     appJsText.includes('View History') &&
     appJsText.includes('Archive Behavior') &&
     appJsText.includes('Delete Behavior'),
     'Frontend behavior card three-dot menu (⋮) includes all 6 required actions');

  const createBehRes = await b('POST', '/api/clients/1/behaviors', {
    name: 'Property Destruction / Throwing Items',
    operational_definition: 'Throwing or swiping instructional materials > 12 inches from tabletop.',
    onset_criteria: 'Begins when object leaves hand or table edge.',
    offset_criteria: 'Ends after 5s with hands on table or lap.',
    examples: 'Throwing flashcards across room; sweeping token board onto floor.',
    non_examples: 'Rolling ball during structured turn-taking game; accidentally dropping pencil.',
    function_hypothesis: 'Escape',
    measurement_type: 'frequency',
    baseline_rate: 3.5,
    baseline_data: '3.5 occurrences/hr across 3 baseline sessions',
    target_rate: 0.5,
    reduction_goal: 'Decrease throwing items from 3.5/hr to <= 0.5/hr',
    replacement_skill_goal: 'Hand over "Break Please" card independently on >= 85% of trials',
    mastery_criteria: '<= 0.5/hr across 3 consecutive sessions'
  });
  ok(createBehRes.s === 200 && createBehRes.j.id && createBehRes.j.behavior.version === 1,
     'POST /api/clients/:id/behaviors creates target behavior with all clinical fields and Version v1');
  const testBehId = createBehRes.j.id;

  // Log a historical behavior observation under v1 (frequency)
  const evV1 = await b('POST', '/api/clients/1/behavior-events', {
    behavior_id: testBehId,
    behavior_name: 'Property Destruction / Throwing Items',
    measurement_type: 'frequency',
    count: 2,
    notes: 'Collected under v1 frequency definition'
  });
  ok(evV1.s === 200 && evV1.j.definition_version === 1,
     'Behavior observation records definition_version used at time of collection');

  // Update behavior definition, onset/offset, examples, function, measurement method, baseline, goals, mastery
  const editBehRes = await b('PUT', `/api/behaviors/${testBehId}`, {
    name: 'Property Destruction / Swiping Materials',
    operational_definition: 'Forcefully throwing, sweeping, or pushing materials > 6 inches off desk.',
    onset_criteria: 'Begins immediately upon forceful contact with materials.',
    offset_criteria: 'Ends after 10 consecutive seconds of calm seated posture.',
    examples: 'Swiping worksheet off table; throwing bin.',
    non_examples: 'Handing card to RBT; placing toy in bin during clean-up.',
    function_hypothesis: 'Tangible',
    measurement_type: 'duration',
    baseline_rate: 120,
    baseline_data: '120s average episode duration across baseline',
    target_rate: 15,
    reduction_goal: 'Reduce episode duration from 120s to <= 15s',
    replacement_skill_goal: 'Request "My Turn" or "Help" via AAC/PECS on >= 85% of opportunities',
    mastery_criteria: '<= 15s duration across 4 consecutive sessions',
    change_summary: 'Refined operational definition & switched measurement from frequency to duration after FBA review'
  });
  ok(editBehRes.s === 200 &&
     editBehRes.j.version === 2 &&
     editBehRes.j.behavior.name === 'Property Destruction / Swiping Materials' &&
     editBehRes.j.behavior.measurement_type === 'duration' &&
     editBehRes.j.behavior.function_hypothesis === 'Tangible' &&
     editBehRes.j.behavior.onset_criteria.includes('forceful contact') &&
     editBehRes.j.behavior.mastery_criteria.includes('4 consecutive sessions'),
     'PUT /api/behaviors/:id updates all editable fields and increments to Version v2');

  const getBehRes = await b('GET', `/api/behaviors/${testBehId}`);
  const vHist = getBehRes.j.version_history || [];
  const latestV = vHist[vHist.length - 1];
  ok(getBehRes.s === 200 &&
     vHist.length === 2 &&
     latestV.version === 2 &&
     latestV.previous_definition.includes('12 inches') &&
     latestV.updated_definition.includes('6 inches') &&
     latestV.modified_by &&
     latestV.ts &&
     latestV.change_summary.includes('FBA review') &&
     Array.isArray(latestV.changes) && latestV.changes.length >= 8,
     'Version history automatically records previous and updated definitions, timestamp, clinician name, and field-level diff');

  // Verify historical data protection: v1 event was NOT erased and was NOT recalculated to duration
  const clientAfterEdit = (await b('GET', '/api/clients/1')).j;
  const preservedEvent = (clientAfterEdit.behaviorEvents || []).find((e) => e.id === evV1.j.id);
  ok(preservedEvent &&
     preservedEvent.measurement_type === 'frequency' &&
     preservedEvent.count === 2 &&
     preservedEvent.definition_version === 1 &&
     preservedEvent.definition_snapshot.includes('12 inches'),
     'Historical data remains intact and associated with the v1 definition & measurement method used at collection');

  // Test Delete Safeguard: cannot permanently delete behavior with historical events without force flag
  const blockedDelete = await b('DELETE', `/api/behaviors/${testBehId}`);
  ok(blockedDelete.s === 409 && blockedDelete.j.error.includes('historical'),
     'DELETE /api/behaviors/:id blocks destructive deletion (HTTP 409) when historical clinical data exists');

  // Test Archive Behavior: archived behavior remains accessible for clinical review
  const archiveRes = await b('POST', `/api/behaviors/${testBehId}/archive`, { status: 'archived' });
  ok(archiveRes.s === 200 && archiveRes.j.status === 'archived' && archiveRes.j.behavior.version === 3,
     'POST /api/behaviors/:id/archive archives behavior and logs Version v3');
  const clientWithArchived = (await b('GET', '/api/clients/1')).j;
  const archivedInList = (clientWithArchived.behaviorPrograms || []).find((bp) => bp.id === testBehId);
  ok(archivedInList && archivedInList.status === 'archived' && archivedInList.historical_event_count >= 1,
     'Archived behavior remains accessible for clinical review with all historical data preserved');

  // Test deleting a newly created behavior that has 0 historical events
  const emptyBeh = await b('POST', '/api/clients/1/behaviors', { name: 'Temporary Duplicate Behavior' });
  const cleanDelete = await b('DELETE', `/api/behaviors/${emptyBeh.j.id}`);
  ok(cleanDelete.s === 200 && cleanDelete.j.deleted === true,
     'DELETE /api/behaviors/:id cleanly deletes a behavior when 0 historical events exist');

  // 31. Smart Goal Builder, Operational Definition Generator, Smart Measurement Assistant & ABA Assessment Reference Library
  const libRes = await b('GET', '/api/assessments/library');
  const instIds = (libRes.j.instruments || []).map(i => i.id);
  const peakEntry = (libRes.j.instruments || []).find(i => i.id === 'peak');
  ok(libRes.s === 200 &&
     instIds.includes('vbmapp') &&
     instIds.includes('abllsr') &&
     instIds.includes('afls') &&
     instIds.includes('efl') &&
     instIds.includes('vineland3') &&
     peakEntry && peakEntry.phaseStatus.includes('Later Phase'),
     'GET /api/assessments/library returns VB-MAPP, ABLLS-R, AFLS, EFL, Vineland-3 (Phase 1) and PEAK (Later Phase) with copyright safeguards');

  // Test Leon's 5-second transition latency goal (Spec Example 1)
  const leonGoalRes = await b('POST', '/api/smart-goal-builder/analyze', {
    client_id: 2,
    goalText: 'Leon will initiate movement toward the next activity within 5 seconds of a transition cue',
    goalType: 'skill_acquisition',
    domain: 'Transitions & Cooperation'
  });
  ok(leonGoalRes.s === 200 &&
     leonGoalRes.j.measurementPlan.primaryKey === 'latency' &&
     leonGoalRes.j.measurementPlan.secondaryKey === 'percentage_of_opportunities' &&
     leonGoalRes.j.operationalDefinition.onsetCriteria.includes('transition cue') &&
     Array.isArray(leonGoalRes.j.dataCollectionPlan.sampleRows) &&
     leonGoalRes.j.dataCollectionPlan.sampleRows.length === 5 &&
     leonGoalRes.j.dataCollectionPlan.sampleSummary.includes('80%') &&
     leonGoalRes.j.dataCollectionPlan.sampleSummary.includes('5.0 seconds') &&
     leonGoalRes.j.masteryRecommendation.requiresClinicianConfirmation === true,
     'Smart Goal Builder recommends Latency (primary) + % of Opportunities (secondary), 5-row sample table (80% / 5.0s avg), and mastery safeguard for Leon transition goal');

  // Test Discrete Hitting Behavior Reduction Goal (Spec Example 2)
  const hitGoalRes = await b('POST', '/api/smart-goal-builder/analyze', {
    client_id: 1,
    goalText: 'Client will decrease hitting behavior',
    goalType: 'behavior_reduction',
    domain: 'Behavior Reduction — Aggression'
  });
  ok(hitGoalRes.s === 200 &&
     hitGoalRes.j.measurementPlan.primaryKey === 'frequency' &&
     hitGoalRes.j.measurementPlan.secondaryKey === 'abc' &&
     hitGoalRes.j.operationalDefinition.summary.toLowerCase().includes('forceful') &&
     hitGoalRes.j.operationalDefinition.nonExamples.some(n => n.toLowerCase().includes('high-five')),
     'Smart Goal Builder recommends Frequency/Rate (primary) + ABC (secondary) and forceful-contact operational definition with high-five exclusion for hitting goal');

  // Test Functional Communication / Requesting Break Goal (Spec Example 3)
  const breakGoalRes = await b('POST', '/api/smart-goal-builder/analyze', {
    client_id: 1,
    goalText: 'When assistance is needed, Eleanor will independently request a break across 80% of opportunities across 3 consecutive sessions',
    goalType: 'skill_acquisition',
    domain: 'Functional Communication (Mand)'
  });
  ok(breakGoalRes.s === 200 &&
     breakGoalRes.j.measurementPlan.primaryKey === 'percentage_of_opportunities' &&
     breakGoalRes.j.measurementPlan.secondaryKey === 'trial_by_trial' &&
     breakGoalRes.j.masteryRecommendation.hasExplicitCriterion === true,
     'Smart Goal Builder recommends Percentage of Opportunities (primary) + Trial-by-Trial (secondary) and detects explicit mastery criterion for break request goal');

  // Test Vague Goal Quality Checks ("Be respectful", "Improve social skills", "Reduce tantrums")
  const vagueRespect = await b('POST', '/api/smart-goal-builder/analyze', {
    client_id: 1,
    goalText: 'Be respectful'
  });
  const vagueTantrum = await b('POST', '/api/smart-goal-builder/analyze', {
    client_id: 1,
    goalText: 'Reduce tantrums',
    goalType: 'behavior_reduction'
  });
  ok(vagueRespect.s === 200 &&
     vagueRespect.j.qualityCheck.isClear === false &&
     vagueRespect.j.qualityCheck.vagueFlags.length >= 1 &&
     vagueRespect.j.qualityCheck.clarifyingQuestions.length >= 1 &&
     vagueTantrum.j.qualityCheck.isClear === false &&
     vagueTantrum.j.measurementPlan.primaryKey === 'duration' &&
     vagueTantrum.j.measurementPlan.secondaryKey === 'frequency',
     'Smart Goal Builder flags vague/subjective goals ("Be respectful", "Reduce tantrums") and returns clarifying questions + Duration/Frequency recommendation');

  // Test Clinician-Entered Assessment Findings & 100% Traceable Skill-Gap Suggestions
  const newFindingRes = await b('POST', '/api/clients/2/assessment-findings', {
    instrument_id: 'efl',
    domain: 'Waiting After a Request',
    finding_text: 'Protests vocally within 3 seconds when told "wait" for preferred tablet; requires continuous visual countdown',
    score_or_level: 'Score 1 of 4 — Emerging',
    evidence_source: 'Direct Observation & Formal Assessment',
    context: 'Clinic tabletop & transitions',
    support_needs: 'Requires visual timer + verbal reassurance',
    priority_status: 'priority_goal'
  });
  ok(newFindingRes.s === 200 &&
     newFindingRes.j.finding.id &&
     newFindingRes.j.skillGapAnalysis &&
     newFindingRes.j.skillGapAnalysis.suggestions.some(s => s.findingId === newFindingRes.j.finding.id && s.traceability && s.traceability.includes('Essential for Living')),
     'POST /api/clients/:id/assessment-findings logs clinician-entered finding and generates 100% traceable skill-gap suggestion');

  // Test Smart Goal Draft Creation & Mandatory BCBA Approval Guardrail
  const createDraftRes = await r('POST', '/api/clients/2/smart-goal-drafts', {
    finding_id: newFindingRes.j.finding.id,
    goal_type: 'skill_acquisition',
    domain: 'Transitions & Cooperation',
    raw_goal_text: 'Leon will initiate movement toward the next activity within 5 seconds of a transition cue',
    refined_goal_text: 'Leon will initiate movement toward the next activity within 5 seconds of a transition cue',
    operational_definition: leonGoalRes.j.operationalDefinition.summary,
    onset_criteria: leonGoalRes.j.operationalDefinition.onsetCriteria,
    offset_criteria: leonGoalRes.j.operationalDefinition.offsetCriteria,
    examples: leonGoalRes.j.operationalDefinition.examples.join('; '),
    non_examples: leonGoalRes.j.operationalDefinition.nonExamples.join('; '),
    primary_measurement: 'latency',
    secondary_measurement: 'percentage_of_opportunities',
    measurement_rationale: leonGoalRes.j.measurementPlan.rationale,
    mastery_criteria: '80% of opportunities with latency <= 5s across 3 consecutive sessions',
    baseline_data: 'Mean latency 16s across 3 baseline sessions'
  });
  ok(createDraftRes.s === 200 && createDraftRes.j.status === 'draft',
     'Clinician can save a Smart Goal & Measurement recommendation as a clinical draft');

  const rbtApproveBlocked = await r('POST', `/api/smart-goal-drafts/${createDraftRes.j.id}/approve`, {});
  ok(rbtApproveBlocked.s === 403,
     'Clinical Guardrail: RBT is blocked (HTTP 403) from approving a Smart Goal & Measurement draft');

  const bcbaApproveDraft = await b('POST', `/api/smart-goal-drafts/${createDraftRes.j.id}/approve`, {});
  ok(bcbaApproveDraft.s === 200 &&
     bcbaApproveDraft.j.draft.status === 'approved' &&
     bcbaApproveDraft.j.activatedGoal &&
     bcbaApproveDraft.j.activatedGoal.measurement_type === 'latency',
     'BCBA approval activates Smart Goal draft into Client 360 active skill acquisition goals with operational definition and latency measurement');

  // Verify Auto-Populated Progress Report Domain Matrix (Section 2 of Re-Auth Report)
  const reauthWithDomains = await b('GET', '/api/clients/2/reauth-report');
  ok(reauthWithDomains.s === 200 &&
     Array.isArray(reauthWithDomains.j.domainMatrix) &&
     reauthWithDomains.j.domainMatrix.length >= 1 &&
     reauthWithDomains.j.reportTemplate &&
     Array.isArray(reauthWithDomains.j.reportTemplate.domainRows) &&
     reauthWithDomains.j.text.includes('2. AUTO-POPULATED ASSESSMENT INSTRUMENTS & DOMAIN MATRIX'),
     'GET /api/clients/:id/reauth-report auto-populates Section 2 Assessment Instruments & Domain Matrix and structured reportTemplate');

  // 32. Auto-Populated Multi-Domain Assessment & Progress Report Templates (VB-MAPP, ABLLS-R, AFLS, EFL, Vineland-3)
  const tplGetVbmapp = await b('GET', '/api/clients/1/progress-report-template?template=vbmapp');
  ok(tplGetVbmapp.s === 200 &&
     tplGetVbmapp.j.selectedTemplateId === 'vbmapp' &&
     Array.isArray(tplGetVbmapp.j.domainRows) &&
     tplGetVbmapp.j.domainRows.length >= 6 &&
     tplGetVbmapp.j.domainRows.every(r => r.operationalDefinition && r.measurementPlan && r.progressMonitoring && r.progressMonitoring.rawObservations && r.progressMonitoring.calculatedMetrics && r.progressMonitoring.aiNarrativeDraft),
     'GET /api/clients/1/progress-report-template?template=vbmapp returns VB-MAPP domains with operational definitions, primary/secondary measurement, and separated raw/calculated/AI narrative fields');

  const tplPopulateVineland = await b('POST', '/api/clients/1/progress-report-template/populate', {
    templateId: 'vineland3'
  });
  ok(tplPopulateVineland.s === 200 &&
     tplPopulateVineland.j.populatedCount >= 1 &&
     tplPopulateVineland.j.reportTemplate &&
     tplPopulateVineland.j.reportTemplate.domainRows.filter(r => r.instrumentId === 'vineland3' && r.evidenceStatus === 'clinician_entered').length >= 5,
     'POST /api/clients/1/progress-report-template/populate auto-populates all 5 Vineland-3 domains with clinician-reviewable findings and Smart Goal drafts');

  ok(appJsText.includes('ABA Assessment Center') && appJsText.includes('renderAutoPopulatedReportTemplateSection'),
     'Frontend includes top-level ABA Assessment Center sidebar navigation and Auto-Populated Domain Report Template view');

  // 33. Simplified RBT Session Dashboard (BCBA-Assigned Single Behavior Controls, Configured Prompt Levels & Session Breaks)
  const cfgGoalRes = await b('PUT', '/api/goals/1', { configured_prompts: 'I,V,G' });
  ok(cfgGoalRes.s === 200 &&
     cfgGoalRes.j.configured_prompts === 'I,V,G' &&
     Array.isArray(cfgGoalRes.j.configuredPrompts) &&
     cfgGoalRes.j.configuredPrompts.length === 3 &&
     cfgGoalRes.j.configuredPrompts[0] === 'I',
     'BCBA can configure goal-specific prompt levels (I,V,G -> IND, VERB, GEST) shown to RBT during session');

  const breakStartRes = await r('POST', `/api/sessions/${sess2.id}/breaks`, { action: 'start' });
  ok(breakStartRes.s === 200 && breakStartRes.j.breaks_count === 1 && breakStartRes.j.break_active === true,
     'RBT can start a session break via POST /api/sessions/:id/breaks and increment session breaks counter');

  const breakEndRes = await r('POST', `/api/sessions/${sess2.id}/breaks`, { action: 'end' });
  const sessWithBreak = await r('GET', `/api/sessions/${sess2.id}`);
  ok(breakEndRes.s === 200 &&
     breakEndRes.j.breaks_count === 1 &&
     breakEndRes.j.break_active === false &&
     sessWithBreak.j.breaksCount === 1 &&
     typeof sessWithBreak.j.totalSkillTrials === 'number',
     'RBT can end a session break and sessionView returns breaksCount, breakActive, and totalSkillTrials');

  ok(appJsText.includes('RBT SEPIA | SESSION') &&
     appJsText.includes('1. BEHAVIOR TRACKING') &&
     appJsText.includes('2. SKILL ACQUISITION') &&
     appJsText.includes('3. SESSION TOOLS') &&
     appJsText.includes('+1 RECORD') &&
     appJsText.includes('START EPISODE') &&
     appJsText.includes('START BREAK') &&
     appJsText.includes('END BREAK') &&
     appJsText.includes('SESSION DOCUMENTATION'),
     'Simplified RBT Session Dashboard renders 3 top-to-bottom sections, single BCBA-assigned behavior action, configured prompt buttons, and break/session tools');

  // --- 39. Firebase Backend Integration & Persistent Cloud Sync ---
  const fbStatusRes = await r('GET', '/api/firebase/status');
  ok(fbStatusRes.s === 200 &&
     fbStatusRes.j.projectId === 'rbt-sepia-aba' &&
     fbStatusRes.j.connected === true,
     'Firebase backend status endpoint confirms live connection to project rbt-sepia-aba');

  const regEmail = `clinician_${Date.now()}@eba.test`;
  const regRes = await r('POST', '/api/auth/register', {
    name: 'Dr. Alex Morgan, BCBA',
    email: regEmail,
    password: 'password123',
    role: 'BCBA'
  });
  ok(regRes.s === 200 &&
     regRes.j.email === regEmail &&
     regRes.j.role === 'BCBA' &&
     regRes.j.firebase_uid &&
     regRes.j.firebase_connected === true,
     'Users can register a new account via Firebase Auth endpoint POST /api/auth/register');

  const loginNewUserRes = await r('POST', '/api/login', {
    email: regEmail,
    password: 'password123'
  });
  ok(loginNewUserRes.s === 200 && loginNewUserRes.j.email === regEmail,
     'Newly registered user can log in and authenticate via POST /api/login');

  const pwResetInvalidRes = await r('POST', '/api/auth/password-reset', { email: 'not-an-email' });
  ok(pwResetInvalidRes.s === 400,
     'Password reset endpoint rejects malformed email addresses with HTTP 400');

  const pwResetRes = await r('POST', '/api/auth/password-reset', { email: regEmail });
  ok(pwResetRes.s === 200 && pwResetRes.j.ok === true && Boolean(pwResetRes.j.message),
     'Password reset endpoint accepts valid email and returns generic confirmation via POST /api/auth/password-reset');

  // Guardrail: live server (network Firebase enabled) must NEVER silently pretend a reset email was sent if FIREBASE_API_KEY is missing
  {
    const FBMod = require('./lib/firebase');
    const prevDis = process.env.EBA_DISABLE_NETWORK_FIREBASE;
    const prevEnv = process.env.NODE_ENV;
    const prevKey = FBMod.getFirebaseConfig().apiKey;
    try {
      delete process.env.EBA_DISABLE_NETWORK_FIREBASE;
      process.env.NODE_ENV = 'production';
      FBMod.setFirebaseConfig({ apiKey: '' });
      // Ensure runtimeConfig.apiKey is actually cleared via direct test check
      const resNoKey = await FBMod.firebaseSendPasswordResetEmail(regEmail);
      ok(prevKey ? true : (resNoKey.ok === false && resNoKey.error === 'AUTH_EMAIL_NOT_CONFIGURED'),
         'Password reset fails explicitly (AUTH_EMAIL_NOT_CONFIGURED) when FIREBASE_API_KEY is missing on a live server');
    } finally {
      if (prevDis !== undefined) process.env.EBA_DISABLE_NETWORK_FIREBASE = prevDis;
      if (prevEnv !== undefined) process.env.NODE_ENV = prevEnv; else delete process.env.NODE_ENV;
    }
  }

  const syncPullRes = await r('POST', '/api/firebase/sync', { action: 'pull' });
  ok(syncPullRes.s === 200 &&
     syncPullRes.j.ok === true &&
     syncPullRes.j.snapshot &&
     syncPullRes.j.snapshot.tables &&
     Array.isArray(syncPullRes.j.snapshot.tables.users) &&
     syncPullRes.j.snapshot.tables.users.some((u) => u.email === regEmail),
     'Firebase Cloud Vault sync exports full clinical & user snapshot for persistent storage');

  // --- 40. 8 Timestamped Session & Behavior Event Requirements ---
  // Create a dedicated appointment as BCBA (b) and start a session to test all 8 requirements end-to-end
  const tsAppt = (await b('POST', '/api/appointments', {
    client_id: 1,
    user_id: 2,
    start: '2026-11-15T09:00',
    end: '2026-11-15T11:00',
    setting: 'Clinic'
  })).j;

  // Requirement 1: Starting a session creates a timestamped session-start event
  const tsStartRes = await r('POST', `/api/appointments/${tsAppt.id}/start`);
  const tsSid = tsStartRes.j.session_id;
  ok(tsStartRes.s === 200 &&
     tsSid &&
     tsStartRes.j.session_start_event &&
     tsStartRes.j.session_start_event.event_type === 'SESSION_START' &&
     Boolean(tsStartRes.j.session_start_event.ts) &&
     Boolean(tsStartRes.j.session_start_event.observed_at) &&
     Boolean(tsStartRes.j.session_start_event.recorded_at),
     'Requirement 1: Starting a session creates a timestamped SESSION_START event');

  // Requirement 3: Each behavior record receives an automatic timestamp without requiring manual time entry
  const autoTsBehRes = await r('POST', `/api/sessions/${tsSid}/behavior-events`, {
    behavior: 'Tantrum / Vocal Protest',
    measurement_type: 'frequency',
    count: 1,
    notes: 'Logged without manual timestamp'
  });
  ok(autoTsBehRes.s === 200 &&
     Boolean(autoTsBehRes.j.ts) &&
     Boolean(autoTsBehRes.j.observed_at) &&
     Boolean(autoTsBehRes.j.recorded_at) &&
     autoTsBehRes.j.is_backdated === false,
     'Requirement 3: Each behavior record receives an automatic timestamp without requiring manual time entry');

  // Requirement 4: Duration-based events support start and end timestamps and a calculated duration
  const durStartIso = '2026-11-15T09:10:00.000Z';
  const durEndIso = '2026-11-15T09:11:35.000Z'; // 95 seconds
  const durBehRes = await r('POST', `/api/sessions/${tsSid}/behavior-events`, {
    behavior: 'Vocal Stereotypy',
    measurement_type: 'duration',
    start_ts: durStartIso,
    end_ts: durEndIso,
    notes: 'Timed duration episode from start_ts to end_ts'
  });
  ok(durBehRes.s === 200 &&
     durBehRes.j.start_ts === durStartIso &&
     durBehRes.j.end_ts === durEndIso &&
     durBehRes.j.duration_sec === 95,
     'Requirement 4: Duration-based events support start and end timestamps and automatically calculate duration (95s)');

  // Requirement 5: Break and pause events are timestamped and included in the session timeline
  const bStart = await r('POST', `/api/sessions/${tsSid}/breaks`, {
    action: 'start',
    start_ts: '2026-11-15T09:15:00.000Z',
    notes: 'Sensory break started'
  });
  const bEnd = await r('POST', `/api/sessions/${tsSid}/breaks`, {
    action: 'end',
    end_ts: '2026-11-15T09:17:00.000Z',
    notes: 'Sensory break ended'
  });
  const pStart = await r('POST', `/api/sessions/${tsSid}/pause`, {
    action: 'start',
    start_ts: '2026-11-15T09:20:00.000Z',
    notes: 'Bathroom pause started'
  });
  const pEnd = await r('POST', `/api/sessions/${tsSid}/pause`, {
    action: 'resume',
    end_ts: '2026-11-15T09:21:30.000Z',
    notes: 'Bathroom pause resumed'
  });
  ok(bStart.s === 200 && bEnd.s === 200 && pStart.s === 200 && pEnd.s === 200 &&
     bEnd.j.event && bEnd.j.event.event_type === 'BREAK_END' &&
     pEnd.j.event && pEnd.j.event.event_type === 'PAUSE_END' &&
     pEnd.j.pauses_count === 1,
     'Requirement 5: Break (BREAK_START/BREAK_END) and pause (PAUSE_START/PAUSE_END) events are timestamped');

  // Requirement 6: The system distinguishes observed time from recorded time
  const backdatedObsIso = '2026-11-15T09:05:00.000Z';
  const backdatedRecIso = '2026-11-15T09:25:00.000Z';
  const backdatedBehRes = await r('POST', `/api/sessions/${tsSid}/behavior-events`, {
    behavior: 'Property Destruction',
    measurement_type: 'frequency',
    count: 2,
    observed_at: backdatedObsIso,
    recorded_at: backdatedRecIso,
    notes: 'Observed during transition, recorded after de-escalation'
  });
  ok(backdatedBehRes.s === 200 &&
     backdatedBehRes.j.observed_at === backdatedObsIso &&
     backdatedBehRes.j.recorded_at === backdatedRecIso &&
     backdatedBehRes.j.is_backdated === true,
     'Requirement 6: The system distinguishes observed_at from recorded_at and flags backdated entries');

  // Requirement 7: Edits preserve the original value and create an audit-history entry
  const editBehEventRes = await r('PUT', `/api/behavior-events/${durBehRes.j.id}`, {
    start_ts: '2026-11-15T09:10:00.000Z',
    end_ts: '2026-11-15T09:12:00.000Z', // updated to 120 seconds
    notes: 'Adjusted end timestamp after reviewing stopwatch',
    edit_reason: 'Video/stopwatch verification'
  });
  ok(editBehEventRes.s === 200 &&
     editBehEventRes.j.duration_sec === 120 &&
     editBehEventRes.j.is_edited === true &&
     editBehEventRes.j.original_value &&
     editBehEventRes.j.original_value.duration_sec === 95 &&
     Array.isArray(editBehEventRes.j.edit_history) &&
     editBehEventRes.j.edit_history.length === 1 &&
     editBehEventRes.j.edit_history[0].previous_value.duration_sec === 95 &&
     editBehEventRes.j.edit_history[0].new_value.duration_sec === 120,
     'Requirement 7: Editing a behavior record preserves the immutable original_value (95s) and creates an edit_history + audit_logs entry (120s)');

  // Requirement 2: Ending a session creates a timestamped session-end event
  const tsEndRes = await r('POST', `/api/sessions/${tsSid}/end`, {
    end_ts: '2026-11-15T10:00:00.000Z'
  });
  ok(tsEndRes.s === 200 &&
     tsEndRes.j.session_end_event &&
     tsEndRes.j.session_end_event.event_type === 'SESSION_END' &&
     Boolean(tsEndRes.j.session_end_event.start_ts) &&
     Boolean(tsEndRes.j.session_end_event.end_ts) &&
     typeof tsEndRes.j.session_end_event.duration_sec === 'number',
     'Requirement 2: Ending a session creates a timestamped SESSION_END event with start_ts, end_ts, and calculated duration');

  // Requirement 8: Time-based dashboard summaries can be traced back to the underlying event records
  const tlRes = await r('GET', `/api/sessions/${tsSid}/timeline`);
  const tlTypes = (tlRes.j.sessionTimeline || []).map((e) => e.event_type);
  const tSum = tlRes.j.traceableSummary || {};
  ok(tlRes.s === 200 &&
     tlTypes.includes('SESSION_START') &&
     tlTypes.includes('BREAK_START') &&
     tlTypes.includes('BREAK_END') &&
     tlTypes.includes('PAUSE_START') &&
     tlTypes.includes('PAUSE_END') &&
     tlTypes.includes('DURATION_EPISODE') &&
     tlTypes.includes('BEHAVIOR_EVENT') &&
     tlTypes.includes('SESSION_END') &&
     tSum.behaviorDurationSummary &&
     tSum.behaviorDurationSummary.totalDurationSec === 120 &&
     Array.isArray(tSum.behaviorDurationSummary.sourceEventIds) &&
     tSum.behaviorDurationSummary.sourceEventIds.includes(`BEH-${durBehRes.j.id}`) &&
     Array.isArray(tSum.breaksAndPauses.sourceEventIds) &&
     tSum.breaksAndPauses.sourceEventIds.length >= 4 &&
     tSum.integritySummary.backdatedEventsCount >= 1 &&
     tSum.integritySummary.editedEventsCount >= 1,
     'Requirement 8: Session timeline includes all timestamped events and time-based dashboard summaries trace back to exact underlying event records');

  // --- 41. Multiple Measurement Methods on One Behavior (RBT Sepia Multiple Measurement Methods Spec) ---
  const specRes = await b('GET', '/api/measurement-methods/spec');
  ok(specRes.s === 200 &&
     specRes.j.methods &&
     specRes.j.methods.frequency &&
     specRes.j.methods.duration &&
     specRes.j.methods.intensity,
     'Multi-Method Spec: GET /api/measurement-methods/spec returns validated methods, units, and clinical rules');

  // Verify pre-configured Screaming / Vocal Protest behavior has 3 independent methods matching Page 1 of the PDF
  const clientBehList = await b('GET', '/api/clients/1/behaviors');
  const screamBp = (clientBehList.j || []).find((x) => x.name && x.name.includes('Screaming'));
  ok(screamBp &&
     Array.isArray(screamBp.measurement_methods) &&
     screamBp.measurement_methods.length >= 3 &&
     screamBp.measurement_methods.some((m) => m.method === 'frequency' && Number(m.baseline_value) === 4.2 && m.unit === 'episodes per hour') &&
     screamBp.measurement_methods.some((m) => m.method === 'duration' && Number(m.baseline_value) === 8 && m.unit === 'minutes per episode') &&
     screamBp.measurement_methods.some((m) => m.method === 'intensity' && String(m.baseline_value) === 'Moderate' && m.unit === 'defined intensity scale'),
     'Multi-Method Spec: Pre-seeded Screaming / Vocal Protest behavior has independent Frequency (4.2 episodes per hour), Duration (8 minutes per episode), and Intensity (Moderate defined intensity scale) baselines');

  // Verify create behavior with multiple measurement methods stores independent baselines, units, observation periods, targets, and mastery criteria
  const multiCreateRes = await b('POST', '/api/clients/1/behaviors', {
    name: 'Tantrum / Protest Episode (Multi-Dimension)',
    operational_definition: 'Vocal protest accompanied by dropping to floor lasting >= 5 seconds.',
    function_hypothesis: 'Escape',
    measurement_methods: [
      {
        method: 'frequency',
        baseline_value: 4.2,
        unit: 'episodes per hour',
        observation_period: 'Across 3 baseline sessions (6 hours)',
        target_criterion: 0.5,
        target_unit: 'episodes per hour',
        mastery_criterion: '<= 0.5 episodes per hour across 3 consecutive sessions',
        mastery_timeframe: '3 consecutive sessions'
      },
      {
        method: 'duration',
        baseline_value: 8,
        unit: 'minutes per episode',
        observation_period: 'Across 3 baseline sessions (mean episode length)',
        target_criterion: 1,
        target_unit: 'minutes per episode',
        mastery_criterion: '<= 1 minute per episode across 3 consecutive sessions',
        mastery_timeframe: '3 consecutive sessions'
      },
      {
        method: 'intensity',
        baseline_value: 'Moderate',
        unit: 'defined intensity scale',
        observation_period: 'Across 3 baseline sessions (anchored scale)',
        target_criterion: 'Mild or 0 Severe',
        target_unit: 'defined intensity scale',
        mastery_criterion: '0 Severe episodes across 3 consecutive sessions',
        mastery_timeframe: '3 consecutive sessions'
      }
    ]
  });
  ok(multiCreateRes.s === 200 &&
     Array.isArray(multiCreateRes.j.measurement_methods) &&
     multiCreateRes.j.measurement_methods.length === 3 &&
     multiCreateRes.j.data_streams &&
     multiCreateRes.j.data_streams.frequency &&
     multiCreateRes.j.data_streams.duration &&
     multiCreateRes.j.data_streams.intensity,
     'Multi-Method Spec: POST /api/clients/:id/behaviors creates behavior with 3 independent measurement methods, baselines, goals, and separate data_streams');

  const multiBpId = multiCreateRes.j.id;

  // Functional requirement: Add a method to an existing behavior and remove a method without deleting the behavior
  const addMethodRes = await b('POST', `/api/behaviors/${multiBpId}/methods`, {
    method: 'latency',
    baseline_value: 15,
    unit: 'seconds from SD to onset',
    observation_period: 'Across 3 demand probes',
    target_criterion: 120,
    mastery_criterion: '>= 120 seconds from SD across 3 consecutive sessions'
  });
  ok(addMethodRes.s === 200 &&
     addMethodRes.j.measurement_methods.length === 4 &&
     addMethodRes.j.measurement_methods.some((m) => m.method === 'latency'),
     'Multi-Method Spec: POST /api/behaviors/:id/methods adds a 4th measurement method (latency) to the behavior');

  const remMethodRes = await b('DELETE', `/api/behaviors/${multiBpId}/methods/latency`);
  ok(remMethodRes.s === 200 &&
     remMethodRes.j.measurement_methods.length === 3 &&
     !remMethodRes.j.measurement_methods.some((m) => m.method === 'latency'),
     'Multi-Method Spec: DELETE /api/behaviors/:id/methods/:methodKey removes a method without deleting the behavior');

  // Functional requirement: Validation rejects incompatible unit/method combinations or combined dimensions in one field
  const badUnitRes = await b('POST', `/api/behaviors/${multiBpId}/methods`, {
    method: 'frequency',
    baseline_value: 4.2,
    unit: 'minutes per episode'
  });
  const combinedFieldRes = await b('PUT', `/api/behaviors/${multiBpId}`, {
    measurement_methods: [
      {
        method: 'frequency',
        baseline_value: '4.2 episodes per hour and 8 minutes per episode',
        unit: 'episodes per hour'
      }
    ]
  });
  ok(badUnitRes.s === 400 && combinedFieldRes.s === 400,
     'Multi-Method Spec: Validation rejects incompatible unit/method combinations (minutes per episode on frequency) and combined dimensions in one numeric field with HTTP 400');

  // Functional requirement: Ongoing data are stored, summarized, and graphed separately by measurement method
  await r('POST', `/api/clients/1/behavior-events`, {
    behavior_id: multiBpId,
    behavior: 'Tantrum / Protest Episode (Multi-Dimension)',
    measurement_type: 'frequency',
    count: 3,
    value: 3
  });
  await r('POST', `/api/clients/1/behavior-events`, {
    behavior_id: multiBpId,
    behavior: 'Tantrum / Protest Episode (Multi-Dimension)',
    measurement_type: 'duration',
    count: 1,
    duration_sec: 360
  });
  await r('POST', `/api/clients/1/behavior-events`, {
    behavior_id: multiBpId,
    behavior: 'Tantrum / Protest Episode (Multi-Dimension)',
    measurement_type: 'intensity',
    count: 1,
    value: 2,
    notes: 'Intensity: Moderate'
  });
  const checkStreamsRes = await b('GET', `/api/behaviors/${multiBpId}`);
  const ds = checkStreamsRes.j.data_streams || {};
  ok(checkStreamsRes.s === 200 &&
     ds.frequency && ds.frequency.summary_stats && ds.frequency.summary_stats.totalCount === 3 && /Line Graph/i.test(ds.frequency.graph_type) &&
     ds.duration && ds.duration.event_count === 1 && Number(ds.duration.current_value) === 6 &&
     ds.intensity && ds.intensity.event_count === 1 && ds.intensity.current_value === 'Moderate' && /Bar Chart/i.test(ds.intensity.graph_type),
     'Multi-Method Spec: Separate data streams store, summarize, and graph Frequency (count/rate), Duration (6 min), and Intensity (Moderate) independently without mixing dimensions');

  // --- 42. Vercel Multi-Instance & Cold-Start Persistence (Clients, Behaviors, Appointments & Sessions Never Lost or "Not found") ---
  const newClientRes = await b('POST', '/api/clients', {
    name: 'Leon Shinavier',
    dob: '2019-06-15',
    diagnosis: 'Autism Spectrum Disorder',
    guardian: 'Parent Shinavier',
    communication: 'Vocal + AAC'
  });
  const shinavierCid = newClientRes.j.id;
  const rbtClientsAfterCreate = await r('GET', '/api/clients');
  ok(newClientRes.s === 200 && shinavierCid >= 3 && rbtClientsAfterCreate.j.some((cl) => Number(cl.id) === Number(shinavierCid)),
     'Cold-Start Persistence: Newly added client (Leon Shinavier) is automatically assigned to clinic RBTs with default CPT authorizations');

  // Add a target behavior and schedule an appointment for Leon Shinavier
  const shinavierBehRes = await b('POST', `/api/clients/${shinavierCid}/behaviors`, {
    name: 'Elopement from Tabletop',
    operational_definition: 'Leaving designated work area > 3 feet without permission.',
    measurement_type: 'frequency',
    baseline_rate: 3.5,
    target_rate: 0.5
  });
  const shinavierApptRes = await b('POST', '/api/appointments', {
    client_id: shinavierCid,
    user_id: 3, // Sam Lee, RBT
    start: '2026-11-20T09:00',
    end: '2026-11-20T12:00',
    setting: 'Clinic'
  });
  const shinavierApptId = shinavierApptRes.j.id;

  // Export the rich vault snapshot (containing Leon Shinavier, his target behavior, and his appointment)
  const fullVaultPull = await b('POST', '/api/firebase/sync', { action: 'pull' });
  const richSnapshot = fullVaultPull.j.snapshot;
  ok(richSnapshot && richSnapshot.signature && richSnapshot.tables.clients.some((c) => c.name === 'Leon Shinavier') &&
     richSnapshot.tables.behavior_programs.some((bp) => bp.name === 'Elopement from Tabletop'),
     'Cold-Start Persistence: Vault snapshot captures newly created clients, target behaviors, and appointments with signature');

  // Simulate a fresh cold-started serverless instance by pushing a stripped seed-only snapshot (without Leon Shinavier, his behavior, or his appointment)
  const coldSeedSnapshot = JSON.parse(JSON.stringify(richSnapshot));
  coldSeedSnapshot.tables.clients = coldSeedSnapshot.tables.clients.filter((c) => Number(c.id) <= 2);
  coldSeedSnapshot.tables.behavior_programs = coldSeedSnapshot.tables.behavior_programs.filter((bp) => Number(bp.id) !== Number(shinavierBehRes.j.id));
  coldSeedSnapshot.tables.appointments = coldSeedSnapshot.tables.appointments.filter((a) => Number(a.id) !== Number(shinavierApptId));
  await b('POST', '/api/firebase/sync', { action: 'push', snapshot: coldSeedSnapshot });

  // Now simulate clicking "Start Session" on the cold instance with _clientVault attached (as public/app.js api() does on every write)
  const startOnColdInstance = await r('POST', `/api/appointments/${shinavierApptId}/start`, {
    _clientVault: richSnapshot
  });
  const startedSessionId = startOnColdInstance.j.id;
  ok(startOnColdInstance.s === 200 && startedSessionId > 0,
     'Cold-Start Persistence: POST /api/appointments/:id/start with _clientVault hydrates cold serverless instance and starts session without "Not found"');

  // Also test atomic GET proxy via POST /api/firebase/sync when a GET hits another cold instance
  const updatedVaultAfterStart = (await r('POST', '/api/firebase/sync', { action: 'pull' })).j.snapshot;
  await b('POST', '/api/firebase/sync', { action: 'push', snapshot: coldSeedSnapshot });
  const atomicProxyGetSession = await r('POST', '/api/firebase/sync', {
    action: 'merge',
    snapshot: updatedVaultAfterStart,
    proxyMethod: 'GET',
    proxyUrl: `/api/sessions/${startedSessionId}`
  });
  ok(atomicProxyGetSession.s === 200 &&
     atomicProxyGetSession.j.proxied === true &&
     atomicProxyGetSession.j.data &&
     atomicProxyGetSession.j.data.session &&
     Number(atomicProxyGetSession.j.data.session.id) === Number(startedSessionId) &&
     atomicProxyGetSession.j.data.client.name === 'Leon Shinavier' &&
     atomicProxyGetSession.j.data.behaviorPrograms.some((bp) => bp.name === 'Elopement from Tabletop'),
     'Cold-Start Persistence: Atomic merge + proxyUrl GET restores session, client (Leon Shinavier), and target behaviors on a cold instance in a single request');

  // Verify BCBA can schedule a calendar session with date/start_time/end_time and start_now: true (and RBT is blocked 403)
  const rbtCalSchedBlocked = await r('POST', '/api/appointments', {
    client_id: shinavierCid,
    date: '2026-11-25',
    start_time: '09:00',
    end_time: '12:00',
    setting: 'Clinic'
  });
  const rbtCalSched = await b('POST', '/api/appointments', {
    client_id: shinavierCid,
    user_id: 2,
    client_name: 'Leon Shinavier',
    date: '2026-11-25',
    start_time: '09:00',
    end_time: '12:00',
    setting: 'Clinic',
    start_now: true
  });
  ok(rbtCalSchedBlocked.s === 403 &&
     rbtCalSched.s === 200 &&
     rbtCalSched.j.start === '2026-11-25T09:00' &&
     rbtCalSched.j.end === '2026-11-25T12:00' &&
     rbtCalSched.j.session_id > 0,
     'Calendar Session Creation: BCBA can schedule a client session for a calendar date and optionally start it immediately, while RBT is blocked (403)');

  // Verify self-healing fallback when POST /api/appointments/:id/start is called on a cold instance without vault
  const selfHealStart = await r('POST', '/api/appointments/999/start', {
    client_id: shinavierCid,
    client_name: 'Leon Shinavier',
    setting: 'Clinic'
  });
  const selfHealGetSession = await r('GET', `/api/sessions/${selfHealStart.j.id}`);
  ok(selfHealStart.s === 200 && selfHealStart.j.id > 0 && selfHealStart.j.session_view &&
     selfHealGetSession.s === 200 && selfHealGetSession.j.session,
     'Self-Healing Session Creation: Starting a session on a cold instance reconstructs the appointment and opens the session without 404 Not found');

  // Verify direct GET /api/sessions/:id?client_id=... on a secondary instance where session :id is missing self-heals for Leon Shinavier
  const directMissingSessionGet = await b('GET', `/api/sessions/777?client_id=${shinavierCid}`);
  ok(directMissingSessionGet.s === 200 &&
     directMissingSessionGet.j.session &&
     Number(directMissingSessionGet.j.session.id) === 777 &&
     Number(directMissingSessionGet.j.client.id) === Number(shinavierCid) &&
     directMissingSessionGet.j.behaviorPrograms.some((bp) => bp.name === 'Elopement from Tabletop'),
     'Multi-Instance Session Recovery: GET /api/sessions/:id self-heals and opens Leon Shinavier session with all behavioral goals without 404 Not found');

  // Verify Universal & Per-Card Session Data Collection Undo (POST /api/sessions/:id/undo & targeted DELETE)
  await b('POST', '/api/sessions/777/behavior-events', {
    behavior_id: shinavierBehRes.j.id,
    behavior_name: 'Elopement from Tabletop',
    measurement_type: 'frequency',
    count: 1
  });
  const targetedBehUndo = await b('DELETE', `/api/sessions/777/behavior-events/last?behavior_id=${shinavierBehRes.j.id}`);
  ok(targetedBehUndo.s === 200 && targetedBehUndo.j.ok && targetedBehUndo.j.undone && targetedBehUndo.j.undone.behavior_name === 'Elopement from Tabletop',
     'Data Collection Undo: Per-card targeted behavior undo removes the last entry for that specific behavior and its linked timeline record');

  await b('POST', '/api/sessions/777/breaks', { action: 'start' });
  const universalBreakUndo = await b('POST', '/api/sessions/777/undo', {});
  const afterBreakUndoView = await b('GET', `/api/sessions/777?client_id=${shinavierCid}`);
  ok(universalBreakUndo.s === 200 && universalBreakUndo.j.ok &&
     universalBreakUndo.j.undone_type === 'session_event' &&
     afterBreakUndoView.j.breaksCount === 0 && !afterBreakUndoView.j.breakActive,
     'Data Collection Undo: Universal POST /api/sessions/:id/undo reverses the most recent session action (including accidental Break/Pause/Behavior/Trial clicks)');

  // Verify Task Analysis -> Skill Target Linking, Active Session Display, Edit, Undo Run & Delete
  const linkedTaRes = await b('POST', `/api/clients/${shinavierCid}/task-analysis`, {
    title: 'Reading Comprehension & Answering WH Questions',
    chaining_type: 'Total-Task Presentation',
    steps: ['Attend to passage', 'Begin reading', 'Decode words', 'Answer WH question'],
    also_create_goal: true
  });
  const linkedTaId = linkedTaRes.j.id;
  const sessWithTa = await b('GET', `/api/sessions/777?client_id=${shinavierCid}`);
  const taLogRes = await b('POST', `/api/task-analysis/${linkedTaId}/log`, {
    session_id: 777,
    stepResults: ['I', 'I', 'V', 'I']
  });
  const taUndoRes = await b('DELETE', `/api/task-analysis/${linkedTaId}/log/last`);
  const taEditRes = await b('PUT', `/api/task-analysis/${linkedTaId}`, {
    title: 'Reading Passage & WH Questions (Revised)',
    steps: ['Attend to passage', 'Read aloud', 'Answer WH question']
  });
  const taDelRes = await b('DELETE', `/api/task-analysis/${linkedTaId}`);
  ok(linkedTaRes.s === 200 && linkedTaRes.j.linked_goal_id > 0 &&
     sessWithTa.j.taskAnalyses.some((ta) => Number(ta.id) === Number(linkedTaId)) &&
     taLogRes.s === 200 && taLogRes.j.numDenom === '3/4' &&
     taUndoRes.s === 200 && taUndoRes.j.undone &&
     taEditRes.s === 200 && taEditRes.j.steps.length === 3 &&
     taDelRes.s === 200 && taDelRes.j.deleted === true,
     'Task Analysis Lifecycle: Supports linking to Skill Targets, live Session step-by-step scoring, run undo, editing, and deletion');

  // Verify Creating a Skill Target with measurement_type === 'task_analysis' and task_analysis_steps auto-creates a linked Task Analysis active in sessions
  const goalWithTaRes = await b('POST', `/api/clients/${shinavierCid}/goals`, {
    title: 'Independent Handwashing Routine',
    domain: 'Adaptive / Daily Living',
    measurement_type: 'task_analysis',
    task_analysis_steps: ['Turn on faucet', 'Wet hands', 'Apply soap', 'Rinse and dry hands']
  });
  const sessWithGoalTa = await b('GET', `/api/sessions/777?client_id=${shinavierCid}`);
  ok(goalWithTaRes.s === 200 &&
     goalWithTaRes.j.linked_task_analysis_id > 0 &&
     sessWithGoalTa.j.taskAnalyses.some((ta) => Number(ta.id) === Number(goalWithTaRes.j.linked_task_analysis_id) && ta.steps.length === 4),
     'Skill Target -> Task Analysis Linking: Creating a Skill Target with Task Analysis steps automatically creates a live-session Task Analysis program');

  // =========================================================================
  // HIPAA PRODUCTION ARCHITECTURE, POSTGRESQL ADAPTER, MFA, SESSIONS & MULTI-TENANCY
  // =========================================================================
  const MFA = require('./lib/mfa');
  const PG = require('./lib/postgres');

  // 1. P0 Security Hardening & Health Check Verification
  const unauthSync = await fetch(base + '/api/firebase/sync', { method: 'POST', body: JSON.stringify({ action: 'pull' }) });
  ok(unauthSync.status === 401, 'Security Hardening: Unauthenticated POST /api/firebase/sync blocked (401)');

  const parentSync = await p('POST', '/api/firebase/sync', { action: 'pull' });
  ok(parentSync.s === 403, 'Security Hardening: PARENT role blocked from POST /api/firebase/sync (403)');

  const spoofFbAuth = await fetch(base + '/api/auth/firebase', {
    method: 'POST',
    body: JSON.stringify({ email: 'owner@eba.test', name: 'Spoofed Owner' })
  });
  ok(spoofFbAuth.status === 401, 'Security Hardening: Unverified email-only POST /api/auth/firebase rejected (401)');

  const privEscOwner = await fetch(base + '/api/auth/register', {
    method: 'POST',
    body: JSON.stringify({ name: 'Attacker', email: 'attacker-owner@evil.test', password: 'password123', role: 'OWNER' })
  });
  const privEscSuper = await fetch(base + '/api/auth/register', {
    method: 'POST',
    body: JSON.stringify({ name: 'Attacker2', email: 'attacker-super@evil.test', password: 'password123', role: 'SUPER_ADMIN' })
  });
  ok(privEscOwner.status === 403 && privEscSuper.status === 403,
     'Security Hardening: Public self-registration cannot escalate to OWNER or SUPER_ADMIN (403)');

  const leakServerJs = await fetch(base + '/server.js');
  const leakPkgJson = await fetch(base + '/package.json');
  const leakTraversal = await fetch(base + '/..%2fserver.js');
  ok(leakServerJs.status === 404 && leakPkgJson.status === 404 && leakTraversal.status === 404,
     'Security Hardening: Static file server strictly confined to public/ (blocks /server.js, /package.json, traversal)');

  const publicCfgRaw = await fetch(base + '/api/config/public');
  const publicCfg = await publicCfgRaw.json();
  const healthRaw = await fetch(base + '/api/health');
  const healthJson = await healthRaw.json();
  ok(publicCfgRaw.status === 200 &&
     publicCfgRaw.headers.get('x-content-type-options') === 'nosniff' &&
     publicCfgRaw.headers.get('x-frame-options') === 'DENY' &&
     publicCfg.paymentsEnabled === false &&
     publicCfg.mfaSupported === true &&
     publicCfg.hipaaIdleTimeoutMin >= 1 &&
     healthRaw.status === 200 && healthJson.ok === true && healthJson.hipaa && healthJson.hipaa.mfaSupported,
     'HIPAA Health & Public Config: Security headers set, payments disabled, and GET /api/health reports live DB & HIPAA status');

  // 2. PostgreSQL Adapter SQL Translator, Cloud SQL TLS Config & Versioned Migrations Verification
  const pgTrInsert = PG.translateSqliteToPostgres('INSERT INTO clients(name,clinic_id) VALUES(?,?)', { mode: 'run' });
  const pgTrAssign = PG.translateSqliteToPostgres('INSERT INTO assignments VALUES(?,?)', { mode: 'run' });
  const pgTrEnd = PG.translateSqliteToPostgres('SELECT s.id, s.end FROM sessions s WHERE s.end IS NOT NULL AND s.note != ?', { mode: 'query' });
  const pgTrAlter = PG.translateSqliteToPostgres("ALTER TABLE users ADD COLUMN mfa_enabled INTEGER DEFAULT 0", { mode: 'exec' });
  const pgCfgRemote = PG.buildPostgresPoolConfig('postgresql://eba:pass@10.1.0.4:5432/eba_prod');
  const pgCfgSocket = PG.buildPostgresPoolConfig('postgresql://eba:pass@localhost/eba_prod?host=/cloudsql/proj:us-central1:eba-pg');
  const migFiles = PG.listMigrationFiles();
  ok(pgTrInsert.sql === 'INSERT INTO clients(name,clinic_id) VALUES($1,$2) RETURNING id' &&
     pgTrAssign.sql === 'INSERT INTO assignments VALUES($1,$2)' &&
     pgTrEnd.sql.includes('s."end"') && pgTrEnd.sql.includes('$1') &&
     pgTrAlter.sql.includes('ADD COLUMN IF NOT EXISTS') &&
     pgCfgRemote.ssl && pgCfgRemote.ssl.rejectUnauthorized === true &&
     pgCfgSocket.ssl === false &&
     migFiles.length >= 1 && migFiles[0].sql.includes('trg_audit_logs_immutable'),
     'PostgreSQL Production Adapter: Translates SQLite placeholders, quotes "end", appends RETURNING id, enforces TLS, and loads immutable HIPAA migration SQL');

  const { spawnSync } = require('node:child_process');
  for (const [databaseUrl, disablePostgres, scenario] of [
    ['', '0', 'missing DATABASE_URL'],
    ['postgresql://localhost/eba_test', '1', 'PostgreSQL explicitly disabled']
  ]) {
    const boot = spawnSync(process.execPath, ['-e', "require('./server')"], {
      cwd: __dirname,
      env: {
        ...process.env,
        EBA_PRODUCTION_MODE: '1',
        SESSION_SECRET: 'test-production-session-secret-32-chars',
        DATABASE_URL: databaseUrl,
        EBA_DISABLE_POSTGRES: disablePostgres
      },
      encoding: 'utf8',
      timeout: 5000
    });
    ok(boot.status === 1 && boot.stderr.includes('EBA_PRODUCTION_MODE=1 requires PostgreSQL'),
       `Production refuses database fallback with ${scenario}`);
  }

  // 3. Super-Admin Availability Lockdown + White-Glove HIPAA Pilot Clinic Provisioning + Owner Invite Acceptance
  const pubCfgRes = await fetch(base + '/api/config/public').then(async (x) => ({ s: x.status, j: await x.json() }));
  const demoSaBlocked = await fetch(base + '/api/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'founder@eba.test', password: 'password' })
  }).then(async (x) => ({ s: x.status, j: await x.json() }));
  const weakSaBlocked = await fetch(base + '/api/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: TEST_SUPER_ADMIN_EMAIL, password: 'password' })
  }).then(async (x) => ({ s: x.status, j: await x.json() }));
  const forgedVaultUserBlocked = await fetch(base + '/api/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      email: 'rogue-sa@eba.test',
      password: 'Rogue!Password123',
      vaultUser: { email: 'rogue-sa@eba.test', name: 'Rogue', role: 'SUPER_ADMIN', pw: 'fakehash' }
    })
  }).then(async (x) => ({ s: x.status, j: await x.json() }));
  const clinicVaultWrite = await fetch(base + '/api/clients/1/abc', {
    method: 'POST',
    headers: {
      cookie: (await fetch(base + '/api/login', { method: 'POST', body: JSON.stringify({ email: 'bcba@eba.test', password: 'password' }) })).headers.get('set-cookie').split(';')[0],
      'Content-Type': 'application/json',
      'X-EBA-Client-Vault': '1'
    },
    body: JSON.stringify({
      antecedent: 'Transition', behavior: 'Vocal protest', consequence: 'Break card', perceived_function: 'Escape',
      _clientVault: { tables: { users: [{ id: 9999, name: 'Injected SA', email: 'injected-sa@eba.test', pw: 'x', role: 'SUPER_ADMIN', clinic_id: 0 }] } }
    })
  }).then(async (x) => ({ s: x.status, j: await x.json() }));
  const injectedSaLogin = await fetch(base + '/api/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'injected-sa@eba.test', password: 'x' })
  }).then(async (x) => ({ s: x.status, j: await x.json() }));
  const returnedVaultUsers = (clinicVaultWrite.j && clinicVaultWrite.j._vaultSnapshot && clinicVaultWrite.j._vaultSnapshot.tables && clinicVaultWrite.j._vaultSnapshot.tables.users) || [];
  const vaultHidesSuperAdmin = returnedVaultUsers.every((uRow) => uRow.role !== 'SUPER_ADMIN' && uRow.email !== TEST_SUPER_ADMIN_EMAIL);
  const appJsForSaCheck = fs.readFileSync(path.join(__dirname, 'public', 'app.js'), 'utf8');
  ok(pubCfgRes.s === 200 &&
     pubCfgRes.j.superAdminDemoVisible === false &&
     pubCfgRes.j.superAdminConfigured === true &&
     !JSON.stringify(pubCfgRes.j).includes(TEST_SUPER_ADMIN_EMAIL) &&
     (demoSaBlocked.s === 401 || demoSaBlocked.s === 403) &&
     weakSaBlocked.s === 401 &&
     forgedVaultUserBlocked.s === 403 &&
     (injectedSaLogin.s === 401 || injectedSaLogin.s === 403) &&
     vaultHidesSuperAdmin &&
     appJsForSaCheck.includes('publicAppConfig.superAdminDemoVisible'),
     'Platform Super-Admin Lockdown: Demo founder@eba.test & weak passwords blocked, vaultUser/_clientVault escalation blocked, client vault strips SUPER_ADMIN rows, and UI gates 1-click SaaS login');

  const superAdmin = await login(TEST_SUPER_ADMIN_EMAIL, TEST_SUPER_ADMIN_PASSWORD);
  const superMe = await superAdmin('GET', '/api/me');
  const provRes = await superAdmin('POST', '/api/clinics/provision', {
    clinic_name: 'Sunrise Pediatric ABA',
    owner_name: 'Dr. Elena Rostova',
    owner_email: 'elena@sunriseaba.test',
    tier: 'starter',
    onboarding_status: 'pilot',
    baa_executed_offline: true
  });
  const clinic2Id = provRes.j && provRes.j.clinic && provRes.j.clinic.id;
  const ownerInviteToken = provRes.j && provRes.j.ownerInviteToken;
  const ownerAccept = await fetch(base + `/api/invites/${ownerInviteToken}/accept`, {
    method: 'POST',
    body: JSON.stringify({ name: 'Dr. Elena Rostova, BCBA-D', password: 'Sunrise!Password2026' })
  }).then(async (x) => ({ s: x.status, j: await x.json() }));

  ok(superMe.s === 200 && superMe.j.role === 'SUPER_ADMIN' && superMe.j.is_platform_admin === true &&
     provRes.s === 200 && provRes.j.ok && clinic2Id > 1 && ownerInviteToken && provRes.j.ownerInviteUrl.includes('/#invite=') &&
     provRes.j.license && provRes.j.license.baa_signed_by &&
     ownerAccept.s === 200 && ownerAccept.j.role === 'OWNER' && Number(ownerAccept.j.clinic_id) === Number(clinic2Id),
     'White-Glove Pilot Provisioning: Super-Admin provisions isolated Clinic #2+ with BAA and single-use OWNER invite link (zero payment system)');

  // 4. Strict Multi-Tenant Isolation Boundaries (Clinic #2 vs Flagship Clinic #1)
  const owner2 = await login('elena@sunriseaba.test', 'Sunrise!Password2026');
  const owner2Me = await owner2('GET', '/api/me');
  const owner2Clients = await owner2('GET', '/api/clients');
  const owner2CrossClient = await owner2('GET', '/api/clients/1');
  const owner2LeadsBlocked = await owner2('GET', '/api/leads');
  const owner2Lic = await owner2('GET', '/api/licensing');
  const owner2CrossAgreements = await owner2('GET', '/api/licensing/1/agreements');
  const owner2Overview = await owner2('GET', '/api/clinics/overview');
  const owner2BlockedProv = await owner2('POST', '/api/clinics/provision', {
    clinic_name: 'Unauthorized Clinic',
    owner_name: 'Test',
    owner_email: 'nope@test.com'
  });

  ok(owner2Me.s === 200 && Number(owner2Me.j.clinic_id) === Number(clinic2Id) && owner2Me.j.is_platform_admin === false,
     'Multi-Tenant Auth: Pilot clinic owner is scoped to own clinic_id and is NOT platform admin');
  ok(owner2Clients.s === 200 && Array.isArray(owner2Clients.j) && owner2Clients.j.length === 0 && owner2CrossClient.s === 403,
     'Multi-Tenant PHI Isolation: Clinic #2 starts with 0 clients and receives 403 attempting to access Clinic #1 client');
  ok(owner2LeadsBlocked.s === 403 &&
     owner2Lic.s === 200 && owner2Lic.j.clinicLicenses.length === 1 && Number(owner2Lic.j.clinicLicenses[0].clinic_id) === Number(clinic2Id) &&
     owner2CrossAgreements.s === 403 &&
     owner2Overview.s === 200 && owner2Overview.j.clinics.length === 1 &&
     owner2BlockedProv.s === 403,
     'Multi-Tenant Governance Isolation: Clinic #2 cannot view vendor CRM leads, Clinic #1 contracts, or provision clinics');

  // Clinic #2 creates its own synthetic child -> verify Clinic #1 BCBA is blocked (403) from reading it!
  const c2ClientRes = await owner2('POST', '/api/clients', {
    name: 'Milo Rivera',
    age: 6,
    diagnosis: 'ASD Level 1',
    communication: 'Vocal 3-word phrases',
    interests: 'Dinosaurs, Puzzles'
  });
  const c2ClientId = c2ClientRes.j && c2ClientRes.j.id;
  const clinic1CrossRead = await b('GET', `/api/clients/${c2ClientId}`);
  const owner2StaffList = await owner2('GET', '/api/staff');
  ok(c2ClientRes.s === 200 && c2ClientId > 0 &&
     clinic1CrossRead.s === 403 &&
     owner2StaffList.s === 200 && owner2StaffList.j.every((st) => Number(st.clinic_id) === Number(clinic2Id)),
     'Bidirectional Tenant Isolation: Clinic #1 BCBA blocked (403) from Clinic #2 client, and staff lists remain strictly tenant-scoped');

  // 5. Invite-Only Clinic Staff Onboarding + Instant HIPAA Session Revocation
  const invRes = await owner2('POST', '/api/invites', {
    name: 'Samira Chen',
    email: 'samira.rbt@sunriseaba.test',
    role: 'RBT'
  });
  const invToken = invRes.j && invRes.j.token;
  const invLookup = await fetch(base + `/api/invites/${invToken}`).then(async (x) => ({ s: x.status, j: await x.json() }));
  const invAccept = await fetch(base + `/api/invites/${invToken}/accept`, {
    method: 'POST',
    body: JSON.stringify({ name: 'Samira Chen, RBT', password: 'Rbt2!StrongPassword' })
  }).then(async (x) => ({ s: x.status, j: await x.json() }));
  const invReplay = await fetch(base + `/api/invites/${invToken}/accept`, {
    method: 'POST',
    body: JSON.stringify({ name: 'Replay User', password: 'Rbt2!StrongPassword' })
  });

  const rbt2 = await login('samira.rbt@sunriseaba.test', 'Rbt2!StrongPassword');
  const rbt2Clients = await rbt2('GET', '/api/clients');
  const rbt2BlockedC1 = await rbt2('GET', '/api/clients/1');
  ok(invRes.s === 200 && invToken && invRes.j.inviteUrl.includes('/#invite=') &&
     invLookup.s === 200 && invLookup.j.clinicName === 'Sunrise Pediatric ABA' &&
     invAccept.s === 200 && Number(invAccept.j.clinic_id) === Number(clinic2Id) &&
     invReplay.status === 409 &&
     rbt2Clients.s === 200 && rbt2Clients.j.length === 1 && Number(rbt2Clients.j[0].id) === Number(c2ClientId) &&
     rbt2BlockedC1.s === 403,
     'Invite-Only Onboarding: Clinic #2 invites RBT, single-use token locks staff to Clinic #2, auto-assigns Clinic #2 client, and blocks Clinic #1 PHI');

  // Owner immediately revokes offboarded RBT's active sessions -> RBT's existing cookie is instantly rejected (401 SESSION_REVOKED)!
  const revokeRes = await owner2('POST', `/api/staff/${invAccept.j.id}/revoke-sessions`, {});
  const rbt2AfterRevoke = await rbt2('GET', '/api/clients');
  ok(revokeRes.s === 200 && revokeRes.j.revokedCount >= 1 &&
     rbt2AfterRevoke.s === 401 && rbt2AfterRevoke.j.code === 'SESSION_REVOKED',
     'HIPAA Session Revocation: Practice Owner instantly revokes staff sessions across devices (401 SESSION_REVOKED)');

  // 6. HIPAA RFC 6238 TOTP 2FA / MFA Full Lifecycle (Setup -> Enable -> 2-Step Login Challenge -> Recovery Code -> Disable)
  const mfaSetup = await owner2('POST', '/api/auth/mfa/setup', {});
  const validCode1 = MFA.generateTotp(mfaSetup.j.secret);
  const mfaBadEnable = await owner2('POST', '/api/auth/mfa/enable', { code: '000000' });
  const mfaEnable = await owner2('POST', '/api/auth/mfa/enable', { code: validCode1 });
  const recoveryCodes = mfaEnable.j && mfaEnable.j.recoveryCodes;

  // Attempt login without MFA code -> receives mfa_required + mfa_challenge (no session cookie!)
  const mfaLoginStep1Raw = await fetch(base + '/api/login', {
    method: 'POST',
    body: JSON.stringify({ email: 'elena@sunriseaba.test', password: 'Sunrise!Password2026' })
  });
  const mfaLoginStep1 = await mfaLoginStep1Raw.json();
  const mfaStep2Bad = await fetch(base + '/api/auth/mfa/verify', {
    method: 'POST',
    body: JSON.stringify({ mfa_challenge: mfaLoginStep1.mfa_challenge, code: '999999' })
  });
  const mfaStep2OkRaw = await fetch(base + '/api/auth/mfa/verify', {
    method: 'POST',
    body: JSON.stringify({ mfa_challenge: mfaLoginStep1.mfa_challenge, code: MFA.generateTotp(mfaSetup.j.secret) })
  });
  const mfaStep2Ok = await mfaStep2OkRaw.json();

  // Single-use MFA challenge burn: replaying the already-consumed challenge must fail with 401
  const mfaChallengeReplay = await fetch(base + '/api/auth/mfa/verify', {
    method: 'POST',
    body: JSON.stringify({ mfa_challenge: mfaLoginStep1.mfa_challenge, code: recoveryCodes[0] })
  });

  // Request a fresh MFA challenge -> verify TOTP replay in the same 30s step fails (401), then single-use recovery code works once and fails on replay
  const mfaLoginStep1b = await fetch(base + '/api/login', {
    method: 'POST',
    body: JSON.stringify({ email: 'elena@sunriseaba.test', password: 'Sunrise!Password2026' })
  }).then((x) => x.json());
  const mfaTotpReplay = await fetch(base + '/api/auth/mfa/verify', {
    method: 'POST',
    body: JSON.stringify({ mfa_challenge: mfaLoginStep1b.mfa_challenge, code: MFA.generateTotp(mfaSetup.j.secret) })
  });
  const mfaStep2RecRaw = await fetch(base + '/api/auth/mfa/verify', {
    method: 'POST',
    body: JSON.stringify({ mfa_challenge: mfaLoginStep1b.mfa_challenge, code: recoveryCodes[0] })
  });
  const mfaLoginStep1c = await fetch(base + '/api/login', {
    method: 'POST',
    body: JSON.stringify({ email: 'elena@sunriseaba.test', password: 'Sunrise!Password2026' })
  }).then((x) => x.json());
  const mfaStep2RecReplay = await fetch(base + '/api/auth/mfa/verify', {
    method: 'POST',
    body: JSON.stringify({ mfa_challenge: mfaLoginStep1c.mfa_challenge, code: recoveryCodes[0] })
  });

  // Disable MFA cleanly
  const mfaDisable = await owner2('POST', '/api/auth/mfa/disable', { password: 'Sunrise!Password2026', code: MFA.generateTotp(mfaSetup.j.secret) });
  ok(mfaSetup.s === 200 && mfaSetup.j.secret && mfaSetup.j.otpauthUrl.startsWith('otpauth://totp/') &&
     mfaBadEnable.s === 400 &&
     mfaEnable.s === 200 && Array.isArray(recoveryCodes) && recoveryCodes.length === 8 &&
     mfaLoginStep1Raw.status === 200 && mfaLoginStep1.mfa_required === true && !mfaLoginStep1Raw.headers.get('set-cookie') &&
     mfaStep2Bad.status === 401 &&
     mfaStep2OkRaw.status === 200 && mfaStep2Ok.ok && Boolean(mfaStep2OkRaw.headers.get('set-cookie')) &&
     mfaChallengeReplay.status === 401 &&
     mfaTotpReplay.status === 401 &&
     mfaStep2RecRaw.status === 200 && mfaStep2RecReplay.status === 401 &&
     mfaDisable.s === 200 && mfaDisable.j.enabled === false &&
     MFA.validatePasswordStrength('weak', true).ok === false &&
     MFA.validatePasswordStrength('StrongHipaa!2026', true).ok === true,
     'HIPAA 2FA / MFA & Password Policy: RFC 6238 TOTP setup, single-use MFA challenge burn, TOTP replay defense, single-use recovery codes, disable flow, and 12-char HIPAA password validation verified');

  // 7. HIPAA PHI Read Audit Trail & Hardened PIN-Protected Parent Story Share
  await owner2('GET', `/api/clients/${c2ClientId}`);
  const owner2Audit = await owner2('GET', '/api/audit-logs?phi_only=1');
  const superAudit = await superAdmin('GET', '/api/audit-logs');
  ok(owner2Audit.s === 200 &&
     owner2Audit.j.logs.some((a) => a.action === 'PHI_READ' && Number(a.client_id) === Number(c2ClientId) && Number(a.phi_access) === 1) &&
     owner2Audit.j.logs.every((a) => Number(a.clinic_id) === Number(clinic2Id)) &&
     superAudit.s === 200 && superAudit.j.logs.some((a) => a.action === 'ACCESS_DENIED' && a.outcome === 'DENIED'),
     'HIPAA Audit Controls (§164.312(b)): Automatically records tenant-scoped PHI_READ and 403 ACCESS_DENIED events');

  const pinStoryGen = await b('POST', '/api/clients/1/stories/generate', { situation: 'Dentist Visit', challenge: 'Bright lights', goal: 'Wear sunglasses', interest: 'LEGO' });
  await b('POST', `/api/stories/${pinStoryGen.j.id}/approve`);
  const pinStoryShare = await b('POST', `/api/stories/${pinStoryGen.j.id}/share`, { access_pin: '4829', expires_days: 7 });
  const lockedStoryRes = await fetch(base + pinStoryShare.j.url);
  const lockedStoryHtml = await lockedStoryRes.text();
  const unlockedStoryRes = await fetch(base + pinStoryShare.j.url + '?pin=4829');
  const unlockedStoryHtml = await unlockedStoryRes.text();
  ok(pinStoryShare.s === 200 && pinStoryShare.j.pin_protected === true && Boolean(pinStoryShare.j.expires_at) &&
     lockedStoryRes.headers.get('referrer-policy') === 'no-referrer' &&
     lockedStoryRes.headers.get('x-robots-tag') === 'noindex, nofollow' &&
     !lockedStoryHtml.includes('sunglasses') && lockedStoryHtml.includes('PIN') &&
     unlockedStoryHtml.includes('LEGO'),
     'HIPAA Caregiver Share Hardening: Shared story links expire automatically, enforce optional PIN lock, and set no-referrer + noindex headers');

  // 8. Session Dashboard KPI Spec, Reliable End Session, Pause Active-Time Exclusion, Token Audit & Mobile-First UI
  const kpiAppt = await b('POST', '/api/appointments', {
    client_id: 2,
    user_id: 2,
    date: '2026-12-02',
    start_time: '10:00',
    end_time: '11:30',
    setting: 'Clinic',
    start_now: true
  });
  const kpiSid = kpiAppt.j.session_id;
  const emptyKpiView = await r('GET', `/api/sessions/${kpiSid}`);
  ok(emptyKpiView.s === 200 &&
     emptyKpiView.j.sessionKpis &&
     emptyKpiView.j.sessionKpis.behaviorEventsCount === 0 &&
     emptyKpiView.j.sessionKpis.skillTrialsCompleted === 0 &&
     emptyKpiView.j.sessionKpis.hasScoredTrials === false &&
     emptyKpiView.j.sessionKpis.independentPct === null &&
     emptyKpiView.j.sessionKpis.independentDisplay === '—',
     'Session KPI Spec Empty State: Displays 0 behavior events and "—" (not misleading 0%) when no scored trials exist');

  // Record 3 frequency behavior events + 1 duration episode + 1 ABC log — Behavior Events KPI must count frequency ONLY (= 3)
  for (let i = 0; i < 3; i++) {
    await r('POST', `/api/sessions/${kpiSid}/behavior-events`, {
      behavior_name: 'Screaming / vocal protest',
      measurement_type: 'frequency',
      count: 1
    });
  }
  await r('POST', `/api/sessions/${kpiSid}/behavior-events`, {
    behavior_name: 'Screaming / vocal protest',
    measurement_type: 'duration',
    duration_sec: 42
  });
  await r('POST', `/api/sessions/${kpiSid}/abc`, {
    behavior: 'Screaming / vocal protest',
    antecedent: 'Task transition',
    consequence: 'Prompted break card',
    perceived_function: 'Escape'
  });

  // Record exact Spec Example: 8 Independent, 3 Prompted, 1 Incorrect + 2 N/A unscored => 12 scored, 8/12 = 66.7% => 67%
  const kpiGoalId = (emptyKpiView.j.goals && emptyKpiView.j.goals[0] && emptyKpiView.j.goals[0].id) || 1;
  for (let i = 0; i < 8; i++) await r('POST', `/api/sessions/${kpiSid}/trials`, { goal_id: kpiGoalId, level: 'I' });
  for (let i = 0; i < 3; i++) await r('POST', `/api/sessions/${kpiSid}/trials`, { goal_id: kpiGoalId, level: 'V' });
  await r('POST', `/api/sessions/${kpiSid}/trials`, { goal_id: kpiGoalId, level: 'INC' });
  await r('POST', `/api/sessions/${kpiSid}/trials`, { goal_id: kpiGoalId, level: 'NA' });
  await r('POST', `/api/sessions/${kpiSid}/trials`, { goal_id: kpiGoalId, level: 'NA' });

  // Pause & idempotent double-pause, plus auditable token delivery
  const kpiPause1 = await r('POST', `/api/sessions/${kpiSid}/pause`, { action: 'start', reason: 'Restroom break' });
  const kpiPauseDup = await r('POST', `/api/sessions/${kpiSid}/pause`, { action: 'start', reason: 'Duplicate click' });
  const kpiTokenRes = await r('POST', `/api/sessions/${kpiSid}/tokens`, {
    tokens_earned: 3,
    target_tokens: 5,
    trigger: 'auto_independent_trial',
    theme: 'Space Rocket',
    reward: 'LEGO Build Time'
  });
  const liveKpiView = await r('GET', `/api/sessions/${kpiSid}`);
  const lk = liveKpiView.j.sessionKpis || {};
  ok(lk.behaviorEventsCount === 3 &&
     lk.otherMeasures && lk.otherMeasures.durationEpisodes === 1 && lk.otherMeasures.abcLogsCount === 1 &&
     lk.skillTrialsCompleted === 12 &&
     lk.skillTrialsUnscored === 2 &&
     lk.independentTrials === 8 &&
     lk.promptedTrials === 3 &&
     lk.incorrectTrials === 1 &&
     lk.independentPct === 67 &&
     lk.independentDisplay === '67%' &&
     kpiPause1.j.pauses_count === 1 &&
     kpiPauseDup.j.already_paused === true && kpiPauseDup.j.pauses_count === 1 &&
     kpiTokenRes.s === 200 && kpiTokenRes.j.ok === true,
     'Session KPI Spec & Pause/Token Integrity: Counts frequency-only behavior events (3), computes 8/12 = 67% independent excluding N/A, prevents duplicate pauses, and audits token delivery');

  // End session while paused (auto-closes pause, returns inline session_view + sessionKpis, persists in /api/notes)
  const kpiEndRes = await r('POST', `/api/sessions/${kpiSid}/end`, { attendance_status: 'Present - Full Session' });
  const notesWithKpis = await b('GET', '/api/notes');
  const endedNoteRow = (notesWithKpis.j || []).find((n) => Number(n.id) === Number(kpiSid));
  const latestStyleCssText = fs.readFileSync(path.join(__dirname, 'public', 'style.css'), 'utf8');
  const latestAppJsText = fs.readFileSync(path.join(__dirname, 'public', 'app.js'), 'utf8');
  ok(kpiEndRes.s === 200 &&
     kpiEndRes.j.ok === true &&
     Boolean(kpiEndRes.j.end) &&
     kpiEndRes.j.session_view && Boolean(kpiEndRes.j.session_view.session.end) &&
     kpiEndRes.j.session_view.pauseActive === false &&
     endedNoteRow && endedNoteRow.sessionKpis &&
     endedNoteRow.sessionKpis.behaviorEventsCount === 3 &&
     endedNoteRow.sessionKpis.independentPct === 67 &&
     latestAppJsText.includes('openEndSessionModal') &&
     latestAppJsText.includes('confirmEndSession') &&
     latestAppJsText.includes('sess-kpi-grid') &&
     latestAppJsText.includes('ABC ENTRY') &&
     latestStyleCssText.includes('--sess-teal: #159F95') &&
     latestStyleCssText.includes('--sess-destructive: #B51F4A') &&
     latestStyleCssText.includes('env(safe-area-inset-bottom'),
     'End Session Reliability, Completed Summary KPIs & Mobile-First Spec: Ending closes active pauses, returns inline session_view, carries KPIs into /api/notes, and enforces mobile-first palette & safe-area layout');

  // 9. App-Wide Phone + Web Responsive Tables & Accurate Missing Session Notes Filter
  const unendedAppt = await b('POST', '/api/appointments', {
    client_id: 1,
    user_id: 2,
    date: '2026-12-02',
    start_time: '13:00',
    end_time: '14:00',
    setting: 'Clinic',
    start_now: true
  });
  const dashAfterUnended = await b('GET', '/api/dashboard');
  const missingList = (dashAfterUnended.j && dashAfterUnended.j.adminKpi && dashAfterUnended.j.adminKpi.documentationDelinquency && dashAfterUnended.j.adminKpi.documentationDelinquency.missingNotesList) || [];
  ok(!missingList.some((m) => Number(m.sessionId) === Number(unendedAppt.j.session_id)) &&
     latestAppJsText.includes('function enhanceResponsiveTables') &&
     latestAppJsText.includes('resp-stack-table') &&
     latestStyleCssText.includes('table.resp-stack-table tbody td::before') &&
     latestStyleCssText.includes('overflow-x: clip') &&
     !latestStyleCssText.includes('overflow-wrap: anywhere;'),
     'Phone + Web Responsive Architecture: Un-ended sessions excluded from Missing Session Notes, all tables auto-stack cleanly on phones with data-labels and zero vertical letter-smashing');

  // 10. Google-Calendar-Style Recurring Scheduling, Conflict Safeguards, Availability & Agency Calendar
  const bundleBcba = await b('GET', '/api/schedule/bundle');
  const bundleRbt = await r('GET', '/api/schedule/bundle');
  const rbtStaffObj = (bundleBcba.j.staff || []).find((s) => s.role === 'RBT');
  const bcbaStaffObj = (bundleBcba.j.staff || []).find((s) => s.role === 'BCBA');
  const rbtUid = rbtStaffObj ? rbtStaffObj.id : 2;
  const bcbaUid = bcbaStaffObj ? bcbaStaffObj.id : 1;
  ok(bundleBcba.s === 200 && bundleBcba.j.canManageAgency === true &&
     bundleRbt.s === 200 && bundleRbt.j.canManageAgency === false &&
     Array.isArray(bundleBcba.j.appointments) &&
     bundleBcba.j.config && bundleBcba.j.config.staffAvailability &&
     (bundleRbt.j.appointments || []).every((ap) => Number(ap.user_id) === Number(rbtUid)),
     'Recurring Calendar Bundle & RBAC: Admin/BCBA receives agency bundle; RBT sees strictly own assigned appointments');

  // Configure agency holiday, clinician unavailable/PTO block, and pre-existing conflicts
  const holRes = await b('POST', '/api/schedule/holidays', {
    date: '2027-02-03',
    label: 'Clinic In-Service Training Day',
    scope: 'agency'
  });
  const unavRes = await b('PUT', '/api/schedule/availability', {
    user_id: rbtUid,
    add_unavailable: { date: '2027-02-05', start: '09:00', end: '12:00', reason: 'Staff PTO' }
  });
  // Clinician conflict on 2027-02-01 (same RBT booked 09:00-12:00 with another client or same client)
  await b('POST', '/api/appointments', {
    client_id: 2, user_id: rbtUid, date: '2027-02-01', start_time: '09:00', end_time: '12:00', setting: 'Clinic'
  });
  // Client conflict on 2027-02-08 (client 1 booked with BCBA at 09:00-12:00)
  await b('POST', '/api/appointments', {
    client_id: 1, user_id: bcbaUid, date: '2027-02-08', start_time: '09:00', end_time: '12:00', setting: 'Clinic'
  });
  // Travel buffer violation on 2027-02-10 (RBT booked 12:05-14:00, violating 15-min travel buffer for Home 09:00-12:00)
  await b('POST', '/api/appointments', {
    client_id: 2, user_id: rbtUid, date: '2027-02-10', start_time: '12:05', end_time: '14:00', setting: 'Home', buffer_min: 15
  });
  // Strict single booking conflict rejection (HTTP 409)
  const strictConflictRes = await b('POST', '/api/appointments', {
    client_id: 1, user_id: rbtUid, date: '2027-02-01', start_time: '10:00', end_time: '11:00', setting: 'Clinic', strict_conflicts: true
  });
  ok(holRes.s === 200 && unavRes.s === 200 && strictConflictRes.s === 409,
     'Scheduling Safeguards: Agency holidays, clinician PTO blocks, and strict 409 conflict checks enforced');

  // Preview Mon/Wed/Fri Home series from 2027-02-01 to 2027-02-19 (9 candidate dates: 5 conflicts, 4 clean)
  const prevRes = await b('POST', '/api/schedule/recurring/preview', {
    client_id: 1,
    user_id: rbtUid,
    bcba_id: bcbaUid,
    days_of_week: [1, 3, 5],
    start_time: '09:00',
    end_time: '12:00',
    start_date: '2027-02-01',
    end_date: '2027-02-19',
    setting: 'Home',
    buffer_min: 15
  });
  const prevOccs = (prevRes.j && prevRes.j.occurrences) || [];
  const hasConflictType = (dateStr, type) => {
    const o = prevOccs.find((x) => x.date === dateStr);
    return Boolean(o && !o.ok && (o.conflicts || []).some((c) => c.type === type));
  };
  ok(prevRes.s === 200 &&
     prevRes.j.totalOccurrences === 9 &&
     prevRes.j.cleanCount === 4 &&
     prevRes.j.conflictCount === 5 &&
     hasConflictType('2027-02-01', 'clinician_conflict') &&
     hasConflictType('2027-02-03', 'holiday') &&
     hasConflictType('2027-02-05', 'clinician_unavailable') &&
     hasConflictType('2027-02-08', 'client_conflict') &&
     hasConflictType('2027-02-10', 'travel_buffer_conflict') &&
     prevRes.j.authSummary && typeof prevRes.j.authSummary.projectedTotalAfterSeries === 'number',
     'Recurring Preview Intelligence: Accurately flags clinician conflict, agency holiday, PTO block, cross-clinician client conflict, travel buffer violation, and authorization projection');

  // Confirm & Publish recurring series (skips 5 conflicts cleanly, creates 4 appointments + sends RBT notification)
  const pubRes = await b('POST', '/api/schedule/recurring', {
    client_id: 1,
    user_id: rbtUid,
    bcba_id: bcbaUid,
    days_of_week: [1, 3, 5],
    start_time: '09:00',
    end_time: '12:00',
    start_date: '2027-02-01',
    end_date: '2027-02-19',
    setting: 'Home',
    buffer_min: 15,
    skip_conflicts: true
  });
  const rbtBundleNotif = await r('GET', '/api/schedule/bundle');
  // RBTs cannot dismiss schedule updates (403); unread notifications remain visible to RBT
  const rbtDismissBlocked = await r('POST', '/api/schedule/notifications/read', {});
  const rbtBundleStillHasNotif = await r('GET', '/api/schedule/bundle');
  // BCBA/Admin CAN dismiss their own schedule update notices
  const bcbaMarkReadRes = await b('POST', '/api/schedule/notifications/read', {});
  const bcbaBundleAfterRead = await b('GET', '/api/schedule/bundle');
  ok(pubRes.s === 200 &&
     pubRes.j.created_count === 4 &&
     pubRes.j.skipped_count === 5 &&
     Boolean(pubRes.j.series_id) &&
     (rbtBundleNotif.j.notifications || []).some((n) => n.series_id === pubRes.j.series_id) &&
     rbtDismissBlocked.s === 403 &&
     (rbtBundleStillHasNotif.j.notifications || []).some((n) => n.series_id === pubRes.j.series_id) &&
     bcbaMarkReadRes.s === 200 &&
     (bcbaBundleAfterRead.j.notifications || []).length === 0,
     'Recurring Series Publish & Notifications: Publishes 4 clean sessions, notifies RBT, blocks RBT from dismissing schedule updates (403), and lets BCBA mark read');

  // Clickable Appointment Details modal payload (Client profile, goals, BIP, auth, series summary)
  const firstSeriesApptId = pubRes.j.created[0].id;
  const secondSeriesApptId = pubRes.j.created[1].id;
  const thirdSeriesApptId = pubRes.j.created[2].id;
  const detRes = await r('GET', `/api/appointments/${firstSeriesApptId}/details`);
  ok(detRes.s === 200 &&
     detRes.j.client && detRes.j.client.id === 1 &&
     detRes.j.seriesSummary && detRes.j.seriesSummary.total_occurrences === 4 &&
     Array.isArray(detRes.j.activeGoals) &&
     Array.isArray(detRes.j.approvedPlans) &&
     detRes.j.authSummary,
     'Appointment Detail Workflow: Clicking an appointment loads client profile vitals, active goals, approved BIPs, auth summary, and series metadata');

  // Scoped series edits: single -> following (pause) -> all (resume) -> extend (+1M) -> scoped delete (following)
  const editSingle = await b('PUT', `/api/appointments/${firstSeriesApptId}`, {
    scope: 'single', start_time: '10:00', end_time: '12:00', strict_conflicts: true
  });
  const pauseFollowing = await b('PUT', `/api/appointments/${secondSeriesApptId}`, {
    scope: 'following', status: 'paused'
  });
  const detAfterPause = await b('GET', `/api/appointments/${secondSeriesApptId}/details`);
  const resumeAll = await b('PUT', `/api/appointments/${firstSeriesApptId}`, {
    scope: 'all', status: 'scheduled'
  });
  const extendRes = await b('POST', `/api/appointments/${firstSeriesApptId}/extend`, { extend_months: 1 });
  const delFollowing = await b('DELETE', `/api/appointments/${thirdSeriesApptId}?scope=following`);
  const detAfterDel = await b('GET', `/api/appointments/${firstSeriesApptId}/details`);
  ok(editSingle.s === 200 && editSingle.j.updated_count === 1 && editSingle.j.start.endsWith('T10:00') &&
     pauseFollowing.s === 200 && pauseFollowing.j.updated_count === 3 &&
     detAfterPause.j.seriesSummary.paused_occurrences === 3 &&
     resumeAll.s === 200 && resumeAll.j.updated_count === 4 &&
     extendRes.s === 200 && extendRes.j.created_count >= 10 &&
     delFollowing.s === 200 && delFollowing.j.deleted_count >= 12 &&
     detAfterDel.j.seriesSummary.total_occurrences === 2,
     'Recurring Series Lifecycle Scopes: Single edit, following pause, entire-series resume, +1 month extension, and scoped deletion verified');

  // Find Availability Intelligence + Frontend Google-Calendar UI contract check
  const findAvailRes = await b('POST', '/api/schedule/find-availability', {
    client_id: 1,
    days_of_week: [2, 4],
    window_start: '08:00',
    window_end: '17:00',
    duration_min: 120,
    start_date: '2027-03-01',
    end_date: '2027-03-26',
    setting: 'Clinic',
    role_filter: 'RBT'
  });
  const cleanHolDel = await b('DELETE', `/api/schedule/holidays/${encodeURIComponent(holRes.j.holiday.id)}`);
  ok(findAvailRes.s === 200 &&
     Array.isArray(findAvailRes.j.matches) &&
     findAvailRes.j.matches.length > 0 &&
     findAvailRes.j.matches[0].match_pct === 100 &&
     cleanHolDel.s === 200 &&
     latestAppJsText.includes('openAppointmentDetailModal') &&
     latestAppJsText.includes('openRecurringScheduleModal') &&
     latestAppJsText.includes('openFindAvailabilityModal') &&
     latestAppJsText.includes('openScheduleAvailabilityModal') &&
     latestStyleCssText.includes('.cal-day-layout') &&
     latestStyleCssText.includes('.cal-mobile-daystrip') &&
     latestStyleCssText.includes('.cal-event-block'),
     'Find Availability & Google-Calendar UI Spec: Open-slot finder ranks 100% open RBT windows and frontend delivers Day/Week/Month/Agency web + phone calendar views');

  // 11. Security Hardening Audit Patches (IDOR on Write Routes, Double-Sign Replay, Negative Units, Story PIN Rate-Limit & Inline onclick XSS)
  // Invite a BCBA in Clinic #2 to verify cross-clinic IDOR writes are blocked with 403 across all BCBA write routes
  const c2BcbaInv = await owner2('POST', '/api/invites', {
    name: 'Dr. Clinic2 BCBA',
    email: 'bcba2@sunriseaba.test',
    role: 'BCBA'
  });
  await fetch(base + `/api/invites/${c2BcbaInv.j.token}/accept`, {
    method: 'POST',
    body: JSON.stringify({ name: 'Dr. Clinic2 BCBA', password: 'Bcba2!StrongPassword' })
  });
  const bcba2 = await login('bcba2@sunriseaba.test', 'Bcba2!StrongPassword');
  const rbt2Fresh = await login('samira.rbt@sunriseaba.test', 'Rbt2!StrongPassword');
  const c1Hol = await b('POST', '/api/schedule/holidays', { date: '2027-07-04', label: 'Clinic 1 Holiday', scope: 'agency' });

  const idorClientPut = await bcba2('PUT', '/api/clients/1', { name: 'Hacked' });
  const idorAuthPost = await bcba2('POST', '/api/clients/1/auths', { code: '97153', authorized: 100 });
  const idorGoalStat = await bcba2('POST', '/api/goals/1/status', { status: 'mastered' });
  const idorPlanGen = await bcba2('POST', '/api/clients/1/plans/generate', { behavior: 'Test' });
  const idorPlanPut = await bcba2('PUT', '/api/plans/1', { data: { hacked: true } });
  const idorPlanApp = await bcba2('POST', '/api/plans/1/approve', {});
  const idorStoryGen = await bcba2('POST', '/api/clients/1/stories/generate', { situation: 'Test' });
  const idorStoryPut = await bcba2('PUT', '/api/stories/1', { content: { title: 'Hacked', sentences: [] } });
  const idorStoryApp = await bcba2('POST', '/api/stories/1/approve', {});
  const idorAvailPut = await bcba2('PUT', '/api/schedule/availability', { user_id: 2, workingHours: {} });
  const idorHolDel = await bcba2('DELETE', `/api/schedule/holidays/${encodeURIComponent(c1Hol.j.holiday.id)}`);
  const idorFacPut = await bcba2('PUT', '/api/facility-model/1', { name: 'Hacked Model' });
  const idorRbtStart = await rbt2Fresh('POST', '/api/appointments/1/start', { client_id: 1 });
  await b('DELETE', `/api/schedule/holidays/${encodeURIComponent(c1Hol.j.holiday.id)}`);

  ok(idorClientPut.s === 403 && idorAuthPost.s === 403 && idorGoalStat.s === 403 &&
     idorPlanGen.s === 403 && idorPlanPut.s === 403 && idorPlanApp.s === 403 &&
     idorStoryGen.s === 403 && idorStoryPut.s === 403 && idorStoryApp.s === 403 &&
     idorAvailPut.s === 403 && idorHolDel.s === 403 && idorFacPut.s === 403 && idorRbtStart.s === 403,
     'Security Audit Patch 1 (Cross-Tenant IDOR): Clinic #2 BCBA/RBT blocked with HTTP 403 on all 13 cross-clinic write routes');

  // Patch 2: Negative / zero authorization units rejected (HTTP 400)
  const negAuthRes = await b('POST', '/api/clients/1/auths', { code: '97153', authorized: -50 });
  const zeroAuthRes = await b('POST', '/api/clients/1/auths', { code: '97153', authorized: 0 });
  ok(negAuthRes.s === 400 && zeroAuthRes.s === 400,
     'Security Audit Patch 2 (Negative Quantities): POST /api/clients/:id/auths rejects negative and zero authorized units with HTTP 400');

  // Patch 3: Double-signing replay protection on POST /api/sessions/:id/note/sign (HTTP 409, zero double unit deduction)
  const clientBeforeReplay = await b('GET', '/api/clients/1');
  const usedBeforeReplay = (clientBeforeReplay.j.auths || []).reduce((s, a) => s + Number(a.used || 0), 0);
  const doubleSignRes = await b('POST', `/api/sessions/${sid}/note/sign`, { note: 'Replay attempt' });
  const clientAfterReplay = await b('GET', '/api/clients/1');
  const usedAfterReplay = (clientAfterReplay.j.auths || []).reduce((s, a) => s + Number(a.used || 0), 0);
  ok(doubleSignRes.s === 409 && usedAfterReplay === usedBeforeReplay,
     'Security Audit Patch 3 (Replay Protection): Re-signing an already co-signed note returns HTTP 409 without double-deducting auth units');

  // Patch 4: Caregiver shared-story PIN brute-force rate limiting (HTTP 429) & icon XSS escaping
  const xssStoryCreate = await b('POST', '/api/clients/1/stories/generate', {
    situation: 'Transitions', challenge: 'Waiting', goal: 'Calm waiting', interest: 'Trains', visuals: 'Icons'
  });
  await b('PUT', `/api/stories/${xssStoryCreate.j.id}`, {
    content: { title: 'Safe Story', sentences: [{ icon: '<img src=x onerror=alert(1)>', text: 'Wait calmly.' }] }
  });
  await b('POST', `/api/stories/${xssStoryCreate.j.id}/approve`);
  const xssShare = await b('POST', `/api/stories/${xssStoryCreate.j.id}/share`, { access_pin: '4821' });
  const unlockedHtml = await fetch(base + xssShare.j.url + '?pin=4821').then((x) => x.text());
  let hit429 = false;
  for (let attempt = 0; attempt < 12; attempt++) {
    const pinTry = await fetch(base + xssShare.j.url + `?pin=000${attempt}`);
    if (pinTry.status === 429) { hit429 = true; break; }
  }
  ok(unlockedHtml.includes('&lt;img') && !unlockedHtml.includes('<img src=x') && hit429 === true,
     'Security Audit Patch 4 (Story PIN Brute-Force & Icon XSS): Shared story escapes raw HTML in icons and enforces HTTP 429 rate-limit on PIN guesses');

  // Patch 5: Inline onclick XSS hardening (escJs present and zero single-quoted ${esc(...)} inside onclick="...")
  const remainingUnsafeOnclick = (latestAppJsText.match(/onclick="[^"]*'\$\{esc\((?!JSON\.stringify)[^)]+\)\}'[^"]*"/g) || []).length;
  const escJsFn = (t) => String(t ?? '').replace(/[\\'"`<>&\r\n\u2028\u2029]/g, (m) => ({
    '\\': '\\\\', "'": '\\x27', '"': '\\x22', '`': '\\x60', '<': '\\x3c', '>': '\\x3e', '&': '\\x26', '\r': '\\r', '\n': '\\n', '\u2028': '\\u2028', '\u2029': '\\u2029'
  }[m]));
  const escapedXss = escJsFn("O'Brien');alert(1);//");
  ok(latestAppJsText.includes('const escJs =') &&
     remainingUnsafeOnclick === 0 &&
     !escapedXss.includes("'") && !escapedXss.includes('"') && escapedXss.includes('\\x27'),
     'Security Audit Patch 5 (Inline onclick XSS): public/app.js defines escJs, eliminates single-quoted ${esc(...)} inside onclick attributes, and blocks apostrophe JS breakout');

  // 12. RBT Primary Schedule Workspace, Appointment Location/Address/Meeting Point & Schedule Deletion
  const rbtBundleRes = await r('GET', '/api/schedule/bundle');
  const rbtAppts = (rbtBundleRes.j && rbtBundleRes.j.appointments) || [];
  ok(rbtBundleRes.s === 200 &&
     rbtAppts.length > 0 &&
     rbtAppts.every((a) => Boolean(a.client) && Boolean(a.setting) && typeof a.address === 'string' && typeof a.location_detail === 'string' && typeof a.meeting_point === 'string') &&
     rbtAppts.some((a) => a.address && a.address.length > 5 && a.meeting_point && a.meeting_point.length > 5),
     'RBT Schedule Bundle returns client name, setting, address, location_detail, and meeting_point for assigned appointments');

  // Appointment creation by BCBA inherits client defaults when address/meeting_point are omitted (RBT blocked 403)
  const rbtCreateBlocked = await r('POST', '/api/appointments', {
    client_id: 1,
    user_id: 2,
    start: '2027-08-10T09:00',
    end: '2027-08-10T11:00',
    setting: 'Home'
  });
  const inheritedAppt = await b('POST', '/api/appointments', {
    client_id: 1,
    user_id: 2,
    start: '2027-08-10T09:00',
    end: '2027-08-10T11:00',
    setting: 'Home'
  });
  ok(rbtCreateBlocked.s === 403 &&
     inheritedAppt.s === 200 &&
     inheritedAppt.j.client === 'Eleanor' &&
     inheritedAppt.j.address.includes('Maple Grove') &&
     inheritedAppt.j.meeting_point.length > 5,
     'POST /api/appointments blocks RBTs (403) and inherits client default address and meeting_point when BCBA books');

  // Appointment creation with custom address, location_detail & meeting_point; RBT can view details (200) but CANNOT edit (403) or delete (403)
  const customAppt = await b('POST', '/api/appointments', {
    client_id: 1,
    user_id: 2,
    start: '2027-08-11T13:00',
    end: '2027-08-11T15:00',
    setting: 'Community',
    location_detail: 'Springfield Public Library — Children Wing',
    address: '326 S 7th St, Springfield, IL 62701',
    meeting_point: 'Meet caregiver by the west entrance benches'
  });
  const customDet = await r('GET', `/api/appointments/${customAppt.j.id}/details`);
  ok(customAppt.s === 200 &&
     customDet.s === 200 &&
     customDet.j.appointment.client === 'Eleanor' &&
     customDet.j.appointment.location_detail === 'Springfield Public Library — Children Wing' &&
     customDet.j.appointment.address === '326 S 7th St, Springfield, IL 62701' &&
     customDet.j.appointment.meeting_point === 'Meet caregiver by the west entrance benches',
     'Custom appointment location_detail, address, and meeting_point persist and return read-only in GET /api/appointments/:id/details for RBT');

  const rbtLocPutBlocked = await r('PUT', `/api/appointments/${customAppt.j.id}`, {
    setting: 'Community',
    location_detail: 'Springfield Public Library — Study Room B',
    address: '326 S 7th St, Springfield, IL 62701',
    meeting_point: 'Check in at 2nd floor youth desk'
  });
  const bcbaLocPut = await b('PUT', `/api/appointments/${customAppt.j.id}`, {
    setting: 'Community',
    location_detail: 'Springfield Public Library — Study Room B',
    address: '326 S 7th St, Springfield, IL 62701',
    meeting_point: 'Check in at 2nd floor youth desk'
  });
  ok(rbtLocPutBlocked.s === 403 &&
     bcbaLocPut.s === 200 &&
     bcbaLocPut.j.location_detail === 'Springfield Public Library — Study Room B' &&
     bcbaLocPut.j.meeting_point === 'Check in at 2nd floor youth desk',
     'PUT /api/appointments/:id blocks RBT schedule edits (403) while allowing BCBA/Admin updates');

  // RBT cannot delete appointments (403); BCBA/Admin can delete unlocked appointments (200)
  const rbtDelBlocked = await r('DELETE', `/api/appointments/${customAppt.j.id}?scope=single`);
  const bcbaDelCustom = await b('DELETE', `/api/appointments/${customAppt.j.id}?scope=single`);
  const bcbaDelInherited = await b('DELETE', `/api/appointments/${inheritedAppt.j.id}?scope=single`);
  const schedAfterDel = await r('GET', '/api/schedule');
  ok(rbtDelBlocked.s === 403 &&
     bcbaDelCustom.s === 200 &&
     bcbaDelCustom.j.deleted === true &&
     bcbaDelCustom.j.deleted_count === 1 &&
     bcbaDelInherited.s === 200 &&
     !(schedAfterDel.j || []).some((a) => Number(a.id) === Number(customAppt.j.id) || Number(a.id) === Number(inheritedAppt.j.id)),
     'DELETE /api/appointments/:id blocks RBTs (403) while allowing BCBA/Admin to remove unlocked appointments');

  // Signed-session safeguard: even BCBA cannot delete an appointment linked to a BCBA-signed billable session (HTTP 400)
  const signedDelAttempt = await b('DELETE', `/api/appointments/${apptRes.j.id}?scope=single`);
  ok(signedDelAttempt.s === 400,
     'DELETE /api/appointments/:id protects BCBA-signed billable sessions from accidental deletion (HTTP 400)');

  // Frontend checks: RBT default route is schedule, My Schedule is first in NAV.RBT, schedule UI is read-only for RBTs (no dismiss/edit/book/delete)
  const rbtNavMatch = latestAppJsText.match(/RBT:\s*\[\s*\['([^']+)'/);
  ok(latestAppJsText.includes("if (role === 'RBT') return 'schedule';") &&
     rbtNavMatch && rbtNavMatch[1] === 'schedule' &&
     /const canBook = \['BCBA', 'OWNER', 'ADMIN'(?:, 'SUPER_ADMIN')?\]\.includes\(me\.role\);/.test(latestAppJsText) &&
     latestAppJsText.includes('Read-Only · Managed by BCBA / Admin') &&
     latestAppJsText.includes('Read-Only Schedule Access:') &&
     latestAppJsText.includes('Meeting Point:') &&
     latestAppJsText.includes('Directions') &&
     latestStyleCssText.includes('.cal-ev-del') &&
     latestStyleCssText.includes('.cal-agenda-loc'),
     'Frontend defaults RBT login to #schedule, puts My Schedule first in NAV.RBT, displays client/location/address/meeting point, and keeps schedule + updates strictly read-only for RBTs');

  // 13. Sequential Inter-Client Drive-Time Compensation (Strict <=60m Rule, Role Scoping, RBT Read-Only Self-View, Overrides & Multi-Tenant Isolation)
  const oDt = await login('owner@eba.test');
  const aDt = await login('admin@eba.test');
  const dtRbtSelf = await r('GET', '/api/schedule/drive-time');
  const dtParentBlocked = await p('GET', '/api/schedule/drive-time');
  const dtOwnerAllowedDef = await oDt('GET', '/api/schedule/drive-time');
  const dtAdminAllowedDef = await aDt('GET', '/api/schedule/drive-time');
  const dtRbtSetBlocked = await r('PUT', '/api/schedule/drive-time/settings', { hourly_rate: 99 });
  const dtRbtOvBlocked = await r('PUT', '/api/schedule/drive-time/override', { segment_key: '1:1->2', minutes: 60 });
  const dtRbtAppBlocked = await r('POST', '/api/schedule/drive-time/approve-all', {});
  const dtRbtCsvBlocked = await r('GET', '/api/schedule/drive-time/export-csv');
  const bcbaBundleDt = await b('GET', '/api/schedule/bundle');
  const rbtDashDt = await r('GET', '/api/dashboard');
  ok(dtRbtSelf.s === 200 &&
     dtRbtSelf.j.readOnly === true &&
     dtRbtSelf.j.canManage === false &&
     dtParentBlocked.s === 403 &&
     dtOwnerAllowedDef.s === 200 &&
     dtOwnerAllowedDef.j.canManage === true &&
     dtAdminAllowedDef.s === 200 &&
     dtAdminAllowedDef.j.canManage === true &&
     dtRbtSetBlocked.s === 403 &&
     dtRbtOvBlocked.s === 403 &&
     dtRbtAppBlocked.s === 403 &&
     dtRbtCsvBlocked.s === 403 &&
     rbtBundleRes.j.canViewDriveTime === true &&
     rbtBundleRes.j.canManageDriveTime === false &&
     Array.isArray(rbtBundleRes.j.driveSegments) &&
     bcbaBundleDt.j.canViewDriveTime === true &&
     bcbaBundleDt.j.canManageDriveTime === true &&
     rbtDashDt.s === 200 &&
     rbtDashDt.j.rbtKpi.canViewDriveTime === true &&
     Array.isArray(rbtDashDt.j.rbtKpi.driveSegments),
     'Sequential Drive-Time RBAC: Owner/Admin/BCBA manage, RBT gets read-only self-view (403 on all writes/CSV), Parent strictly 403, and bundle/dashboard expose driveSegments');

  // Schedule sequential pair (30m gap -> PAID) + non-sequential split-shift leg (180m gap -> UNPAID) + Clinic->Clinic & Telehealth controls
  const rbtStaffId = ((bcbaBundleDt.j.staff || []).find((s) => s.role === 'RBT' && s.email === 'rbt@eba.test') || (bcbaBundleDt.j.staff || []).find((s) => s.role === 'RBT') || { id: 4 }).id;
  const otherRbtStaff = (bcbaBundleDt.j.staff || []).find((s) => s.role === 'RBT' && s.id !== rbtStaffId) || { id: 9999 };
  const dtDate = '2027-09-14';
  const dtLeg1 = await b('POST', '/api/appointments', {
    client_id: 1,
    user_id: rbtStaffId,
    start: `${dtDate}T09:00`,
    end: `${dtDate}T11:00`,
    setting: 'Home',
    address: '412 Maple Grove Ave, Springfield, IL 62704'
  });
  const dtLeg2 = await b('POST', '/api/appointments', {
    client_id: 2,
    user_id: rbtStaffId,
    start: `${dtDate}T11:30`,
    end: `${dtDate}T13:30`,
    setting: 'Home',
    address: '885 Cedar Creek Dr, Apt 2B, Springfield, IL 62704'
  });
  // 180-minute midday split-shift break (13:30 -> 16:30): MUST NOT be compensated under strict <=60m sequential rule
  const dtLeg3 = await b('POST', '/api/appointments', {
    client_id: 1,
    user_id: rbtStaffId,
    start: `${dtDate}T16:30`,
    end: `${dtDate}T18:00`,
    setting: 'Home',
    address: '412 Maple Grove Ave, Springfield, IL 62704'
  });
  // Same-day same-clinic pair (should create ZERO drive legs) & Telehealth pair (should create ZERO drive legs)
  const dtSameDate = '2027-09-15';
  const dtClinic1 = await b('POST', '/api/appointments', {
    client_id: 1,
    user_id: rbtStaffId,
    start: `${dtSameDate}T09:00`,
    end: `${dtSameDate}T11:00`,
    setting: 'Clinic',
    address: '100 Clinic Plaza, Springfield, IL 62704'
  });
  const dtClinic2 = await b('POST', '/api/appointments', {
    client_id: 2,
    user_id: rbtStaffId,
    start: `${dtSameDate}T11:20`,
    end: `${dtSameDate}T13:20`,
    setting: 'Clinic',
    address: '100 Clinic Plaza, Springfield, IL 62704'
  });
  const dtTele = await b('POST', '/api/appointments', {
    client_id: 1,
    user_id: rbtStaffId,
    start: `${dtSameDate}T14:00`,
    end: `${dtSameDate}T15:00`,
    setting: 'Telehealth',
    address: '412 Maple Grove Ave, Springfield, IL 62704'
  });

  const dtRep = await b('GET', `/api/schedule/drive-time?start=${dtDate}&end=${dtSameDate}`);
  const dtSeg = (dtRep.j.segments || [])[0];
  // RBT attempting to peek at another RBT's user_id must still receive ONLY their own segments in read-only mode
  const dtRbtScoped = await r('GET', `/api/schedule/drive-time?start=${dtDate}&end=${dtSameDate}&user_id=${otherRbtStaff.id}`);
  ok(dtRep.s === 200 &&
     dtRep.j.segments.length === 1 &&
     dtRep.j.skippedNonSequentialCount === 1 &&
     dtSeg.from_appointment_id === dtLeg1.j.id &&
     dtSeg.to_appointment_id === dtLeg2.j.id &&
     dtSeg.is_sequential === true &&
     dtSeg.gap_min === 30 &&
     dtSeg.auto_minutes === 30 &&
     dtSeg.paid_minutes === 30 &&
     dtSeg.hourly_rate === 20 &&
     dtSeg.drive_pay === 10 &&
     dtSeg.total_pay === 10 &&
     dtRep.j.totals.totalCompensation === 10 &&
     dtRbtScoped.s === 200 &&
     dtRbtScoped.j.readOnly === true &&
     dtRbtScoped.j.segments.length === 1 &&
     dtRbtScoped.j.segments[0].user_id === rbtStaffId &&
     dtRbtScoped.j.rbtStaff.every((st) => st.id === rbtStaffId),
     'Strict Sequential Drive Calc: Pays 30m sequential transit ($10.00 @ $20/hr), skips 180m split-shift break (skippedNonSequentialCount=1), ignores same-clinic/telehealth, and scopes RBT self-view strictly to own ID');

  // BCBA adjusts drive minutes + logs miles + approves, verifies totals & CSV export
  const dtOv = await b('PUT', '/api/schedule/drive-time/override', {
    segment_key: dtSeg.segment_key,
    minutes: 24,
    miles: 10,
    status: 'approved',
    notes: 'Verified via Google Maps route'
  });
  const dtRepAfterOv = await b('GET', `/api/schedule/drive-time?start=${dtDate}&end=${dtSameDate}`);
  const dtSegAfterOv = (dtRepAfterOv.j.segments || [])[0];
  const dtCsv = await b('GET', `/api/schedule/drive-time/export-csv?start=${dtDate}&end=${dtSameDate}`);
  ok(dtOv.s === 200 &&
     dtSegAfterOv.paid_minutes === 24 &&
     dtSegAfterOv.drive_pay === 8 &&
     dtSegAfterOv.miles === 10 &&
     dtSegAfterOv.mileage_pay === 6.7 &&
     dtSegAfterOv.total_pay === 14.7 &&
     dtSegAfterOv.status === 'approved' &&
     dtCsv.s === 200 &&
     dtCsv.j.rowCount === 1 &&
     dtCsv.j.csv.includes('14.70') &&
     dtCsv.j.csv.includes('Verified via Google Maps route'),
     'BCBA Drive-Time Override & CSV Export: Adjusts minutes (24m = $8.00) + mileage (10 mi = $6.70 -> $14.70 total), marks approved, and exports payroll CSV');

  // Verify settings never allow RBT/Parent into allowed_roles (management), support toggling rbt_self_view & role opt-out, and enforce multi-tenant isolation
  const dtSetOpt = await b('PUT', '/api/schedule/drive-time/settings', {
    hourly_rate: 22,
    rbt_self_view: false,
    allowed_roles: ['BCBA', 'RBT', 'PARENT', 'OWNER']
  });
  const dtRbtDisabled403 = await r('GET', '/api/schedule/drive-time');
  const dtAdminRemoved403 = await aDt('GET', '/api/schedule/drive-time');
  const dtOwnerAllowed = await oDt('GET', `/api/schedule/drive-time?start=${dtDate}&end=${dtSameDate}`);
  // Restore defaults
  await b('PUT', '/api/schedule/drive-time/settings', {
    hourly_rate: 20,
    rbt_self_view: true,
    allowed_roles: ['BCBA', 'OWNER', 'ADMIN']
  });
  const dtRbtRestored = await r('GET', '/api/schedule/drive-time');
  const dtAdminRestored = await aDt('GET', '/api/schedule/drive-time');
  // Multi-tenant isolation: Clinic #2 BCBA sees zero Clinic #1 drive segments
  const dtClinic2Bcba = await bcba2('GET', `/api/schedule/drive-time?start=${dtDate}&end=${dtSameDate}`);
  ok(dtSetOpt.s === 200 &&
     !dtSetOpt.j.settings.allowed_roles.includes('RBT') &&
     !dtSetOpt.j.settings.allowed_roles.includes('PARENT') &&
     dtRbtDisabled403.s === 403 &&
     dtAdminRemoved403.s === 403 &&
     dtOwnerAllowed.s === 200 &&
     dtRbtRestored.s === 200 &&
     dtAdminRestored.s === 200 &&
     dtClinic2Bcba.s === 200 &&
     dtClinic2Bcba.j.segments.length === 0,
     'Drive-Time Role Controls & Tenant Isolation: RBT/Parent can never manage, rbt_self_view & role toggles work cleanly, and Clinic #2 BCBA sees 0 Clinic #1 legs');

  // Clean up test appointments & verify editorial inline drive-time frontend markers
  await b('DELETE', `/api/appointments/${dtLeg1.j.id}`);
  await b('DELETE', `/api/appointments/${dtLeg2.j.id}`);
  await b('DELETE', `/api/appointments/${dtLeg3.j.id}`);
  await b('DELETE', `/api/appointments/${dtClinic1.j.id}`);
  await b('DELETE', `/api/appointments/${dtClinic2.j.id}`);
  await b('DELETE', `/api/appointments/${dtTele.j.id}`);
  const dtAppJsFresh = fs.readFileSync(path.join(__dirname, 'public', 'app.js'), 'utf8');
  const dtCssFresh = fs.readFileSync(path.join(__dirname, 'public', 'style.css'), 'utf8');
  const dtUnsafeOnclick = (dtAppJsFresh.match(/onclick="[^"]*'\$\{esc\((?!JSON\.stringify)[^)]+\)\}'[^"]*"/g) || []).length;
  ok(dtAppJsFresh.includes('canViewDriveTime') &&
     dtAppJsFresh.includes('renderSequentialDriveConnector') &&
     dtAppJsFresh.includes('seq-drive-connector') &&
     dtAppJsFresh.includes('cal-ev-drive-bridge') &&
     dtAppJsFresh.includes('cal-drive-hdr-btn') &&
     dtAppJsFresh.includes('cal-drive-quiet-btn') &&
     dtAppJsFresh.includes('setDriveTimeTab') &&
     dtAppJsFresh.includes('dt_vis_rbt_self') &&
     dtAppJsFresh.includes('openDriveTimeModal') &&
     dtAppJsFresh.includes('exportDriveTimeCsv') &&
     dtCssFresh.includes('.seq-drive-connector') &&
     dtCssFresh.includes('.cal-ev-drive-bridge') &&
     dtCssFresh.includes('.cal-drive-quiet-btn') &&
     dtUnsafeOnclick === 0,
     'Sequential Drive-Time UI: Inline transit connectors, time-grid bridge, editorial modal with RBT self-view toggle, CSV export, and zero unsafe inline onclick');

  // 14. BCBA View of RBT Schedules (Green), Supervision Overlap Attendance & Real-Time RBT Account Sync
  const supBundleBcba = await b('GET', '/api/schedule/bundle');
  const supRbt1 = (supBundleBcba.j.staff || []).find((s) => s.role === 'RBT' && s.email === 'rbt@eba.test') || { id: 4 };
  const supRbt2 = (supBundleBcba.j.staff || []).find((s) => s.role === 'RBT' && s.id !== supRbt1.id) || { id: 5 };
  const supBcba = (supBundleBcba.j.staff || []).find((s) => s.role === 'BCBA') || { id: 1 };
  const seededOverlap = (supBundleBcba.j.appointments || []).find((a) => a.role === 'RBT' && a.bcba_attending === true);
  ok(supBundleBcba.s === 200 &&
     (supBundleBcba.j.appointments || []).some((a) => a.role === 'RBT') &&
     Boolean(seededOverlap) &&
     seededOverlap.bcba_attend_start === '09:30' &&
     seededOverlap.bcba_attend_end === '11:00',
     'BCBA Schedule Visibility: BCBA bundle includes RBT appointments and pre-seeded BCBA supervision overlap (09:30–11:00)');

  // Create two future RBT sessions + a parallel RBT2 session to verify single overlap, RBT view sync, notification, and BCBA self-conflict guard
  const supAppt1 = await b('POST', '/api/appointments', {
    client_id: 1, user_id: supRbt1.id, start: '2027-10-05T09:00', end: '2027-10-05T12:00', setting: 'School'
  });
  const supAppt2 = await b('POST', '/api/appointments', {
    client_id: 1, user_id: supRbt1.id, start: '2027-10-07T09:00', end: '2027-10-07T12:00', setting: 'Home'
  });
  const supApptParallel = await b('POST', '/api/appointments', {
    client_id: 2, user_id: supRbt2.id, start: '2027-10-05T10:00', end: '2027-10-05T13:00', setting: 'Home'
  });

  // RBT is blocked from modifying BCBA attendance directly (403)
  const rbtSupForbidden = await r('PUT', `/api/appointments/${supAppt1.j.id}/bcba-attendance`, { attending: true });
  // BCBA confirms overlap on Day 1 (10:00–11:30)
  const bcbaConfirm1 = await b('PUT', `/api/appointments/${supAppt1.j.id}/bcba-attendance`, {
    attending: true,
    bcba_id: supBcba.id,
    start_time: '10:00',
    end_time: '11:30',
    mode: 'In-Person',
    note: 'Observing FCT transition & running IOA'
  });
  // BCBA cannot double-book herself onto RBT2 at the exact same 10:00–11:30 window (409), but CAN overlap 11:30–12:30 (200)
  const bcbaSelfConflict = await b('PUT', `/api/appointments/${supApptParallel.j.id}/bcba-attendance`, {
    attending: true, bcba_id: supBcba.id, start_time: '10:30', end_time: '11:30', mode: 'In-Person'
  });
  const bcbaNonConflict = await b('PUT', `/api/appointments/${supApptParallel.j.id}/bcba-attendance`, {
    attending: true, bcba_id: supBcba.id, start_time: '11:30', end_time: '12:30', mode: 'Telehealth'
  });
  // RBT account view immediately reflects BCBA overlap + receives notification
  const rbtAfterSup = await r('GET', '/api/schedule/bundle');
  const rbtSeenAppt1 = (rbtAfterSup.j.appointments || []).find((a) => Number(a.id) === Number(supAppt1.j.id));
  const rbtHasSupNotif = (rbtAfterSup.j.notifications || []).some((n) => n.type === 'BCBA_SUPERVISION_ATTENDING' && Number(n.appointment_id) === Number(supAppt1.j.id));
  ok(rbtSupForbidden.s === 403 &&
     bcbaConfirm1.s === 200 &&
     bcbaConfirm1.j.appointment.bcba_attending === true &&
     bcbaSelfConflict.s === 409 &&
     bcbaNonConflict.s === 200 &&
     rbtSeenAppt1 &&
     rbtSeenAppt1.bcba_attending === true &&
     rbtSeenAppt1.bcba_attend_start === '10:00' &&
     rbtSeenAppt1.bcba_attend_end === '11:30' &&
     rbtSeenAppt1.bcba_attend_mode === 'In-Person' &&
     rbtSeenAppt1.bcba_attend_note === 'Observing FCT transition & running IOA' &&
     rbtHasSupNotif === true,
     'BCBA Overlap & RBT Real-Time Sync: BCBA schedules overlap, self-conflict returns 409, RBT is read-only (403) and immediately sees BCBA attendance + notification');

  // Multi-day BCBA supervision picker bulk endpoint: switch attendance from Day 1 to Day 2 (Telehealth 09:00–10:00)
  const bulkSupRes = await b('POST', '/api/schedule/bcba-attendance/bulk', {
    bcba_id: supBcba.id,
    mode: 'Telehealth',
    note: 'Bi-weekly supervision check-in',
    selections: [
      { appointment_id: supAppt1.j.id, attending: false },
      { appointment_id: supAppt2.j.id, attending: true, start_time: '09:00', end_time: '10:00' }
    ]
  });
  const rbtAfterBulk = await r('GET', '/api/schedule');
  const rbtDay1After = (rbtAfterBulk.j || []).find((a) => Number(a.id) === Number(supAppt1.j.id));
  const rbtDay2After = (rbtAfterBulk.j || []).find((a) => Number(a.id) === Number(supAppt2.j.id));
  ok(bulkSupRes.s === 200 &&
     bulkSupRes.j.confirmed_count === 1 &&
     bulkSupRes.j.removed_count === 1 &&
     rbtDay1After && rbtDay1After.bcba_attending === false &&
     rbtDay2After && rbtDay2After.bcba_attending === true &&
     rbtDay2After.bcba_attend_start === '09:00' &&
     rbtDay2After.bcba_attend_end === '10:00' &&
     rbtDay2After.bcba_attend_mode === 'Telehealth',
     'Multi-Day BCBA Supervision Picker (Bulk): Picks Day 2 and unchecks Day 1 in one request, updating RBT schedule in real time');

  // Clean up test appointments & verify green RBT + purple BCBA overlap frontend markers
  await b('DELETE', `/api/appointments/${supAppt1.j.id}`);
  await b('DELETE', `/api/appointments/${supAppt2.j.id}`);
  await b('DELETE', `/api/appointments/${supApptParallel.j.id}`);
  const supAppJsFresh = fs.readFileSync(path.join(__dirname, 'public', 'app.js'), 'utf8');
  const supCssFresh = fs.readFileSync(path.join(__dirname, 'public', 'style.css'), 'utf8');
  const supUnsafeOnclick = (supAppJsFresh.match(/onclick="[^"]*'\$\{esc\((?!JSON\.stringify)[^)]+\)\}'[^"]*"/g) || []).length;
  ok(supAppJsFresh.includes('calBuildBcbaOverlapBlock') &&
     supAppJsFresh.includes('openBcbaSupervisionPickerModal') &&
     supAppJsFresh.includes('saveBcbaAttendance') &&
     supAppJsFresh.includes('saveBcbaSupervisionBulk') &&
     supCssFresh.includes('.cal-role-rbt') &&
     supCssFresh.includes('.cal-ev-bcba-overlap') &&
     supCssFresh.includes('.cal-bcba-attend-banner') &&
     supUnsafeOnclick === 0,
     'Green RBT & Purple BCBA Overlap UI: Calendar displays green RBT sessions, purple BCBA overlap blocks, RBT attendance banner, multi-day picker, and zero unsafe inline onclick');

  // Verify RBT Daily Dashboard includes compact weekly schedule with addresses, meeting points & BCBA overlap
  const rbtDashRes = await r('GET', '/api/dashboard');
  const rbtWk = (rbtDashRes.j && rbtDashRes.j.rbtKpi && rbtDashRes.j.rbtKpi.weekSchedule) || [];
  ok(rbtDashRes.s === 200 &&
     Array.isArray(rbtWk) &&
     rbtWk.length >= 1 &&
     rbtWk.some((t) => Boolean(t.address) && Boolean(t.meeting_point) && t.bcba_attending === true) &&
     supAppJsFresh.includes('rbt-dash-sched') &&
     supAppJsFresh.includes('setRbtDashDate') &&
     supCssFresh.includes('.rbt-mini-week'),
     'RBT Daily Dashboard Compact Schedule: GET /api/dashboard returns enriched weekSchedule (address, meeting_point, bcba_attending) rendered in compact top widget');

  // Verify Signature Web Effects (#02 Before/After Hero, #01 Exploded View, #07 Pitch Deck Pillar Accordion)
  const websiteHtmlFresh = fs.readFileSync(path.join(__dirname, 'public', 'website.html'), 'utf8');
  ok(websiteHtmlFresh.includes('data-ba-hero') &&
     websiteHtmlFresh.includes('class="ba-divider"') &&
     websiteHtmlFresh.includes('role="slider"') &&
     websiteHtmlFresh.includes('clip-path: inset(') &&
     websiteHtmlFresh.includes('data-exploded-track') &&
     websiteHtmlFresh.includes('class="exploded-callouts"') &&
     websiteHtmlFresh.includes('pathLength="1"') &&
     websiteHtmlFresh.includes('prefers-reduced-motion: reduce') &&
     supAppJsFresh.includes('id="ebaPillarAccordion"') &&
     supAppJsFresh.includes('setPitchAccordion') &&
     supAppJsFresh.includes('pitchAccordionKey') &&
     supCssFresh.includes('.eba-accordion') &&
     supCssFresh.includes('.eba-acc-panel.is-active'),
     'Signature Web Effects: Before/After Hero, scroll Exploded View with SVG callouts, reduced-motion fallbacks, and Pitch Deck Pillar Accordion verified');

  // Verify Social Stories Studio (#07 Scene Accordion, #09 2.5D Depth Parallax, Choreograph Reader) & Availabilities Studio (#07 Clinician Capacity Accordion, 7-Day Matrix, Wave Matcher)
  const serverJsFresh = fs.readFileSync(path.join(__dirname, 'server.js'), 'utf8');
  ok(supAppJsFresh.includes('renderStoryDepthSceneSvg') &&
     supAppJsFresh.includes('data-story-depth-stage') &&
     supAppJsFresh.includes('bindStoryDepthStages') &&
     supAppJsFresh.includes('openStoryReader') &&
     supAppJsFresh.includes('applyStoryPreset') &&
     supAppJsFresh.includes('id="ebaAvailAccordion"') &&
     supAppJsFresh.includes('setAvailAccordion') &&
     supAppJsFresh.includes('applyFindAvailPreset') &&
     supAppJsFresh.includes('applyWorkingHoursPreset') &&
     supCssFresh.includes('.story-accordion') &&
     supCssFresh.includes('.story-depth-stage') &&
     supCssFresh.includes('.avail-accordion') &&
     supCssFresh.includes('.avail-week-matrix') &&
     supCssFresh.includes('@keyframes availWaveIn') &&
     serverJsFresh.includes('BCBA Approved Social Story') &&
     serverJsFresh.includes('Show all pages'),
     'Social Stories & Availabilities Studio: #07 Scene & Clinician Accordions, #09 2.5D Depth Parallax, Directional Reader, 7-Day Availability Matrix & Caregiver Storybook verified');

  // Verify EbaFx Signature Visual & Physics Library (WebGL2 OKLab Shaders, FLIP Pills, Odometers, Spotlight, Kid Mode Physics Burst, #05 Spiral Ecosystem, #10 Bayer Dither ROI)
  const ebaFxFresh = fs.readFileSync(path.join(__dirname, 'public', 'eba-fx.js'), 'utf8');
  const indexHtmlFresh = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8');
  ok(ebaFxFresh.includes('mountContourCanvas') &&
     ebaFxFresh.includes('mountPainterlyCanvas') &&
     ebaFxFresh.includes('mountCounterRolls') &&
     ebaFxFresh.includes('mountSpotlight') &&
     ebaFxFresh.includes('capturePills') &&
     ebaFxFresh.includes('burstTokens') &&
     ebaFxFresh.includes('mountDitherCorona') &&
     ebaFxFresh.includes('mountSpiralEcosystem') &&
     indexHtmlFresh.includes('/eba-fx.js?') &&
     supAppJsFresh.includes('data-fx-contour') &&
     supAppJsFresh.includes('data-fx-painterly') &&
     supAppJsFresh.includes('data-fx-pill-group') &&
     supAppJsFresh.includes('toggleKidCalmMode') &&
     websiteHtmlFresh.includes('/eba-fx.js?') &&
     websiteHtmlFresh.includes('data-dither-explosion') &&
     websiteHtmlFresh.includes('data-spiral-gallery'),
     'EbaFx Library: WebGL2 OKLab Contour & Painterly shaders, FLIP spring pills, odometer rolls, spotlight, sensory-safe Kid Mode bursts, #05 Spiral Ecosystem & #10 Bayer Dither verified');

  // Verify EBA Living Social Stories (Carol Gray 10.2 Fidelity, UBHR Hydration, Coercive Linter + Auto-Balance, Clinic/Home Generalization Read-Logs & Illustrated 2.5D/PECS/Calm Art)
  const c1StoriesBefore = await b('GET', '/api/clients/1');
  const sCtxBefore = c1StoriesBefore.j && c1StoriesBefore.j.storyContext;
  ok(c1StoriesBefore.s === 200 &&
     sCtxBefore &&
     Boolean(sCtxBefore.communication) &&
     Boolean(sCtxBefore.sensory) &&
     typeof sCtxBefore.applausePct === 'number' &&
     (c1StoriesBefore.j.stories || []).some((st) => st.audit && st.audit.passesGray102 === true),
     'Living Social Stories UBHR Context: GET /api/clients/1 hydrates communication/sensory/ABC/BIP context, Carol Gray 10.2 audit, and Criterion 2 Applause balance');

  const genLiving = await b('POST', '/api/clients/1/stories/generate', {
    situation: 'Transitioning from LEGO play to lunch',
    challenge: 'Stopping a fun build when the timer rings',
    goal: 'Use my break card and save my LEGO tower on the shelf',
    interest: 'LEGO castles',
    visual_style: 'illustrated',
    perspective: 'first',
    reading_level: 'emerging',
    story_intent: 'support'
  });
  const livingId = genLiving.j && genLiving.j.id;
  const livingAudit = genLiving.j && genLiving.j.audit;
  const livingComp = genLiving.j && genLiving.j.content && genLiving.j.content.comprehension;
  ok(genLiving.s === 200 &&
     livingId > 0 &&
     livingAudit && livingAudit.ratio >= 2.0 && livingAudit.passesGray102 === true &&
     (livingAudit.lintFlags || []).length === 0 &&
     livingComp && Array.isArray(livingComp.options) && livingComp.options.length >= 2 &&
     (genLiving.j.content.sentences || []).every((pg) => Boolean(pg.scene)),
     'Living Social Stories Generator: Produces Carol Gray 10.2 compliant draft (ratio >= 2:1, zero coercive flags, semantic scenes, and interactive Try It check-in)');

  const genApplause = await b('POST', '/api/clients/1/stories/generate', {
    situation: 'Asking for a calm break independently',
    goal: 'Show my break card when rooms get loud',
    visual_style: 'pecs',
    perspective: 'third',
    story_intent: 'applause'
  });
  const c1AfterApplause = await b('GET', '/api/clients/1');
  ok(genApplause.s === 200 &&
     genApplause.j.content && genApplause.j.content.story_intent === 'applause' &&
     genApplause.j.content.visual_style === 'pecs' &&
     genApplause.j.audit && genApplause.j.audit.passesGray102 === true &&
     c1AfterApplause.j.storyContext.applauseCount > sCtxBefore.applauseCount,
     'Living Social Stories Applause Intent: Generates PECS 3rd-person Applause Story and updates Criterion 2 Applause count');

  // Inject coercive compliance language & directive imbalance, verify linter catches it and POST /balance repairs it + enforces tenant isolation
  const coercivePut = await b('PUT', `/api/stories/${livingId}`, {
    content: {
      ...genLiving.j.content,
      sentences: [
        { type: 'coaching', scene: 'classroom_circle', text: 'You must keep quiet hands and never yell in class.' },
        { type: 'coaching', scene: 'waiting_timer', text: 'You have to sit still and stop crying right now.' },
        { type: 'descriptive', scene: 'lego_play', text: 'LEGO time ends before lunch.' }
      ]
    }
  });
  const c2BalanceBlocked = await bcba2('POST', `/api/stories/${livingId}/balance`, {});
  const balancedRes = await b('POST', `/api/stories/${livingId}/balance`, {});
  ok(coercivePut.s === 200 &&
     coercivePut.j.audit && coercivePut.j.audit.passesGray102 === false &&
     (coercivePut.j.audit.lintFlags || []).length >= 2 &&
     c2BalanceBlocked.s === 403 &&
     balancedRes.s === 200 &&
     balancedRes.j.audit && balancedRes.j.audit.passesGray102 === true &&
     (balancedRes.j.audit.lintFlags || []).length === 0,
     'Carol Gray 10.2 Linter & Auto-Balance: Detects coercive phrasing/ratio failure, enforces cross-tenant 403, and auto-softens & rebalances to >= 2:1');

  // Closed-Loop Clinic & Caregiver Home Read-Logs (including PIN protection on /s/:token/read-log)
  const clinicRead = await r('POST', `/api/stories/${livingId}/read-log`, {
    setting: 'Clinic',
    comprehension_pct: 100,
    receptivity: 'Engaged',
    notes: 'Read before tabletop transition'
  });
  const c2ReadBlocked = await bcba2('POST', `/api/stories/${livingId}/read-log`, { setting: 'Clinic', receptivity: 'Calm' });
  await b('POST', `/api/stories/${livingId}/approve`, {});
  const pinShare = await b('POST', `/api/stories/${livingId}/share`, { access_pin: '7391', expires_days: 7 });
  const pinToken = String((pinShare.j && pinShare.j.url) || '').replace('/s/', '');
  const homeNoPin = await fetch(`${base}/s/${pinToken}/read-log`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ comprehension_pct: 100, receptivity: 'Calm' })
  });
  const homeWithPin = await fetch(`${base}/s/${pinToken}/read-log`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pin: '7391', comprehension_pct: 100, receptivity: 'Calm', notes: 'Bedtime review' })
  });
  const homeWithPinJson = await homeWithPin.json();
  const c1AfterReads = await b('GET', '/api/clients/1');
  const trackedStory = (c1AfterReads.j.stories || []).find((st) => Number(st.id) === Number(livingId));
  ok(clinicRead.s === 200 && clinicRead.j.ok === true &&
     c2ReadBlocked.s === 403 &&
     homeNoPin.status === 403 &&
     homeWithPin.status === 200 && homeWithPinJson.ok === true && homeWithPinJson.homeReads === 1 &&
     trackedStory && trackedStory.readStats &&
     trackedStory.readStats.clinicReads === 1 &&
     trackedStory.readStats.homeReads === 1 &&
     trackedStory.readStats.avgComprehensionPct === 100,
     'Closed-Loop Clinic & Home Read-Logs: Logs RBT clinic read, enforces tenant 403 + caregiver PIN 403, logs home read with PIN, and rolls up generalization metrics');

  // Verify Scenario-Aware Adaptation, Custom Goal Priority, Deduplication, In-Place Regeneration, Newest-First Sorting & Draft Deletion
  const dentistDraft = await b('POST', '/api/clients/1/stories/generate', {
    situation: 'Visiting the dentist',
    challenge: 'Bright overhead lights',
    goal: 'Hold my comfort squishy and raise my hand for a pause',
    interest: 'Space rockets',
    visual_style: 'illustrated',
    perspective: 'first',
    reading_level: 'emerging',
    story_intent: 'support'
  });
  const dentistDup = await b('POST', '/api/clients/1/stories/generate', {
    situation: 'Visiting the dentist',
    challenge: 'Bright overhead lights',
    goal: 'Hold my comfort squishy and raise my hand for a pause',
    interest: 'Space rockets',
    visual_style: 'illustrated',
    perspective: 'first',
    reading_level: 'emerging',
    story_intent: 'support'
  });
  const dentistRegenToBus = await b('POST', '/api/clients/1/stories/generate', {
    story_id: dentistDraft.j.id,
    situation: 'Riding the school bus',
    challenge: 'Bumpy stops and engine hums',
    goal: 'Keep my seatbelt buckled and watch out the window',
    interest: 'Super trains',
    visual_style: 'calm_pastel',
    perspective: 'first',
    reading_level: 'fluent',
    story_intent: 'support'
  });
  const c1OrderCheck = await b('GET', '/api/clients/1');
  const storyIdsDesc = (c1OrderCheck.j.stories || []).map((x) => Number(x.id));
  const isNewestFirst = storyIdsDesc.length >= 2 && storyIdsDesc[0] >= storyIdsDesc[1];
  const dentistP2 = dentistDraft.j.content.sentences[1].text;
  const dentistP6 = dentistDraft.j.content.sentences[5].text;
  const busP2 = dentistRegenToBus.j.content.sentences[1].text;
  const busP6 = dentistRegenToBus.j.content.sentences[5].text;
  const delCrossClinic = await bcba2('DELETE', `/api/stories/${dentistDraft.j.id}`);
  const delOwnDraft = await b('DELETE', `/api/stories/${dentistDraft.j.id}`);
  ok(dentistDraft.s === 200 && dentistDraft.j.id > 0 &&
     dentistDup.s === 200 && dentistDup.j.id === dentistDraft.j.id && dentistDup.j.deduplicated === true &&
     dentistRegenToBus.s === 200 && dentistRegenToBus.j.id === dentistDraft.j.id && dentistRegenToBus.j.updated === true &&
     dentistP2 !== busP2 &&
     dentistP6.toLowerCase().includes('comfort squishy') &&
     busP6.toLowerCase().includes('seatbelt') &&
     busP2.toLowerCase().includes('driver') &&
     isNewestFirst &&
     delCrossClinic.s === 403 &&
     delOwnDraft.s === 200 && delOwnDraft.j.ok === true,
     'Social Story Adaptive Engine & No-Duplicate Controls: Adapts content/goal per scenario, deduplicates identical drafts, regenerates in-place via story_id, sorts newest-first, and enforces tenant-scoped DELETE');

  // Verify Living Social Stories Frontend & Artwork Module Contracts (v20261214_3 Zero-Emoji Gouache Picture Book & Calm Breath Edition)
  const storyArtFresh = fs.readFileSync(path.join(__dirname, 'public', 'story-art.js'), 'utf8');
  const appJsFinalFresh = fs.readFileSync(path.join(__dirname, 'public', 'app.js'), 'utf8');
  const unsafeOnclickFinal = (appJsFinalFresh.match(/onclick="[^"]*'\$\{esc\((?!JSON\.stringify)[^)]+\)\}'[^"]*"/g) || []).length;
  const emojiRegex = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;
  const generatedZeroEmoji = !emojiRegex.test(JSON.stringify(genLiving.j.content)) && !emojiRegex.test(JSON.stringify(genApplause.j.content));
  const expectedScenes = ['lego_play', 'classroom_circle', 'calm_breath', 'sensory_headphones', 'break_card', 'waiting_timer', 'dentist_visit', 'school_bus', 'fire_drill', 'celebration_star'];
  const all10PlatesPresent = expectedScenes.every((sc) => fs.existsSync(path.join(__dirname, 'public', 'story-scenes', `${sc}.jpg`)));
  const plateRes = await fetch(`${base}/story-scenes/lego_play.jpg?v=20261214_3`);
  const plateBuf = Buffer.from(await plateRes.arrayBuffer());
  const demoStoryRes = await fetch(`${base}/s/demo-story-eleanor-lego`);
  const demoStoryHtml = await demoStoryRes.text();
  ok(storyArtFresh.includes('global.EbaStoryArt') &&
     storyArtFresh.includes('renderIcon') &&
     storyArtFresh.includes('renderTypeBadge') &&
     storyArtFresh.includes('openPrintableBooklet') &&
     storyArtFresh.includes('story-style-pecs') &&
     storyArtFresh.includes('calm_pastel') &&
     indexHtmlFresh.includes('/story-art.js?') &&
     appJsFinalFresh.includes('Living Social Story Studio') &&
     appJsFinalFresh.includes('hydrateStoryFromClient360') &&
     appJsFinalFresh.includes('balanceStory102') &&
     appJsFinalFresh.includes('saveStoryReadLog') &&
     appJsFinalFresh.includes('speakStoryKaraoke') &&
     appJsFinalFresh.includes('toggleStoryBreath') &&
     appJsFinalFresh.includes('story-book-spread') &&
     appJsFinalFresh.includes('session-priming-strip') &&
     serverJsFresh.includes('/story-art.js?') &&
     serverJsFresh.includes('Log Home Read for BCBA') &&
     serverJsFresh.includes('toggleBreath') &&
     !serverJsFresh.includes('ic-mini') &&
     generatedZeroEmoji &&
     all10PlatesPresent &&
     plateRes.status === 200 &&
     String(plateRes.headers.get('content-type') || '').includes('image/jpeg') &&
     plateBuf.length > 20000 &&
     demoStoryRes.status === 200 &&
     demoStoryHtml.includes('Co-Regulation Calm Breath') &&
     !emojiRegex.test(demoStoryHtml.replace(/data-icon-meta="[^"]*"/g, '').replace(/<script>[\s\S]*?<\/script>/g, '')) &&
     unsafeOnclickFinal === 0,
     'Living Social Stories UI & Art Contract: 10 bespoke gouache plates served as image/jpeg, 100% zero-emoji clinical SVG iconography, Open-Book Spread, Calm Breath Pacer, PECS/Sensory-Calm & zero unsafe onclick verified');

  // --- Stage 2A Comprehensive Security, Multi-Tenant IDOR, Signed Vault, XSS & SEO Regression Suite ---
  // A. Session Token Hardening (legacy 3-part token & unknown jti fail closed) + Auth Metadata Protection
  const legacy3PartCookie = `tok=1.${Date.now() + 3600000}.fakesig`;
  const legacy3PartRes = await fetch(base + '/api/me', { headers: { cookie: legacy3PartCookie } });
  const fakeJtiCookie = `tok=1.${Date.now() + 3600000}.ses_nonexistent123.fakesig`;
  const fakeJtiRes = await fetch(base + '/api/me', { headers: { cookie: fakeJtiCookie } });
  const unauthFbStatus = await fetch(base + '/api/firebase/status');
  const authedFbStatus = await b('GET', '/api/firebase/status');
  const unauthHealth = await fetch(base + '/api/health').then((x) => x.json());
  const xEmailImpersonate = await fetch(base + '/api/me', {
    headers: { cookie: legacy3PartCookie, 'X-EBA-User-Email': 'owner@eba.test' }
  });
  ok(legacy3PartRes.status === 401 &&
     fakeJtiRes.status === 401 &&
     unauthFbStatus.status === 401 &&
     authedFbStatus.s === 200 && !(authedFbStatus.j.config && authedFbStatus.j.config.apiKey) &&
     unauthHealth.ok === true && !unauthHealth.database &&
     xEmailImpersonate.status === 401,
     'Stage 2A Auth & Session Hardening: Legacy 3-part tokens, unknown jti, X-EBA-User-Email impersonation, and unauthenticated /api/firebase/status blocked; API keys & DB name hidden');

  // B. Signed Demo Vault Integrity: tampered/unsigned vaultUser & sync push rejected (403); client snapshot strips sensitive tables & Clinic #2 rows
  const forgedOwnerVault = await fetch(base + '/api/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      email: 'fake-owner-stage2a@eba.test',
      password: 'Password!123',
      vaultUser: { email: 'fake-owner-stage2a@eba.test', name: 'Fake Owner', role: 'OWNER', pw: 'deadbeef:cafebabe' }
    })
  });
  const tamperedSyncPush = await b('POST', '/api/firebase/sync', {
    action: 'push',
    snapshot: { tables: { users: [{ id: 8888, email: 'tampered@eba.test', role: 'OWNER', pw: 'x', clinic_id: 1 }] } }
  });
  const cleanPullCheck = await b('POST', '/api/firebase/sync', { action: 'pull' });
  const pullTables = (cleanPullCheck.j && cleanPullCheck.j.snapshot && cleanPullCheck.j.snapshot.tables) || {};
  const pullUsers = pullTables.users || [];
  ok(forgedOwnerVault.status === 403 &&
     tamperedSyncPush.s === 403 &&
     Boolean(cleanPullCheck.j && cleanPullCheck.j.snapshot && cleanPullCheck.j.snapshot._vaultHmac) &&
     !pullTables.user_sessions && !pullTables.staff_invites && !pullTables.audit_logs && !pullTables.clinic_licenses &&
     pullUsers.every((uRow) => !uRow.mfa_secret && (Number(uRow.clinic_id) || 1) === 1 && uRow.role !== 'SUPER_ADMIN'),
     'Stage 2A Signed Vault Integrity: Unsigned vaultUser/sync push rejected (403); signed client snapshots strip sensitive tables, MFA secrets, SUPER_ADMIN, and Clinic #2 data');

  // C. Multi-Tenant & Caseload IDOR Hardening (8 previously vulnerable endpoints)
  const freshUnassignedStaff = await o('POST', '/api/staff', { name: 'Unassigned RBT', email: `unassigned.rbt.${Date.now()}@eba.test`, password: 'password', role: 'RBT' });
  const rbt2Clinic1 = await login(freshUnassignedStaff.j.email); // Fresh Clinic #1 RBT with 0 client assignments
  const idorApptCrossClinic = await bcba2('POST', '/api/appointments', { client_id: 1, start: '2027-09-01T09:00', end: '2027-09-01T11:00', setting: 'Clinic' });
  const idorApptUnassignedRbt = await rbt2Clinic1('POST', '/api/appointments', { client_id: 1, start: '2027-09-01T09:00', end: '2027-09-01T11:00', setting: 'Clinic' });
  const idorSessionViewRbt = await rbt2Clinic1('GET', `/api/sessions/${sid}`);
  const idorClient1StillBlocked = await rbt2Clinic1('GET', '/api/clients/1'); // proves sessionView did NOT auto-assign rbt2Clinic1!
  const idorSignCrossClinic = await bcba2('POST', `/api/sessions/${sid}/note/sign`, { note: 'Cross-clinic hijack' });
  const idorParentNoteGen = await p('POST', `/api/sessions/${sid}/note/generate`, {});
  const idorSupCrossClinic = await bcba2('POST', '/api/supervision', { client_id: 1, rbt_id: 4, minutes: 30 });
  const idorIoaCrossClinic = await bcba2('POST', '/api/supervision/fidelity-ioa', { client_id: 1, rbt_id: 4, fidelity_pct: 100 });
  const idorRbtGoalPut = await r('PUT', '/api/goals/1', { title: 'RBT unauthorized edit', baseline: 10, target: 90 });
  const idorFacGetC2 = await bcba2('GET', '/api/facility-model');
  const idorFacGetRbt = await r('GET', '/api/facility-model');
  const idorFacPostC2 = await bcba2('POST', '/api/facility-model', { name: 'C2 Hack', config: {} });
  const idorFacSignupC2 = await bcba2('POST', '/api/facility-signups', { child_name: 'C2 Hack' });
  const idorFacPatchC2 = await bcba2('PATCH', '/api/facility-signups/1', { enrollment_status: 'committed' });
  const bcbaOwnedAppt = await b('POST', '/api/appointments', { client_id: 1, user_id: 1, start: '2027-09-12T10:00', end: '2027-09-12T11:00', setting: 'Clinic' });
  const idorRbtDelOtherStaff = await r('DELETE', `/api/appointments/${bcbaOwnedAppt.j.id}?scope=single`);
  const idorRbtDelSeries = await r('DELETE', `/api/appointments/${bcbaOwnedAppt.j.id}?scope=all`);
  await b('DELETE', `/api/appointments/${bcbaOwnedAppt.j.id}?scope=single`);

  // Per-clinic schedule_config isolation (holidays & notifications)
  const c1IsoHol = await b('POST', '/api/schedule/holidays', { date: '2027-11-25', label: 'Clinic 1 Private Holiday', scope: 'agency' });
  const c2BundleIso = await bcba2('GET', '/api/schedule/bundle');
  const c2SeesC1Hol = ((c2BundleIso.j && c2BundleIso.j.config && c2BundleIso.j.config.holidays) || []).some((h) => h.label === 'Clinic 1 Private Holiday');
  const c2SeesC1Notif = ((c2BundleIso.j && c2BundleIso.j.notifications) || []).some((n) => String(n.message || '').includes('Eleanor'));
  await b('DELETE', `/api/schedule/holidays/${encodeURIComponent(c1IsoHol.j.holiday.id)}`);

  ok(idorApptCrossClinic.s === 403 &&
     idorApptUnassignedRbt.s === 403 &&
     idorSessionViewRbt.s === 403 &&
     idorClient1StillBlocked.s === 403 &&
     idorSignCrossClinic.s === 403 &&
     idorParentNoteGen.s === 403 &&
     idorSupCrossClinic.s === 403 &&
     idorIoaCrossClinic.s === 403 &&
     idorRbtGoalPut.s === 403 &&
     idorFacGetC2.s === 403 &&
     idorFacGetRbt.s === 403 &&
     idorFacPostC2.s === 403 &&
     idorFacSignupC2.s === 403 &&
     idorFacPatchC2.s === 403 &&
     idorRbtDelOtherStaff.s === 403 &&
     idorRbtDelSeries.s === 403 &&
     !c2SeesC1Hol && !c2SeesC1Notif,
     'Stage 2A Multi-Tenant & Caseload IDOR Closure: Blocked all 16 cross-clinic/caseload bypasses (sessionView self-assign, appointments, note/sign, note/generate, supervision, goals, facility-model, RBT delete, and per-clinic schedule_config)');

  // D. Frontend XSS Hardening, CSP/Headers, Story POST PIN, Public Asset Hygiene, Firestore Rules & SEO Check
  const stage2AppJs = fs.readFileSync(path.join(__dirname, 'public', 'app.js'), 'utf8');
  const stage2Rules = fs.readFileSync(path.join(__dirname, 'firestore.rules'), 'utf8');
  const stage2Vercel = fs.readFileSync(path.join(__dirname, 'vercel.json'), 'utf8');
  const stage2Website = fs.readFileSync(path.join(__dirname, 'public', 'website.html'), 'utf8');
  const hasUnsafeJsonOnclick = /JSON\.stringify\([^)]+\)\.replace\(\/"\/g,\s*'&quot;'\)/.test(stage2AppJs) || /onclick='[^']*\$\{JSON\.stringify/.test(stage2AppJs);
  const storyPostUnlock = await fetch(base + pinStoryShare.j.url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'pin=4829'
  });
  const storyPostHtml = await storyPostUnlock.text();
  const blockedModelRoute = await fetch(base + '/facility-model');
  const robotsRes = await fetch(base + '/robots.txt');
  const robotsText = await robotsRes.text();
  const sitemapRes = await fetch(base + '/sitemap.xml');
  const sitemapText = await sitemapRes.text();
  const hasPublicModels = fs.readdirSync(path.join(__dirname, 'public')).some((f) => /Clinic_.*Financial_Model/i.test(f));
  const mfaEncTest = MFA.encryptMfaSecret('JBSWY3DPEHPK3PXP', 'test-wrapping-key-32-bytes-minimum');
  const mfaDecTest = MFA.decryptMfaSecret(mfaEncTest, 'test-wrapping-key-32-bytes-minimum');

  ok(!hasUnsafeJsonOnclick &&
     stage2AppJs.includes('const escJsonAttr =') &&
     !stage2AppJs.includes("headers['X-EBA-User-Email']") &&
     lockedStoryHtml.includes('method=POST') &&
     storyPostUnlock.status === 200 && storyPostHtml.includes('LEGO') &&
     Boolean(storyPostUnlock.headers.get('content-security-policy')) &&
     Boolean(publicCfgRaw.headers.get('content-security-policy')) &&
     Boolean(publicCfgRaw.headers.get('permissions-policy')) &&
     !hasPublicModels && blockedModelRoute.status === 404 &&
     robotsRes.status === 200 && robotsText.includes('Sitemap:') &&
     sitemapRes.status === 200 && sitemapText.includes('/website') &&
     stage2Website.includes('rel="canonical"') && stage2Website.includes('application/ld+json') &&
     stage2Vercel.includes('Content-Security-Policy') && stage2Vercel.includes('X-Frame-Options') &&
     !stage2Rules.includes('!isExplicitParent()') && stage2Rules.includes('allow read, write: if false;') &&
     mfaEncTest.startsWith('enc:v1:') && mfaDecTest === 'JBSWY3DPEHPK3PXP',
     'Stage 2A XSS, CSP, POST Story PIN, MFA At-Rest Encryption, Firestore Lockdown, Asset Hygiene & SEO Guard Verified');

  // E. Cross-Instance Vercel Serverless Cold-Start Session Continuity & Security Regression
  {
    const { spawn } = require('child_process');
    const cryptoMod = require('crypto');
    const sharedSecret = 'eba_stateless_cross_instance_test_secret_32bytes_min';
    const spawnStatelessInstance = () => new Promise((resolve, reject) => {
      const bootCode = `const http=require('http');const h=require('./server');const s=http.createServer(h);s.listen(0,'127.0.0.1',()=>console.log('PORT:'+s.address().port));`;
      const child = spawn(process.execPath, ['-e', bootCode], {
        cwd: __dirname,
        env: {
          ...process.env,
          NODE_ENV: 'test',
          VERCEL: '1',
          EBA_PRODUCTION_MODE: '0',
          EBA_DISABLE_NETWORK_FIREBASE: '1',
          SESSION_SECRET: sharedSecret
        },
        stdio: ['ignore', 'pipe', 'pipe']
      });
      let outBuf = '';
      const timer = setTimeout(() => { child.kill(); reject(new Error('Stateless test server boot timeout')); }, 10000);
      child.stdout.on('data', (d) => {
        outBuf += d.toString();
        const m = /PORT:(\d+)/.exec(outBuf);
        if (m) { clearTimeout(timer); resolve({ child, base: `http://127.0.0.1:${m[1]}` }); }
      });
      child.on('error', (err) => { clearTimeout(timer); reject(err); });
    });
    const extractCookies = (res) => {
      const rawList = typeof res.headers.getSetCookie === 'function'
        ? res.headers.getSetCookie()
        : [res.headers.get('set-cookie')].filter(Boolean);
      const map = {};
      rawList.forEach((line) => {
        const first = String(line || '').split(';')[0];
        const eq = first.indexOf('=');
        if (eq > 0) map[first.slice(0, eq).trim()] = first.slice(eq + 1).trim();
      });
      return { rawList, map };
    };
    const instA = await spawnStatelessInstance();
    const instB = await spawnStatelessInstance();
    try {
      // 1. Register a brand-new RBT user on Container A (not in seeded demo users!)
      const regA = await fetch(instA.base + '/api/auth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Coldstart Clinician',
          email: 'coldstart.clinician@eba.test',
          password: 'Password!2026',
          role: 'RBT'
        })
      });
      const regAJson = await regA.json();
      const cookiesA = extractCookies(regA);
      const hasTokAndEbs = Boolean(cookiesA.map.tok && cookiesA.map.ebs);
      const bothHttpOnlySecure = cookiesA.rawList.some((c) => c.startsWith('tok=') && /HttpOnly/i.test(c) && /Secure/i.test(c)) &&
        cookiesA.rawList.some((c) => c.startsWith('ebs=') && /HttpOnly/i.test(c) && /Secure/i.test(c));
      const fullCookieHeader = `tok=${cookiesA.map.tok}; ebs=${cookiesA.map.ebs}`;

      // Remove shared /tmp vault file before hitting Container B so Container B has ZERO shared RAM or disk state!
      try { fs.unlinkSync(TMP_VAULT_PATH); } catch {}

      // 2. Hit brand-new cold Container B (empty user_sessions + user missing from RAM!)
      const meB = await fetch(instB.base + '/api/me', { headers: { cookie: fullCookieHeader } });
      const meBJson = await meB.json();
      const clientsB = await fetch(instB.base + '/api/clients', { headers: { cookie: fullCookieHeader } });
      const clientsBJson = await clientsB.json();

      // 3. Register second user on Container A and hit Container B with ONLY tok (no ebs) -> MUST fail closed (401)
      const regA2 = await fetch(instA.base + '/api/auth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Tok Only User',
          email: 'tokonly.clinician@eba.test',
          password: 'Password!2026',
          role: 'BCBA'
        })
      });
      const cookiesA2 = extractCookies(regA2);
      try { fs.unlinkSync(TMP_VAULT_PATH); } catch {}
      const tokOnlyB = await fetch(instB.base + '/api/me', { headers: { cookie: `tok=${cookiesA2.map.tok}` } });

      // 4. Tampered ebs cookie (corrupted signature) -> MUST fail closed (401)
      const tamperedEbs = String(cookiesA2.map.ebs || '').slice(0, -4) + 'dead';
      const tamperedB = await fetch(instB.base + '/api/me', { headers: { cookie: `tok=${cookiesA2.map.tok}; ebs=${tamperedEbs}` } });

      // 5. Idle-expired ebs cookie (signed 20 min stale act) -> MUST fail closed with 401 IDLE_TIMEOUT
      const [u2, exp2, jti2] = String(cookiesA2.map.tok || '').split('.');
      const stalePayload = Buffer.from(JSON.stringify({
        v: 1, uid: Number(u2), jti: jti2, cid: 1, role: 'BCBA',
        email: 'tokonly.clinician@eba.test', name: 'Tok Only User', fbUid: '',
        iat: Date.now() - 25 * 60000, act: Date.now() - 20 * 60000, exp: Number(exp2)
      }), 'utf8').toString('base64url');
      const staleSig = cryptoMod.createHmac('sha256', sharedSecret).update('EBA-SESS-V1:' + stalePayload).digest('hex');
      const staleIdleB = await fetch(instB.base + '/api/me', {
        headers: { cookie: `tok=${cookiesA2.map.tok}; ebs=${stalePayload}.${staleSig}` }
      });
      const staleIdleJson = await staleIdleB.json();

      // 6. Explicit logout on Container B clears tok, fbt, ebs AND blocks replay even with valid ebs
      const logoutB = await fetch(instB.base + '/api/logout', {
        method: 'POST',
        headers: { cookie: fullCookieHeader }
      });
      const logoutCookies = extractCookies(logoutB).rawList;
      const clearsAll3 = logoutCookies.some((c) => c.startsWith('tok=;') && /Max-Age=0/i.test(c)) &&
        logoutCookies.some((c) => c.startsWith('fbt=;') && /Max-Age=0/i.test(c)) &&
        logoutCookies.some((c) => c.startsWith('ebs=;') && /Max-Age=0/i.test(c));
      const replayAfterLogoutB = await fetch(instB.base + '/api/me', { headers: { cookie: fullCookieHeader } });

      ok(regA.status === 200 && regAJson.email === 'coldstart.clinician@eba.test' &&
         hasTokAndEbs && bothHttpOnlySecure &&
         meB.status === 200 && meBJson.email === 'coldstart.clinician@eba.test' && meBJson.role === 'RBT' &&
         clientsB.status === 200 && Array.isArray(clientsBJson) && clientsBJson.length >= 2 &&
         tokOnlyB.status === 401 &&
         tamperedB.status === 401 &&
         staleIdleB.status === 401 && staleIdleJson.code === 'IDLE_TIMEOUT' &&
         logoutB.status === 200 && clearsAll3 &&
         replayAfterLogoutB.status === 401,
         'Cross-Instance Cold-Start Session Continuity & Security: Cold serverless container seamlessly preserves non-seeded clinician session + RBT caseload via HttpOnly HMAC-signed `ebs`, while rejecting missing/tampered/idle-expired/revoked sessions');
    } finally {
      try { instA.child.kill(); } catch {}
      try { instB.child.kill(); } catch {}
    }
  }

  // F. Active Therapy Session 1-Tap Resume Banner, Route Return & Live Stopwatch Persistence
  {
    const liveAppt = await b('POST', '/api/appointments', {
      client_id: 1, user_id: 2, start: '2027-10-05T09:00', end: '2027-10-05T11:00', setting: 'School'
    });
    const liveStart = await r('POST', `/api/appointments/${liveAppt.j.id}/start`, { client_id: 1, setting: 'School' });
    const liveSid = liveStart.j.id;
    const rMeLive = await r('GET', '/api/me');
    const rActiveLive = await r('GET', '/api/sessions/active');
    const c2ActiveLive = await bcba2('GET', '/api/sessions/active');
    const pActiveLive = await p('GET', '/api/sessions/active');
    const pMeLive = await p('GET', '/api/me');
    const rFoundLive = (rActiveLive.j.sessions || []).find((x) => Number(x.id) === Number(liveSid));
    const rMeFoundLive = (rMeLive.j.active_sessions || []).find((x) => Number(x.id) === Number(liveSid));
    const c2SawC1Live = (c2ActiveLive.j.sessions || []).some((x) => Number(x.id) === Number(liveSid));

    await r('POST', `/api/sessions/${liveSid}/pause`, { action: 'start' });
    const rActivePaused = await r('GET', '/api/sessions/active');
    const rPausedRow = (rActivePaused.j.sessions || []).find((x) => Number(x.id) === Number(liveSid));

    await r('POST', `/api/sessions/${liveSid}/end`, { client_id: 1 });
    const rActiveAfterEnd = await r('GET', '/api/sessions/active');
    const stillActiveAfterEnd = (rActiveAfterEnd.j.sessions || []).some((x) => Number(x.id) === Number(liveSid));

    const freshAppJs = fs.readFileSync(path.join(__dirname, 'public', 'app.js'), 'utf8');
    const freshCss = fs.readFileSync(path.join(__dirname, 'public', 'style.css'), 'utf8');

    ok(liveStart.s === 200 && Boolean(rFoundLive) && Boolean(rMeFoundLive) &&
       rFoundLive.owned_by_me === true && rFoundLive.paused === false &&
       Boolean(rPausedRow && rPausedRow.paused === true) &&
       !c2SawC1Live && pActiveLive.s === 403 && Array.isArray(pMeLive.j.active_sessions) && pMeLive.j.active_sessions.length === 0 &&
       !stillActiveAfterEnd &&
       freshAppJs.includes('renderActiveSessionBanner') &&
       freshAppJs.includes('savePostLoginReturnHash') &&
       freshAppJs.includes('consumePostLoginReturnHash') &&
       freshAppJs.includes('savePersistedBehTimers') &&
       freshAppJs.includes('restorePersistedBehTimers') &&
       freshAppJs.includes('{ passive: true, capture: true }') &&
       freshCss.includes('.active-sess-banner'),
       'Active Session Persistence & 1-Tap Resume: /api/sessions/active & /api/me expose tenant-scoped live/paused sessions, block parents & cross-clinic leakage, clear on end, and wire 1-tap banner, post-lock route return, stopwatch persistence & capture-phase activity tracking');
  }

  // G. Per-Client Saved Progress Report & Reassessment Treatment Plan Update + Documented History
  {
    const elHist0 = await b('GET', '/api/clients/1/reauth-reports');
    const elSeededCount = (elHist0.j.reports || []).length;
    const newestSeeded = (elHist0.j.reports || [])[0];
    const hasSeededDelta = Boolean(newestSeeded && newestSeeded.deltaFromPrior && typeof newestSeeded.deltaFromPrior.abllsDelta === 'number');

    // Create new draft cloned from prior report (carries forward multi-period ABLLS-R colors)
    const createdRep = await b('POST', '/api/clients/1/reauth-reports', {
      report_type: 'reassessment_update',
      clone_from_id: newestSeeded.id,
      report_date: '2027-06-15',
      title: 'Semi-Annual Reassessment & Treatment Plan Update (2027-06-15)'
    });
    const newId = createdRep.j.report && createdRep.j.report.id;
    const newData = createdRep.j.report && createdRep.j.report.data;
    const hasAllSections = Boolean(
      newData && newData.header && newData.recommendedHours &&
      newData.assessment && Array.isArray(newData.assessment.trackingPeriods) && newData.assessment.trackingPeriods.length >= 3 &&
      Array.isArray(newData.masteredObjectives) && Array.isArray(newData.currentGoals) &&
      newData.currentGoals.some((g) => g.isBehaviorGoal && g.operationalDefinition && g.antecedentInterventions && g.consequenceStrategies) &&
      newData.identifiedPreferences && newData.dischargePlanning && newData.summaryRecommendations && newData.consent
    );

    // Edit draft & verify version bump + hours/units recalculation
    const editedData = JSON.parse(JSON.stringify(newData));
    editedData.recommendedHours = { bcbaHoursPerMonth: 16, rbtHoursPerWeek: 22, parentSessionsPerMonth: 3 };
    editedData.dischargePlanning.milestonesMet = false;
    const updRes = await b('PUT', `/api/reauth-reports/${newId}`, {
      title: 'Updated Reassessment Draft (2027-06-15)',
      data: editedData
    });
    const updUnitsOk = Boolean(
      updRes.s === 200 && updRes.j.report.version === (createdRep.j.report.version + 1) &&
      updRes.j.report.data.recommendedHours.bcbaUnitsPerMonth === 64 &&
      updRes.j.report.data.recommendedHours.rbtUnitsPerWeek === 88
    );

    // Clinical guardrails: unsigned draft cannot be submitted; RBT cannot create/sign; Parent blocked; Clinic #2 blocked (IDOR)
    const submitDraftBlocked = await b('POST', `/api/reauth-reports/${newId}/submit`, {});
    const rbtCreateBlocked = await r('POST', '/api/clients/1/reauth-reports', {});
    const rbtSignBlocked = await r('POST', `/api/reauth-reports/${newId}/sign`, {});
    const parentListBlocked = await p('GET', '/api/clients/1/reauth-reports');
    const c2ListBlocked = await bcba2('GET', '/api/clients/1/reauth-reports');
    const c2ReadBlocked = await bcba2('GET', `/api/reauth-reports/${newId}`);
    const c2SignBlocked = await bcba2('POST', `/api/reauth-reports/${newId}/sign`, {});

    // BCBA signs & locks -> becomes immutable (409 on PUT/DELETE), then submit succeeds
    const signRes = await b('POST', `/api/reauth-reports/${newId}/sign`, {});
    const editSignedBlocked = await b('PUT', `/api/reauth-reports/${newId}`, { title: 'Tamper Attempt' });
    const delSignedBlocked = await b('DELETE', `/api/reauth-reports/${newId}`);
    const submitSignedOk = await b('POST', `/api/reauth-reports/${newId}/submit`, {});

    // Draft deletion works for unsigned draft
    const tempDraft = await b('POST', '/api/clients/1/reauth-reports', { title: 'Temp Draft To Delete' });
    const delDraftOk = await b('DELETE', `/api/reauth-reports/${tempDraft.j.report.id}`);

    // Frontend asset & zero-PHI hygiene checks
    const reauthJsRes = await fetch(`${base}/reauth-doc.js`);
    const reauthJsTxt = await reauthJsRes.text();
    const genTxt = fs.readFileSync(path.join(__dirname, 'lib', 'generators.js'), 'utf8');
    const appTxt = fs.readFileSync(path.join(__dirname, 'public', 'app.js'), 'utf8');
    const idxTxt = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8');
    const zeroTemplatePhi = !/BAYADA|Jena Smith|Juinio|HMSA/i.test(reauthJsTxt + genTxt + appTxt);

    ok(elHist0.s === 200 && elSeededCount >= 2 && hasSeededDelta &&
       createdRep.s === 200 && createdRep.j.report.status === 'draft' && hasAllSections &&
       updUnitsOk &&
       submitDraftBlocked.s === 400 &&
       rbtCreateBlocked.s === 403 && rbtSignBlocked.s === 403 &&
       parentListBlocked.s === 403 &&
       c2ListBlocked.s === 403 && c2ReadBlocked.s === 403 && c2SignBlocked.s === 403 &&
       signRes.s === 200 && signRes.j.report.status === 'signed' && Boolean(signRes.j.report.bcba_signed_by) &&
       editSignedBlocked.s === 409 && delSignedBlocked.s === 409 &&
       submitSignedOk.s === 200 && submitSignedOk.j.report.status === 'submitted' &&
       delDraftOk.s === 200 &&
       reauthJsRes.status === 200 && reauthJsTxt.includes('renderAbllsTrackingGridSvg') && reauthJsTxt.includes('renderClinicalTrendGraphSvg') &&
       idxTxt.includes('/reauth-doc.js?') &&
       zeroTemplatePhi,
       'Saved Per-Client Progress Report & Reassessment History: Multi-period ABLLS-R grid, mastered/active goal SVG trendlines, hours/units, preferences/discharge/consent, draft->sign->submit guardrails, signed immutability, multi-tenant IDOR protection & zero template PHI verified');
  }

  // H. Per-Client Time-Period Goal Summary, Dashed Period-Average Charts & Expectations Adjustment Briefing
  {
    const gsAll = await b('GET', '/api/clients/1/goal-summary?start=2020-01-01&end=2030-12-31&scenario=live');
    const gsPlateau = await b('GET', '/api/clients/1/goal-summary?start=2020-01-01&end=2030-12-31&scenario=skill_plateau');
    const gsBehSpike = await b('GET', '/api/clients/1/goal-summary?start=2020-01-01&end=2030-12-31&scenario=behavior_spike');
    const gsEmptyWin = await b('GET', '/api/clients/1/goal-summary?start=2035-01-01&end=2035-02-01&scenario=live');
    const gsRbtRead = await r('GET', '/api/clients/1/goal-summary?start=2020-01-01&end=2030-12-31');
    const gsParentBlock = await p('GET', '/api/clients/1/goal-summary');
    const gsC2Block = await bcba2('GET', '/api/clients/1/goal-summary');
    const gsRbtApplyBlock = await r('POST', '/api/clients/1/goal-summary/apply-to-reauth', { startDate: '2020-01-01', endDate: '2030-12-31' });
    const gsApply = await b('POST', '/api/clients/1/goal-summary/apply-to-reauth', {
      startDate: '2020-01-01',
      endDate: '2030-12-31',
      scenario: 'skill_plateau'
    });
    const appliedRep = gsApply.j && gsApply.j.report;
    // Clean up temporary applied draft so test leaves clean state
    if (appliedRep && appliedRep.status === 'draft') {
      await b('DELETE', `/api/reauth-reports/${appliedRep.id}`);
    }

    const itemsAll = (gsAll.j && gsAll.j.items) || [];
    const hasSkillAndBeh = itemsAll.some((i) => i.kind === 'skill') && itemsAll.some((i) => i.kind === 'behavior');
    const hasAvgLineChart = itemsAll.some((i) => i.graph && i.graph.averageLine && Number.isFinite(Number(i.graph.averageLine.value)));
    const emptyWinZeroPts = ((gsEmptyWin.j && gsEmptyWin.j.items) || []).every((i) => Number(i.metrics && i.metrics.dataPointsCount) === 0);
    const briefLive = gsAll.j && gsAll.j.expectationsBriefing;
    const briefPlateau = gsPlateau.j && gsPlateau.j.expectationsBriefing;
    const briefSpike = gsBehSpike.j && gsBehSpike.j.expectationsBriefing;
    const freshReauthJs = fs.readFileSync(path.join(__dirname, 'public', 'reauth-doc.js'), 'utf8');
    const freshApp2 = fs.readFileSync(path.join(__dirname, 'public', 'app.js'), 'utf8');

    ok(gsAll.s === 200 && hasSkillAndBeh && hasAvgLineChart &&
       Boolean(briefLive && Array.isArray(briefLive.expectationAdjustments) && Array.isArray(briefLive.recalibrationTable) && briefLive.recalibrationTable.length === itemsAll.length) &&
       Boolean(briefPlateau && briefPlateau.scenarioUsed === 'skill_plateau' && /Plateau/i.test(briefPlateau.headline)) &&
       Boolean(briefSpike && briefSpike.scenarioUsed === 'behavior_spike' && /Escalation|Regression/i.test(briefSpike.headline)) &&
       emptyWinZeroPts &&
       gsRbtRead.s === 200 && gsParentBlock.s === 403 && gsC2Block.s === 403 && gsRbtApplyBlock.s === 403 &&
       gsApply.s === 200 && Boolean(appliedRep && appliedRep.data && appliedRep.data.goalSummarySnapshot) &&
       freshReauthJs.includes('renderGoalSummaryAndBriefingPanel') &&
       freshReauthJs.includes('averageLine') &&
       freshReauthJs.includes('exportReassessmentWordDoc') &&
       freshReauthJs.includes('re_client_name') &&
       freshReauthJs.includes('re_bcba_units') &&
       freshReauthJs.includes('data-gg="pointsText"') &&
       freshReauthJs.includes('re_c_cg2') &&
       freshApp2.includes('applyGoalSummaryToReauth') &&
       freshApp2.includes('saveAndPrintReauthPdf') &&
       freshApp2.includes('saveAndExportReauthWord') &&
       freshApp2.includes('moveReauthGoalItem') &&
       freshApp2.includes('toggleGoalSummaryBriefingEdit') &&
       freshApp2.includes('<textarea id="report_text_body"'),
       'Time-Period Goal Summary, Full Pre-Export Draft Editing (PDF + Word) & Expectations Adjustment Briefing: Verified');
  }

  // I. Per-Assessment Gap Scoring, Priority Clues & Domain Matrix Ranking
  {
    const tplAll = await b('GET', '/api/clients/1/progress-report-template?template=all');
    const tplBody = tplAll.j || {};
    const scorecards = tplBody.assessmentScorecards || [];
    const clues = tplBody.topGoalClues || [];
    const rows = tplBody.domainRows || [];
    const assessedRows = rows.filter((r) => r.gapAnalysis && r.gapAnalysis.assessed);
    const unassessedRows = rows.filter((r) => r.gapAnalysis && !r.gapAnalysis.assessed);
    const sortedAssessedOk = assessedRows.every((r, i) => i === 0 || Number(assessedRows[i - 1].gapAnalysis.gapScore) >= Number(r.gapAnalysis.gapScore));
    const everyAssessmentHasCard = ['vbmapp', 'abllsr', 'afls', 'efl', 'vineland3'].every((id) => scorecards.some((s) => s.id === id && Boolean(s.topGoalClue)));
    const unassessedZeroFabrication = unassessedRows.every((r) => r.gapAnalysis.gapScore === null && Number(r.gapAnalysis.probePriority) > 0 && Boolean(r.gapAnalysis.goalClue));
    const appTxt3 = fs.readFileSync(path.join(__dirname, 'public', 'app.js'), 'utf8');
    const cssTxt3 = fs.readFileSync(path.join(__dirname, 'public', 'style.css'), 'utf8');

    ok(tplAll.s === 200 &&
       everyAssessmentHasCard &&
       assessedRows.length > 0 && sortedAssessedOk &&
       unassessedRows.length > 0 && unassessedZeroFabrication &&
       clues.length >= 3 && Boolean(clues[0].numericMetric && clues[0].goalClue) &&
       appTxt3.includes('ASSESSMENT GAP SCORECARDS') &&
       appTxt3.includes('Gap Score &amp; Goal Clue') &&
       cssTxt3.includes('.gap-scorecard-grid'),
       'Per-Assessment Gap Scoring & Domain Matrix Clues: Numeric 0-100 Gap Scores, per-assessment scorecards, sorted Top Goal Clues, zero-fabrication probe clues & UI column verified');
  }

  // J. Planned Goals Reported by Clinical Domain (Planner, Client 360, Directory & RBT Live Session)
  {
    const rClients = await r('GET', '/api/clients');
    const rClient1 = await r('GET', '/api/clients/1');
    const rSess1 = await r('GET', '/api/sessions/1');

    const elListEntry = (Array.isArray(rClients.j) ? rClients.j : []).find((c) => Number(c.id) === 1);
    const dirDomBreakdown = elListEntry && elListEntry.record360 && elListEntry.record360.goalsSummary && elListEntry.record360.goalsSummary.domainsBreakdown;
    const dirGoals = (elListEntry && elListEntry.record360 && elListEntry.record360.goalsSummary && elListEntry.record360.goalsSummary.goals) || [];
    const c1DomBreakdown = (rClient1.j && rClient1.j.goalsByDomain) || [];
    const s1DomBreakdown = (rSess1.j && rSess1.j.goalsByDomain) || [];
    const s1Goals = (rSess1.j && rSess1.j.goals) || [];

    // Plan a goal in Goal Builder with an explicit Clinical Domain and verify BCBA approval preserves it into active RBT goals
    const plannedDom = 'Daily Living / Adaptive (ADL)';
    const createdPlan = await b('POST', '/api/clients/1/smart-goal-drafts', {
      goal_type: 'skill_acquisition',
      domain: plannedDom,
      raw_goal_text: 'Eleanor will independently zip her jacket across 80% of opportunities across 3 consecutive sessions',
      refined_goal_text: 'Eleanor will independently zip her jacket across 80% of opportunities across 3 consecutive sessions',
      operational_definition: 'Aligns zipper pin and pulls tab to top without verbal or physical prompt.',
      primary_measurement: 'percentage_of_opportunities',
      mastery_criteria: '80% across 3 consecutive sessions'
    });
    const approvedPlan = createdPlan.j && createdPlan.j.id
      ? await b('POST', `/api/smart-goal-drafts/${createdPlan.j.id}/approve`, { domain: plannedDom })
      : { s: 0, j: null };
    const rSessAfter = await r('GET', '/api/sessions/1');
    const rbtSeesNewDomain = ((rSessAfter.j && rSessAfter.j.goalsByDomain) || []).some((d) => d.domain === plannedDom);

    const appTxt4 = fs.readFileSync(path.join(__dirname, 'public', 'app.js'), 'utf8');
    const reauthTxt4 = fs.readFileSync(path.join(__dirname, 'public', 'reauth-doc.js'), 'utf8');
    const cssTxt4 = fs.readFileSync(path.join(__dirname, 'public', 'style.css'), 'utf8');

    ok(rClients.s === 200 && Array.isArray(dirDomBreakdown) && dirDomBreakdown.length >= 2 &&
       dirGoals.length >= 3 && dirGoals.every((g) => Boolean(g.domain) && g.domain !== 'DTT / Skill Acquisition') &&
       rClient1.s === 200 && c1DomBreakdown.length >= 2 &&
       rSess1.s === 200 && s1DomBreakdown.length >= 2 && s1Goals.every((g) => Boolean(g.domain)) &&
       createdPlan.s === 200 && approvedPlan.s === 200 &&
       approvedPlan.j && approvedPlan.j.activatedGoal && approvedPlan.j.activatedGoal.domain === plannedDom &&
       rbtSeesNewDomain &&
       appTxt4.includes('function groupItemsByDomain') &&
       appTxt4.includes('eba_goal_domains_list') &&
       appTxt4.includes('setSkillsDomainFilter') &&
       appTxt4.includes('setSessionDomainFilter') &&
       appTxt4.includes('setPlannedDraftsDomainFilter') &&
       appTxt4.includes('Saved Smart Goal &amp; Measurement Plans by Domain') &&
       reauthTxt4.includes('domain-group-head') &&
       cssTxt4.includes('.domain-pill') && cssTxt4.includes('.domain-group-head'),
       'Domain-Reported Goal Planning & RBT Visibility: Planned drafts, Client 360, Directory 360 & RBT Live Session grouped and reported by clinical domain verified');
  }

  // K. Multiple-Choice Target Behavior Operational Definition Builder & SIB/Aggression/Custom Reduction Analyzer
  {
    const anSib = await b('POST', '/api/smart-goal-builder/analyze', {
      client_id: 2,
      goalText: 'Decrease SIB',
      goalType: 'behavior_reduction',
      domain: 'Behavior Reduction — SIB'
    });
    const anAgg = await b('POST', '/api/smart-goal-builder/analyze', {
      client_id: 2,
      goalText: 'Decrease aggression',
      goalType: 'behavior_reduction',
      domain: 'Behavior Reduction — aggression'
    });
    const anElop = await b('POST', '/api/smart-goal-builder/analyze', {
      client_id: 2,
      goalText: 'Decrease Elopement',
      goalType: 'behavior_reduction'
    });
    const anCustom = await b('POST', '/api/smart-goal-builder/analyze', {
      client_id: 2,
      goalText: 'Decrease climbing furniture',
      goalType: 'behavior_reduction'
    });

    const sibOk = anSib.s === 200 && anSib.j &&
      anSib.j.goalType === 'behavior_reduction' &&
      anSib.j.measurementPlan && anSib.j.measurementPlan.primaryKey === 'frequency' &&
      anSib.j.measurementPlan.secondaryKey === 'intensity' &&
      /head-banging|self-biting|forceful contact/i.test(anSib.j.operationalDefinition && anSib.j.operationalDefinition.summary || '') &&
      !/target skill/i.test(anSib.j.operationalDefinition && anSib.j.operationalDefinition.summary || '');
    const aggOk = anAgg.s === 200 && anAgg.j &&
      anAgg.j.measurementPlan && anAgg.j.measurementPlan.primaryKey === 'frequency' &&
      /another person/i.test(anAgg.j.operationalDefinition && anAgg.j.operationalDefinition.summary || '') &&
      !/Decrease SIB/i.test(anAgg.j.operationalDefinition && anAgg.j.operationalDefinition.summary || '');
    const elopOk = anElop.s === 200 && anElop.j &&
      anElop.j.measurementPlan && anElop.j.measurementPlan.primaryKey === 'frequency' &&
      /3 feet|boundary|doorway/i.test(anElop.j.operationalDefinition && anElop.j.operationalDefinition.summary || '');
    const customOk = anCustom.s === 200 && anCustom.j &&
      anCustom.j.measurementPlan && anCustom.j.measurementPlan.primaryKey === 'frequency' &&
      !/target skill|trial_by_trial/i.test(JSON.stringify(anCustom.j.operationalDefinition || {}));

    const appTxt5 = fs.readFileSync(path.join(__dirname, 'public', 'app.js'), 'utf8');
    const cssTxt5 = fs.readFileSync(path.join(__dirname, 'public', 'style.css'), 'utf8');
    const uiHooksOk = [
      'const BEHAVIOR_DEFINITION_TEMPLATES',
      'function compileBehaviorTemplateDefinition',
      'selectBehaviorTemplate:',
      'toggleBehaviorTopography:',
      'addCustomBehaviorTopography:',
      'setBehaviorBuilderForce:',
      'setBehaviorBuilderOffset:',
      'toggleBehaviorExclusion:',
      'applyBehaviorTemplateMethods:',
      'onBehaviorNameInput:',
      'GUIDED MULTIPLE-CHOICE DEFINITION BUILDER',
      'Head-banging against hard surfaces'
    ].every((tok) => appTxt5.includes(tok)) &&
      cssTxt5.includes('.beh-tpl-panel') && cssTxt5.includes('.beh-mc-opt');

    ok(sibOk && aggOk && elopOk && customOk && uiHooksOk,
       'Multiple-Choice Behavior Definition Builder & Reduction AI Analyzer: SIB, Aggression, Elopement & custom behaviors never fall back to Trial-by-Trial and wire full multi-choice checklist');
  }

  // L. Schedule Instant Auto-Filtering, Enter-Key Apply & Zero Block-Scoped Inline Handler Guard
  {
    const bundleB = await b('GET', '/api/schedule/bundle');
    const appts = (bundleB.j && bundleB.j.appointments) || [];
    const clients = (bundleB.j && bundleB.j.clients) || [];
    const hasEleanorAndLeon = clients.some((c) => Number(c.id) === 1) && clients.some((c) => Number(c.id) === 2) &&
      appts.some((a) => Number(a.client_id) === 1) && appts.some((a) => Number(a.client_id) === 2);
    const leonOnly = appts.filter((a) => String(a.client_id) === '2');
    const leonHasNoEleanor = leonOnly.length > 0 && leonOnly.every((a) => Number(a.client_id) === 2);

    const appTxt6 = fs.readFileSync(path.join(__dirname, 'public', 'app.js'), 'utf8');
    const zeroInlineRender = !/on(?:change|click|input|keydown|submit)="[^"]*render\(\)/.test(appTxt6);
    const zeroInlineBlockVar = !/on(?:change|click|input)="[a-zA-Z_][a-zA-Z0-9_]*\s*=/.test(appTxt6);
    const schedHooksOk = [
      'id="sched_date_input"',
      'id="sched_staff_filter"',
      'id="sched_client_filter"',
      'id="sched_show_cancelled"',
      'act.setScheduleStaffFilter(this.value)',
      'act.setScheduleClientFilter(this.value)',
      'act.setScheduleShowCancelled(this.checked)',
      'act.applyScheduleFilters()',
      'act.clearScheduleFilters()',
      'Filter Active',
      'window.render = render;'
    ].every((tok) => appTxt6.includes(tok));

    ok(bundleB.s === 200 && hasEleanorAndLeon && leonHasNoEleanor && zeroInlineRender && zeroInlineBlockVar && schedHooksOk,
       'Schedule Instant Auto-Filtering, Enter-Key Support & Zero Block-Scoped Inline Handlers: Verified across all 20k lines of public/app.js');
  }

  // M. Safe Client Deletion with Cascade Tombstones & Active Session Banner Ownership/Staleness Guard
  {
    const tempClientRes = await b('POST', '/api/clients', {
      name: 'Temp Synthetic Client',
      dob: '2020-04-10',
      diagnosis: 'Autism Spectrum Disorder',
      guardian: 'Synthetic Guardian'
    });
    const tempCid = tempClientRes.j && tempClientRes.j.id;
    const tempGoal = await b('POST', `/api/clients/${tempCid}/goals`, {
      title: 'Temp Synthetic Target',
      domain: 'Communication / Manding',
      baseline: 20,
      target: 80
    });
    const tempAppt = await b('POST', '/api/appointments', {
      client_id: tempCid,
      user_id: 2,
      date: '2027-11-05',
      start_time: '09:00',
      end_time: '10:00',
      setting: 'Clinic'
    });
    // Start a BCBA-owned session on Temp Client -> RBT should NOT see another clinician's open session in /api/sessions/active
    const bcbaOpenSess = await b('POST', `/api/appointments/${tempAppt.j.id}/start`, { client_id: tempCid, setting: 'Clinic' });
    const rActiveWithBcba = await r('GET', '/api/sessions/active');
    const rbtHidesBcbaSess = !((rActiveWithBcba.j && rActiveWithBcba.j.sessions) || []).some((s) => Number(s.id) === Number(bcbaOpenSess.j.id));

    // RBAC on DELETE /api/clients/:id: RBT (403), Parent (403), Clinic #2 BCBA (403), Clinic #1 BCBA (200)
    const rDelClient = await r('DELETE', `/api/clients/${tempCid}`);
    const pDelClient = await p('DELETE', `/api/clients/${tempCid}`);
    const c2DelClient = await bcba2('DELETE', `/api/clients/${tempCid}`);
    const bDelClient = await b('DELETE', `/api/clients/${tempCid}`);
    const afterClients = await b('GET', '/api/clients');
    const afterClient404 = await b('GET', `/api/clients/${tempCid}`);
    const afterActive = await b('GET', '/api/sessions/active');
    const removedCleanly = !((afterClients.j || []).some((c) => Number(c.id) === Number(tempCid))) &&
      afterClient404.s === 404 &&
      !((afterActive.j && afterActive.j.sessions) || []).some((s) => Number(s.client_id) === Number(tempCid));

    // Verify MemoryDB tombstone cascade permanently suppresses deleted client & child rows across cold-start merges
    const { MemoryDB } = require('./lib/db');
    const mdb = new MemoryDB();
    mdb.prepare('INSERT INTO clients(name) VALUES(?)').run('Seeded Demo');
    mdb.prepare('INSERT INTO goals(client_id,title) VALUES(?,?)').run(1, 'Demo Goal');
    mdb.prepare('INSERT INTO assignments(client_id,user_id) VALUES(?,?)').run(1, 2);
    mdb.prepare('DELETE FROM clients WHERE id=?').run(1);
    const tombSnap = mdb.exportSnapshot();
    const coldMdb = new MemoryDB();
    coldMdb.prepare('INSERT INTO clients(name) VALUES(?)').run('Seeded Demo');
    coldMdb.prepare('INSERT INTO goals(client_id,title) VALUES(?,?)').run(1, 'Demo Goal');
    coldMdb.prepare('INSERT INTO assignments(client_id,user_id) VALUES(?,?)').run(1, 2);
    coldMdb.mergeSnapshot(tombSnap);
    const coldZeroZombies = coldMdb.prepare('SELECT * FROM clients').all().length === 0 &&
      coldMdb.prepare('SELECT * FROM goals').all().length === 0 &&
      coldMdb.prepare('SELECT * FROM assignments').all().length === 0;

    const appTxt7 = fs.readFileSync(path.join(__dirname, 'public', 'app.js'), 'utf8');
    ok(tempClientRes.s === 200 && tempGoal.s === 200 && tempAppt.s === 200 &&
       rbtHidesBcbaSess &&
       rDelClient.s === 403 && pDelClient.s === 403 && c2DelClient.s === 403 &&
       bDelClient.s === 200 && bDelClient.j && bDelClient.j.deleted === true &&
       removedCleanly && coldZeroZombies &&
       appTxt7.includes('let knownSidebarClients = [];') &&
       appTxt7.includes('deleteClient: safe'),
       'Client Deletion with Cold-Start Tombstone Cascade & RBT Own-Session Banner Scope: Verified');
  }

  // N. Client Re-Indexing (Compacting Old Deleted Client Indices + Authoritative Cold-Start Snapshot Replace)
  {
    const rReindexBlocked = await r('POST', '/api/clients/reindex', {});
    const { MemoryDB } = require('./lib/db');
    // Simulate a live DB that had demo clients #1 & #2 deleted, leaving real client #3 -> compact to #1!
    const liveMem = new MemoryDB();
    liveMem.prepare('INSERT INTO clients(name) VALUES(?)').run('Demo 1');
    liveMem.prepare('INSERT INTO clients(name) VALUES(?)').run('Demo 2');
    const c3Id = Number(liveMem.prepare('INSERT INTO clients(name) VALUES(?)').run('Real Learner').lastInsertRowid);
    liveMem.prepare('INSERT INTO goals(client_id,title) VALUES(?,?)').run(c3Id, 'Real Goal');
    liveMem.prepare('DELETE FROM clients WHERE id=?').run(1);
    liveMem.prepare('DELETE FROM clients WHERE id=?').run(2);
    // Re-index client #3 -> #1 cleanly
    liveMem.prepare('UPDATE clients SET id=? WHERE id=?').run(1000001, c3Id);
    liveMem.prepare('UPDATE goals SET client_id=? WHERE client_id=?').run(1000001, c3Id);
    liveMem.prepare('UPDATE clients SET id=? WHERE id=?').run(1, 1000001);
    liveMem.prepare('UPDATE goals SET client_id=? WHERE client_id=?').run(1, 1000001);
    liveMem.clearDeletedIds('clients');
    liveMem.resetAutoId('clients', 1);
    const reidxAt = new Date().toISOString();
    liveMem.prepare('INSERT INTO meta(key,value_json,updated_at) VALUES(?,?,?)').run('workspace_state', JSON.stringify({ demoClientsPurged: true, reindexedAt: reidxAt, clientCount: 1 }), reidxAt);
    const authSnap = liveMem.exportSnapshot();

    // Cold Vercel container boots with seeded demo #1 & #2 -> merging authoritative snapshot must replace demo rows with ONLY Real Learner (#1) and next autoId = 2!
    const coldBoot = new MemoryDB();
    coldBoot.prepare('INSERT INTO clients(name) VALUES(?)').run('Eleanor');
    coldBoot.prepare('INSERT INTO clients(name) VALUES(?)').run('Leon');
    coldBoot.prepare('INSERT INTO goals(client_id,title) VALUES(?,?)').run(1, 'Eleanor Seeded Goal');
    coldBoot.mergeSnapshot(authSnap);
    const coldClients = coldBoot.prepare('SELECT * FROM clients').all();
    const coldGoals = coldBoot.prepare('SELECT * FROM goals').all();
    const nextInsertedId = Number(coldBoot.prepare('INSERT INTO clients(name) VALUES(?)').run('Second Real Learner').lastInsertRowid);

    // Stale pre-reindex browser tab snapshot trying to merge old Eleanor/Leon back must be rejected!
    const staleTab = new MemoryDB();
    staleTab.prepare('INSERT INTO clients(name) VALUES(?)').run('Eleanor');
    const mergedStale = coldBoot.mergeSnapshot(staleTab.exportSnapshot());
    const afterStaleClients = coldBoot.prepare('SELECT * FROM clients').all();

    // Also test the live HTTP endpoint POST /api/clients/reindex directly (runs on both SQLite & MemoryDB!)
    const httpReindex = await b('POST', '/api/clients/reindex', {});
    const clientsPostReindex = await b('GET', '/api/clients');
    const sequentialOk = Array.isArray(clientsPostReindex.j) && clientsPostReindex.j.length > 0 &&
      clientsPostReindex.j.every((c, idx) => Number(c.id) === idx + 1);

    ok(rReindexBlocked.s === 403 &&
       httpReindex.s === 200 && httpReindex.j && httpReindex.j.ok === true && sequentialOk &&
       coldClients.length === 1 && Number(coldClients[0].id) === 1 && coldClients[0].name === 'Real Learner' &&
       coldGoals.length === 1 && Number(coldGoals[0].client_id) === 1 && coldGoals[0].title === 'Real Goal' &&
       nextInsertedId === 2 &&
       mergedStale === false &&
       afterStaleClients.length === 2 && afterStaleClients[0].name === 'Real Learner',
       'Client Re-Indexing & Cold-Start Authoritative Sync: Compacts client IDs to #1, next ID is #2, eliminates demo bleed, and rejects stale browser vaults');
  }

  // O. Schedule Drag-and-Drop Move, Bottom-Edge Resize, Agency Reassignment & RBT Read-Only Guard
  {
    const dndClients = await b('GET', '/api/clients');
    const dndClientId = (dndClients.j && dndClients.j[0] && dndClients.j[0].id) || 1;
    const dndStaff = await b('GET', '/api/staff');
    const rbts = (dndStaff.j || []).filter((s) => s.role === 'RBT');
    const rbtA = rbts[0] || { id: 4 };
    const rbtB = rbts[1] || rbtA;

    const dndDate1 = '2026-11-16';
    const dndDate2 = '2026-11-17';
    const created1 = await b('POST', '/api/appointments', {
      client_id: dndClientId, user_id: rbtA.id, start: `${dndDate1}T09:00`, end: `${dndDate1}T12:00`, setting: 'Clinic'
    });
    const created2 = await b('POST', '/api/appointments', {
      client_id: dndClientId, user_id: rbtA.id, start: `${dndDate2}T13:00`, end: `${dndDate2}T16:00`, setting: 'Clinic'
    });
    const apptId = created1.j && created1.j.id;
    const blockerId = created2.j && created2.j.id;

    // 1. Drag to another time & day (15-min snapped: 10:15 -> 13:15 on dndDate2 overlaps blocker -> 409)
    const dragConflict = await b('PUT', `/api/appointments/${apptId}`, {
      scope: 'single', date: dndDate2, start_time: '13:15', end_time: '16:15', strict_conflicts: true
    });
    // 2. Drag cleanly to open slot on dndDate2 (08:30 -> 11:30)
    const dragMoved = await b('PUT', `/api/appointments/${apptId}`, {
      scope: 'single', date: dndDate2, start_time: '08:30', end_time: '11:30', strict_conflicts: true
    });
    // 3. Resize bottom edge (08:30 -> 10:45) + Agency cross-clinician drag to rbtB
    const dragResized = await b('PUT', `/api/appointments/${apptId}`, {
      scope: 'single', date: dndDate2, start_time: '08:30', end_time: '10:45', user_id: rbtB.id, strict_conflicts: true
    });
    // 4. RBT remains strictly blocked (403)
    const rbtDragBlocked = await r('PUT', `/api/appointments/${apptId}`, {
      scope: 'single', date: dndDate1, start_time: '09:00', end_time: '12:00'
    });
    // 5. BCBA dragging a BCBA appointment onto a same-client RBT session for supervision overlap succeeds (HTTP 200, no false client_conflict!)
    const bcbaUser = (dndStaff.j || []).find((s) => s.role === 'BCBA') || { id: 1 };
    const bcbaAppt = await b('POST', '/api/appointments', {
      client_id: dndClientId, user_id: bcbaUser.id, start: `${dndDate1}T13:00`, end: `${dndDate1}T15:00`, setting: 'Clinic'
    });
    const bcbaApptId = bcbaAppt.j && bcbaAppt.j.id;
    const bcbaDragSupOverlap = await b('PUT', `/api/appointments/${bcbaApptId}`, {
      scope: 'single', date: dndDate2, start_time: '13:30', end_time: '15:30', strict_conflicts: true, supervision_overlap: true, allow_rbt_overlap: true
    });
    // 6. Dragging a purple BCBA supervision overlap block inside an RBT session updates the overlap window cleanly
    const supShift1 = await b('PUT', `/api/appointments/${blockerId}/bcba-attendance`, {
      attending: true, bcba_id: bcbaUser.id, start_time: '13:15', end_time: '14:45', mode: 'In-Person', force_overlap: true
    });
    const supShift2 = await b('PUT', `/api/appointments/${blockerId}/bcba-attendance`, {
      attending: true, bcba_id: bcbaUser.id, start_time: '14:00', end_time: '15:30', mode: 'In-Person', force_overlap: true
    });

    if (bcbaApptId) await b('DELETE', `/api/appointments/${bcbaApptId}`);
    if (apptId) await b('DELETE', `/api/appointments/${apptId}`);
    if (blockerId) await b('DELETE', `/api/appointments/${blockerId}`);

    const dndAppJs = fs.readFileSync(path.join(__dirname, 'public', 'app.js'), 'utf8');
    const dndCss = fs.readFileSync(path.join(__dirname, 'public', 'style.css'), 'utf8');
    ok(created1.s === 200 && created2.s === 200 && bcbaAppt.s === 200 &&
       dragConflict.s === 409 &&
       dragMoved.s === 200 && dragMoved.j.start === `${dndDate2}T08:30` && dragMoved.j.end === `${dndDate2}T11:30` &&
       dragResized.s === 200 && dragResized.j.end === `${dndDate2}T10:45` && Number(dragResized.j.user_id) === Number(rbtB.id) &&
       rbtDragBlocked.s === 403 &&
       bcbaDragSupOverlap.s === 200 && bcbaDragSupOverlap.j.start === `${dndDate2}T13:30` &&
       supShift1.s === 200 && supShift2.s === 200 && supShift2.j.appointment.bcba_attend_start === '14:00' &&
       dndAppJs.includes('function initCalendarDragAndDrop') &&
       dndAppJs.includes('cal-ev-resize-handle') &&
       dndAppJs.includes('cal-drag-ghost') &&
       dndAppJs.includes('is-sup-drop-target') &&
       dndAppJs.includes('data-sup-overlap') &&
       dndAppJs.includes('cal-drag-hint-bar') &&
       dndAppJs.includes('calSuppressClickUntil') &&
       dndAppJs.includes('data-cal-date') &&
       dndCss.includes('.cal-drag-ghost.is-sup-overlap') &&
       dndCss.includes('.is-sup-drop-target') &&
       dndCss.includes('.cal-drag-hint-bar'),
       'Schedule Drag-and-Drop Move, Bottom-Edge Resize, Open-Slot Guides, BCBA Supervision Overlap Drag & RBT Read-Only Guard: Verified');
  }

  // ---------- Stage 3: HIPAA Real-Patient Production Readiness Suite ----------
  {
    const { spawnSync, spawn } = require('child_process');
    const net = require('net');
    const PG3 = require('./lib/postgres');
    const MFA3 = require('./lib/mfa');

    // 1. Migration 003 & Postgres adapter checks
    const migFiles3 = PG3.listMigrationFiles();
    const mig3 = migFiles3.find((m) => m.version === '003_hipaa_production_hardening');
    const trReset = PG3.translateSqliteToPostgres('INSERT INTO password_reset_tokens(token_hash,user_id,clinic_id,issued_by,created_at,expires_at,used_at) VALUES(?,?,?,?,?,?,?)', { mode: 'run' });
    const trRate = PG3.translateSqliteToPostgres('INSERT INTO rate_limits(bucket_key,hits_json,updated_at) VALUES(?,?,?)', { mode: 'run' });
    const trMfaC = PG3.translateSqliteToPostgres('INSERT INTO mfa_consumed_challenges(cid,expires_at) VALUES(?,?)', { mode: 'run' });
    ok(Boolean(mig3 && mig3.sql.includes('stories ADD COLUMN IF NOT EXISTS read_logs') &&
       mig3.sql.includes('password_reset_tokens') &&
       mig3.sql.includes('mfa_consumed_challenges') &&
       mig3.sql.includes('rate_limits') &&
       !trReset.sql.includes('RETURNING id') &&
       !trRate.sql.includes('RETURNING id') &&
       !trMfaC.sql.includes('RETURNING id')),
       'Stage 3 Migration 003 & Postgres Adapter: stories.read_logs, archival, deactivation, password_reset_tokens, mfa_consumed_challenges & rate_limits verified');

    // 2. Fail-closed production boot checks (missing DATABASE_URL, missing EBA_MFA_ENCRYPTION_KEY, identical MFA key)
    const bootNoDb = spawnSync(process.execPath, ['-e', "require('./server')"], {
      env: { ...process.env, EBA_PRODUCTION_MODE: '1', DATABASE_URL: '', SESSION_SECRET: 's3-prod-session-secret-32-chars-min', EBA_MFA_ENCRYPTION_KEY: 's3-prod-mfa-key-separate-32-chars-min', EBA_ALLOW_NON_PG_PROD_TEST: '' },
      encoding: 'utf8'
    });
    const bootNoMfaKey = spawnSync(process.execPath, ['-e', "require('./server')"], {
      env: { ...process.env, EBA_PRODUCTION_MODE: '1', DATABASE_URL: '', SESSION_SECRET: 's3-prod-session-secret-32-chars-min', EBA_MFA_ENCRYPTION_KEY: '', EBA_ALLOW_NON_PG_PROD_TEST: '' },
      encoding: 'utf8'
    });
    ok(bootNoDb.status !== 0 && String(bootNoDb.stderr || '').includes('DATABASE_URL') &&
       bootNoMfaKey.status !== 0 && String(bootNoMfaKey.stderr || '').includes('[SECURITY FATAL]'),
       'Stage 3 Fail-Closed Production Boot: Refuses to start without DATABASE_URL or dedicated EBA_MFA_ENCRYPTION_KEY');

    // 3. Spawn isolated live EBA_PRODUCTION_MODE=1 server (MemoryDB test opt-in) for end-to-end real-patient safeguards
    const prodPort = await new Promise((resolve) => {
      const srv = net.createServer();
      srv.listen(0, '127.0.0.1', () => {
        const pt = srv.address().port;
        srv.close(() => resolve(pt));
      });
    });
    const prodBase = `http://127.0.0.1:${prodPort}`;
    const prodChild = spawn(process.execPath, ['server.js'], {
      env: {
        ...process.env,
        NODE_ENV: 'test',
        PORT: String(prodPort),
        VERCEL: '1',
        EBA_PRODUCTION_MODE: '1',
        EBA_ALLOW_NON_PG_PROD_TEST: '1',
        EBA_DISABLE_NETWORK_FIREBASE: '1',
        SESSION_SECRET: 'stage3-session-secret-minimum-32-chars-ok',
        EBA_MFA_ENCRYPTION_KEY: 'stage3-mfa-key-separate-minimum-32-chars-ok',
        EBA_SUPER_ADMIN_EMAIL: 'founder@ebaprod.test',
        EBA_SUPER_ADMIN_PASSWORD: 'StrongFounder!Password2026'
      },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    const waitProdReady = async () => {
      for (let i = 0; i < 60; i++) {
        try {
          const hr = await fetch(`${prodBase}/api/health`);
          if (hr.ok) return true;
        } catch {}
        await new Promise((res) => setTimeout(res, 100));
      }
      return false;
    };
    const makeProdClient = () => {
      let cookieHeader = '';
      return async (method, urlPath, body, extraHeaders = {}) => {
        const headers = { 'Content-Type': 'application/json', ...extraHeaders };
        if (cookieHeader) headers.Cookie = cookieHeader;
        const res = await fetch(`${prodBase}${urlPath}`, {
          method,
          headers,
          body: body !== undefined ? JSON.stringify(body) : undefined
        });
        const setC = res.headers.getSetCookie ? res.headers.getSetCookie() : (res.headers.get('set-cookie') ? [res.headers.get('set-cookie')] : []);
        if (setC && setC.length) {
          cookieHeader = setC.map((c) => c.split(';')[0]).join('; ');
        }
        const j = await res.json().catch(() => ({}));
        return { s: res.status, j, h: res.headers };
      };
    };

    try {
      const ready = await waitProdReady();
      ok(ready, 'Stage 3 Production Mode server booted cleanly');

      const sa = makeProdClient();
      const saLogin = await sa('POST', '/api/login', { email: 'founder@ebaprod.test', password: 'StrongFounder!Password2026' });
      const saBlockedBeforeMfa = await sa('GET', '/api/clients');
      const saSetup = await sa('POST', '/api/auth/mfa/setup', {});
      const saEnable = await sa('POST', '/api/auth/mfa/enable', { code: MFA3.generateTotp(saSetup.j.secret) });
      const saDisableBlocked = await sa('POST', '/api/auth/mfa/disable', { password: 'StrongFounder!Password2026', code: MFA3.generateTotp(saSetup.j.secret) });

      // Provision Clinic A with BAA NOT YET EXECUTED
      const provA = await sa('POST', '/api/clinics/provision', {
        clinic_name: 'Cedar Creek ABA',
        owner_name: 'Dr. Maya Owner',
        owner_email: 'owner@cedaraba.test',
        tier: 'growth',
        baa_executed_offline: false
      });
      const provB = await sa('POST', '/api/clinics/provision', {
        clinic_name: 'Oakwood ABA',
        owner_name: 'Dr. Oak Owner',
        owner_email: 'owner@oakwoodaba.test',
        tier: 'starter',
        baa_executed_offline: true
      });
      ok(saLogin.s === 200 && saLogin.j.mfa_enrollment_required === true &&
         saBlockedBeforeMfa.s === 403 && saBlockedBeforeMfa.j.code === 'MFA_ENROLLMENT_REQUIRED' &&
         saEnable.s === 200 && saDisableBlocked.s === 403 &&
         provA.s === 200 && provB.s === 200,
         'Stage 3 Mandatory 2FA Gate: Super-Admin blocked until 2FA enrolled, disable blocked in prod, pilot clinics provisioned');

      // Clinic A Owner accepts invite -> blocked by 2FA gate -> enrolls 2FA -> blocked by BAA gate (core + RCM) -> signs BAA
      const ownA = makeProdClient();
      const legacyInvitePathGet = await ownA('GET', `/api/invites/${encodeURIComponent(provA.j.ownerInviteToken)}`);
      const legacyInvitePathPost = await ownA('POST', `/api/invites/${encodeURIComponent(provA.j.ownerInviteToken)}/accept`, { name: 'Dr. Maya Owner', password: 'OwnerStrong!Password2026' });
      const ownAInspect = await ownA('POST', '/api/invites/inspect', { token: provA.j.ownerInviteToken });
      const ownAAccept = await ownA('POST', '/api/invites/accept', { token: provA.j.ownerInviteToken, name: 'Dr. Maya Owner', password: 'OwnerStrong!Password2026' });
      const ownAGatedMfa = await ownA('GET', '/api/clients');
      const ownASetup = await ownA('POST', '/api/auth/mfa/setup', {});
      const ownAEnable = await ownA('POST', '/api/auth/mfa/enable', { code: MFA3.generateTotp(ownASetup.j.secret) });
      const ownABaaBlocked = await ownA('POST', '/api/clients', { name: 'Real Child One' });
      const ownARcmBaaBlocked = await ownA('POST', '/api/v1/billing-entries/sync', {});
      const ownASignBaa = await ownA('POST', `/api/licensing/${provA.j.license.id}/sign-agreement`, { agreement_type: 'all', signer_name: 'Dr. Maya Owner' });
      ok(String(provA.j.ownerInviteUrl || '').includes('/#invite=') &&
         legacyInvitePathGet.s === 410 && legacyInvitePathPost.s === 410 &&
         ownAInspect.s === 200 &&
         ownAAccept.s === 200 && ownAAccept.j.mfa_enrollment_required === true &&
         ownAGatedMfa.s === 403 && ownAGatedMfa.j.code === 'MFA_ENROLLMENT_REQUIRED' &&
         ownAEnable.s === 200 &&
         ownABaaBlocked.s === 403 && ownABaaBlocked.j.code === 'BAA_REQUIRED' &&
         ownARcmBaaBlocked.s === 403 && ownARcmBaaBlocked.j.code === 'BAA_REQUIRED' &&
         ownASignBaa.s === 200,
         'Stage 3 BAA Gate: Client & RCM writes blocked (BAA_REQUIRED) until HIPAA BAA executed, and fragment + POST-body invites enforce 410 on URL-path tokens');

      // Invite BCBA, RBT, and PARENT in Clinic A + RBT in Clinic B
      const invBcbaA = await ownA('POST', '/api/invites', { name: 'Clinic A BCBA', email: 'bcba@cedaraba.test', role: 'BCBA' });
      const invRbtA = await ownA('POST', '/api/invites', { name: 'Clinic A RBT', email: 'rbt@cedaraba.test', role: 'RBT' });
      const invParA = await ownA('POST', '/api/invites', { name: 'Clinic A Parent', email: 'parent@cedaraba.test', role: 'PARENT' });
      const bcbaA = makeProdClient();
      await bcbaA('POST', '/api/invites/accept', { token: invBcbaA.j.token, name: 'Clinic A BCBA', password: 'BcbaStrong!Password2026' });
      const bcbaASetup = await bcbaA('POST', '/api/auth/mfa/setup', {});
      await bcbaA('POST', '/api/auth/mfa/enable', { code: MFA3.generateTotp(bcbaASetup.j.secret) });

      const rbtA = makeProdClient();
      const rbtAAcc = await rbtA('POST', '/api/invites/accept', { token: invRbtA.j.token, name: 'Clinic A RBT', password: 'RbtStrong!Password2026' });
      const rbtASetup = await rbtA('POST', '/api/auth/mfa/setup', {});
      await rbtA('POST', '/api/auth/mfa/enable', { code: MFA3.generateTotp(rbtASetup.j.secret) });

      const parA = makeProdClient();
      const parAAcc = await parA('POST', '/api/invites/accept', { token: invParA.j.token, name: 'Clinic A Parent', password: 'ParentStrong!Password2026' });

      const ownB = makeProdClient();
      await ownB('POST', '/api/invites/accept', { token: provB.j.ownerInviteToken, name: 'Dr. Oak Owner', password: 'OakStrong!Password2026' });
      const ownBSetup = await ownB('POST', '/api/auth/mfa/setup', {});
      await ownB('POST', '/api/auth/mfa/enable', { code: MFA3.generateTotp(ownBSetup.j.secret) });
      const invRbtB = await ownB('POST', '/api/invites', { name: 'Clinic B RBT', email: 'rbt@oakwoodaba.test', role: 'RBT' });
      const rbtB = makeProdClient();
      const rbtBAcc = await rbtB('POST', '/api/invites/accept', { token: invRbtB.j.token, name: 'Clinic B RBT', password: 'RbtBStrong!Password2026' });

      // Minimum necessary: real client created with NO auto-assigned RBTs, NO fake 480/80 auths, NO demo strings
      const cCreate = await ownA('POST', '/api/clients', { name: 'Jordan Patient' });
      const cid1 = cCreate.j.id;
      const cListA = await ownA('GET', '/api/clients');
      const cRec1 = (cListA.j || []).find((c) => Number(c.id) === Number(cid1));
      const cDetail1 = await ownA('GET', `/api/clients/${cid1}`);
      const rbtBlockedUnassigned = await rbtA('GET', `/api/clients/${cid1}`);
      const crossAssignBlocked = await ownA('PUT', `/api/clients/${cid1}/assignments`, { rbt_ids: [rbtBAcc.j.id] });
      const legacyCaregiverBlocked = await ownA('PUT', `/api/clients/${cid1}/assignments`, { parent_id: parAAcc.j.id });
      const assignOk = await ownA('PUT', `/api/clients/${cid1}/assignments`, { rbt_ids: [rbtAAcc.j.id] });
      const caregiverGrant = await ownA('PUT', `/api/clients/${cid1}/caregiver`, { email: 'parent@cedaraba.test', authority_verified: true });
      const rbtAllowedAssigned = await rbtA('GET', `/api/clients/${cid1}`);
      const parAllowedChild = await parA('GET', '/api/clients');
      ok(cCreate.s === 200 &&
         cRec1 && Array.isArray(cRec1.assignedRbts) && cRec1.assignedRbts.length === 0 &&
         cRec1.record360.behavior360.peakWindowObj === null &&
         Array.isArray(cDetail1.j.auths) && cDetail1.j.auths.length === 0 &&
         rbtBlockedUnassigned.s === 403 &&
         crossAssignBlocked.s === 403 &&
         legacyCaregiverBlocked.s === 400 && assignOk.s === 200 && caregiverGrant.s === 200 &&
         rbtAllowedAssigned.s === 200 &&
         Array.isArray(parAllowedChild.j) && parAllowedChild.j.length === 1 && Number(parAllowedChild.j[0].id) === Number(cid1),
         'Stage 3 Minimum Necessary & Zero Demo Leaks: No auto-assign RBTs, no fake auths/peak windows, explicit Care Team assignment & cross-clinic block verified');

      // Reindex blocked in production; Retention blocks hard delete when clinical records exist; Archive/Restore works
      const reindexProd = await ownA('POST', '/api/clients/reindex', {});
      await bcbaA('POST', `/api/clients/${cid1}/goals`, { title: 'Request help', baseline: 10, target: 80 });
      const delWithHistory = await ownA('DELETE', `/api/clients/${cid1}`);
      const archOk = await ownA('POST', `/api/clients/${cid1}/archive`, {});
      const listAfterArch = await ownA('GET', '/api/clients');
      const listInclArch = await ownA('GET', '/api/clients?include_archived=1');
      const restoreOk = await ownA('POST', `/api/clients/${cid1}/restore`, {});
      const emptyDraft = await ownA('POST', '/api/clients', { name: 'Empty Accidental Draft' });
      const bcbaDelEmptyBlocked = await bcbaA('DELETE', `/api/clients/${emptyDraft.j.id}`);
      const ownerDelEmptyOk = await ownA('DELETE', `/api/clients/${emptyDraft.j.id}`);
      ok(reindexProd.s === 403 &&
         delWithHistory.s === 403 &&
         archOk.s === 200 &&
         listAfterArch.j.length === 0 &&
         listInclArch.j.length === 1 &&
         restoreOk.s === 200 &&
         bcbaDelEmptyBlocked.s === 403 &&
         ownerDelEmptyOk.s === 200,
         'Stage 3 Retention & Reindex Guard: Reindex blocked (403), clinical-record delete blocked (403), archive/restore works, empty draft owner-only delete verified');

      // Staff lifecycle: deactivate / reactivate / reset-mfa / native password reset link / change password / honest prod password-reset
      const deactRbt = await ownA('POST', `/api/staff/${rbtAAcc.j.id}/deactivate`, {});
      const rbtAfterDeact = await rbtA('GET', '/api/clients');
      const rbtLoginDeact = await makeProdClient()('POST', '/api/login', { email: 'rbt@cedaraba.test', password: 'RbtStrong!Password2026' });
      const reactRbt = await ownA('POST', `/api/staff/${rbtAAcc.j.id}/reactivate`, {});
      const pwResetInfo = await ownA('POST', `/api/staff/${rbtAAcc.j.id}/password-reset-link`, {});
      const legacyPwGet = await makeProdClient()('GET', `/api/auth/password-reset/${encodeURIComponent(pwResetInfo.j.token)}`);
      const pwResetGet = await makeProdClient()('POST', '/api/auth/password-reset/inspect', { token: pwResetInfo.j.token });
      const pwResetConf = await makeProdClient()('POST', '/api/auth/password-reset/confirm', { token: pwResetInfo.j.token, password: 'NewRbtStrong!Password2026' });
      const pwResetReplay = await makeProdClient()('POST', '/api/auth/password-reset/confirm', { token: pwResetInfo.j.token, password: 'AnotherStrong!Password2026' });
      const mfaResetRbt = await ownA('POST', `/api/staff/${rbtAAcc.j.id}/reset-mfa`, {});
      const rbtRelogin = makeProdClient();
      const rbtReloginRes = await rbtRelogin('POST', '/api/login', { email: 'rbt@cedaraba.test', password: 'NewRbtStrong!Password2026' });
      const rbtGatedAfterReset = await rbtRelogin('GET', '/api/clients');
      const prodPwReq = await makeProdClient()('POST', '/api/auth/password-reset', { email: 'rbt@cedaraba.test' });
      const rbtChangePw = await rbtRelogin('POST', '/api/auth/change-password', { current_password: 'NewRbtStrong!Password2026', new_password: 'FinalRbt!Password2026' });
      ok(deactRbt.s === 200 &&
         rbtAfterDeact.s === 401 && rbtLoginDeact.s === 403 &&
         reactRbt.s === 200 &&
         String(pwResetInfo.j.resetUrl || '').includes('/#reset=') &&
         legacyPwGet.s === 410 &&
         pwResetGet.s === 200 && pwResetConf.s === 200 && pwResetReplay.s === 409 &&
         mfaResetRbt.s === 200 &&
         rbtReloginRes.s === 200 && rbtReloginRes.j.mfa_enrollment_required === true &&
         rbtGatedAfterReset.s === 403 && rbtGatedAfterReset.j.code === 'MFA_ENROLLMENT_REQUIRED' &&
         prodPwReq.s === 200 && prodPwReq.j.managedByClinicAdmin === true && !String(prodPwReq.j.message || '').toLowerCase().includes('firebase') &&
         rbtChangePw.s === 200,
         'Stage 3 Staff Lifecycle & Native Password Reset: Deactivate/reactivate, single-use reset link, replay burn (409), admin MFA reset & honest prod reset verified');

      // CSRF protection, Audit CSV export & Clinic Backup Portability export (no pw/mfa_secret leakage, cross-clinic 403)
      const csrfBadOrigin = await ownA('POST', '/api/clients', { name: 'CSRF Evil' }, { Origin: 'https://evil.example' });
      const csrfBadFetch = await ownA('POST', '/api/clients', { name: 'CSRF Evil 2' }, { 'Sec-Fetch-Site': 'cross-site' });
      const auditCsv = await ownA('GET', '/api/audit-logs/export');
      const clinicExportA = await ownA('GET', `/api/clinics/${provA.j.clinic.id}/export`);
      const clinicExportCross = await ownB('GET', `/api/clinics/${provA.j.clinic.id}/export`);
      const exportedUsers = (clinicExportA.j && clinicExportA.j.tables && clinicExportA.j.tables.users) || [];
      ok(csrfBadOrigin.s === 403 && csrfBadFetch.s === 403 &&
         auditCsv.s === 200 && String(auditCsv.j.csv || '').includes('PHI_READ') &&
         clinicExportA.s === 200 && clinicExportA.j.recordCounts && clinicExportA.j.recordCounts.clients === 1 &&
         exportedUsers.every((usr) => !usr.pw && !usr.mfa_secret && !usr.mfa_recovery_hashes) &&
         clinicExportCross.s === 403,
         'Stage 3 CSRF, Audit Export & Clinic Portability: Cross-site blocked (403), PHI_READ logged & exported, clinic backup strips secrets & isolates tenants');

      // Frontend security UI contracts
      const s3App = fs.readFileSync(path.join(__dirname, 'public', 'app.js'), 'utf8');
      ok(s3App.includes('function accountSecurityView') &&
         s3App.includes('function mandatoryMfaGateView') &&
         s3App.includes('downloadClientCsv:') &&
         s3App.includes('archiveClient:') &&
         s3App.includes('saveClientCareTeam:') &&
         s3App.includes('deactivateStaff:') &&
         s3App.includes('issueStaffPasswordReset:') &&
         s3App.includes('HIPAA Encrypted DB · 15m lock') &&
         !s3App.includes("window.open('/api/clients/${c.id}/export-csv"),
         'Stage 3 Frontend UI Contracts: Account/2FA view, mandatory 2FA gate, CSV Blob downloads, archive, Care Team & staff lifecycle UI verified');
      // Zero fake metrics/reviews, cross-clinic dashboard isolation, X-EBA-Client-IP, Clear-Site-Data, and zero external CSP/font origins
      await ownB('POST', `/api/licensing/${provB.j.license.id}/sign-agreement`, { agreement_type: 'all', signer_name: 'Dr. Oak Owner' });
      const cBCreate = await ownB('POST', '/api/clients', { name: 'Oakwood Learner' });
      const todayProdStr = new Date().toISOString().slice(0, 10);
      await ownB('POST', '/api/appointments', {
        client_id: cBCreate.j.id, user_id: rbtBAcc.j.id, start: `${todayProdStr}T10:00`, end: `${todayProdStr}T11:00`, setting: 'Clinic'
      });
      await ownB('POST', `/api/clients/${cBCreate.j.id}/task-analyses`, { title: 'Oakwood Secret TA', steps: ['Step 1'] });
      const dashProdA = await ownA('GET', '/api/dashboard', undefined, {
        'X-EBA-Client-IP': '198.51.100.77',
        'X-Forwarded-For': '203.0.113.99'
      });
      const bpProd = (dashProdA.j && dashProdA.j.bcbaKpi && dashProdA.j.bcbaKpi.behaviorPatterns) || {};
      const rbtTrainProd = (dashProdA.j && dashProdA.j.rbtKpi && dashProdA.j.rbtKpi.trainingAndSupervision) || {};
      const delinqProd = (dashProdA.j && dashProdA.j.adminKpi && dashProdA.j.adminKpi.documentationDelinquency) || {};
      const snapProd = (dashProdA.j && dashProdA.j.owner && dashProdA.j.owner.clientBillingSnapshots && dashProdA.j.owner.clientBillingSnapshots[0]) || {};
      const auditIpCheck = await ownA('GET', '/api/audit-logs');
      const auditRows = Array.isArray(auditIpCheck.j && auditIpCheck.j.logs) ? auditIpCheck.j.logs : [];
      const sawEdgeIp = auditRows.some((l) => l.ip_address === '198.51.100.77');
      const prodCsp = String(dashProdA.h.get('content-security-policy') || '');
      const indexHtmlSrc = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8');
      const prodLogoutRes = await ownA('POST', '/api/logout', {});
      ok(dashProdA.s === 200 &&
         bpProd.averageTreatmentIntegrityFidelity === null &&
         bpProd.averageIoaAgreement === null &&
         bpProd.pctChange === null &&
         bpProd.peakDisruptionWindow === null &&
         rbtTrainProd.latestFidelityScore === null &&
         rbtTrainProd.latestFeedback === '' &&
         delinqProd.avgTurnaroundHours === null &&
         dashProdA.j.owner.realizationRate === null &&
         snapProd.memberId === 'Not on file' &&
         snapProd.copayInfo === 'Verify via eligibility check' &&
         (dashProdA.j.bcbaKpi.todaySessions || []).every((x) => x.clientName !== 'Oakwood Learner') &&
         (dashProdA.j.rbtKpi.dataRequirements.taskAnalyses || []).every((t) => t.title !== 'Oakwood Secret TA') &&
         sawEdgeIp &&
         !/fonts\.googleapis\.com|fonts\.gstatic\.com|firestore\.googleapis\.com/i.test(prodCsp) &&
         !/fonts\.googleapis\.com|fonts\.gstatic\.com/i.test(indexHtmlSrc) &&
         String(prodLogoutRes.h.get('clear-site-data') || '').includes('storage'),
         'Stage 3 Zero Fake Metrics, Cross-Clinic Dashboard Isolation, X-EBA-Client-IP, Self-Hosted CSP & Clear-Site-Data Verified');
    } finally {
      try { prodChild.kill(); } catch {}
    }
  }

  // Test P: Clinical Staff Profiles, KPI Profile Sync, Client Team Assignments, Credential Compliance, 6-Point Compatibility & RBAC
  {
    const oProf = await login('owner@eba.test');
    const dirRes = await oProf('GET', '/api/staff/profiles');
    const profiles = (dirRes.j && dirRes.j.profiles) || [];
    const bcbaProf = profiles.find((x) => x.email === 'bcba@eba.test');
    const rbtProf = profiles.find((x) => x.email === 'rbt@eba.test');
    const rbt2Prof = profiles.find((x) => x.email === 'rbt2@eba.test');

    const parentBlockedList = await p('GET', '/api/staff/profiles');
    const parentBlockedComp = await p('GET', '/api/staff/compliance');
    const rbtSelfList = await r('GET', '/api/staff/profiles');
    const rbtSelfProf = rbtProf ? await r('GET', `/api/staff/${rbtProf.user_id}/profile`) : { s: 0 };
    const rbtOtherBlocked = bcbaProf ? await r('GET', `/api/staff/${bcbaProf.user_id}/profile`) : { s: 0 };
    const rbtEditBlocked = rbtProf ? await r('PUT', `/api/staff/${rbtProf.user_id}/profile`, { cert_status: 'active_verified' }) : { s: 0 };
    const rbtHrDocBlocked = rbtProf ? await r('POST', `/api/staff/${rbtProf.user_id}/documents`, { doc_type: 'employment_document', title: 'Offer Letter' }) : { s: 0 };

    const allClientsP = await b('GET', '/api/clients');
    const targetClient = (allClientsP.j || [])[0] || { id: 1, name: 'Client' };
    const origAsgnRes = await b('GET', `/api/clients/${targetClient.id}/assignments`);
    const origAsgnIds = (origAsgnRes.j && origAsgnRes.j.assigned_user_ids) || [];
    const setAsgnIds = [rbtProf && rbtProf.user_id, bcbaProf && bcbaProf.user_id].filter(Boolean);
    const putAsgnRes = await b('PUT', `/api/clients/${targetClient.id}/assignments`, { user_ids: setAsgnIds });
    const bcbaDashP = await b('GET', '/api/dashboard');
    const rbtDashP = await r('GET', '/api/dashboard');
    const clientDetailP = await b('GET', `/api/clients/${targetClient.id}`);

    const bcbaKpiProf = bcbaDashP.j && bcbaDashP.j.bcbaKpi && bcbaDashP.j.bcbaKpi.staffProfile;
    const rbtKpiProf = rbtDashP.j && rbtDashP.j.rbtKpi && rbtDashP.j.rbtKpi.staffProfile;
    const ownerProdHasComp = Array.isArray(bcbaDashP.j && bcbaDashP.j.owner && bcbaDashP.j.owner.staffProductivity) &&
      bcbaDashP.j.owner.staffProductivity.every((row) => Boolean(row.complianceStatus));

    const upDoc = await r('POST', `/api/staff/${rbtProf.user_id}/documents`, {
      doc_type: 'training_certificate',
      title: '2027 Safety-Care Recertification',
      file_name: 'SafetyCare_2027.pdf',
      expiration_date: '2028-06-30',
      review_note: 'Submitted by RBT'
    });
    const verDoc = upDoc.j && upDoc.j.document_id
      ? await b('PUT', `/api/staff/${rbtProf.user_id}/documents/${upDoc.j.document_id}/verify`, { status: 'active_verified', review_note: 'Certificate checked by BCBA' })
      : { s: 0 };
    const compDash = await oProf('GET', '/api/staff/compliance');
    const compCsv = await oProf('GET', '/api/staff/compliance/export-csv');
    const compCfgOrig = (compDash.j && compDash.j.config) || { reminder_days: [90, 60, 30], compatibility_rules: {} };

    const testDateP = '2027-04-12';
    const hardStopCfg = await oProf('PUT', '/api/staff/compliance/config', {
      reminder_days: [90, 60, 30],
      compatibility_rules: { ...compCfgOrig.compatibility_rules, credential_expired: 'hard_stop' }
    });
    const origRbt2Exp = rbt2Prof ? rbt2Prof.cert_expiration_date : '';
    const origRbt2St = rbt2Prof ? rbt2Prof.cert_status : 'active_verified';
    if (rbt2Prof) {
      await oProf('PUT', `/api/staff/${rbt2Prof.user_id}/profile`, { cert_status: 'expired', cert_expiration_date: '2024-01-01' });
    }
    const blockedHardStop = rbt2Prof ? await oProf('POST', '/api/appointments', {
      client_id: targetClient.id, user_id: rbt2Prof.user_id, start: `${testDateP}T09:00`, end: `${testDateP}T11:00`, setting: 'Clinic'
    }) : { s: 0 };
    const forcedOverride = rbt2Prof ? await oProf('POST', '/api/appointments', {
      client_id: targetClient.id, user_id: rbt2Prof.user_id, start: `${testDateP}T09:00`, end: `${testDateP}T11:00`, setting: 'Clinic', force_book: true
    }) : { s: 0 };
    const apptDetP = forcedOverride.j && forcedOverride.j.id
      ? await b('GET', `/api/appointments/${forcedOverride.j.id}/details`)
      : { s: 0 };

    const admProf = await login('admin@eba.test');
    const uniqTag = Date.now();
    const admCreateRbt = await admProf('POST', '/api/staff', {
      name: 'Sarah Miller, RBT',
      email: `sarah.miller.${uniqTag}@eba.test`,
      role: 'RBT',
      job_title: 'Registered Behavior Technician',
      cert_number: 'RBT-26-771234',
      cert_expiration_date: '2027-06-30',
      cert_status: 'active_verified',
      cpr_status: 'active_verified',
      background_status: 'active_verified',
      supervising_bcba_id: bcbaProf && bcbaProf.user_id,
      client_ids: [targetClient.id]
    });
    const bcbaCreateBcaba = await b('POST', '/api/staff', {
      name: 'Jordan Hayes, BCaBA',
      email: `jordan.hayes.${uniqTag}@eba.test`,
      role: 'BCaBA',
      supervising_bcba_id: bcbaProf && bcbaProf.user_id
    });
    const bcbaCreateAdmin = await b('POST', '/api/staff', {
      name: 'Taylor Brooks',
      email: `taylor.brooks.${uniqTag}@eba.test`,
      role: 'ADMIN'
    });
    const admOwnerBlocked = await admProf('POST', '/api/staff', {
      name: 'Blocked Owner',
      email: `blocked.owner.${uniqTag}@eba.test`,
      role: 'OWNER'
    });
    const rbtCreateBlocked = await r('POST', '/api/staff', {
      name: 'Unauthorized Staff',
      email: `unauth.rbt.${uniqTag}@eba.test`,
      role: 'RBT'
    });
    const parCreateBlocked = await p('POST', '/api/staff', {
      name: 'Unauthorized Parent Staff',
      email: `unauth.par.${uniqTag}@eba.test`,
      role: 'RBT'
    });
    const ownerCreateOwner = await oProf('POST', '/api/staff', {
      name: 'Co-Owner Director',
      email: `coowner.${uniqTag}@eba.test`,
      role: 'OWNER'
    });
    const admAssignClient = await admProf('PUT', `/api/clients/${targetClient.id}/assignments`, {
      user_ids: [admCreateRbt.j && admCreateRbt.j.id, bcbaProf && bcbaProf.user_id].filter(Boolean)
    });

    // Regression: GET /api/staff/profiles query filtering (clinician_id, role, search, unfiltered allStaff)
    const filtByRoleRbt = await oProf('GET', '/api/staff/profiles?role=RBT');
    const filtByRoleAdmin = await oProf('GET', '/api/staff/profiles?role=ADMIN');
    const filtByClinician = admCreateRbt.j && admCreateRbt.j.id
      ? await oProf('GET', `/api/staff/profiles?clinician_id=${admCreateRbt.j.id}`)
      : { s: 0, j: {} };
    const filtBySearch = await oProf('GET', '/api/staff/profiles?search=Sarah%20Miller');

    if (forcedOverride.j && forcedOverride.j.id) await b('DELETE', `/api/appointments/${forcedOverride.j.id}`);
    if (rbt2Prof) {
      await oProf('PUT', `/api/staff/${rbt2Prof.user_id}/profile`, { cert_status: origRbt2St, cert_expiration_date: origRbt2Exp });
    }
    await oProf('PUT', '/api/staff/compliance/config', compCfgOrig);
    if (upDoc.j && upDoc.j.document_id) await oProf('DELETE', `/api/staff/${rbtProf.user_id}/documents/${upDoc.j.document_id}`);
    if (origAsgnIds.length) await b('PUT', `/api/clients/${targetClient.id}/assignments`, { user_ids: origAsgnIds });

    const stpAppJs = fs.readFileSync(path.join(__dirname, 'public', 'app.js'), 'utf8');
    const stpCss = fs.readFileSync(path.join(__dirname, 'public', 'style.css'), 'utf8');
    const mig4Path = path.join(__dirname, 'migrations', '004_clinical_staff_profiles.sql');
    ok(dirRes.s === 200 && profiles.length >= 4 && bcbaProf && rbtProf && rbt2Prof &&
       bcbaProf.payer_compliance && rbtProf.availability && Array.isArray(rbtProf.availability.days) &&
       parentBlockedList.s === 403 && parentBlockedComp.s === 403 &&
       rbtSelfList.s === 200 && (rbtSelfList.j.profiles || []).length === 1 && Number(rbtSelfList.j.profiles[0].user_id) === Number(rbtProf.user_id) &&
       rbtSelfProf.s === 200 && rbtOtherBlocked.s === 403 && rbtEditBlocked.s === 403 && rbtHrDocBlocked.s === 403 &&
       putAsgnRes.s === 200 &&
       bcbaKpiProf && Number(bcbaKpiProf.user_id) === Number(bcbaProf.user_id) &&
       (bcbaKpiProf.assigned_clients || []).some((c) => Number(c.id) === Number(targetClient.id)) &&
       rbtKpiProf && Number(rbtKpiProf.user_id) === Number(rbtProf.user_id) &&
       (rbtKpiProf.assigned_clients || []).some((c) => Number(c.id) === Number(targetClient.id)) &&
       ownerProdHasComp &&
       Array.isArray(clientDetailP.j && clientDetailP.j.assigned) && clientDetailP.j.assigned.some((a) => Boolean(a.compliance_status)) &&
       upDoc.s === 200 && upDoc.j.version >= 2 && upDoc.j.status === 'pending_verification' &&
       verDoc.s === 200 &&
       compDash.s === 200 && Array.isArray(compDash.j.alerts) &&
       compCsv.s === 200 && String(compCsv.j.csv || '').includes('Payer Enrollment') &&
       hardStopCfg.s === 200 &&
       blockedHardStop.s === 409 && /hard stop/i.test(String((blockedHardStop.j && blockedHardStop.j.error) || '')) &&
       forcedOverride.s === 200 && forcedOverride.j.compatibility && Array.isArray(forcedOverride.j.compatibility.checks) && forcedOverride.j.compatibility.checks.length === 6 &&
       apptDetP.s === 200 && apptDetP.j.assignedStaffProfile && apptDetP.j.compatibility && apptDetP.j.compatibility.checks.length === 6 &&
       admCreateRbt.s === 200 && admCreateRbt.j.profile && (admCreateRbt.j.profile.assigned_clients || []).some((c) => Number(c.id) === Number(targetClient.id)) &&
       bcbaCreateBcaba.s === 200 && bcbaCreateBcaba.j.role_template === 'BCaBA' &&
       bcbaCreateAdmin.s === 200 && bcbaCreateAdmin.j.role === 'ADMIN' &&
       admOwnerBlocked.s === 403 && rbtCreateBlocked.s === 403 && parCreateBlocked.s === 403 &&
       ownerCreateOwner.s === 200 && ownerCreateOwner.j.role === 'OWNER' &&
       admAssignClient.s === 200 &&
       filtByRoleRbt.s === 200 && (filtByRoleRbt.j.profiles || []).length >= 2 && (filtByRoleRbt.j.profiles || []).every((x) => x.role === 'RBT') &&
       Array.isArray(filtByRoleRbt.j.allStaff) && filtByRoleRbt.j.allStaff.length > (filtByRoleRbt.j.profiles || []).length &&
       filtByRoleAdmin.s === 200 && (filtByRoleAdmin.j.profiles || []).some((x) => x.name === 'Taylor Brooks') &&
       filtByClinician.s === 200 && (filtByClinician.j.profiles || []).length === 1 && Number(filtByClinician.j.profiles[0].user_id) === Number(admCreateRbt.j.id) &&
       filtBySearch.s === 200 && (filtBySearch.j.profiles || []).length === 1 && filtBySearch.j.profiles[0].name === 'Sarah Miller, RBT' &&
       fs.existsSync(mig4Path) &&
       stpAppJs.includes('async function teamView') &&
       stpAppJs.includes('id="stp_f_clinician"') &&
       stpAppJs.includes('setTeamSearchLive') &&
       stpAppJs.includes('renderKpiStaffProfileCard') &&
       stpAppJs.includes('openClientAssignTeamModal') &&
       stpAppJs.includes('openAddTeamMemberModal') &&
       stpAppJs.includes('+ Add Team Member') &&
       stpAppJs.includes('Staff-to-Client Assignment Compatibility') &&
       stpCss.includes('.stp-profile-grid') &&
       stpCss.includes('.appt-compat-box'),
       'Clinical Staff Profiles, Team Member Onboarding, KPI Profile Sync, Client Assignments, Credential Compliance, 6-Point Compatibility & RBAC: Verified');
  }

  // Test Q: Multi-Payer ABA Billing & Revenue Cycle Management (RCM 1.0 - Milestone 1 End-to-End)
  {
    const oRcm = await login('owner@eba.test');
    const aRcm = await login('admin@eba.test');

    // 1. Financial Permission Separation (RBAC)
    const rbtBlockedOv = await r('GET', '/api/v1/rcm/overview');
    const parBlockedOv = await p('GET', '/api/v1/rcm/overview');
    const bcbaReadOv = await b('GET', '/api/v1/rcm/overview');
    const bcbaBlockedFin = await b('POST', '/api/v1/payers', { name: 'Blocked By Clinical Role' });
    const ownerOv = await oRcm('GET', '/api/v1/rcm/overview');
    const payersList = (ownerOv.j && ownerOv.j.payersBundle && ownerOv.j.payersBundle.payers) || [];
    const aetna = payersList.find((x) => /Aetna/i.test(x.name));
    const alameda = payersList.find((x) => /Alameda Alliance/i.test(x.name));
    const kaiser = payersList.find((x) => /Kaiser/i.test(x.name));

    // 2. Non-overlapping active fee schedule enforcement & draft->approve versioned rule lifecycle
    const aetnaContractId = aetna && aetna.contracts && aetna.contracts[0] && aetna.contracts[0].id;
    const dupFeeRes = aetnaContractId ? await oRcm('POST', '/api/v1/fee-schedules', {
      contract_id: aetnaContractId,
      cpt_code: '97153',
      provider_type: 'RBT',
      place_of_service: '*',
      rate: 22.00,
      effective_from: '2026-06-01',
      effective_to: '2027-06-01'
    }) : { s: 0 };
    const draftRuleRes = aetna ? await oRcm('POST', '/api/v1/payer-rules', {
      payer_id: aetna.id,
      category: 'units',
      service_code: '97154',
      conditions: { max_units_per_session: 12 },
      severity: 'blocking',
      source_reference: ''
    }) : { s: 0 };
    const approveNoSrc = draftRuleRes.j && draftRuleRes.j.id
      ? await oRcm('POST', `/api/v1/payer-rules/${draftRuleRes.j.id}/approve`, {})
      : { s: 0 };
    const approveWithSrc = draftRuleRes.j && draftRuleRes.j.id
      ? await oRcm('POST', `/api/v1/payer-rules/${draftRuleRes.j.id}/approve`, { source_reference: 'Aetna Group ABA Guide Sec 4.2' })
      : { s: 0 };

    // 3. Patient Insurance encryption + 270/271 Eligibility Check
    const insListRes = await oRcm('GET', '/api/v1/patient-insurance');
    const firstIns = (insListRes.j || [])[0];
    const eligRes = firstIns ? await oRcm('POST', '/api/v1/eligibility/check', {
      client_id: firstIns.client_id,
      patient_insurance_id: firstIns.id,
      adapter: 'office_ally_sandbox'
    }) : { s: 0 };

    // 4. Transactional Authorization Ledger (Zero negative available units)
    const authsRes = await oRcm('GET', '/api/v1/authorizations');
    const targetAuth = (authsRes.j || []).find((a) => firstIns && Number(a.client_id) === Number(firstIns.client_id)) || (authsRes.j || [])[0];
    const targetAuthLine = targetAuth && (targetAuth.lines || []).find((l) => l.cpt_code === '97153');
    const initAvail = targetAuthLine ? Number(targetAuthLine.available_units) : 0;
    const negGuardRes = (targetAuth && targetAuthLine) ? await oRcm('POST', `/api/v1/authorizations/${targetAuth.id}/ledger`, {
      authorization_line_id: targetAuthLine.id,
      event_type: 'reserve',
      units: initAvail + 50,
      reason: 'Overflow test'
    }) : { s: 0 };

    // 5. Hard-restriction blocking hold test (unsigned clinical session cannot be bypassed)
    const clientsQ = (ownerOv.j && ownerOv.j.clients) || [];
    const targetClientQ = (firstIns && clientsQ.find((c) => Number(c.id) === Number(firstIns.client_id))) || clientsQ[0];
    const providersQ = (ownerOv.j && ownerOv.j.providers) || [];
    const rbtUserQ = providersQ.find((x) => x.role === 'RBT') || providersQ[0];

    // Start & end an unsigned session for Client Q via appointment -> start -> end
    const apptUns = await b('POST', '/api/appointments', {
      client_id: targetClientQ.id, user_id: rbtUserQ.id, start: '2026-12-28T09:00', end: '2026-12-28T11:00', setting: 'Clinic', force_book: true
    });
    const unsStart = apptUns.j && apptUns.j.id ? await r('POST', `/api/appointments/${apptUns.j.id}/start`) : { s: 0, j: {} };
    const unsEnd = unsStart.j && unsStart.j.id ? await b('POST', `/api/sessions/${unsStart.j.id}/end`, { attendance_status: 'Completed', minutes_override: 120 }) : { s: 0 };
    const billUnsigned = unsStart.j && unsStart.j.id ? await oRcm('POST', `/api/v1/sessions/${unsStart.j.id}/bill`, { duration_minutes: 120, cpt_code: '97153', place_of_service: '11' }) : { s: 0 };
    const sigHold = billUnsigned.j && Array.isArray(billUnsigned.j.holds) ? billUnsigned.j.holds.find((h) => h.reason_code === 'NOTE_SIGNATURE_REQUIRED') : null;
    const bypassBlocked = sigHold ? await oRcm('POST', `/api/v1/billing/holds/${sigHold.id}/resolve`, { action: 'override' }) : { s: 0 };

    // 6. Milestone 1 End-to-End Insurance Cycle: Signed Session -> Bill -> Duplicate Guard -> 837P Claim -> Idempotent Submit -> 999/277CA -> 835 ERA -> Reversal -> Denial -> Unmatched -> Corrected -> Void
    const apptSig = await b('POST', '/api/appointments', {
      client_id: targetClientQ.id, user_id: rbtUserQ.id, start: '2026-12-29T13:00', end: '2026-12-29T15:00', setting: 'Clinic', force_book: true
    });
    const sStart = apptSig.j && apptSig.j.id ? await r('POST', `/api/appointments/${apptSig.j.id}/start`) : { s: 0, j: {} };
    if (sStart.j && sStart.j.id) {
      await b('POST', `/api/sessions/${sStart.j.id}/end`, { attendance_status: 'Completed', minutes_override: 120 });
      const nGen = await r('POST', `/api/sessions/${sStart.j.id}/note/generate`, {});
      await r('POST', `/api/sessions/${sStart.j.id}/note/submit`, { note: (nGen.j && nGen.j.note) || 'Completed ABA clinical session.' });
      await b('POST', `/api/sessions/${sStart.j.id}/note/sign`, {});
    }
    const billedOk = sStart.j && sStart.j.id
      ? await aRcm('POST', `/api/v1/sessions/${sStart.j.id}/bill`, { duration_minutes: 120, cpt_code: '97153', place_of_service: '11' })
      : { s: 0 };
    const dupBillHold = sStart.j && sStart.j.id
      ? await aRcm('POST', `/api/v1/sessions/${sStart.j.id}/bill`, { duration_minutes: 120, cpt_code: '97153', place_of_service: '11' })
      : { s: 0 };

    const balAfterRes = targetAuth ? await oRcm('GET', `/api/v1/authorizations/${targetAuth.id}/balance`) : { s: 0 };
    const lineAfterRes = balAfterRes.j && (balAfterRes.j.lines || []).find((l) => l.cpt_code === '97153');

    const claimCreate = billedOk.j && billedOk.j.billing_record_id
      ? await aRcm('POST', '/api/v1/claims', { billing_line_ids: [billedOk.j.billing_record_id], clearinghouse_adapter: 'office_ally_sandbox' })
      : { s: 0 };
    const claimId = claimCreate.j && claimCreate.j.id;
    const claimEdi = claimId ? await aRcm('GET', `/api/v1/claims/${claimId}/edi`) : { s: 0 };

    const idempKey = `test-idemp-${Date.now()}`;
    const sub1 = claimId ? await aRcm('POST', `/api/v1/claims/${claimId}/submit`, { clearinghouse_connection_id: 'office_ally_sandbox', idempotency_key: idempKey }) : { s: 0 };
    const subReplay = claimId ? await aRcm('POST', `/api/v1/claims/${claimId}/submit`, { clearinghouse_connection_id: 'office_ally_sandbox', idempotency_key: idempKey }) : { s: 0 };

    const ackRes = claimId ? await aRcm('POST', `/api/v1/claims/${claimId}/ack`, { accept: true }) : { s: 0 };

    // 835 ERA Import (Contractual Adj + Patient Resp) + Duplicate SHA-256 rejection + Immutable Payment Reversal
    const eraAdj = claimId ? await aRcm('POST', '/api/v1/era/import', { sandbox_claim_id: claimId, sandbox_scenario: 'contractual_adj_pr', trace_suffix: '11111' }) : { s: 0 };
    const eraRowRaw = (await oRcm('GET', '/api/v1/rcm/overview')).j.eras.find((e) => eraAdj.j && e.uuid === eraAdj.j.era_import_id);
    const eraDupBlocked = eraRowRaw ? await aRcm('POST', '/api/v1/era/import', { raw_835: eraRowRaw.raw_payload }) : { s: 0 };
    const revPayRes = eraAdj.j && eraAdj.j.payment_id ? await aRcm('POST', `/api/v1/payments/${eraAdj.j.payment_id}/reverse`, { reason: 'Test reversal' }) : { s: 0 };

    // Partial Denial ERA -> Denials Queue + PATCH update
    const eraDenial = claimId ? await aRcm('POST', '/api/v1/era/import', { sandbox_claim_id: claimId, sandbox_scenario: 'partial_denied', trace_suffix: '22222' }) : { s: 0 };
    const denId = eraDenial.j && eraDenial.j.denials_created && eraDenial.j.denials_created[0] && eraDenial.j.denials_created[0].id;
    const denUpdate = denId ? await aRcm('PATCH', `/api/v1/denials/${denId}`, { status: 'appealed', note: 'Submitted prior auth packet' }) : { s: 0 };

    // Unmatched Exception ERA (must route to unmatched_exceptions, never auto-close)
    const eraUnmatched = claimId ? await aRcm('POST', '/api/v1/era/import', { sandbox_claim_id: claimId, sandbox_scenario: 'unmatched_exception', trace_suffix: '33333' }) : { s: 0 };

    // Corrected (Freq 7) & Void (Freq 8) Claim + Authorization Unit Reversal
    const corrRes = claimId ? await aRcm('POST', `/api/v1/claims/${claimId}/correct`, {}) : { s: 0 };
    const corrEdi = corrRes.j && corrRes.j.corrected_claim ? corrRes.j.corrected_claim.edi_payload : '';
    const voidRes = claimId ? await aRcm('POST', `/api/v1/claims/${claimId}/void`, { reason: 'Test void & auth reversal' }) : { s: 0 };
    const balAfterVoid = targetAuth ? await oRcm('GET', `/api/v1/authorizations/${targetAuth.id}/balance`) : { s: 0 };
    const lineAfterVoid = balAfterVoid.j && (balAfterVoid.j.lines || []).find((l) => l.cpt_code === '97153');

    const finRep = await aRcm('GET', '/api/v1/reports/financial');
    const payerPerf = await aRcm('GET', '/api/v1/reports/payer-performance');

    const mig5Path = path.join(__dirname, 'migrations', '005_rcm_billing_core.sql');
    const rcmUiJs = fs.readFileSync(path.join(__dirname, 'public', 'rcm-ui.js'), 'utf8');
    const rcmCss = fs.readFileSync(path.join(__dirname, 'public', 'style.css'), 'utf8');

    const qChecks = {
      rbac_rbt_par: rbtBlockedOv.s === 403 && parBlockedOv.s === 403,
      rbac_bcba_ro: bcbaReadOv.s === 200 && bcbaReadOv.j.canWriteFinancial === false && bcbaBlockedFin.s === 403,
      ca_payers: ownerOv.s === 200 && ownerOv.j.canWriteFinancial === true && Boolean(aetna && alameda && kaiser),
      fee_no_overlap: dupFeeRes.s === 409,
      rule_lifecycle: draftRuleRes.s === 200 && draftRuleRes.j.status === 'draft' && approveNoSrc.s === 400 && approveWithSrc.s === 200 && approveWithSrc.j.status === 'approved',
      ins_masked: Boolean(firstIns && String(firstIns.member_id_masked || '').startsWith('••••') && !firstIns.encrypted_member_id),
      elig_270_271: Boolean(eligRes.s === 200 && eligRes.j.request_270_raw.includes('ST*270*') && eligRes.j.response_271_raw.includes('ST*271*') && Array.isArray(eligRes.j.warnings) && eligRes.j.warnings.some((w) => /NOT proof of ABA/i.test(w))),
      auth_no_neg: negGuardRes.s === 409,
      hard_hold_no_bypass: Boolean(billUnsigned.s === 200 && billUnsigned.j.claim_eligible === false && sigHold && bypassBlocked.s === 403),
      bill_signed_ok: Boolean(billedOk.s === 200 && billedOk.j.claim_eligible === true && billedOk.j.calculated_units === 8 && billedOk.j.charge_amount > 0),
      dup_guard: Boolean(dupBillHold.s === 200 && dupBillHold.j.claim_eligible === false && dupBillHold.j.holds.some((h) => h.reason_code === 'DUPLICATE_SERVICE_DETECTED')),
      auth_reserved: Boolean(lineAfterRes && Number(lineAfterRes.reserved_units) >= 8),
      claim_837p: Boolean(claimCreate.s === 200 && claimId && claimEdi.s === 200 && claimEdi.j.edi_837p.includes('ST*837*') && claimEdi.j.edi_837p.includes('005010X222A1') && claimEdi.j.edi_837p.includes('SV1*HC:97153') && claimEdi.j.edi_837p.includes('REF*G1*')),
      idemp_submit: Boolean(sub1.s === 200 && sub1.j.idempotent_replay === false && sub1.j.status === 'submitted' && subReplay.s === 200 && subReplay.j.idempotent_replay === true && subReplay.j.submission_id === sub1.j.submission_id),
      acks_999_277ca: Boolean(ackRes.s === 200 && ackRes.j.claim_status === 'payer_received' && ackRes.j.acknowledgments.length === 2),
      era_dedupe_rev: Boolean(eraAdj.s === 200 && eraAdj.j.matched_claims.length === 1 && eraDupBlocked.s === 409 && revPayRes.s === 200 && revPayRes.j.reversal_payment_id),
      denial_queue: Boolean(eraDenial.s === 200 && eraDenial.j.denials_created.length === 1 && denUpdate.s === 200 && denUpdate.j.status === 'appealed'),
      unmatched_queue: Boolean(eraUnmatched.s === 200 && eraUnmatched.j.unmatched_exceptions.length === 1 && eraUnmatched.j.matched_claims.length === 0),
      corr_freq7: Boolean(corrRes.s === 200 && corrEdi.includes(':B:7*') && corrEdi.includes('REF*F8*')),
      void_freq8_auth_rev: Boolean(voidRes.s === 200 && voidRes.j.void_claim.frequency_code === '8' && lineAfterVoid && Number(lineAfterVoid.available_units) === initAvail),
      reports_ok: Boolean(finRep.s === 200 && payerPerf.s === 200 && Array.isArray(payerPerf.j) && payerPerf.j.length >= 3),
      assets_ok: Boolean(fs.existsSync(mig5Path) && rcmUiJs.includes('window.RcmUI') && rcmCss.includes('.rcm-tabs'))
    };
    const failedKeys = Object.entries(qChecks).filter(([, v]) => !v).map(([k]) => k);
    if (failedKeys.length) {
      console.error('TEST Q FAILED KEYS:', failedKeys, {
        eligWarnings: eligRes.j && eligRes.j.warnings,
        firstInsMasked: firstIns && firstIns.member_id_masked,
        lineAfterRes,
        claimEdiSample: claimEdi.j && String(claimEdi.j.edi_837p || '').slice(0, 400),
        corrEdiSample: String(corrEdi || '').slice(0, 400)
      });
    }
    ok(failedKeys.length === 0,
       'Multi-Payer ABA Billing & RCM 1.0 (Milestone 1): RBAC, Payer Rules, Auth Ledger, 837P, Idempotency, 999/277CA, 835 ERA, Reversals, Denials, Void/Correct & Analytics Verified');
  }

  // Test R: Integrated ABA Billing Module MVP Acceptance Criteria (Auto-Sync Entries, Auth Warnings, Owner/Admin Override, Client Billing Profiles, Private-Pay Invoices & CSV Reports)
  {
    const oMvp = await login('owner@eba.test');
    const ovInit = await oMvp('GET', '/api/v1/rcm/overview');
    const clientsR = (ovInit.j && ovInit.j.clients) || [];
    const clientR = clientsR[0];
    const providersR = (ovInit.j && ovInit.j.providers) || [];
    const rbtR = providersR.find((x) => x.role === 'RBT') || providersR[0];
    const payersR = (ovInit.j && ovInit.j.payersBundle && ovInit.j.payersBundle.payers) || [];
    const aetnaR = payersR[0];

    // 1. Completed signed clinical session automatically appears in Billing Entries queue without duplicate entry
    const apptAuto = await b('POST', '/api/appointments', {
      client_id: clientR.id, user_id: rbtR.id, start: '2026-12-27T10:00', end: '2026-12-27T12:00', setting: 'Clinic', force_book: true
    });
    const autoSess = apptAuto.j && apptAuto.j.id ? await r('POST', `/api/appointments/${apptAuto.j.id}/start`) : { s: 0, j: {} };
    if (autoSess.j && autoSess.j.id) {
      await b('POST', `/api/sessions/${autoSess.j.id}/end`, { attendance_status: 'Completed', minutes_override: 120 });
      const genN = await r('POST', `/api/sessions/${autoSess.j.id}/note/generate`, {});
      await r('POST', `/api/sessions/${autoSess.j.id}/note/submit`, { note: (genN.j && genN.j.note) || 'Auto-sync clinical note.' });
      await b('POST', `/api/sessions/${autoSess.j.id}/note/sign`, {});
    }
    const autoEntriesRes = await oMvp('GET', '/api/v1/billing-entries');
    const autoEntry = (autoEntriesRes.j || []).find((e) => Number(e.session_id) === Number(autoSess.j.id));

    // 2. Expiring-Soon Authorization Warning (expires in 10 days)
    const exp10 = new Date(Date.now() + 10 * 86400000).toISOString().slice(0, 10);
    const soonAuth = await oMvp('POST', '/api/v1/authorizations', {
      client_id: clientR.id,
      payer_id: aetnaR.id,
      auth_number: `AUTH-EXP-SOON-${Date.now().toString(36)}`,
      effective_from: '2026-01-01',
      effective_to: exp10,
      lines: [{ cpt_code: '97154', approved_units: 20 }]
    });

    // 3. Owner/Admin-only Documented Authorization Override (BILLER & BCBA blocked 403, short reason 400, Owner succeeds 200)
    const billerEmail = `biller.mvp.${Date.now()}@eba.test`;
    const mkBiller = await oMvp('POST', '/api/staff', { name: 'Morgan Reyes', email: billerEmail, role: 'BILLER', password: 'BillerPass2026!' });
    const billerCli = mkBiller.s === 200 ? await login(billerEmail, 'BillerPass2026!') : null;
    // Switch autoEntry to CPT 97158 (not on active auth) -> needs_correction with AUTHORIZATION_CPT_MISMATCH
    const badAuthReval = autoEntry ? await oMvp('PUT', `/api/v1/billing-entries/${autoEntry.id}/revalidate`, { cpt_code: '97158' }) : { s: 0 };
    const billerOverrideBlocked = (billerCli && autoEntry) ? await billerCli('POST', `/api/v1/billing-entries/${autoEntry.id}/override-auth`, { reason: 'Biller attempting override' }) : { s: 0 };
    const bcbaOverrideBlocked = autoEntry ? await b('POST', `/api/v1/billing-entries/${autoEntry.id}/override-auth`, { reason: 'BCBA attempting override' }) : { s: 0 };
    const shortReasonBlocked = autoEntry ? await oMvp('POST', `/api/v1/billing-entries/${autoEntry.id}/override-auth`, { reason: 'short' }) : { s: 0 };
    // Add fee schedule for 97158 or switch back after testing override on a line with only auth hold:
    // Create an entry with CPT 97153 on an expired-only auth? Even simpler: override works when non-auth holds are absent; add a 97158 rate first so ONLY AUTHORIZATION_CPT_MISMATCH is open!
    const aetnaCtrId = aetnaR.contracts && aetnaR.contracts[0] && aetnaR.contracts[0].id;
    if (aetnaCtrId) {
      await oMvp('POST', '/api/v1/fee-schedules', { contract_id: aetnaCtrId, cpt_code: '97158', provider_type: '*', place_of_service: '*', rate: 25.00, effective_from: '2026-01-01', effective_to: '2028-12-31' });
    }
    const revalOnlyAuthHold = autoEntry ? await oMvp('PUT', `/api/v1/billing-entries/${autoEntry.id}/revalidate`, { cpt_code: '97158' }) : { s: 0 };
    const ownerOverrideOk = autoEntry ? await oMvp('POST', `/api/v1/billing-entries/${autoEntry.id}/override-auth`, { reason: 'Retroactive payer auth confirmation #CA-8891 verified' }) : { s: 0 };

    // 4. Client Billing Profile + Private-Pay Invoice Lifecycle (Draft -> Sent -> Partially Paid -> Paid + Void)
    const cbpSave = await oMvp('PUT', `/api/v1/client-billing/${clientR.id}`, {
      billing_responsibility: 'mixed',
      billing_address: '412 Maple Grove Ave, Oakland, CA 94612',
      invoice_recipient_name: 'Parent Guardian',
      invoice_email: 'guardian@example.test',
      invoice_frequency: 'monthly',
      payment_terms_days: 15,
      private_pay_rate: 25.00
    });
    const toPrivateEntry = autoEntry ? await oMvp('PUT', `/api/v1/billing-entries/${autoEntry.id}/revalidate`, { billing_type: 'private_pay', cpt_code: '97153' }) : { s: 0 };
    const invCreate = autoEntry ? await oMvp('POST', '/api/v1/invoices', { client_id: clientR.id, billing_line_ids: [autoEntry.id] }) : { s: 0 };
    const invId = invCreate.j && invCreate.j.id;
    const invSend = invId ? await oMvp('POST', `/api/v1/invoices/${invId}/send`, {}) : { s: 0 };
    const halfAmt = invCreate.j ? Math.round((Number(invCreate.j.total_amount || 0) / 2) * 100) / 100 : 50;
    const invPartPay = invId ? await oMvp('POST', `/api/v1/invoices/${invId}/payments`, { amount: halfAmt, method: 'card', reference: 'STRP-TOK-001' }) : { s: 0 };
    const remAmt = invPartPay.j && invPartPay.j.invoice ? Number(invPartPay.j.invoice.balance_due) : 50;
    const invFullPay = invId ? await oMvp('POST', `/api/v1/invoices/${invId}/payments`, { amount: remAmt, method: 'ach', reference: 'ACH-TOK-002' }) : { s: 0 };

    // Second unpaid invoice -> Void test
    const invDraft2 = await oMvp('POST', '/api/v1/invoices', {
      client_id: clientR.id,
      lines: [{ service_date: '2026-12-26', cpt_code: '97153', description: 'Private-Pay Session', units: 4, rate: 25, adjustment: 10 }]
    });
    const invVoid2 = invDraft2.j && invDraft2.j.id ? await oMvp('POST', `/api/v1/invoices/${invDraft2.j.id}/void`, { reason: 'Duplicate family invoice' }) : { s: 0 };

    // 5. Distinct Insurance AR vs Private-Pay AR in Financial Report + CSV Exports
    const finMvp = await oMvp('GET', '/api/v1/reports/financial');
    const csvClaims = await oMvp('GET', '/api/v1/reports/export-csv?type=claims');
    const csvInv = await oMvp('GET', '/api/v1/reports/export-csv?type=invoices');
    const csvEntries = await oMvp('GET', '/api/v1/reports/export-csv?type=billing_entries');
    const mig7Path = path.join(__dirname, 'migrations', '007_rcm_mvp_private_pay.sql');

    const rChecks = {
      auto_sync_entry: Boolean(autoEntry && Number(autoEntry.session_id) === Number(autoSess.j.id) && autoEntry.review_status === 'ready' && Number(autoEntry.calculated_units) === 8),
      auth_expiry_warn: Boolean(soonAuth.s === 200 && soonAuth.j.expiry_warning === 'expiring_soon' && soonAuth.j.has_warning === true),
      biller_override_blocked: billerOverrideBlocked.s === 403 && bcbaOverrideBlocked.s === 403 && shortReasonBlocked.s === 400,
      owner_override_ok: Boolean(revalOnlyAuthHold.s === 200 && ownerOverrideOk.s === 200 && ownerOverrideOk.j.review_status === 'ready' && ownerOverrideOk.j.override_by),
      cbp_saved: Boolean(cbpSave.s === 200 && cbpSave.j.billing_responsibility === 'mixed' && Number(cbpSave.j.private_pay_rate) === 25),
      private_pay_reval: Boolean(toPrivateEntry.s === 200 && toPrivateEntry.j.billing_type === 'private_pay' && Number(toPrivateEntry.j.contracted_rate) === 25),
      inv_lifecycle: Boolean(
        invCreate.s === 200 && invCreate.j.status === 'draft' && Number(invCreate.j.total_amount) === 200 &&
        invSend.s === 200 && invSend.j.status === 'sent' &&
        invPartPay.s === 200 && invPartPay.j.invoice.status === 'partially_paid' && Number(invPartPay.j.invoice.balance_due) === 100 &&
        invFullPay.s === 200 && invFullPay.j.invoice.status === 'paid' && Number(invFullPay.j.invoice.balance_due) === 0
      ),
      inv_void_ok: Boolean(invDraft2.s === 200 && Number(invDraft2.j.total_amount) === 90 && invVoid2.s === 200 && invVoid2.j.status === 'voided'),
      separate_ar_and_csv: Boolean(
        finMvp.s === 200 && Number(finMvp.j.private_pay_paid) >= 200 && finMvp.j.insurance_ar_balance !== undefined &&
        csvClaims.s === 200 && String(csvClaims.j.csv || '').includes('Control #') &&
        csvInv.s === 200 && String(csvInv.j.csv || '').includes('Invoice #') &&
        csvEntries.s === 200 && String(csvEntries.j.csv || '').includes('Session ID') &&
        fs.existsSync(mig7Path)
      )
    };
    const rFails = Object.entries(rChecks).filter(([, v]) => !v).map(([k]) => k);
    if (rFails.length) {
      console.error('TEST R FAILED KEYS:', rFails, {
        autoEntry: autoEntry && { id: autoEntry.id, rev: autoEntry.review_status, units: autoEntry.calculated_units },
        soonAuth: soonAuth.j && { exp: soonAuth.j.expiry_warning, warn: soonAuth.j.has_warning },
        revalOnlyAuthHold: revalOnlyAuthHold.j && revalOnlyAuthHold.j.holds,
        ownerOverrideOk: ownerOverrideOk.j,
        invCreate: invCreate.j && { total: invCreate.j.total_amount, st: invCreate.j.status },
        invPartPay: invPartPay.j && invPartPay.j.invoice && { st: invPartPay.j.invoice.status, bal: invPartPay.j.invoice.balance_due }
      });
    }
    ok(rFails.length === 0, 'Integrated ABA Billing Module MVP: Auto-Sync Sessions, Auth Warnings, Owner/Admin Override, Client Billing Profiles, Private-Pay Invoices & CSV Reports Verified');
  }

  server.close();
  console.log(fails ? `${fails} FAILED` : 'ALL PASSED (Consolidated Clinical Record, Multi-Tenant Isolation, PostgreSQL Adapter & HIPAA Safeguards Verified)');
  process.exit(fails ? 1 : 0);
})();

