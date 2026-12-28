/*
 * EbaFx — Signature Visual, WebGL2 OKLab Shader & Physics Motion Library
 * Zero-dependency vanilla frontend engine for Effective Behavioral Approach (EBA)
 * Synthesizes installed skills: design-taste-frontend (fx.js OKLab WebGL2 shaders + moments),
 * signature-web-effects (#05 Spiral Gallery, #10 Bayer Dither Explosion), and emil-design-eng (FLIP springs).
 */
(function (global) {
  'use strict';

  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
  const isReducedMotion = () =>
    typeof window !== 'undefined' &&
    window.matchMedia &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const isFinePointer = () =>
    typeof window !== 'undefined' &&
    window.matchMedia &&
    window.matchMedia('(hover: hover) and (pointer: fine)').matches;

  /* ==========================================================================
     1. OKLab Perceptual Color Engine (ported from design-taste-frontend/fx.js)
     ========================================================================== */
  const toLin = (v) => (v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4));
  const toGam = (v) => (v <= 0.0031308 ? v * 12.92 : 1.055 * Math.pow(v, 1 / 2.4) - 0.055);

  function hexToRgb(hex) {
    let h = String(hex || '#000000').trim().replace(/^#/, '');
    if (h.length === 3 || h.length === 4) h = h.split('').map((c) => c + c).join('');
    const n = parseInt(h.slice(0, 6), 16);
    if (!Number.isFinite(n)) return [0, 0, 0];
    return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
  }

  function rgbToLab(rgb) {
    const r = toLin(rgb[0]);
    const g = toLin(rgb[1]);
    const b = toLin(rgb[2]);
    const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
    const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
    const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
    return [
      0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s,
      1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s,
      0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s
    ];
  }

  function labToLinear(lab) {
    const L = lab[0];
    const a = lab[1];
    const b = lab[2];
    const l = Math.pow(L + 0.3963377774 * a + 0.2158037573 * b, 3);
    const m = Math.pow(L - 0.1055613458 * a - 0.0638541728 * b, 3);
    const s = Math.pow(L - 0.0894841775 * a - 1.2914855480 * b, 3);
    return [
      4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
      -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
      -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s
    ];
  }

  function labToHex(lab) {
    let lin = labToLinear(lab);
    const ok = (c) => c[0] >= -1e-4 && c[0] <= 1.0001 && c[1] >= -1e-4 && c[1] <= 1.0001 && c[2] >= -1e-4 && c[2] <= 1.0001;
    if (!ok(lin)) {
      const L = clamp(lab[0], 0, 1);
      let lo = 0;
      let hi = 1;
      for (let i = 0; i < 14; i++) {
        const k = (lo + hi) * 0.5;
        if (ok(labToLinear([L, lab[1] * k, lab[2] * k]))) lo = k;
        else hi = k;
      }
      lin = labToLinear([L, lab[1] * lo, lab[2] * lo]);
    }
    return '#' + lin.map((v) => Math.round(clamp(toGam(clamp(v, 0, 1)), 0, 1) * 255).toString(16).padStart(2, '0')).join('');
  }

  const labOf = (c) => rgbToLab(hexToRgb(c));
  const mixLab = (a, b, t) => {
    const A = labOf(a);
    const B = labOf(b);
    return [A[0] + (B[0] - A[0]) * t, A[1] + (B[1] - A[1]) * t, A[2] + (B[2] - A[2]) * t];
  };
  const mixHex = (a, b, t) => labToHex(mixLab(a, b, t));

  /* ==========================================================================
     2. WebGL2 / WebGL1 Fullscreen Fragment Shader Engine (context-budget safe)
     ========================================================================== */
  const GLSL_COMMON = `
float fx_hash(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}
vec2 fx_grad(vec2 i) {
  float a = fx_hash(i) * 6.2831853;
  return vec2(cos(a), sin(a));
}
float fx_noise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  float a = dot(fx_grad(i), f);
  float b = dot(fx_grad(i + vec2(1.0, 0.0)), f - vec2(1.0, 0.0));
  float c = dot(fx_grad(i + vec2(0.0, 1.0)), f - vec2(0.0, 1.0));
  float d = dot(fx_grad(i + vec2(1.0, 1.0)), f - vec2(1.0, 1.0));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}
float fx_fbm(vec2 p) {
  float s = 0.0;
  float a = 0.5;
  mat2 r = mat2(0.8, 0.6, -0.6, 0.8);
  for (int i = 0; i < 4; i++) {
    s += a * fx_noise(p);
    p = r * p * 2.03 + vec2(1.7, 9.2);
    a *= 0.5;
  }
  return s;
}
vec3 fx_srgb(vec3 lin) {
  lin = clamp(lin, 0.0, 1.0);
  return mix(lin * 12.92, 1.055 * pow(max(lin, vec3(0.0001)), vec3(1.0 / 2.4)) - 0.055, step(vec3(0.0031308), lin));
}
vec3 fx_rgb(vec3 lab) {
  float L = clamp(lab.x, 0.0, 1.0);
  vec3 lms = vec3(
    L + 0.3963377774 * lab.y + 0.2158037573 * lab.z,
    L - 0.1055613458 * lab.y - 0.0638541728 * lab.z,
    L - 0.0894841775 * lab.y - 1.2914855480 * lab.z
  );
  lms = lms * lms * lms;
  vec3 lin = vec3(
    dot(lms, vec3(4.0767416621, -3.3077115913, 0.2309699292)),
    dot(lms, vec3(-1.2684380046, 2.6097574011, -0.3413193965)),
    dot(lms, vec3(-0.0041960863, -0.7034186147, 1.7076147010))
  );
  return fx_srgb(lin);
}
vec3 fx_dither(vec3 c) {
  float n = fx_hash(gl_FragCoord.xy) - 0.5;
  return clamp(c + n / 255.0, 0.0, 1.0);
}
float fx_calm(vec2 uv, vec2 center, float rad) {
  float asp = u_res.x / max(u_res.y, 1.0);
  vec2 d = (uv - center) * vec2(asp * 0.65, 1.0);
  return 1.0 - smoothstep(rad * 0.38, rad, length(d));
}
`;

  const CONTOUR_FRAG_BODY = `
uniform vec3 u_kGround;
uniform vec3 u_kInk;
uniform vec3 u_kIdx;
uniform vec3 u_kHigh;
uniform vec3 u_kLow;
uniform vec2 u_off;
uniform float u_levels;
uniform float u_scale;
uniform float u_opacity;
uniform float u_calm;
uniform vec2 u_calmCenter;

float ct_height(vec2 p, float t) {
  vec2 w = vec2(fx_noise(p * 0.42 + vec2(t, 3.7)), fx_noise(p * 0.42 + vec2(-2.9, 1.3 - t * 0.83)));
  p += w * 0.36;
  float s = 0.0;
  float a = 1.0;
  float nrm = 0.0;
  for (int i = 0; i < 3; i++) {
    s += a * fx_noise(p);
    nrm += a;
    p = mat2(1.6, 1.2, -1.2, 1.6) * p + vec2(5.3, 1.9);
    a *= 0.42;
  }
  return s / sqrt(nrm);
}
float ct_field(vec2 fc, float t) {
  vec2 p = (fc - 0.5 * u_res) / max(u_res.y, 1.0) * u_scale * 0.62 + u_off;
  return ct_height(p, t) * u_levels;
}
void main() {
  vec2 uv = vec2(gl_FragCoord.x / max(u_res.x, 1.0), 1.0 - gl_FragCoord.y / max(u_res.y, 1.0));
  float t = u_time * 0.024 + u_seed * 0.017;
  float f = ct_field(gl_FragCoord.xy, t);
#if __VERSION__ >= 300
  vec2 g = vec2(dFdx(f), dFdy(f));
#else
  vec2 g = vec2(ct_field(gl_FragCoord.xy + vec2(1.0, 0.0), t) - f, ct_field(gl_FragCoord.xy + vec2(0.0, 1.0), t) - f);
#endif
  float gl = max(length(g), 1e-5);
  float idx = floor(f + 0.5);
  float dpx = abs(f - idx) / gl;
  float every = 5.0;
  float isIdx = 1.0 - step(0.5, mod(idx, every));
  float w = 1.05 * u_dpr * mix(1.0, 1.75, isIdx);
  float cov = clamp(max(w, 1.0) * 0.5 + 0.5 - dpx, 0.0, 1.0) * min(w, 1.0);
  float gap = mix(1.0, every, isIdx) / gl;
  cov *= smoothstep(1.5 * u_dpr, 4.0 * u_dpr, gap);

  float a = cov * u_opacity * mix(0.85, 1.5, isIdx);
  float asp = u_res.x / max(u_res.y, 1.0);
  float edge = min(min(uv.x, 1.0 - uv.x) * asp, min(uv.y, 1.0 - uv.y));
  a *= mix(1.0, smoothstep(0.0, 0.22, edge), 0.45);
  a *= 1.0 - u_calm * fx_calm(uv, u_calmCenter, 0.46);

  float band = floor(f / every + 0.5);
  float el = clamp(band / 3.0, -1.0, 1.0);
  vec3 gnd = el > 0.0 ? mix(u_kGround, u_kHigh, el * 0.55) : mix(u_kGround, u_kLow, -el * 0.45);
  vec2 gn = g / max(u_dpr, 1.0);
  float lit = clamp(dot(gn, vec2(0.7, -0.7)) * 8.0, -1.0, 1.0);
  gnd.x += 0.018 * lit;

  vec3 ink = mix(u_kInk, u_kIdx, isIdx * 0.72);
  vec3 lab = mix(gnd, ink, a);
  FX_OUT = vec4(fx_dither(fx_rgb(lab)), 1.0);
}
`;

  const PAINTERLY_FRAG_BODY = `
uniform vec3 u_skyTop;
uniform vec3 u_skyMid;
uniform vec3 u_skyLow;
uniform vec3 u_glow;
uniform vec3 u_far;
uniform vec3 u_mid;
uniform vec3 u_nearLit;
uniform vec3 u_near;
uniform vec3 u_deep;
uniform float u_horizon;

float dabs(float n, float k, float soft) {
  float q = n * k;
  return (floor(q) + smoothstep(0.5 - soft, 0.5 + soft, fract(q))) / k;
}
float strokes(vec2 p, vec2 d, float len, float wid, vec2 off, float soft) {
  vec2 r = vec2(dot(p, d), dot(p, vec2(-d.y, d.x))) + off;
  float n = fx_noise(vec2(r.x * len, r.y * wid)) + 0.5 * fx_noise(vec2(r.x * len * 2.3, r.y * wid * 2.2) + 5.3);
  return dabs(n, 2.5, soft);
}
void main() {
  vec2 uv = vec2(gl_FragCoord.x / max(u_res.x, 1.0), 1.0 - gl_FragCoord.y / max(u_res.y, 1.0));
  float asp = u_res.x / max(u_res.y, 1.0);
  vec2 p = vec2((uv.x - 0.5) * asp, uv.y);
  float t = u_time * 0.025 + u_seed * 0.0137;
  vec2 so = vec2(u_seed * 0.0213, u_seed * 0.0119);
  float soft = 0.28;
  float hz = u_horizon;

  float sy = clamp(uv.y / max(hz, 0.1), 0.0, 1.0);
  vec3 col = mix(u_skyTop, u_skyMid, smoothstep(0.0, 0.75, sy));
  col = mix(col, u_skyLow, pow(smoothstep(0.28, 1.0, sy), 1.4));
  vec2 sun = vec2(0.32 * asp * 0.5 + 0.14 * sin(t * 2.0), hz * 0.78);
  vec2 ds = (p - sun) * vec2(0.5, 1.0);
  float glow = exp(-dot(ds, ds) * 4.5);
  col = mix(col, u_glow, glow * 0.55);

  float sk = strokes(p, normalize(vec2(1.0, 0.08 * sin(p.x * 1.3 + so.x))), 1.2, 7.5, so + vec2(t * 0.45, 0.0), soft);
  col = mix(col, u_glow, clamp(sk, 0.0, 1.0) * 0.18 * (0.3 + 0.7 * sy));

  float farY = hz + 0.035 * fx_fbm(vec2(p.x * 1.8 + 3.1, 1.7) + so);
  vec3 farCol = mix(u_far, u_skyLow, 0.28 * glow);
  col = mix(col, farCol, smoothstep(farY - 0.012, farY + 0.012, uv.y));

  float hm = hz + 0.08 + 0.09 * p.x + 0.032 * fx_fbm(vec2(p.x * 1.4 + 9.1, 2.3) + so);
  vec3 midCol = mix(u_mid, u_near, smoothstep(hm, hm + 0.35, uv.y) * 0.48);
  float ms = strokes(p, normalize(vec2(1.0, 0.1)), 2.2, 14.0, so + 3.0 + vec2(t * 0.1, 0.0), soft);
  midCol = mix(midCol, u_far, clamp(ms, 0.0, 1.0) * 0.28);
  col = mix(col, midCol, smoothstep(hm - 0.022, hm + 0.022, uv.y));

  float hy = hz + 0.16 - 0.22 * p.x + 0.055 * fx_fbm(vec2(p.x * 1.1 + 7.3, 4.2) + so);
  float near = smoothstep(hy - 0.035, hy + 0.022, uv.y);
  float into = clamp((uv.y - hy) / 0.45, 0.0, 1.0);
  vec3 nearCol = mix(u_nearLit, u_near, smoothstep(0.0, 0.55, into));
  nearCol = mix(nearCol, u_deep, smoothstep(0.45, 1.0, into));
  float b = 0.65 * strokes(p, normalize(vec2(1.0, -0.22)), 2.5, 14.0, so + 7.0 + vec2(t * 0.12, 0.0), soft);
  nearCol = mix(nearCol, u_nearLit, clamp(b, 0.0, 1.0) * 0.38 * (1.0 - 0.6 * into));
  col = mix(col, nearCol, near);

  vec2 v = (uv - vec2(0.5, 0.42)) * vec2(1.0, 1.2);
  col.x -= 0.04 * smoothstep(0.45, 1.0, length(v));
  FX_OUT = vec4(fx_dither(fx_rgb(col)), 1.0);
}
`;

  function compileShader(gl, type, src) {
    const sh = gl.createShader(type);
    if (!sh) return null;
    gl.shaderSource(sh, src);
    gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
      gl.deleteShader(sh);
      return null;
    }
    return sh;
  }

  function mountWebGLShader(hostEl, fragBody, getUniforms, opts) {
    const options = opts || {};
    const reduced = isReducedMotion();
    const seed = Number(options.seed || 27);
    const maxDpr = Number(options.maxDpr || 1.5);
    const fallbackCss = options.fallbackCss || '';

    const canvas = document.createElement('canvas');
    canvas.className = 'eba-fx-canvas';
    canvas.setAttribute('aria-hidden', 'true');
    hostEl.classList.add('eba-fx-host');
    hostEl.prepend(canvas);

    let gl = null;
    let isGl2 = false;
    try {
      gl = canvas.getContext('webgl2', { alpha: false, antialias: false, depth: false, stencil: false, powerPreference: 'low-power' });
      if (gl) isGl2 = true;
      else gl = canvas.getContext('webgl', { alpha: false, antialias: false, depth: false, stencil: false, powerPreference: 'low-power' });
    } catch {
      gl = null;
    }

    if (!gl) {
      canvas.remove();
      if (fallbackCss) hostEl.style.backgroundImage = fallbackCss;
      return {
        pause: () => {},
        resume: () => {},
        destroy: () => {
          hostEl.classList.remove('eba-fx-host');
        }
      };
    }

    const vertSrc = isGl2
      ? '#version 300 es\nin vec2 a_pos; void main() { gl_Position = vec4(a_pos, 0.0, 1.0); }'
      : 'attribute vec2 a_pos; void main() { gl_Position = vec4(a_pos, 0.0, 1.0); }';
    const fragHead = isGl2
      ? '#version 300 es\nprecision highp float;\nout vec4 fxOutColor;\n#define FX_OUT fxOutColor\nuniform vec2 u_res;\nuniform float u_time;\nuniform float u_seed;\nuniform float u_dpr;\n'
      : 'precision highp float;\n#define FX_OUT gl_FragColor\nuniform vec2 u_res;\nuniform float u_time;\nuniform float u_seed;\nuniform float u_dpr;\n';

    const vs = compileShader(gl, gl.VERTEX_SHADER, vertSrc);
    const fs = compileShader(gl, gl.FRAGMENT_SHADER, fragHead + GLSL_COMMON + fragBody);
    const prog = vs && fs ? gl.createProgram() : null;
    if (!prog) {
      if (vs) gl.deleteShader(vs);
      if (fs) gl.deleteShader(fs);
      canvas.remove();
      if (fallbackCss) hostEl.style.backgroundImage = fallbackCss;
      return { pause: () => {}, resume: () => {}, destroy: () => { hostEl.classList.remove('eba-fx-host'); } };
    }

    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      gl.deleteProgram(prog);
      canvas.remove();
      if (fallbackCss) hostEl.style.backgroundImage = fallbackCss;
      return { pause: () => {}, resume: () => {}, destroy: () => { hostEl.classList.remove('eba-fx-host'); } };
    }

    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    const posLoc = gl.getAttribLocation(prog, 'a_pos');
    gl.useProgram(prog);
    gl.enableVertexAttribArray(posLoc);
    gl.vertexAttribPointer(posLoc, 2, gl.FLOAT, false, 0, 0);

    const locs = {
      u_res: gl.getUniformLocation(prog, 'u_res'),
      u_time: gl.getUniformLocation(prog, 'u_time'),
      u_seed: gl.getUniformLocation(prog, 'u_seed'),
      u_dpr: gl.getUniformLocation(prog, 'u_dpr')
    };
    const customUniforms = getUniforms();
    Object.keys(customUniforms).forEach((k) => {
      locs[k] = gl.getUniformLocation(prog, k);
    });

    let width = 0;
    let height = 0;
    let dpr = 1;
    let rafId = 0;
    let inView = true;
    let paused = reduced || Boolean(options.startPaused);
    let destroyed = false;
    let elapsed = 0;
    let lastTs = 0;

    function applyUniforms() {
      gl.useProgram(prog);
      gl.uniform2f(locs.u_res, width, height);
      gl.uniform1f(locs.u_time, elapsed);
      gl.uniform1f(locs.u_seed, seed);
      gl.uniform1f(locs.u_dpr, dpr);
      Object.keys(customUniforms).forEach((k) => {
        const loc = locs[k];
        if (!loc) return;
        const val = customUniforms[k];
        if (Array.isArray(val)) {
          if (val.length === 2) gl.uniform2f(loc, val[0], val[1]);
          else if (val.length === 3) gl.uniform3f(loc, val[0], val[1], val[2]);
        } else {
          gl.uniform1f(loc, Number(val));
        }
      });
    }

    function resize() {
      if (destroyed) return;
      const r = hostEl.getBoundingClientRect();
      dpr = Math.min(window.devicePixelRatio || 1, maxDpr);
      const scale = Number(options.renderScale || 1);
      width = Math.max(2, Math.round(r.width * dpr * scale));
      height = Math.max(2, Math.round(r.height * dpr * scale));
      if (canvas.width !== width || canvas.height !== height) {
        canvas.width = width;
        canvas.height = height;
        gl.viewport(0, 0, width, height);
      }
      drawFrame();
    }

    function drawFrame() {
      if (destroyed || !width || !height) return;
      applyUniforms();
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    }

    function tick(ts) {
      if (destroyed || paused || !inView || document.visibilityState !== 'visible') {
        rafId = 0;
        lastTs = 0;
        return;
      }
      const dt = lastTs ? Math.min((ts - lastTs) / 1000, 0.05) : 0.016;
      lastTs = ts;
      elapsed += dt;
      drawFrame();
      rafId = requestAnimationFrame(tick);
    }

    const start = () => {
      if (!destroyed && !paused && inView && !rafId && document.visibilityState === 'visible') {
        lastTs = 0;
        rafId = requestAnimationFrame(tick);
      }
    };

    const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(resize) : null;
    if (ro) ro.observe(hostEl);

    const io = typeof IntersectionObserver === 'function'
      ? new IntersectionObserver((entries) => {
          inView = entries[0] ? entries[0].isIntersecting : true;
          if (inView) {
            drawFrame();
            start();
          } else if (rafId) {
            cancelAnimationFrame(rafId);
            rafId = 0;
          }
        }, { rootMargin: '120px 0px' })
      : null;
    if (io) io.observe(hostEl);

    const onVis = () => {
      if (document.visibilityState === 'hidden' && rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      } else if (document.visibilityState === 'visible') {
        start();
      }
    };
    document.addEventListener('visibilitychange', onVis);

    resize();
    start();

    return {
      pause() {
        paused = true;
        if (rafId) {
          cancelAnimationFrame(rafId);
          rafId = 0;
        }
      },
      resume() {
        if (reduced) return;
        paused = false;
        start();
      },
      isPaused: () => paused,
      destroy() {
        if (destroyed) return;
        destroyed = true;
        if (rafId) cancelAnimationFrame(rafId);
        if (ro) ro.disconnect();
        if (io) io.disconnect();
        document.removeEventListener('visibilitychange', onVis);
        try {
          gl.deleteBuffer(buf);
          gl.deleteProgram(prog);
          const ext = gl.getExtension('WEBGL_lose_context');
          if (ext) ext.loseContext();
        } catch {}
        canvas.remove();
        hostEl.classList.remove('eba-fx-host');
      }
    };
  }

  function mountContourCanvas(hostEl, opts) {
    if (!hostEl) return null;
    const o = opts || {};
    const bg = o.bg || '#06130d';
    const ink = o.ink || '#1e4a38';
    const accent = o.accent || '#34d399';
    return mountWebGLShader(hostEl, CONTOUR_FRAG_BODY, () => ({
      u_kGround: labOf(bg),
      u_kInk: mixLab(bg, ink, 0.48),
      u_kIdx: mixLab(ink, accent, 0.72),
      u_kHigh: mixLab(bg, accent, 0.16),
      u_kLow: mixLab(bg, ink, 0.10),
      u_off: [4.2, -2.6],
      u_levels: Number(o.levels || 22),
      u_scale: Number(o.scale || 1.55),
      u_opacity: Number(o.opacity || 0.46),
      u_calm: Number(o.calm != null ? o.calm : 0.85),
      u_calmCenter: Array.isArray(o.calmCenter) ? o.calmCenter : [0.5, 0.5]
    }), {
      seed: o.seed || 19,
      maxDpr: 1.5,
      renderScale: 0.9,
      fallbackCss: 'radial-gradient(ellipse 65% 45% at 50% 0%, rgba(16,185,129,0.18), transparent 70%)'
    });
  }

  function mountPainterlyCanvas(hostEl, opts) {
    if (!hostEl) return null;
    const o = opts || {};
    const dark = Boolean(o.dark);
    const bg = o.bg || (dark ? '#081912' : '#f6f8f7');
    const accent = o.accent || '#059669';
    const warm = o.warm || '#34d399';
    return mountWebGLShader(hostEl, PAINTERLY_FRAG_BODY, () => {
      if (dark) {
        return {
          u_skyTop: labOf(mixHex(bg, '#040c08', 0.45)),
          u_skyMid: labOf(bg),
          u_skyLow: labOf(mixHex(accent, warm, 0.34)),
          u_glow: labOf(mixHex('#6ee7b7', accent, 0.35)),
          u_far: labOf(mixHex(bg, accent, 0.42)),
          u_mid: labOf(mixHex(bg, accent, 0.25)),
          u_nearLit: labOf(mixHex(accent, '#34d399', 0.24)),
          u_near: labOf(mixHex(bg, '#06130d', 0.45)),
          u_deep: labOf('#040c08'),
          u_horizon: Number(o.horizon || 0.46)
        };
      }
      return {
        u_skyTop: labOf(mixHex(bg, accent, 0.05)),
        u_skyMid: labOf(bg),
        u_skyLow: labOf(mixHex(bg, warm, 0.12)),
        u_glow: labOf('#ecfdf5'),
        u_far: labOf(mixHex(bg, accent, 0.16)),
        u_mid: labOf(mixHex(bg, accent, 0.28)),
        u_nearLit: labOf(mixHex(bg, accent, 0.38)),
        u_near: labOf(mixHex(bg, accent, 0.52)),
        u_deep: labOf(mixHex(bg, '#071710', 0.32)),
        u_horizon: Number(o.horizon || 0.48)
      };
    }, {
      seed: o.seed || 41,
      maxDpr: 1.25,
      renderScale: 0.65,
      startPaused: Boolean(o.startPaused),
      fallbackCss: dark
        ? 'linear-gradient(150deg, #06130d 0%, #0b2b1e 58%, #047857 100%)'
        : 'linear-gradient(160deg, #f6f8f7 0%, #e6f5ee 60%, #d1fae5 100%)'
    });
  }

  /* ==========================================================================
     3. Mechanical Odometer Counter Rolls (from design-taste-frontend/moments)
     ========================================================================== */
  const rolledKeys = new Set();

  function mountCounterRolls(root, opts) {
    if (!root || isReducedMotion()) return () => {};
    const o = opts || {};
    const routeKey = String(o.routeKey || '');
    const selector = o.selector || '[data-fx-count], .stat-card .stat';
    const els = Array.from(root.querySelectorAll(selector)).filter((el) => {
      if (el.children.length > 0) return false;
      const t = (el.textContent || '').trim();
      return /\d/.test(t) && t.length <= 16 && !el.querySelector('.fx-odometer-col');
    });
    if (!els.length) return () => {};

    if (routeKey) {
      if (rolledKeys.has(routeKey)) return () => {};
      rolledKeys.add(routeKey);
    }

    const anims = [];
    const duration = Number(o.duration || 420);
    const stagger = Number(o.stagger || 40);
    const cellEm = 1.18;

    const built = els.slice(0, 10).map((el) => {
      const text = el.textContent.trim();
      el.setAttribute('aria-label', text);
      el.classList.add('fx-odometer');
      const frag = document.createDocumentFragment();
      const cols = [];
      for (const ch of text) {
        if (/\d/.test(ch)) {
          const target = Number(ch);
          const turns = 1;
          const col = document.createElement('span');
          col.className = 'fx-odometer-col';
          col.setAttribute('aria-hidden', 'true');
          const strip = document.createElement('span');
          strip.className = 'fx-odometer-strip';
          for (let d = 0; d <= turns * 10; d++) {
            const cell = document.createElement('span');
            cell.textContent = String((target + d) % 10);
            strip.appendChild(cell);
          }
          col.appendChild(strip);
          frag.appendChild(col);
          cols.push({ strip, turns });
        } else {
          const span = document.createElement('span');
          span.className = 'fx-odometer-ch';
          span.setAttribute('aria-hidden', 'true');
          span.textContent = ch;
          frag.appendChild(span);
        }
      }
      el.textContent = '';
      el.appendChild(frag);
      return { el, text, cols };
    });

    function runRoll(items) {
      items.forEach(({ el, text, cols }, n) => {
        let settled = 0;
        const finishEl = () => {
          settled += 1;
          if (settled >= cols.length && el.classList.contains('fx-odometer')) {
            el.classList.remove('fx-odometer');
            el.removeAttribute('aria-label');
            el.textContent = text;
          }
        };
        if (!cols.length) return;
        cols.forEach(({ strip, turns }, c) => {
          if (typeof strip.animate !== 'function') {
            finishEl();
            return;
          }
          const a = strip.animate(
            [{ transform: 'translateY(0)' }, { transform: `translateY(${(-turns * 10 * cellEm).toFixed(2)}em)` }],
            {
              duration: duration + c * 55,
              delay: n * stagger,
              easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
              fill: 'forwards'
            }
          );
          a.finished.then(() => {
            try { a.cancel(); } catch {}
            finishEl();
          }, () => {
            finishEl();
          });
          anims.push(a);
        });
      });
    }

    if (o.waitForIntersect && typeof IntersectionObserver === 'function') {
      let fired = false;
      const io = new IntersectionObserver((entries) => {
        if (!fired && entries.some((e) => e.isIntersecting)) {
          fired = true;
          runRoll(built);
          io.disconnect();
        }
      }, { threshold: 0.25 });
      io.observe(els[0]);
      return () => {
        io.disconnect();
        anims.forEach((a) => { try { a.cancel(); } catch {} });
      };
    }

    runRoll(built);
    return () => {
      anims.forEach((a) => { try { a.cancel(); } catch {} });
    };
  }

  /* ==========================================================================
     4. Damped Pointer-Tracking Surface Spotlight (Fine Pointer Only)
     ========================================================================== */
  function mountSpotlight(root, selector) {
    if (!root || isReducedMotion() || !isFinePointer()) return () => {};
    const cards = Array.from(root.querySelectorAll(selector || '.stat-card, .fx-spot-card, .tier-card, .workflow-card'));
    if (!cards.length) return () => {};

    const cleanups = [];
    cards.forEach((card) => {
      card.classList.add('fx-spot-surface');
      let tx = 50;
      let ty = 50;
      let cx = 50;
      let cy = 50;
      let rafId = 0;
      let lastTs = 0;

      function tick(ts) {
        if (document.visibilityState !== 'visible') {
          rafId = 0;
          return;
        }
        const dt = lastTs ? Math.min((ts - lastTs) / 1000, 0.05) : 0.016;
        lastTs = ts;
        const k = 1 - Math.exp(-12 * dt);
        cx += (tx - cx) * k;
        cy += (ty - cy) * k;
        card.style.setProperty('--fx-mx', cx.toFixed(1) + '%');
        card.style.setProperty('--fx-my', cy.toFixed(1) + '%');
        if (Math.hypot(tx - cx, ty - cy) > 0.25) {
          rafId = requestAnimationFrame(tick);
        } else {
          rafId = 0;
        }
      }

      const wake = () => {
        if (!rafId && document.visibilityState === 'visible') {
          lastTs = 0;
          rafId = requestAnimationFrame(tick);
        }
      };

      const onEnter = (e) => {
        const r = card.getBoundingClientRect();
        if (!r.width || !r.height) return;
        tx = clamp(((e.clientX - r.left) / r.width) * 100, 0, 100);
        ty = clamp(((e.clientY - r.top) / r.height) * 100, 0, 100);
        cx = tx;
        cy = ty;
        card.style.setProperty('--fx-mx', cx.toFixed(1) + '%');
        card.style.setProperty('--fx-my', cy.toFixed(1) + '%');
        card.classList.add('fx-spot-hot');
      };

      const onMove = (e) => {
        const r = card.getBoundingClientRect();
        if (!r.width || !r.height) return;
        tx = clamp(((e.clientX - r.left) / r.width) * 100, 0, 100);
        ty = clamp(((e.clientY - r.top) / r.height) * 100, 0, 100);
        wake();
      };

      const onLeave = () => {
        card.classList.remove('fx-spot-hot');
        if (rafId) {
          cancelAnimationFrame(rafId);
          rafId = 0;
        }
      };

      card.addEventListener('pointerenter', onEnter, { passive: true });
      card.addEventListener('pointermove', onMove, { passive: true });
      card.addEventListener('pointerleave', onLeave, { passive: true });
      cleanups.push(() => {
        if (rafId) cancelAnimationFrame(rafId);
        card.removeEventListener('pointerenter', onEnter);
        card.removeEventListener('pointermove', onMove);
        card.removeEventListener('pointerleave', onLeave);
      });
    });

    return () => {
      cleanups.forEach((fn) => { try { fn(); } catch {} });
    };
  }

  /* ==========================================================================
     5. FLIP Spring-Sliding Active Pill Engine (layoutId across SPA re-renders)
     ========================================================================== */
  const pillMemory = {};

  function getGroupActivePill(group) {
    return group.querySelector('.active, .on, [aria-selected="true"]');
  }

  function capturePills(root) {
    if (!root || isReducedMotion()) return;
    const groups = root.querySelectorAll('[data-fx-pill-group]');
    groups.forEach((group) => {
      const id = group.getAttribute('data-fx-pill-group');
      const active = getGroupActivePill(group);
      if (!id || !active) return;
      const gr = group.getBoundingClientRect();
      const ar = active.getBoundingClientRect();
      if (!gr.width || !ar.width) return;
      pillMemory[id] = {
        left: ar.left - gr.left + group.scrollLeft,
        top: ar.top - gr.top + group.scrollTop,
        width: ar.width,
        height: ar.height,
        label: (active.textContent || '').trim()
      };
    });
  }

  function animatePills(root) {
    if (!root || isReducedMotion()) return;
    const groups = root.querySelectorAll('[data-fx-pill-group]');
    groups.forEach((group) => {
      const id = group.getAttribute('data-fx-pill-group');
      const active = getGroupActivePill(group);
      if (!id || !active) return;
      const prev = pillMemory[id];
      const gr = group.getBoundingClientRect();
      const ar = active.getBoundingClientRect();
      if (!gr.width || !ar.width) return;

      const cur = {
        left: ar.left - gr.left + group.scrollLeft,
        top: ar.top - gr.top + group.scrollTop,
        width: ar.width,
        height: ar.height,
        label: (active.textContent || '').trim()
      };
      pillMemory[id] = cur;

      if (!prev || (Math.abs(prev.left - cur.left) < 1 && Math.abs(prev.top - cur.top) < 1 && Math.abs(prev.width - cur.width) < 1)) {
        return;
      }

      if (typeof active.animate !== 'function') return;
      const dx = prev.left - cur.left;
      const dy = prev.top - cur.top;
      if (Math.abs(dy) > 4 && Math.abs(dx) < 4) return;
      const sx = clamp(prev.width / Math.max(cur.width, 1), 0.72, 1.45);
      active.animate(
        [
          { transform: `translate3d(${dx.toFixed(1)}px, 0, 0) scaleX(${sx.toFixed(3)})` },
          { transform: 'translate3d(0, 0, 0) scaleX(1)' }
        ],
        {
          duration: 210,
          easing: 'cubic-bezier(0.22, 1, 0.36, 1)'
        }
      );
    });
  }

  /* ==========================================================================
     6. Physics Token Celebration Engine (Kid Mode, Sensory-Safe)
     ========================================================================== */
  function burstTokens(originEl, opts) {
    if (isReducedMotion()) return;
    const o = opts || {};
    if (o.calmMode) return;
    const count = Math.min(48, Number(o.count || 26));
    const colors = o.colors || ['#0f5c5c', '#d97706', '#156347', '#0d9488', '#f59e0b'];

    const canvas = document.createElement('canvas');
    canvas.className = 'eba-fx-burst-canvas';
    canvas.setAttribute('aria-hidden', 'true');
    document.body.appendChild(canvas);

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const W = window.innerWidth;
    const H = window.innerHeight;
    canvas.width = Math.round(W * dpr);
    canvas.height = Math.round(H * dpr);
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      canvas.remove();
      return;
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    let ox = W * 0.5;
    let oy = H * 0.45;
    if (originEl && typeof originEl.getBoundingClientRect === 'function') {
      const r = originEl.getBoundingClientRect();
      if (r.width && r.height) {
        ox = r.left + r.width * 0.5;
        oy = r.top + r.height * 0.4;
      }
    }

    const particles = Array.from({ length: count }, (_, i) => {
      const ang = (-Math.PI * 0.5) + ((i / count) - 0.5) * Math.PI * 1.35 + (Math.random() - 0.5) * 0.35;
      const spd = 210 + Math.random() * 290;
      return {
        x: ox,
        y: oy,
        vx: Math.cos(ang) * spd,
        vy: Math.sin(ang) * spd - 90,
        size: 4.5 + Math.random() * 5,
        rot: Math.random() * Math.PI * 2,
        vrot: (Math.random() - 0.5) * 7,
        color: colors[i % colors.length],
        shape: i % 3,
        life: 0,
        maxLife: 0.95 + Math.random() * 0.55
      };
    });

    let lastTs = 0;
    function step(ts) {
      const dt = lastTs ? Math.min((ts - lastTs) / 1000, 0.04) : 0.016;
      lastTs = ts;
      ctx.clearRect(0, 0, W, H);
      let alive = 0;
      for (const p of particles) {
        p.life += dt;
        if (p.life >= p.maxLife) continue;
        alive++;
        p.vy += 560 * dt;
        p.vx *= Math.pow(0.985, dt * 60);
        p.x += p.vx * dt;
        p.y += p.vy * dt;
        p.rot += p.vrot * dt;
        const alpha = clamp(1 - Math.pow(p.life / p.maxLife, 2.2), 0, 1);

        ctx.save();
        ctx.globalAlpha = alpha;
        ctx.translate(p.x, p.y);
        ctx.rotate(p.rot);
        ctx.fillStyle = p.color;
        if (p.shape === 0) {
          // 5-point star
          ctx.beginPath();
          for (let j = 0; j < 5; j++) {
            const a1 = (j * 2 * Math.PI) / 5 - Math.PI / 2;
            const a2 = a1 + Math.PI / 5;
            ctx.lineTo(Math.cos(a1) * p.size, Math.sin(a1) * p.size);
            ctx.lineTo(Math.cos(a2) * p.size * 0.48, Math.sin(a2) * p.size * 0.48);
          }
          ctx.closePath();
          ctx.fill();
        } else if (p.shape === 1) {
          ctx.beginPath();
          ctx.arc(0, 0, p.size * 0.62, 0, Math.PI * 2);
          ctx.fill();
        } else {
          ctx.fillRect(-p.size * 0.6, -p.size * 0.35, p.size * 1.2, p.size * 0.7);
        }
        ctx.restore();
      }
      if (alive > 0 && document.visibilityState === 'visible') {
        requestAnimationFrame(step);
      } else {
        canvas.remove();
      }
    }
    requestAnimationFrame(step);
  }

  /* ==========================================================================
     7. Subtle Damped Magnetic Spring Primary CTA (Fine Pointer Only)
     ========================================================================== */
  function mountMagnetic(root, selector) {
    if (!root || isReducedMotion() || !isFinePointer()) return () => {};
    const btns = Array.from(root.querySelectorAll(selector || '[data-fx-magnetic]'));
    if (!btns.length) return () => {};

    const cleanups = [];
    btns.forEach((btn) => {
      let tx = 0;
      let ty = 0;
      let cx = 0;
      let cy = 0;
      let rafId = 0;
      let lastTs = 0;

      function tick(ts) {
        const dt = lastTs ? Math.min((ts - lastTs) / 1000, 0.05) : 0.016;
        lastTs = ts;
        const k = 1 - Math.exp(-13 * dt);
        cx += (tx - cx) * k;
        cy += (ty - cy) * k;
        btn.style.transform = `translate3d(${cx.toFixed(2)}px, ${cy.toFixed(2)}px, 0)`;
        if (Math.hypot(tx - cx, ty - cy) > 0.05) {
          rafId = requestAnimationFrame(tick);
        } else {
          if (tx === 0 && ty === 0) btn.style.transform = '';
          rafId = 0;
        }
      }

      const wake = () => {
        if (!rafId && document.visibilityState === 'visible') {
          lastTs = 0;
          rafId = requestAnimationFrame(tick);
        }
      };

      const onMove = (e) => {
        const r = btn.getBoundingClientRect();
        if (!r.width || !r.height) return;
        const nx = clamp((e.clientX - (r.left + r.width * 0.5)) / (r.width * 0.5), -1, 1);
        const ny = clamp((e.clientY - (r.top + r.height * 0.5)) / (r.height * 0.5), -1, 1);
        tx = nx * 5.5;
        ty = ny * 4.5;
        wake();
      };

      const onLeave = () => {
        tx = 0;
        ty = 0;
        wake();
      };

      btn.addEventListener('pointermove', onMove, { passive: true });
      btn.addEventListener('pointerleave', onLeave, { passive: true });
      cleanups.push(() => {
        if (rafId) cancelAnimationFrame(rafId);
        btn.style.transform = '';
        btn.removeEventListener('pointermove', onMove);
        btn.removeEventListener('pointerleave', onLeave);
      });
    });

    return () => {
      cleanups.forEach((fn) => { try { fn(); } catch {} });
    };
  }

  /* ==========================================================================
     8. #10 Ordered Bayer 4x4 Dither Radial Corona (Signature Web Effects)
     ========================================================================== */
  const BAYER_4X4 = [
    0, 8, 2, 10,
    12, 4, 14, 6,
    3, 11, 1, 9,
    15, 7, 13, 5
  ];

  function mountDitherCorona(sectionEl, opts) {
    if (!sectionEl) return () => {};
    const o = opts || {};
    const canvas = sectionEl.querySelector('.fx-dither-canvas');
    if (!canvas) return () => {};
    const ctx = canvas.getContext('2d');
    if (!ctx) return () => {};

    const reduced = isReducedMotion();
    const dotColor = o.dotColor || 'rgba(52, 211, 153, 0.28)';
    const streakColor = o.streakColor || 'rgba(16, 185, 129, 0.36)';
    const gridStep = Number(o.gridStep || 6);

    let particles = [];
    let width = 0;
    let height = 0;
    let targetP = 0;
    let currentP = 0;
    let rafId = 0;
    let lastTs = 0;
    let inView = false;

    function seed() {
      const r = sectionEl.getBoundingClientRect();
      const dpr = Math.min(window.devicePixelRatio || 1, 1.75);
      width = Math.max(10, Math.round(r.width));
      height = Math.max(10, Math.round(r.height));
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

      const cx = width * (width < 768 ? 0.5 : 0.72);
      const cy = height * 0.54;
      const minDim = Math.min(width, height);
      const rInner = minDim * 0.16;
      const rOuter = minDim * 0.62;
      const step = width < 768 ? gridStep + 2 : gridStep;

      particles = [];
      for (let y = Math.max(0, cy - rOuter); y <= Math.min(height, cy + rOuter); y += step) {
        for (let x = Math.max(0, cx - rOuter); x <= Math.min(width, cx + rOuter); x += step) {
          const dx = x - cx;
          const dy = y - cy;
          const dist = Math.hypot(dx, dy);
          if (dist < rInner || dist > rOuter) continue;
          const ang = Math.atan2(dy, dx);
          const rayMod = 0.8 + 0.2 * Math.sin(ang * 7 + 0.6) * Math.cos(ang * 3 - 0.4);
          const normR = (dist - rInner) / (rOuter - rInner);
          const intensity = Math.pow(1 - normR, 1.85) * rayMod;
          const gx = Math.floor(x / step) & 3;
          const gy = Math.floor(y / step) & 3;
          const threshold = (BAYER_4X4[gy * 4 + gx] + 0.5) / 16;
          if (intensity > threshold) {
            const invR = 1 / (dist || 1);
            const h = Math.abs(Math.sin(x * 12.9898 + y * 78.233) * 43758.5453) % 1;
            particles.push({
              x0: x,
              y0: y,
              nx: dx * invR,
              ny: dy * invR,
              speed: 0.45 + h * 1.25,
              size: intensity > 0.62 ? 2.1 : 1.4
            });
          }
        }
      }
      render(currentP);
    }

    function render(p) {
      ctx.clearRect(0, 0, width, height);
      const burst = reduced ? 0 : Math.pow(clamp(p, 0, 1), 1.45);
      const maxTravel = Math.max(width, height) * 0.24;

      if (burst < 0.04) {
        ctx.fillStyle = dotColor;
        for (let i = 0; i < particles.length; i++) {
          const pt = particles[i];
          ctx.fillRect(Math.round(pt.x0), Math.round(pt.y0), pt.size, pt.size);
        }
        return;
      }

      ctx.strokeStyle = streakColor;
      ctx.lineCap = 'round';
      ctx.lineWidth = 1.05 + burst * 0.65;
      ctx.beginPath();
      for (let i = 0; i < particles.length; i++) {
        const pt = particles[i];
        const travel = burst * maxTravel * pt.speed * 0.55;
        const streak = burst * (10 + 74 * pt.speed);
        const tx = pt.x0 + pt.nx * travel;
        const ty = pt.y0 + pt.ny * travel;
        ctx.moveTo(tx, ty);
        ctx.lineTo(tx + pt.nx * streak, ty + pt.ny * streak);
      }
      ctx.stroke();
    }

    function computeP() {
      const r = sectionEl.getBoundingClientRect();
      const vh = window.innerHeight || 800;
      // 0 when section enters center, rises smoothly toward 1 as visitor scrolls past
      return clamp((vh * 0.65 - r.top) / Math.max(r.height * 0.9, 260), 0, 1);
    }

    function tick(ts) {
      if (document.visibilityState !== 'visible') {
        rafId = 0;
        return;
      }
      const dt = lastTs ? Math.min((ts - lastTs) / 1000, 0.05) : 0.016;
      lastTs = ts;
      targetP = computeP();
      currentP += (targetP - currentP) * (1 - Math.exp(-8 * dt));
      render(currentP);
      if (Math.abs(targetP - currentP) > 0.002) {
        rafId = requestAnimationFrame(tick);
      } else {
        rafId = 0;
      }
    }

    const wake = () => {
      if (!reduced && inView && !rafId && document.visibilityState === 'visible') {
        lastTs = 0;
        rafId = requestAnimationFrame(tick);
      }
    };

    const io = typeof IntersectionObserver === 'function'
      ? new IntersectionObserver((entries) => {
          inView = entries[0] ? entries[0].isIntersecting : false;
          if (inView) {
            targetP = computeP();
            render(reduced ? 0 : currentP);
            wake();
          }
        }, { rootMargin: '120px 0px' })
      : null;
    if (io) io.observe(sectionEl);

    const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(seed) : null;
    if (ro) ro.observe(sectionEl);

    const onScroll = () => { if (inView) wake(); };
    window.addEventListener('scroll', onScroll, { passive: true });
    seed();

    return () => {
      if (rafId) cancelAnimationFrame(rafId);
      if (io) io.disconnect();
      if (ro) ro.disconnect();
      window.removeEventListener('scroll', onScroll);
    };
  }

  /* ==========================================================================
     9. #05 Orbiting Spiral Clinical Ecosystem (Signature Web Effects)
     ========================================================================== */
  function mountSpiralEcosystem(sectionEl) {
    if (!sectionEl) return () => {};
    const items = Array.from(sectionEl.querySelectorAll('.spiral-node'));
    if (!items.length) return () => {};
    const captionEl = sectionEl.querySelector('[data-spiral-caption]');
    const reduced = isReducedMotion();
    const mobileMq = window.matchMedia('(max-width: 767px)');

    const BASE_SPEED = 0.075;
    let angle = 0.35;
    let speed = BASE_SPEED;
    let targetSpeed = BASE_SPEED;
    let hoveredIdx = -1;
    let inView = false;
    let rafId = 0;
    let lastTs = 0;

    function layout() {
      if (mobileMq.matches) {
        items.forEach((item) => { item.style.transform = ''; item.style.zIndex = ''; });
        return;
      }
      const w = sectionEl.clientWidth;
      const h = sectionEl.clientHeight;
      const rMin = Math.max(190, Math.min(w, h) * 0.27);
      const rMaxY = Math.min(h * 0.33, 224);
      const rMaxX = Math.min(w * 0.41, 460);
      const arms = 3;

      items.forEach((item, i) => {
        const arm = i % arms;
        const step = Math.floor(i / arms);
        const maxSteps = Math.max(1, Math.ceil(items.length / arms) - 1);
        const t = step / maxSteps;

        const rx = Math.min(rMaxX, (rMin + (rMaxY - rMin) * Math.pow(t, 0.95)) * clamp((w / Math.max(h, 1)) * 0.82, 1.15, 1.65));
        const ry = rMin * 0.86 + (rMaxY - rMin * 0.86) * Math.pow(t, 0.95);
        const theta = (arm * Math.PI * 2) / arms + step * 0.56 + angle;
        const x = Math.cos(theta) * rx;
        const y = Math.sin(theta) * ry;
        const baseScale = 0.86 + 0.18 * t;
        const hoverBoost = i === hoveredIdx ? 1.12 : 1;

        item.style.transform = `translate3d(${x.toFixed(2)}px, ${y.toFixed(2)}px, 0) scale(${(baseScale * hoverBoost).toFixed(3)})`;
        item.style.zIndex = i === hoveredIdx ? '12' : String(Math.round(2 + t * 5));
        item.classList.toggle('is-focused', i === hoveredIdx);
      });
    }

    function tick(ts) {
      if (!inView || reduced || mobileMq.matches || document.visibilityState !== 'visible') {
        rafId = 0;
        return;
      }
      const dt = lastTs ? Math.min((ts - lastTs) / 1000, 0.05) : 0.016;
      lastTs = ts;
      speed += (targetSpeed - speed) * (1 - Math.exp(-5 * dt));
      angle += speed * dt;
      layout();
      rafId = requestAnimationFrame(tick);
    }

    const start = () => {
      if (!rafId && inView && !reduced && !mobileMq.matches && document.visibilityState === 'visible') {
        lastTs = 0;
        rafId = requestAnimationFrame(tick);
      }
    };

    const listeners = [];
    items.forEach((item, idx) => {
      const onEnter = () => {
        hoveredIdx = idx;
        targetSpeed = 0.012;
        if (captionEl) captionEl.textContent = item.getAttribute('data-detail') || item.getAttribute('data-title') || '';
        layout();
      };
      const onLeave = () => {
        if (hoveredIdx === idx) hoveredIdx = -1;
        targetSpeed = BASE_SPEED;
        if (captionEl) captionEl.textContent = 'Hover or focus any clinical pillar to inspect how it connects to the single record.';
        layout();
      };
      item.addEventListener('pointerenter', onEnter);
      item.addEventListener('pointerleave', onLeave);
      item.addEventListener('focus', onEnter);
      item.addEventListener('blur', onLeave);
      listeners.push(() => {
        item.removeEventListener('pointerenter', onEnter);
        item.removeEventListener('pointerleave', onLeave);
        item.removeEventListener('focus', onEnter);
        item.removeEventListener('blur', onLeave);
      });
    });

    const io = typeof IntersectionObserver === 'function'
      ? new IntersectionObserver((entries) => {
          inView = entries[0] ? entries[0].isIntersecting : false;
          if (inView) { layout(); start(); }
        }, { rootMargin: '120px 0px' })
      : null;
    if (io) io.observe(sectionEl);

    const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(layout) : null;
    if (ro) ro.observe(sectionEl);

    layout();

    return () => {
      if (rafId) cancelAnimationFrame(rafId);
      if (io) io.disconnect();
      if (ro) ro.disconnect();
      listeners.forEach((fn) => { try { fn(); } catch {} });
    };
  }

  /* ==========================================================================
     10. Scroll Progress Hairline
     ========================================================================== */
  function mountScrollProgress() {
    let bar = document.querySelector('.eba-scroll-progress');
    if (!bar) {
      bar = document.createElement('div');
      bar.className = 'eba-scroll-progress';
      bar.setAttribute('aria-hidden', 'true');
      document.body.prepend(bar);
    }
    let rafId = 0;
    const update = () => {
      rafId = 0;
      const doc = document.documentElement;
      const max = Math.max(1, doc.scrollHeight - window.innerHeight);
      const p = clamp(window.scrollY / max, 0, 1);
      bar.style.transform = `scaleX(${p.toFixed(4)})`;
    };
    const onScroll = () => { if (!rafId) rafId = requestAnimationFrame(update); };
    window.addEventListener('scroll', onScroll, { passive: true });
    update();
    return () => {
      if (rafId) cancelAnimationFrame(rafId);
      window.removeEventListener('scroll', onScroll);
      bar.remove();
    };
  }

  /* ==========================================================================
     11. Unified SPA Lifecycle Manager (zero leaked WebGL contexts / listeners)
     ========================================================================== */
  let activeCleanups = [];
  let activePainterly = null;

  function destroyAll() {
    activeCleanups.forEach((fn) => { try { fn(); } catch {} });
    activeCleanups = [];
    activePainterly = null;
  }

  function mountAppRoot(root, opts) {
    destroyAll();
    if (!root) return;
    const o = opts || {};

    // 1. Login Topographic Contour Shader (Astra Pine-Obsidian Emerald, at most 1 WebGL context)
    const contourHost = root.querySelector('[data-fx-contour]');
    if (contourHost) {
      const handle = mountContourCanvas(contourHost, {
        bg: '#06130d',
        ink: '#1e4a38',
        accent: '#34d399',
        calm: 0.88,
        calmCenter: [0.5, 0.48],
        seed: 23
      });
      if (handle) activeCleanups.push(handle.destroy);
    }

    // 2. Painterly Landscape Shader for Kid Mode or Storybook Reader (at most 1 WebGL context)
    const painterlyHost = root.querySelector('[data-fx-painterly]');
    if (painterlyHost && !contourHost) {
      const mode = painterlyHost.getAttribute('data-fx-painterly') || 'light';
      const handle = mountPainterlyCanvas(painterlyHost, {
        dark: mode === 'dark',
        startPaused: Boolean(o.kidCalmMode),
        seed: mode === 'dark' ? 53 : 31
      });
      if (handle) {
        activePainterly = handle;
        activeCleanups.push(handle.destroy);
      }
    }

    // 3. FLIP Spring-Sliding Active Pills
    animatePills(root);

    // 4. Damped Pointer Spotlight on KPI & Studio Cards
    activeCleanups.push(mountSpotlight(root, '.stat-card, .fx-spot-card, .bcba-client-card, .kpi-card'));

    // 5. Mechanical Odometer Digit Rolls (once per route key)
    activeCleanups.push(mountCounterRolls(root, { routeKey: o.routeKey || '', selector: '.stat-card .stat, [data-fx-count]' }));

    // 6. Subtle Magnetic Pull on primary studio CTA
    activeCleanups.push(mountMagnetic(root, '[data-fx-magnetic]'));
  }

  function setPainterlyPaused(paused) {
    if (!activePainterly) return;
    if (paused) activePainterly.pause();
    else activePainterly.resume();
  }

  global.EbaFx = {
    version: '20261214_1',
    mountContourCanvas,
    mountPainterlyCanvas,
    mountCounterRolls,
    mountSpotlight,
    capturePills,
    animatePills,
    burstTokens,
    mountMagnetic,
    mountDitherCorona,
    mountSpiralEcosystem,
    mountScrollProgress,
    mountAppRoot,
    setPainterlyPaused,
    destroyAll
  };
})(window);
