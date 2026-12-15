/**
 * EbaStoryArt — Bespoke Gouache Picture-Book Engine, Clinical SVG Iconography & 2-Up Booklet Printer
 * Supports 3 clinical visual modes + real familiar-environment photos:
 *   1. 'illustrated' — Art-directed hand-painted gouache children's picture-book plates (/story-scenes/*.jpg)
 *   2. 'pecs'        — High-contrast AAC / Boardmaker-inspired clinical vector communication symbols
 *   3. 'calm_pastel' — Low-arousal sensory-calm edition of the gouache picture-book art
 * Zero OS emojis anywhere. All UI icons use consistent 24x24 / 1.7px stroke authored SVGs.
 */
(function (global) {
  const ART_VER = '20261214_3';

  const SCENES = [
    { id: 'lego_play', label: 'LEGO & Shared Table', pecsLabel: 'MY SPACE · PLAY', alt: 'Two children happily building a wooden and interlocking block castle together at a sunlit table' },
    { id: 'classroom_circle', label: 'Classroom & Circle Time', pecsLabel: 'CIRCLE TIME', alt: 'Teacher reading an illustrated picture book to calm children sitting on floor cushions' },
    { id: 'calm_breath', label: 'Calm Breath & Safe Body', pecsLabel: 'CALM BREATH', alt: 'Child sitting cross-legged on a sage cushion taking a slow calming breath by a sunny window' },
    { id: 'sensory_headphones', label: 'Comfort Headphones', pecsLabel: 'HEADPHONES', alt: 'Calm child wearing pine-teal noise-canceling headphones holding a soft plush bear in a sunlit hallway' },
    { id: 'break_card', label: 'Break / Help Card (FCT)', pecsLabel: 'BREAK PLEASE', alt: 'Child calmly handing a leaf visual break card to a warm kneeling therapist' },
    { id: 'waiting_timer', label: 'Visual Wait Timer', pecsLabel: 'WAIT MY TURN', alt: 'Child patiently watching a wooden hourglass sand timer beside colorful blocks' },
    { id: 'dentist_visit', label: 'Dentist / Helper Visit', pecsLabel: 'SAFE VISIT', alt: 'Child smiling in cool dark-teal sunglasses in a cozy mint clinic chair with a friendly helper' },
    { id: 'school_bus', label: 'School Bus Routine', pecsLabel: 'SCHOOL BUS', alt: 'Calm child with headphones smiling out the window of a honey-yellow school bus along autumn trees' },
    { id: 'fire_drill', label: 'Safe Exit & Fire Drill', pecsLabel: 'CALM EXIT', alt: 'Students walking calmly in a line with a reassuring teacher toward open sunlit double doors' },
    { id: 'celebration_star', label: 'Strength & Celebration', pecsLabel: 'PROUD MOMENT', alt: 'Proud smiling child beside a finished wooden block castle as parent and teacher celebrate' }
  ];

  const SCENE_MAP = Object.fromEntries(SCENES.map((s) => [s.id, s]));

  // Authored monochrome/duotone SVG icon paths (24x24 viewBox, 1.7px stroke, round caps/joins)
  const ICON_PATHS = {
    book: '<path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/><path d="M9 7h7"/><path d="M9 11h5"/>',
    book_open: '<path d="M2 5.5A2.5 2.5 0 0 1 4.5 3H9a3 3 0 0 1 3 3v14a2 2 0 0 0-2-2H4.5A2.5 2.5 0 0 1 2 15.5z"/><path d="M22 5.5A2.5 2.5 0 0 0 19.5 3H15a3 3 0 0 0-3 3v14a2 2 0 0 1 2-2h5.5a2.5 2.5 0 0 0 2.5-2.5z"/>',
    descriptive: '<path d="M2 5.5A2.5 2.5 0 0 1 4.5 3H9a3 3 0 0 1 3 3v14a2 2 0 0 0-2-2H4.5A2.5 2.5 0 0 1 2 15.5z"/><path d="M22 5.5A2.5 2.5 0 0 0 19.5 3H15a3 3 0 0 0-3 3v14a2 2 0 0 1 2-2h5.5a2.5 2.5 0 0 0 2.5-2.5z"/>',
    perspective: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/>',
    heart: '<path d="M19 14c1.49-1.46 3-3.21 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.76 0-3 .5-4.5 2-1.5-1.5-2.74-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4.05 3 5.5l7 7Z"/>',
    affirmative: '<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/><path d="m9 12 2 2 4-4"/>',
    leaf: '<path d="M11 20A7 7 0 0 1 9.8 6.1C15.5 5 17 4.48 19 2c1 2 2 4.18 2 8 0 5.5-4.78 10-10 10Z"/><path d="M2 21c0-3 1.85-5.36 5.08-6C9.5 14.52 12 13 13 12"/>',
    coaching: '<circle cx="12" cy="12" r="9"/><polygon points="15.5 8.5 13.7 13.7 8.5 15.5 10.3 10.3 15.5 8.5"/>',
    compass: '<circle cx="12" cy="12" r="9"/><polygon points="15.5 8.5 13.7 13.7 8.5 15.5 10.3 10.3 15.5 8.5"/>',
    message: '<path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z"/>',
    star: '<polygon points="12 2.5 14.9 8.6 21.5 9.5 16.7 14.1 17.9 20.7 12 17.5 6.1 20.7 7.3 14.1 2.5 9.5 9.1 8.6 12 2.5"/>',
    spark: '<path d="M12 3v4"/><path d="M12 17v4"/><path d="M3 12h4"/><path d="M17 12h4"/><path d="m5.6 5.6 2.8 2.8"/><path d="m15.6 15.6 2.8 2.8"/><path d="m18.4 5.6-2.8 2.8"/><path d="m8.4 15.6-2.8 2.8"/>',
    award: '<circle cx="12" cy="8.5" r="5.5"/><path d="M8.5 13.5 7 22l5-2.8L17 22l-1.5-8.5"/>',
    eye: '<path d="M2 12s3.5-6.5 10-6.5S22 12 22 12s-3.5 6.5-10 6.5S2 12 2 12z"/><circle cx="12" cy="12" r="2.8"/>',
    cloud: '<path d="M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z"/>',
    clock: '<circle cx="12" cy="12" r="9"/><polyline points="12 7 12 12 15.5 14"/>',
    wind: '<path d="M17.7 7.7a2.5 2.5 0 1 1 1.8 4.3H2"/><path d="M9.6 4.6A2 2 0 1 1 11 8H2"/><path d="M12.6 19.4A2 2 0 1 0 14 16H2"/>',
    volume: '<polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.5 8.5a5 5 0 0 1 0 7"/><path d="M19 5a10 10 0 0 1 0 14"/>',
    printer: '<polyline points="6 9 6 2 18 2 18 9"/><path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2"/><rect x="6" y="14" width="12" height="8"/>',
    camera: '<path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"/><circle cx="12" cy="13" r="4"/>',
    headphones: '<path d="M3 18v-6a9 9 0 0 1 18 0v6"/><path d="M21 19a2 2 0 0 1-2 2h-1a2 2 0 0 1-2-2v-3a2 2 0 0 1 2-2h3z"/><path d="M3 19a2 2 0 0 0 2 2h1a2 2 0 0 0 2-2v-3a2 2 0 0 0-2-2H3z"/>',
    check: '<polyline points="20 6 9 17 4 12"/>',
    shield: '<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/>',
    home: '<path d="m3 10 9-7 9 7v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><polyline points="9 22 9 12 15 12 15 22"/>',
    clinic: '<rect x="3" y="4" width="18" height="17" rx="2"/><path d="M12 8v8"/><path d="M8 12h8"/>',
    grid: '<rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/>',
    play: '<polygon points="6 4 20 12 6 20 6 4"/>',
    stop: '<rect x="5" y="5" width="14" height="14" rx="2"/>',
    arrow_left: '<line x1="19" y1="12" x2="5" y2="12"/><polyline points="12 19 5 12 12 5"/>',
    arrow_right: '<line x1="5" y1="12" x2="19" y2="12"/><polyline points="12 5 19 12 12 19"/>',
    close: '<line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>',
    sliders: '<line x1="4" y1="21" x2="4" y2="14"/><line x1="4" y1="10" x2="4" y2="3"/><line x1="12" y1="21" x2="12" y2="12"/><line x1="12" y1="8" x2="12" y2="3"/><line x1="20" y1="21" x2="20" y2="16"/><line x1="20" y1="12" x2="20" y2="3"/><line x1="1" y1="14" x2="7" y2="14"/><line x1="9" y1="8" x2="15" y2="8"/><line x1="17" y1="16" x2="23" y2="16"/>'
  };

  // Gracefully map legacy saved Unicode emojis to clean editorial SVG icon tokens
  const LEGACY_EMOJI_MAP = {
    '📖': 'book_open', '📚': 'book', '✨': 'spark', '🙂': 'perspective',
    '💬': 'message', '💚': 'leaf', '🌟': 'star', '⭐': 'star',
    '🏅': 'award', '👀': 'eye', '💭': 'cloud', '⏳': 'clock',
    '🎧': 'headphones', '🧱': 'grid', '•': 'book_open'
  };

  function escHtml(t) {
    return String(t ?? '').replace(/[&<>"]/g, (m) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[m]));
  }

  function resolveIconKey(keyOrType) {
    const raw = String(keyOrType || '').trim();
    if (LEGACY_EMOJI_MAP[raw]) return LEGACY_EMOJI_MAP[raw];
    const low = raw.toLowerCase();
    if (low === 'directive') return 'coaching';
    if (ICON_PATHS[low]) return low;
    return 'book_open';
  }

  function renderIcon(keyOrType, size = 15, cls = '') {
    const key = resolveIconKey(keyOrType);
    const body = ICON_PATHS[key] || ICON_PATHS.book_open;
    const clsAttr = cls ? ` class="eba-ico ${escHtml(cls)}"` : ' class="eba-ico"';
    return `<svg${clsAttr} width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;
  }

  function normalizeSentenceType(type) {
    const t = String(type || 'descriptive').toLowerCase();
    if (t === 'directive' || t === 'coaching') return { key: 'coaching', label: 'Coaching', icon: 'compass' };
    if (t === 'perspective') return { key: 'perspective', label: 'Perspective', icon: 'perspective' };
    if (t === 'affirmative' || t === 'reinforcement') return { key: 'affirmative', label: 'Affirmative', icon: 'leaf' };
    return { key: 'descriptive', label: 'Descriptive', icon: 'book_open' };
  }

  function renderTypeBadge(type, iconKey, whTag) {
    const info = normalizeSentenceType(type);
    const ico = iconKey && ICON_PATHS[resolveIconKey(iconKey)] ? resolveIconKey(iconKey) : info.icon;
    return `<span class="story-type-badge is-${info.key}">${renderIcon(ico, 13)}<span>${escHtml(info.label)}${whTag ? ` · ${escHtml(whTag)}` : ''}</span></span>`;
  }

  function inferSceneFromText(text, idx) {
    const s = String(text || '').toLowerCase();
    if (/lego|block|castle|build|tower|brick|toy/.test(s)) return 'lego_play';
    if (/headphone|loud|noise|ear|sound|quiet/.test(s)) return 'sensory_headphones';
    if (/fire|drill|alarm|exit|hallway|line/.test(s)) return 'fire_drill';
    if (/dentist|haircut|doctor|chair|sunglass|clinic/.test(s)) return 'dentist_visit';
    if (/bus|ride|seatbelt|driver/.test(s)) return 'school_bus';
    if (/wait|timer|turn|countdown|five|minute/.test(s)) return 'waiting_timer';
    if (/break|card|space|ask|say|tap|aac|pecs|word|help/.test(s)) return 'break_card';
    if (/breath|calm|safe|body|feel|okay|worried|tense/.test(s)) return 'calm_breath';
    if (/proud|great|enjoy|strength|grow|capable|amazing|handle|celebrat/.test(s)) return 'celebration_star';
    if (/circle|rug|classroom|school|teacher|friend|peer/.test(s)) return 'classroom_circle';
    const order = ['classroom_circle', 'lego_play', 'calm_breath', 'sensory_headphones', 'break_card', 'waiting_timer', 'celebration_star'];
    return order[Math.abs(Number(idx || 0)) % order.length];
  }

  function getSceneImageUrl(page, idx, absoluteBase) {
    const pg = (page && typeof page === 'object') ? page : { text: String(page || '') };
    if (pg.custom_image && typeof pg.custom_image === 'string' && pg.custom_image.startsWith('data:image/')) {
      return pg.custom_image;
    }
    const sceneId = (pg.scene && SCENE_MAP[pg.scene]) ? pg.scene : inferSceneFromText(pg.text, idx);
    const rel = `/story-scenes/${sceneId}.jpg?v=${ART_VER}`;
    return absoluteBase ? `${String(absoluteBase).replace(/\/$/, '')}${rel}` : rel;
  }

  function pecsGraphic(sceneId) {
    const ink = '#191815';
    const teal = '#0F5C5C';
    const warm = '#D97706';
    const soft = '#E6F0EE';
    switch (sceneId) {
      case 'lego_play':
        return `
          <rect x="66" y="78" width="108" height="32" rx="5" fill="${warm}" stroke="${ink}" stroke-width="3.5"/>
          <rect x="80" y="68" width="18" height="10" rx="2" fill="${warm}" stroke="${ink}" stroke-width="3"/>
          <rect x="111" y="68" width="18" height="10" rx="2" fill="${warm}" stroke="${ink}" stroke-width="3"/>
          <rect x="142" y="68" width="18" height="10" rx="2" fill="${warm}" stroke="${ink}" stroke-width="3"/>
          <rect x="88" y="42" width="64" height="26" rx="5" fill="${teal}" stroke="${ink}" stroke-width="3.5"/>
          <rect x="100" y="32" width="16" height="10" rx="2" fill="${teal}" stroke="${ink}" stroke-width="3"/>
          <rect x="124" y="32" width="16" height="10" rx="2" fill="${teal}" stroke="${ink}" stroke-width="3"/>`;
      case 'sensory_headphones':
        return `
          <path d="M74 92 A46 46 0 0 1 166 92" fill="none" stroke="${ink}" stroke-width="7" stroke-linecap="round"/>
          <rect x="62" y="80" width="22" height="40" rx="9" fill="${teal}" stroke="${ink}" stroke-width="3.5"/>
          <rect x="156" y="80" width="22" height="40" rx="9" fill="${teal}" stroke="${ink}" stroke-width="3.5"/>
          <circle cx="120" cy="96" r="20" fill="${soft}" stroke="${ink}" stroke-width="3"/>
          <path d="M111 98 Q120 107 129 98" fill="none" stroke="${ink}" stroke-width="3" stroke-linecap="round"/>`;
      case 'calm_breath':
        return `
          <circle cx="96" cy="76" r="26" fill="${soft}" stroke="${ink}" stroke-width="3.5"/>
          <path d="M85 73 Q90 69 94 73 M100 73 Q105 69 109 73" fill="none" stroke="${ink}" stroke-width="2.6" stroke-linecap="round"/>
          <path d="M88 86 Q96 92 104 86" fill="none" stroke="${ink}" stroke-width="2.6" stroke-linecap="round"/>
          <path d="M128 66 Q152 54 176 66" fill="none" stroke="${teal}" stroke-width="4" stroke-linecap="round"/>
          <path d="M132 82 Q156 72 182 82" fill="none" stroke="${teal}" stroke-width="4" stroke-linecap="round"/>
          <path d="M128 98 Q152 90 174 98" fill="none" stroke="${teal}" stroke-width="4" stroke-linecap="round"/>`;
      case 'break_card':
        return `
          <rect x="66" y="34" width="108" height="78" rx="10" fill="${soft}" stroke="${ink}" stroke-width="3.5"/>
          <circle cx="120" cy="73" r="22" fill="#FFFFFF" stroke="${teal}" stroke-width="3.5"/>
          <path d="M111 73 L118 80 L132 65" fill="none" stroke="${teal}" stroke-width="4" stroke-linecap="round" stroke-linejoin="round"/>`;
      case 'waiting_timer':
        return `
          <rect x="80" y="28" width="80" height="10" rx="4" fill="${ink}"/>
          <rect x="80" y="108" width="80" height="10" rx="4" fill="${ink}"/>
          <path d="M90 38 L120 73 L150 38 Z" fill="${warm}" stroke="${ink}" stroke-width="3.5" stroke-linejoin="round"/>
          <path d="M90 108 L120 73 L150 108 Z" fill="${soft}" stroke="${ink}" stroke-width="3.5" stroke-linejoin="round"/>`;
      case 'dentist_visit':
        return `
          <rect x="68" y="64" width="44" height="24" rx="10" fill="${teal}" stroke="${ink}" stroke-width="3.5"/>
          <rect x="128" y="64" width="44" height="24" rx="10" fill="${teal}" stroke="${ink}" stroke-width="3.5"/>
          <line x1="112" y1="74" x2="128" y2="74" stroke="${ink}" stroke-width="4"/>
          <path d="M98 104 Q120 118 142 104" fill="none" stroke="${ink}" stroke-width="3.5" stroke-linecap="round"/>`;
      case 'school_bus':
        return `
          <rect x="52" y="44" width="136" height="58" rx="10" fill="${warm}" stroke="${ink}" stroke-width="3.5"/>
          <rect x="64" y="54" width="32" height="22" rx="4" fill="#FFFFFF" stroke="${ink}" stroke-width="2.6"/>
          <rect x="104" y="54" width="32" height="22" rx="4" fill="#FFFFFF" stroke="${ink}" stroke-width="2.6"/>
          <rect x="144" y="54" width="32" height="22" rx="4" fill="#FFFFFF" stroke="${ink}" stroke-width="2.6"/>
          <circle cx="84" cy="106" r="12" fill="${ink}"/><circle cx="84" cy="106" r="4" fill="#FFFFFF"/>
          <circle cx="156" cy="106" r="12" fill="${ink}"/><circle cx="156" cy="106" r="4" fill="#FFFFFF"/>`;
      case 'fire_drill':
        return `
          <rect x="82" y="30" width="76" height="86" rx="6" fill="${soft}" stroke="${ink}" stroke-width="3.5"/>
          <line x1="100" y1="73" x2="140" y2="73" stroke="${teal}" stroke-width="5" stroke-linecap="round"/>
          <polyline points="128,60 142,73 128,86" fill="none" stroke="${teal}" stroke-width="5" stroke-linecap="round" stroke-linejoin="round"/>`;
      case 'celebration_star':
        return `
          <polygon points="120,26 135,58 170,62 144,86 151,118 120,101 89,118 96,86 70,62 105,58" fill="${warm}" stroke="${ink}" stroke-width="3.5" stroke-linejoin="round"/>`;
      default:
        return `
          <circle cx="120" cy="74" r="36" fill="${soft}" stroke="${ink}" stroke-width="3.5"/>
          <circle cx="107" cy="68" r="4.5" fill="${ink}"/>
          <circle cx="133" cy="68" r="4.5" fill="${ink}"/>
          <path d="M104 84 Q120 97 136 84" fill="none" stroke="${ink}" stroke-width="3.5" stroke-linecap="round"/>`;
    }
  }

  function renderScene(page, idx, visualStyle, opts) {
    const pg = (page && typeof page === 'object') ? page : { text: String(page || '') };
    const sceneNo = String(Number(idx || 0) + 1).padStart(2, '0');
    const normStyle = visualStyle === 'calm' ? 'calm_pastel' : visualStyle;
    const style = ['illustrated', 'pecs', 'calm_pastel'].includes(normStyle) ? normStyle : 'illustrated';
    const sceneId = (pg.scene && SCENE_MAP[pg.scene]) ? pg.scene : inferSceneFromText(pg.text, idx);
    const meta = SCENE_MAP[sceneId] || SCENES[0];
    const loadingAttr = (opts && opts.lazy) ? 'lazy' : 'eager';

    // 1. Custom uploaded real environment photo
    if (pg.custom_image && typeof pg.custom_image === 'string' && pg.custom_image.startsWith('data:image/')) {
      return `
        <div class="story-depth-stage story-art-plate has-photo" data-story-depth-stage>
          <div class="story-depth-layer story-art-img-layer" data-depth="0.72">
            <img src="${escHtml(pg.custom_image)}" alt="Familiar environment photo for page ${sceneNo}" class="story-art-img" loading="${loadingAttr}">
          </div>
          <span class="story-folio-pill">${sceneNo}</span>
          <span class="story-photo-badge">${renderIcon('camera', 11)}<span>Familiar Photo</span></span>
        </div>`;
    }

    // 2. PECS / High-Contrast AAC Clinical Visual Symbol Mode
    if (style === 'pecs') {
      return `
        <div class="story-depth-stage story-style-pecs" data-story-depth-stage>
          <div class="story-depth-layer" data-depth="0.50">
            <svg viewBox="0 0 240 180" role="img" aria-label="${escHtml(meta.pecsLabel)} PECS visual symbol">
              <rect x="4" y="4" width="232" height="172" rx="10" fill="#FFFFFF" stroke="#191815" stroke-width="3"/>
              ${pecsGraphic(sceneId)}
              <rect x="14" y="136" width="212" height="28" rx="6" fill="#191815"/>
              <text x="120" y="154" text-anchor="middle" font-family="IBM Plex Mono, monospace" font-size="11.5" font-weight="700" fill="#FFFFFF" letter-spacing="1">${escHtml(meta.pecsLabel)}</text>
            </svg>
          </div>
          <span class="story-folio-pill is-pecs">${sceneNo}</span>
        </div>`;
    }

    // 3. Bespoke Hand-Painted Gouache Picture-Book Plate (Illustrated or Sensory-Calm)
    const imgUrl = `/story-scenes/${sceneId}.jpg?v=${ART_VER}`;
    const calmCls = style === 'calm_pastel' ? ' story-style-calm' : '';
    return `
      <div class="story-depth-stage story-art-plate${calmCls}" data-story-depth-stage>
        <div class="story-depth-layer story-art-img-layer" data-depth="0.78">
          <img src="${escHtml(imgUrl)}" alt="${escHtml(meta.alt)}" class="story-art-img" loading="${loadingAttr}" decoding="async">
        </div>
        ${style === 'calm_pastel' ? '<div class="story-calm-veil" aria-hidden="true"></div>' : ''}
        <span class="story-folio-pill">${sceneNo}</span>
      </div>`;
  }

  function openPrintableBooklet(story) {
    const c = (story && story.content) || { title: 'Social Story', sentences: [] };
    const sentences = Array.isArray(c.sentences) ? c.sentences : [];
    const style = c.visual_style || 'illustrated';
    const origin = (typeof window !== 'undefined' && window.location && window.location.origin && window.location.origin !== 'null') ? window.location.origin : '';
    const win = window.open('', '_blank', 'width=940,height=780');
    if (!win) {
      window.print();
      return;
    }
    const cardsHtml = sentences.map((x, idx) => {
      const info = normalizeSentenceType(x.type);
      const artHtml = style === 'pecs'
        ? renderScene(x, idx, 'pecs')
        : `<div class="story-art-plate${style === 'calm_pastel' ? ' story-style-calm' : ''}"><img src="${escHtml(getSceneImageUrl(x, idx, origin))}" alt="" class="story-art-img"><span class="story-folio-pill">${String(idx + 1).padStart(2, '0')}</span></div>`;
      return `
        <div class="bk-page">
          <div class="bk-art">${artHtml}</div>
          <div class="bk-meta">${renderIcon(x.icon || info.icon, 13)}<span>Page ${String(idx + 1).padStart(2, '0')} · ${escHtml(info.label)}${x.wh_tag ? ` · ${escHtml(x.wh_tag)}` : ''}</span></div>
          <p class="bk-text">${escHtml(x.text)}</p>
        </div>`;
    }).join('');

    const comp = c.comprehension;
    const compHtml = comp && Array.isArray(comp.options) ? `
      <div class="bk-page bk-quiz">
        <div class="bk-meta">${renderIcon('check', 13)}<span>Interactive "Try It!" Discussion Guide</span></div>
        <p class="bk-text" style="font-weight:600;margin-bottom:8px">${escHtml(comp.prompt)}</p>
        <ul style="margin:8px 0 0;padding-left:18px;font-size:13px;line-height:1.55;color:#292524">
          ${comp.options.map((o) => `<li style="margin-bottom:4px">${escHtml(o.label)}</li>`).join('')}
        </ul>
      </div>` : '';

    win.document.write(`<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${escHtml(c.title)} — Printable Social Story Booklet</title>
    <link href="https://fonts.googleapis.com/css2?family=DM+Sans:wght@400;500;600;700&family=Fraunces:opsz,wght@9..144,500;9..144,600&family=IBM+Plex+Mono:wght@500;600&display=swap" rel="stylesheet">
    <style>
      *{box-sizing:border-box}
      body{font-family:'DM Sans',-apple-system,sans-serif;background:#f6f5f1;color:#191815;margin:0;padding:24px}
      .bar{display:flex;justify-content:space-between;align-items:center;gap:14px;max-width:880px;margin:0 auto 20px;padding-bottom:14px;border-bottom:1px solid #d9d4c7}
      .bar button{display:inline-flex;align-items:center;gap:7px;background:#0f5c5c;color:#fff;border:none;border-radius:8px;padding:9px 16px;font-family:inherit;font-weight:600;font-size:13px;cursor:pointer}
      .grid{display:grid;grid-template-columns:repeat(2,1fr);gap:16px;max-width:880px;margin:0 auto}
      .bk-page{background:#faf8f3;border:1px solid #ded9cc;border-radius:12px;padding:14px;break-inside:avoid}
      .bk-art .story-art-plate,.bk-art .story-depth-stage{position:relative;width:100%;aspect-ratio:4/3;border-radius:9px;overflow:hidden;border:1px solid #e2ddd3;margin-bottom:11px;background:#f4f0e6}
      .bk-art .story-art-img{width:100%;height:100%;object-fit:cover;display:block}
      .bk-art .story-style-calm .story-art-img{filter:saturate(0.64) contrast(0.92) brightness(1.04)}
      .bk-art .story-depth-layer{position:absolute;inset:0;width:100%;height:100%}
      .bk-art svg{width:100%;height:100%;display:block}
      .story-folio-pill{position:absolute;top:8px;left:8px;font-family:'IBM Plex Mono',monospace;font-size:10px;font-weight:600;padding:2px 7px;border-radius:999px;background:rgba(250,248,243,0.92);color:#0f5c5c;border:1px solid rgba(15,92,92,0.22)}
      .bk-meta{display:inline-flex;align-items:center;gap:6px;font-family:'IBM Plex Mono',monospace;font-size:11px;font-weight:600;color:#0f5c5c;margin-bottom:6px}
      .bk-meta svg{flex-shrink:0}
      .bk-text{font-family:'Fraunces',Georgia,serif;font-size:15.5px;line-height:1.48;margin:0;color:#191815}
      @media print{body{background:#fff;padding:0}.bar{display:none!important}.grid{gap:12px}}
    </style></head><body>
      <div class="bar">
        <div>
          <div style="font-family:'IBM Plex Mono',monospace;font-size:11px;color:#0f5c5c;font-weight:600">Effective Behavioral Approach · Carol Gray 10.2 Booklet</div>
          <h1 style="margin:2px 0 0;font-family:'Fraunces',Georgia,serif;font-size:22px;font-weight:600">${escHtml(c.title)}</h1>
        </div>
        <button type="button" onclick="window.print()">${renderIcon('printer', 15)}<span>Print / Save PDF</span></button>
      </div>
      <div class="grid">${cardsHtml}${compHtml}</div>
    </body></html>`);
    win.document.close();
  }

  global.EbaStoryArt = {
    ART_VER,
    SCENES,
    inferSceneFromText,
    getSceneImageUrl,
    renderIcon,
    renderTypeBadge,
    normalizeSentenceType,
    renderScene,
    openPrintableBooklet
  };
})(window);
