/*
 * EbaStoryArt — Illustrated Children's Social Story Artwork & Printable Booklet Engine
 * Zero-dependency 3-layer 2.5D illustrated SVG scenes across 3 clinical visual styles:
 *   1. 'illustrated'  — Warm editorial children's storybook vector art
 *   2. 'pecs'         — High-contrast AAC / Boardmaker-inspired visual symbols
 *   3. 'calm_pastel'  — Low-arousal muted sage & oat sensory-calm illustrations
 * Also supports real uploaded environment photos (data:image/*) per page.
 */
(function (global) {
  'use strict';

  const SCENES = [
    { id: 'lego_play', label: 'LEGO & Shared Table', pecsLabel: 'MY SPACE · PLAY' },
    { id: 'classroom_circle', label: 'Classroom & Circle Time', pecsLabel: 'CIRCLE TIME' },
    { id: 'calm_breath', label: 'Calm Breath & Safe Body', pecsLabel: 'CALM BREATH' },
    { id: 'sensory_headphones', label: 'Comfort Headphones', pecsLabel: 'HEADPHONES' },
    { id: 'break_card', label: 'Break / Help Card (FCT)', pecsLabel: 'BREAK PLEASE' },
    { id: 'waiting_timer', label: 'Visual Wait Timer', pecsLabel: 'WAIT MY TURN' },
    { id: 'dentist_visit', label: 'Dentist / Helper Visit', pecsLabel: 'SAFE VISIT' },
    { id: 'school_bus', label: 'School Bus Routine', pecsLabel: 'SCHOOL BUS' },
    { id: 'fire_drill', label: 'Safe Exit & Fire Drill', pecsLabel: 'CALM EXIT' },
    { id: 'celebration_star', label: 'Strength & Celebration', pecsLabel: 'PROUD MOMENT' }
  ];

  function escHtml(t) {
    return String(t == null ? '' : t).replace(/[&<>"]/g, (m) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[m]));
  }

  function inferSceneFromText(text, idx) {
    const s = String(text || '').toLowerCase();
    if (/lego|brick|block|castle|build|tower/.test(s)) return 'lego_play';
    if (/fire drill|alarm|siren|exit|bell/.test(s)) return 'fire_drill';
    if (/headphone|loud|noise|ear|sound|sensory/.test(s)) return 'sensory_headphones';
    if (/bus|ride|seatbelt|driver/.test(s)) return 'school_bus';
    if (/dentist|doctor|haircut|clinic|checkup|teeth/.test(s)) return 'dentist_visit';
    if (/wait|turn|timer|countdown|minute|line/.test(s)) return 'waiting_timer';
    if (/breath|calm|quiet|worry|upset|feel|safe|overwhelm|okay/.test(s)) return 'calm_breath';
    if (/break|help|card|pecs|aac|ask|say|tap|words/.test(s)) return 'break_card';
    if (/proud|celebrat|star|reward|great|achiev|applau|capable|growing|tricky/.test(s)) return 'celebration_star';
    const order = ['classroom_circle', 'lego_play', 'calm_breath', 'break_card', 'celebration_star'];
    return order[(Number(idx) || 0) % order.length];
  }

  function paletteFor(style) {
    if (style === 'calm_pastel') {
      return {
        sky: '#f3f1eb',
        sky2: '#e7ece8',
        ground: '#dce5df',
        wood: '#d9cbb8',
        ink: '#2d3a36',
        pine: '#3b6e68',
        sage: '#8eb3a9',
        warm: '#c99768',
        coral: '#c48a78',
        gold: '#d5b26e',
        skin1: '#eed2b8',
        skin2: '#d9b08c',
        shirt1: '#5d8a84',
        shirt2: '#b38d67',
        cardBg: '#fbfaf7'
      };
    }
    return {
      sky: '#f7f2e6',
      sky2: '#e3f1ed',
      ground: '#d4e6dc',
      wood: '#d8b084',
      ink: '#1f2928',
      pine: '#0f5c5c',
      sage: '#5ea89b',
      warm: '#e08b36',
      coral: '#d66552',
      gold: '#e8b339',
      skin1: '#f2c8a2',
      skin2: '#c98e63',
      shirt1: '#0f5c5c',
      shirt2: '#d97706',
      cardBg: '#ffffff'
    };
  }

  function renderPecsSymbol(sceneId, pageNo) {
    const meta = SCENES.find((s) => s.id === sceneId) || SCENES[0];
    const glyphs = {
      lego_play: `
        <rect x="64" y="88" width="112" height="32" rx="5" fill="#e8b339" stroke="#191815" stroke-width="3.5"/>
        <rect x="78" y="76" width="20" height="12" rx="3" fill="#e8b339" stroke="#191815" stroke-width="3"/>
        <rect x="110" y="76" width="20" height="12" rx="3" fill="#e8b339" stroke="#191815" stroke-width="3"/>
        <rect x="142" y="76" width="20" height="12" rx="3" fill="#e8b339" stroke="#191815" stroke-width="3"/>
        <rect x="86" y="48" width="68" height="28" rx="5" fill="#0f5c5c" stroke="#191815" stroke-width="3.5"/>
        <rect x="98" y="38" width="16" height="10" rx="2.5" fill="#0f5c5c" stroke="#191815" stroke-width="3"/>
        <rect x="126" y="38" width="16" height="10" rx="2.5" fill="#0f5c5c" stroke="#191815" stroke-width="3"/>`,
      classroom_circle: `
        <circle cx="120" cy="84" r="42" fill="#e3f1ed" stroke="#191815" stroke-width="3.5"/>
        <circle cx="120" cy="54" r="10" fill="#0f5c5c" stroke="#191815" stroke-width="3"/>
        <circle cx="92" cy="96" r="10" fill="#e08b36" stroke="#191815" stroke-width="3"/>
        <circle cx="148" cy="96" r="10" fill="#5ea89b" stroke="#191815" stroke-width="3"/>`,
      calm_breath: `
        <circle cx="120" cy="78" r="36" fill="#e3f1ed" stroke="#0f5c5c" stroke-width="3.5" stroke-dasharray="7 5"/>
        <circle cx="120" cy="78" r="22" fill="#ffffff" stroke="#191815" stroke-width="3"/>
        <path d="M108 75 Q113 70 118 75 M122 75 Q127 70 132 75" stroke="#191815" stroke-width="2.8" fill="none" stroke-linecap="round"/>
        <path d="M111 86 Q120 93 129 86" stroke="#0f5c5c" stroke-width="3" fill="none" stroke-linecap="round"/>`,
      sensory_headphones: `
        <path d="M76 92 C76 48 164 48 164 92" fill="none" stroke="#191815" stroke-width="7" stroke-linecap="round"/>
        <rect x="64" y="78" width="22" height="40" rx="10" fill="#0f5c5c" stroke="#191815" stroke-width="3.5"/>
        <rect x="154" y="78" width="22" height="40" rx="10" fill="#0f5c5c" stroke="#191815" stroke-width="3.5"/>
        <path d="M106 94 Q120 82 134 94" stroke="#5ea89b" stroke-width="3" fill="none" stroke-linecap="round"/>`,
      break_card: `
        <rect x="66" y="42" width="108" height="74" rx="10" fill="#ffffff" stroke="#191815" stroke-width="4"/>
        <circle cx="120" cy="68" r="15" fill="#d4e6dc" stroke="#0f5c5c" stroke-width="3"/>
        <path d="M113 68 L118 73 L128 62" stroke="#0f5c5c" stroke-width="3.2" fill="none" stroke-linecap="round" stroke-linejoin="round"/>
        <line x1="88" y1="98" x2="152" y2="98" stroke="#191815" stroke-width="4" stroke-linecap="round"/>`,
      waiting_timer: `
        <path d="M84 40 H156 M84 118 H156" stroke="#191815" stroke-width="5" stroke-linecap="round"/>
        <path d="M92 40 L120 79 L148 40 Z" fill="#f7f2e6" stroke="#191815" stroke-width="3.5" stroke-linejoin="round"/>
        <path d="M92 118 L120 79 L148 118 Z" fill="#e8b339" stroke="#191815" stroke-width="3.5" stroke-linejoin="round"/>`,
      dentist_visit: `
        <path d="M82 112 H152 L162 84 H116 L104 52 H84 Z" fill="#e3f1ed" stroke="#191815" stroke-width="3.5" stroke-linejoin="round"/>
        <circle cx="144" cy="56" r="14" fill="#e8b339" stroke="#191815" stroke-width="3"/>`,
      school_bus: `
        <rect x="54" y="54" width="132" height="54" rx="10" fill="#e8b339" stroke="#191815" stroke-width="3.5"/>
        <rect x="68" y="64" width="24" height="18" rx="3" fill="#ffffff" stroke="#191815" stroke-width="2.5"/>
        <rect x="100" y="64" width="24" height="18" rx="3" fill="#ffffff" stroke="#191815" stroke-width="2.5"/>
        <rect x="132" y="64" width="34" height="18" rx="3" fill="#ffffff" stroke="#191815" stroke-width="2.5"/>
        <circle cx="84" cy="110" r="11" fill="#191815"/><circle cx="154" cy="110" r="11" fill="#191815"/>`,
      fire_drill: `
        <rect x="68" y="42" width="104" height="32" rx="6" fill="#0f5c5c" stroke="#191815" stroke-width="3.5"/>
        <text x="120" y="64" text-anchor="middle" font-family="IBM Plex Mono, monospace" font-size="16" font-weight="700" fill="#ffffff">EXIT</text>
        <path d="M78 100 H150 M136 86 L154 100 L136 114" fill="none" stroke="#191815" stroke-width="4.5" stroke-linecap="round" stroke-linejoin="round"/>`,
      celebration_star: `
        <polygon points="120,34 134,66 168,69 142,91 150,124 120,106 90,124 98,91 72,69 106,66" fill="#e8b339" stroke="#191815" stroke-width="3.5" stroke-linejoin="round"/>
        <circle cx="120" cy="82" r="9" fill="#0f5c5c"/>`
    };
    const body = glyphs[sceneId] || glyphs.classroom_circle;
    return `
      <div class="story-depth-stage story-style-pecs" data-story-depth-stage aria-hidden="true">
        <div class="story-depth-layer" data-depth="0.50">
          <svg viewBox="0 0 240 180" preserveAspectRatio="xMidYMid meet">
            <rect x="8" y="8" width="224" height="164" rx="12" fill="#ffffff" stroke="#191815" stroke-width="3.5"/>
            ${body}
            <rect x="18" y="136" width="204" height="26" rx="6" fill="#191815"/>
            <text x="120" y="153" text-anchor="middle" font-family="IBM Plex Mono, monospace" font-size="11" font-weight="700" fill="#ffffff" letter-spacing="0.08em">${escHtml(meta.pecsLabel)}</text>
            <text x="26" y="26" font-family="IBM Plex Mono, monospace" font-size="9" font-weight="700" fill="#57534e">${escHtml(pageNo)}</text>
          </svg>
        </div>
      </div>`;
  }

  function getIllustratedLayers(sceneId, p) {
    // Each scene returns { bg, mid, fg } SVG fragments on a 240x180 artboard
    switch (sceneId) {
      case 'lego_play':
        return {
          bg: `
            <rect width="240" height="180" fill="${p.sky}"/>
            <rect x="24" y="18" width="76" height="56" rx="6" fill="${p.sky2}" stroke="${p.sage}" stroke-width="1.5"/>
            <line x1="62" y1="18" x2="62" y2="74" stroke="${p.cardBg}" stroke-width="2"/>
            <line x1="24" y1="46" x2="100" y2="46" stroke="${p.cardBg}" stroke-width="2"/>
            <circle cx="192" cy="36" r="22" fill="${p.ground}" opacity="0.8"/>
            <rect x="0" y="122" width="240" height="58" fill="${p.wood}"/>
            <line x1="0" y1="122" x2="240" y2="122" stroke="${p.ink}" stroke-opacity="0.18" stroke-width="2"/>`,
          mid: `
            <!-- Friendly child building castle on left -->
            <circle cx="62" cy="84" r="16" fill="${p.skin1}" stroke="${p.ink}" stroke-width="1.8"/>
            <path d="M48 79 C50 66 74 66 76 79" fill="${p.ink}" opacity="0.85"/>
            <circle cx="57" cy="85" r="1.8" fill="${p.ink}"/><circle cx="67" cy="85" r="1.8" fill="${p.ink}"/>
            <path d="M58 91 Q62 95 66 91" stroke="${p.ink}" stroke-width="1.6" fill="none" stroke-linecap="round"/>
            <path d="M42 122 C44 103 80 103 82 122 Z" fill="${p.shirt1}" stroke="${p.ink}" stroke-width="1.8"/>
            <!-- Colorful interlocking LEGO castle tower in center -->
            <rect x="92" y="106" width="56" height="18" rx="3" fill="${p.gold}" stroke="${p.ink}" stroke-width="1.8"/>
            <rect x="98" y="101" width="9" height="5" rx="1.5" fill="${p.gold}" stroke="${p.ink}" stroke-width="1.4"/>
            <rect x="115" y="101" width="9" height="5" rx="1.5" fill="${p.gold}" stroke="${p.ink}" stroke-width="1.4"/>
            <rect x="132" y="101" width="9" height="5" rx="1.5" fill="${p.gold}" stroke="${p.ink}" stroke-width="1.4"/>
            <rect x="98" y="88" width="44" height="18" rx="3" fill="${p.coral}" stroke="${p.ink}" stroke-width="1.8"/>
            <rect x="104" y="83" width="9" height="5" rx="1.5" fill="${p.coral}" stroke="${p.ink}" stroke-width="1.4"/>
            <rect x="126" y="83" width="9" height="5" rx="1.5" fill="${p.coral}" stroke="${p.ink}" stroke-width="1.4"/>
            <rect x="107" y="70" width="26" height="18" rx="3" fill="${p.pine}" stroke="${p.ink}" stroke-width="1.8"/>
            <polygon points="120,56 105,70 135,70" fill="${p.warm}" stroke="${p.ink}" stroke-width="1.6" stroke-linejoin="round"/>
            <!-- Friendly peer working in their own space on right -->
            <circle cx="182" cy="86" r="15" fill="${p.skin2}" stroke="${p.ink}" stroke-width="1.8"/>
            <path d="M168 82 C170 69 194 69 196 82" fill="${p.ink}" opacity="0.82"/>
            <circle cx="177" cy="87" r="1.8" fill="${p.ink}"/><circle cx="187" cy="87" r="1.8" fill="${p.ink}"/>
            <path d="M178 93 Q182 96 186 93" stroke="${p.ink}" stroke-width="1.6" fill="none" stroke-linecap="round"/>
            <path d="M163 122 C165 104 199 104 201 122 Z" fill="${p.shirt2}" stroke="${p.ink}" stroke-width="1.8"/>
            <rect x="166" y="114" width="28" height="10" rx="2.5" fill="${p.sage}" stroke="${p.ink}" stroke-width="1.5"/>`,
          fg: `
            <!-- Respectful personal space dashed arc & loose LEGO brick -->
            <path d="M84 128 C84 50 156 50 156 128" fill="none" stroke="${p.pine}" stroke-width="1.5" stroke-dasharray="4 4" opacity="0.55"/>
            <rect x="34" y="138" width="24" height="11" rx="2.5" fill="${p.coral}" stroke="${p.ink}" stroke-width="1.4"/>
            <rect x="184" y="140" width="24" height="11" rx="2.5" fill="${p.gold}" stroke="${p.ink}" stroke-width="1.4"/>`
        };

      case 'calm_breath':
        return {
          bg: `
            <rect width="240" height="180" fill="${p.sky2}"/>
            <circle cx="120" cy="90" r="68" fill="${p.cardBg}" opacity="0.45"/>
            <circle cx="120" cy="90" r="48" fill="${p.ground}" opacity="0.65"/>
            <path d="M0 138 Q65 120 120 132 T240 128 L240 180 L0 180 Z" fill="${p.ground}"/>`,
          mid: `
            <!-- Calm breathing ripples + peaceful child on cozy cushion -->
            <ellipse cx="120" cy="134" rx="46" ry="12" fill="${p.warm}" opacity="0.45" stroke="${p.ink}" stroke-width="1.5"/>
            <path d="M90 132 C92 104 148 104 150 132 Z" fill="${p.shirt1}" stroke="${p.ink}" stroke-width="1.8"/>
            <circle cx="120" cy="84" r="20" fill="${p.skin1}" stroke="${p.ink}" stroke-width="1.8"/>
            <path d="M101 80 C104 62 136 62 139 80" fill="${p.ink}" opacity="0.82"/>
            <!-- Closed peaceful eyes -->
            <path d="M110 84 Q114 88 118 84 M122 84 Q126 88 130 84" stroke="${p.ink}" stroke-width="1.8" fill="none" stroke-linecap="round"/>
            <path d="M115 93 Q120 97 125 93" stroke="${p.pine}" stroke-width="1.8" fill="none" stroke-linecap="round"/>
            <circle cx="108" cy="90" r="3" fill="${p.coral}" opacity="0.3"/>
            <circle cx="132" cy="90" r="3" fill="${p.coral}" opacity="0.3"/>`,
          fg: `
            <!-- Gentle floating breath waves & cloud -->
            <path d="M154 78 Q168 70 182 78 T206 78" fill="none" stroke="${p.pine}" stroke-width="2" stroke-linecap="round" opacity="0.6"/>
            <path d="M160 88 Q172 82 184 88 T202 88" fill="none" stroke="${p.sage}" stroke-width="2" stroke-linecap="round" opacity="0.6"/>
            <path d="M36 68 Q46 58 58 64 Q68 56 78 68 Z" fill="${p.cardBg}" opacity="0.85"/>`
        };

      case 'sensory_headphones':
        return {
          bg: `
            <rect width="240" height="180" fill="${p.sky}"/>
            <circle cx="120" cy="92" r="64" fill="${p.sky2}"/>
            <path d="M0 136 Q120 118 240 136 L240 180 L0 180 Z" fill="${p.ground}"/>`,
          mid: `
            <!-- Big cozy over-ear noise-canceling headphones -->
            <path d="M74 102 C74 44 166 44 166 102" fill="none" stroke="${p.pine}" stroke-width="10" stroke-linecap="round"/>
            <path d="M74 102 C74 48 166 48 166 102" fill="none" stroke="${p.ink}" stroke-width="1.8"/>
            <rect x="58" y="86" width="26" height="46" rx="12" fill="${p.pine}" stroke="${p.ink}" stroke-width="2"/>
            <rect x="76" y="92" width="10" height="34" rx="5" fill="${p.warm}"/>
            <rect x="156" y="86" width="26" height="46" rx="12" fill="${p.pine}" stroke="${p.ink}" stroke-width="2"/>
            <rect x="154" y="92" width="10" height="34" rx="5" fill="${p.warm}"/>
            <!-- Calm peaceful center aura -->
            <circle cx="120" cy="108" r="20" fill="${p.cardBg}" stroke="${p.sage}" stroke-width="1.8"/>
            <path d="M111 108 Q120 100 129 108" stroke="${p.pine}" stroke-width="2.2" fill="none" stroke-linecap="round"/>
            <path d="M114 115 Q120 119 126 115" stroke="${p.pine}" stroke-width="2" fill="none" stroke-linecap="round"/>`,
          fg: `
            <!-- Soft buffered sound ripples outside cups -->
            <path d="M44 96 Q38 108 44 120" fill="none" stroke="${p.sage}" stroke-width="2" stroke-linecap="round" opacity="0.65"/>
            <path d="M196 96 Q202 108 196 120" fill="none" stroke="${p.sage}" stroke-width="2" stroke-linecap="round" opacity="0.65"/>`
        };

      case 'break_card':
        return {
          bg: `
            <rect width="240" height="180" fill="${p.sky2}"/>
            <circle cx="186" cy="40" r="24" fill="${p.sky}"/>
            <path d="M0 132 Q80 112 160 130 T240 124 L240 180 L0 180 Z" fill="${p.ground}"/>`,
          mid: `
            <!-- Clear illustrated AAC / PECS communication card -->
            <rect x="54" y="42" width="132" height="92" rx="14" fill="${p.cardBg}" stroke="${p.pine}" stroke-width="2.4"/>
            <rect x="64" y="52" width="112" height="46" rx="8" fill="${p.sky2}"/>
            <!-- Peaceful leaf/heart emblem inside card -->
            <circle cx="120" cy="75" r="16" fill="${p.cardBg}" stroke="${p.pine}" stroke-width="2"/>
            <path d="M112 76 L118 82 L129 69" stroke="${p.pine}" stroke-width="2.8" fill="none" stroke-linecap="round" stroke-linejoin="round"/>
            <rect x="78" y="106" width="84" height="18" rx="9" fill="${p.pine}"/>
            <text x="120" y="118" text-anchor="middle" font-family="IBM Plex Mono, monospace" font-size="9.5" font-weight="700" fill="#ffffff">BREAK / HELP</text>`,
          fg: `
            <!-- Welcoming speech bubble + sparkle -->
            <rect x="164" y="26" width="48" height="24" rx="10" fill="${p.warm}" stroke="${p.ink}" stroke-width="1.5"/>
            <text x="188" y="41" text-anchor="middle" font-family="DM Sans, sans-serif" font-size="9" font-weight="700" fill="#ffffff">OKAY!</text>`
        };

      case 'waiting_timer':
        return {
          bg: `
            <rect width="240" height="180" fill="${p.sky}"/>
            <circle cx="52" cy="40" r="22" fill="${p.sky2}"/>
            <path d="M0 134 Q100 120 240 134 L240 180 L0 180 Z" fill="${p.ground}"/>`,
          mid: `
            <!-- Friendly wooden visual sand timer -->
            <rect x="82" y="34" width="76" height="10" rx="5" fill="${p.pine}" stroke="${p.ink}" stroke-width="1.8"/>
            <rect x="82" y="132" width="76" height="10" rx="5" fill="${p.pine}" stroke="${p.ink}" stroke-width="1.8"/>
            <path d="M92 44 L120 88 L148 44 Z" fill="${p.cardBg}" stroke="${p.ink}" stroke-width="1.8" stroke-linejoin="round"/>
            <path d="M104 62 L120 88 L136 62 Z" fill="${p.gold}"/>
            <path d="M92 132 L120 88 L148 132 Z" fill="${p.cardBg}" stroke="${p.ink}" stroke-width="1.8" stroke-linejoin="round"/>
            <path d="M98 132 L120 106 L142 132 Z" fill="${p.warm}"/>
            <line x1="120" y1="88" x2="120" y2="112" stroke="${p.gold}" stroke-width="2" stroke-dasharray="2 3"/>`,
          fg: `
            <!-- Visual 1-2-3 waiting steps pill -->
            <rect x="158" y="106" width="56" height="24" rx="12" fill="${p.cardBg}" stroke="${p.pine}" stroke-width="1.6"/>
            <circle cx="172" cy="118" r="4" fill="${p.pine}"/>
            <circle cx="186" cy="118" r="4" fill="${p.sage}"/>
            <circle cx="200" cy="118" r="4" fill="${p.gold}"/>`
        };

      case 'dentist_visit':
        return {
          bg: `
            <rect width="240" height="180" fill="${p.sky2}"/>
            <rect x="150" y="20" width="60" height="44" rx="6" fill="${p.cardBg}" stroke="${p.sage}" stroke-width="1.5"/>
            <path d="M0 136 H240 V180 H0 Z" fill="${p.sky}"/>`,
          mid: `
            <!-- Cozy clinic chair & warm star overhead lamp -->
            <path d="M120 12 V32" stroke="${p.ink}" stroke-width="2.5"/>
            <path d="M104 32 H136 L130 42 H110 Z" fill="${p.gold}" stroke="${p.ink}" stroke-width="1.6"/>
            <path d="M74 128 H158 L172 96 H124 L108 62 H86 L98 104 H74 Z" fill="${p.sage}" stroke="${p.ink}" stroke-width="2" stroke-linejoin="round"/>
            <rect x="96" y="128" width="44" height="12" rx="4" fill="${p.pine}" stroke="${p.ink}" stroke-width="1.8"/>
            <!-- Cool protective sunglasses icon -->
            <rect x="148" y="54" width="22" height="12" rx="5" fill="${p.pine}" stroke="${p.ink}" stroke-width="1.6"/>
            <rect x="174" y="54" width="22" height="12" rx="5" fill="${p.pine}" stroke="${p.ink}" stroke-width="1.6"/>
            <line x1="170" y1="59" x2="174" y2="59" stroke="${p.ink}" stroke-width="2"/>`,
          fg: `
            <circle cx="52" cy="60" r="14" fill="${p.cardBg}" stroke="${p.warm}" stroke-width="1.8"/>
            <path d="M46 60 L50 64 L58 55" stroke="${p.pine}" stroke-width="2.2" fill="none" stroke-linecap="round"/>`
        };

      case 'school_bus':
        return {
          bg: `
            <rect width="240" height="180" fill="${p.sky2}"/>
            <circle cx="196" cy="34" r="16" fill="${p.gold}" opacity="0.75"/>
            <circle cx="38" cy="112" r="24" fill="${p.ground}"/>
            <circle cx="204" cy="108" r="28" fill="${p.ground}"/>
            <rect x="0" y="128" width="240" height="52" fill="#d7d4cb"/>
            <line x1="0" y1="152" x2="240" y2="152" stroke="#ffffff" stroke-width="2.5" stroke-dasharray="14 12"/>`,
          mid: `
            <!-- Friendly yellow school bus -->
            <rect x="38" y="64" width="162" height="62" rx="12" fill="${p.gold}" stroke="${p.ink}" stroke-width="2.2"/>
            <rect x="38" y="98" width="162" height="8" fill="${p.warm}"/>
            <rect x="50" y="74" width="26" height="20" rx="4" fill="${p.cardBg}" stroke="${p.ink}" stroke-width="1.6"/>
            <rect x="84" y="74" width="26" height="20" rx="4" fill="${p.cardBg}" stroke="${p.ink}" stroke-width="1.6"/>
            <rect x="118" y="74" width="26" height="20" rx="4" fill="${p.cardBg}" stroke="${p.ink}" stroke-width="1.6"/>
            <rect x="152" y="74" width="36" height="20" rx="4" fill="${p.sky2}" stroke="${p.ink}" stroke-width="1.6"/>
            <!-- Smiling passenger silhouette in window -->
            <circle cx="97" cy="86" r="6" fill="${p.skin1}" stroke="${p.ink}" stroke-width="1.3"/>
            <circle cx="76" cy="128" r="14" fill="${p.ink}"/><circle cx="76" cy="128" r="6" fill="${p.cardBg}"/>
            <circle cx="164" cy="128" r="14" fill="${p.ink}"/><circle cx="164" cy="128" r="6" fill="${p.cardBg}"/>`,
          fg: `
            <rect x="150" y="34" width="58" height="20" rx="10" fill="${p.cardBg}" stroke="${p.pine}" stroke-width="1.5"/>
            <text x="179" y="47" text-anchor="middle" font-family="IBM Plex Mono, monospace" font-size="8" font-weight="700" fill="${p.pine}">BUCKLED</text>`
        };

      case 'fire_drill':
        return {
          bg: `
            <rect width="240" height="180" fill="${p.sky}"/>
            <rect x="0" y="130" width="240" height="50" fill="${p.ground}"/>
            <rect x="148" y="42" width="64" height="92" rx="4" fill="${p.sky2}" stroke="${p.ink}" stroke-width="2"/>`,
          mid: `
            <!-- Calm green EXIT sign above doorway -->
            <rect x="156" y="20" width="48" height="18" rx="4" fill="${p.pine}" stroke="${p.ink}" stroke-width="1.6"/>
            <text x="180" y="32" text-anchor="middle" font-family="IBM Plex Mono, monospace" font-size="9" font-weight="700" fill="#ffffff">EXIT</text>
            <!-- Teacher + child walking calmly with comfort headphones -->
            <circle cx="114" cy="70" r="14" fill="${p.skin2}" stroke="${p.ink}" stroke-width="1.8"/>
            <path d="M98 130 C100 92 128 92 130 130 Z" fill="${p.pine}" stroke="${p.ink}" stroke-width="1.8"/>
            <circle cx="68" cy="86" r="12" fill="${p.skin1}" stroke="${p.ink}" stroke-width="1.8"/>
            <path d="M56 84 C56 71 80 71 80 84" fill="none" stroke="${p.warm}" stroke-width="3.2" stroke-linecap="round"/>
            <circle cx="56" cy="86" r="4" fill="${p.warm}"/><circle cx="80" cy="86" r="4" fill="${p.warm}"/>
            <path d="M55 130 C57 104 79 104 81 130 Z" fill="${p.shirt2}" stroke="${p.ink}" stroke-width="1.8"/>
            <!-- Connected calm walking path -->
            <path d="M81 112 L98 106" stroke="${p.ink}" stroke-width="2.2" stroke-linecap="round"/>`,
          fg: `
            <path d="M162 110 H196 M188 102 L198 110 L188 118" fill="none" stroke="${p.pine}" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"/>`
        };

      case 'celebration_star':
        return {
          bg: `
            <rect width="240" height="180" fill="${p.sky}"/>
            <circle cx="120" cy="90" r="66" fill="${p.sky2}" opacity="0.8"/>
            <path d="M0 138 Q120 116 240 138 L240 180 L0 180 Z" fill="${p.ground}"/>`,
          mid: `
            <!-- Radiant achievement star medallion + ribbon -->
            <path d="M104 106 L94 148 L112 138 L120 150 L128 138 L146 148 L136 106 Z" fill="${p.pine}" stroke="${p.ink}" stroke-width="1.8" stroke-linejoin="round"/>
            <polygon points="120,34 134,68 170,71 142,94 150,128 120,110 90,128 98,94 70,71 106,68" fill="${p.gold}" stroke="${p.ink}" stroke-width="2.2" stroke-linejoin="round"/>
            <circle cx="120" cy="84" r="14" fill="${p.cardBg}" stroke="${p.pine}" stroke-width="2"/>
            <path d="M113 84 L118 89 L128 78" stroke="${p.pine}" stroke-width="2.6" fill="none" stroke-linecap="round" stroke-linejoin="round"/>`,
          fg: `
            <circle cx="48" cy="54" r="5" fill="${p.warm}" opacity="0.75"/>
            <circle cx="194" cy="58" r="6" fill="${p.pine}" opacity="0.5"/>
            <circle cx="58" cy="118" r="4" fill="${p.coral}" opacity="0.65"/>
            <circle cx="186" cy="116" r="5" fill="${p.gold}" opacity="0.85"/>`
        };

      case 'classroom_circle':
      default:
        return {
          bg: `
            <rect width="240" height="180" fill="${p.sky}"/>
            <!-- Classroom visual schedule board on wall -->
            <rect x="44" y="22" width="152" height="58" rx="6" fill="${p.cardBg}" stroke="${p.ink}" stroke-width="1.8"/>
            <rect x="54" y="34" width="26" height="22" rx="4" fill="${p.sky2}" stroke="${p.pine}" stroke-width="1.4"/>
            <rect x="88" y="34" width="26" height="22" rx="4" fill="${p.ground}" stroke="${p.pine}" stroke-width="1.4"/>
            <rect x="122" y="34" width="26" height="22" rx="4" fill="#fef3c7" stroke="${p.warm}" stroke-width="1.4"/>
            <rect x="156" y="34" width="26" height="22" rx="4" fill="${p.sky2}" stroke="${p.sage}" stroke-width="1.4"/>
            <rect x="0" y="118" width="240" height="62" fill="${p.wood}" opacity="0.5"/>`,
          mid: `
            <!-- Cozy circle-time rug & seated learners -->
            <ellipse cx="120" cy="144" rx="92" ry="22" fill="${p.ground}" stroke="${p.pine}" stroke-width="1.8"/>
            <circle cx="74" cy="108" r="13" fill="${p.skin1}" stroke="${p.ink}" stroke-width="1.8"/>
            <path d="M58 142 C60 123 88 123 90 142 Z" fill="${p.shirt1}" stroke="${p.ink}" stroke-width="1.8"/>
            <circle cx="120" cy="104" r="14" fill="${p.skin2}" stroke="${p.ink}" stroke-width="1.8"/>
            <path d="M103 140 C105 120 135 120 137 140 Z" fill="${p.shirt2}" stroke="${p.ink}" stroke-width="1.8"/>
            <circle cx="166" cy="108" r="13" fill="${p.skin1}" stroke="${p.ink}" stroke-width="1.8"/>
            <path d="M150 142 C152 123 180 123 182 142 Z" fill="${p.sage}" stroke="${p.ink}" stroke-width="1.8"/>`,
          fg: `
            <circle cx="70" cy="108" r="1.5" fill="${p.ink}"/><circle cx="78" cy="108" r="1.5" fill="${p.ink}"/>
            <circle cx="116" cy="104" r="1.5" fill="${p.ink}"/><circle cx="124" cy="104" r="1.5" fill="${p.ink}"/>
            <circle cx="162" cy="108" r="1.5" fill="${p.ink}"/><circle cx="170" cy="108" r="1.5" fill="${p.ink}"/>`
        };
    }
  }

  function renderScene(page, idx, visualStyle) {
    const style = visualStyle || 'illustrated';
    const pageNo = String((Number(idx) || 0) + 1).padStart(2, '0');

    // 1. Custom real environment photo uploaded by BCBA or parent
    if (page && page.custom_image && /^data:image\/(png|jpeg|jpg|webp|gif);base64,/i.test(page.custom_image)) {
      return `
        <div class="story-depth-stage story-style-photo" data-story-depth-stage aria-hidden="true">
          <div class="story-depth-layer" data-depth="0.50">
            <img src="${escHtml(page.custom_image)}" alt="Story scene ${pageNo}" style="width:100%;height:100%;object-fit:cover;display:block">
          </div>
          <span class="story-photo-badge">${pageNo} · Photo</span>
        </div>`;
    }

    const sceneId = (page && page.scene) || inferSceneFromText(page && page.text, idx);

    // 2. PECS / Boardmaker high-contrast visual symbol style
    if (style === 'pecs') {
      return renderPecsSymbol(sceneId, pageNo);
    }

    // 3. Multi-plane 2.5D illustrated storybook / calm-pastel vector scene
    const p = paletteFor(style);
    const layers = getIllustratedLayers(sceneId, p);
    return `
      <div class="story-depth-stage story-style-${escHtml(style)}" data-story-depth-stage aria-hidden="true">
        <div class="story-depth-layer" data-depth="0.14">
          <svg viewBox="0 0 240 180" preserveAspectRatio="xMidYMid slice">${layers.bg}</svg>
        </div>
        <div class="story-depth-layer" data-depth="0.50">
          <svg viewBox="0 0 240 180" preserveAspectRatio="xMidYMid meet">${layers.mid}</svg>
        </div>
        <div class="story-depth-layer" data-depth="0.86">
          <svg viewBox="0 0 240 180" preserveAspectRatio="xMidYMid meet">
            ${layers.fg}
            <rect x="14" y="14" width="32" height="16" rx="8" fill="#ffffff" opacity="0.9" stroke="${p.sage}" stroke-width="1"/>
            <text x="30" y="25" text-anchor="middle" font-family="IBM Plex Mono, monospace" font-size="8.5" font-weight="700" fill="${p.pine}">${pageNo}</text>
          </svg>
        </div>
      </div>`;
  }

  function openPrintableBooklet(story) {
    const c = (story && story.content) || { title: 'Social Story', sentences: [] };
    const sentences = Array.isArray(c.sentences) ? c.sentences : [];
    const style = c.visual_style || 'illustrated';
    const win = window.open('', '_blank', 'width=900,height=760');
    if (!win) {
      alert('Please allow pop-ups briefly to open the printable storybook booklet.');
      return;
    }
    const cardsHtml = sentences.map((x, idx) => `
      <div class="bk-page">
        <div class="bk-art">${renderScene(x, idx, style)}</div>
        <div class="bk-meta">Page ${String(idx + 1).padStart(2, '0')} · ${escHtml(x.type || 'Descriptive')}</div>
        <p class="bk-text">${escHtml(x.text)}</p>
      </div>
    `).join('');

    const comp = c.comprehension;
    const compHtml = comp ? `
      <div class="bk-page bk-quiz">
        <div class="bk-meta">Interactive Check-In · Try It Together</div>
        <p class="bk-text" style="font-weight:700">${escHtml(comp.prompt)}</p>
        <ul style="margin:8px 0 0;padding-left:18px;font-size:13px;line-height:1.5">
          ${(comp.options || []).map((o) => `<li>${escHtml(o.label)}</li>`).join('')}
        </ul>
      </div>` : '';

    win.document.write(`<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${escHtml(c.title)} — Printable Social Story Booklet</title>
    <style>
      *{box-sizing:border-box}
      body{font-family:-apple-system,BlinkMacSystemFont,'DM Sans',sans-serif;background:#f6f5f1;color:#191815;margin:0;padding:24px}
      .bar{display:flex;justify-content:space-between;align-items:center;max-width:860px;margin:0 auto 18px;padding-bottom:12px;border-bottom:1px solid #d4cfc3}
      .bar button{background:#0f5c5c;color:#fff;border:none;border-radius:8px;padding:9px 16px;font-weight:600;cursor:pointer}
      .grid{display:grid;grid-template-columns:repeat(2,1fr);gap:16px;max-width:860px;margin:0 auto}
      .bk-page{background:#fff;border:1px solid #d4cfc3;border-radius:10px;padding:14px;break-inside:avoid}
      .bk-art .story-depth-stage{position:relative;width:100%;aspect-ratio:4/3;border-radius:8px;overflow:hidden;border:1px solid #e2ddd3;margin-bottom:10px}
      .bk-art .story-depth-layer{position:absolute;inset:0;width:100%;height:100%}
      .bk-art svg{width:100%;height:100%;display:block}
      .bk-meta{font-family:ui-monospace,monospace;font-size:11px;font-weight:700;color:#0f5c5c;text-transform:uppercase;margin-bottom:4px}
      .bk-text{font-family:Georgia,serif;font-size:15px;line-height:1.45;margin:0;color:#191815}
      @media print{body{background:#fff;padding:0}.bar{display:none!important}.grid{gap:12px}}
    </style></head><body>
      <div class="bar">
        <div>
          <div style="font-family:ui-monospace,monospace;font-size:11px;color:#0f5c5c;text-transform:uppercase">Effective Behavioral Approach · Carol Gray 10.2 Booklet</div>
          <h1 style="margin:2px 0 0;font-family:Georgia,serif;font-size:22px">${escHtml(c.title)}</h1>
        </div>
        <button type="button" onclick="window.print()">Print / Save PDF</button>
      </div>
      <div class="grid">${cardsHtml}${compHtml}</div>
    </body></html>`);
    win.document.close();
  }

  global.EbaStoryArt = {
    SCENES,
    inferSceneFromText,
    renderScene,
    openPrintableBooklet
  };
})(window);
