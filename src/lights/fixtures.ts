/**
 * MOVING HEADS, VOLUMETRIC BEAMS, POOLS & LENS GLARES
 *
 * Rig:
 *   - 32 overhead truss moving heads (4 trusses x 8 heads: 16 tight 3-7 deg beams + 16 gobo spots)
 *   - 8 stage floor beams flanking & behind the DJ (shooting over the DJ's shoulders above the crowd)
 *   - 6 back-balcony moving heads aiming toward the stage (crowd backlight + DJ flares)
 *   - 1 warm overhead booth spot for silence / work-light state
 *
 * Rendering (6 draw calls total):
 *   - Layer 0: instanced bases, pan-articulated yokes, tilt-articulated heads, HDR glowing lenses
 *   - LAYER_SOFT: 1 instanced draw call of analytic ray-marched volumetric cones (3D gyroid haze,
 *     rotating gobo shafts, camera-inside-beam safe, depth-occluded via DR_DEPTH_PARS)
 *   - LAYER_CRISP: 1 instanced draw call of camera-aligned anamorphic lens glares
 */
import * as THREE from 'three';
import type { ShowState, StageContext } from '../core/types';
import { VENUE } from '../core/venue';
import { DR_DEPTH_PARS, LAYER_CRISP, LAYER_SOFT } from '../render/pipeline';
import type { CueFrame, HeadMask } from './cue';
import { clamp, clamp01, DEG, lerp, moveAngleToward, snapPhase, TAU } from './math';
import { pushSharedBeam } from './shared';

export type FixtureGroup = 'truss' | 'floor' | 'balcony' | 'boothSpot';

interface FixtureSpec {
  id: number;
  group: FixtureGroup;
  trussIndex: number; // 0..3 for truss, -1 otherwise
  slotIndex: number;  // 0..7 along group
  slotCount: number;
  mirrorSign: number; // -1 left, +1 right
  isSpot: boolean;    // false = tight beam (3-7 deg), true = wider gobo spot
  mount: 'hanging' | 'floor';
  baseX: number;
  baseY: number;
  baseZ: number;
  pivotY: number;
  baseHalfAngle: number; // radians
  beamLength: number;
  lensRadius: number;
  maxPanSpeed: number;   // rad/s
  maxTiltSpeed: number;  // rad/s
}

interface FixtureState {
  pan: number;
  tilt: number;
  targetPan: number;
  targetTilt: number;
  dimmer: number;
  halfAngle: number;
  gobo: number;
  goboRot: number;
  color: THREE.Color;
  dir: THREE.Vector3;
  lensPos: THREE.Vector3;
}

const BEAM_VERT = /* glsl */ `
attribute vec4 iOriginLen;   // xyz = lens world pos, w = beam length
attribute vec4 iAxisTan;     // xyz = unit beam axis, w = tan(halfAngle)
attribute vec4 iColorInt;    // rgb = linear color * intensity, w = lens radius
attribute vec4 iGobo;        // x = goboId, y = goboRot, z = softness, w = scatterGain

varying vec3 vWorldPos;
varying vec4 vOriginLen;
varying vec4 vAxisTan;
varying vec4 vColorInt;
varying vec4 vGobo;

void main() {
  vec3 lens = iOriginLen.xyz;
  float len = iOriginLen.w;
  vec3 axis = iAxisTan.xyz;
  float tanA = iAxisTan.w;
  float rLens = iColorInt.w;

  // Hide inactive beams by collapsing proxy geometry
  if (len <= 0.01) {
    gl_Position = vec4(0.0, 0.0, 2.0, 1.0);
    vWorldPos = lens;
    vOriginLen = iOriginLen;
    vAxisTan = iAxisTan;
    vColorInt = iColorInt;
    vGobo = iGobo;
    return;
  }

  vec3 ref = abs(axis.y) > 0.98 ? vec3(0.0, 0.0, 1.0) : vec3(0.0, 1.0, 0.0);
  vec3 right = normalize(cross(axis, ref));
  vec3 up = cross(right, axis); // right x axis = up -> right-handed basis

  // Cylinder geometry shifted to y in [0, 1]: pad ends slightly and pad radius 1.14x
  // so the exact analytic circular cone never touches proxy polygon edges.
  float hFrac = position.y;
  float axial = mix(-0.08, len + 0.25, hFrac);
  float rAtH = (rLens + max(axial, 0.0) * tanA) * 1.14;

  vec3 wp = lens + axis * axial + (right * position.x + up * position.z) * rAtH;
  vWorldPos = wp;
  vOriginLen = iOriginLen;
  vAxisTan = iAxisTan;
  vColorInt = iColorInt;
  vGobo = iGobo;

  gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
}
`;

const BEAM_FRAG = /* glsl */ `
precision highp float;
${DR_DEPTH_PARS}

uniform float uTime;
uniform float uHazeDensity;
uniform float uSteps;
uniform vec3 uCamForward;

varying vec3 vWorldPos;
varying vec4 vOriginLen;
varying vec4 vAxisTan;
varying vec4 vColorInt;
varying vec4 vGobo;

float ign(vec2 p) {
  return fract(52.9829189 * fract(dot(p, vec2(0.06711056, 0.00583715)) + fract(uTime * 1.61803)));
}

// Fast 3D gyroid FBM for swirling volumetric club haze (zero texture fetches)
float gyroid(vec3 p) {
  return dot(sin(p), cos(p.yzx));
}

float hazeNoise(vec3 p) {
  vec3 q = p * 0.26 + vec3(uTime * 0.14, -uTime * 0.09, uTime * 0.11);
  float n1 = gyroid(q);
  float n2 = gyroid(q * 2.15 + vec3(n1 * 0.45, -uTime * 0.18, uTime * 0.13));
  return clamp(0.5 + 0.26 * n1 + 0.14 * n2, 0.08, 1.0);
}

// Matches lighting.ts gobo patterns so 3D air shafts align 1:1 with pools on the crowd
float evalGobo(vec2 g, float id) {
  if (id < 0.5) return 1.0;
  float r = length(g);
  float a = atan(g.y, g.x);
  if (id < 1.5) {
    float ring = floor(r * 3.2);
    float n = max(1.0, ring * 6.0);
    float seg = 6.2831853 / n;
    float aa = mod(a + 0.5 * seg, seg) - 0.5 * seg;
    float rr = (fract(r * 3.2) - 0.5) / 3.2;
    float d = length(vec2(aa * max(r, 0.12), rr));
    return smoothstep(0.135, 0.065, d) * 1.9 + 0.06;
  }
  if (id < 2.5) {
    float s = sin(g.x * 9.0 + sin(g.y * 7.0) * 1.6) * sin(g.y * 8.0 + sin(g.x * 6.0) * 1.9);
    return smoothstep(-0.08, 0.36, s) * 1.55 + 0.08;
  }
  if (id < 3.5) {
    return smoothstep(0.12, 0.48, sin(g.x * 14.0)) * 1.65 + 0.06;
  }
  float star = cos(a * 5.0) * 0.5 + 0.5;
  return smoothstep(0.0, 0.2, mix(0.28, 0.95, pow(star, 1.5)) - r) * 1.55 + 0.05;
}

void main() {
  float len = vOriginLen.w;
  if (len <= 0.01) discard;

  vec3 lens = vOriginLen.xyz;
  vec3 axis = normalize(vAxisTan.xyz);
  float tanA = max(vAxisTan.w, 0.015);
  float rLens = max(vColorInt.w, 0.04);

  // Virtual cone apex behind lens so the beam begins at full lens width
  float hMin = rLens / tanA;
  float hMax = hMin + len;
  vec3 apex = lens - axis * hMin;

  float cosA = inversesqrt(1.0 + tanA * tanA);
  float cos2 = cosA * cosA;

  vec3 rd = normalize(vWorldPos - cameraPosition);
  float cosView = max(dot(rd, uCamForward), 0.05);
  // Exact Euclidean distance along this ray to solid opaque geometry
  float sceneRayDist = drSceneDist() / cosView;

  vec3 co = cameraPosition - apex;
  float dv = dot(rd, axis);
  float cov = dot(co, axis);

  // 1. Intersect ray with positive axial slab [hMin, hMax]
  float sMin = 0.06;
  float sMax = sceneRayDist;
  if (abs(dv) > 1e-5) {
    float t0 = (hMin - cov) / dv;
    float t1 = (hMax - cov) / dv;
    sMin = max(sMin, min(t0, t1));
    sMax = min(sMax, max(t0, t1));
  } else if (cov < hMin || cov > hMax) {
    discard;
  }
  if (sMax <= sMin) discard;

  // 2. Analytic intersection with infinite cone on positive-h slab (convex -> single segment)
  float a = dv * dv - cos2;
  float b = dv * cov - dot(rd, co) * cos2;
  float c = cov * cov - dot(co, co) * cos2;
  float disc = b * b - a * c;

  float s0 = sMin;
  float s1 = sMax;
  if (a < -1e-6) {
    if (disc <= 0.0) discard;
    float sq = sqrt(disc);
    s0 = max(sMin, (-b + sq) / a);
    s1 = min(sMax, (-b - sq) / a);
  } else if (a > 1e-6) {
    if (disc > 0.0) {
      float sq = sqrt(disc);
      if (dv > 0.0) {
        s0 = max(sMin, (-b + sq) / a);
      } else {
        s1 = min(sMax, (-b - sq) / a);
      }
    }
  } else if (abs(b) > 1e-6) {
    float r = -c / (2.0 * b);
    if (b > 0.0) s0 = max(sMin, r);
    else s1 = min(sMax, r);
  } else if (c < 0.0) {
    discard;
  }

  float span = s1 - s0;
  if (span <= 0.01) discard;

  // Basis for gobo cross-section (matches lighting.ts right/up convention)
  float goboId = vGobo.x;
  vec3 gRight = normalize(cross(axis, abs(axis.y) > 0.99 ? vec3(0.0, 0.0, 1.0) : vec3(0.0, 1.0, 0.0)));
  vec3 gUp = cross(gRight, axis);
  float cr = cos(vGobo.y);
  float sr = sin(vGobo.y);

  // Henyey-Greenstein Mie forward scattering in club haze
  float cosTheta = dot(axis, -rd);
  float g = 0.56;
  float hg = (1.0 - g * g) / pow(max(1.0 + g * g - 2.0 * g * cosTheta, 0.05), 1.5);
  float phase = mix(0.85, min(hg, 3.6), 0.5) * vGobo.w;

  // Raymarch inside the exact clipped cone span with IGN jitter -> zero banding
  int steps = int(uSteps);
  float ds = span / float(steps);
  float jitter = ign(gl_FragCoord.xy);
  float softPow = mix(0.95, 2.2, vGobo.z);

  float accum = 0.0;
  for (int i = 0; i < 8; i++) {
    if (i >= steps) break;
    float s = s0 + (float(i) + jitter) * ds;
    vec3 P = cameraPosition + rd * s;

    // Smooth floor & ceiling fade so volumetric scatter never bleeds below floor
    float roomMask = smoothstep(-0.05, 0.35, P.y) * smoothstep(12.6, 11.9, P.y);
    if (roomMask <= 0.001) continue;

    vec3 ap = P - apex;
    float h = dot(ap, axis);
    float dLens = h - hMin;
    float coneR = max(h * tanA, 0.01);
    vec3 perp = ap - axis * h;
    float rn = length(perp) / coneR;
    if (rn >= 1.0) continue;

    // Soft radial profile + hot axial core for tight beams
    float radial = pow(clamp(1.0 - rn * rn, 0.0, 1.0), softPow);
    float coreBoost = exp(-rn * rn * 9.0) * (1.0 - vGobo.z * 0.55) * 0.9;

    // Physical inverse-spread attenuation + soft lens entry + soft far fade (never a hard end cut)
    float spreadAtt = 1.0 / (1.0 + dLens * 0.09 + dLens * dLens * 0.003);
    float endFade = smoothstep(0.0, 0.32, dLens) * smoothstep(len, len * 0.52, dLens);

    // Sharp rotating 3D gobo shafts
    float gMask = 1.0;
    if (goboId > 0.5) {
      vec2 gCoord = vec2(dot(perp, gRight), dot(perp, gUp)) / coneR;
      gCoord = mat2(cr, -sr, sr, cr) * gCoord;
      gMask = evalGobo(gCoord, goboId);
    }

    // 3D swirling club haze density modulation
    float haze = mix(0.6, 1.45, hazeNoise(P));

    // Soft contact fade against opaque people/walls
    float depthFade = smoothstep(0.0, 0.42, sceneRayDist - s);

    // A shaft that passes the lens would show up as a grey sheet, so it dissolves on its way to the camera
    float camNear = smoothstep(3.0, 13.0, s);

    accum += (radial + coreBoost) * spreadAtt * endFade * gMask * haze * roomMask * depthFade * camNear;
  }

  // Atmospheric extinction between camera and beam midpoint
  float midS = 0.5 * (s0 + s1);
  float atmos = exp(-uHazeDensity * midS * 0.45);
  float density = accum * ds * phase * atmos * (0.05 + uHazeDensity * 1.75);

  vec3 col = vColorInt.rgb * density;
  // Purely additive light scattering on premultiplied-alpha LAYER_SOFT (alpha = 0 preserves background)
  gl_FragColor = vec4(col, 0.0);
}
`;

const GLARE_VERT = /* glsl */ `
attribute vec4 iPosSize;   // xyz = world pos, w = sprite world radius
attribute vec4 iColorCore; // rgb = linear HDR color, w = anamorphic streak strength

varying vec2 vUv;
varying vec3 vColor;
varying float vStreak;
varying float vViewDist;

void main() {
  vUv = position.xy * 0.5 + 0.5;
  vColor = iColorCore.rgb;
  vStreak = iColorCore.w;

  float size = iPosSize.w;
  if (size <= 0.001) {
    gl_Position = vec4(0.0, 0.0, 2.0, 1.0);
    vViewDist = 1.0;
    return;
  }

  vec4 mvPos = viewMatrix * vec4(iPosSize.xyz, 1.0);
  vViewDist = -mvPos.z;
  // Keep horizontal streak wide when looking right into a moving head lens
  float sx = size * (1.0 + vStreak * 2.6);
  float sy = size;
  mvPos.xy += position.xy * vec2(sx, sy);
  gl_Position = projectionMatrix * mvPos;
}
`;

const GLARE_FRAG = /* glsl */ `
precision highp float;
${DR_DEPTH_PARS}

varying vec2 vUv;
varying vec3 vColor;
varying float vStreak;
varying float vViewDist;

void main() {
  vec2 p = vUv * 2.0 - 1.0;
  // Re-normalize x for circular core vs wide horizontal cinema flare
  float aspect = 1.0 + vStreak * 2.6;
  vec2 pc = vec2(p.x * aspect, p.y);
  float r = length(pc);

  // Hot pinpoint lens core + soft halo
  float core = exp(-r * r * 26.0);
  float halo = exp(-r * 3.4) * 0.35;

  // Starburst diagonal rays when aimed near camera
  float angle = atan(pc.y, pc.x);
  float star = pow(abs(cos(angle * 3.0)), 14.0) * exp(-r * 3.2) * vStreak * 0.55;

  // Horizontal anamorphic cinema streak
  float streak = exp(-abs(p.y) * 18.0) * exp(-abs(p.x) * 2.4) * vStreak * 0.95;

  float occ = drSoftFade(vViewDist, 0.45);
  float total = (core * 1.4 + halo + star + streak) * occ;
  if (total < 0.002) discard;

  vec3 rgb = mix(vColor, vec3(1.0), clamp(core * 0.65, 0.0, 0.72)) * total;
  gl_FragColor = vec4(rgb, 1.0);
}
`;

const LENS_VERT = /* glsl */ `
attribute vec3 instanceColor;
varying vec3 vColor;
void main() {
  vColor = instanceColor;
  vec4 wp = modelMatrix * instanceMatrix * vec4(position, 1.0);
  gl_Position = projectionMatrix * viewMatrix * wp;
}
`;

const LENS_FRAG = /* glsl */ `
precision highp float;
varying vec3 vColor;
void main() {
  gl_FragColor = vec4(vColor, 1.0);
}
`;

/** Builds a small unit box+bevel fixture geometry cleanly without external assets */
function buildYokeGeometry(): THREE.BufferGeometry {
  // Combine crossbar + two side arms into a single U-bracket BufferGeometry
  const parts: THREE.BoxGeometry[] = [
    new THREE.BoxGeometry(0.42, 0.06, 0.14), // crossbar
    new THREE.BoxGeometry(0.06, 0.34, 0.13), // left arm
    new THREE.BoxGeometry(0.06, 0.34, 0.13), // right arm
  ];
  parts[0].translate(0, -0.05, 0);
  parts[1].translate(-0.18, -0.22, 0);
  parts[2].translate(0.18, -0.22, 0);
  return mergeSimpleBoxes(parts);
}

function mergeSimpleBoxes(geoms: THREE.BufferGeometry[]): THREE.BufferGeometry {
  let totalVerts = 0;
  let totalIdx = 0;
  for (const g of geoms) {
    totalVerts += g.attributes.position.count;
    totalIdx += g.index ? g.index.count : g.attributes.position.count;
  }
  const pos = new Float32Array(totalVerts * 3);
  const norm = new Float32Array(totalVerts * 3);
  const idx = new Uint16Array(totalIdx);
  let vOff = 0;
  let iOff = 0;
  for (const g of geoms) {
    const p = g.attributes.position.array as Float32Array;
    const n = g.attributes.normal.array as Float32Array;
    pos.set(p, vOff * 3);
    norm.set(n, vOff * 3);
    if (g.index) {
      const gi = g.index.array;
      for (let k = 0; k < gi.length; k++) idx[iOff + k] = gi[k] + vOff;
      iOff += gi.length;
    }
    vOff += g.attributes.position.count;
    g.dispose();
  }
  const out = new THREE.BufferGeometry();
  out.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  out.setAttribute('normal', new THREE.BufferAttribute(norm, 3));
  out.setIndex(new THREE.BufferAttribute(idx, 1));
  return out;
}

export class MovingHeadRig {
  readonly specs: FixtureSpec[] = [];
  readonly states: FixtureState[] = [];

  private readonly group = new THREE.Group();
  private baseMesh!: THREE.InstancedMesh;
  private yokeMesh!: THREE.InstancedMesh;
  private headMesh!: THREE.InstancedMesh;
  private lensMesh!: THREE.InstancedMesh;
  private beamMesh!: THREE.Mesh;
  private glareMesh!: THREE.Mesh;

  private beamMat!: THREE.ShaderMaterial;
  private glareMat!: THREE.ShaderMaterial;
  private aOriginLen!: THREE.InstancedBufferAttribute;
  private aAxisTan!: THREE.InstancedBufferAttribute;
  private aColorInt!: THREE.InstancedBufferAttribute;
  private aGobo!: THREE.InstancedBufferAttribute;
  private aLensColor!: THREE.InstancedBufferAttribute;
  private aGlarePos!: THREE.InstancedBufferAttribute;
  private aGlareCol!: THREE.InstancedBufferAttribute;

  private lastTime = -1;

  // Pre-allocated scratch objects (zero per-frame heap allocations)
  private readonly tmpMat = new THREE.Matrix4();
  private readonly tmpMat2 = new THREE.Matrix4();
  private readonly tmpMat3 = new THREE.Matrix4();
  private readonly tmpDir = new THREE.Vector3();
  private readonly tmpToCam = new THREE.Vector3();
  private readonly tmpCamFwd = new THREE.Vector3();
  private readonly tmpSpot = {
    origin: new THREE.Vector3(),
    direction: new THREE.Vector3(),
    color: new THREE.Color(),
    intensity: 0,
    halfAngle: 0.1,
    softness: 0.5,
    gobo: 0,
    goboRotation: 0,
  };

  constructor() {
    this.buildSpecs();
  }

  private buildSpecs(): void {
    let id = 0;

    // 1. 4 Overhead Trusses x 8 moving heads = 32 heads
    // Symmetrical left-right mix: outer/mid-outer tight 3-7° Sharpy beams + wider gobo spots
    const trussXs = [-12.25, -8.75, -5.25, -1.75, 1.75, 5.25, 8.75, 12.25];
    for (let ti = 0; ti < VENUE.trussZ.length; ti++) {
      const z = VENUE.trussZ[ti];
      for (let si = 0; si < 8; si++) {
        const x = trussXs[si];
        // Symmetrical pairs: slots 0, 2, 5, 7 = tight beams; slots 1, 3, 4, 6 = wider gobo spots
        const isSpot = si === 1 || si === 3 || si === 4 || si === 6;
        this.specs.push({
          id: id++,
          group: 'truss',
          trussIndex: ti,
          slotIndex: si,
          slotCount: 8,
          mirrorSign: x < 0 ? -1 : 1,
          isSpot,
          mount: 'hanging',
          baseX: x,
          baseY: VENUE.trussY - 0.16,
          baseZ: z,
          pivotY: VENUE.trussY - 0.44,
          baseHalfAngle: isSpot ? 7.8 * DEG : 2.9 * DEG,
          beamLength: isSpot ? 22.0 : 27.0,
          lensRadius: isSpot ? 0.13 : 0.095,
          maxPanSpeed: isSpot ? 3.8 : 4.8,
          maxTiltSpeed: isSpot ? 3.1 : 3.9,
        });
      }
    }

    // 2. 8 Stage Floor Beams (4 behind/flanking DJ shining over DJ's shoulders + 4 front wings)
    const floorPositions: Array<[number, number]> = [
      [-5.8, 3.6], [-2.9, 3.8], [2.9, 3.8], [5.8, 3.6],       // upstage framing DJ shoulders
      [-8.0, -1.4], [-4.8, -1.7], [4.8, -1.7], [8.0, -1.4],   // downstage wings over crowd
    ];
    for (let i = 0; i < floorPositions.length; i++) {
      const [x, z] = floorPositions[i];
      this.specs.push({
        id: id++,
        group: 'floor',
        trussIndex: -1,
        slotIndex: i,
        slotCount: floorPositions.length,
        mirrorSign: x < 0 ? -1 : 1,
        isSpot: false,
        mount: 'floor',
        baseX: x,
        baseY: VENUE.stageY + 0.08,
        baseZ: z,
        pivotY: VENUE.stageY + 0.36,
        baseHalfAngle: 2.6 * DEG,
        beamLength: 32.0,
        lensRadius: 0.09,
        maxPanSpeed: 4.5,
        maxTiltSpeed: 3.6,
      });
    }

    // 3. 6 Back Balcony Moving Heads aiming toward the stage (crowd backlight + DJ flares)
    const balcXs = [-12.5, -7.5, -2.5, 2.5, 7.5, 12.5];
    for (let i = 0; i < balcXs.length; i++) {
      const x = balcXs[i];
      this.specs.push({
        id: id++,
        group: 'balcony',
        trussIndex: -1,
        slotIndex: i,
        slotCount: balcXs.length,
        mirrorSign: x < 0 ? -1 : 1,
        isSpot: i === 1 || i === 4,
        mount: 'hanging',
        baseX: x,
        baseY: VENUE.balconyY + 2.35,
        baseZ: VENUE.backBalcony.frontZ + 0.3,
        pivotY: VENUE.balconyY + 2.07,
        baseHalfAngle: (i === 1 || i === 4) ? 6.2 * DEG : 3.2 * DEG,
        beamLength: 42.0,
        lensRadius: 0.11,
        maxPanSpeed: 3.6,
        maxTiltSpeed: 3.0,
      });
    }

    // 4. 1 Lonely Booth Spot (for silence work-light mode)
    this.specs.push({
      id: id++,
      group: 'boothSpot',
      trussIndex: 0,
      slotIndex: 0,
      slotCount: 1,
      mirrorSign: 1,
      isSpot: true,
      mount: 'hanging',
      baseX: 0,
      baseY: VENUE.trussY - 0.16,
      baseZ: VENUE.trussZ[0] + 0.35,
      pivotY: VENUE.trussY - 0.44,
      baseHalfAngle: 9.5 * DEG,
      beamLength: 13.0,
      lensRadius: 0.11,
      maxPanSpeed: 2.0,
      maxTiltSpeed: 2.0,
    });

    for (const s of this.specs) {
      this.states.push({
        pan: 0,
        tilt: s.group === 'balcony' ? 1.15 : s.group === 'floor' ? 0.95 : 0.25,
        targetPan: 0,
        targetTilt: 0.25,
        dimmer: 0,
        halfAngle: s.baseHalfAngle,
        gobo: 0,
        goboRot: 0,
        color: new THREE.Color(1, 1, 1),
        dir: new THREE.Vector3(0, -1, 0),
        lensPos: new THREE.Vector3(s.baseX, s.pivotY, s.baseZ),
      });
    }
  }

  init(ctx: StageContext): void {
    const count = this.specs.length;

    // Dark brushed-aluminum fixture body material reacting to the shared rig
    const bodyMat = ctx.lighting.patch(new THREE.MeshStandardMaterial({
      color: 0x181a20,
      roughness: 0.42,
      metalness: 0.78,
    }), { gain: 1.0 });

    const baseGeom = new THREE.BoxGeometry(0.38, 0.14, 0.34);
    const yokeGeom = buildYokeGeometry();
    const headGeom = new THREE.CylinderGeometry(0.115, 0.135, 0.38, 12);
    const lensGeom = new THREE.CircleGeometry(0.105, 14);
    lensGeom.rotateX(Math.PI / 2); // faces -Y (out of hanging head)

    this.baseMesh = new THREE.InstancedMesh(baseGeom, bodyMat, count);
    this.yokeMesh = new THREE.InstancedMesh(yokeGeom, bodyMat, count);
    this.headMesh = new THREE.InstancedMesh(headGeom, bodyMat, count);

    // Custom HDR lens shader so bright lenses bloom cleanly above 1.0
    this.aLensColor = new THREE.InstancedBufferAttribute(new Float32Array(count * 3), 3).setUsage(THREE.DynamicDrawUsage);
    lensGeom.setAttribute('instanceColor', this.aLensColor);
    const lensMat = new THREE.ShaderMaterial({
      vertexShader: LENS_VERT,
      fragmentShader: LENS_FRAG,
      side: THREE.DoubleSide,
    });
    this.lensMesh = new THREE.InstancedMesh(lensGeom, lensMat, count);

    // Static bases placed once
    for (let i = 0; i < count; i++) {
      const s = this.specs[i];
      this.tmpMat.makeTranslation(s.baseX, s.baseY, s.baseZ);
      this.baseMesh.setMatrixAt(i, this.tmpMat);
    }
    this.baseMesh.instanceMatrix.needsUpdate = true;

    for (const m of [this.baseMesh, this.yokeMesh, this.headMesh, this.lensMesh]) {
      m.frustumCulled = false;
      m.layers.set(0);
      this.group.add(m);
    }

    // ─── Volumetric Beams Instanced Mesh (LAYER_SOFT, 1 draw call) ───
    const cyl = new THREE.CylinderGeometry(1, 1, 1, 14, 1, false);
    cyl.translate(0, 0.5, 0); // y in [0, 1]
    const beamGeom = new THREE.InstancedBufferGeometry();
    beamGeom.index = cyl.index;
    beamGeom.attributes.position = cyl.attributes.position;
    beamGeom.instanceCount = count;
    beamGeom.boundingSphere = new THREE.Sphere(new THREE.Vector3(0, 5, -18), 60);

    this.aOriginLen = new THREE.InstancedBufferAttribute(new Float32Array(count * 4), 4).setUsage(THREE.DynamicDrawUsage);
    this.aAxisTan = new THREE.InstancedBufferAttribute(new Float32Array(count * 4), 4).setUsage(THREE.DynamicDrawUsage);
    this.aColorInt = new THREE.InstancedBufferAttribute(new Float32Array(count * 4), 4).setUsage(THREE.DynamicDrawUsage);
    this.aGobo = new THREE.InstancedBufferAttribute(new Float32Array(count * 4), 4).setUsage(THREE.DynamicDrawUsage);
    beamGeom.setAttribute('iOriginLen', this.aOriginLen);
    beamGeom.setAttribute('iAxisTan', this.aAxisTan);
    beamGeom.setAttribute('iColorInt', this.aColorInt);
    beamGeom.setAttribute('iGobo', this.aGobo);

    this.beamMat = new THREE.ShaderMaterial({
      vertexShader: BEAM_VERT,
      fragmentShader: BEAM_FRAG,
      uniforms: {
        ...ctx.depth,
        uTime: { value: 0 },
        uHazeDensity: { value: 0.016 },
        uSteps: { value: this.stepsForQuality(ctx.quality.preset) },
        uCamForward: { value: new THREE.Vector3(0, 0, -1) },
      },
      transparent: true,
      depthTest: false,
      depthWrite: false,
      side: THREE.BackSide,
      blending: THREE.CustomBlending,
      blendEquation: THREE.AddEquation,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.OneMinusSrcAlphaFactor,
    });
    this.beamMesh = new THREE.Mesh(beamGeom, this.beamMat);
    this.beamMesh.frustumCulled = false;
    this.beamMesh.renderOrder = 10;
    this.beamMesh.layers.set(LAYER_SOFT);
    this.group.add(this.beamMesh);

    // ─── Lens Glare & Anamorphic Flares (LAYER_CRISP, 1 draw call) ───
    const quad = new THREE.PlaneGeometry(2, 2);
    const glareGeom = new THREE.InstancedBufferGeometry();
    glareGeom.index = quad.index;
    glareGeom.attributes.position = quad.attributes.position;
    glareGeom.instanceCount = count;
    glareGeom.boundingSphere = new THREE.Sphere(new THREE.Vector3(0, 5, -18), 60);

    this.aGlarePos = new THREE.InstancedBufferAttribute(new Float32Array(count * 4), 4).setUsage(THREE.DynamicDrawUsage);
    this.aGlareCol = new THREE.InstancedBufferAttribute(new Float32Array(count * 4), 4).setUsage(THREE.DynamicDrawUsage);
    glareGeom.setAttribute('iPosSize', this.aGlarePos);
    glareGeom.setAttribute('iColorCore', this.aGlareCol);

    this.glareMat = new THREE.ShaderMaterial({
      vertexShader: GLARE_VERT,
      fragmentShader: GLARE_FRAG,
      uniforms: { ...ctx.depth },
      transparent: true,
      depthTest: false,
      depthWrite: false,
      blending: THREE.CustomBlending,
      blendEquation: THREE.AddEquation,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.OneFactor,
    });
    this.glareMesh = new THREE.Mesh(glareGeom, this.glareMat);
    this.glareMesh.frustumCulled = false;
    this.glareMesh.renderOrder = 25;
    this.glareMesh.layers.set(LAYER_CRISP);
    this.group.add(this.glareMesh);

    ctx.scene.add(this.group);
  }

  private stepsForQuality(preset: StageContext['quality']['preset']): number {
    if (preset === 'low') return 4;
    if (preset === 'medium') return 5;
    if (preset === 'ultra') return 7;
    return 6;
  }

  onQualityChanged(ctx: StageContext): void {
    if (this.beamMat) this.beamMat.uniforms.uSteps.value = this.stepsForQuality(ctx.quality.preset);
  }

  update(show: ShowState, cue: CueFrame, ctx: StageContext): void {
    const jumped = this.lastTime >= 0 && (show.time < this.lastTime - 0.01 || show.time - this.lastTime > 0.5);
    const firstFrame = this.lastTime < 0;
    this.lastTime = show.time;

    const dt = clamp(show.dt, 1 / 240, 0.08);
    const beat = show.beatConfidence >= 0.3 ? show.beat : show.time * 2.0;
    const look = cue.look;

    // Camera forward vector for exact ray-depth projection
    ctx.camera.getWorldDirection(this.tmpCamFwd);
    this.beamMat.uniforms.uTime.value = show.time;
    this.beamMat.uniforms.uHazeDensity.value = cue.hazeDensity;
    (this.beamMat.uniforms.uCamForward.value as THREE.Vector3).copy(this.tmpCamFwd);

    const originArr = this.aOriginLen.array as Float32Array;
    const axisArr = this.aAxisTan.array as Float32Array;
    const colArr = this.aColorInt.array as Float32Array;
    const goboArr = this.aGobo.array as Float32Array;
    const lensArr = this.aLensColor.array as Float32Array;
    const gPosArr = this.aGlarePos.array as Float32Array;
    const gColArr = this.aGlareCol.array as Float32Array;

    const isSilence = show.section === 'silence';
    const isBreakdown = show.section === 'breakdown';
    const isBuildup = show.section === 'buildup';
    const isDrop = show.section === 'drop';
    const camPos = ctx.camera.position;

    for (let i = 0; i < this.specs.length; i++) {
      const s = this.specs[i];
      const st = this.states[i];

      // ─── 1. Compute Target Aim & Dimmer & Color per Group ───
      let targetDim = 0;
      let targetPan = st.pan;
      let targetTilt = st.tilt;
      let goboId = 0;
      let halfAngle = s.baseHalfAngle * look.beamScale;

      if (s.group === 'boothSpot') {
        // Lonely warm work spot on the DJ booth in silence ONLY
        if (isSilence && cue.master > 0.1) {
          this.aimAt(s, 0, VENUE.stageY + 0.9, 0.1, st);
          targetPan = st.targetPan;
          targetTilt = st.targetTilt;
          targetDim = 0.85 * cue.master;
          st.color.setRGB(1.0, 0.80, 0.56);
          halfAngle = 8.5 * DEG;
        }
      } else if (!isSilence) {
        this.pickColor(s, cue, st.color);

        if (s.group === 'truss') {
          this.computeTrussTarget(s, beat, show, cue, st);
          targetPan = st.targetPan;
          targetTilt = st.targetTilt;
          targetDim = usesHead(look.heads, s) ? this.computeTrussDimmer(s, beat, show, cue) * cue.beams : 0;

          // Gobos on spot fixtures (tight beams stay crisp open shafts unless in high-energy mixed drop)
          if (s.isSpot) {
            goboId = look.gobo < 0 ? ((s.trussIndex + s.slotIndex) % 4) + 1 : look.gobo;
          } else {
            goboId = 0;
          }

          // DJ gesture: bassCut thins wide spots & pulls lower dimmers back, leaving crisp high narrow beams
          if (cue.bassCut > 0.05) {
            if (s.isSpot) targetDim *= lerp(1.0, 0.25, cue.bassCut);
            halfAngle *= lerp(1.0, 0.55, cue.bassCut);
            targetTilt = lerp(targetTilt, Math.min(targetTilt + 0.28, 1.15), cue.bassCut * 0.55);
          }

          // DJ gesture: high-pass filter tilts beams higher and narrows them tightly
          if (cue.filter > 0.02) {
            halfAngle *= lerp(1.0, 0.52, cue.filter);
            targetTilt = clamp(targetTilt + cue.filter * 0.42, 0.05, 1.38);
          } else if (cue.filter < -0.02) {
            // Low-pass filter widens & deepens downward
            halfAngle *= lerp(1.0, 1.25, -cue.filter);
            targetTilt = clamp(targetTilt * lerp(1.0, 0.65, -cue.filter), 0.04, 1.35);
          }

          // Buildup tightens beams and lifts them gradually
          if (isBuildup) {
            halfAngle *= lerp(1.0, 0.62, show.buildup);
          }
        } else if (s.group === 'floor') {
          this.computeFloorTarget(s, beat, show, cue, st);
          targetPan = st.targetPan;
          targetTilt = st.targetTilt;
          targetDim = this.computeFloorDimmer(s, beat, cue) * cue.floor;
          // Bass cut pulls low floor beams right back!
          targetDim *= 1.0 - cue.bassCut * 0.85;
          if (cue.filter > 0.05) {
            halfAngle *= lerp(1.0, 0.6, cue.filter);
            targetTilt = clamp(targetTilt - cue.filter * 0.28, 0.15, 1.35);
          }
        } else if (s.group === 'balcony') {
          this.computeBalconyTarget(s, beat, show, cue, st);
          targetPan = st.targetPan;
          targetTilt = st.targetTilt;
          targetDim = this.computeBalconyDimmer(s, beat, show, cue) * cue.beams;
          goboId = s.isSpot && (isDrop || isBreakdown) ? 1 : 0;
          targetDim *= 1.0 - cue.bassCut * 0.45;
        }

        // DJ gesture: scratch makes beams jitter sharply in sync with the deck's playback rate!
        if (Math.abs(cue.scratchRate) > 0.05) {
          const jPhase = show.time * (18.0 + Math.abs(cue.scratchRate) * 9.0) + s.id * 1.9;
          const jitterAmt = clamp01(Math.abs(cue.scratchRate) * 0.48);
          targetPan += Math.sin(jPhase) * 0.28 * jitterAmt * Math.sign(cue.scratchRate);
          targetTilt = clamp(targetTilt + Math.cos(jPhase * 1.3) * 0.18 * jitterAmt, 0.05, 1.42);
          if (!ctx.quality.reduceFlashing) targetDim *= 0.65 + 0.55 * Math.abs(Math.sin(jPhase * 0.7));
        }

        // DJ gesture: backspin creates a rapid swirling spiral across the rig
        if (cue.backspinSpin > 0.02) {
          targetPan += cue.backspinSpin * 2.2 * s.mirrorSign;
          targetTilt = clamp(targetTilt + cue.backspinSpin * 0.35, 0.05, 1.42);
        }
      }

      targetDim = clamp01(targetDim * cue.master * cue.hesitation);

      // ─── 2. Physical Mass & Move-in-Black Shutter Snap ───
      const canSnap = firstFrame || jumped || (st.dimmer < 0.035 && (cue.snapCue || show.blackout > 0.5 || targetDim < 0.04));
      if (canSnap) {
        st.pan = targetPan;
        st.tilt = targetTilt;
      } else {
        const speedScale = cue.hesitation * (isDrop ? 1.25 : isBreakdown ? 0.55 : 1.0);
        const maxP = s.maxPanSpeed * speedScale * dt;
        const maxT = s.maxTiltSpeed * speedScale * dt;
        // Exponential ease clamped by motor max angular velocity
        const ease = 1 - Math.exp(-dt * (isDrop ? 11.0 : 6.5));
        const stepP = Math.min(maxP, Math.abs(targetPan - st.pan) * ease + 0.002);
        const stepT = Math.min(maxT, Math.abs(targetTilt - st.tilt) * ease + 0.002);
        st.pan = moveAngleToward(st.pan, targetPan, stepP);
        st.tilt = st.tilt + clamp(targetTilt - st.tilt, -stepT, stepT);
      }

      // Mechanical shutter snaps shut immediately on blackout; snappy open on kicks/drop
      const inBlackout = show.blackout > 0.5 || show.manual.blackout;
      // LED engines go dark at once, that is what gives the drop its black. Everything else glides
      const dimRate = inBlackout ? 85.0 : targetDim > st.dimmer ? 45.0 : isDrop || show.manual.strobe ? 38.0 : 12.0;
      st.dimmer = (firstFrame || jumped || (inBlackout && targetDim <= 0.005))
        ? targetDim
        : lerp(st.dimmer, targetDim, 1 - Math.exp(-dt * dimRate));
      st.halfAngle = (firstFrame || jumped) ? halfAngle : lerp(st.halfAngle, halfAngle, 1 - Math.exp(-dt * 8.0));
      st.gobo = goboId;
      st.goboRot = show.time * (s.mirrorSign * (isDrop ? 0.9 : 0.35)) + s.slotIndex * 0.7;

      // ─── 3. Compute World Direction, Lens Pos & Articulated Matrices ───
      const sinP = Math.sin(st.pan);
      const cosP = Math.cos(st.pan);
      const sinT = Math.sin(st.tilt);
      const cosT = Math.cos(st.tilt);

      if (s.mount === 'hanging') {
        st.dir.set(sinP * sinT, -cosT, -cosP * sinT).normalize();
      } else {
        st.dir.set(sinP * sinT, cosT, -cosP * sinT).normalize();
      }
      st.lensPos.set(
        s.baseX + st.dir.x * 0.21,
        s.pivotY + st.dir.y * 0.21,
        s.baseZ + st.dir.z * 0.21,
      );

      // Yoke matrix: sits under/above base, pans around Y by -pan
      const yokeY = s.mount === 'hanging' ? s.baseY - 0.07 : s.baseY + 0.07;
      this.tmpMat.makeTranslation(s.baseX, yokeY, s.baseZ);
      this.tmpMat2.makeRotationY(-st.pan);
      this.tmpMat.multiply(this.tmpMat2);
      if (s.mount === 'floor') {
        this.tmpMat3.makeRotationX(Math.PI);
        this.tmpMat.multiply(this.tmpMat3);
      }
      this.yokeMesh.setMatrixAt(i, this.tmpMat);

      // Head barrel & lens matrix: pivots at pivotY, pans by -pan and tilts by tilt
      this.tmpMat.makeTranslation(s.baseX, s.pivotY, s.baseZ);
      this.tmpMat2.makeRotationY(-st.pan);
      this.tmpMat.multiply(this.tmpMat2);
      if (s.mount === 'hanging') {
        this.tmpMat3.makeRotationX(st.tilt);
      } else {
        this.tmpMat3.makeRotationX(Math.PI - st.tilt);
      }
      this.tmpMat.multiply(this.tmpMat3);
      this.headMesh.setMatrixAt(i, this.tmpMat);

      // Lens cap sits at local y = -0.195 along the head cylinder
      this.tmpMat2.makeTranslation(0, -0.195, 0);
      this.tmpMat.multiply(this.tmpMat2);
      this.lensMesh.setMatrixAt(i, this.tmpMat);

      // HDR emissive lens colour (10-28 linear HDR so bloom picks up hot lamps cleanly)
      const lensGain = st.dimmer > 0.01 ? (3.5 + 22.0 * st.dimmer) : 0.02;
      const li = i * 3;
      lensArr[li] = st.color.r * lensGain;
      lensArr[li + 1] = st.color.g * lensGain;
      lensArr[li + 2] = st.color.b * lensGain;

      // ─── 4. Pack Volumetric Beam Attributes + Shared Pool Parity ───
      const o4 = i * 4;
      if (st.dimmer > 0.015) {
        const tanA = Math.tan(st.halfAngle);
        // Tight beams carry concentrated axial energy; wide spots distribute smoothly
        const beamIntensity = st.dimmer * (s.isSpot ? 4.6 : 12.0) * (isDrop ? 1.3 : isBreakdown ? 0.92 : 1.0);
        const scatterGain = s.group === 'floor' ? 0.8 : s.group === 'balcony' ? 0.28 : 1.0;

        originArr[o4] = st.lensPos.x;
        originArr[o4 + 1] = st.lensPos.y;
        originArr[o4 + 2] = st.lensPos.z;
        originArr[o4 + 3] = s.beamLength;

        axisArr[o4] = st.dir.x;
        axisArr[o4 + 1] = st.dir.y;
        axisArr[o4 + 2] = st.dir.z;
        axisArr[o4 + 3] = tanA;

        colArr[o4] = st.color.r * beamIntensity;
        colArr[o4 + 1] = st.color.g * beamIntensity;
        colArr[o4 + 2] = st.color.b * beamIntensity;
        colArr[o4 + 3] = s.lensRadius;

        goboArr[o4] = st.gobo;
        goboArr[o4 + 1] = st.goboRot;
        goboArr[o4 + 2] = s.isSpot ? 0.52 : 0.24;
        goboArr[o4 + 3] = scatterGain;

        // 1-to-1 Pool Parity: every beam reaching down toward people calls lighting.addPool
        // with the exact same origin, direction, colour, halfAngle and gobo!
        if (st.dir.y < -0.09) {
          this.tmpSpot.origin.copy(st.lensPos);
          this.tmpSpot.direction.copy(st.dir);
          this.tmpSpot.color.copy(st.color);
          this.tmpSpot.intensity = st.dimmer * (s.isSpot ? 3.4 : 5.0) * (isDrop ? 1.5 : 1.0);
          this.tmpSpot.halfAngle = Math.max(st.halfAngle, 0.055);
          this.tmpSpot.softness = s.isSpot ? 0.48 : 0.28;
          this.tmpSpot.gobo = st.gobo;
          this.tmpSpot.goboRotation = st.goboRot;
          ctx.lighting.addPool(this.tmpSpot);
        }

        // Publish beam to shared beam field so FX dust motes sparkle inside every beam
        pushSharedBeam(
          st.lensPos.x, st.lensPos.y, st.lensPos.z, Math.cos(st.halfAngle * 1.25),
          st.dir.x, st.dir.y, st.dir.z, s.beamLength,
          st.color.r, st.color.g, st.color.b, st.dimmer,
        );

        // ─── 5. Lens Glare / Anamorphic Flare (when pointing near camera) ───
        this.tmpToCam.subVectors(camPos, st.lensPos);
        const camDist = this.tmpToCam.length();
        this.tmpToCam.multiplyScalar(1 / Math.max(camDist, 0.01));
        const dotCam = st.dir.dot(this.tmpToCam);
        const coneTight = s.isSpot ? 4.5 : 11.0;
        const directAlign = Math.pow(clamp01(dotCam), coneTight);
        const sideGlow = clamp01(dotCam * 0.5 + 0.5) * 0.28;

        const glareBright = st.dimmer * (sideGlow + directAlign * (s.group === 'balcony' ? 3.2 : 2.3));
        const glareSize = (0.22 + directAlign * (s.group === 'balcony' ? 1.05 : 0.72)) * clamp(camDist / 16, 0.5, 1.4);

        gPosArr[o4] = st.lensPos.x;
        gPosArr[o4 + 1] = st.lensPos.y;
        gPosArr[o4 + 2] = st.lensPos.z;
        gPosArr[o4 + 3] = glareSize;

        gColArr[o4] = st.color.r * glareBright;
        gColArr[o4 + 1] = st.color.g * glareBright;
        gColArr[o4 + 2] = st.color.b * glareBright;
        gColArr[o4 + 3] = clamp01(directAlign * 1.35);
      } else {
        originArr[o4 + 3] = 0;
        gPosArr[o4 + 3] = 0;
      }
    }

    this.yokeMesh.instanceMatrix.needsUpdate = true;
    this.headMesh.instanceMatrix.needsUpdate = true;
    this.lensMesh.instanceMatrix.needsUpdate = true;
    this.aLensColor.needsUpdate = true;
    this.aOriginLen.needsUpdate = true;
    this.aAxisTan.needsUpdate = true;
    this.aColorInt.needsUpdate = true;
    this.aGobo.needsUpdate = true;
    this.aGlarePos.needsUpdate = true;
    this.aGlareCol.needsUpdate = true;
  }

  private pickColor(s: FixtureSpec, cue: CueFrame, out: THREE.Color): void {
    const scheme = cue.look.colorScheme;
    const isRight = s.mirrorSign > 0;
    const band = s.group === 'truss' ? s.trussIndex : s.group === 'floor' ? 0 : 3;

    switch (scheme) {
      case 'mono_a':
        out.copy(cue.colA);
        break;
      case 'mono_b':
        out.copy(cue.colB);
        break;
      case 'split_ab':
        out.copy(isRight ? cue.colB : cue.colA);
        break;
      case 'truss_bands':
        out.copy((band & 1) === 0 ? cue.colA : cue.colB);
        break;
      case 'alternating_abc': {
        const k = (s.slotIndex + band) % 3;
        out.copy(k === 0 ? cue.colA : k === 1 ? cue.colB : cue.colC);
        break;
      }
      case 'cool_white_a':
        out.copy((s.slotIndex & 1) === 0 ? cue.colA : COOL_WHITE);
        break;
      case 'warm_gold_a':
        out.copy(!s.isSpot ? cue.colA : cue.chosen ? cue.colC : WARM_GOLD);
        break;
      case 'high_contrast_ac':
        out.copy((s.slotIndex & 1) === 0 ? cue.colA : cue.colC);
        break;
    }

    if (cue.dropBeat1Burst > 0.25) out.lerp(COOL_WHITE, cue.dropBeat1Burst * 0.5);
  }

  private aimAt(s: FixtureSpec, tx: number, ty: number, tz: number, st: FixtureState): void {
    this.tmpDir.set(tx - s.baseX, ty - s.pivotY, tz - s.baseZ);
    const len = this.tmpDir.length();
    if (len < 0.001) return;
    this.tmpDir.multiplyScalar(1 / len);
    if (s.mount === 'hanging') {
      st.targetTilt = Math.acos(clamp(-this.tmpDir.y, -1, 1));
    } else {
      st.targetTilt = Math.acos(clamp(this.tmpDir.y, -1, 1));
    }
    if (st.targetTilt > 0.035) {
      st.targetPan = Math.atan2(this.tmpDir.x, -this.tmpDir.z);
    }
  }

  private computeTrussTarget(s: FixtureSpec, beat: number, show: ShowState, cue: CueFrame, st: FixtureState): void {
    const look = cue.look;
    const normX = (s.slotIndex / 7) * 2 - 1; // -1..+1
    const symX = Math.abs(normX);
    const phase = snapPhase(beat, look.step) * look.moveSpeed * TAU * 0.25;
    const amp = look.moveAmp;
    const ti = s.trussIndex;

    switch (look.move) {
      case 'fan_wide': {
        // Coherent symmetrical fans opening & closing across the crowd
        const spread = (0.45 + 0.45 * Math.sin(phase + ti * 0.9)) * amp;
        const fwdTilt = 0.22 + 0.38 * Math.cos(phase * 0.5 + ti * 0.7);
        const tx = s.baseX + normX * 11.0 * spread;
        const tz = s.baseZ - 8.0 * fwdTilt;
        this.aimAt(s, tx, 0.5, tz, st);
        break;
      }
      case 'wave_sweep': {
        // Traveling sinusoidal wave from left to right & truss to truss
        const w = Math.sin(phase * 1.2 + s.slotIndex * 0.55 + ti * 0.85);
        const w2 = Math.cos(phase * 0.8 - ti * 0.6 + symX * 1.1);
        const tx = s.baseX + w * 9.5 * amp;
        const tz = s.baseZ - 4.0 + w2 * 8.5 * amp;
        this.aimAt(s, tx, 0.8, tz, st);
        break;
      }
      case 'cross_blades': {
        // Left & right halves cross sharply through center forming dramatic X-blades in the air
        const lift = 0.5 + 0.5 * Math.sin(phase * 1.4 + ti * 1.2);
        const crossX = -s.mirrorSign * (3.5 + symX * 8.5 * amp);
        const crossZ = s.baseZ - 6.0 * (0.4 + 0.6 * Math.cos(phase * 0.7 + ti));
        const crossY = lerp(0.5, 4.2, lift * amp);
        this.aimAt(s, crossX, crossY, crossZ, st);
        break;
      }
      case 'circle_ballyhoo': {
        // Energetic mirrored figure-8 / circular sweep over the crowd
        const a = phase * 1.3 + s.slotIndex * 0.45 * s.mirrorSign + ti * 1.1;
        const rX = 7.5 * amp;
        const rZ = 8.5 * amp;
        const tx = s.baseX * 0.5 + Math.cos(a) * rX * s.mirrorSign;
        const tz = s.baseZ - 3.5 + Math.sin(a * 1.5) * rZ;
        this.aimAt(s, tx, 1.0, tz, st);
        break;
      }
      case 'mirror_tilt': {
        // Crisp mirrored front-to-back tilt wave (classic warehouse techno look)
        const tiltWave = Math.sin(phase * 1.5 + ti * 1.15);
        const tx = s.baseX * (0.85 + 0.3 * Math.cos(phase * 0.5));
        const tz = s.baseZ + tiltWave * 13.0 * amp;
        this.aimAt(s, tx, 0.8, tz, st);
        break;
      }
      case 'pillars_down': {
        // Almost vertical cathedral light shafts gently swaying
        const sway = Math.sin(phase * 0.6 + s.slotIndex * 0.7 + ti) * 2.4 * amp;
        const swayZ = Math.cos(phase * 0.5 + ti * 0.9) * 2.2 * amp;
        this.aimAt(s, s.baseX + sway, 0.0, s.baseZ + swayZ, st);
        break;
      }
      case 'converge_center': {
        // Build-up tension: all 32 truss beams converge to a rising focal point under the LED ring!
        const b = show.buildup;
        const focusY = lerp(1.2, 6.4, b);
        const focusZ = lerp(-16.0, VENUE.ring.z, b);
        const swirl = (1.0 - b * 0.72) * 5.0;
        const a = phase * 1.6 + s.id * 0.5;
        const tx = Math.cos(a) * swirl * s.mirrorSign;
        const tz = focusZ + Math.sin(a) * swirl * 0.6;
        this.aimAt(s, tx, focusY, tz, st);
        break;
      }
      case 'crowd_horizon': {
        // Sweeps out toward the back wall / balcony horizon over the crowd
        const sweep = Math.sin(phase * 0.9 + ti * 0.8 + symX * 0.9) * amp;
        const tx = s.baseX * 0.9 + sweep * 6.0 * s.mirrorSign;
        const ty = lerp(2.2, 6.8, 0.5 + 0.5 * Math.cos(phase * 0.6 + ti));
        this.aimAt(s, tx, ty, VENUE.roomBackZ + 2.0, st);
        break;
      }
      case 'diagonal_slash': {
        // Parallel diagonal slashes alternating truss directions
        const dir = (ti & 1) === 0 ? 1 : -1;
        const swing = Math.sin(phase * 1.25 + ti * 1.5) * 6.0 * amp;
        const tx = s.baseX + dir * 9.0 + swing;
        const tz = s.baseZ - 6.5;
        this.aimAt(s, tx, 0.6, tz, st);
        break;
      }
      case 'slow_cathedral':
      default: {
        // Wide, slow, tender breakdown geometry fanning down and subtly crossing
        const a = phase * 0.55 + symX * 1.2 + ti * 0.7;
        const tx = s.baseX * 0.55 + Math.sin(a) * 4.5 * s.mirrorSign;
        const tz = s.baseZ - 3.0 + Math.cos(a * 0.8) * 4.5;
        this.aimAt(s, tx, 0.4, tz, st);
        break;
      }
    }
  }

  private computeTrussDimmer(s: FixtureSpec, beat: number, show: ShowState, cue: CueFrame): number {
    const look = cue.look;
    const base = look.intensity;
    let d = 1.0;

    switch (look.dimmer) {
      case 'steady':
        d = 0.88;
        break;
      case 'kick_pump':
        d = 0.2 + 0.85 * cue.kick + 0.2 * cue.snare;
        break;
      case 'odd_even_beat': {
        const parity = (Math.floor(beat) + s.trussIndex) & 1;
        const mine = ((s.slotIndex & 1) === parity) ? 1.0 : 0.04;
        d = mine * (0.6 + 0.45 * cue.kick);
        break;
      }
      case 'truss_wave': {
        const wave = 0.5 + 0.5 * Math.sin(beat * Math.PI * 0.5 - s.trussIndex * 1.15);
        d = 0.06 + 1.0 * wave * wave;
        break;
      }
      case 'bar_chase': {
        const pos = ((beat * (cue.stepRate < 1 ? 0.5 : 2)) % 8);
        const dist = Math.min(Math.abs(pos - s.slotIndex), 8 - Math.abs(pos - s.slotIndex));
        d = 0.05 + 1.05 * Math.exp(-dist * dist * 0.45);
        break;
      }
      case 'snare_snap': {
        const isOuter = s.slotIndex <= 1 || s.slotIndex >= 6;
        d = isOuter ? (0.1 + 1.0 * cue.snare) : (0.2 + 0.85 * cue.kick);
        break;
      }
      case 'breathe_slow': {
        const br = 0.5 + 0.5 * Math.sin(beat * 0.25 + s.trussIndex * 0.9 + Math.abs(s.slotIndex - 3.5) * 0.5);
        d = 0.08 + 0.85 * br * br;
        break;
      }
      case 'half_sparse': {
        // Breakdown spaciousness: only half the heads on at once, drifting slowly
        const active = ((s.slotIndex + s.trussIndex) & 1) === 0;
        const br = 0.5 + 0.5 * Math.sin(beat * 0.2 + s.id * 0.7);
        d = active ? (0.45 + 0.55 * br) : 0.0;
        break;
      }
      case 'all_full':
        d = 0.75 + 0.35 * cue.kick + 0.25 * cue.accentPop;
        break;
    }

    // Build-up tension intensifies dimmer and adds rhythmic pulse on snare roll
    if (show.section === 'buildup') {
      const rollPulse = 0.3 + 0.8 * cue.snare;
      d = lerp(d, rollPulse * (0.7 + 0.5 * show.buildup), show.buildup * 0.7);
    }

    // In a drop the score opens and closes the rig. Two halves of it answer each other on the beat
    if (cue.dropBeats >= 0) {
      const mine = ((s.trussIndex + s.slotIndex) & 1) === cue.contrastFlip;
      d = cue.inDropImpact ? (mine || cue.dropBeat1Burst > 0.2 ? 1.1 : 0.03) : Math.max(d, 0.55);
    }

    // Loop roll shutter chop
    if (cue.loopRoll > 0.1) {
      const chop = ((show.time * 12) % 1) < 0.5 ? 1.1 : 0.15;
      d *= lerp(1.0, chop, cue.loopRoll);
    }

    return clamp01(base * d);
  }

  private computeFloorTarget(s: FixtureSpec, beat: number, show: ShowState, cue: CueFrame, st: FixtureState): void {
    const role = cue.look.floor;
    const isUpstage = s.slotIndex < 4; // behind/flanking DJ shoulders
    const phase = snapPhase(beat, cue.look.step) * cue.look.moveSpeed * TAU * 0.25;
    const amp = cue.look.moveAmp;

    // Keep floor beams shooting OUT OVER the DJ's shoulders into the club ceiling & crowd!
    if (role === 'shoulders_fan' || role === 'pulse_out') {
      const spreadX = (isUpstage ? s.baseX * 1.15 : s.baseX * 1.32) + Math.sin(phase + s.slotIndex * 0.7) * 3.8 * amp * s.mirrorSign;
      const heightY = (isUpstage ? 5.2 : 6.4) + Math.cos(phase * 0.8 + s.slotIndex) * 2.2 * amp;
      this.aimAt(s, spreadX, heightY, -22.0, st);
    } else if (role === 'cross_high') {
      // Dramatic X crossing right over the DJ's shoulders and out above the crowd (well above eye y=3.1)
      const crossX = -s.mirrorSign * (4.8 + Math.abs(s.baseX) * 0.55);
      const heightY = 5.8 + Math.sin(phase * 1.2 + s.slotIndex) * 2.0 * amp;
      this.aimAt(s, crossX, heightY, -20.0, st);
    } else {
      // wings_up: majestic angled pillars framing the DJ stage edges
      const driftX = s.baseX * 1.55 + Math.sin(phase * 0.5 + s.slotIndex) * 2.5 * amp;
      const heightY = 10.2 + Math.cos(phase * 0.4) * 1.4;
      this.aimAt(s, driftX, heightY, isUpstage ? -14.0 : -18.0, st);
    }

    // Build-up converges floor beams up toward the LED ring
    if (show.section === 'buildup') {
      const b = show.buildup;
      const tx = lerp(s.baseX * 1.3, 0, b * 0.75);
      const ty = lerp(7.5, VENUE.ring.y + 0.8, b);
      this.aimAt(s, tx, ty, VENUE.ring.z, st);
    }
  }

  private computeFloorDimmer(s: FixtureSpec, beat: number, cue: CueFrame): number {
    const role = cue.look.floor;
    if (role === 'off') return 0;
    const base = cue.look.intensity;
    if (role === 'pulse_out') {
      const pair = s.slotIndex & 3;
      return base * (pair === (Math.floor(beat * (cue.stepRate < 1 ? 0.5 : 2)) & 3) ? 1.15 : 0.12);
    }
    if (cue.inDropImpact) return base * ((s.slotIndex & 1) === cue.contrastFlip || cue.dropBeat1Burst > 0.2 ? 1.15 : 0.08);
    return base * (0.3 + 0.75 * cue.kick + 0.25 * cue.accentPop);
  }

  private computeBalconyTarget(s: FixtureSpec, beat: number, show: ShowState, cue: CueFrame, st: FixtureState): void {
    const role = cue.look.balcony;
    const phase = snapPhase(beat, cue.look.step) * cue.look.moveSpeed * TAU * 0.25;
    const amp = cue.look.moveAmp;

    if (role === 'flare_sweep') {
      // Sweeps near the DJ eye-line to create authentic cinema lens glares & crowd rim light!
      const sweepY = 3.2 + Math.sin(phase * 1.1 + s.slotIndex * 0.9) * 2.6 * amp;
      const sweepX = s.baseX * 0.35 + Math.cos(phase * 0.7 + s.slotIndex * 0.6) * 5.0 * s.mirrorSign;
      this.aimAt(s, sweepX, sweepY, 1.2, st);
    } else if (role === 'cross_stage') {
      const tx = -s.mirrorSign * (4.0 + Math.abs(s.baseX) * 0.45);
      const ty = 4.2 + Math.sin(phase * 1.3 + s.slotIndex) * 2.2 * amp;
      this.aimAt(s, tx, ty, 0.0, st);
    } else if (role === 'high_fan') {
      const tx = s.baseX * 0.85 + Math.sin(phase * 0.6 + s.slotIndex) * 3.5;
      const ty = 6.2 + Math.cos(phase * 0.5 + s.slotIndex) * 2.2;
      this.aimAt(s, tx, ty, -3.0, st);
    } else {
      // crowd_rim: skims across the crowd heads toward the stage edge -> dramatic silhouettes
      const tx = s.baseX * 0.6 + Math.sin(phase * 0.5 + s.slotIndex) * 3.0;
      this.aimAt(s, tx, 2.6, -5.0, st);
    }

    if (show.section === 'buildup') {
      const b = show.buildup;
      this.aimAt(s, lerp(s.baseX * 0.5, 0, b * 0.7), lerp(3.4, 7.6, b), lerp(-6, VENUE.ring.z, b), st);
    }
  }

  private computeBalconyDimmer(s: FixtureSpec, beat: number, show: ShowState, cue: CueFrame): number {
    const role = cue.look.balcony;
    if (role === 'off') return 0;
    const base = cue.look.intensity * 0.92;
    if (show.section === 'breakdown') return base * (0.3 + 0.5 * (0.5 + 0.5 * Math.sin(beat * 0.22 + s.slotIndex * 0.9)));
    // never all six at once: a pair at a time keeps the DJ's view open
    if (cue.dropBeats >= 0) {
      const pair = Math.min(s.slotIndex, 5 - s.slotIndex);
      return base * (cue.dropBeat1Burst > 0.2 || pair === Math.floor(cue.dropBeats) % 3 ? 1.1 : 0.05);
    }
    return base * (0.25 + 0.6 * cue.kick);
  }

  dispose(): void {
    this.baseMesh?.geometry.dispose();
    this.yokeMesh?.geometry.dispose();
    this.headMesh?.geometry.dispose();
    this.lensMesh?.geometry.dispose();
    this.beamMesh?.geometry.dispose();
    this.glareMesh?.geometry.dispose();
    (this.baseMesh?.material as THREE.Material | undefined)?.dispose();
    (this.lensMesh?.material as THREE.Material | undefined)?.dispose();
    this.beamMat?.dispose();
    this.glareMat?.dispose();
    this.group.removeFromParent();
  }
}

/** x positions 0..7 on each truss: tight beams sit at 0 2 5 7, wide spots at 1 3 4 6 */
function usesHead(mask: HeadMask, s: FixtureSpec): boolean {
  switch (mask) {
    case 'tight': return !s.isSpot;
    case 'spots': return s.isSpot && s.trussIndex < 3;
    case 'outer': return s.slotIndex <= 1 || s.slotIndex >= 6;
    case 'inner': return s.slotIndex >= 2 && s.slotIndex <= 5;
    case 'far': return s.trussIndex >= 2;
    default: return true;
  }
}

const COOL_WHITE = new THREE.Color(0.88, 0.94, 1.0);
const WARM_GOLD = new THREE.Color(1.0, 0.62, 0.20);
