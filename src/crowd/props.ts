/**
 * GPU BONE-ATTACHED CROWD PROPS
 *
 * All props are instanced and attached to head or hand bones directly on the GPU via uPoseRow0/1/2:
 *  - Phones with glowing screens + bright HDR camera torches (and crisp additive star flares on LAYER_CRISP)
 *  - Neon light sticks / foam glow batons
 *  - Neon glow bracelets on wrists
 *  - Glossy sunglasses on heads
 *  - Forward & backwards baseball caps on heads
 *  - Wavy cloth flags on poles
 *  - Club drink cups at the back & balconies
 *  - 8 hand-made cardboard & glowing LED signs with original texts drawn once to a canvas atlas
 */
import * as THREE from 'three';
import type { ShowState, StageContext } from '../core/types';
import { DR_LIGHTING_PARS } from '../render/lighting';
import { DR_DEPTH_PARS, LAYER_CRISP } from '../render/pipeline';
import type { CrowdSimOutput } from './director';
import { CAP_RADII, type CrowdAssets } from './loader';
import { PERSON_PARS, type PersonData } from './person-data';
import { NAME_SIGN_CARDBOARD, NAME_SIGN_LED, type PlacedPerson } from './placement';
import type { PosePass } from './pose-pass';

const MAX_AVATAR_ANCHORS = 32;

const NEON_COLORS: readonly [number, number, number][] = [
  [0.10, 0.95, 1.00], // electric cyan
  [1.00, 0.14, 0.62], // hot magenta
  [0.52, 1.00, 0.12], // acid lime
  [1.00, 0.56, 0.08], // club amber
  [0.65, 0.22, 1.00], // ultraviolet
];

const CAP_COLORS: readonly [number, number, number][] = [
  [0.02, 0.02, 0.024],
  [0.04, 0.045, 0.055],
  [0.58, 0.56, 0.52],
  [0.34, 0.03, 0.045],
  [0.03, 0.06, 0.16],
  [0.05, 0.10, 0.05],
];

/** phone cases: many dark ones, but enough light and coloured ones to be recognised from the booth */
const CASE_COLORS: readonly [number, number, number][] = [
  [0.02, 0.02, 0.024], [0.46, 0.46, 0.48], [0.05, 0.055, 0.07], [0.42, 0.20, 0.24], [0.22, 0.23, 0.25],
  [0.03, 0.03, 0.034], [0.10, 0.20, 0.36], [0.40, 0.36, 0.28], [0.14, 0.30, 0.22],
];

/** some people hold up the bright screen instead of the light */
function showsScreen(p: PlacedPerson): boolean {
  return p.id % 10 < 3;
}

const PROP_VERT = /* glsl */ `
precision highp float;
#ifndef PI
#define PI 3.14159265
#endif

in vec3 aColor;
in vec3 iAttach;    // person, bone, avatar
in vec4 iStyle;     // tint, brightness
in vec4 iExtra;     // 1 = turns its screen to the stage, extra yaw, uv offset

${PERSON_PARS}
uniform int uKind;    // 0 = plain, 1 = phone, 2 = neon, 3 = sign
uniform float uPulse; // brightness of all neon, follows the kick
uniform highp sampler2D uPoseRow0;
uniform highp sampler2D uPoseRow1;
uniform highp sampler2D uPoseRow2;
uniform vec3 uAnchorPos[${MAX_AVATAR_ANCHORS}];
uniform vec3 uAnchorAxis[${MAX_AVATAR_ANCHORS}];
uniform float uTime;
uniform float uWaveFlag;
uniform float uUprightHold;
uniform float uAlignAxis;
uniform vec2 uUvScale;

out vec3 vWorldPos;
out vec3 vNormal;
out vec2 vUv;
out vec3 vColor;
out vec3 vTag;
out vec3 vTint;
out float vEmissive;

void main() {
  int inst = int(iAttach.x + 0.5);
  vec4 place = drLive(inst, 0);
  vec4 hands = drLive(inst, 2);
  float pScale = uKind == 1 ? (hands.x > 0.04 ? hands.x : 0.0) : uKind == 3 ? 0.65 + 0.35 * hands.z : 1.0;
  if (pScale <= 0.001) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    return;
  }

  int bone = int(iAttach.y + 0.5);
  int av = clamp(int(iAttach.z + 0.5), 0, ${MAX_AVATAR_ANCHORS - 1});

  vec3 lp = position * pScale;
  vec3 ln = normal;

  // Optional cloth wave animation for flags (uv.x > 0.05 moves across flag banner)
  if (uWaveFlag > 0.5 && uv.x > 0.06) {
    float wave = sin(uTime * 6.5 - uv.x * 5.2 + float(inst) * 1.3) * 0.065 * uv.x;
    lp.z += wave;
    ln = normalize(ln + vec3(0.0, 0.0, cos(uTime * 6.5 - uv.x * 5.2 + float(inst) * 1.3) * 0.25));
  }

  // yaw: caps worn backwards, phones that show their screen instead of the light, signs that always face the booth
  float ry = iExtra.y;
  if (uKind == 1) ry += iExtra.x * hands.y * PI;
  else if (uKind == 3) ry += atan(-place.x, 0.6 - place.z) - place.w;
  if (abs(ry) > 0.001) {
    float cr = cos(ry), sr = sin(ry);
    lp = vec3(lp.x * cr + lp.z * sr, lp.y, -lp.x * sr + lp.z * cr);
    ln = vec3(ln.x * cr + ln.z * sr, ln.y, -ln.x * sr + ln.z * cr);
  }

  ivec2 tc = ivec2(bone, inst);
  vec4 r0 = texelFetch(uPoseRow0, tc, 0);
  vec4 r1 = texelFetch(uPoseRow1, tc, 0);
  vec4 r2 = texelFetch(uPoseRow2, tc, 0);

  vec3 skPos;
  vec3 skN;
  if (uUprightHold > 0.5) {
    // Upright hand-held props (signs, flags, phones, drinks): lock position 100% to animated hand,
    // keep upright in avatar space with a gentle organic tilt so text/torches/cups stay properly oriented.
    vec4 anchor4 = vec4(uAnchorPos[av], 1.0);
    vec3 handPos = vec3(dot(r0, anchor4), dot(r1, anchor4), dot(r2, anchor4));
    float sway = sin(uTime * 3.2 + float(inst) * 1.7) * 0.06;
    float cs = cos(sway), ss = sin(sway);
    vec3 tiltedP = vec3(lp.x * cs - lp.y * ss, lp.x * ss + lp.y * cs, lp.z);
    vec3 tiltedN = vec3(ln.x * cs - ln.y * ss, ln.x * ss + ln.y * cs, ln.z);
    skPos = handPos + tiltedP;
    skN = normalize(tiltedN + vec3(0.0, 1e-5, 0.0));
  } else {
    // Rigid bone-rotated props (caps, sunglasses, glowsticks, bracelets)
    vec3 bp = lp;
    vec3 bn = ln;
    if (uAlignAxis > 0.5) {
      // Align prop +Y to the avatar's actual bind-pose forearm/hand axis (handles A-pose & T-pose rigs cleanly)
      vec3 ay = normalize(uAnchorAxis[av]);
      vec3 ref = abs(ay.z) > 0.9 ? vec3(1.0, 0.0, 0.0) : vec3(0.0, 0.0, 1.0);
      vec3 ax = normalize(cross(ay, ref));
      vec3 az = cross(ax, ay);
      bp = ax * lp.x + ay * lp.y + az * lp.z;
      bn = normalize(ax * ln.x + ay * ln.y + az * ln.z);
    }
    vec3 bindP = uAnchorPos[av] + bp;
    vec4 p4 = vec4(bindP, 1.0);
    skPos = vec3(dot(r0, p4), dot(r1, p4), dot(r2, p4));
    skN = normalize(vec3(dot(r0.xyz, bn), dot(r1.xyz, bn), dot(r2.xyz, bn)) + vec3(0.0, 1e-5, 0.0));
  }

  float sc = drFixed(inst, 2).x;
  float h = place.w;
  float ch = cos(h), sh = sin(h);
  vec3 worldOff = vec3(skPos.x * ch + skPos.z * sh, skPos.y, -skPos.x * sh + skPos.z * ch) * sc;
  vec3 worldN = normalize(vec3(skN.x * ch + skN.z * sh, skN.y, -skN.x * sh + skN.z * ch));

  vWorldPos = place.xyz + worldOff;
  vNormal = worldN;
  vUv = uv * uUvScale + iExtra.zw;
  vColor = aColor * iStyle.rgb;
  vTag = aColor;
  vTint = iStyle.rgb;
  vEmissive = uKind == 1 ? hands.y * (1.0 - iExtra.x) : iStyle.w * (uKind == 0 ? 1.0 : uPulse);

  gl_Position = projectionMatrix * viewMatrix * vec4(vWorldPos, 1.0);
}
`;

const PROP_FRAG = /* glsl */ `
precision highp float;

#if __VERSION__ >= 300
#ifndef texture2D
#define texture2D texture
#endif
#endif

${DR_LIGHTING_PARS}

uniform sampler2D uMap;
uniform float uHasMap;
uniform float uRoughness;
uniform float uMetallic;
uniform float uEmissiveMode; // 0 = lit, 1 = full emissive neon, 2 = phone (screen/torch coded in vColor.g/r), 3 = sign atlas (alpha = LED mask)

in vec3 vWorldPos;
in vec3 vNormal;
in vec2 vUv;
in vec3 vColor;
in vec3 vTag;
in vec3 vTint;
in float vEmissive;

out vec4 fragColor;

void main() {
  vec3 N = normalize(vNormal);
  if (!gl_FrontFacing) N = -N;
  vec3 V = normalize(cameraPosition - vWorldPos);

  vec3 base = vColor;
  float ledMask = 0.0;
  if (uHasMap > 0.5) {
    vec4 t = texture(uMap, vUv);
    base *= t.rgb;
    ledMask = t.a;
  }

  vec3 color;
  if (uEmissiveMode > 2.5) {
    // Signs: cardboard is lit by club rig, LED pixels glow in linear HDR
    vec3 lit = drDiffuse(vWorldPos, N) * base * 1.15 + drSpecular(vWorldPos, N, V, 0.72) * 0.03;
    // Slight readability boost on cardboard signs facing lights
    vec3 ledGlow = base * (2.6 * ledMask * vEmissive);
    color = lit * (1.0 - ledMask * 0.7) + ledGlow;
  } else if (uEmissiveMode > 1.5) {
    // Phones. Vertex colour: red = light, blue = screen, green = camera lens, otherwise the case in its own tint
    float isScreen = step(0.5, vTag.b);
    float isTorch = step(0.5, vTag.r);
    float isLens = step(0.5, vTag.g);
    vec3 lit = drDiffuse(vWorldPos, N) * vTint * (1.0 - isLens) + drSpecular(vWorldPos, N, V, mix(0.3, 0.1, isLens)) * 0.10 + uDrEnvTint * 0.05 * isLens;
    // the screen shows what the camera sees: a bright stage in the colours of the show between dark edges, and white buttons below
    vec2 p = vUv * 2.0 - 1.0;
    vec3 stage = mix(vec3(0.75, 0.85, 1.0), normalize(uDrWash[0] + 0.02), 0.45);
    vec3 screenGlow = stage * (0.09 + 0.62 * exp(-dot(p, p) * 3.4) + 0.10 * step(0.72, p.y)) + vec3(0.6) * (1.0 - smoothstep(0.10, 0.14, length(vec2(p.x, (p.y + 0.8) * 2.0))));
    screenGlow *= isScreen;
    vec3 torchGlow = vec3(1.0, 0.95, 0.86) * (16.0 * vEmissive * isTorch);
    lit *= 1.0 - max(isScreen, isTorch);
    color = lit + screenGlow + torchGlow;
  } else if (uEmissiveMode > 0.5) {
    // Light sticks & glow bracelets: dark handle stays lit matte plastic while neon foam shaft/ring glows in linear HDR
    float isGlow = smoothstep(0.15, 0.5, max(max(vTag.r, vTag.g), vTag.b));
    vec3 handleLit = drDiffuse(vWorldPos, N) * vec3(0.025) + drSpecular(vWorldPos, N, V, 0.42) * 0.05;
    color = mix(handleLit, base * vEmissive, isGlow);
  } else {
    // Standard lit props: caps, sunglasses, flags, drinks
    vec3 f0 = mix(vec3(0.04), base, uMetallic);
    vec3 diff = drDiffuse(vWorldPos, N) * base * (1.0 - uMetallic * 0.8);
    vec3 spec = drSpecular(vWorldPos, N, V, uRoughness) * f0;
    vec3 env = uDrEnvTint * f0 * (1.0 - uRoughness) * 0.45;
    color = diff + spec + env;
  }

  color = drApplyHaze(color, vWorldPos);
  fragColor = vec4(color, 1.0);
}
`;

// Crisp additive star-flare sprites for phone torches during breakdowns & blackouts (LAYER_CRISP)
const FLARE_VERT = /* glsl */ `
precision highp float;

in vec3 iAttach;    // person, bone, avatar
${PERSON_PARS}
uniform highp sampler2D uPoseRow0;
uniform highp sampler2D uPoseRow1;
uniform highp sampler2D uPoseRow2;
uniform vec3 uAnchorPos[${MAX_AVATAR_ANCHORS}];

out vec2 vUv;
out float vIntensity;
out float vViewDist;

void main() {
  int inst = int(iAttach.x + 0.5);
  vec4 place = drLive(inst, 0);
  vec4 hands = drLive(inst, 2);
  float inten = hands.x * hands.y;
  if (inten <= 0.02) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    return;
  }
  int bone = int(iAttach.y + 0.5);
  int av = clamp(int(iAttach.z + 0.5), 0, ${MAX_AVATAR_ANCHORS - 1});

  vec4 anchor4 = vec4(uAnchorPos[av], 1.0);
  ivec2 tc = ivec2(bone, inst);
  vec4 r0 = texelFetch(uPoseRow0, tc, 0);
  vec4 r1 = texelFetch(uPoseRow1, tc, 0);
  vec4 r2 = texelFetch(uPoseRow2, tc, 0);
  vec3 skPos = vec3(dot(r0, anchor4), dot(r1, anchor4), dot(r2, anchor4)) + vec3(0.020, 0.104, 0.032);

  float sc = drFixed(inst, 2).x;
  float h = place.w;
  float ch = cos(h), sh = sin(h);
  vec3 wp = place.xyz + vec3(skPos.x * ch + skPos.z * sh, skPos.y, -skPos.x * sh + skPos.z * ch) * sc;

  vec4 mv = viewMatrix * vec4(wp, 1.0);
  // the light shines away from its owner: from behind there is nothing to see
  inten *= smoothstep(-0.05, 0.45, dot(normalize(cameraPosition - wp), vec3(sh, 0.0, ch)));
  float size = 0.13 * clamp(length(mv.xyz) * 0.08, 0.7, 2.0);
  mv.xy += position.xy * size;
  vUv = position.xy * 0.5 + 0.5;
  vIntensity = inten;
  vViewDist = -mv.z;
  gl_Position = projectionMatrix * mv;
}
`;

const FLARE_FRAG = /* glsl */ `
precision highp float;

#if __VERSION__ >= 300
#ifndef texture2D
#define texture2D texture
#endif
#endif

${DR_DEPTH_PARS}

in vec2 vUv;
in float vIntensity;
in float vViewDist;

out vec4 fragColor;

void main() {
  vec2 q = vUv * 2.0 - 1.0;
  float r = length(q);
  if (r > 1.0) discard;
  // the window is exactly 0 at the rim of the quad, so no edge can show in the haze
  float window = (1.0 - r * r) * (1.0 - r * r);
  float core = exp(-r * r * 150.0) * 16.0;
  float halo = exp(-r * 5.0) * 0.34;
  float star = (exp(-abs(q.x) * 34.0) * exp(-abs(q.y) * 5.0) + exp(-abs(q.y) * 34.0) * exp(-abs(q.x) * 5.0)) * 0.5;
  float fade = drSoftFade(vViewDist, 0.18);
  vec3 col = vec3(1.0, 0.94, 0.84) * ((core + halo + star) * window * vIntensity * fade);
  fragColor = vec4(col, 1.0);
}
`;

// ───────────────────────────── Procedural Prop Geometries ─────────────────────────────

function ensureVertexColor(geo: THREE.BufferGeometry, r: number, g: number, b: number): THREE.BufferGeometry {
  const count = geo.attributes.position.count;
  const col = new Float32Array(count * 3);
  for (let i = 0; i < count; i++) {
    col[i * 3 + 0] = r;
    col[i * 3 + 1] = g;
    col[i * 3 + 2] = b;
  }
  geo.setAttribute('aColor', new THREE.BufferAttribute(col, 3));
  return geo;
}

function mergeGeometries(geos: THREE.BufferGeometry[]): THREE.BufferGeometry {
  let totalV = 0;
  let totalI = 0;
  for (const g of geos) {
    totalV += g.attributes.position.count;
    totalI += g.index ? g.index.count : g.attributes.position.count;
  }
  const pos = new Float32Array(totalV * 3);
  const norm = new Float32Array(totalV * 3);
  const uv = new Float32Array(totalV * 2);
  const col = new Float32Array(totalV * 3);
  const idx = new Uint32Array(totalI);

  let vOff = 0;
  let iOff = 0;
  for (const g of geos) {
    const p = g.attributes.position;
    const n = g.attributes.normal;
    const u = g.attributes.uv;
    const c = g.attributes.aColor;
    const vc = p.count;
    for (let k = 0; k < vc; k++) {
      pos[(vOff + k) * 3 + 0] = p.getX(k);
      pos[(vOff + k) * 3 + 1] = p.getY(k);
      pos[(vOff + k) * 3 + 2] = p.getZ(k);
      norm[(vOff + k) * 3 + 0] = n ? n.getX(k) : 0;
      norm[(vOff + k) * 3 + 1] = n ? n.getY(k) : 1;
      norm[(vOff + k) * 3 + 2] = n ? n.getZ(k) : 0;
      uv[(vOff + k) * 2 + 0] = u ? u.getX(k) : 0;
      uv[(vOff + k) * 2 + 1] = u ? u.getY(k) : 0;
      col[(vOff + k) * 3 + 0] = c ? c.getX(k) : 1;
      col[(vOff + k) * 3 + 1] = c ? c.getY(k) : 1;
      col[(vOff + k) * 3 + 2] = c ? c.getZ(k) : 1;
    }
    if (g.index) {
      for (let k = 0; k < g.index.count; k++) idx[iOff + k] = g.index.getX(k) + vOff;
      iOff += g.index.count;
    } else {
      for (let k = 0; k < vc; k++) idx[iOff + k] = k + vOff;
      iOff += vc;
    }
    vOff += vc;
    g.dispose();
  }

  const out = new THREE.BufferGeometry();
  out.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  out.setAttribute('normal', new THREE.BufferAttribute(norm, 3));
  out.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  out.setAttribute('aColor', new THREE.BufferAttribute(col, 3));
  out.setIndex(new THREE.BufferAttribute(idx, 1));
  return out;
}

function buildPhoneGeometry(): THREE.BufferGeometry {
  // rounded case, screen towards the owner (-Z), camera block and light towards the stage (+Z). It stands on the hand, not in it
  const w = 0.039, h = 0.081, r = 0.011;
  const shape = new THREE.Shape();
  shape.moveTo(-w + r, -h);
  shape.lineTo(w - r, -h);
  shape.quadraticCurveTo(w, -h, w, -h + r);
  shape.lineTo(w, h - r);
  shape.quadraticCurveTo(w, h, w - r, h);
  shape.lineTo(-w + r, h);
  shape.quadraticCurveTo(-w, h, -w, h - r);
  shape.lineTo(-w, -h + r);
  shape.quadraticCurveTo(-w, -h, -w + r, -h);
  const place = (g: THREE.BufferGeometry, x: number, y: number, z: number): THREE.BufferGeometry => g.translate(x, y + 0.05, z + 0.016);
  const lens = (x: number, y: number): THREE.BufferGeometry => ensureVertexColor(place(new THREE.CircleGeometry(0.0085, 10), x, y, 0.0132), 0, 1, 0);
  return mergeGeometries([
    ensureVertexColor(place(new THREE.ExtrudeGeometry(shape, { depth: 0.009, bevelEnabled: false, curveSegments: 3 }), 0, 0, 0), 0.05, 0.05, 0.05),
    ensureVertexColor(place(new THREE.PlaneGeometry(w * 2 - 0.007, h * 2 - 0.008).rotateY(Math.PI), 0, 0, -0.0006), 0, 0, 1),
    ensureVertexColor(place(new THREE.BoxGeometry(0.036, 0.038, 0.004), 0.015, 0.056, 0.0108), 0.05, 0.05, 0.05),
    lens(0.006, 0.066), lens(0.006, 0.046),
    ensureVertexColor(place(new THREE.CircleGeometry(0.006, 8), 0.024, 0.056, 0.0133), 1, 0, 0),
  ]);
}

function buildSunglassesGeometry(): THREE.BufferGeometry {
  const lensL = ensureVertexColor(new THREE.BoxGeometry(0.052, 0.032, 0.008).translate(0.033, 0, 0.004), 0.04, 0.04, 0.05);
  const lensR = ensureVertexColor(new THREE.BoxGeometry(0.052, 0.032, 0.008).translate(-0.033, 0, 0.004), 0.04, 0.04, 0.05);
  const bridge = ensureVertexColor(new THREE.BoxGeometry(0.022, 0.008, 0.008).translate(0, 0.006, 0.004), 0.02, 0.02, 0.02);
  const armL = ensureVertexColor(new THREE.BoxGeometry(0.007, 0.009, 0.11).translate(0.062, 0.006, -0.052), 0.02, 0.02, 0.02);
  const armR = ensureVertexColor(new THREE.BoxGeometry(0.007, 0.009, 0.11).translate(-0.062, 0.006, -0.052), 0.02, 0.02, 0.02);
  return mergeGeometries([lensL, lensR, bridge, armL, armR]);
}

function buildCapGeometry(): THREE.BufferGeometry {
  const dome = ensureVertexColor(new THREE.SphereGeometry(1, 16, 8, 0, Math.PI * 2, 0, Math.PI * 0.56).scale(...CAP_RADII), 1, 1, 1);
  const brim = ensureVertexColor(
    new THREE.BoxGeometry(0.145, 0.010, 0.095).rotateX(0.12).translate(0, 0.005, 0.112),
    0.88, 0.88, 0.88,
  );
  return mergeGeometries([dome, brim]);
}

function flipV(geo: THREE.BufferGeometry): THREE.BufferGeometry {
  const uv = geo.attributes.uv;
  if (uv) {
    for (let i = 0; i < uv.count; i++) uv.setY(i, 1.0 - uv.getY(i));
    uv.needsUpdate = true;
  }
  return geo;
}

function buildLightStickGeometry(): THREE.BufferGeometry {
  // Real club LED foam baton: matte black battery grip inside the fist + bright glowing neon wand extending past knuckles
  const handle = ensureVertexColor(new THREE.CylinderGeometry(0.014, 0.013, 0.065, 8).translate(0, 0.02, 0), 0.03, 0.03, 0.035);
  const wand = ensureVertexColor(new THREE.CylinderGeometry(0.013, 0.013, 0.22, 8).translate(0, 0.16, 0), 1.0, 1.0, 1.0);
  const cap = ensureVertexColor(new THREE.SphereGeometry(0.013, 8, 5, 0, Math.PI * 2, 0, Math.PI * 0.5).translate(0, 0.27, 0), 1.0, 1.0, 1.0);
  return mergeGeometries([handle, wand, cap]);
}

function buildFlagGeometry(): THREE.BufferGeometry {
  // Tall festival totem pole so banners wave proudly above heads instead of blocking faces
  const pole = ensureVertexColor(new THREE.CylinderGeometry(0.011, 0.012, 2.05, 6).translate(0, 1.00, 0.02), 0.24, 0.24, 0.26);
  // 8x2 subdivided flag cloth attached near top of pole
  const banner = flipV(new THREE.PlaneGeometry(0.74, 0.45, 8, 2));
  // Shift so uv.x = 0 touches pole, uv.x = 1 is free waving tail
  banner.translate(0.37, 1.76, 0.02);
  ensureVertexColor(banner, 1, 1, 1);
  return mergeGeometries([pole, banner]);
}

function buildDrinkGeometry(): THREE.BufferGeometry {
  const cup = ensureVertexColor(new THREE.CylinderGeometry(0.040, 0.030, 0.125, 10).translate(0, 0.055, 0.03), 0.72, 0.52, 0.24);
  const rim = ensureVertexColor(new THREE.CylinderGeometry(0.042, 0.041, 0.014, 10).translate(0, 0.115, 0.03), 0.92, 0.92, 0.95);
  return mergeGeometries([cup, rim]);
}

function buildSignGeometry(): THREE.BufferGeometry {
  const stick = ensureVertexColor(new THREE.BoxGeometry(0.022, 0.45, 0.014).translate(0, 0.18, 0.004), 0.42, 0.30, 0.18);
  const front = ensureVertexColor(flipV(new THREE.PlaneGeometry(0.66, 0.36)).translate(0, 0.48, 0.02), 1, 1, 1);
  // back and stick take their colour from the plain strip along the upper edge of the panel
  const back = ensureVertexColor(new THREE.PlaneGeometry(0.66, 0.36).rotateY(Math.PI).translate(0, 0.48, 0.012), 0.8, 0.8, 0.8);
  for (const g of [stick, back]) {
    const uv = g.attributes.uv;
    for (let i = 0; i < uv.count; i++) uv.setXY(i, 0.5, STRIP / 2 / PANEL_H);
  }
  return mergeGeometries([stick, front, back]);
}

// ───────────────────────────── Canvas Texture Atlases (Signs & Flags) ─────────────────────────────

interface SignSpec {
  text1: string;
  text2: string;
  isLed: boolean;
  bg: string;
  fg: string;
  accent: string;
}

const SIGN_SPECS: readonly SignSpec[] = [
  { text1: 'DROP IT!', text2: 'RIGHT NOW', isLed: false, bg: '#b68c5c', fg: '#151210', accent: '#d62839' },
  { text1: 'PLAY IT', text2: 'LOUDER!!', isLed: false, bg: '#c19664', fg: '#161414', accent: '#ff2b8a' },
  { text1: 'BASS FACE', text2: 'ONLY', isLed: true, bg: '#0c0d12', fg: '#2cf5ff', accent: '#ff2ea6' },
  { text1: 'NO SLEEP', text2: 'TONIGHT', isLed: false, bg: '#b08454', fg: '#141210', accent: '#1a1a1a' },
  { text1: 'ONE MORE', text2: 'TRACK!!', isLed: true, bg: '#0b0a10', fg: '#ff38a8', accent: '#ffb703' },
  { text1: 'HANDS UP', text2: 'CLUB FAM', isLed: false, bg: '#e6e0d5', fg: '#111114', accent: '#2563eb' },
  { text1: 'FEEL THE', text2: 'SUB BASS', isLed: false, bg: '#ba8e5d', fg: '#171310', accent: '#fb5607' },
  { text1: 'BEST NIGHT', text2: 'EVER!!', isLed: true, bg: '#090d0b', fg: '#9bff26', accent: '#20f4ff' },
];

const PANEL_W = 512;
const PANEL_H = 256;
/** height of the plain strip on top of every panel that colours the back of the board */
const STRIP = 16;
const LED_CASE = '#4a4d55';

/** The texts of a sign, with the DJ's name on the two that carry it */
export function signTexts(index: number, djName: string): [string, string] {
  const name = djName.trim().toUpperCase();
  if (name !== '' && index === NAME_SIGN_CARDBOARD) return ['WE \u2665', name];
  if (name !== '' && index === NAME_SIGN_LED) return [`${name}!!`, ''];
  return [SIGN_SPECS[index].text1, SIGN_SPECS[index].text2];
}

/**
 * Eight sign faces in one texture, 2 x 4 panels. Alpha says where LEDs glow. The pixels are kept as plain data because a canvas throws
 * away the colour wherever alpha is 0.
 */
class SignAtlas {
  readonly texture: THREE.DataTexture;
  private readonly data: Uint8Array<ArrayBuffer>;
  private readonly pen: CanvasRenderingContext2D | null;
  private name = '';

  constructor() {
    this.data = new Uint8Array(PANEL_W * 2 * PANEL_H * 4 * 4).fill(160);
    this.texture = new THREE.DataTexture(this.data, PANEL_W * 2, PANEL_H * 4, THREE.RGBAFormat);
    this.texture.colorSpace = THREE.SRGBColorSpace;
    this.texture.magFilter = THREE.LinearFilter;
    this.texture.minFilter = THREE.LinearMipmapLinearFilter;
    this.texture.generateMipmaps = true;
    this.texture.anisotropy = 4;
    this.pen = null;
    if (typeof document !== 'undefined') {
      const canvas = document.createElement('canvas');
      canvas.width = PANEL_W;
      canvas.height = PANEL_H;
      this.pen = canvas.getContext('2d', { willReadFrequently: true });
    }
    for (let i = 0; i < SIGN_SPECS.length; i++) this.draw(i);
    this.texture.needsUpdate = true;
  }

  /** cheap to call every frame: draws only when the name has really changed */
  setName(name: string): void {
    if (name === this.name) return;
    this.name = name;
    this.draw(NAME_SIGN_CARDBOARD);
    this.draw(NAME_SIGN_LED);
    this.texture.needsUpdate = true;
  }

  private line(text: string, y: number, size: number): void {
    const pen = this.pen!;
    const font = (px: number): string => `900 ${px}px "Arial Black", Impact, sans-serif`;
    pen.font = font(size);
    const wide = pen.measureText(text).width;
    if (wide > 440) pen.font = font(Math.floor((size * 440) / wide));
    pen.fillText(text, PANEL_W / 2, y);
  }

  private draw(index: number): void {
    const pen = this.pen;
    if (!pen) return;
    const spec = SIGN_SPECS[index];
    const [text1, text2] = signTexts(index, this.name);
    pen.fillStyle = spec.bg;
    pen.fillRect(0, 0, PANEL_W, PANEL_H);
    if (!spec.isLed) {
      // corrugated cardboard, a hand drawn frame and tape on the corners
      pen.fillStyle = 'rgba(60,36,16,0.12)';
      for (let y = 0; y < PANEL_H; y += 7) pen.fillRect(0, y, PANEL_W, 2);
      pen.fillStyle = 'rgba(200,204,210,0.75)';
      pen.fillRect(0, STRIP, 44, 24);
      pen.fillRect(PANEL_W - 44, STRIP, 44, 24);
    }
    pen.strokeStyle = spec.accent;
    pen.lineWidth = 9;
    pen.strokeRect(14, STRIP + 8, PANEL_W - 28, PANEL_H - STRIP - 20);
    pen.textAlign = 'center';
    pen.textBaseline = 'middle';
    pen.fillStyle = spec.fg;
    this.line(text1, text2 === '' ? 138 : 98, text2 === '' ? 96 : 72);
    pen.fillStyle = spec.isLed ? spec.accent : spec.fg;
    if (text2 !== '') this.line(text2, 184, 68);
    pen.fillStyle = spec.isLed ? LED_CASE : spec.bg;
    pen.fillRect(0, 0, PANEL_W, STRIP);

    const from = pen.getImageData(0, 0, PANEL_W, PANEL_H).data;
    const left = (index % 2) * PANEL_W;
    const top = Math.floor(index / 2) * PANEL_H;
    for (let y = 0; y < PANEL_H; y++) {
      for (let x = 0; x < PANEL_W; x++) {
        const a = (y * PANEL_W + x) * 4;
        const b = ((top + y) * PANEL_W * 2 + left + x) * 4;
        const lum = from[a] * 0.3 + from[a + 1] * 0.59 + from[a + 2] * 0.11;
        this.data[b] = from[a];
        this.data[b + 1] = from[a + 1];
        this.data[b + 2] = from[a + 2];
        this.data[b + 3] = spec.isLed && y >= STRIP && lum > 42 ? 255 : 0;
      }
    }
  }
}

function createFlagsAtlas(): THREE.Texture {
  if (typeof document === 'undefined') {
    const t = new THREE.DataTexture(new Uint8Array([255, 60, 140, 255]), 1, 1, THREE.RGBAFormat);
    t.needsUpdate = true;
    return t;
  }
  const w = 512, h = 512; // 2x2 original rave banner patterns
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d')!;

  const patterns: Array<(ox: number, oy: number) => void> = [
    // 0: Neon heart. (Never rays around a disc: that is the Japanese war flag to many people)
    (ox, oy) => {
      ctx.fillStyle = '#120824'; ctx.fillRect(ox, oy, 256, 256);
      const heart = (s: number): void => {
        ctx.beginPath(); ctx.moveTo(0, 92 * s);
        ctx.bezierCurveTo(-190 * s, -20 * s, -80 * s, -140 * s, 0, -48 * s);
        ctx.bezierCurveTo(80 * s, -140 * s, 190 * s, -20 * s, 0, 92 * s);
        ctx.closePath();
      };
      // the cloth is wider than high, the drawing is square
      ctx.save(); ctx.translate(ox + 128, oy + 132); ctx.scale(0.62, 1);
      ctx.fillStyle = '#ff2a85'; heart(1.16); ctx.fill();
      ctx.strokeStyle = '#20f4ff'; ctx.lineWidth = 11; heart(0.72); ctx.stroke();
      ctx.restore();
    },
    // 1: Neon soundwave bars
    (ox, oy) => {
      ctx.fillStyle = '#071422'; ctx.fillRect(ox, oy, 256, 256);
      for (let i = 0; i < 12; i++) {
        const bh = 40 + Math.abs(Math.sin(i * 0.8 + 0.5)) * 160;
        ctx.fillStyle = i % 2 === 0 ? '#00f5d4' : '#9b5de5';
        ctx.fillRect(ox + 14 + i * 20, oy + 128 - bh * 0.5, 13, bh);
      }
    },
    // 2: Bold diagonal chevrons
    (ox, oy) => {
      ctx.fillStyle = '#141418'; ctx.fillRect(ox, oy, 256, 256);
      ctx.strokeStyle = '#ffbe0b'; ctx.lineWidth = 22;
      for (let y = 30; y < 240; y += 54) {
        ctx.beginPath(); ctx.moveTo(ox + 16, oy + y + 26); ctx.lineTo(ox + 128, oy + y); ctx.lineTo(ox + 240, oy + y + 26); ctx.stroke();
      }
    },
    // 3: Checkered rave wave
    (ox, oy) => {
      for (let gy = 0; gy < 8; gy++) {
        for (let gx = 0; gx < 8; gx++) {
          ctx.fillStyle = (gx + gy) % 2 === 0 ? '#f0f0f5' : '#e6196b';
          ctx.fillRect(ox + gx * 32, oy + gy * 32, 32, 32);
        }
      }
    },
  ];

  patterns[0](0, 0);
  patterns[1](256, 0);
  patterns[2](0, 256);
  patterns[3](256, 256);

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.flipY = false;
  tex.needsUpdate = true;
  return tex;
}

// ───────────────────────────── Instanced Prop Group ─────────────────────────────

interface PropBatch {
  mesh: THREE.Mesh;
  geo: THREE.InstancedBufferGeometry;
  mat: THREE.ShaderMaterial;
  owners: number[];
  aAttach: THREE.InstancedBufferAttribute;
  aStyle: THREE.InstancedBufferAttribute;
  aExtra: THREE.InstancedBufferAttribute;
  boneIdx: number;
}

export class CrowdProps {
  readonly group = new THREE.Group();
  private readonly people: readonly PlacedPerson[];
  private readonly batches: Record<string, PropBatch> = {};
  /** shared by all prop materials */
  private readonly time = { value: 0 };
  private readonly pulse = { value: 1 };
  private readonly flareMesh: THREE.Mesh;
  private readonly flareGeo: THREE.InstancedBufferGeometry;
  private readonly flareMat: THREE.ShaderMaterial;
  private readonly flareOwners: number[] = [];
  private readonly fAttach: THREE.InstancedBufferAttribute;
  private readonly signs: SignAtlas;
  private readonly flagsTex: THREE.Texture;

  constructor(
    assets: CrowdAssets,
    people: readonly PlacedPerson[],
    posePass: PosePass,
    persons: PersonData,
    ctx: StageContext,
  ) {
    this.people = people;
    this.group.name = 'crowd-props';
    this.signs = new SignAtlas();
    this.flagsTex = createFlagsAtlas();

    const makeAnchors = (pick: (a: typeof assets.anchors[number]) => THREE.Vector3): THREE.Vector3[] => {
      const arr: THREE.Vector3[] = [];
      for (let i = 0; i < MAX_AVATAR_ANCHORS; i++) {
        const src = assets.anchors[Math.min(i, assets.anchors.length - 1)];
        arr.push(pick(src).clone());
      }
      return arr;
    };

    const handRAnchors = makeAnchors((a) => a.handR);
    const handLAnchors = makeAnchors((a) => a.handL);
    const wristLAnchors = makeAnchors((a) => a.wristL);
    const wristLAxes = makeAnchors((a) => a.wristLDir);
    const handRAxes = makeAnchors((a) => a.handRDir);
    const upAxes = makeAnchors(() => new THREE.Vector3(0, 1, 0));
    const eyeAnchors = makeAnchors((a) => a.eyeCenter);
    const crownAnchors = makeAnchors((a) => a.crownTop);

    const buildBatch = (
      key: string,
      baseGeo: THREE.BufferGeometry,
      owners: number[],
      boneIdx: number,
      anchors: THREE.Vector3[],
      opts: {
        map?: THREE.Texture | null;
        roughness?: number;
        metallic?: number;
        emissiveMode?: number;
        waveFlag?: boolean;
        uprightHold?: boolean;
        alignAxis?: THREE.Vector3[];
        uvScale?: [number, number];
        doubleSide?: boolean;
        /** 0 = plain, 1 = phone, 2 = neon, 3 = sign */
        kind?: number;
      },
    ) => {
      const cap = Math.max(1, owners.length);
      const geo = new THREE.InstancedBufferGeometry();
      geo.setAttribute('position', baseGeo.attributes.position);
      geo.setAttribute('normal', baseGeo.attributes.normal);
      geo.setAttribute('uv', baseGeo.attributes.uv);
      geo.setAttribute('aColor', baseGeo.attributes.aColor);
      if (baseGeo.index) geo.setIndex(baseGeo.index);

      const aAttach = new THREE.InstancedBufferAttribute(new Float32Array(cap * 3), 3);
      const aStyle = new THREE.InstancedBufferAttribute(new Float32Array(cap * 4), 4);
      const aExtra = new THREE.InstancedBufferAttribute(new Float32Array(cap * 4), 4);
      geo.setAttribute('iAttach', aAttach);
      geo.setAttribute('iStyle', aStyle);
      geo.setAttribute('iExtra', aExtra);
      geo.instanceCount = owners.length;

      const mat = new THREE.ShaderMaterial({
        glslVersion: THREE.GLSL3,
        vertexShader: PROP_VERT,
        fragmentShader: PROP_FRAG,
        uniforms: {
          ...ctx.lighting.uniforms,
          ...persons.uniforms,
          uKind: { value: opts.kind ?? 0 },
          uPulse: this.pulse,
          uPoseRow0: { value: posePass.row0Texture },
          uPoseRow1: { value: posePass.row1Texture },
          uPoseRow2: { value: posePass.row2Texture },
          uAnchorPos: { value: anchors },
          uAnchorAxis: { value: opts.alignAxis ?? upAxes },
          uTime: this.time,
          uWaveFlag: { value: opts.waveFlag ? 1 : 0 },
          uUprightHold: { value: opts.uprightHold ? 1 : 0 },
          uAlignAxis: { value: opts.alignAxis ? 1 : 0 },
          uUvScale: { value: new THREE.Vector2(...(opts.uvScale ?? [1, 1])) },
          uMap: { value: opts.map ?? null },
          uHasMap: { value: opts.map ? 1 : 0 },
          uRoughness: { value: opts.roughness ?? 0.65 },
          uMetallic: { value: opts.metallic ?? 0.0 },
          uEmissiveMode: { value: opts.emissiveMode ?? 0 },
        },
        side: opts.doubleSide ? THREE.DoubleSide : THREE.FrontSide,
      });

      const mesh = new THREE.Mesh(geo, mat);
      mesh.frustumCulled = false;
      mesh.visible = owners.length > 0;
      this.group.add(mesh);

      this.batches[key] = { mesh, geo, mat, owners, aAttach, aStyle, aExtra, boneIdx };
    };

    const phoneOwners: number[] = [];
    const stickOwners: number[] = [];
    const braceOwners: number[] = [];
    const glassOwners: number[] = [];
    const capOwners: number[] = [];
    const flagOwners: number[] = [];
    const drinkOwners: number[] = [];
    const signOwners: number[] = [];

    for (let i = 0; i < people.length; i++) {
      const p = people[i];
      if (p.hasPhone && p.signIndex < 0 && !p.hasFlag) {
        phoneOwners.push(i);
        if (!showsScreen(p)) this.flareOwners.push(i);
      }
      if (p.hasGlowstick && !p.hasPhone && p.signIndex < 0 && !p.hasFlag) stickOwners.push(i);
      if (p.hasBracelet) braceOwners.push(i);
      if (p.hasSunglasses) glassOwners.push(i);
      if (p.hasCap && assets.anchors[p.avatarIndex].capFits) capOwners.push(i);
      if (p.hasFlag) flagOwners.push(i);
      if (p.hasDrink) drinkOwners.push(i);
      if (p.signIndex >= 0) signOwners.push(i);
    }

    buildBatch('phones', buildPhoneGeometry(), phoneOwners, 15, handRAnchors, { emissiveMode: 2, uprightHold: true, kind: 1 });
    buildBatch(
      'sticks',
      // Handle held in palm, glowing foam baton extends cleanly along handRDir (+Y after axis alignment)
      buildLightStickGeometry(),
      stickOwners, 15, handRAnchors, { emissiveMode: 1, alignAxis: handRAxes, kind: 2 },
    );
    buildBatch(
      'bracelets',
      // Hole axis (+Y) aligned with forearm->wrist axis on forearmL (bone 8) so it wraps snugly around the wrist
      ensureVertexColor(new THREE.TorusGeometry(0.036, 0.0055, 6, 12).rotateX(Math.PI / 2), 1, 1, 1),
      braceOwners, 8, wristLAnchors, { emissiveMode: 1, alignAxis: wristLAxes, kind: 2 },
    );
    buildBatch('glasses', buildSunglassesGeometry(), glassOwners, 5, eyeAnchors, { roughness: 0.08, metallic: 0.75 });
    buildBatch('caps', buildCapGeometry(), capOwners, 5, crownAnchors, { roughness: 0.78, metallic: 0.0 });
    buildBatch('flags', buildFlagGeometry(), flagOwners, 15, handRAnchors, {
      map: this.flagsTex, roughness: 0.75, waveFlag: true, uprightHold: true, uvScale: [0.5, 0.5], doubleSide: true,
    });
    buildBatch('drinks', buildDrinkGeometry(), drinkOwners, 9, handLAnchors, { roughness: 0.22, metallic: 0.05, uprightHold: true });
    buildBatch('signs', buildSignGeometry(), signOwners, 15, handRAnchors, {
      map: this.signs.texture, emissiveMode: 3, uprightHold: true, uvScale: [0.5, 0.25], kind: 3,
    });

    // Crisp additive phone-torch flares on LAYER_CRISP (depth-soft-faded so foreground heads occlude them cleanly)
    const fCap = Math.max(1, this.flareOwners.length);
    const quad = new THREE.PlaneGeometry(2, 2);
    this.flareGeo = new THREE.InstancedBufferGeometry();
    this.flareGeo.setAttribute('position', quad.attributes.position);
    this.flareGeo.setIndex(quad.index);
    quad.dispose();

    this.fAttach = new THREE.InstancedBufferAttribute(new Float32Array(fCap * 3), 3);
    this.flareGeo.setAttribute('iAttach', this.fAttach);
    this.flareGeo.instanceCount = this.flareOwners.length;

    this.flareMat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: FLARE_VERT,
      fragmentShader: FLARE_FRAG,
      uniforms: {
        ...ctx.depth,
        ...persons.uniforms,
        uPoseRow0: { value: posePass.row0Texture },
        uPoseRow1: { value: posePass.row1Texture },
        uPoseRow2: { value: posePass.row2Texture },
        uAnchorPos: { value: handRAnchors },
      },
      depthTest: false,
      depthWrite: false,
      transparent: true,
      blending: THREE.AdditiveBlending,
    });
    this.flareMesh = new THREE.Mesh(this.flareGeo, this.flareMat);
    this.flareMesh.frustumCulled = false;
    this.flareMesh.layers.set(LAYER_CRISP);
    this.flareMesh.visible = this.flareOwners.length > 0;
    this.group.add(this.flareMesh);

    // Pre-fill static per-prop attributes (colors, UVs, attachments)
    this.initStaticAttributes();
  }

  private initStaticAttributes(): void {
    const setupStatic = (
      key: string,
      fill: (slot: number, p: PlacedPerson, style: Float32Array, extra: Float32Array) => void,
    ) => {
      const bk = this.batches[key];
      const att = bk.aAttach.array as Float32Array;
      const sty = bk.aStyle.array as Float32Array;
      const ext = bk.aExtra.array as Float32Array;
      for (let s = 0; s < bk.owners.length; s++) {
        const id = bk.owners[s];
        const p = this.people[id];
        const o = s * 4;
        att[s * 3] = id;
        att[s * 3 + 1] = bk.boneIdx;
        att[s * 3 + 2] = p.avatarIndex;
        sty[o + 0] = 1; sty[o + 1] = 1; sty[o + 2] = 1; sty[o + 3] = 1;
        ext[o + 0] = 0; ext[o + 1] = 0; ext[o + 2] = 0; ext[o + 3] = 0;
        fill(s, p, sty, ext);
      }
      bk.aAttach.needsUpdate = true;
      bk.aStyle.needsUpdate = true;
      bk.aExtra.needsUpdate = true;
    };

    setupStatic('phones', (s, p, sty, ext) => {
      const c = CASE_COLORS[p.id % CASE_COLORS.length];
      const o = s * 4;
      sty[o + 0] = c[0]; sty[o + 1] = c[1]; sty[o + 2] = c[2];
      ext[o + 0] = showsScreen(p) ? 1 : 0;
    });

    setupStatic('sticks', (s, p, sty) => {
      const c = NEON_COLORS[p.id % NEON_COLORS.length];
      const o = s * 4;
      sty[o + 0] = c[0]; sty[o + 1] = c[1]; sty[o + 2] = c[2]; sty[o + 3] = 2.8;
    });

    setupStatic('bracelets', (s, p, sty) => {
      const c = NEON_COLORS[(p.id + 2) % NEON_COLORS.length];
      const o = s * 4;
      sty[o + 0] = c[0]; sty[o + 1] = c[1]; sty[o + 2] = c[2]; sty[o + 3] = 2.2;
    });

    setupStatic('glasses', () => {});

    setupStatic('caps', (s, p, sty, ext) => {
      const c = CAP_COLORS[p.id % CAP_COLORS.length];
      const o = s * 4;
      sty[o + 0] = c[0]; sty[o + 1] = c[1]; sty[o + 2] = c[2];
      ext[o + 1] = p.capBackwards ? Math.PI : 0;
    });

    setupStatic('flags', (s, p, _sty, ext) => {
      const o = s * 4;
      ext[o + 2] = (p.flagVariant % 2) * 0.5;
      ext[o + 3] = Math.floor(p.flagVariant / 2) * 0.5;
    });

    setupStatic('drinks', () => {});

    setupStatic('signs', (s, p, sty, ext) => {
      const idx = Math.max(0, p.signIndex % SIGN_SPECS.length);
      const o = s * 4;
      sty[o + 3] = 1.0;
      ext[o + 2] = (idx % 2) * 0.5;
      ext[o + 3] = Math.floor(idx / 2) * 0.25;
    });

    const fAtt = this.fAttach.array as Float32Array;
    for (let s = 0; s < this.flareOwners.length; s++) {
      const id = this.flareOwners[s];
      const p = this.people[id];
      fAtt[s * 3] = id;
      fAtt[s * 3 + 1] = 15;
      fAtt[s * 3 + 2] = p.avatarIndex;
    }
    this.fAttach.needsUpdate = true;
  }

  update(sim: CrowdSimOutput, show: ShowState, djName: string): void {
    this.time.value = show.time;
    this.pulse.value = (1 + show.kick * 0.45) * (1 - show.blackout * 0.72);
    this.signs.setName(djName);
    let torch = false;
    for (let s = 0; s < this.flareOwners.length && !torch; s++) torch = sim.torchActive[this.flareOwners[s]] > 0.02;
    this.flareMesh.visible = torch;
  }

  dispose(): void {
    for (const key in this.batches) {
      this.batches[key].geo.dispose();
      this.batches[key].mat.dispose();
    }
    this.flareGeo.dispose();
    this.flareMat.dispose();
    this.signs.texture.dispose();
    this.flagsTex.dispose();
  }
}
