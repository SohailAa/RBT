(function (global) {
  'use strict';

  const DEFAULT_ABLLS_DOMAINS = [
    { code: 'A', name: 'Cooperation & Reinforcer Effectiveness', maxItems: 19, row: 1 },
    { code: 'B', name: 'Visual Performance', maxItems: 27, row: 1 },
    { code: 'C', name: 'Receptive Language', maxItems: 57, row: 1 },
    { code: 'D', name: 'Imitation', maxItems: 27, row: 1 },
    { code: 'E', name: 'Vocal Imitation', maxItems: 20, row: 1 },
    { code: 'F', name: 'Requests (Mands)', maxItems: 29, row: 1 },
    { code: 'G', name: 'Labeling (Tacts)', maxItems: 47, row: 1 },
    { code: 'H', name: 'Intraverbals', maxItems: 49, row: 1 },
    { code: 'I', name: 'Spontaneous Vocalizations', maxItems: 9, row: 1 },
    { code: 'J', name: 'Syntax & Grammar', maxItems: 20, row: 2 },
    { code: 'K', name: 'Play & Leisure', maxItems: 15, row: 2 },
    { code: 'L', name: 'Social Interaction', maxItems: 34, row: 2 },
    { code: 'M', name: 'Group Instruction', maxItems: 12, row: 2 },
    { code: 'N', name: 'Classroom Routines', maxItems: 10, row: 2 },
    { code: 'P', name: 'Generalized Responding', maxItems: 6, row: 2 },
    { code: 'Q', name: 'Reading', maxItems: 17, row: 2 },
    { code: 'R', name: 'Math', maxItems: 29, row: 2 }
  ];

  const MASTERED_SECTIONS = [
    'BEHAVIOR MANAGEMENT GOALS',
    'LANGUAGE AND COMMUNICATION GOALS',
    'ADAPTIVE FUNCTIONING AND SELF-HELP GOALS',
    'PARENT/CAREGIVER TRAINING'
  ];

  const CURRENT_SECTIONS = [
    'BEHAVIOR MANAGEMENT GOALS',
    'LANGUAGE AND COMMUNICATION GOALS',
    'SOCIAL INTERACTION GOALS',
    'ADAPTIVE FUNCTIONING AND SELF-HELP GOALS',
    'PARENT/CAREGIVER TRAINING'
  ];

  const STATUS_OPTIONS = [
    { key: 'new', label: 'New objective' },
    { key: 'mastered', label: 'Mastered' },
    { key: 'continue', label: 'Current objective—continue as written' },
    { key: 'modify', label: 'Current objective—modify' },
    { key: 'discontinue', label: 'Discontinue' }
  ];

  function escHtml(v) {
    return String(v ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function sumScores(scores, domains) {
    return (domains || DEFAULT_ABLLS_DOMAINS).reduce((s, d) => s + Math.max(0, Math.min(d.maxItems, Number(scores && scores[d.code]) || 0)), 0);
  }

  function renderStatusCheckboxes(selectedKey, interactiveAttr) {
    const sel = String(selectedKey || 'continue').toLowerCase();
    return `<div class="reauth-check-row">${STATUS_OPTIONS.map((opt) => {
      const checked = opt.key === sel;
      if (interactiveAttr) {
        return `<label class="reauth-check-item is-interactive ${checked ? 'is-checked' : ''}">
          <input type="radio" name="${escHtml(interactiveAttr)}" value="${opt.key}" ${checked ? 'checked' : ''} data-reauth-status="${escHtml(interactiveAttr)}">
          <span>${escHtml(opt.label)}</span>
        </label>`;
      }
      return `<span class="reauth-check-item ${checked ? 'is-checked' : ''}">
        <span class="reauth-box">${checked ? '&#9745;' : '&#9744;'}</span>
        <span>${escHtml(opt.label)}</span>
      </span>`;
    }).join('')}</div>`;
  }

  // Exact least-squares linear trendline + data points clinical chart (matches pages 3–23)
  function renderClinicalTrendGraphSvg(graph) {
    if (!graph || !Array.isArray(graph.points) || !graph.points.length) return '';
    const pts = graph.points;
    const W = 680;
    const H = 250;
    const padL = 56;
    const padR = 24;
    const padT = 30;
    const padB = 62;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;
    const maxDataVal = Math.max(...pts.map((p) => Number(p.value) || 0), 1);
    const yMax = Math.max(Number(graph.yMax) || 100, Math.ceil(maxDataVal * 1.15));
    const yTicks = 5;

    const xFor = (i) => padL + (pts.length === 1 ? plotW / 2 : (i / (pts.length - 1)) * plotW);
    const yFor = (val) => padT + plotH - (Math.max(0, Math.min(yMax, Number(val) || 0)) / yMax) * plotH;

    // Linear regression trendline y = a + b*x
    const n = pts.length;
    let sumX = 0; let sumY = 0; let sumXY = 0; let sumXX = 0;
    for (let i = 0; i < n; i++) {
      const y = Number(pts[i].value) || 0;
      sumX += i; sumY += y; sumXY += i * y; sumXX += i * i;
    }
    const denom = (n * sumXX - sumX * sumX) || 1;
    const slope = (n * sumXY - sumX * sumY) / denom;
    const intercept = (sumY - slope * sumX) / n;

    const dataPoly = pts.map((p, i) => `${xFor(i).toFixed(1)},${yFor(p.value).toFixed(1)}`).join(' ');
    const trendPts = pts.map((p, i) => ({
      x: xFor(i),
      y: yFor(Math.max(0, Math.min(yMax, intercept + slope * i)))
    }));
    const trendPoly = trendPts.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ');

    const yGridLines = [];
    for (let t = 0; t <= yTicks; t++) {
      const v = Math.round((yMax / yTicks) * t);
      const y = yFor(v);
      yGridLines.push(`
        <line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}" stroke="#e2e8f0" stroke-width="1"/>
        <line x1="${padL - 4}" y1="${y.toFixed(1)}" x2="${padL}" y2="${y.toFixed(1)}" stroke="#334155" stroke-width="1"/>
        <text x="${padL - 8}" y="${(y + 3.5).toFixed(1)}" text-anchor="end" font-size="10" font-family="IBM Plex Mono, monospace" fill="#334155">${v}</text>
      `);
    }

    const stepX = Math.max(1, Math.ceil(pts.length / 10));
    const xTicks = pts.map((p, i) => {
      if (i % stepX !== 0 && i !== pts.length - 1) return '';
      const x = xFor(i);
      return `
        <line x1="${x.toFixed(1)}" y1="${padT + plotH}" x2="${x.toFixed(1)}" y2="${padT + plotH + 4}" stroke="#334155" stroke-width="1"/>
        <text x="${x.toFixed(1)}" y="${padT + plotH + 16}" text-anchor="middle" font-size="9" font-family="IBM Plex Mono, monospace" fill="#475569">${escHtml(p.date)}</text>
      `;
    }).join('');

    const phaseLinesHtml = (graph.phaseLines || []).map((pl) => {
      const idx = Math.max(0, Math.min(pts.length - 1, Number(pl.index) || 0));
      const x = xFor(idx);
      return `
        <line x1="${x.toFixed(1)}" y1="${padT}" x2="${x.toFixed(1)}" y2="${padT + plotH}" stroke="#047857" stroke-width="1.3" stroke-dasharray="4 3"/>
        <text x="${(x + 4).toFixed(1)}" y="${padT + 12}" font-size="9.5" font-weight="600" font-family="Inter, sans-serif" fill="#065f46">${escHtml(pl.label || '')}</text>
      `;
    }).join('');

    const dataSquares = pts.map((p, i) => {
      const x = xFor(i);
      const y = yFor(p.value);
      return `<rect x="${(x - 3.3).toFixed(1)}" y="${(y - 3.3).toFixed(1)}" width="6.6" height="6.6" fill="#0f172a"><title>${escHtml(p.date)}: ${escHtml(p.value)}</title></rect>`;
    }).join('');

    const trendDots = trendPts.map((tp) => `<circle cx="${tp.x.toFixed(1)}" cy="${tp.y.toFixed(1)}" r="2.7" fill="#047857"/>`).join('');

    // Horizontal dashed Period Average line with exact numeric label on the right edge (matches clinical Protest Summary graph)
    let avgLineHtml = '';
    if (graph.averageLine && Number.isFinite(Number(graph.averageLine.value))) {
      const avgY = yFor(Number(graph.averageLine.value));
      const avgLbl = graph.averageLine.label || String(graph.averageLine.value);
      avgLineHtml = `
        <line x1="${padL}" y1="${avgY.toFixed(1)}" x2="${W - padR}" y2="${avgY.toFixed(1)}" stroke="#059669" stroke-width="1.35" stroke-dasharray="4 3"/>
        <rect x="${W - padR - 46}" y="${(avgY - 12).toFixed(1)}" width="44" height="14" rx="3" fill="#ecfdf5" stroke="#a7f3d0" stroke-width="0.8"/>
        <text x="${W - padR - 24}" y="${(avgY - 2).toFixed(1)}" text-anchor="middle" font-size="9" font-weight="700" font-family="IBM Plex Mono, monospace" fill="#065f46">${escHtml(avgLbl)}</text>
      `;
    }

    let targetLineHtml = '';
    if (graph.targetLine && Number.isFinite(Number(graph.targetLine.value))) {
      const tgtY = yFor(Number(graph.targetLine.value));
      const tgtLbl = graph.targetLine.label || `Target ${graph.targetLine.value}`;
      targetLineHtml = `
        <line x1="${padL}" y1="${tgtY.toFixed(1)}" x2="${W - padR}" y2="${tgtY.toFixed(1)}" stroke="#d97706" stroke-width="1" stroke-dasharray="2 3" opacity="0.75"/>
        <text x="${padL + 4}" y="${(tgtY - 3).toFixed(1)}" font-size="8.5" font-weight="600" font-family="IBM Plex Mono, monospace" fill="#b45309">${escHtml(tgtLbl)}</text>
      `;
    }

    return `
    <div class="reauth-graph-wrap">
      <svg viewBox="0 0 ${W} ${H}" class="reauth-graph-svg" role="img" aria-label="${escHtml(graph.title || 'Clinical progress graph')}">
        <rect x="0" y="0" width="${W}" height="${H}" fill="#ffffff"/>
        <text x="${(W / 2).toFixed(1)}" y="18" text-anchor="middle" font-size="11.5" font-weight="700" font-family="Plus Jakarta Sans, Inter, sans-serif" fill="#0f172a">${escHtml(graph.title || 'Progress Summary')}</text>
        ${yGridLines.join('')}
        ${targetLineHtml}
        ${avgLineHtml}
        <line x1="${padL}" y1="${padT}" x2="${padL}" y2="${padT + plotH}" stroke="#1e293b" stroke-width="1.2"/>
        <line x1="${padL}" y1="${padT + plotH}" x2="${W - padR}" y2="${padT + plotH}" stroke="#1e293b" stroke-width="1.2"/>
        ${phaseLinesHtml}
        <polyline fill="none" stroke="#1e293b" stroke-width="1.5" points="${dataPoly}"/>
        ${dataSquares}
        <polyline fill="none" stroke="#047857" stroke-width="2" stroke-dasharray="1 0" points="${trendPoly}"/>
        ${trendDots}
        ${xTicks}
        <text x="15" y="${(padT + plotH / 2).toFixed(1)}" text-anchor="middle" transform="rotate(-90 15 ${(padT + plotH / 2).toFixed(1)})" font-size="10.5" font-weight="600" font-family="Inter, sans-serif" fill="#1e293b">${escHtml(graph.yLabel || '% Correct Responding')}</text>
        <text x="${(padL + plotW / 2).toFixed(1)}" y="${H - 22}" text-anchor="middle" font-size="10.5" font-weight="600" font-family="Inter, sans-serif" fill="#1e293b">Date</text>
        <!-- Legend -->
        <rect x="${padL}" y="${H - 13}" width="7" height="7" fill="#0f172a"/>
        <text x="${padL + 11}" y="${H - 6}" font-size="9.5" font-family="Inter, sans-serif" fill="#334155">${escHtml(graph.seriesLabel || 'Data')}</text>
        <circle cx="${padL + 165}" cy="${H - 9.5}" r="3.2" fill="#047857"/>
        <line x1="${padL + 155}" y1="${H - 9.5}" x2="${padL + 175}" y2="${H - 9.5}" stroke="#047857" stroke-width="1.8"/>
        <text x="${padL + 180}" y="${H - 6}" font-size="9.5" font-family="Inter, sans-serif" fill="#334155">Trend</text>
        ${graph.averageLine ? `<line x1="${padL + 232}" y1="${H - 9.5}" x2="${padL + 252}" y2="${H - 9.5}" stroke="#059669" stroke-width="1.4" stroke-dasharray="4 2"/><text x="${padL + 257}" y="${H - 6}" font-size="9.5" font-family="Inter, sans-serif" fill="#065f46">Period Avg (${escHtml(graph.averageLine.label || graph.averageLine.value)})</text>` : ''}
        ${graph.annotation ? `<rect x="${W - 185}" y="${padT + 8}" width="155" height="20" rx="4" fill="#fffbeb" stroke="#f59e0b" stroke-width="1"/><text x="${W - 107}" y="${padT + 21}" text-anchor="middle" font-size="9" fill="#92400e">${escHtml(graph.annotation)}</text>` : ''}
      </svg>
    </div>`;
  }

  // Figure 1: Authentic Multi-Period Color-Coded ABLLS-R Skills Tracking Grid (2-Panel: A–I & J–R)
  function renderAbllsTrackingGridSvg(trackingPeriods, domains, clientName) {
    const domList = (Array.isArray(domains) && domains.length) ? domains : DEFAULT_ABLLS_DOMAINS;
    const periods = Array.isArray(trackingPeriods) ? trackingPeriods : [];
    const row1 = domList.filter((d) => d.row === 1);
    const row2 = domList.filter((d) => d.row === 2);

    const renderPanel = (panelDomains, panelTitle, showLegend) => {
      const maxRows = Math.max(...panelDomains.map((d) => d.maxItems), 20);
      const cellW = 46;
      const colGap = 24;
      const cellH = 5.6;
      const legendW = showLegend ? 168 : 24;
      const padT = 26;
      const padB = 42;
      const gridH = maxRows * cellH;
      const W = legendW + panelDomains.length * (cellW + colGap) + 18;
      const H = padT + gridH + padB;

      // Legend box (Assessor / Date / Color Code — matches Page 2 top-left!)
      let legendSvg = '';
      if (showLegend) {
        const rowsHtml = periods.map((p, idx) => {
          const y = 60 + idx * 17;
          return `
            <rect x="10" y="${y}" width="52" height="15" fill="#fff" stroke="#94a3b8" stroke-width="0.7"/>
            <text x="14" y="${y + 10.5}" font-size="7.5" font-family="IBM Plex Mono, monospace" fill="#0f172a">${escHtml((p.assessor || 'BCBA').slice(0, 8))}</text>
            <rect x="62" y="${y}" width="62" height="15" fill="#fff" stroke="#94a3b8" stroke-width="0.7"/>
            <text x="65" y="${y + 10.5}" font-size="7.5" font-family="IBM Plex Mono, monospace" fill="#0f172a">${escHtml((p.date || '').slice(0, 10))}</text>
            <rect x="124" y="${y}" width="32" height="15" fill="${escHtml(p.color || '#047857')}" stroke="#334155" stroke-width="0.7"/>
          `;
        }).join('');
        legendSvg = `
          <rect x="10" y="24" width="146" height="18" fill="#f8fafc" stroke="#64748b" stroke-width="0.8"/>
          <text x="15" y="36" font-size="8.2" font-weight="700" font-family="Inter, sans-serif" fill="#0f172a">Client: ${escHtml((clientName || 'Client').slice(0, 18))}</text>
          <rect x="10" y="45" width="52" height="15" fill="#e2e8f0" stroke="#64748b" stroke-width="0.7"/>
          <text x="14" y="55" font-size="7.3" font-weight="700" font-family="Inter, sans-serif" fill="#0f172a">Assessor</text>
          <rect x="62" y="45" width="62" height="15" fill="#e2e8f0" stroke="#64748b" stroke-width="0.7"/>
          <text x="66" y="55" font-size="7.3" font-weight="700" font-family="Inter, sans-serif" fill="#0f172a">Date</text>
          <rect x="124" y="45" width="32" height="15" fill="#e2e8f0" stroke="#64748b" stroke-width="0.7"/>
          <text x="127" y="55" font-size="7" font-weight="700" font-family="Inter, sans-serif" fill="#0f172a">Color</text>
          ${rowsHtml}
        `;
      }

      const colsSvg = panelDomains.map((dom, cIdx) => {
        const x = legendW + cIdx * (cellW + colGap);
        // Compute period fill for each item index 1..dom.maxItems
        const cells = [];
        for (let item = 1; item <= dom.maxItems; item++) {
          const y = padT + gridH - item * cellH;
          let fill = '#ffffff';
          for (let pIdx = 0; pIdx < periods.length; pIdx++) {
            const sc = Math.max(0, Math.min(dom.maxItems, Number(periods[pIdx] && periods[pIdx].scores && periods[pIdx].scores[dom.code]) || 0));
            if (item <= sc) {
              fill = periods[pIdx].color || '#047857';
              break;
            }
          }
          cells.push(`<rect x="${x}" y="${y.toFixed(1)}" width="${cellW}" height="${cellH.toFixed(1)}" fill="${escHtml(fill)}" stroke="#475569" stroke-width="0.45"/>`);
          if (item === 1 || item === dom.maxItems || item % 5 === 0) {
            cells.push(`<text x="${x - 3}" y="${(y + cellH - 1).toFixed(1)}" text-anchor="end" font-size="5.6" font-family="IBM Plex Mono, monospace" fill="#64748b">${dom.code}${item}</text>`);
          }
        }
        const latestScore = periods.length
          ? Math.max(0, Math.min(dom.maxItems, Number(periods[periods.length - 1].scores && periods[periods.length - 1].scores[dom.code]) || 0))
          : 0;
        const shortName = dom.name.split(' ').slice(0, 2).join(' ');
        return `
          ${cells.join('')}
          <text x="${(x + cellW / 2).toFixed(1)}" y="${padT + gridH + 13}" text-anchor="middle" font-size="8.5" font-weight="700" font-family="Inter, sans-serif" fill="#0f172a">${dom.code} (${latestScore}/${dom.maxItems})</text>
          <text x="${(x + cellW / 2).toFixed(1)}" y="${padT + gridH + 24}" text-anchor="middle" font-size="6.8" font-family="Inter, sans-serif" fill="#475569">${escHtml(shortName.slice(0, 14))}</text>
        `;
      }).join('');

      return `
      <div class="reauth-ablls-panel">
        <svg viewBox="0 0 ${W} ${H}" class="reauth-ablls-svg" role="img" aria-label="${escHtml(panelTitle)}">
          <rect x="0" y="0" width="${W}" height="${H}" fill="#ffffff" stroke="#cbd5e1" stroke-width="1"/>
          <text x="${(W / 2).toFixed(1)}" y="16" text-anchor="middle" font-size="10.5" font-weight="700" font-family="Plus Jakarta Sans, Inter, sans-serif" fill="#0f172a">${escHtml(panelTitle)}</text>
          ${legendSvg}
          ${colsSvg}
        </svg>
      </div>`;
    };

    return `
      <div class="reauth-ablls-wrap">
        ${renderPanel(row1, 'Assessment of Basic Language and Learning Skills (ABLLS-R) — Domains A–I', true)}
        ${renderPanel(row2, 'Assessment of Basic Language and Learning Skills (ABLLS-R) — Domains J–R', false)}
      </div>`;
  }

  function renderFormalReassessmentDocument(reportObj, abllsDomains) {
    const doms = (Array.isArray(abllsDomains) && abllsDomains.length) ? abllsDomains : DEFAULT_ABLLS_DOMAINS;
    const d = (reportObj && reportObj.data) || {};
    const h = d.header || {};
    const rh = d.recommendedHours || {};
    const asmt = d.assessment || {};
    const mastered = Array.isArray(d.masteredObjectives) ? d.masteredObjectives : [];
    const current = Array.isArray(d.currentGoals) ? d.currentGoals : [];
    const prefs = d.identifiedPreferences || {};
    const disch = d.dischargePlanning || {};
    const summ = d.summaryRecommendations || {};
    const cons = d.consent || {};
    const status = (reportObj && reportObj.status) || 'draft';

    const genderStr = String(h.gender || '').toLowerCase();
    const isMale = genderStr === 'male';
    const isFemale = genderStr === 'female';

    const renderMasteredSection = (groupName) => {
      const items = mastered.filter((m) => (m.domainGroup || 'LANGUAGE AND COMMUNICATION GOALS') === groupName);
      if (!items.length) return '';
      return `
        <div class="reauth-subbar">${escHtml(groupName)}</div>
        ${items.map((item) => `
          <div class="reauth-goal-block">
            <div class="reauth-target-title">Target Skill: ${escHtml(item.targetSkill)}</div>
            <p class="reauth-field"><b>Objective:</b> ${escHtml(item.objective)}</p>
            ${item.parentEngagement ? `<p class="reauth-field"><b>Parent Engagement:</b> ${escHtml(item.parentEngagement)}</p>` : ''}
            ${item.dateMastered ? `<p class="reauth-field"><b>Date Mastered:</b> ${escHtml(item.dateMastered)}</p>` : ''}
            ${item.outcomeNarrative ? `<p class="reauth-field"><b>Clinical Outcome:</b> ${escHtml(item.outcomeNarrative)}</p>` : ''}
            ${item.graph ? renderClinicalTrendGraphSvg(item.graph) : ''}
            ${renderStatusCheckboxes(item.statusOption || 'mastered')}
          </div>
        `).join('')}
      `;
    };

    const renderCurrentSection = (groupName) => {
      const items = current.filter((g) => (g.domainGroup || 'LANGUAGE AND COMMUNICATION GOALS') === groupName);
      if (!items.length) return '';
      return `
        <div class="reauth-subbar">${escHtml(groupName)}</div>
        ${items.map((item) => `
          <div class="reauth-goal-block">
            <div class="reauth-target-title">Target Skill: ${escHtml(item.targetSkill)}</div>
            <p class="reauth-field"><b>Objective:</b> ${escHtml(item.objective)}</p>
            ${item.isBehaviorGoal ? `
              <p class="reauth-field"><b>Treatment Plan:</b></p>
              ${item.operationalDefinition ? `<p class="reauth-field"><b>Operational Definition:</b> ${escHtml(item.operationalDefinition)}</p>` : ''}
              ${item.antecedentInterventions ? `<p class="reauth-field"><b>Antecedent Interventions:</b> ${escHtml(item.antecedentInterventions)}</p>` : ''}
              ${item.consequenceStrategies ? `<p class="reauth-field"><b>Consequence Strategies:</b> ${escHtml(item.consequenceStrategies)}</p>` : ''}
            ` : (item.treatmentPlan ? `<p class="reauth-field"><b>Treatment Plan:</b> ${escHtml(item.treatmentPlan)}</p>` : '')}
            ${item.parentEngagement ? `<p class="reauth-field"><b>Parent Engagement:</b> ${escHtml(item.parentEngagement)}</p>` : ''}
            ${item.baseline ? `<p class="reauth-field"><b>Baseline:</b> ${escHtml(item.baseline)}</p>` : ''}
            ${item.dataCollection ? `<p class="reauth-field"><b>Data Collection:</b> ${escHtml(item.dataCollection)}</p>` : ''}
            ${item.projectedMasteryDate ? `<p class="reauth-field"><b>Projected Timeline for Mastery:</b> Mastery of this goal is projected by ${escHtml(item.projectedMasteryDate)}.</p>` : ''}
            ${item.currentProgress ? `<p class="reauth-field"><b>Current Progress:</b> ${escHtml(item.currentProgress)}</p>` : ''}
            ${item.graph ? renderClinicalTrendGraphSvg(item.graph) : ''}
            ${renderStatusCheckboxes(item.statusOption || 'continue')}
          </div>
        `).join('')}
      `;
    };

    const statusTagHtml = status === 'submitted'
      ? '<span class="reauth-doc-stamp is-submitted">SUBMITTED TO PAYER</span>'
      : status === 'signed'
        ? `<span class="reauth-doc-stamp is-signed">BCBA SIGNED · ${escHtml(reportObj.bcba_signed_by || cons.bcbaName || '')}</span>`
        : '<span class="reauth-doc-stamp is-draft">DRAFT — PENDING BCBA REVIEW &amp; SIGNATURE</span>';

    return `
    <div class="reauth-paper" id="reauth_formal_document">
      <div class="reauth-paper-head">
        <div>
          <div class="reauth-paper-org">EFFECTIVE BEHAVIORAL APPROACH · CLINICAL DOCUMENTATION</div>
          <h2 class="reauth-paper-title">APPLIED BEHAVIOR ANALYSIS SERVICES<br>REASSESSMENT AND TREATMENT PLAN UPDATE</h2>
        </div>
        <div>${statusTagHtml}</div>
      </div>

      <!-- Page 1: Client Demographics Grid -->
      <div class="reauth-demo-grid">
        <div><b>Client:</b> ${escHtml(h.clientName || 'Client')}</div>
        <div><b>Client #:</b> <span class="mono">${escHtml(h.clientNumber || 'EBA-0001')}</span></div>
        <div><b>Gender:</b> <span>${isMale ? '&#9745;' : '&#9744;'} Male</span> &nbsp; <span>${isFemale ? '&#9745;' : '&#9744;'} Female</span>${(!isMale && !isFemale && h.gender) ? ` &nbsp; (${escHtml(h.gender)})` : ''}</div>
        <div><b>Date of Birth:</b> ${escHtml(h.dob || 'On file')}</div>
        <div><b>Language:</b> ${escHtml(h.language || 'English')}</div>
        <div><b>Age:</b> ${escHtml(h.ageDisplay || 'On file')}</div>
        <div class="span2"><b>Diagnosis:</b> ${escHtml(h.diagnosis || 'F84.0 Autism Spectrum Disorder')}</div>
        <div class="span2"><b>Family/Caregiver Contact:</b> ${escHtml(h.caregiverContact || 'On file')}</div>
        <div><b>Referring Provider:</b> ${escHtml(h.referringProvider || 'On file')}</div>
        <div><b>Health Plan:</b> ${escHtml(h.healthPlan || 'On file')}</div>
        <div><b>Provider, Credential &amp; Number:</b> ${escHtml(h.providerName || '')}${h.providerCredentials ? `, ${escHtml(h.providerCredentials)}` : ''}</div>
        <div><b>Date of Report:</b> ${escHtml(h.reportDate || reportObj.report_date || '')}</div>
        <div><b>Reporting Period:</b> ${escHtml(h.periodStart || reportObj.period_start || '')} to ${escHtml(h.periodEnd || reportObj.period_end || '')}</div>
        <div><b>Next Review Due:</b> ${escHtml(h.nextReviewDate || reportObj.next_review_date || '')}</div>
      </div>

      <!-- Page 1: Recommended Hours & Units Table -->
      <table class="reauth-hours-table">
        <tbody>
          <tr>
            <td class="reauth-hours-label">Recommended BCBA Hours <span class="reauth-cpt">(CPT 97155)</span></td>
            <td>
              <div>Hours per month: <b>${Number(rh.bcbaHoursPerMonth) || 0} hours per month</b></div>
              <div>Units per month: <b>${Number(rh.bcbaUnitsPerMonth) || 0} units per month</b></div>
            </td>
          </tr>
          <tr>
            <td class="reauth-hours-label">Recommended Registered Behavior Technician Hours <span class="reauth-cpt">(CPT 97153)</span></td>
            <td>
              <div>Hours per week: <b>${Number(rh.rbtHoursPerWeek) || 0} hours per week</b></div>
              <div>Units per week: <b>${Number(rh.rbtUnitsPerWeek) || 0} units per week</b></div>
            </td>
          </tr>
          <tr>
            <td class="reauth-hours-label">Recommended Parent Training Hours <span class="reauth-cpt">(CPT 97156)</span></td>
            <td>
              <div>Sessions per month: <b>${Number(rh.parentSessionsPerMonth) || 0} visits per month</b></div>
              <div>Units per month: <b>${Number(rh.parentUnitsPerMonth) || 0} units per month</b></div>
            </td>
          </tr>
        </tbody>
      </table>

      <!-- Pages 1–2: Standardized Assessment & Multi-Period ABLLS-R Skills Tracking Grid -->
      <div class="reauth-box-card">
        <div class="reauth-box-heading">Assessment: ${escHtml(asmt.tool || 'ABLLS-R')}</div>
        <p class="reauth-field">${escHtml(asmt.description || '')}</p>
        <p class="reauth-field"><b>Figure 1.</b> ${escHtml(asmt.transitionNote || '')}</p>
        ${renderAbllsTrackingGridSvg(asmt.trackingPeriods, doms, h.clientName)}
        <div style="margin-top:10px">
          <div style="font-weight:700;font-size:0.86rem;margin-bottom:4px">${escHtml(asmt.tool || 'ABLLS-R')} Result Summary:</div>
          <ul style="margin:0;padding-left:20px;font-size:0.85rem;line-height:1.55">
            <li>${escHtml(asmt.resultSummary || '')}</li>
          </ul>
        </div>
      </div>

      <!-- Pages 3–12: MASTERED OBJECTIVES -->
      <div class="reauth-section-bar">MASTERED OBJECTIVES (${mastered.length})</div>
      ${mastered.length
        ? MASTERED_SECTIONS.map(renderMasteredSection).join('')
        : '<p class="reauth-empty">No objectives reached mastery criterion during this reporting period; all goals are documented in Current Treatment Goals below.</p>'}

      <!-- Pages 12–24: TREATMENT PLAN — CURRENT TREATMENT GOALS -->
      <div class="reauth-section-bar is-major">TREATMENT PLAN<br><span>CURRENT TREATMENT GOALS (${current.length})</span></div>
      ${current.length
        ? CURRENT_SECTIONS.map(renderCurrentSection).join('')
        : '<p class="reauth-empty">No active treatment goals configured yet.</p>'}

      <!-- Page 24: IDENTIFIED PREFERENCES -->
      <div class="reauth-boxed-section">
        <div class="reauth-boxed-head">IDENTIFIED PREFERENCES</div>
        <div class="reauth-boxed-body">
          <p class="reauth-field">${escHtml(prefs.note || '')}</p>
          <p class="reauth-field"><b>Tangible:</b> ${escHtml(prefs.tangible || 'None specified')}</p>
          <p class="reauth-field"><b>Social:</b> ${escHtml(prefs.social || 'None specified')}</p>
          <p class="reauth-field"><b>Edibles / Sensory:</b> ${escHtml(prefs.ediblesSensory || 'None specified')}</p>
        </div>
      </div>

      <!-- Page 24: DISCHARGE PLANNING -->
      <div class="reauth-boxed-section">
        <div class="reauth-boxed-head">DISCHARGE PLANNING</div>
        <div class="reauth-boxed-body">
          <div style="font-size:0.82rem;color:#475569;margin-bottom:8px">Client, caregiver, and treatment team goals and expectations of treatment/services prior to discharge:</div>
          <ul style="margin:0 0 12px;padding-left:20px;font-size:0.85rem;line-height:1.55">
            <li>${escHtml(disch.criteria || '')}</li>
          </ul>
          <div class="reauth-discharge-checks">
            <div><b>Client</b> <span class="reauth-box">${!disch.milestonesMet ? '&#9745;' : '&#9744;'}</span> has <i>not</i> met sufficient milestones to initiate discharge at this time.</div>
            <div style="margin-top:6px;padding-left:44px"><span class="reauth-box">${disch.milestonesMet ? '&#9745;' : '&#9744;'}</span> <i>has</i> met sufficient milestones to initiate discharge plan.</div>
          </div>
        </div>
      </div>

      <!-- Page 25: SUMMARY AND RECOMMENDATIONS -->
      <div class="reauth-boxed-section">
        <div class="reauth-boxed-head">SUMMARY AND RECOMMENDATIONS</div>
        <div class="reauth-boxed-body">
          <div style="font-weight:700;font-size:0.84rem;margin-bottom:6px">Summary of client needs and associated target objectives:</div>
          <ul style="margin:0 0 10px;padding-left:20px;font-size:0.85rem;line-height:1.55">
            <li>${escHtml(summ.summaryText || '')}</li>
          </ul>
          <p class="reauth-field">${escHtml(summ.implementationText || '')}</p>
          <p class="reauth-field">${escHtml(summ.additionalObjectivesText || '')}</p>
          <p class="reauth-field">${escHtml(summ.activeParticipationText || '')}</p>
          <div style="margin-top:16px;font-weight:700;font-size:0.86rem">${escHtml(summ.clinicianSignatureLine || h.providerName || '')}</div>
          <div class="reauth-sig-blank"></div>
        </div>
      </div>

      <!-- Pages 25–26: CONSENT & SIGNATURES -->
      <div class="reauth-boxed-section">
        <div class="reauth-boxed-head">CONSENT</div>
        <div class="reauth-boxed-body">
          <p class="reauth-field">${escHtml(cons.statement || '')}</p>
          <div class="reauth-sig-grid">
            <div class="reauth-sig-row">
              <span>Signature of Behavior Analyst:</span>
              <span class="reauth-sig-line">${status !== 'draft' ? `<b>${escHtml(reportObj.bcba_signed_by || cons.bcbaName || '')}</b> <i style="color:#047857;font-size:0.75rem">(Electronically Signed)</i>` : escHtml(cons.bcbaName || '')}</span>
              <span>Date:</span>
              <span class="reauth-date-line">${escHtml(cons.bcbaDate || (reportObj.bcba_signed_at ? reportObj.bcba_signed_at.slice(0, 10) : ''))}</span>
            </div>
            <div class="reauth-sig-row">
              <span>Signature of Registered Behavior Technician (RBT):</span>
              <span class="reauth-sig-line">${escHtml(cons.rbt1Name || '')}</span>
              <span>Date:</span>
              <span class="reauth-date-line">${escHtml(cons.rbt1Date || '')}</span>
            </div>
            <div class="reauth-sig-row">
              <span>Signature of Registered Behavior Technician (RBT):</span>
              <span class="reauth-sig-line">${escHtml(cons.rbt2Name || '')}</span>
              <span>Date:</span>
              <span class="reauth-date-line">${escHtml(cons.rbt2Date || '')}</span>
            </div>
            <div class="reauth-sig-row">
              <span>Signature of Parent/Caregiver:</span>
              <span class="reauth-sig-line">${escHtml(cons.caregiver1Name || '')}</span>
              <span>Date:</span>
              <span class="reauth-date-line">${escHtml(cons.caregiver1Date || '')}</span>
            </div>
            <div class="reauth-sig-row">
              <span>Signature of Parent/Caregiver:</span>
              <span class="reauth-sig-line">${escHtml(cons.caregiver2Name || '')}</span>
              <span>Date:</span>
              <span class="reauth-date-line">${escHtml(cons.caregiver2Date || '')}</span>
            </div>
            <div class="reauth-sig-row">
              <span>Other / Referring Provider:</span>
              <span class="reauth-sig-line">${escHtml(cons.otherName || '')}</span>
              <span>Date:</span>
              <span class="reauth-date-line">${escHtml(cons.otherDate || '')}</span>
            </div>
          </div>
        </div>
      </div>

      <div class="reauth-paper-foot">
        <span>Effective Behavioral Approach · HIPAA Clinical Record</span>
        <span>ABA SERVICES REASSESSMENT AND TREATMENT PLAN UPDATE</span>
      </div>
    </div>`;
  }

  function renderHistoryTimelineAndComparison(reports, selectedId, compareAId, compareBId, abllsDomains, canManage, canSign) {
    const list = Array.isArray(reports) ? reports : [];
    const doms = (Array.isArray(abllsDomains) && abllsDomains.length) ? abllsDomains : DEFAULT_ABLLS_DOMAINS;
    if (!list.length) {
      return `<div class="card" style="text-align:center;padding:30px">
        <div style="font-weight:700;color:var(--slate-800);margin-bottom:6px">No Saved Progress Reports or Reassessments Yet</div>
        <p style="font-size:0.84rem;color:var(--slate-500);margin:0 0 14px">Click <b>+ New Reassessment Draft</b> above to auto-generate and save this client's first documented ABA Services Reassessment &amp; Treatment Plan Update.</p>
      </div>`;
    }

    const repA = list.find((r) => Number(r.id) === Number(compareAId)) || list[0];
    const repB = list.find((r) => Number(r.id) === Number(compareBId)) || list[1] || null;

    const getLatestAblls = (rep) => {
      const tps = rep && rep.data && rep.data.assessment && Array.isArray(rep.data.assessment.trackingPeriods)
        ? rep.data.assessment.trackingPeriods : [];
      return tps.length ? (tps[tps.length - 1].scores || {}) : {};
    };

    const statusBadge = (st) => {
      if (st === 'submitted') return '<span class="tag approved">SUBMITTED</span>';
      if (st === 'signed') return '<span class="tag approved">BCBA SIGNED</span>';
      return '<span class="tag draft">DRAFT</span>';
    };

    let compareHtml = '';
    if (repA && repB && repA.id !== repB.id) {
      const scA = getLatestAblls(repA);
      const scB = getLatestAblls(repB);
      const totA = sumScores(scA, doms);
      const totB = sumScores(scB, doms);
      const abllsDiff = totA - totB;
      const mA = (repA.data && repA.data.metricsSnapshot) || {};
      const mB = (repB.data && repB.data.metricsSnapshot) || {};
      const hrA = (repA.data && repA.data.recommendedHours) || {};
      const hrB = (repB.data && repB.data.recommendedHours) || {};
      const mastDiff = (Number(mA.masteredCount) || 0) - (Number(mB.masteredCount) || 0);
      const rbtDiff = (Number(hrA.rbtHoursPerWeek) || 0) - (Number(hrB.rbtHoursPerWeek) || 0);

      compareHtml = `
      <div class="card" style="margin-top:14px;border-color:var(--primary-border)">
        <div class="flex-between" style="flex-wrap:wrap;gap:8px;margin-bottom:12px">
          <div>
            <h4 style="margin:0;color:var(--slate-900)">Longitudinal Progress Comparison Over Documented History</h4>
            <div style="font-size:0.78rem;color:var(--slate-500)">Comparing <b>${escHtml(repB.report_date)}</b> (Prior) → <b>${escHtml(repA.report_date)}</b> (Newer)</div>
          </div>
          <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;font-size:0.78rem">
            <select style="width:auto;margin:0;padding:4px 8px;font-size:0.78rem" onchange="act.setReauthCompare('b', this.value)">
              ${list.map((r) => `<option value="${r.id}" ${Number(r.id) === Number(repB.id) ? 'selected' : ''}>Prior: ${escHtml(r.report_date)} (v${r.version})</option>`).join('')}
            </select>
            <span>→</span>
            <select style="width:auto;margin:0;padding:4px 8px;font-size:0.78rem" onchange="act.setReauthCompare('a', this.value)">
              ${list.map((r) => `<option value="${r.id}" ${Number(r.id) === Number(repA.id) ? 'selected' : ''}>Newer: ${escHtml(r.report_date)} (v${r.version})</option>`).join('')}
            </select>
          </div>
        </div>
        <div class="grid" style="grid-template-columns:repeat(4,1fr);gap:10px;margin-bottom:14px">
          <div class="stat-card ${abllsDiff >= 0 ? 'ok' : ''}">
            <div class="stat-label">${escHtml(repA.assessment_tool || 'ABLLS-R')} Skills Mastered</div>
            <div class="stat">${totB} → ${totA}</div>
            <div class="stat-sub"><b>${abllsDiff >= 0 ? `+${abllsDiff}` : abllsDiff}</b> skills across 17 domains</div>
          </div>
          <div class="stat-card ok">
            <div class="stat-label">Mastered Objectives</div>
            <div class="stat">${Number(mB.masteredCount) || 0} → ${Number(mA.masteredCount) || 0}</div>
            <div class="stat-sub">${mastDiff >= 0 ? `+${mastDiff}` : mastDiff} period change</div>
          </div>
          <div class="stat-card">
            <div class="stat-label">Recommended RBT Hrs/Wk</div>
            <div class="stat">${Number(hrB.rbtHoursPerWeek) || 0} → ${Number(hrA.rbtHoursPerWeek) || 0}</div>
            <div class="stat-sub">${rbtDiff === 0 ? 'Maintained' : (rbtDiff > 0 ? `+${rbtDiff} hrs/wk` : `${rbtDiff} hrs/wk`)}</div>
          </div>
          <div class="stat-card">
            <div class="stat-label">Discharge Readiness</div>
            <div class="stat" style="font-size:1rem">${(repA.data && repA.data.dischargePlanning && repA.data.dischargePlanning.milestonesMet) ? 'Milestones Met' : 'Continue ABA'}</div>
            <div class="stat-sub">Next review: ${escHtml(repA.next_review_date || '6 mo')}</div>
          </div>
        </div>
        <div class="reauth-delta-grid">
          ${doms.map((dom) => {
            const vB = Math.max(0, Math.min(dom.maxItems, Number(scB[dom.code]) || 0));
            const vA = Math.max(0, Math.min(dom.maxItems, Number(scA[dom.code]) || 0));
            const pctB = Math.round((vB / dom.maxItems) * 100);
            const pctA = Math.round((vA / dom.maxItems) * 100);
            const diff = vA - vB;
            return `<div class="reauth-delta-row">
              <div class="flex-between" style="font-size:0.74rem;margin-bottom:3px">
                <span><b>${dom.code}</b> · ${escHtml(dom.name)}</span>
                <span class="mono">${vB} → <b>${vA}</b>/${dom.maxItems} ${diff > 0 ? `<b style="color:var(--ok)">(+${diff})</b>` : ''}</span>
              </div>
              <div class="reauth-delta-bar">
                <div class="reauth-delta-fill-new" style="width:${pctA}%"></div>
                <div class="reauth-delta-fill-old" style="width:${pctB}%"></div>
              </div>
            </div>`;
          }).join('')}
        </div>
      </div>`;
    }

    return `
      <div class="card" style="margin-bottom:0">
        <div class="flex-between" style="margin-bottom:10px;flex-wrap:wrap;gap:8px">
          <div>
            <h4 style="margin:0">Saved Progress Reports &amp; Reassessment History (${list.length})</h4>
            <div style="font-size:0.78rem;color:var(--slate-500)">Signed reports are locked as permanent medical documentation; clone any prior report to start the next 6-month cycle with carried-forward ABLLS-R period colors.</div>
          </div>
        </div>
        <div style="overflow-x:auto">
          <table>
            <thead>
              <tr>
                <th>Date &amp; Period</th>
                <th>Document Title &amp; Tool</th>
                <th>Recommended Hrs</th>
                <th>Progress Snapshot</th>
                <th>Status</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>
              ${list.map((rep) => {
                const isSel = Number(rep.id) === Number(selectedId);
                const m = (rep.data && rep.data.metricsSnapshot) || {};
                const hr = (rep.data && rep.data.recommendedHours) || {};
                const delta = rep.deltaFromPrior;
                return `<tr style="${isSel ? 'background:#ecfdf5' : ''}">
                  <td>
                    <div class="mono" style="font-weight:700">${escHtml(rep.report_date)}</div>
                    <div style="font-size:0.72rem;color:var(--slate-500)">${escHtml(rep.period_start)} → ${escHtml(rep.period_end)}</div>
                  </td>
                  <td>
                    <div style="font-weight:600;color:var(--slate-900)">${escHtml(rep.title)}</div>
                    <div style="font-size:0.73rem;color:var(--slate-500)">${escHtml(rep.assessment_tool)} · v${rep.version}${rep.bcba_signed_by ? ` · Signed by ${escHtml(rep.bcba_signed_by)}` : ''}</div>
                  </td>
                  <td style="font-size:0.78rem">
                    <div><b>${Number(hr.rbtHoursPerWeek) || 0}</b> RBT hrs/wk</div>
                    <div style="color:var(--slate-500)">${Number(hr.bcbaHoursPerMonth) || 0} BCBA hrs/mo · ${Number(hr.parentSessionsPerMonth) || 0} PT/mo</div>
                  </td>
                  <td style="font-size:0.78rem">
                    <div><b>${Number(m.masteredCount) || 0}</b> mastered · <b>${Number(m.activeCount) || 0}</b> active</div>
                    <div style="color:var(--slate-500)">
                      ${Number(m.abllsTotalMastered) || 0} skills
                      ${delta && delta.abllsDelta > 0 ? `<b style="color:var(--ok)">(+${delta.abllsDelta} vs prior)</b>` : ''}
                    </div>
                  </td>
                  <td>${statusBadge(rep.status)}</td>
                  <td>
                    <div style="display:flex;gap:5px;flex-wrap:wrap">
                      <button type="button" class="${isSel ? 'ok' : 'sec'}" style="padding:4px 9px;font-size:0.74rem" onclick="act.selectSavedReauthReport(${rep.id}, 'formal')">Open</button>
                      ${canManage && rep.status === 'draft' ? `<button type="button" class="sec" style="padding:4px 9px;font-size:0.74rem" onclick="act.selectSavedReauthReport(${rep.id}, 'edit')">Edit</button>` : ''}
                      ${canManage ? `<button type="button" class="sec" style="padding:4px 9px;font-size:0.74rem" onclick="act.cloneReauthReport(${rep.client_id}, ${rep.id})">Clone Next 6-Mo</button>` : ''}
                      <button type="button" class="sec" style="padding:4px 9px;font-size:0.74rem" onclick="act.printSavedReauthReport(${rep.id})">PDF</button>
                      ${canManage && rep.status === 'draft' ? `<button type="button" class="sec" style="padding:4px 8px;font-size:0.74rem;color:var(--bad)" onclick="act.deleteSavedReauthReport(${rep.id})">Delete</button>` : ''}
                    </div>
                  </td>
                </tr>`;
              }).join('')}
            </tbody>
          </table>
        </div>
      </div>
      ${compareHtml}
    `;
  }

  function renderReassessmentEditor(reportObj, abllsDomains) {
    if (!reportObj) return '';
    const doms = (Array.isArray(abllsDomains) && abllsDomains.length) ? abllsDomains : DEFAULT_ABLLS_DOMAINS;
    if (reportObj.status !== 'draft') {
      return `<div class="card" style="border-color:var(--ok-border);background:var(--ok-light)">
        <h4 style="margin:0 0 6px;color:#065f46">Signed Historical Record (Locked)</h4>
        <p style="margin:0 0 12px;font-size:0.84rem;color:#047857">This reassessment was clinically signed by <b>${escHtml(reportObj.bcba_signed_by || 'Supervising BCBA')}</b> and is preserved as an immutable document in client history. Clone it to create an editable draft you can customize before printing or exporting.</p>
        <button type="button" class="ok" onclick="act.cloneReauthReport(${reportObj.client_id}, ${reportObj.id})">Clone as Editable Draft &amp; Edit →</button>
      </div>`;
    }
    const d = reportObj.data || {};
    const h = d.header || {};
    const rh = d.recommendedHours || {};
    const asmt = d.assessment || {};
    const tps = Array.isArray(asmt.trackingPeriods) ? asmt.trackingPeriods : [];
    const curPeriod = tps.length ? tps[tps.length - 1] : { scores: {}, assessor: '', label: 'Current Reassessment' };
    const mastered = Array.isArray(d.masteredObjectives) ? d.masteredObjectives : [];
    const current = Array.isArray(d.currentGoals) ? d.currentGoals : [];
    const prefs = d.identifiedPreferences || {};
    const disch = d.dischargePlanning || {};
    const summ = d.summaryRecommendations || {};
    const cons = d.consent || {};

    const serializeGraphPoints = (gObj) => {
      const pts = gObj && Array.isArray(gObj.points) ? gObj.points : [];
      return pts.map((p) => `${p.date || ''}, ${p.value ?? 0}`).join('\n');
    };

    return `
    <div id="reauth_editor_form" data-report-id="${Number(reportObj.id)}">
      <div class="reauth-sticky-edit-bar">
        <div style="font-size:0.8rem;color:#ecfdf5">
          <b>Editing Draft:</b> Every field below flows straight into the Preview, Print PDF, and Word (.doc) export.
        </div>
        <div style="display:flex;gap:7px;flex-wrap:wrap">
          <button type="button" class="sec" style="padding:6px 11px;font-size:0.78rem;background:#fff" onclick="act.saveReauthDraft(${Number(reportObj.id)}, 'stay')">Save Draft</button>
          <button type="button" class="sec" style="padding:6px 11px;font-size:0.78rem;background:#fff" onclick="act.saveReauthDraft(${Number(reportObj.id)}, 'formal')">Save &amp; Preview</button>
          <button type="button" class="sec" style="padding:6px 11px;font-size:0.78rem;background:#fff" onclick="act.saveAndExportReauthWord(${Number(reportObj.id)})">Save &amp; Export Word (.doc)</button>
          <button type="button" class="ok" style="padding:6px 12px;font-size:0.78rem" onclick="act.saveAndPrintReauthPdf(${Number(reportObj.id)})">Save &amp; Print PDF</button>
        </div>
      </div>

      <div class="card">
        <h4 style="margin:0 0 8px">1. Report Header, Client Demographics &amp; Recommended Hours / Units</h4>
        <div class="row">
          <div><label>Document Title</label><input id="re_title" value="${escHtml(reportObj.title || '')}"></div>
          <div><label>Report Date</label><input id="re_date" type="date" value="${escHtml(h.reportDate || reportObj.report_date || '')}"></div>
        </div>
        <div class="row" style="grid-template-columns:repeat(3,1fr)">
          <div><label>Reporting Period Start</label><input id="re_pstart" type="date" value="${escHtml(h.periodStart || reportObj.period_start || '')}"></div>
          <div><label>Reporting Period End</label><input id="re_pend" type="date" value="${escHtml(h.periodEnd || reportObj.period_end || '')}"></div>
          <div><label>Next Reassessment Due</label><input id="re_next" type="date" value="${escHtml(h.nextReviewDate || reportObj.next_review_date || '')}"></div>
        </div>
        <div class="row" style="grid-template-columns:repeat(4,1fr)">
          <div><label>Client Name</label><input id="re_client_name" value="${escHtml(h.clientName || '')}"></div>
          <div><label>Client # / Member ID</label><input id="re_client_num" value="${escHtml(h.clientNumber || '')}"></div>
          <div><label>Date of Birth</label><input id="re_dob" type="date" value="${escHtml(h.dob || '')}"></div>
          <div><label>Age Display</label><input id="re_age" value="${escHtml(h.ageDisplay || '')}" placeholder="e.g. 5 years 4 months"></div>
        </div>
        <div class="row" style="grid-template-columns:repeat(4,1fr)">
          <div>
            <label>Gender</label>
            <select id="re_gender">
              ${['Female', 'Male', 'Non-binary', 'Not specified'].map((g) => `<option value="${g}" ${String(h.gender || 'Not specified') === g ? 'selected' : ''}>${g}</option>`).join('')}
            </select>
          </div>
          <div><label>Primary Language</label><input id="re_lang" value="${escHtml(h.language || 'English')}"></div>
          <div><label>Health Plan / Payer</label><input id="re_plan" value="${escHtml(h.healthPlan || '')}"></div>
          <div><label>Referring Provider</label><input id="re_ref" value="${escHtml(h.referringProvider || '')}"></div>
        </div>
        <div class="row">
          <div><label>Diagnosis (ICD-10)</label><input id="re_diag" value="${escHtml(h.diagnosis || '')}"></div>
          <div><label>Family / Caregiver Contact</label><input id="re_cg_contact" value="${escHtml(h.caregiverContact || '')}"></div>
        </div>
        <div class="row">
          <div><label>Provider Name</label><input id="re_prov_name" value="${escHtml(h.providerName || '')}"></div>
          <div><label>Provider Credentials &amp; License #</label><input id="re_prov_cred" value="${escHtml(h.providerCredentials || '')}"></div>
        </div>
        <div class="row" style="grid-template-columns:repeat(3,1fr);margin-top:8px;background:var(--slate-50);padding:10px 12px;border-radius:8px;border:1px solid var(--slate-200)">
          <div>
            <label>BCBA Hours / Month (CPT 97155)</label>
            <input id="re_bcba_hrs" type="number" min="0" max="120" value="${Number(rh.bcbaHoursPerMonth) || 0}" oninput="const u=document.getElementById('re_bcba_units');if(u)u.value=Math.max(0,(Number(this.value)||0)*4)">
            <label style="margin-top:4px;font-size:0.72rem;color:var(--slate-500)">BCBA Units / Month</label>
            <input id="re_bcba_units" type="number" min="0" max="480" value="${Number(rh.bcbaUnitsPerMonth) || (Number(rh.bcbaHoursPerMonth) || 0) * 4}">
          </div>
          <div>
            <label>RBT Hours / Week (CPT 97153)</label>
            <input id="re_rbt_hrs" type="number" min="0" max="50" value="${Number(rh.rbtHoursPerWeek) || 0}" oninput="const u=document.getElementById('re_rbt_units');if(u)u.value=Math.max(0,(Number(this.value)||0)*4)">
            <label style="margin-top:4px;font-size:0.72rem;color:var(--slate-500)">RBT Units / Week</label>
            <input id="re_rbt_units" type="number" min="0" max="200" value="${Number(rh.rbtUnitsPerWeek) || (Number(rh.rbtHoursPerWeek) || 0) * 4}">
          </div>
          <div>
            <label>Parent Training Visits / Mo (CPT 97156)</label>
            <input id="re_pt_sess" type="number" min="0" max="24" value="${Number(rh.parentSessionsPerMonth) || 0}" oninput="const u=document.getElementById('re_pt_units');if(u)u.value=Math.max(0,(Number(this.value)||0)*4)">
            <label style="margin-top:4px;font-size:0.72rem;color:var(--slate-500)">Parent Training Units / Month</label>
            <input id="re_pt_units" type="number" min="0" max="96" value="${Number(rh.parentUnitsPerMonth) || (Number(rh.parentSessionsPerMonth) || 0) * 4}">
          </div>
        </div>
      </div>

      <div class="card">
        <h4 style="margin:0 0 8px">2. Standardized Assessment &amp; Multi-Period Skills Tracking Grid (${escHtml(asmt.tool || 'ABLLS-R')})</h4>
        <div class="row" style="grid-template-columns:1fr 1fr 1fr">
          <div>
            <label>Assessment Instrument</label>
            <select id="re_tool">
              ${['ABLLS-R', 'VB-MAPP', 'AFLS', 'EFL', 'Vineland-3'].map((t) => `<option value="${t}" ${(asmt.tool || 'ABLLS-R') === t ? 'selected' : ''}>${t}</option>`).join('')}
            </select>
          </div>
          <div><label>Current Period Assessor Initials</label><input id="re_asmt_assessor" value="${escHtml(curPeriod.assessor || '')}" placeholder="e.g. D.R."></div>
          <div><label>Figure 1 / Transition Note</label><input id="re_asmt_note" value="${escHtml(asmt.transitionNote || '')}"></div>
        </div>
        <label>Assessment Instrument Description</label>
        <textarea id="re_asmt_desc" rows="2">${escHtml(asmt.description || '')}</textarea>
        <label>Assessment Result Summary (Strengths, Emerging Skills &amp; Barrier Behaviors)</label>
        <textarea id="re_asmt_sum" rows="3">${escHtml(asmt.resultSummary || '')}</textarea>
        <div style="font-size:0.76rem;font-weight:600;color:var(--slate-700);margin:10px 0 6px">Current Assessment Period Skills Count by Domain (Updates Figure 1 Grid &amp; History Deltas):</div>
        <div class="reauth-ablls-inputs">
          ${doms.map((dom) => {
            const curVal = Math.max(0, Math.min(dom.maxItems, Number(curPeriod.scores && curPeriod.scores[dom.code]) || 0));
            return `<div class="reauth-ablls-inp-cell">
              <label title="${escHtml(dom.name)}"><b>${dom.code}</b> <span style="color:var(--slate-400)">/${dom.maxItems}</span></label>
              <input type="number" min="0" max="${dom.maxItems}" data-ablls-code="${dom.code}" value="${curVal}">
            </div>`;
          }).join('')}
        </div>
      </div>

      <div class="card">
        <div class="flex-between" style="margin-bottom:8px;flex-wrap:wrap;gap:8px">
          <h4 style="margin:0">3. Mastered Objectives (${mastered.length})</h4>
          <button type="button" class="sec" style="padding:5px 10px;font-size:0.76rem" onclick="act.addReauthGoalItem(${Number(reportObj.id)}, 'mastered')">+ Add Mastered Objective</button>
        </div>
        ${mastered.map((m, idx) => `
          <div class="reauth-edit-goal" data-goal-list="mastered" data-goal-idx="${idx}">
            <div class="flex-between" style="margin-bottom:6px;gap:8px;flex-wrap:wrap">
              <div style="display:flex;gap:8px;align-items:center;flex:1;min-width:240px">
                <select data-gf="domainGroup" style="max-width:250px;margin:0;padding:4px 8px;font-size:0.78rem">
                  ${MASTERED_SECTIONS.map((s) => `<option value="${s}" ${m.domainGroup === s ? 'selected' : ''}>${s}</option>`).join('')}
                </select>
                <input data-gf="targetSkill" value="${escHtml(m.targetSkill || '')}" placeholder="Target Skill" style="margin:0;padding:5px 8px;font-size:0.82rem;font-weight:600">
              </div>
              <div style="display:flex;gap:5px">
                <button type="button" class="sec" style="padding:4px 8px;font-size:0.72rem" onclick="act.moveReauthGoalItem(${Number(reportObj.id)}, 'mastered', ${idx})">Move to Current ↓</button>
                <button type="button" class="sec" style="padding:4px 8px;font-size:0.72rem;color:var(--bad)" onclick="act.removeReauthGoalItem(${Number(reportObj.id)}, 'mastered', ${idx})">Remove</button>
              </div>
            </div>
            <label>Objective</label><textarea data-gf="objective" rows="2">${escHtml(m.objective || '')}</textarea>
            <div class="row">
              <div><label>Parent Engagement</label><input data-gf="parentEngagement" value="${escHtml(m.parentEngagement || '')}"></div>
              <div><label>Date Mastered &amp; Mastery Outcome</label><input data-gf="dateMastered" value="${escHtml(m.dateMastered || '')}"></div>
            </div>
            <label>Clinical Outcome / Generalization Note</label><input data-gf="outcomeNarrative" value="${escHtml(m.outcomeNarrative || '')}">
            <details style="margin:6px 0">
              <summary style="font-size:0.76rem;font-weight:600;color:var(--primary);cursor:pointer">Edit Chart Title, Dip Annotation &amp; Data Points (${m.graph && m.graph.points ? m.graph.points.length : 0} pts)</summary>
              <div class="row" style="margin-top:6px">
                <div><label>Chart Title</label><input data-gg="title" value="${escHtml((m.graph && m.graph.title) || `${m.targetSkill || 'Goal'} Summary`)}"></div>
                <div><label>Clinical Dip / Event Callout Note (Optional)</label><input data-gg="annotation" value="${escHtml((m.graph && m.graph.annotation) || '')}" placeholder="e.g. Irritated tooth impacted sessions"></div>
              </div>
              <label>Plotted Data Points (one per line: MM/DD/YY, Value)</label>
              <textarea data-gg="pointsText" rows="3" style="font-family:var(--font-mono);font-size:0.76rem" placeholder="01/15/26, 40&#10;02/01/26, 75&#10;02/15/26, 95">${escHtml(serializeGraphPoints(m.graph))}</textarea>
            </details>
            ${renderStatusCheckboxes(m.statusOption || 'mastered', `m_status_${idx}`)}
          </div>
        `).join('') || '<p style="font-size:0.8rem;color:var(--slate-500)">No mastered objectives in this draft yet.</p>'}
      </div>

      <div class="card">
        <div class="flex-between" style="margin-bottom:8px;flex-wrap:wrap;gap:8px">
          <h4 style="margin:0">4. Current Treatment Plan Goals (${current.length})</h4>
          <button type="button" class="sec" style="padding:5px 10px;font-size:0.76rem" onclick="act.addReauthGoalItem(${Number(reportObj.id)}, 'current')">+ Add Treatment Goal</button>
        </div>
        ${current.map((g, idx) => `
          <div class="reauth-edit-goal" data-goal-list="current" data-goal-idx="${idx}">
            <div class="flex-between" style="margin-bottom:6px;gap:8px;flex-wrap:wrap">
              <div style="display:flex;gap:8px;align-items:center;flex:1;min-width:240px">
                <select data-gf="domainGroup" style="max-width:250px;margin:0;padding:4px 8px;font-size:0.78rem">
                  ${CURRENT_SECTIONS.map((s) => `<option value="${s}" ${g.domainGroup === s ? 'selected' : ''}>${s}</option>`).join('')}
                </select>
                <input data-gf="targetSkill" value="${escHtml(g.targetSkill || '')}" placeholder="Target Skill" style="margin:0;padding:5px 8px;font-size:0.82rem;font-weight:600">
              </div>
              <div style="display:flex;gap:5px">
                <button type="button" class="sec" style="padding:4px 8px;font-size:0.72rem" onclick="act.moveReauthGoalItem(${Number(reportObj.id)}, 'current', ${idx})">Move to Mastered ↑</button>
                <button type="button" class="sec" style="padding:4px 8px;font-size:0.72rem;color:var(--bad)" onclick="act.removeReauthGoalItem(${Number(reportObj.id)}, 'current', ${idx})">Remove</button>
              </div>
            </div>
            <label>Objective</label><textarea data-gf="objective" rows="2">${escHtml(g.objective || '')}</textarea>
            ${g.isBehaviorGoal ? `
              <label>Operational Definition</label><textarea data-gf="operationalDefinition" rows="2">${escHtml(g.operationalDefinition || '')}</textarea>
              <div class="row">
                <div><label>Antecedent Interventions</label><textarea data-gf="antecedentInterventions" rows="2">${escHtml(g.antecedentInterventions || '')}</textarea></div>
                <div><label>Consequence Strategies</label><textarea data-gf="consequenceStrategies" rows="2">${escHtml(g.consequenceStrategies || '')}</textarea></div>
              </div>
            ` : `
              <label>Treatment Plan (Teaching Format, Prompting, Reinforcement &amp; Generalization)</label><textarea data-gf="treatmentPlan" rows="2">${escHtml(g.treatmentPlan || '')}</textarea>
            `}
            <div class="row">
              <div><label>Parent Engagement</label><input data-gf="parentEngagement" value="${escHtml(g.parentEngagement || '')}"></div>
              <div><label>Baseline</label><input data-gf="baseline" value="${escHtml(g.baseline || '')}"></div>
            </div>
            <div class="row">
              <div><label>Data Collection Method</label><input data-gf="dataCollection" value="${escHtml(g.dataCollection || '')}"></div>
              <div><label>Projected Timeline for Mastery</label><input data-gf="projectedMasteryDate" value="${escHtml(g.projectedMasteryDate || '')}"></div>
            </div>
            <label>Current Progress</label><textarea data-gf="currentProgress" rows="2">${escHtml(g.currentProgress || '')}</textarea>
            <details style="margin:6px 0">
              <summary style="font-size:0.76rem;font-weight:600;color:var(--primary);cursor:pointer">Edit Chart Title, Dip Annotation &amp; Data Points (${g.graph && g.graph.points ? g.graph.points.length : 0} pts)</summary>
              <div class="row" style="margin-top:6px">
                <div><label>Chart Title</label><input data-gg="title" value="${escHtml((g.graph && g.graph.title) || `${g.targetSkill || 'Goal'} Summary`)}"></div>
                <div><label>Clinical Dip / Event Callout Note (Optional)</label><input data-gg="annotation" value="${escHtml((g.graph && g.graph.annotation) || '')}" placeholder="e.g. Schedule break or illness note"></div>
              </div>
              <label>Plotted Data Points (one per line: MM/DD/YY, Value)</label>
              <textarea data-gg="pointsText" rows="3" style="font-family:var(--font-mono);font-size:0.76rem" placeholder="01/15/26, 35&#10;02/01/26, 60&#10;02/15/26, 72">${escHtml(serializeGraphPoints(g.graph))}</textarea>
            </details>
            ${renderStatusCheckboxes(g.statusOption || 'continue', `c_status_${idx}`)}
          </div>
        `).join('')}
      </div>

      <div class="card">
        <h4 style="margin:0 0 8px">5. Identified Preferences, Discharge Planning, Summary &amp; Consent Signatures</h4>
        <label>Preference Assessment Clinical Note</label>
        <textarea id="re_pref_note" rows="2">${escHtml(prefs.note || '')}</textarea>
        <div class="row" style="grid-template-columns:repeat(3,1fr)">
          <div><label>Tangible Preferences</label><input id="re_pref_tang" value="${escHtml(prefs.tangible || '')}"></div>
          <div><label>Social Preferences</label><input id="re_pref_soc" value="${escHtml(prefs.social || '')}"></div>
          <div><label>Edibles / Sensory</label><input id="re_pref_ed" value="${escHtml(prefs.ediblesSensory || '')}"></div>
        </div>
        <label>Discharge Planning Criteria</label>
        <textarea id="re_disch_crit" rows="3">${escHtml(disch.criteria || '')}</textarea>
        <div style="margin:8px 0 12px;font-size:0.84rem">
          <label style="display:inline-flex;align-items:center;gap:6px;cursor:pointer;margin-right:16px">
            <input type="radio" name="re_disch_met" value="0" ${!disch.milestonesMet ? 'checked' : ''} style="width:auto;margin:0">
            Client has <b>not</b> met sufficient milestones to initiate discharge
          </label>
          <label style="display:inline-flex;align-items:center;gap:6px;cursor:pointer">
            <input type="radio" name="re_disch_met" value="1" ${disch.milestonesMet ? 'checked' : ''} style="width:auto;margin:0">
            Client <b>has</b> met sufficient milestones to initiate discharge plan
          </label>
        </div>
        <label>Summary &amp; Medical Necessity Recommendations</label>
        <textarea id="re_sum_text" rows="3">${escHtml(summ.summaryText || '')}</textarea>
        <label>Implementation Plan Statement</label>
        <textarea id="re_sum_impl" rows="2">${escHtml(summ.implementationText || '')}</textarea>
        <div class="row">
          <div><label>Additional Objectives / Expectations Note</label><textarea id="re_sum_add" rows="2">${escHtml(summ.additionalObjectivesText || '')}</textarea></div>
          <div><label>Active Participation Statement</label><textarea id="re_sum_part" rows="2">${escHtml(summ.activeParticipationText || '')}</textarea></div>
        </div>
        <label>Clinician Signature Line</label>
        <input id="re_sum_sig" value="${escHtml(summ.clinicianSignatureLine || h.providerName || '')}">
        <label>Consent Statement</label>
        <textarea id="re_cons_stmt" rows="2">${escHtml(cons.statement || '')}</textarea>
        <div class="row" style="grid-template-columns:2fr 1fr 2fr 1fr">
          <div><label>Behavior Analyst Name</label><input id="re_c_bcba" value="${escHtml(cons.bcbaName || '')}"></div>
          <div><label>BCBA Date</label><input id="re_c_bcba_d" type="date" value="${escHtml(cons.bcbaDate || '')}"></div>
          <div><label>RBT 1 Name</label><input id="re_c_rbt1" value="${escHtml(cons.rbt1Name || '')}"></div>
          <div><label>RBT 1 Date</label><input id="re_c_rbt1_d" type="date" value="${escHtml(cons.rbt1Date || '')}"></div>
        </div>
        <div class="row" style="grid-template-columns:2fr 1fr 2fr 1fr">
          <div><label>RBT 2 Name</label><input id="re_c_rbt2" value="${escHtml(cons.rbt2Name || '')}"></div>
          <div><label>RBT 2 Date</label><input id="re_c_rbt2_d" type="date" value="${escHtml(cons.rbt2Date || '')}"></div>
          <div><label>Parent / Caregiver 1 Name</label><input id="re_c_cg1" value="${escHtml(cons.caregiver1Name || '')}"></div>
          <div><label>Caregiver 1 Date</label><input id="re_c_cg1_d" type="date" value="${escHtml(cons.caregiver1Date || '')}"></div>
        </div>
        <div class="row" style="grid-template-columns:2fr 1fr 2fr 1fr">
          <div><label>Parent / Caregiver 2 Name</label><input id="re_c_cg2" value="${escHtml(cons.caregiver2Name || '')}"></div>
          <div><label>Caregiver 2 Date</label><input id="re_c_cg2_d" type="date" value="${escHtml(cons.caregiver2Date || '')}"></div>
          <div><label>Other / Referring Provider</label><input id="re_c_other" value="${escHtml(cons.otherName || '')}"></div>
          <div><label>Other Date</label><input id="re_c_other_d" type="date" value="${escHtml(cons.otherDate || '')}"></div>
        </div>
        <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:14px;flex-wrap:wrap">
          <button type="button" class="sec" onclick="act.saveReauthDraft(${Number(reportObj.id)}, 'formal')">Save &amp; Preview Document</button>
          <button type="button" class="sec" onclick="act.saveAndExportReauthWord(${Number(reportObj.id)})">Save &amp; Export Word (.doc)</button>
          <button type="button" class="ok" onclick="act.saveAndPrintReauthPdf(${Number(reportObj.id)})">Save &amp; Print PDF</button>
        </div>
      </div>
    </div>`;
  }

  function collectEditorPayload(reportObj, abllsDomains) {
    const root = document.getElementById('reauth_editor_form');
    if (!root || !reportObj) return null;
    const doms = (Array.isArray(abllsDomains) && abllsDomains.length) ? abllsDomains : DEFAULT_ABLLS_DOMAINS;
    const nextData = JSON.parse(JSON.stringify(reportObj.data || {}));
    const gv = (id) => { const el = document.getElementById(id); return el ? el.value : ''; };

    const reportDate = gv('re_date') || reportObj.report_date;
    const periodStart = gv('re_pstart') || reportObj.period_start;
    const periodEnd = gv('re_pend') || reportObj.period_end;
    const nextReview = gv('re_next') || reportObj.next_review_date;
    const title = gv('re_title').trim() || reportObj.title;
    const tool = gv('re_tool') || 'ABLLS-R';

    nextData.header = {
      ...(nextData.header || {}),
      clientName: gv('re_client_name').trim() || (nextData.header && nextData.header.clientName) || 'Client',
      clientNumber: gv('re_client_num').trim() || (nextData.header && nextData.header.clientNumber) || '',
      dob: gv('re_dob') || (nextData.header && nextData.header.dob) || '',
      ageDisplay: gv('re_age').trim() || (nextData.header && nextData.header.ageDisplay) || '',
      diagnosis: gv('re_diag').trim() || (nextData.header && nextData.header.diagnosis) || '',
      caregiverContact: gv('re_cg_contact').trim() || (nextData.header && nextData.header.caregiverContact) || '',
      gender: gv('re_gender'),
      language: gv('re_lang'),
      healthPlan: gv('re_plan'),
      referringProvider: gv('re_ref'),
      providerName: gv('re_prov_name'),
      providerCredentials: gv('re_prov_cred'),
      reportDate,
      periodStart,
      periodEnd,
      nextReviewDate: nextReview
    };

    const bcbaHrs = Math.max(0, Number(gv('re_bcba_hrs')) || 0);
    const rbtHrs = Math.max(0, Number(gv('re_rbt_hrs')) || 0);
    const ptSess = Math.max(0, Number(gv('re_pt_sess')) || 0);
    const bcbaUnits = document.getElementById('re_bcba_units') ? Math.max(0, Number(gv('re_bcba_units')) || 0) : bcbaHrs * 4;
    const rbtUnits = document.getElementById('re_rbt_units') ? Math.max(0, Number(gv('re_rbt_units')) || 0) : rbtHrs * 4;
    const ptUnits = document.getElementById('re_pt_units') ? Math.max(0, Number(gv('re_pt_units')) || 0) : ptSess * 4;
    nextData.recommendedHours = {
      bcbaHoursPerMonth: bcbaHrs,
      bcbaUnitsPerMonth: bcbaUnits,
      rbtHoursPerWeek: rbtHrs,
      rbtUnitsPerWeek: rbtUnits,
      parentSessionsPerMonth: ptSess,
      parentUnitsPerMonth: ptUnits
    };

    nextData.assessment = {
      ...(nextData.assessment || {}),
      tool,
      description: gv('re_asmt_desc'),
      transitionNote: gv('re_asmt_note'),
      resultSummary: gv('re_asmt_sum')
    };
    const tps = Array.isArray(nextData.assessment.trackingPeriods) ? nextData.assessment.trackingPeriods : [];
    if (tps.length) {
      const curScores = { ...(tps[tps.length - 1].scores || {}) };
      root.querySelectorAll('[data-ablls-code]').forEach((inp) => {
        const code = inp.getAttribute('data-ablls-code');
        const dom = doms.find((x) => x.code === code);
        const maxV = dom ? dom.maxItems : 50;
        curScores[code] = Math.max(0, Math.min(maxV, Number(inp.value) || 0));
      });
      tps[tps.length - 1].scores = curScores;
      tps[tps.length - 1].date = reportDate;
      const asr = gv('re_asmt_assessor').trim();
      if (asr) tps[tps.length - 1].assessor = asr;
      nextData.assessment.trackingPeriods = tps;
    }

    const parsePointsText = (txt) => {
      return String(txt || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean).map((line) => {
        const parts = line.split(/[,\t|]/).map((x) => x.trim());
        const dStr = parts[0] || '';
        const vNum = Number(parts[1]);
        return (dStr && Number.isFinite(vNum)) ? { date: dStr, value: vNum } : null;
      }).filter(Boolean);
    };

    const collectList = (listKey, origArr, radioPrefix) => {
      const nodes = root.querySelectorAll(`.reauth-edit-goal[data-goal-list="${listKey}"]`);
      const out = [];
      nodes.forEach((node) => {
        const idx = Number(node.getAttribute('data-goal-idx'));
        const base = (origArr && origArr[idx]) ? { ...origArr[idx] } : {};
        node.querySelectorAll('[data-gf]').forEach((el) => {
          base[el.getAttribute('data-gf')] = el.value;
        });
        const checkedRadio = node.querySelector(`input[name="${radioPrefix}${idx}"]:checked`);
        if (checkedRadio) base.statusOption = checkedRadio.value;
        base.isBehaviorGoal = base.domainGroup === 'BEHAVIOR MANAGEMENT GOALS';

        const gTitleEl = node.querySelector('[data-gg="title"]');
        const gAnnEl = node.querySelector('[data-gg="annotation"]');
        const gPtsEl = node.querySelector('[data-gg="pointsText"]');
        if (gPtsEl) {
          const parsedPts = parsePointsText(gPtsEl.value);
          if (parsedPts.length) {
            const avg = Math.round((parsedPts.reduce((s, p) => s + p.value, 0) / parsedPts.length) * 100) / 100;
            const maxVal = Math.max(...parsedPts.map((p) => p.value), 1);
            base.graph = {
              ...(base.graph || {}),
              title: (gTitleEl && gTitleEl.value.trim()) || `${base.targetSkill || 'Goal'} Summary`,
              yLabel: (base.graph && base.graph.yLabel) || (base.isBehaviorGoal ? 'Daily Frequency' : '% Correct Responding'),
              seriesLabel: (base.graph && base.graph.seriesLabel) || String(base.targetSkill || 'Data').slice(0, 26),
              yMax: base.isBehaviorGoal ? Math.max(5, Math.ceil(maxVal * 1.25)) : 100,
              points: parsedPts,
              averageLine: { value: avg, label: base.isBehaviorGoal ? `${avg}` : `${avg}%` },
              annotation: gAnnEl ? gAnnEl.value.trim() : ''
            };
          } else if (base.graph) {
            base.graph = {
              ...base.graph,
              title: (gTitleEl && gTitleEl.value.trim()) || base.graph.title,
              annotation: gAnnEl ? gAnnEl.value.trim() : ''
            };
          }
        }
        out.push(base);
      });
      return out;
    };

    nextData.masteredObjectives = collectList('mastered', nextData.masteredObjectives || [], 'm_status_');
    nextData.currentGoals = collectList('current', nextData.currentGoals || [], 'c_status_');

    nextData.identifiedPreferences = {
      ...(nextData.identifiedPreferences || {}),
      note: gv('re_pref_note'),
      tangible: gv('re_pref_tang'),
      social: gv('re_pref_soc'),
      ediblesSensory: gv('re_pref_ed')
    };
    const dischChecked = root.querySelector('input[name="re_disch_met"]:checked');
    nextData.dischargePlanning = {
      ...(nextData.dischargePlanning || {}),
      criteria: gv('re_disch_crit'),
      milestonesMet: Boolean(dischChecked && dischChecked.value === '1')
    };
    nextData.summaryRecommendations = {
      ...(nextData.summaryRecommendations || {}),
      summaryText: gv('re_sum_text'),
      implementationText: gv('re_sum_impl'),
      additionalObjectivesText: gv('re_sum_add'),
      activeParticipationText: gv('re_sum_part'),
      clinicianSignatureLine: gv('re_sum_sig') || `${gv('re_prov_name')}${gv('re_prov_cred') ? `, ${gv('re_prov_cred')}` : ''}`
    };
    nextData.consent = {
      ...(nextData.consent || {}),
      statement: gv('re_cons_stmt'),
      bcbaName: gv('re_c_bcba'),
      bcbaDate: gv('re_c_bcba_d'),
      rbt1Name: gv('re_c_rbt1'),
      rbt1Date: gv('re_c_rbt1_d'),
      rbt2Name: gv('re_c_rbt2'),
      rbt2Date: gv('re_c_rbt2_d'),
      caregiver1Name: gv('re_c_cg1'),
      caregiver1Date: gv('re_c_cg1_d'),
      caregiver2Name: gv('re_c_cg2'),
      caregiver2Date: gv('re_c_cg2_d'),
      otherName: gv('re_c_other'),
      otherDate: gv('re_c_other_d')
    };

    return {
      title,
      report_date: reportDate,
      period_start: periodStart,
      period_end: periodEnd,
      next_review_date: nextReview,
      assessment_tool: tool,
      data: nextData
    };
  }

  function buildStandaloneDocumentHtml(reportObj, abllsDomains, { forWord = false } = {}) {
    const htmlBody = renderFormalReassessmentDocument(reportObj, abllsDomains);
    return `<!DOCTYPE html>
<html lang="en"${forWord ? ' xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:w="urn:schemas-microsoft-com:office:word"' : ''}>
<head>
<meta charset="UTF-8">
<title>${escHtml(reportObj.title || 'ABA Services Reassessment and Treatment Plan Update')}</title>
<style>
  @page { size: letter; margin: 0.55in; }
  body { font-family: 'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', Arial, sans-serif; color: #0f172a; margin: 0; background: #fff; font-size: 12px; line-height: 1.5; }
  .reauth-paper { max-width: 820px; margin: 0 auto; padding: 12px 16px; }
  .reauth-paper-head { display: flex; justify-content: space-between; align-items: flex-start; border-bottom: 2px solid #0f172a; padding-bottom: 10px; margin-bottom: 14px; }
  .reauth-paper-org { font-size: 10px; font-weight: 700; letter-spacing: 0.08em; color: #047857; margin-bottom: 4px; }
  .reauth-paper-title { margin: 0; font-size: 17px; line-height: 1.25; font-weight: 800; color: #0f172a; }
  .reauth-doc-stamp { display: inline-block; padding: 4px 8px; border-radius: 4px; font-size: 10px; font-weight: 700; border: 1px solid #0f172a; }
  .reauth-demo-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 5px 20px; margin-bottom: 14px; font-size: 12px; }
  .reauth-demo-grid .span2 { grid-column: 1 / -1; }
  .reauth-hours-table { width: 100%; border-collapse: collapse; margin: 12px 0 16px; font-size: 12px; }
  .reauth-hours-table td { border: 1px solid #334155; padding: 8px 10px; vertical-align: top; }
  .reauth-hours-label { width: 42%; font-weight: 600; background: #f8fafc; }
  .reauth-cpt { color: #475569; font-weight: 500; font-size: 11px; }
  .reauth-box-card, .reauth-boxed-section { border: 1px solid #334155; margin: 14px 0; break-inside: avoid; }
  .reauth-box-card { padding: 12px; }
  .reauth-box-heading { font-weight: 700; font-size: 13px; margin-bottom: 6px; }
  .reauth-boxed-head { background: #cbd5e1; text-align: center; font-weight: 800; font-size: 12px; padding: 5px 10px; border-bottom: 1px solid #334155; letter-spacing: 0.04em; }
  .reauth-boxed-body { padding: 12px; }
  .reauth-section-bar { background: #cbd5e1; border: 1px solid #334155; text-align: center; font-weight: 800; font-size: 12.5px; padding: 5px 10px; margin: 18px 0 10px; letter-spacing: 0.04em; page-break-after: avoid; }
  .reauth-section-bar.is-major { padding: 8px 10px; font-size: 13px; page-break-before: always; }
  .reauth-subbar { background: #e2e8f0; border: 1px solid #475569; font-weight: 800; font-size: 11.5px; padding: 4px 10px; margin: 12px 0 8px; letter-spacing: 0.03em; page-break-after: avoid; }
  .reauth-goal-block { padding: 8px 2px 12px; border-bottom: 1px solid #e2e8f0; break-inside: avoid; }
  .reauth-target-title { text-align: center; font-weight: 700; font-size: 12.5px; margin: 4px 0 8px; }
  .reauth-field { margin: 5px 0; font-size: 12px; }
  .reauth-check-row { display: flex; flex-wrap: wrap; gap: 10px 14px; margin-top: 8px; font-size: 11px; border-bottom: 1px solid #94a3b8; padding-bottom: 4px; }
  .reauth-check-item { display: inline-flex; align-items: center; gap: 4px; }
  .reauth-box { font-size: 13px; }
  .reauth-graph-wrap { margin: 8px auto; max-width: 640px; }
  .reauth-graph-svg, .reauth-ablls-svg { width: 100%; height: auto; display: block; }
  .reauth-ablls-panel { margin: 8px 0; break-inside: avoid; }
  .reauth-sig-blank { border-bottom: 1px solid #0f172a; width: 240px; height: 22px; margin-top: 6px; }
  .reauth-sig-grid { display: flex; flex-direction: column; gap: 10px; margin-top: 12px; }
  .reauth-sig-row { display: grid; grid-template-columns: auto 1fr auto 110px; gap: 8px; align-items: end; font-size: 11.5px; }
  .reauth-sig-line, .reauth-date-line { border-bottom: 1px solid #0f172a; min-height: 18px; padding: 0 4px; }
  .reauth-paper-foot { display: flex; justify-content: space-between; margin-top: 18px; padding-top: 8px; border-top: 1px solid #94a3b8; font-size: 10px; font-weight: 700; color: #334155; }
  .mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
  @media print { .no-print { display: none !important; } }
</style>
</head>
<body>
  ${forWord ? '' : `<div class="no-print" style="background:#06150f;color:#fff;padding:10px 16px;display:flex;justify-content:space-between;align-items:center">
    <span style="font-size:13px;font-weight:600">Formal Reassessment &amp; Treatment Plan Update — Print / Save as PDF</span>
    <button onclick="window.print()" style="background:#059669;color:#fff;border:none;padding:7px 14px;border-radius:6px;font-weight:700;cursor:pointer">Print / Save PDF</button>
  </div>`}
  ${htmlBody}
</body>
</html>`;
  }

  function openPrintableReassessmentPdf(reportObj, abllsDomains) {
    if (!reportObj) return;
    const docHtml = buildStandaloneDocumentHtml(reportObj, abllsDomains, { forWord: false });
    const win = window.open('', '_blank', 'width=1020,height=840');
    if (!win) { window.print(); return; }
    win.document.open();
    win.document.write(docHtml);
    win.document.close();
  }

  function exportReassessmentWordDoc(reportObj, abllsDomains) {
    if (!reportObj) return;
    const docHtml = buildStandaloneDocumentHtml(reportObj, abllsDomains, { forWord: true });
    const blob = new Blob(['\ufeff', docHtml], { type: 'application/msword;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    const safeName = String(reportObj.title || 'Reassessment_Report').replace(/[^a-z0-9_-]+/gi, '_').slice(0, 64);
    a.href = url;
    a.download = `${safeName}.doc`;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => {
      try { document.body.removeChild(a); URL.revokeObjectURL(url); } catch {}
    }, 300);
  }

  function renderGoalSummaryAndBriefingPanel(summaryData, state, canManage) {
    if (!summaryData) {
      return '<div class="card" style="text-align:center;padding:28px;color:var(--slate-500)">Loading per-client time-period Goal Summary &amp; Expectations Briefing...</div>';
    }
    const cid = Number(summaryData.client_id || (state && state.clientId) || 1);
    const period = summaryData.period || {};
    const kpis = summaryData.kpis || {};
    const items = Array.isArray(summaryData.items) ? summaryData.items : [];
    const brief = summaryData.expectationsBriefing || {};
    const filter = (state && state.filter) || 'all';
    const preset = (state && state.preset) || '180d';
    const scenario = brief.scenarioUsed || (state && state.scenario) || 'live';

    const filteredItems = items.filter((it) => {
      if (filter === 'needs_adj') return Boolean(it.adjustmentPlan && it.adjustmentPlan.needsAdjustment);
      if (filter === 'behavior') return it.kind === 'behavior';
      if (filter === 'skill') return it.kind === 'skill';
      return true;
    });

    const verdictBadge = (v) => {
      if (v === 'mastered') return '<span class="tag approved">MASTERED</span>';
      if (v === 'on_track') return '<span class="tag approved">ON TRACK</span>';
      if (v === 'off_track') return '<span class="tag bad">OFF-TRACK / REGRESSING</span>';
      if (v === 'needs_adjustment') return '<span class="tag draft">NEEDS ADJUSTMENT</span>';
      return '<span class="tag draft">INSUFFICIENT DATA</span>';
    };

    const scenarios = [
      ['live', 'Live Client Data'],
      ['skill_plateau', 'Scenario: Skill Plateau / Prompt Dependency'],
      ['behavior_spike', 'Scenario: Behavior Spike / Regression'],
      ['dosage_disruption', 'Scenario: Missed Sessions / Disruption']
    ];

    return `
    <div class="gs-wrap">
      <!-- Time-Period Range & Controls Bar -->
      <div class="gs-controls">
        <div class="gs-presets">
          <span class="gs-lbl">Time Period:</span>
          ${[['30d', '30 Days'], ['90d', '90 Days'], ['180d', '6 Months'], ['365d', '12 Months'], ['all', 'All Time']].map(([k, lbl]) => `
            <button type="button" class="${preset === k ? 'ok' : 'sec'}" style="padding:5px 10px;font-size:0.76rem" onclick="act.setGoalSummaryPreset(${cid}, '${k}')">${lbl}</button>
          `).join('')}
        </div>
        <div class="gs-dates">
          <input id="gs_start_date" type="date" value="${escHtml(period.startDate || '')}" style="width:auto;margin:0;padding:5px 8px;font-size:0.78rem">
          <span style="color:var(--slate-400)">→</span>
          <input id="gs_end_date" type="date" value="${escHtml(period.endDate || '')}" style="width:auto;margin:0;padding:5px 8px;font-size:0.78rem">
          <button type="button" class="sec" style="padding:5px 11px;font-size:0.78rem" onclick="act.applyCustomGoalSummaryDates(${cid})">Chart Period</button>
          ${canManage ? `<button type="button" class="ok" style="padding:5px 12px;font-size:0.78rem" onclick="act.applyGoalSummaryToReauth(${cid})">Apply Charts &amp; Briefing to Re-Auth Draft</button>` : ''}
          <button type="button" class="sec" style="padding:5px 11px;font-size:0.78rem" onclick="act.printGoalSummaryBriefing()">Print Summary PDF</button>
        </div>
      </div>

      <!-- Portfolio KPI Telemetry -->
      <div class="grid" style="grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px;margin-bottom:14px">
        <div class="stat-card ok">
          <div class="stat-label">Mastered / On Track</div>
          <div class="stat">${(Number(kpis.masteredCount) || 0) + (Number(kpis.onTrackCount) || 0)} / ${Number(kpis.totalGoals) || 0}</div>
          <div class="stat-sub">${Number(kpis.masteredCount) || 0} mastered · ${Number(kpis.onTrackCount) || 0} advancing</div>
        </div>
        <div class="stat-card ${(Number(kpis.needsAdjustmentCount) + Number(kpis.offTrackCount)) > 0 ? 'bad' : ''}">
          <div class="stat-label">Needs Adjustment</div>
          <div class="stat" style="color:${(Number(kpis.needsAdjustmentCount) + Number(kpis.offTrackCount)) > 0 ? 'var(--warn)' : 'var(--ok)'}">${(Number(kpis.needsAdjustmentCount) || 0) + (Number(kpis.offTrackCount) || 0) + (Number(kpis.insufficientCount) || 0)}</div>
          <div class="stat-sub">${Number(kpis.offTrackCount) || 0} off-track · ${Number(kpis.needsAdjustmentCount) || 0} plateau · ${Number(kpis.insufficientCount) || 0} low data</div>
        </div>
        <div class="stat-card">
          <div class="stat-label">Period Skill Avg</div>
          <div class="stat">${Number(kpis.avgSkillIndepPct) || 0}%</div>
          <div class="stat-sub">${escHtml(period.startDate)} → ${escHtml(period.endDate)}</div>
        </div>
        <div class="stat-card">
          <div class="stat-label">Behavior Events / Fidelity</div>
          <div class="stat">${Number(kpis.totalBehaviorEvents) || 0}</div>
          <div class="stat-sub">Fidelity: ${kpis.avgFidelityPct !== null && kpis.avgFidelityPct !== undefined ? `${kpis.avgFidelityPct}%` : 'N/A'} · IOA: ${kpis.avgIoaPct !== null && kpis.avgIoaPct !== undefined ? `${kpis.avgIoaPct}%` : 'N/A'}</div>
        </div>
      </div>

      <!-- Executive Expectations Adjustment & Non-Progress Clinical Briefing -->
      <div class="gs-briefing-card">
        <div class="flex-between" style="flex-wrap:wrap;gap:10px;margin-bottom:10px">
          <div>
            <div class="gs-briefing-eyebrow">CLINICAL EXPECTATIONS ADJUSTMENT &amp; NON-PROGRESS BRIEFING</div>
            <h4 style="margin:2px 0 0;color:#ffffff;font-size:1.02rem">${escHtml(brief.headline || '')}</h4>
          </div>
          <div style="display:flex;gap:6px;flex-wrap:wrap">
            <button type="button" class="gs-copy-btn" onclick="act.toggleGoalSummaryBriefingEdit()">${(state && state.editingBriefing) ? 'Done Editing Briefing' : 'Edit Briefing Before Print'}</button>
            <button type="button" class="gs-copy-btn" onclick="act.copyExpectationsBriefing()">Copy Briefing Text</button>
          </div>
        </div>

        <!-- Scenario Playbook Switcher -->
        <div class="gs-scenario-strip">
          ${scenarios.map(([sk, slbl]) => `
            <button type="button" class="gs-scenario-pill ${scenario === sk ? 'is-on' : ''}" onclick="act.setGoalSummaryScenario(${cid}, '${sk}')">${escHtml(slbl)}</button>
          `).join('')}
        </div>

        ${(state && state.editingBriefing) ? `
          <div class="gs-brief-editor">
            <label>Briefing Headline</label>
            <input id="gs_ed_headline" value="${escHtml(brief.headline || '')}" oninput="act.updateGoalSummaryBriefingField('headline', this.value)">
            <div class="row">
              <div>
                <label>1. Diagnostic Findings (one bullet per line)</label>
                <textarea id="gs_ed_why" rows="3" oninput="act.updateGoalSummaryBriefingField('whyProgressStalls', this.value)">${escHtml((brief.whyProgressStalls || []).join('\n'))}</textarea>
              </div>
              <div>
                <label>2. Recommended Expectation Adjustments (one bullet per line)</label>
                <textarea id="gs_ed_adj" rows="3" oninput="act.updateGoalSummaryBriefingField('expectationAdjustments', this.value)">${escHtml((brief.expectationAdjustments || []).join('\n'))}</textarea>
              </div>
            </div>
            <div class="row">
              <div>
                <label>3. Protocol &amp; Fidelity Modifications (one bullet per line)</label>
                <textarea id="gs_ed_mod" rows="3" oninput="act.updateGoalSummaryBriefingField('protocolModifications', this.value)">${escHtml((brief.protocolModifications || []).join('\n'))}</textarea>
              </div>
              <div>
                <label>4. Caregiver &amp; Team Talking Points (one bullet per line)</label>
                <textarea id="gs_ed_talk" rows="3" oninput="act.updateGoalSummaryBriefingField('caregiverTalkingPoints', this.value)">${escHtml((brief.caregiverTalkingPoints || []).join('\n'))}</textarea>
              </div>
            </div>
            <label>Payer Medical-Necessity &amp; Modification Justification</label>
            <textarea id="gs_ed_payer" rows="2" oninput="act.updateGoalSummaryBriefingField('payerJustification', this.value)">${escHtml(brief.payerJustification || '')}</textarea>
          </div>
        ` : `
          <div class="gs-briefing-grid">
            <div class="gs-briefing-col">
              <div class="gs-briefing-h">1. Diagnostic Signal (Why Progress Is Stalled)</div>
              <ul>${(brief.whyProgressStalls || []).map((x) => `<li>${escHtml(x)}</li>`).join('')}</ul>
            </div>
            <div class="gs-briefing-col">
              <div class="gs-briefing-h">2. How Expectations Should Be Adjusted</div>
              <ul>${(brief.expectationAdjustments || []).map((x) => `<li>${escHtml(x)}</li>`).join('')}</ul>
            </div>
            <div class="gs-briefing-col">
              <div class="gs-briefing-h">3. Teaching, BIP &amp; Fidelity Modifications</div>
              <ul>${(brief.protocolModifications || []).map((x) => `<li>${escHtml(x)}</li>`).join('')}</ul>
            </div>
            <div class="gs-briefing-col">
              <div class="gs-briefing-h">4. Caregiver &amp; Team Briefing Talking Points</div>
              <ul>${(brief.caregiverTalkingPoints || []).map((x) => `<li>${escHtml(x)}</li>`).join('')}</ul>
            </div>
          </div>

          <div class="gs-payer-box">
            <b>Payer Medical-Necessity &amp; Modification Justification:</b> ${escHtml(brief.payerJustification || '')}
          </div>
        `}

        ${Array.isArray(brief.recalibrationTable) && brief.recalibrationTable.length ? `
          <details class="gs-recal-details" open>
            <summary>Goal-by-Goal Expectation Recalibration Matrix (${brief.recalibrationTable.length} targets)</summary>
            <div style="overflow-x:auto;margin-top:8px">
              <table class="gs-recal-table">
                <thead>
                  <tr>
                    <th>Target Goal</th>
                    <th>Baseline → Period Avg</th>
                    <th>Original Target</th>
                    <th>Adjusted Clinical Expectation</th>
                    <th>Revised Timeline</th>
                    <th>Payer Action</th>
                  </tr>
                </thead>
                <tbody>
                  ${brief.recalibrationTable.map((row) => `
                    <tr>
                      <td><b>${escHtml(row.targetSkill)}</b></td>
                      <td class="mono">${escHtml(row.baseline)} → <b>${escHtml(row.periodAverage)}</b></td>
                      <td class="mono">${escHtml(row.originalTarget)}</td>
                      <td>${escHtml(row.adjustedExpectation)}</td>
                      <td style="white-space:nowrap">${escHtml(row.revisedTimeline)}</td>
                      <td><span class="tag ${row.payerAction === 'modify' ? 'draft' : 'approved'}">${escHtml(String(row.payerAction || 'continue').toUpperCase())}</span></td>
                    </tr>
                  `).join('')}
                </tbody>
              </table>
            </div>
          </details>
        ` : ''}
      </div>

      <!-- Goal Summary Filter Bar -->
      <div class="flex-between" style="margin:16px 0 10px;flex-wrap:wrap;gap:8px">
        <h4 style="margin:0">Per-Goal Charts &amp; Goal Summaries (${filteredItems.length} shown)</h4>
        <div style="display:flex;gap:6px;flex-wrap:wrap">
          ${[['all', `All Goals (${items.length})`], ['needs_adj', `Needs Adjustment (${items.filter((i) => i.adjustmentPlan && i.adjustmentPlan.needsAdjustment).length})`], ['behavior', `Behavior (${items.filter((i) => i.kind === 'behavior').length})`], ['skill', `Skill Acquisition (${items.filter((i) => i.kind === 'skill').length})`]].map(([fk, flbl]) => `
            <button type="button" class="${filter === fk ? 'ok' : 'sec'}" style="padding:4px 10px;font-size:0.75rem" onclick="act.setGoalSummaryFilter('${fk}')">${flbl}</button>
          `).join('')}
        </div>
      </div>

      <!-- Individual Goal Summary Cards Grouped by Clinical Domain (Objective + Period Avg Dashed Chart + Expectations Adjustment) -->
      ${(() => {
        if (!filteredItems.length) {
          return '<div class="card" style="text-align:center;color:var(--slate-500)">No goals match this filter for the selected time period.</div>';
        }
        const byDom = new Map();
        filteredItems.forEach((it) => {
          const dom = String(it.domainGroup || 'CLINICAL GOALS').trim();
          if (!byDom.has(dom)) byDom.set(dom, []);
          byDom.get(dom).push(it);
        });
        return Array.from(byDom.entries()).map(([domName, domItems]) => `
        <div class="domain-group-section">
          <div class="domain-group-head">
            <div class="domain-group-title">${escHtml(domName)}</div>
            <div class="domain-group-meta">${domItems.length} goal${domItems.length === 1 ? '' : 's'}</div>
          </div>
          ${domItems.map((it) => {
            const m = it.metrics || {};
            const adj = it.adjustmentPlan || {};
            return `
            <div class="card gs-goal-card ${adj.needsAdjustment ? 'is-flagged' : ''}">
              <div class="flex-between" style="flex-wrap:wrap;gap:8px;margin-bottom:8px">
                <div>
                  <span class="domain-pill">${escHtml(it.domainGroup)}</span>
                  <h4 style="margin:4px 0 0;font-size:1rem">${escHtml(it.targetSkill)}</h4>
                </div>
                <div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap">
                  ${verdictBadge(it.statusVerdict)}
                  <span class="badge mono">${escHtml(m.trendDirection || '')} (${m.trendSlope >= 0 ? `+${m.trendSlope}` : m.trendSlope}/sess)</span>
                </div>
              </div>

              <p class="reauth-field"><b>Objective:</b> ${escHtml(it.objective)}</p>
              <p class="reauth-field"><b>Parent Engagement:</b> ${escHtml(it.parentEngagement)}</p>
              <p class="reauth-field"><b>Period Goal Summary:</b> ${escHtml(it.summaryNarrative)}</p>

              <div class="gs-metric-strip">
                <div><span>Baseline</span><b class="mono">${escHtml(m.baselineValue)}${escHtml(it.unitShort)}</b></div>
                <div><span>Period Avg</span><b class="mono" style="color:var(--primary)">${escHtml(m.periodAverage)}${escHtml(it.unitShort)}</b></div>
                <div><span>Target</span><b class="mono">${it.kind === 'behavior' ? '≤ ' : ''}${escHtml(m.targetValue)}${escHtml(it.unitShort)}</b></div>
                <div><span>Latest</span><b class="mono">${escHtml(m.latestValue)}${escHtml(it.unitShort)}</b></div>
                <div><span>Data Points</span><b class="mono">${Number(m.dataPointsCount) || 0}</b></div>
              </div>

              ${it.graph && Array.isArray(it.graph.points) && it.graph.points.length
                ? renderClinicalTrendGraphSvg(it.graph)
                : `<div class="gs-no-data">No data points recorded between ${escHtml(period.startDate)} and ${escHtml(period.endDate)}. Widen the date range or log new trials/events in a session.</div>`}

              ${renderStatusCheckboxes(it.recommendedPayerCheckbox || 'continue')}

              ${adj.needsAdjustment ? `
                <div class="gs-adj-box ${adj.severity === 'high' ? 'is-high' : ''}">
                  <div class="gs-adj-title">Expectations Adjustment Recommendation · ${escHtml(adj.headline || '')}</div>
                  <div class="gs-adj-line"><b>Diagnostic Finding:</b> ${escHtml(adj.rootCause || '')}</div>
                  <div class="gs-adj-line"><b>Adjusted Expectation:</b> ${escHtml(adj.adjustedExpectation || '')}</div>
                  <div class="gs-adj-line"><b>Revised Timeline:</b> ${escHtml(adj.revisedTimeline || '')}</div>
                  ${Array.isArray(adj.protocolChanges) && adj.protocolChanges.length ? `
                    <ul class="gs-adj-list">${adj.protocolChanges.map((c) => `<li>${escHtml(c)}</li>`).join('')}</ul>
                  ` : ''}
                </div>
              ` : ''}
            </div>`;
          }).join('')}
        </div>
        `).join('');
      })()}
    </div>`;
  }

  function buildPlainBriefingText(summaryData) {
    if (!summaryData) return '';
    const b = summaryData.expectationsBriefing || {};
    const p = summaryData.period || {};
    const lines = [
      `GOAL SUMMARY & EXPECTATIONS ADJUSTMENT BRIEFING`,
      `Client: ${summaryData.client_name || 'Client'} | Period: ${p.startDate || ''} to ${p.endDate || ''}`,
      `${b.headline || ''}`,
      '',
      '1. DIAGNOSTIC FINDINGS (WHY PROGRESS IS STALLED / OFF-TRACK):',
      ...(b.whyProgressStalls || []).map((x) => `• ${x}`),
      '',
      '2. RECOMMENDED EXPECTATION ADJUSTMENTS:',
      ...(b.expectationAdjustments || []).map((x) => `• ${x}`),
      '',
      '3. PROTOCOL & FIDELITY MODIFICATIONS:',
      ...(b.protocolModifications || []).map((x) => `• ${x}`),
      '',
      '4. CAREGIVER & TEAM TALKING POINTS:',
      ...(b.caregiverTalkingPoints || []).map((x) => `• ${x}`),
      '',
      '5. PAYER MEDICAL-NECESSITY JUSTIFICATION:',
      b.payerJustification || ''
    ];
    return lines.join('\n');
  }

  function openPrintableGoalSummaryBriefing(summaryData) {
    if (!summaryData) return;
    const bodyHtml = renderGoalSummaryAndBriefingPanel(summaryData, { filter: 'all', preset: 'custom', scenario: summaryData.expectationsBriefing && summaryData.expectationsBriefing.scenarioUsed }, false);
    const win = window.open('', '_blank', 'width=1020,height=840');
    if (!win) { window.print(); return; }
    win.document.open();
    win.document.write(`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<title>Goal Summary & Expectations Adjustment Briefing — ${escHtml(summaryData.client_name || 'Client')}</title>
<style>
  @page { size: letter; margin: 0.55in; }
  body { font-family: 'Inter', -apple-system, BlinkMacSystemFont, Arial, sans-serif; color: #0f172a; margin: 0; background: #fff; font-size: 12px; line-height: 1.45; }
  .gs-wrap { max-width: 820px; margin: 0 auto; padding: 14px; }
  .gs-controls, .gs-scenario-strip, .gs-copy-btn, button { display: none !important; }
  .grid { display: grid; grid-template-columns: repeat(4, 1fr); gap: 8px; margin-bottom: 12px; }
  .stat-card { border: 1px solid #cbd5e1; border-radius: 6px; padding: 8px 10px; }
  .stat-label { font-size: 10px; text-transform: uppercase; color: #64748b; font-weight: 700; }
  .stat { font-size: 16px; font-weight: 800; color: #0f172a; margin: 2px 0; }
  .stat-sub { font-size: 10px; color: #475569; }
  .gs-briefing-card { border: 1.5px solid #064e3b; border-radius: 6px; padding: 12px; margin-bottom: 14px; background: #f8fafc; color: #0f172a; }
  .gs-briefing-card h4 { color: #064e3b !important; }
  .gs-briefing-eyebrow { font-size: 10px; font-weight: 700; color: #047857; letter-spacing: 0.06em; }
  .gs-briefing-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; margin: 10px 0; }
  .gs-briefing-col { border: 1px solid #cbd5e1; border-radius: 5px; padding: 8px 10px; background: #fff; }
  .gs-briefing-h { font-weight: 700; font-size: 11px; margin-bottom: 4px; color: #064e3b; }
  .gs-briefing-col ul { margin: 0; padding-left: 16px; font-size: 11px; }
  .gs-payer-box { border: 1px solid #a7f3d0; background: #ecfdf5; padding: 8px 10px; border-radius: 5px; font-size: 11px; margin-top: 8px; }
  .gs-recal-table { width: 100%; border-collapse: collapse; font-size: 10.5px; margin-top: 6px; }
  .gs-recal-table th, .gs-recal-table td { border: 1px solid #cbd5e1; padding: 5px 7px; text-align: left; vertical-align: top; }
  .gs-recal-table th { background: #e2e8f0; }
  .card { border: 1px solid #cbd5e1; border-radius: 6px; padding: 12px; margin-bottom: 12px; break-inside: avoid; }
  .gs-metric-strip { display: grid; grid-template-columns: repeat(5, 1fr); gap: 6px; margin: 8px 0; background: #f8fafc; padding: 6px 8px; border: 1px solid #e2e8f0; border-radius: 4px; font-size: 11px; }
  .gs-metric-strip span { display: block; font-size: 9.5px; color: #64748b; text-transform: uppercase; }
  .reauth-graph-svg { width: 100%; height: auto; display: block; }
  .reauth-check-row { display: flex; flex-wrap: wrap; gap: 10px; margin-top: 6px; font-size: 10.5px; }
  .gs-adj-box { border: 1px solid #f59e0b; background: #fffbeb; padding: 8px 10px; border-radius: 5px; margin-top: 8px; font-size: 11px; }
  .gs-adj-title { font-weight: 700; color: #92400e; margin-bottom: 4px; }
  .tag, .badge { display: inline-block; padding: 2px 6px; border-radius: 4px; font-size: 10px; font-weight: 700; border: 1px solid #cbd5e1; }
  .flex-between { display: flex; justify-content: space-between; align-items: center; }
  .mono { font-family: ui-monospace, Menlo, monospace; }
</style>
</head>
<body>
  ${bodyHtml}
  <script>window.onload = function () { window.print(); };</script>
</body>
</html>`);
    win.document.close();
  }

  global.EbaReauthDoc = {
    DEFAULT_ABLLS_DOMAINS,
    MASTERED_SECTIONS,
    CURRENT_SECTIONS,
    STATUS_OPTIONS,
    renderStatusCheckboxes,
    renderClinicalTrendGraphSvg,
    renderAbllsTrackingGridSvg,
    renderFormalReassessmentDocument,
    renderHistoryTimelineAndComparison,
    renderReassessmentEditor,
    collectEditorPayload,
    openPrintableReassessmentPdf,
    exportReassessmentWordDoc,
    renderGoalSummaryAndBriefingPanel,
    buildPlainBriefingText,
    openPrintableGoalSummaryBriefing
  };
})(typeof window !== 'undefined' ? window : globalThis);
