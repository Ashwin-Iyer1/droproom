/**
 * KINETIC PIXEL LED RING, VERTICAL WALL LED TUBES, STROBE BARS & WARM-WHITE BLINDERS
 *
 * Components:
 *   1. Kinetic LED Ring over dance floor (VENUE.ring):
 *      - Structural circular ring frame + 6 dynamic suspension winch cables up to ceilingY
 *      - 96 individually addressable HDR LED pixel bars with beat-locked chases, spectrum arcs,
 *        spinning spirals, build-up descent + tilt, and drop upward snap + explosion!
 *   2. Vertical LED Tubes along both side walls:
 *      - 24 architectural 6.6m LED battens (12 left wall, 12 right wall), dark backing channel +
 *        custom GPU pixel-strip shader running beat-locked VU/spectrum, Z-wave, rain, rising fill & drop bars.
 *   3. Strobe Bars (22 bars: 16 on overhead trusses + 6 along stage front):
 *      - Visible aluminum linear housings + blazing multi-segment HDR flash faces + LAYER_CRISP glare bursts
 *      - Drives lighting.addStrobe() while obeying reduceFlashing & strobeIntensity.
 *   4. Warm-White Blinders (8 fixtures: 4 front truss facing crowd + 4 back balcony facing DJ):
 *      - 4-lite halogen Molefay housings + 32 warm incandescent lamp cells with authentic amber thermal decay
 *      - LAYER_CRISP warm golden blooms + warm stage/back wash contribution.
 */
import * as THREE from 'three';
import type { ShowState, StageContext } from '../core/types';
import { VENUE } from '../core/venue';
import { DR_DEPTH_PARS, LAYER_CRISP } from '../render/pipeline';
import type { CueFrame } from './cue';
import { clamp, clamp01, lerp, setTungstenColor, TAU } from './math';
import { sharedBeamField, sharedRing } from './shared';

const RING_PIXELS = 96;
const WINCH_COUNT = 6;
const TUBES_PER_SIDE = 12;
const TOTAL_TUBES = TUBES_PER_SIDE * 2;
const TOTAL_STROBES = 22; // 16 truss + 6 stage floor
const TOTAL_BLINDERS = 8; // 4 front truss + 4 back balcony
const CELLS_PER_BLINDER = 4;
const TOTAL_BLINDER_CELLS = TOTAL_BLINDERS * CELLS_PER_BLINDER;
const TOTAL_FLARES = TOTAL_STROBES + TOTAL_BLINDERS;

interface StrobeSpec {
  x: number;
  y: number;
  z: number;
  group: 'truss' | 'floor';
  trussIdx: number;
  slotIdx: number;
}

interface BlinderSpec {
  x: number;
  y: number;
  z: number;
  facing: 'crowd' | 'dj';
  slotIdx: number;
}

const HDR_INST_VERT = /* glsl */ `
attribute vec3 iColor;
varying vec3 vColor;
void main() {
  vColor = iColor;
  vec4 wp = modelMatrix * instanceMatrix * vec4(position, 1.0);
  gl_Position = projectionMatrix * viewMatrix * wp;
}
`;

const HDR_INST_FRAG = /* glsl */ `
precision highp float;
varying vec3 vColor;
void main() {
  gl_FragColor = vec4(vColor, 1.0);
}
`;

const TUBE_VERT = /* glsl */ `
attribute vec4 iTubeMeta; // x = side (-1/+1), y = zFrac (0..1), z = slotIndex, w = phaseSeed
varying vec2 vUv;
varying vec4 vMeta;
void main() {
  vUv = uv;
  vMeta = iTubeMeta;
  vec4 wp = modelMatrix * instanceMatrix * vec4(position, 1.0);
  gl_Position = projectionMatrix * viewMatrix * wp;
}
`;

const TUBE_FRAG = /* glsl */ `
precision highp float;
uniform float uTime;
uniform float uBeat;
uniform float uKick;
uniform float uSnare;
uniform float uBass;
uniform float uMid;
uniform float uHigh;
uniform float uBuildup;
uniform float uMaster;
uniform float uBassCut;
uniform float uMode;      // 0 off, 1 slow_glow, 2 vu_meters, 3 z_wave, 4 rain_chase, 5 rising_fill, 6 drop_bars
uniform float uDropBurst;
uniform vec3 uColA;
uniform vec3 uColB;
uniform vec3 uColC;

varying vec2 vUv;
varying vec4 vMeta;

void main() {
  if (uMode < 0.5 || uMaster <= 0.005) {
    gl_FragColor = vec4(0.012, 0.013, 0.016, 1.0);
    return;
  }

  // 32 discrete architectural LED pixel cells along each 6.6m vertical tube
  float segs = 32.0;
  float y = vUv.y;
  float cellId = floor(y * segs);
  float cellFrac = fract(y * segs);
  float gap = smoothstep(0.04, 0.14, cellFrac) * smoothstep(0.96, 0.86, cellFrac);
  float yn = (cellId + 0.5) / segs;

  float side = vMeta.x;
  float zf = vMeta.y;
  float idx = vMeta.z;

  // Bass cut pulls bottom pixels dark, leaving upper LED tips sparkling
  float bassCutMask = mix(1.0, smoothstep(0.38, 0.72, yn), uBassCut);

  vec3 col = side < 0.0 ? uColA : uColB;
  float lum = 0.0;

  if (uMode < 1.5) {
    // slow_glow: tender breathing architectural bars for breakdowns/intros
    float wave = 0.5 + 0.5 * sin(uBeat * 0.25 + zf * 4.2 + yn * 2.4);
    float band = exp(-pow((yn - (0.5 + 0.22 * sin(uBeat * 0.18 + idx))) * 3.2, 2.0));
    lum = (0.14 + 0.55 * band * wave) * 2.2;
    col = mix(uColA, uColB, yn);
  } else if (uMode < 2.5) {
    // vu_meters: beat-locked rising audio equalizer columns along the walls!
    float bandLvl = zf < 0.35 ? uBass : zf < 0.7 ? uMid : uHigh;
    float h = clamp(0.18 + bandLvl * 0.72 + uKick * 0.22 * (1.0 - zf) + 0.10 * sin(uBeat * 3.14159 + idx * 0.9), 0.08, 1.0);
    float fill = step(yn, h);
    float peak = exp(-abs(yn - h) * 28.0);
    col = mix(side < 0.0 ? uColA : uColB, uColC, smoothstep(0.55, 0.95, yn));
    lum = (fill * (1.2 + 1.6 * uKick) + peak * 3.6);
  } else if (uMode < 3.5) {
    // z_wave: fast glowing wave racing front-to-back down the room on the beat
    float w = fract(zf * 1.5 - uBeat * 0.5);
    float pulse = exp(-w * 5.2);
    float vPulse = 0.45 + 0.55 * sin(yn * 9.42 - uBeat * 3.14159 + zf * 3.0);
    col = mix(uColA, uColC, pulse);
    lum = (0.25 + 2.8 * pulse) * max(vPulse, 0.25);
  } else if (uMode < 4.5) {
    // rain_chase: vertical pixel drops falling down the wall tubes
    float speed = 0.75 + 0.35 * fract(sin(idx * 17.3) * 43758.5);
    float dropPos = fract(1.0 - (uBeat * 0.5 * speed + vMeta.w));
    float d = yn - dropPos;
    if (d < 0.0) d += 1.0;
    float tail = exp(-d * 7.5);
    col = mix(uColB, uColC, tail);
    lum = 0.18 + 3.4 * tail;
  } else if (uMode < 5.5) {
    // rising_fill: build-up tension filling upward & accelerating flash!
    float fillH = clamp(0.12 + uBuildup * 0.88, 0.1, 1.0);
    float inside = smoothstep(fillH + 0.04, fillH - 0.04, yn);
    float tip = exp(-abs(yn - fillH) * 24.0);
    float strobeTick = 0.55 + 0.45 * uSnare;
    col = mix(uColA, vec3(0.92, 0.97, 1.0), uBuildup * 0.75 + tip * 0.5);
    lum = (inside * (1.1 + 1.8 * uBuildup) * strobeTick + tip * 4.5);
  } else {
    // drop_bars: violent beat-locked multi-segment chases & mirrored blasts!
    float band = fract(yn * 2.0 - uBeat * 1.0 + zf * 1.5);
    float bar = smoothstep(0.38, 0.05, band);
    float alt = mod(floor(uBeat * 2.0) + floor(idx), 2.0);
    col = alt < 0.5 ? uColA : (side < 0.0 ? uColB : uColC);
    lum = (0.35 + 3.6 * bar) * (0.75 + 0.65 * uKick + 0.55 * uSnare);
  }

  // Beat-1 drop whiteout surge
  if (uDropBurst > 0.05) {
    col = mix(col, vec3(1.0), uDropBurst * 0.75);
    lum = max(lum, uDropBurst * 5.2);
  }

  vec3 rgb = col * (lum * gap * bassCutMask * uMaster) + vec3(0.015, 0.017, 0.022);
  gl_FragColor = vec4(rgb, 1.0);
}
`;

const FLARE_VERT = /* glsl */ `
attribute vec4 iPosSize;   // xyz = pos, w = size
attribute vec4 iColorKind; // rgb = HDR color, w = 0 strobe streak, 1 warm blinder bloom

varying vec2 vUv;
varying vec3 vColor;
varying float vKind;
varying float vViewDist;

void main() {
  vUv = position.xy * 0.5 + 0.5;
  vColor = iColorKind.rgb;
  vKind = iColorKind.w;
  float sz = iPosSize.w;
  if (sz <= 0.001) {
    gl_Position = vec4(0.0, 0.0, 2.0, 1.0);
    vViewDist = 1.0;
    return;
  }
  vec4 mvPos = viewMatrix * vec4(iPosSize.xyz, 1.0);
  vViewDist = -mvPos.z;
  float sx = sz * (vKind < 0.5 ? 2.4 : 1.75);
  float sy = sz * (vKind < 0.5 ? 0.95 : 1.35);
  mvPos.xy += position.xy * vec2(sx, sy);
  gl_Position = projectionMatrix * mvPos;
}
`;

const FLARE_FRAG = /* glsl */ `
precision highp float;
${DR_DEPTH_PARS}

varying vec2 vUv;
varying vec3 vColor;
varying float vKind;
varying float vViewDist;

void main() {
  vec2 p = vUv * 2.0 - 1.0;
  // the glow has to reach zero before the quad ends, and a lamp right next to the lens must not fill the picture
  float window = clamp(1.0 - p.x * p.x, 0.0, 1.0) * clamp(1.0 - p.y * p.y, 0.0, 1.0);
  float occ = drSoftFade(vViewDist, 0.45) * window * smoothstep(3.5, 9.0, vViewDist);
  float val = 0.0;
  if (vKind < 0.5) {
    // Crisp horizontal xenon/LED strobe flare bar
    float core = exp(-p.y * p.y * 28.0) * exp(-p.x * p.x * 4.5);
    float streak = exp(-abs(p.y) * 14.0) * exp(-abs(p.x) * 2.2) * 0.65;
    float halo = exp(-dot(p, p) * 3.8) * 0.25;
    val = (core + streak + halo) * occ;
  } else {
    // Warm tungsten blinder sun-bloom + soft golden glare rays
    float r = length(p);
    float core = exp(-r * r * 14.0);
    float glow = exp(-r * 2.8) * 0.55;
    float streak = exp(-abs(p.y) * 10.0) * exp(-abs(p.x) * 2.5) * 0.45;
    val = (core * 1.2 + glow + streak) * occ;
  }
  if (val < 0.002) discard;
  vec3 rgb = mix(vColor, vec3(1.0), clamp(val * 0.28, 0.0, 0.6)) * val;
  gl_FragColor = vec4(rgb, 1.0);
}
`;

const TUBE_MODES: Record<CueFrame['look']['tubes'], number> = {
  off: 0,
  slow_glow: 1,
  vu_meters: 2,
  z_wave: 3,
  rain_chase: 4,
  rising_fill: 5,
  drop_bars: 6,
};

export class PixelsAndStrobes {
  private readonly group = new THREE.Group();

  // Kinetic LED ring
  private readonly ringGroup = new THREE.Group();
  private ringFrame!: THREE.Mesh;
  private ringPixelMesh!: THREE.InstancedMesh;
  private aRingPixCol!: THREE.InstancedBufferAttribute;
  private winchMesh!: THREE.InstancedMesh;
  private ringY: number = VENUE.ring.y;
  private ringPitch = 0;
  private ringRoll = 0;
  private ringSpin = 0;

  // Vertical side-wall LED tubes
  private tubeBackMesh!: THREE.InstancedMesh;
  private tubeGlowMesh!: THREE.InstancedMesh;
  private tubeMat!: THREE.ShaderMaterial;

  // Strobe bars
  private readonly strobes: StrobeSpec[] = [];
  private strobeHousingMesh!: THREE.InstancedMesh;
  private strobeFaceMesh!: THREE.InstancedMesh;
  private aStrobeCol!: THREE.InstancedBufferAttribute;

  // Warm-white blinders
  private readonly blinders: BlinderSpec[] = [];
  private blinderHousingMesh!: THREE.InstancedMesh;
  private blinderCellMesh!: THREE.InstancedMesh;
  private aBlinderCol!: THREE.InstancedBufferAttribute;
  private blinderHeat = 0;

  // Shared flare layer for strobes & blinders (1 draw call on LAYER_CRISP)
  private flareMesh!: THREE.Mesh;
  private flareMat!: THREE.ShaderMaterial;
  private aFlarePos!: THREE.InstancedBufferAttribute;
  private aFlareCol!: THREE.InstancedBufferAttribute;

  private lastTime = -1;

  // Pre-allocated scratch helpers (zero per-frame allocations)
  private readonly tmpMat = new THREE.Matrix4();
  private readonly tmpMat2 = new THREE.Matrix4();
  private readonly tmpVec = new THREE.Vector3();
  private readonly tmpVec2 = new THREE.Vector3();
  private readonly tmpQuat = new THREE.Quaternion();
  private readonly tmpScale = new THREE.Vector3(1, 1, 1);
  private readonly tmpCol = new THREE.Color();
  private readonly tmpCol2 = new THREE.Color();
  private readonly tmpWarm = new THREE.Color();
  private readonly upY = new THREE.Vector3(0, 1, 0);

  constructor() {
    // 16 truss strobes (4 per truss) + 6 stage-front floor strobes = 22
    const trussStrobeXs = [-10.5, -3.5, 3.5, 10.5];
    for (let ti = 0; ti < VENUE.trussZ.length; ti++) {
      for (let si = 0; si < trussStrobeXs.length; si++) {
        this.strobes.push({
          x: trussStrobeXs[si],
          y: VENUE.trussY - 0.14,
          z: VENUE.trussZ[ti] + 0.25,
          group: 'truss',
          trussIdx: ti,
          slotIdx: si,
        });
      }
    }
    const floorStrobeXs = [-8.0, -5.4, -3.1, 3.1, 5.4, 8.0];
    for (let si = 0; si < floorStrobeXs.length; si++) {
      this.strobes.push({
        x: floorStrobeXs[si],
        y: VENUE.stageY + 0.05,
        z: VENUE.stageFrontZ + 0.14,
        group: 'floor',
        trussIdx: -1,
        slotIdx: si,
      });
    }

    // 4 front-truss blinders facing crowd + 4 back-balcony blinders facing DJ = 8
    const frontBlinderXs = [-9.2, -3.2, 3.2, 9.2];
    for (let i = 0; i < 4; i++) {
      this.blinders.push({
        x: frontBlinderXs[i],
        y: VENUE.trussY - 0.32,
        z: VENUE.trussZ[0] - 0.25,
        facing: 'crowd',
        slotIdx: i,
      });
    }
    const backBlinderXs = [-10.0, -3.4, 3.4, 10.0];
    for (let i = 0; i < 4; i++) {
      this.blinders.push({
        x: backBlinderXs[i],
        y: VENUE.balconyY + 2.8,
        z: VENUE.backBalcony.frontZ + 0.15,
        facing: 'dj',
        slotIdx: i,
      });
    }
  }

  init(ctx: StageContext): void {
    const darkMetal = ctx.lighting.patch(new THREE.MeshStandardMaterial({
      color: 0x16181e,
      roughness: 0.42,
      metalness: 0.80,
    }), { gain: 1.0 });

    const hdrInstMat = new THREE.ShaderMaterial({
      vertexShader: HDR_INST_VERT,
      fragmentShader: HDR_INST_FRAG,
    });

    // ─── 1. Kinetic LED Ring ───
    const r = VENUE.ring.r;
    const frameGeom = new THREE.TorusGeometry(r, 0.14, 10, 64);
    frameGeom.rotateX(Math.PI / 2);
    this.ringFrame = new THREE.Mesh(frameGeom, darkMetal);
    this.ringFrame.layers.set(0);
    this.ringGroup.add(this.ringFrame);

    // 96 individually addressable HDR LED pixel tiles ringing the bottom/inner/outer rim
    const pixGeom = new THREE.BoxGeometry(0.32, 0.13, 0.24);
    this.aRingPixCol = new THREE.InstancedBufferAttribute(new Float32Array(RING_PIXELS * 3), 3).setUsage(THREE.DynamicDrawUsage);
    pixGeom.setAttribute('iColor', this.aRingPixCol);
    this.ringPixelMesh = new THREE.InstancedMesh(pixGeom, hdrInstMat, RING_PIXELS);
    for (let i = 0; i < RING_PIXELS; i++) {
      const a = (i / RING_PIXELS) * TAU;
      this.tmpMat.makeRotationY(-a);
      this.tmpMat2.makeTranslation(Math.cos(a) * r, -0.06, Math.sin(a) * r);
      this.tmpMat2.multiply(this.tmpMat);
      this.ringPixelMesh.setMatrixAt(i, this.tmpMat2);
    }
    this.ringPixelMesh.instanceMatrix.needsUpdate = true;
    this.ringPixelMesh.frustumCulled = false;
    this.ringPixelMesh.layers.set(0);
    this.ringGroup.add(this.ringPixelMesh);
    this.ringGroup.position.set(VENUE.ring.x, VENUE.ring.y, VENUE.ring.z);
    this.group.add(this.ringGroup);

    // 6 Kinetic winch cables from ceilingY down to ring anchor points
    const cableGeom = new THREE.CylinderGeometry(0.018, 0.018, 1.0, 6);
    this.winchMesh = new THREE.InstancedMesh(cableGeom, darkMetal, WINCH_COUNT);
    this.winchMesh.frustumCulled = false;
    this.winchMesh.layers.set(0);
    this.group.add(this.winchMesh);

    // ─── 2. Vertical Side-Wall LED Tubes (24 tubes: 12 left, 12 right) ───
    const tubeHeight = 6.6;
    const backGeom = new THREE.BoxGeometry(0.14, tubeHeight + 0.1, 0.16);
    this.tubeBackMesh = new THREE.InstancedMesh(backGeom, darkMetal, TOTAL_TUBES);

    const glowGeom = new THREE.CylinderGeometry(0.055, 0.055, tubeHeight, 8, 1, false);
    const tubeMeta = new Float32Array(TOTAL_TUBES * 4);
    this.tubeMat = new THREE.ShaderMaterial({
      vertexShader: TUBE_VERT,
      fragmentShader: TUBE_FRAG,
      uniforms: {
        uTime: { value: 0 },
        uBeat: { value: 0 },
        uKick: { value: 0 },
        uSnare: { value: 0 },
        uBass: { value: 0 },
        uMid: { value: 0 },
        uHigh: { value: 0 },
        uBuildup: { value: 0 },
        uMaster: { value: 1 },
        uBassCut: { value: 0 },
        uMode: { value: 2 },
        uDropBurst: { value: 0 },
        uColA: { value: new THREE.Color(1, 1, 1) },
        uColB: { value: new THREE.Color(1, 1, 1) },
        uColC: { value: new THREE.Color(1, 1, 1) },
      },
    });
    glowGeom.setAttribute('iTubeMeta', new THREE.InstancedBufferAttribute(tubeMeta, 4));
    this.tubeGlowMesh = new THREE.InstancedMesh(glowGeom, this.tubeMat, TOTAL_TUBES);

    for (let sideIdx = 0; sideIdx < 2; sideIdx++) {
      const side = sideIdx === 0 ? -1 : 1;
      const wallX = side * (VENUE.roomHalfW - 0.55);
      for (let k = 0; k < TUBES_PER_SIDE; k++) {
        const idx = sideIdx * TUBES_PER_SIDE + k;
        const zf = k / (TUBES_PER_SIDE - 1);
        const z = lerp(-4.5, -35.5, zf);
        const y = 5.35; // spans y = 2.05 to 8.65 across floor & side balcony

        this.tmpMat.makeTranslation(wallX + side * 0.08, y, z);
        this.tubeBackMesh.setMatrixAt(idx, this.tmpMat);

        this.tmpMat.makeTranslation(wallX - side * 0.03, y, z);
        this.tubeGlowMesh.setMatrixAt(idx, this.tmpMat);

        const m4 = idx * 4;
        tubeMeta[m4] = side;
        tubeMeta[m4 + 1] = zf;
        tubeMeta[m4 + 2] = k;
        tubeMeta[m4 + 3] = ((k * 0.37 + sideIdx * 0.5) % 1);
      }
    }
    this.tubeBackMesh.instanceMatrix.needsUpdate = true;
    this.tubeGlowMesh.instanceMatrix.needsUpdate = true;
    this.tubeBackMesh.frustumCulled = false;
    this.tubeGlowMesh.frustumCulled = false;
    this.tubeBackMesh.layers.set(0);
    this.tubeGlowMesh.layers.set(0);
    this.group.add(this.tubeBackMesh, this.tubeGlowMesh);

    // ─── 3. Strobe Bars (22 bars: 16 truss + 6 sleek low-profile floor bars) ───
    const strobeBox = new THREE.BoxGeometry(0.84, 0.09, 0.12);
    this.strobeHousingMesh = new THREE.InstancedMesh(strobeBox, darkMetal, TOTAL_STROBES);
    const strobeFace = new THREE.BoxGeometry(0.76, 0.06, 0.03);
    this.aStrobeCol = new THREE.InstancedBufferAttribute(new Float32Array(TOTAL_STROBES * 3), 3).setUsage(THREE.DynamicDrawUsage);
    strobeFace.setAttribute('iColor', this.aStrobeCol);
    this.strobeFaceMesh = new THREE.InstancedMesh(strobeFace, hdrInstMat, TOTAL_STROBES);

    for (let i = 0; i < TOTAL_STROBES; i++) {
      const s = this.strobes[i];
      const tiltX = s.group === 'floor' ? -0.45 : 0.38;
      this.tmpMat.makeTranslation(s.x, s.y, s.z);
      this.tmpMat2.makeRotationX(tiltX);
      this.tmpMat.multiply(this.tmpMat2);
      this.strobeHousingMesh.setMatrixAt(i, this.tmpMat);

      // Emissive flash panel sits slightly proud of the front/bottom face
      this.tmpMat2.makeTranslation(0, 0, s.group === 'floor' ? -0.075 : 0.075);
      this.tmpMat.multiply(this.tmpMat2);
      this.strobeFaceMesh.setMatrixAt(i, this.tmpMat);
    }
    this.strobeHousingMesh.instanceMatrix.needsUpdate = true;
    this.strobeFaceMesh.instanceMatrix.needsUpdate = true;
    this.strobeHousingMesh.frustumCulled = false;
    this.strobeFaceMesh.frustumCulled = false;
    this.strobeHousingMesh.layers.set(0);
    this.strobeFaceMesh.layers.set(0);
    this.group.add(this.strobeHousingMesh, this.strobeFaceMesh);

    // ─── 4. Warm-White Blinders (8 Molefay 4-lite pods = 32 tungsten cells) ───
    const blinderBox = new THREE.BoxGeometry(0.95, 0.44, 0.20);
    this.blinderHousingMesh = new THREE.InstancedMesh(blinderBox, darkMetal, TOTAL_BLINDERS);

    const cellGeom = new THREE.CircleGeometry(0.11, 14);
    this.aBlinderCol = new THREE.InstancedBufferAttribute(new Float32Array(TOTAL_BLINDER_CELLS * 3), 3).setUsage(THREE.DynamicDrawUsage);
    cellGeom.setAttribute('iColor', this.aBlinderCol);
    const cellMat = new THREE.ShaderMaterial({
      vertexShader: HDR_INST_VERT,
      fragmentShader: HDR_INST_FRAG,
      side: THREE.DoubleSide,
    });
    this.blinderCellMesh = new THREE.InstancedMesh(cellGeom, cellMat, TOTAL_BLINDER_CELLS);

    const cellOffsets = [-0.33, -0.11, 0.11, 0.33];
    for (let i = 0; i < TOTAL_BLINDERS; i++) {
      const b = this.blinders[i];
      const yaw = b.facing === 'crowd' ? Math.PI : 0; // CircleGeometry faces +Z; back blinders face +Z (DJ)
      const pitch = b.facing === 'crowd' ? 0.34 : 0.18;
      this.tmpMat.makeTranslation(b.x, b.y, b.z);
      this.tmpMat2.makeRotationY(yaw);
      this.tmpMat.multiply(this.tmpMat2);
      this.tmpMat2.makeRotationX(pitch);
      this.tmpMat.multiply(this.tmpMat2);
      this.blinderHousingMesh.setMatrixAt(i, this.tmpMat);

      for (let c = 0; c < CELLS_PER_BLINDER; c++) {
        this.tmpMat2.copy(this.tmpMat);
        const offset = this.tmpVec.set(cellOffsets[c], 0, 0.11);
        this.tmpMat2.multiply(new THREE.Matrix4().makeTranslation(offset.x, offset.y, offset.z));
        this.blinderCellMesh.setMatrixAt(i * CELLS_PER_BLINDER + c, this.tmpMat2);
      }
    }
    this.blinderHousingMesh.instanceMatrix.needsUpdate = true;
    this.blinderCellMesh.instanceMatrix.needsUpdate = true;
    this.blinderHousingMesh.frustumCulled = false;
    this.blinderCellMesh.frustumCulled = false;
    this.blinderHousingMesh.layers.set(0);
    this.blinderCellMesh.layers.set(0);
    this.group.add(this.blinderHousingMesh, this.blinderCellMesh);

    // ─── 5. Shared Strobe + Blinder Flares (LAYER_CRISP, 1 draw call) ───
    const quad = new THREE.PlaneGeometry(2, 2);
    const flareGeom = new THREE.InstancedBufferGeometry();
    flareGeom.index = quad.index;
    flareGeom.attributes.position = quad.attributes.position;
    flareGeom.instanceCount = TOTAL_FLARES;
    flareGeom.boundingSphere = new THREE.Sphere(new THREE.Vector3(0, 6, -18), 65);

    this.aFlarePos = new THREE.InstancedBufferAttribute(new Float32Array(TOTAL_FLARES * 4), 4).setUsage(THREE.DynamicDrawUsage);
    this.aFlareCol = new THREE.InstancedBufferAttribute(new Float32Array(TOTAL_FLARES * 4), 4).setUsage(THREE.DynamicDrawUsage);
    flareGeom.setAttribute('iPosSize', this.aFlarePos);
    flareGeom.setAttribute('iColorKind', this.aFlareCol);

    this.flareMat = new THREE.ShaderMaterial({
      vertexShader: FLARE_VERT,
      fragmentShader: FLARE_FRAG,
      uniforms: { ...ctx.depth },
      transparent: true,
      depthTest: false,
      depthWrite: false,
      blending: THREE.CustomBlending,
      blendEquation: THREE.AddEquation,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.OneFactor,
    });
    this.flareMesh = new THREE.Mesh(flareGeom, this.flareMat);
    this.flareMesh.frustumCulled = false;
    this.flareMesh.renderOrder = 26;
    this.flareMesh.layers.set(LAYER_CRISP);
    this.group.add(this.flareMesh);

    ctx.scene.add(this.group);
  }

  update(show: ShowState, cue: CueFrame, ctx: StageContext): void {
    const jumped = this.lastTime >= 0 && (show.time < this.lastTime - 0.01 || show.time - this.lastTime > 0.5);
    const firstFrame = this.lastTime < 0;
    this.lastTime = show.time;

    const dt = clamp(show.dt, 1 / 240, 0.08);
    const beat = show.beatConfidence >= 0.3 ? show.beat : show.time * 2.0;

    this.updateKineticRing(show, cue, ctx, beat, dt, firstFrame || jumped);
    this.updateWallTubes(show, cue, ctx, beat);
    this.updateStrobesAndBlinders(show, cue, ctx, beat, dt, firstFrame || jumped);
  }

  private updateKineticRing(show: ShowState, cue: CueFrame, ctx: StageContext, beat: number, dt: number, snap: boolean): void {
    const mode = cue.look.ring;
    const isDrop = show.section === 'drop';
    const isBuildup = show.section === 'buildup';
    const isBreakdown = show.section === 'breakdown';

    // ─── Kinetic Height, Tilt & Spin ───
    let targetY: number = VENUE.ring.y;
    let targetPitch = 0;
    let targetRoll = 0;
    let spinSpeed = 0.25;

    if (show.section === 'silence') {
      targetY = VENUE.ring.y + 0.8;
      spinSpeed = 0;
    } else if (isBuildup) {
      // Dramatically descends over the dance floor during build-ups, tilting & spinning faster!
      targetY = lerp(VENUE.ring.y, 6.25, Math.pow(show.buildup, 0.85));
      targetPitch = Math.sin(beat * Math.PI * 0.25) * 0.14 * (1 - show.buildup * 0.6);
      targetRoll = Math.cos(beat * Math.PI * 0.25) * 0.12 * (1 - show.buildup * 0.6);
      spinSpeed = lerp(0.5, 3.2, show.buildup);
    } else if (isDrop) {
      // Snaps upward & tilts energetically on drops, bouncing slightly on kicks!
      targetY = VENUE.ring.y + 0.55 + cue.dropBeat1Burst * 0.65 - cue.kick * 0.16;
      targetPitch = Math.sin(beat * Math.PI * 0.25) * 0.22;
      targetRoll = Math.cos(beat * Math.PI * 0.1875) * 0.20;
      spinSpeed = cue.inDropImpact ? 2.4 : 1.35;
    } else if (isBreakdown) {
      targetY = VENUE.ring.y - 0.55 + Math.sin(beat * 0.15) * 0.35;
      targetPitch = Math.sin(beat * 0.12) * 0.11;
      targetRoll = Math.cos(beat * 0.1) * 0.09;
      spinSpeed = 0.18;
    } else {
      // groove / intro / outro
      targetY = VENUE.ring.y + Math.sin(beat * 0.25) * 0.42 + cue.bassCut * 0.85;
      targetPitch = Math.sin(beat * 0.25) * 0.16;
      targetRoll = Math.cos(beat * 0.20) * 0.14;
      spinSpeed = 0.65;
    }

    if (cue.backspinSpin > 0.05) spinSpeed += cue.backspinSpin * 8.0;
    if (Math.abs(cue.scratchRate) > 0.05) spinSpeed = cue.scratchRate * 3.5;

    const kMove = snap ? 1 : (1 - Math.exp(-dt * (isDrop ? 7.5 : 3.2)));
    this.ringY = lerp(this.ringY, targetY, kMove);
    this.ringPitch = lerp(this.ringPitch, targetPitch, kMove);
    this.ringRoll = lerp(this.ringRoll, targetRoll, kMove);
    this.ringSpin = snap ? beat * 0.35 : (this.ringSpin + spinSpeed * dt * cue.hesitation);

    this.ringGroup.position.set(VENUE.ring.x, this.ringY, VENUE.ring.z);
    this.ringGroup.rotation.set(this.ringPitch, this.ringSpin, this.ringRoll);
    this.ringGroup.updateMatrixWorld(true);
    sharedRing.matrix.copy(this.ringGroup.matrixWorld);

    // Update 6 winch cables connecting ceiling to moving ring rim
    const r = VENUE.ring.r;
    for (let i = 0; i < WINCH_COUNT; i++) {
      const a = (i / WINCH_COUNT) * TAU;
      this.tmpVec.set(Math.cos(a) * r, 0.12, Math.sin(a) * r).applyMatrix4(this.ringGroup.matrixWorld);
      // Anchor straight above rest position on ceiling
      this.tmpVec2.set(VENUE.ring.x + Math.cos(a) * r, VENUE.ceilingY, VENUE.ring.z + Math.sin(a) * r);
      const dx = this.tmpVec2.x - this.tmpVec.x;
      const dy = this.tmpVec2.y - this.tmpVec.y;
      const dz = this.tmpVec2.z - this.tmpVec.z;
      const len = Math.max(Math.sqrt(dx * dx + dy * dy + dz * dz), 0.1);
      this.tmpQuat.setFromUnitVectors(this.upY, this.tmpVec2.sub(this.tmpVec).multiplyScalar(1 / len));
      this.tmpVec.addScaledVector(this.tmpVec2, len * 0.5);
      this.tmpScale.set(1, len, 1);
      this.tmpMat.compose(this.tmpVec, this.tmpQuat, this.tmpScale);
      this.winchMesh.setMatrixAt(i, this.tmpMat);
    }
    this.winchMesh.instanceMatrix.needsUpdate = true;

    // ─── 96 Individually Addressable HDR Pixels ───
    const pixArr = this.aRingPixCol.array as Float32Array;
    const master = cue.master * cue.pixels * (mode === 'off' ? 0 : 1);
    const halves = cue.stepRate < 1 ? 0.5 : 2;
    let avgR = 0, avgG = 0, avgB = 0;

    for (let i = 0; i < RING_PIXELS; i++) {
      const frac = i / RING_PIXELS;
      let lum = 0;
      const col = this.tmpCol.copy(cue.colA);

      if (master > 0.01) {
        if (cue.dropBeat1Burst > 0.15) {
          // Explosive outward radial white + palette surge on beat 1 of drop!
          col.copy(cue.colC).lerp(WHITE, cue.dropBeat1Burst * 0.85);
          lum = 6.5 * cue.dropBeat1Burst + 2.5;
        } else {
          switch (mode) {
            case 'breathe': {
              const w = 0.5 + 0.5 * Math.sin(frac * TAU * 2.0 + beat * 0.35);
              col.copy(cue.colA).lerp(cue.colB, w);
              lum = (0.45 + 1.45 * w * w) * (0.7 + 0.3 * Math.sin(beat * 0.25));
              break;
            }
            case 'spin_chase': {
              // 4 glowing comet tails racing cleanly around the ring on the beat
              const pos = ((frac * 4.0 - beat * 0.5) % 1 + 1) % 1;
              const comet = Math.exp(-pos * 6.5);
              col.copy(i % 24 < 12 ? cue.colA : cue.colB).lerp(cue.colC, comet * 0.7);
              lum = 0.22 + (2.6 + 1.4 * cue.kick) * comet;
              break;
            }
            case 'vu_bars': {
              // Spectrum-reactive pixel ring: 64 FFT bands mirrored around the circle
              const sym = Math.abs(frac * 2.0 - 1.0);
              const bin = Math.min(63, Math.floor(sym * 63));
              const spec = show.spectrum[bin];
              col.copy(cue.colA).lerp(cue.colC, sym);
              lum = 0.2 + spec * (3.2 + 1.2 * cue.kick);
              break;
            }
            case 'descend_pulse': {
              // Build-up: tightening accelerating spiral + snare-roll flashes whitening toward drop
              const heads = show.buildup < 0.5 ? 4 : 8;
              const pos = ((frac * heads - beat * (1.0 + show.buildup * 2.0)) % 1 + 1) % 1;
              const arc = Math.exp(-pos * 5.0);
              col.copy(cue.colA).lerp(WHITE, show.buildup * 0.85);
              lum = (0.35 + 3.8 * arc) * (0.65 + 0.65 * cue.snare + 0.5 * show.buildup);
              break;
            }
            case 'drop_explode': {
              // Violent high-energy 8-head chase + alternating kick/snare flashes
              const pos = ((frac * 8.0 + beat * 1.5) % 1 + 1) % 1;
              const blade = pos < 0.22 ? 1.0 : Math.exp(-(pos - 0.22) * 8.0);
              const segCol = (Math.floor(frac * 8.0) + Math.floor(beat)) % 3;
              col.copy(segCol === 0 ? cue.colA : segCol === 1 ? cue.colB : cue.colC);
              if (cue.inDropImpact && cue.contrastFlip === 1 && (i & 3) === 0) col.lerp(WHITE, 0.8);
              lum = (0.35 + 4.4 * blade) * (0.75 + 0.55 * cue.kick + 0.4 * cue.accentPop);
              break;
            }
            case 'split_strobe': {
              // Half-ring alternating battle on every beat + sharp spectrum glints
              const half = frac < 0.5 ? 0 : 1;
              const active = (half === (Math.floor(beat * halves) & 1)) ? 1.0 : 0.05;
              col.copy(half === 0 ? cue.colA : cue.colB);
              if (cue.snare > 0.5 && (i % 6 === 0)) { col.copy(WHITE); lum = 5.0; }
              else lum = active * (2.6 + 1.8 * cue.kick);
              break;
            }
            default:
              lum = 0;
              break;
          }
        }
      }

      const finalLum = lum * master * cue.hesitation;
      const p3 = i * 3;
      const rVal = col.r * finalLum + 0.01;
      const gVal = col.g * finalLum + 0.01;
      const bVal = col.b * finalLum + 0.014;
      pixArr[p3] = rVal;
      pixArr[p3 + 1] = gVal;
      pixArr[p3 + 2] = bVal;
      avgR += rVal;
      avgG += gVal;
      avgB += bVal;
    }

    this.aRingPixCol.needsUpdate = true;

    // Ring casts real overhead light onto the crowd & haze directly below!
    const invN = 1 / RING_PIXELS;
    this.tmpCol2.setRGB(avgR * invN, avgG * invN, avgB * invN);
    ctx.lighting.addWash('top', this.tmpCol2, 0.085);
    ctx.lighting.addHaze(this.tmpCol2, 0.0025);
  }

  private updateWallTubes(show: ShowState, cue: CueFrame, ctx: StageContext, beat: number): void {
    const u = this.tubeMat.uniforms;
    u.uTime.value = show.time;
    u.uBeat.value = beat;
    u.uKick.value = cue.kick;
    u.uSnare.value = cue.snare;
    u.uBass.value = show.bass;
    u.uMid.value = show.mid;
    u.uHigh.value = show.high;
    u.uBuildup.value = show.buildup;
    u.uMaster.value = cue.master * cue.hesitation * cue.pixels;
    u.uBassCut.value = cue.bassCut;
    u.uMode.value = show.section === 'silence' ? 0 : TUBE_MODES[cue.look.tubes];
    u.uDropBurst.value = cue.dropBeat1Burst;
    (u.uColA.value as THREE.Color).copy(cue.colA);
    (u.uColB.value as THREE.Color).copy(cue.colB);
    (u.uColC.value as THREE.Color).copy(cue.colC);

    // Side wall LED tubes bathe the left and right crowd flanks in saturated side-wash!
    if (cue.master > 0.01 && cue.look.tubes !== 'off' && show.section !== 'silence') {
      // left and right answer each other, so the light seems to cross the crowd
      const flip = cue.contrastFlip === 1;
      const sideGain = (0.04 + 0.3 * cue.snare + 0.2 * cue.kick) * cue.pixels * (1 - cue.bassCut * 0.6) * cue.master;
      ctx.lighting.addWash('left', cue.colA, sideGain * (flip ? 0.25 : 1));
      ctx.lighting.addWash('right', cue.colB, sideGain * (flip || cue.dropBeats < 0 ? 1 : 0.25));
    }
  }

  private updateStrobesAndBlinders(
    show: ShowState,
    cue: CueFrame,
    ctx: StageContext,
    beat: number,
    dt: number,
    snap: boolean,
  ): void {
    const strobeArr = this.aStrobeCol.array as Float32Array;
    const blinderArr = this.aBlinderCol.array as Float32Array;
    const flarePos = this.aFlarePos.array as Float32Array;
    const flareCol = this.aFlareCol.array as Float32Array;

    // ─── 1. Strobe Bars ───
    const strobeMaster = cue.strobeFlash;
    sharedBeamField.strobeLevel = strobeMaster;

    // Strobe color: blinding icy-white with subtle palette C tint
    this.tmpCol.setRGB(0.92, 0.96, 1.0).lerp(cue.colC, 0.18);

    if (strobeMaster > 0.01) {
      // Crisp punchy strobe room flash without flooding distant haze into solid white milk
      ctx.lighting.addStrobe(this.tmpCol, strobeMaster * cue.strobeRoom);
      // when only strobes run the fog itself flashes, that is what blinds you on a real floor
      if (cue.strobeAll) ctx.lighting.addHaze(this.tmpCol, strobeMaster * 0.02);
    }

    const chaseIdx = Math.floor(beat * 4);
    for (let i = 0; i < TOTAL_STROBES; i++) {
      const s = this.strobes[i];
      let localFlash = strobeMaster;

      // build-ups run the flashes from truss to truss until everything fires together
      if (localFlash > 0.01 && show.section === 'buildup' && !cue.strobeAll && show.buildup < 0.72) {
        const group = s.group === 'floor' ? 4 : s.trussIdx;
        if (group !== chaseIdx % 5) localFlash *= 0.1;
      }

      // Floor strobes pull back on bassCut
      if (s.group === 'floor') localFlash *= (1 - cue.bassCut * 0.75);

      const s3 = i * 3;
      const hdr = localFlash > 0.02 ? (2.0 + 22.0 * localFlash) : 0.015;
      strobeArr[s3] = this.tmpCol.r * hdr;
      strobeArr[s3 + 1] = this.tmpCol.g * hdr;
      strobeArr[s3 + 2] = this.tmpCol.b * hdr;

      const f4 = i * 4;
      if (localFlash > 0.08) {
        const floorTight = s.group === 'floor' ? 0.52 : 1.0;
        flarePos[f4] = s.x;
        flarePos[f4 + 1] = s.y;
        flarePos[f4 + 2] = s.z;
        flarePos[f4 + 3] = (0.36 + (cue.strobeAll ? 1.5 : 0.52) * localFlash) * floorTight;

        flareCol[f4] = this.tmpCol.r * localFlash * 1.65 * floorTight;
        flareCol[f4 + 1] = this.tmpCol.g * localFlash * 1.65 * floorTight;
        flareCol[f4 + 2] = this.tmpCol.b * localFlash * 1.65 * floorTight;
        flareCol[f4 + 3] = 0; // strobe horizontal streak
      } else {
        flarePos[f4 + 3] = 0;
      }
    }

    // ─── 2. Warm-White Halogen Blinders with Authentic Filament Thermal Decay ───
    const inBlackout = show.blackout > 0.5 || show.manual.blackout;
    const targetHeat = inBlackout ? 0 : cue.blinderDrive;
    if (snap) {
      this.blinderHeat = targetHeat;
    } else {
      // Fast incandescent rise (~0.03s), authentic warm amber cooling (~0.28s), rapid blackout kill!
      const rate = inBlackout ? 22.0 : targetHeat > this.blinderHeat ? 45.0 : 5.5;
      this.blinderHeat = lerp(this.blinderHeat, targetHeat, 1 - Math.exp(-dt * rate));
    }

    setTungstenColor(this.tmpWarm, this.blinderHeat);
    const blinderPower = inBlackout ? 0 : Math.pow(this.blinderHeat, 1.45);

    if (blinderPower > 0.008) {
      // Front blinders warm the crowd's faces; back blinders rim-light the crowd & glow warmly toward the DJ
      ctx.lighting.addWash('stage', this.tmpWarm, blinderPower * 0.46);
      ctx.lighting.addWash('back', this.tmpWarm, blinderPower * 0.42);
      ctx.lighting.addHaze(this.tmpWarm, blinderPower * 0.0045);
    }

    for (let i = 0; i < TOTAL_BLINDERS; i++) {
      const b = this.blinders[i];
      // Slight per-lamp filament variation so all 32 bulbs feel handmade and real
      for (let c = 0; c < CELLS_PER_BLINDER; c++) {
        const ci = i * CELLS_PER_BLINDER + c;
        const cellHeat = clamp01(this.blinderHeat * (0.92 + 0.14 * Math.sin(i * 3.1 + c * 1.7)));
        setTungstenColor(this.tmpCol2, cellHeat);
        const hdr = cellHeat > 0.02 ? (0.4 + 28.0 * Math.pow(cellHeat, 1.45)) : 0.008;
        const c3 = ci * 3;
        blinderArr[c3] = this.tmpCol2.r * hdr;
        blinderArr[c3 + 1] = this.tmpCol2.g * hdr;
        blinderArr[c3 + 2] = this.tmpCol2.b * hdr;
      }

      const f4 = (TOTAL_STROBES + i) * 4;
      if (blinderPower > 0.03) {
        // Back blinders face directly toward DJ POV -> warm golden sun-bloom without whiteout!
        const gain = b.facing === 'dj' ? 3.2 : 1.4;
        flarePos[f4] = b.x;
        flarePos[f4 + 1] = b.y;
        flarePos[f4 + 2] = b.z + (b.facing === 'dj' ? 0.15 : -0.15);
        flarePos[f4 + 3] = (0.5 + 1.5 * blinderPower) * (b.facing === 'dj' ? 1.15 : 0.85);

        flareCol[f4] = this.tmpWarm.r * blinderPower * gain;
        flareCol[f4 + 1] = this.tmpWarm.g * blinderPower * gain;
        flareCol[f4 + 2] = this.tmpWarm.b * blinderPower * gain;
        flareCol[f4 + 3] = 1; // warm tungsten bloom
      } else {
        flarePos[f4 + 3] = 0;
      }
    }

    this.aStrobeCol.needsUpdate = true;
    this.aBlinderCol.needsUpdate = true;
    this.aFlarePos.needsUpdate = true;
    this.aFlareCol.needsUpdate = true;
  }

  dispose(): void {
    this.ringFrame?.geometry.dispose();
    this.ringPixelMesh?.geometry.dispose();
    this.winchMesh?.geometry.dispose();
    this.tubeBackMesh?.geometry.dispose();
    this.tubeGlowMesh?.geometry.dispose();
    this.strobeHousingMesh?.geometry.dispose();
    this.strobeFaceMesh?.geometry.dispose();
    this.blinderHousingMesh?.geometry.dispose();
    this.blinderCellMesh?.geometry.dispose();
    this.flareMesh?.geometry.dispose();
    (this.ringFrame?.material as THREE.Material | undefined)?.dispose();
    (this.ringPixelMesh?.material as THREE.Material | undefined)?.dispose();
    (this.blinderCellMesh?.material as THREE.Material | undefined)?.dispose();
    this.tubeMat?.dispose();
    this.flareMat?.dispose();
    this.group.removeFromParent();
  }
}

const WHITE = new THREE.Color(1, 1, 1);
