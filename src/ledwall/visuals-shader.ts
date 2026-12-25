/**
 * GLSL3 generative visual engine for the LED walls:
 * 14 distinct beat-locked, palette-driven, spectrum-reactive club visuals +
 * 5 phrase transitions + DJ gesture effects (scratch, filter, bassCut) +
 * buildup countdown (dropIn <= 8) + DROPROOM / drop-word typographic hits.
 */

export const VISUAL_COUNT = 14;

export const VISUAL_NAMES = [
  'Hyper Tunnel',
  'Liquid Metal',
  'Wireframe Terrain',
  'Kaleidoscope Mandala',
  'Supernova Particles',
  'Moire Interference',
  'Neon Ink',
  'Crystal Growth',
  'Data-Mosh Glitch',
  'Spectrum Monolith',
  'Point Dancers',
  'Solar Eclipse',
  'Cyber Grid Horizon',
  'Harmonic Ribbons',
] as const;

export const VISUAL_VERT = /* glsl */ `
precision highp float;
in vec3 position;
out vec2 vUv;
void main() {
  vUv = position.xy * 0.5 + 0.5;
  gl_Position = vec4(position.xy, 0.0, 1.0);
}`;

export const VISUAL_FRAG = /* glsl */ `
precision highp float;
in vec2 vUv;
out vec4 oColor;

uniform float uBeat;
uniform float uBeatPhase;
uniform float uBarPhase;
uniform float uTime;
uniform float uAspect;
uniform float uKick;
uniform float uSnare;
uniform float uHat;
uniform float uBass;
uniform float uMid;
uniform float uHigh;
uniform float uEnergy;
uniform float uBuildup;
uniform float uDropEnergy;
uniform float uBlackout;
uniform float uBassCut;
uniform float uFilter;
uniform float uScratch;
uniform float uDeckRate;
uniform float uSection;       // 0=calm/breakdown, 1=groove, 2=buildup, 3=drop
uniform float uReduceFlash;

uniform vec3 uColA;
uniform vec3 uColB;
uniform vec3 uColC;

uniform int uMode;
uniform float uTrans;         // 0..1 transition progress (1 = settled)
uniform int uTransType;       // 0..4 transition style
uniform sampler2D uPrevTex;   // outgoing visual render during transitions

uniform float uCountdown;     // 0 = off, else 1..8 integer digit
uniform float uCountdownFrac; // 0..1 beat progress inside countdown digit
uniform float uWordAlpha;     // 0..1 overlay alpha for the name and drop words
uniform int uWordSlot;        // -1 = the DJ's name, 0..6 = DROP_WORDS, 7 = WAIT_SLOT

uniform sampler2D uSpectrum;  // 64x1 R8 spectrum
uniform sampler2D uAtlas;     // 1024x1024 glyph atlas
uniform sampler2D uStrip;     // 2048x192 endless strip of the DJ's name: r = filled, g = outline

const float PI = 3.14159265;
const float TAU = 6.2831853;

float spec(float x) {
  return texture(uSpectrum, vec2(clamp(x, 0.01, 0.99), 0.5)).r;
}

float hash21(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}

float vnoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  float a = hash21(i);
  float b = hash21(i + vec2(1.0, 0.0));
  float c = hash21(i + vec2(0.0, 1.0));
  float d = hash21(i + vec2(1.0, 1.0));
  return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
}

float fbm(vec2 p) {
  float v = 0.0, a = 0.5;
  mat2 m = mat2(0.8, 0.6, -0.6, 0.8);
  for (int i = 0; i < 4; i++) {
    v += a * vnoise(p);
    p = m * p * 2.04 + 1.3;
    a *= 0.5;
  }
  return v;
}

mat2 rot(float a) {
  float c = cos(a), s = sin(a);
  return mat2(c, -s, s, c);
}

// ── 0. HYPER TUNNEL: Deep geometric neon infinity tunnel with rotating ribs & spectrum nodes ──
vec3 visTunnel(vec2 p, float b) {
  vec2 q = rot(sin(b * 0.25) * 0.35 + uBuildup * b * 0.14) * p;
  float r = max(length(q), 0.025);
  float a = atan(q.y, q.x);
  // Alternating rotated octagonal-hexagonal tunnel depth projection
  float z = 2.35 / (r + 0.07) + b * (1.35 + uBuildup * 2.4);
  float twist = a + sin(z * 0.28) * 0.45 + floor(z * 0.5) * 0.18;
  float hex = cos(mod(twist + PI / 6.0, PI / 3.0) - PI / 6.0);
  float zHex = 2.35 / (r * mix(1.0, hex, 0.55) + 0.07) + b * (1.35 + uBuildup * 2.4);

  float rib = smoothstep(0.085, 0.014, abs(fract(zHex * 0.65) - 0.5));
  float ribFine = smoothstep(0.05, 0.008, abs(fract(zHex * 1.95) - 0.5)) * 0.42;
  float spoke = smoothstep(0.055, 0.008, abs(fract(twist / TAU * 12.0) - 0.5));
  float sp = spec(fract(abs(a) / PI));

  // Depth-attenuated dark tunnel interior + neon energy ribs
  float depthFade = smoothstep(0.02, 0.38, r) * exp(-r * 0.35);
  vec3 col = mix(uColA, uColB, 0.5 + 0.5 * sin(zHex * 0.45 - b * 1.2));
  col = mix(col, uColC, smoothstep(0.45, 0.95, sp) * 0.78);
  vec3 walls = col * (rib * (1.25 + uKick * 1.45 + sp * 1.1) + ribFine * (0.6 + uMid)) * depthFade;
  walls += mix(uColB, uColC, 0.5) * spoke * (0.35 + 0.85 * rib) * depthFade * (0.7 + uHigh);
  // Tight blazing vanishing-point core
  vec3 core = mix(uColC, vec3(1.0), 0.55) * exp(-r * 9.5) * (1.1 + uKick * 1.5);
  return walls + core;
}

// ── 1. LIQUID METAL: Dark obsidian ferrofluid with blazing neon chrome ridges ──
vec3 visLiquidMetal(vec2 p, float b) {
  vec2 q = p * (1.7 + uBuildup * 0.8);
  vec2 warp = vec2(fbm(q + vec2(b * 0.22, -b * 0.14)), fbm(q + vec2(-b * 0.18, b * 0.25) + 4.1));
  float h = fbm(q + warp * (2.5 + uBass * 1.5));
  float h2 = fbm(q + warp * (2.5 + uBass * 1.5) + vec2(0.035, 0.025));
  float ridge = abs(h - h2) * 22.0;
  float contour = pow(clamp(sin(h * 18.0 + b * 1.4) * 0.5 + 0.5, 0.0, 1.0), 6.0);
  float sp = spec(clamp(h, 0.02, 0.98));
  // Deep dark liquid obsidian troughs + sharp glowing metallic crests
  vec3 col = mix(uColA * 0.06, uColA * 0.55, smoothstep(0.38, 0.72, h));
  col += uColB * smoothstep(0.42, 1.15, ridge) * (0.9 + sp * 1.1);
  col += mix(uColC, vec3(1.0), 0.45) * contour * (1.25 + uKick * 1.5);
  return col;
}

// ── 2. WIREFRAME TERRAIN: Industrial canyon flight ──
vec3 visTerrain(vec2 p, float b) {
  float horizon = 0.08 + sin(b * 0.25) * 0.04;
  float sky = step(horizon, p.y);
  vec3 col = vec3(0.0);
  if (sky > 0.5) {
    float dy = p.y - horizon;
    float sunD = length(vec2(p.x * 0.7, dy - 0.26));
    float sun = smoothstep(0.34, 0.31, sunD) * smoothstep(-0.1, 0.2, sin(dy * 55.0 - b * 2.0));
    col += mix(uColC, uColA, clamp(dy * 2.4, 0.0, 1.0)) * sun * (1.4 + uKick * 0.8);
    col += uColB * exp(-dy * 5.5) * 0.7;
  } else {
    float py = max(horizon - p.y, 0.015);
    float z = 0.42 / py;
    float x = p.x * z;
    float fz = z + b * (1.8 + uBuildup * 2.4);
    float canyon = smoothstep(0.5, 2.2, abs(x));
    float elev = (sin(x * 0.85 + fz * 0.35) * cos(fz * 0.55) * 0.5 + 0.5) * canyon * (0.6 + spec(fract(abs(x) * 0.15)) * 1.2);
    float gx = smoothstep(0.09, 0.015, abs(fract(x * 0.75) - 0.5));
    float gz = smoothstep(0.09, 0.015, abs(fract(fz * 0.65 + elev * 0.4) - 0.5));
    float grid = max(gx, gz);
    float fade = exp(-z * 0.095);
    col = mix(uColA, uColB, clamp(elev, 0.0, 1.0)) * grid * fade * (1.3 + uKick * 1.1);
    col += uColC * elev * fade * 0.55;
  }
  col += mix(uColC, vec3(1.0), 0.5) * exp(-abs(p.y - horizon) * 32.0) * (0.8 + uKick * 0.9);
  return col;
}

// ── 3. KALEIDOSCOPE MANDALA: Rotational crystal stained-glass ──
vec3 visKaleidoscope(vec2 p, float b) {
  float folds = 8.0 + 4.0 * step(2.5, uSection);
  vec2 q = rot(b * 0.22) * p;
  float r = length(q);
  float a = atan(q.y, q.x);
  float seg = TAU / folds;
  a = abs(mod(a, seg) - seg * 0.5);
  vec2 kp = vec2(cos(a), sin(a)) * r;
  kp = rot(-b * 0.18) * kp;
  float w1 = sin(kp.x * 11.0 + b * 1.5) * cos(kp.y * 11.0 - b);
  float w2 = sin((kp.x + kp.y) * 16.0 - b * 2.0);
  float sp = spec(clamp(r * 0.65, 0.01, 0.99));
  float edge = smoothstep(0.16, 0.02, abs(w1)) + smoothstep(0.14, 0.02, abs(w2)) * 0.7;
  vec3 col = mix(uColA, uColB, 0.5 + 0.5 * w1);
  col = mix(col, uColC, smoothstep(0.3, 0.9, abs(w2)));
  col *= (0.35 + edge * (1.1 + uKick * 1.2 + sp * 0.8));
  col += uColC * exp(-abs(r - 0.45 - uKick * 0.15) * 18.0) * 1.2;
  return col;
}

// ── 4. SUPERNOVA PARTICLES: Parallax starfield + kick shockwaves ──
vec3 visParticles(vec2 p, float b) {
  vec3 col = vec3(0.0);
  float speed = 0.45 + uBuildup * 1.2 + uDropEnergy * 0.6;
  for (int layer = 0; layer < 4; layer++) {
    float fl = float(layer);
    float depth = fract(fl * 0.25 - b * 0.14 * speed);
    float sc = mix(10.0, 1.4, depth);
    vec2 gp = rot(fl * 1.1 + b * 0.06) * p * sc;
    vec2 id = floor(gp);
    vec2 f = fract(gp) - 0.5;
    float h = hash21(id + fl * 31.7);
    vec2 off = vec2(hash21(id + 13.1) - 0.5, hash21(id + 71.3) - 0.5) * 0.65;
    float d = length(f - off);
    float sp = spec(h);
    float star = smoothstep(0.12 + sp * 0.09 + uKick * 0.05, 0.008, d);
    float fade = smoothstep(0.0, 0.2, depth) * smoothstep(1.0, 0.72, depth);
    vec3 c = h < 0.33 ? uColA : (h < 0.66 ? uColB : uColC);
    col += mix(c, vec3(1.0), 0.35) * star * fade * (1.4 + uKick * 1.2);
  }
  // Beat-synced radial shockwave ring
  float r = length(p);
  float shockR = fract(b * 0.5) * 1.85;
  float shock = exp(-abs(r - shockR) * 22.0) * (1.0 - shockR * 0.5);
  col += mix(uColC, vec3(1.0), 0.4) * shock * (0.9 + uKick * 1.6);
  return col;
}

// ── 5. MOIRE INTERFERENCE: Hypnotic harmonic wave rings ──
vec3 visMoire(vec2 p, float b) {
  vec2 c1 = vec2(sin(b * 0.37) * 0.55, cos(b * 0.29) * 0.28);
  vec2 c2 = vec2(-sin(b * 0.31) * 0.55, sin(b * 0.41) * 0.28);
  vec2 c3 = vec2(cos(b * 0.19) * 0.25, -cos(b * 0.23) * 0.32);
  float freq = 24.0 + uBuildup * 18.0 + uBass * 8.0;
  float d1 = length(p - c1);
  float d2 = length(p - c2);
  float d3 = length(p - c3);
  float w1 = sin(d1 * freq - b * 3.2);
  float w2 = sin(d2 * freq - b * 2.8);
  float w3 = sin(d3 * (freq * 0.75) + b * 2.0);
  float m = (w1 * w2 + w2 * w3) * 0.5;
  float lines = smoothstep(0.15, 0.88, abs(m));
  float hot = pow(max(m, 0.0), 3.0);
  vec3 col = mix(uColA, uColB, smoothstep(-0.6, 0.6, w1 - w2)) * lines * 1.15;
  col += mix(uColC, vec3(1.0), 0.4) * hot * (1.3 + uKick * 1.5);
  return col;
}

// ── 6. NEON INK: Swirling curl-warped luminous ribbons ──
vec3 visNeonInk(vec2 p, float b) {
  vec2 q = p * 1.25;
  float t = b * 0.32;
  for (int i = 0; i < 3; i++) {
    float fi = float(i + 1);
    q += vec2(sin(q.y * (2.2 + fi) + t * fi), cos(q.x * (2.0 + fi) - t * 0.8 * fi)) * (0.28 + uMid * 0.14);
  }
  float r1 = exp(-abs(sin(q.x * 3.2 + q.y * 1.6)) * 9.0);
  float r2 = exp(-abs(cos(q.y * 3.6 - q.x * 1.4)) * 9.0);
  float sp = spec(clamp(vUv.x, 0.01, 0.99));
  vec3 col = uColA * r1 * (1.3 + uKick * 1.1) + uColB * r2 * (1.2 + sp * 1.1);
  col += uColC * (r1 * r2) * 2.2;
  return col;
}

// ── 7. CRYSTAL GROWTH: Dark obsidian Voronoi shards with blazing prismatic fracture veins ──
vec3 visCrystal(vec2 p, float b) {
  vec2 q = p * (3.4 + uBuildup * 1.8);
  vec2 i = floor(q);
  vec2 f = fract(q);
  float md1 = 8.0, md2 = 8.0;
  float cid = 0.0;
  for (int y = -1; y <= 1; y++) {
    for (int x = -1; x <= 1; x++) {
      vec2 g = vec2(float(x), float(y));
      float h = hash21(i + g);
      vec2 o = 0.5 + 0.42 * sin(b * 0.65 + TAU * vec2(h, fract(h * 17.3)));
      float d = length(g + o - f);
      if (d < md1) { md2 = md1; md1 = d; cid = h; }
      else if (d < md2) { md2 = d; }
    }
  }
  float border = md2 - md1;
  float edge = smoothstep(0.085, 0.01, border);
  float glowHalo = exp(-border * 14.0);
  float sp = spec(cid);
  // Deep dark crystal facet interiors that light up selectively with spectrum peaks
  vec3 facet = mix(uColA, uColB, cid) * (0.04 + pow(sp, 2.2) * 0.75 * smoothstep(0.55, 0.05, md1));
  vec3 crack = mix(uColB, uColC, fract(cid * 5.7)) * glowHalo * (0.75 + uKick * 0.8);
  crack += mix(uColC, vec3(1.0), 0.5) * edge * (1.45 + uKick * 1.4);
  return facet + crack;
}

// ── 8. DATA-MOSH GLITCH: Brutalist telemetry & RGB block bars ──
vec3 visGlitch(vec2 p, float b) {
  float stepB = floor(b * (2.0 + uBuildup * 4.0));
  vec2 uv = vUv;
  float row = floor(uv.y * 24.0);
  float rHash = hash21(vec2(row, stepB));
  float shift = (rHash - 0.5) * 0.25 * step(0.65, rHash) * (0.5 + uEnergy);
  float sx = fract(uv.x + shift);
  float sp = spec(sx);
  float bar = smoothstep(sp * 0.85, sp * 0.85 - 0.06, abs(uv.y - 0.5) * 2.0);
  float block = step(0.82, hash21(vec2(floor(sx * 18.0), floor(uv.y * 12.0) + stepB * 0.5)));
  float scan = 0.55 + 0.45 * sin(uv.y * 150.0 + b * 8.0);
  vec3 col = mix(uColA, uColB, step(0.5, rHash)) * bar * (0.85 + uKick * 1.15);
  col += uColC * block * (1.35 + uSnare * 1.4);
  // Crisp center telemetry oscilloscope wave
  float wave = exp(-abs(p.y - (spec(uv.x) - 0.5) * 0.75) * 42.0);
  col += mix(uColC, vec3(1.0), 0.65) * wave * 1.6;
  return col * scan;
}

// ── 9. SPECTRUM MONOLITH: Giant architectural kinetic equalizer ──
vec3 visMonolith(vec2 p, float b) {
  float cols = 32.0;
  float ci = floor(vUv.x * cols);
  float cf = fract(vUv.x * cols);
  float symX = abs(ci / cols - 0.5) * 2.0;
  float amp = spec(symX * 0.85 + 0.04) * (0.65 + 0.6 * uEnergy) + uKick * 0.18 * (1.0 - symX);
  float barMask = smoothstep(0.12, 0.22, cf) * smoothstep(0.88, 0.78, cf);
  float ay = abs(p.y);
  float fill = smoothstep(amp * 0.92, amp * 0.92 - 0.04, ay) * barMask;
  float peak = exp(-abs(ay - amp * 0.94) * 36.0) * barMask;
  // Horizontal segment quantization
  float seg = step(0.18, fract(ay * 18.0));
  vec3 col = mix(uColA, uColB, clamp(ay * 1.4, 0.0, 1.0)) * fill * (0.55 + 0.75 * seg);
  col += mix(uColC, vec3(1.0), 0.5) * peak * (1.6 + uKick * 1.2);
  // Subtle sweeping beat beam across background
  float sweep = exp(-abs(vUv.x - fract(b * 0.125)) * 18.0);
  col += uColB * sweep * 0.45;
  return col;
}

// ── 10. MOVING TYPE: rows of the DJ's name, on every beat another row grows and lights up ──
vec3 visType(vec2 p, float b) {
  float rows = uAspect > 3.0 ? 3.0 : 5.0;
  float phase = fract(b);
  float active_ = mod(floor(b) * 2.0, rows); // 0 2 4 1 3, or 0 2 1
  float grow = 1.7 * exp(-phase * 2.4) * (0.35 + 0.65 * uEnergy);
  float total = rows + grow;
  float y = clamp(0.5 - p.y / 1.1, 0.0, 0.9999) * total; // 0 at the top
  float row = 0.0, top = 0.0, h = 1.0;
  for (int i = 0; i < 5; i++) {
    h = 1.0 + (float(i) == active_ ? grow : 0.0);
    row = float(i);
    if (y < top + h || float(i) >= rows - 1.0) break;
    top += h;
  }
  float v = (y - top) / h;
  float k = rows / (1.1 * 10.667); // letters keep their width when a row grows
  float dir = mod(row, 2.0) < 0.5 ? 1.0 : -1.0;
  vec2 st = vec2(p.x * k + dir * b * 0.045 + row * 0.37, 1.0 - v);
  // own gradients: the rows jump, which would otherwise pick a blurry mip level at their edges
  vec2 t = textureGrad(uStrip, st, vec2(dFdx(p.x) * k, 0.0), vec2(0.0, dFdy(p.y) / 1.1 * total / h)).rg;
  float gapMask = smoothstep(0.0, 0.03, v) * smoothstep(1.0, 0.97, v);

  vec3 c = mix(uColA, uColB, row / max(rows - 1.0, 1.0));
  vec3 col = c * (mod(row, 2.0) < 0.5 ? t.r * 1.05 : t.g * 1.25 + t.r * 0.10);
  if (row == active_) {
    float hit = exp(-phase * 2.8);
    vec3 hot = mix(uColC, vec3(1.0), 0.45 + 0.35 * hit);
    vec3 letters = hot * t.r * (1.1 + hit);
    vec3 inverted = hot * (1.0 - t.r) * (0.35 + 1.05 * hit);
    col = uReduceFlash > 0.5 ? letters : mix(letters, inverted, step(mod(floor(b), 2.0), 0.5));
  }
  return col * gapMask * (0.82 + 0.35 * uKick);
}

// ── 11. SOLAR ECLIPSE: Dark eclipsed sun with 64-band plasma corona ──
vec3 visEclipse(vec2 p, float b) {
  float r = length(p);
  float a = atan(p.y, p.x);
  float sp = spec(abs(a) / PI);
  float rad = 0.42 + uKick * 0.055 - uBuildup * 0.08;
  float flare = fbm(vec2(a * 2.5 + b * 0.35, r * 4.0 - b * 0.8)) * (0.32 + sp * 0.45);
  float corona = exp(-max(r - rad, 0.0) * (6.2 - flare * 5.0)) * step(rad * 0.92, r);
  float ring = exp(-abs(r - rad) * 42.0) * (1.5 + uKick * 2.0);
  float disc = smoothstep(rad * 0.98, rad * 0.92, r);
  vec3 col = mix(uColA, uColC, clamp(flare * 1.6, 0.0, 1.0)) * corona * (1.4 + uEnergy * 0.8);
  col += mix(uColB, vec3(1.0), 0.7) * ring;
  // Subtle plasma arc inside dark disc edge
  col *= (1.0 - disc * 0.96);
  // Distant stars outside corona
  float star = step(0.992, hash21(floor(p * 42.0))) * smoothstep(rad + 0.15, rad + 0.5, r);
  col += uColB * star * 1.2;
  return col;
}

// ── 12. CYBER GRID HORIZON: Twin ceiling+floor neon perspective matrix ──
vec3 visCyberGrid(vec2 p, float b) {
  float ay = max(abs(p.y), 0.025);
  float z = 0.36 / ay;
  float x = p.x * z;
  float fz = z + b * (2.0 + uBuildup * 2.6);
  float gx = smoothstep(0.08, 0.015, abs(fract(x * 0.8) - 0.5));
  float gz = smoothstep(0.08, 0.015, abs(fract(fz * 0.7) - 0.5));
  float pulse = exp(-abs(fract(z * 0.14 - b * 0.5) - 0.5) * 14.0);
  float fade = exp(-z * 0.11);
  vec3 gridCol = mix(uColA, uColB, step(0.0, p.y));
  vec3 col = gridCol * max(gx, gz) * fade * (1.1 + pulse * 1.4 + uKick * 0.8);
  // Central diamond monolith pulsing to spectrum
  float dm = abs(p.x) * 0.8 + abs(p.y) * 1.1;
  float mRad = 0.24 + uKick * 0.08 + uBass * 0.06;
  float mono = exp(-abs(dm - mRad) * 32.0);
  col += mix(uColC, vec3(1.0), 0.5) * mono * 1.8;
  col += uColC * exp(-abs(p.y) * 24.0) * (0.7 + uMid * 0.8);
  return col;
}

// ── 13. HARMONIC RIBBONS: Interlocking Lissajous plasma wave rings ──
vec3 visRibbons(vec2 p, float b) {
  vec3 col = vec3(0.0);
  for (int i = 0; i < 6; i++) {
    float fi = float(i);
    float freq = 1.6 + fi * 0.55;
    float sp = spec(fi / 6.0 + 0.08);
    float wave = sin(p.x * freq + b * (0.9 + fi * 0.25) + sin(p.x * 2.5 - b)) * (0.28 + sp * 0.36 + uKick * 0.08);
    float d = abs(p.y - wave);
    float ribbon = exp(-d * (22.0 - uEnergy * 6.0));
    vec3 c = i < 2 ? uColA : (i < 4 ? uColB : uColC);
    col += c * ribbon * (0.75 + sp * 1.1);
  }
  return col;
}

vec3 evalVisual(int mode, vec2 p, float b) {
  vec3 res = vec3(0.0);
  if (mode == 0) res = visTunnel(p, b);
  else if (mode == 1) res = visLiquidMetal(p, b);
  else if (mode == 2) res = visTerrain(p, b);
  else if (mode == 3) res = visKaleidoscope(p, b);
  else if (mode == 4) res = visParticles(p, b);
  else if (mode == 5) res = visMoire(p, b);
  else if (mode == 6) res = visNeonInk(p, b);
  else if (mode == 7) res = visCrystal(p, b);
  else if (mode == 8) res = visGlitch(p, b);
  else if (mode == 9) res = visMonolith(p, b);
  else if (mode == 10) res = visType(p, b);
  else if (mode == 11) res = visEclipse(p, b);
  else if (mode == 12) res = visCyberGrid(p, b);
  else res = visRibbons(p, b);
  return res;
}

/** Sample crisp countdown digit 1..8 from top atlas band (true 1:1 aspect in p coords where y in [-1, 1]). */
float sampleCountdown(vec2 p, float digit) {
  float idx = clamp(floor(digit + 0.5) - 1.0, 0.0, 7.0);
  // Each digit cell in atlas is 128x256 (0.5:1 aspect); map cleanly into [-0.42..0.42] x [-0.76..0.76]
  vec2 q = vec2(p.x / 0.84 + 0.5, p.y / 1.52 + 0.5);
  if (q.x < 0.0 || q.x > 1.0 || q.y < 0.0 || q.y > 1.0) return 0.0;
  vec2 auv = vec2((idx + q.x) / 8.0, 0.75 + q.y * 0.25);
  return texture(uAtlas, auv).r;
}

/** Sample the name banner (-1) or punchy drop word (0..7) from atlas, aspect-locked so zero clipping or stretch. */
float sampleWord(vec2 p, int slot) {
  float outVal = 0.0;
  // Fit nicely inside both 2.2:1 main wall and 4.44:1 back screen with generous breathing margins
  float halfW = min(uAspect * 0.84, 2.35);
  if (slot < 0) {
    // wide banner (4:1)
    float halfH = halfW * 0.26;
    vec2 q = vec2(p.x / (halfW * 2.0) + 0.5, p.y / (halfH * 2.0) + 0.5);
    if (q.x >= 0.0 && q.x <= 1.0 && q.y >= 0.0 && q.y <= 1.0) {
      vec2 auv = vec2(q.x, 0.50 + q.y * 0.25);
      outVal = texture(uAtlas, auv).r;
    }
  } else {
    float s = clamp(float(slot), 0.0, 7.0);
    float col = mod(s, 2.0);
    float row = floor(s * 0.5);
    float halfH = halfW * 0.27;
    vec2 q = vec2(p.x / (halfW * 2.0) + 0.5, p.y / (halfH * 2.0) + 0.5);
    if (q.x >= 0.0 && q.x <= 1.0 && q.y >= 0.0 && q.y <= 1.0) {
      float vBase = 0.375 - row * 0.125;
      vec2 auv = vec2((col + q.x) * 0.5, vBase + q.y * 0.125);
      outVal = texture(uAtlas, auv).r;
    }
  }
  return outVal;
}

void main() {
  vec2 uv = vUv;

  // ── DJ GESTURE 1: FILTER (high-pass pixelates/mosaics, low-pass softens) ──
  float hp = max(uFilter, 0.0);
  float lp = max(-uFilter, 0.0);
  if (hp > 0.04) {
    float cells = mix(180.0, 26.0, hp);
    uv = (floor(uv * vec2(cells * uAspect * 0.5, cells)) + 0.5) / vec2(cells * uAspect * 0.5, cells);
  }

  // ── DJ GESTURE 2: SCRATCH (velocity scanline shear driven by deck rate) ──
  if (uScratch > 0.01) {
    float band = sin(uv.y * 42.0 + uTime * 35.0) * 0.5 + 0.5;
    float shear = uScratch * uDeckRate * (0.09 + 0.11 * band) * sin(uv.y * 16.0 - uBeat * 9.0);
    uv.x = fract(uv.x + shear);
  }

  // True 1:1 aspect-locked coordinates: y in [-1, 1], x in [-uAspect, +uAspect]
  vec2 p = (uv - 0.5) * 2.0;
  p.x *= uAspect;
  // Section tightening in buildup + kick punch zoom in drop
  float zoom = 1.0 + uBuildup * 0.28 + (uSection > 2.5 ? uKick * 0.07 : 0.0);
  p /= zoom;

  // Slightly normalized coordinate for visuals originally authored in ~[-1, 1] height
  vec2 vp = p * 0.55;

  // Section-modulated beat speed (slow hypnotic breakdown, accelerating buildup)
  float beatWarp = uSection < 0.5 ? uBeat * 0.45 : (uBeat + uBuildup * uBuildup * 3.0);

  // Single evalVisual call keeps D3D11 FXC shader compilation fast (<0.3s) and GPU lean
  vec3 col = evalVisual(uMode, vp, beatWarp);

  // Real phrase transition between outgoing texture & incoming visual
  if (uTrans < 0.999) {
    vec3 prev = texture(uPrevTex, vUv).rgb;
    float mask = uTrans;
    if (uTransType == 0) {
      float r = length(p) / max(uAspect * 1.05, 1.4);
      mask = smoothstep(uTrans * 1.4 - 0.25, uTrans * 1.4, 1.0 - r);
    } else if (uTransType == 1) {
      mask = smoothstep(uTrans * 1.2 - 0.2, uTrans * 1.2, vUv.x);
    } else if (uTransType == 2) {
      float sl = hash21(vec2(floor(vUv.y * 18.0), floor(uBeat * 4.0)));
      mask = smoothstep(sl - 0.15, sl + 0.15, uTrans);
    } else if (uTransType == 3) {
      float diag = (vUv.x + vUv.y) * 0.5;
      mask = smoothstep(uTrans * 1.2 - 0.2, uTrans * 1.2, diag);
    }
    col = mix(prev, col, clamp(mask, 0.0, 1.0));
  }

  // Low-pass filter warm muffled tint (spatial mip blur happens in display-shader via LOD bias!)
  if (lp > 0.04) {
    col = mix(col, col * vec3(1.06, 0.88, 0.74) * 0.85, lp * 0.8);
  }
  // High-pass shimmer tint
  if (hp > 0.04) {
    col = mix(col, col * vec3(0.82, 0.96, 1.25) + vec3(0.04, 0.08, 0.12) * hp, hp * 0.65);
  }

  // ── DJ GESTURE 3: BASS CUT (hollows out the image into glowing perimeter/edge energy) ──
  if (uBassCut > 0.02) {
    float r = length(vp * vec2(0.65, 1.0));
    float hollow = smoothstep(0.15, 0.92, r);
    float lum = dot(col, vec3(0.299, 0.587, 0.114));
    vec3 rimCol = col * (0.18 + 1.15 * hollow) + uColB * smoothstep(0.55, 1.2, lum) * 0.35;
    col = mix(col, rimCol * 0.6, uBassCut * 0.9);
  }

  // Scratch RGB split highlight
  if (uScratch > 0.02) {
    float split = smoothstep(0.3, 0.9, abs(sin(vUv.y * 65.0 + uTime * 50.0)));
    col = mix(col, vec3(col.b, col.r, col.g) * 1.35 + uColC * split * 0.5, uScratch * 0.65);
  }

  // Rich club contrast curve: keep deep blacks crisp so LED visuals never wash out to grey!
  col = max(col - vec3(0.04), vec3(0.0)) * 1.08;

  // ── SECTION GRADING ──
  if (uSection < 0.5) {
    // Breakdown: deeper black breathing room, restrained elegant saturation
    col *= 0.64;
  } else if (uSection > 1.5 && uSection < 2.5) {
    // Buildup: accelerating pulse, controlled highlight whitening & razor-sharp tension perimeter
    float pulseRate = uReduceFlash > 0.5 ? 2.0 : (uBuildup > 0.75 ? 8.0 : (uBuildup > 0.5 ? 4.0 : 2.0));
    float st = uReduceFlash > 0.5 ? 0.5 + 0.5 * sin(uBeat * PI) : smoothstep(0.65, 0.0, fract(uBeat * pulseRate * 0.5));
    float lumC = dot(col, vec3(0.25, 0.55, 0.2));
    col = mix(col, mix(uColC, vec3(1.0), 0.75) * (0.14 + lumC * 1.15 + 0.22 * st), uBuildup * uBuildup * 0.52);
    float bdr = max(abs(vUv.x - 0.5), abs(vUv.y - 0.5)) * 2.0;
    float frame = smoothstep(0.972, 0.992, bdr);
    col += mix(uColC, vec3(1.0), uBuildup) * frame * (0.75 + st * 1.1);
  } else if (uSection > 2.5) {
    // Drop: rich punchy contrast & beat-locked brightness hit
    float flash = uReduceFlash > 0.5 ? 0.16 * uKick : (0.38 * uKick + 0.22 * uDropEnergy * step(0.85, 1.0 - uBeatPhase));
    col = pow(max(col, vec3(0.0)), vec3(1.05)) * (1.05 + flash);
  }

  // ── BUILDUP GRAPHIC COUNTDOWN (final 8 beats before drop) ──
  if (uCountdown > 0.5) {
    float slam = 1.0 + (1.0 - uCountdownFrac) * 0.16;
    float glyph = sampleCountdown(p / slam, uCountdown);
    // Crisp shrinking circular radar ring in true 1:1 aspect
    float r = length(p);
    float ringR = mix(0.88, 0.62, uCountdownFrac);
    float ring = exp(-abs(r - ringR) * 32.0);
    float ang = (atan(p.y, p.x) + PI) / TAU;
    float arc = ring * step(uCountdownFrac * 0.88, ang);
    // Kinetic horizontal tension progress bars flanking the countdown on wide screens
    float sideBars = smoothstep(0.045, 0.01, abs(p.y)) * step(1.05, abs(p.x)) * step(abs(p.x), 1.05 + (1.0 - uCountdownFrac) * (uAspect - 1.25));
    col *= 0.18; // deep obsidian contrast behind countdown so numeral slams cleanly!
    vec3 countCol = mix(uColC, vec3(1.0), 0.65 + 0.35 * uBuildup);
    col += countCol * (glyph * 2.4 + arc * 1.8 + sideBars * 1.35);
  }

  // ── TYPOGRAPHIC MOMENTS (the name & short drop words) ──
  if (uWordAlpha > 0.01) {
    float punch = 1.0 + (1.0 - uWordAlpha) * 0.12;
    float gC = sampleWord(p / punch, uWordSlot);
    float gR = sampleWord((p + vec2(0.025, 0.0)) / punch, uWordSlot);
    float gB = sampleWord((p - vec2(0.025, 0.0)) / punch, uWordSlot);
    vec3 chroma = vec3(gR, gC, gB);
    vec3 wordTint = mix(vec3(1.0), uColC, 0.25);
    // Dark cinema contrast band behind word so text slams cleanly against any visual
    float band = smoothstep(0.95, 0.45, abs(p.y));
    col *= (1.0 - uWordAlpha * (0.45 + 0.42 * band));
    col += chroma * wordTint * uWordAlpha * (2.3 + uKick * 0.7);
  }

  // Gentle vignette near edges + clean pre-drop blackout
  float edgeVig = 1.0 - 0.18 * dot(vUv - 0.5, vUv - 0.5);
  col = max(col * edgeVig, vec3(0.0)) * (1.0 - uBlackout);

  oColor = vec4(col, 1.0);
}`;
