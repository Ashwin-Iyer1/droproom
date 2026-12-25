/**
 * LASERS
 *
 * Emitters: 10 projectors (stage corners, behind the DJ, second truss, back wall) plus rows of small ones along the stage
 * edge, the second and third truss and both side walls, the LED ring and the mirror ball. Rows give parallel beams, which
 * no single projector can draw.
 *
 * Every look is designed for the DJ's eye. Beams from the back wall open up like a star, beams from the stage edge run away to the
 * vanishing point, rows on the truss stand in the room like bars. Beams that would only cross the picture as flat horizontal
 * lines are avoided.
 *
 * Drawing (4 draw calls): housings, one instanced call for all rays, one for the scanned sheets, one for the dots where rays land.
 * Every ray and sheet passes enforceLaserEyeSafety(), so none ever goes through the DJ's camera.
 */
import * as THREE from 'three';
import type { ShowState, StageContext } from '../core/types';
import { VENUE } from '../core/venue';
import { DR_DEPTH_PARS, LAYER_CRISP } from '../render/pipeline';
import type { CueFrame, LaserLook, LaserColors } from './cue';
import { clamp01, enforceLaserEyeSafety, hash21, intersectVenueEnvelope, lerp, type RayHitResult, snapPhase, TAU } from './math';
import { sharedBeamField, sharedRing } from './shared';

const MAX_RAYS = 384;
const MAX_SHEET_QUADS = 384; // up to ~10 sheets x 36 segments
const MAX_SHEET_VERTS = MAX_SHEET_QUADS * 4;
const MAX_SHEET_INDICES = MAX_SHEET_QUADS * 6;

interface Emitter { readonly x: number; readonly y: number; readonly z: number }

const BACK_Z = VENUE.roomBackZ + 0.35;
/** 0,1 stage corners (on stage deck)  2,3,4 top bezel above LED wall  5,6 second truss  7,8,9 back wall */
const PROJECTORS: readonly Emitter[] = [
  { x: -8.8, y: VENUE.stageY + 0.14, z: -1.65 }, { x: 8.8, y: VENUE.stageY + 0.14, z: -1.65 },
  { x: -4.2, y: 8.88, z: 4.85 }, { x: 4.2, y: 8.88, z: 4.85 }, { x: 0, y: 8.88, z: 4.85 },
  { x: -8.2, y: 9.25, z: VENUE.trussZ[1] }, { x: 8.2, y: 9.25, z: VENUE.trussZ[1] },
  { x: -9.5, y: 7.45, z: BACK_Z }, { x: 0, y: 8.25, z: BACK_Z }, { x: 9.5, y: 7.45, z: BACK_Z },
];
const row = (n: number, halfW: number, y: number, z: number): Emitter[] => Array.from({ length: n }, (_, i) => ({ x: lerp(-halfW, halfW, i / (n - 1)), y, z }));
const STAGE_EDGE = row(14, 9.1, VENUE.stageY + 0.08, VENUE.stageFrontZ + 0.10);
const TRUSS_NEAR = row(16, 13.2, VENUE.trussY - 0.3, VENUE.trussZ[1] - 0.3);
const TRUSS_FAR = row(16, 13.2, VENUE.trussY - 0.3, VENUE.trussZ[2] - 0.3);
/** five heights on each side wall, in the same plane as TRUSS_NEAR: together they draw a cage */
const WALL_ROWS = 5;
const WALLS: Emitter[] = [-1, 1].flatMap((side) => Array.from({ length: WALL_ROWS }, (_, i) => ({ x: side * (VENUE.roomHalfW - 0.4), y: 3.2 + i * 1.45, z: VENUE.trussZ[1] - 0.3 })));
const MIRROR_BALL: Emitter = { x: VENUE.ring.x, y: 7.9, z: VENUE.ring.z };
const RING_EMITTERS = 20;
const BACK_CORNERS = [7, 9] as const;
const BLADE_PROJECTORS = [7, 9, 5, 6] as const;

/** colours picked by the DJ: lasers take exactly those, never the pale accent */
const WITHOUT_ACCENT: Record<LaserColors, LaserColors> = { a: 'a', b: 'b', c: 'b', ab: 'ab', bc: 'ab', ac: 'ab' };

const RAY_VERT = /* glsl */ `
attribute vec4 iStartRad;   // xyz = origin, w = beam radius in metres
attribute vec4 iEndSeed;    // xyz = where it lands, w = per-ray seed
attribute vec4 iColorInt;   // rgb = saturated linear colour, w = intensity

uniform highp vec2 uDrInvSize;

varying float vAxial;       // metres from the emitter
varying float vAcrossW;     // pixels from the centre line, times w (undone in the fragment shader)
varying float vHalfPx;
varying float vRadiusPx;    // beam radius in pixels at one metre
varying vec3 vWorldPos;
varying vec3 vBeamDir;
varying vec3 vColor;
varying float vIntensity;
varying float vViewDist;
varying float vSeed;

const float NEAR = 0.5;

void main() {
  vec3 a = iStartRad.xyz, b = iEndSeed.xyz;
  float len = max(length(b - a), 0.01);
  vBeamDir = (b - a) / len;
  // Many beams start or end behind the camera. They are cut in front of it, then the ribbon is built on the screen with a
  // constant width in pixels, so the line stays straight and at least a pixel wide at any resolution
  float da = -(viewMatrix * vec4(a, 1.0)).z, db = -(viewMatrix * vec4(b, 1.0)).z;
  float ta = da < NEAR ? (NEAR - da) / (db - da) : 0.0;
  float tb = db < NEAR ? (NEAR - da) / (db - da) : 1.0;
  if (max(da, db) <= NEAR) { gl_Position = vec4(0.0, 0.0, 2.0, 1.0); return; }

  vec4 ca = projectionMatrix * viewMatrix * vec4(mix(a, b, ta), 1.0);
  vec4 cb = projectionMatrix * viewMatrix * vec4(mix(a, b, tb), 1.0);
  vec2 px = 2.0 * uDrInvSize;
  vec2 along = (cb.xy / cb.w - ca.xy / ca.w) / px;
  float l = length(along);
  along = l > 1e-3 ? along / l : vec2(1.0, 0.0);

  float t = mix(ta, tb, position.x);
  vec4 clip = position.x < 0.5 ? ca : cb;
  vRadiusPx = iStartRad.w * projectionMatrix[1][1] / px.y;
  vHalfPx = clamp(vRadiusPx / max(min(ca.w, cb.w), 1.0), 0.8, 4.0) * 7.0 + 1.0;
  clip.xy += vec2(-along.y, along.x) * position.y * vHalfPx * px * clip.w;

  vAcrossW = position.y * vHalfPx * clip.w;
  vAxial = t * len;
  vWorldPos = mix(a, b, t);
  vColor = iColorInt.rgb;
  vIntensity = iColorInt.w;
  vViewDist = clip.w;
  vSeed = iEndSeed.w;
  gl_Position = vec4(clip.xy, 0.0, clip.w);
}
`;

const RAY_FRAG = /* glsl */ `
precision highp float;
${DR_DEPTH_PARS}

uniform float uTime;
uniform float uWhite;

varying float vAxial;
varying float vAcrossW;
varying float vHalfPx;
varying float vRadiusPx;
varying vec3 vWorldPos;
varying vec3 vBeamDir;
varying vec3 vColor;
varying float vIntensity;
varying float vViewDist;
varying float vSeed;

float gyroid(vec3 p) { return dot(sin(p), cos(p.yzx)); }

float laserHaze(vec3 p) {
  vec3 q = p * 0.62 + vec3(uTime * 0.22, -uTime * 0.14, uTime * 0.18);
  float n1 = gyroid(q);
  float n2 = gyroid(q * 2.6 + vec3(n1 * 0.55, uTime * 0.25, -uTime * 0.19));
  return clamp(0.5 + 0.30 * n1 + 0.20 * n2, 0.1, 1.0);
}

void main() {
  float across = vAcrossW * gl_FragCoord.w;
  float d = across / clamp(vRadiusPx / vViewDist, 0.8, 4.0);
  float rim = max(1.0 - abs(across) / vHalfPx, 0.0);
  float core = exp(-d * d);
  float glow = exp(-abs(d) * 0.85) * rim * rim;

  float haze = mix(0.35, 1.6, pow(laserHaze(vWorldPos), 1.4));
  // fog scatters forward: a beam coming towards the camera is several times brighter than one leaving
  float toward = dot(vBeamDir, normalize(cameraPosition - vWorldPos));
  float scatter = mix(0.6, 1.7, pow(clamp(toward * 0.5 + 0.5, 0.0, 1.0), 2.4));
  float att = (1.0 + 0.5 * exp(-vAxial * 0.65)) * exp(-vAxial * 0.014);
  float ends = smoothstep(0.0, 0.25, vAxial);
  float occ = drSoftFade(vViewDist, 0.25) * smoothstep(0.8, 3.0, vViewDist);
  float shimmer = 0.93 + 0.07 * sin(uTime * 37.0 + vSeed * 19.3 + vAxial * 0.8);

  float gain = vIntensity * haze * scatter * att * ends * occ * shimmer;
  vec3 sat = pow(max(vColor, vec3(0.0)), vec3(1.3));
  gl_FragColor = vec4((mix(sat, vec3(1.0), 0.45 * uWhite) * core * 4.2 + sat * glow * 1.35) * gain, 1.0);
}
`;

const SHEET_VERT = /* glsl */ `
attribute vec2 aUv;      // x = radial 0..1, y = angular/sheet 0..1
attribute vec3 aOrigin;  // projector world origin
attribute vec4 aColor;   // rgb = linear color, a = intensity
attribute vec4 aParams;  // x = edgeGlow, y = scanFreq, z = isClosedLoop, w = seed

varying vec2 vUv;
varying vec3 vWorldPos;
varying vec3 vOrigin;
varying vec4 vColor;
varying vec4 vParams;
varying float vViewDist;

void main() {
  vUv = aUv;
  vWorldPos = position;
  vOrigin = aOrigin;
  vColor = aColor;
  vParams = aParams;
  vec4 mvPos = viewMatrix * vec4(position, 1.0);
  vViewDist = -mvPos.z;
  gl_Position = projectionMatrix * mvPos;
}
`;

const SHEET_FRAG = /* glsl */ `
precision highp float;
${DR_DEPTH_PARS}

uniform float uTime;
uniform float uWhite;

varying vec2 vUv;
varying vec3 vWorldPos;
varying vec3 vOrigin;
varying vec4 vColor;
varying vec4 vParams;
varying float vViewDist;

float gyroid(vec3 p) {
  return dot(sin(p), cos(p.yzx));
}

// Rich swirling liquid-sky smoke clouds across the continuous laser sheet
float swirlingHaze(vec3 p, float seed) {
  vec3 drift = vec3(uTime * 0.26, -uTime * 0.14, uTime * 0.20 + seed * 3.1);
  vec3 q = p * 0.52 + drift;
  float n1 = gyroid(q);
  vec3 warp = vec3(n1 * 0.75, gyroid(q.yzx * 1.15) * 0.65, -n1 * 0.5);
  float n2 = gyroid(q * 1.95 + warp);
  float n3 = gyroid(q * 4.3 - warp * 1.4 + vec3(0.0, uTime * 0.35, 0.0));
  float n4 = gyroid(q * 9.1 + warp * 2.0);
  float n5 = gyroid(q * 19.0 - warp * 3.0);
  float f = 0.5 + 0.14 * n1 + 0.15 * n2 + 0.14 * n3 + 0.10 * n4 + 0.06 * n5;
  // High contrast smoky curls: bright dense wisps separated by dark pockets
  return smoothstep(0.05, 1.05, f);
}

void main() {
  if (vColor.a <= 0.001) discard;

  vec3 toFrag = vWorldPos - vOrigin;
  float dist = max(length(toFrag), 0.1);
  vec3 beamDir = toFrag / dist;
  vec3 viewDir = normalize(cameraPosition - vWorldPos);

  // Forward-scatter toward projector (restrained so sheets stay smoky & saturated, never opaque plastic)
  float towardProj = dot(beamDir, viewDir);
  float scatter = mix(0.42, 1.38, pow(clamp(towardProj * 0.5 + 0.5, 0.0, 1.0), 2.2));

  // Swirling 3D haze clouds illuminated by the laser sheet: high contrast dark pockets + bright smoke curls
  float clouds = swirlingHaze(vWorldPos, vParams.w);
  float baseSheet = 0.02 + 0.34 * clouds * clouds;

  // Galvo scanlines radiating from the projector
  float scanFreq = vParams.y;
  float rays = 0.68 + 0.42 * pow(0.5 + 0.5 * sin(vUv.y * 6.2831853 * scanFreq + uTime * 2.5), 5.0);

  // Razor-thin bright outer boundary rays on open sheets + smooth edge feathering
  float edgeBeam = 0.0;
  float edgeMask = 1.0;
  if (vParams.z < 0.5) {
    float edgeDist = min(vUv.y, 1.0 - vUv.y);
    edgeMask = smoothstep(0.0, 0.04, edgeDist);
    edgeBeam = exp(-edgeDist * edgeDist * 4500.0) * vParams.x * 1.65;
  }

  // the fog part dissolves long before the wall. Only the thin line the scanner draws on the wall stays
  float wallHit = exp(-pow((1.0 - vUv.x) * 190.0, 2.0)) * 0.5 * edgeMask;
  float endSoft = smoothstep(1.0, 0.72, vUv.x);

  // Aperture hotspot + atmospheric distance falloff
  float att = (1.0 + 0.42 * exp(-dist * 0.45)) * exp(-dist * 0.024);
  float startFade = smoothstep(0.0, 0.045, vUv.x);

  // Depth fade against solid crowd / walls / booth + clean distance from camera so sheet never slices lens
  float occ = drSoftFade(vViewDist, 0.45);
  // a sheet close to the lens would be a grey curtain, so it fades in from 4 to 13 m
  float nearCam = smoothstep(4.0, 13.0, length(cameraPosition - vWorldPos));

  float sheetVal = (baseSheet * rays * edgeMask * endSoft + edgeBeam * endSoft + wallHit) * scatter * att * startFade * occ * nearCam * vColor.a;
  if (sheetVal < 0.002) discard;

  // Preserve rich saturated laser color across smoke swirls; white-hot only on crisp edge & bright smoke crests
  vec3 satCol = pow(max(vColor.rgb, vec3(0.0)), vec3(1.18));
  float hot = clamp((edgeBeam + wallHit) * 0.18 + pow(clouds, 3.2) * 0.12, 0.0, 0.48);
  vec3 rgb = mix(satCol, vec3(1.0), hot * uWhite) * sheetVal;
  gl_FragColor = vec4(rgb, 1.0);
}
`;

const DOT_VERT = /* glsl */ `
attribute vec4 iPosSize;   // xyz = wall hit point, w = radius
attribute vec4 iColorInt;  // rgb = color, w = intensity

varying vec2 vUv;
varying vec3 vColor;
varying float vIntensity;
varying float vViewDist;

void main() {
  vUv = position.xy * 0.5 + 0.5;
  vColor = iColorInt.rgb;
  vIntensity = iColorInt.w;
  float sz = iPosSize.w;
  if (vIntensity <= 0.001 || sz <= 0.001) {
    gl_Position = vec4(0.0, 0.0, 2.0, 1.0);
    vViewDist = 1.0;
    return;
  }
  vec4 mvPos = viewMatrix * vec4(iPosSize.xyz, 1.0);
  vViewDist = -mvPos.z;
  float minWorld = max(sz, vViewDist * 0.0044);
  mvPos.xy += position.xy * minWorld;
  gl_Position = projectionMatrix * mvPos;
}
`;

const DOT_FRAG = /* glsl */ `
precision highp float;
${DR_DEPTH_PARS}

varying vec2 vUv;
varying vec3 vColor;
varying float vIntensity;
varying float vViewDist;

void main() {
  if (vIntensity <= 0.001) discard;
  vec2 p = vUv * 2.0 - 1.0;
  float r2 = dot(p, p);
  if (r2 >= 1.0) discard;

  float core = exp(-r2 * 22.0);
  float halo = exp(-r2 * 4.2) * (1.0 - r2);
  // Tolerant depth fade since dots sit right on wall surfaces
  float occ = drSoftFade(vViewDist - 0.18, 0.35);
  float gain = vIntensity * occ;

  vec3 rgb = (mix(vColor, vec3(1.0), 0.85) * (core * 11.0) + vColor * (halo * 2.8)) * gain;
  gl_FragColor = vec4(rgb, 1.0);
}
`;

export class LaserSystem {
  private readonly group = new THREE.Group();
  private housingMesh!: THREE.InstancedMesh;
  private rayMesh!: THREE.Mesh;
  private sheetMesh!: THREE.Mesh;
  private dotMesh!: THREE.Mesh;

  /** how white-hot the middle of a beam is. White turns a red laser pink, so there is little of it when the DJ picked the colours */
  private readonly white = { value: 1 };
  private rayMat!: THREE.ShaderMaterial;
  private sheetMat!: THREE.ShaderMaterial;
  private dotMat!: THREE.ShaderMaterial;

  // Ray instanced attributes
  private aRayStart!: THREE.InstancedBufferAttribute;
  private aRayEnd!: THREE.InstancedBufferAttribute;
  private aRayColor!: THREE.InstancedBufferAttribute;
  private rayCount = 0;

  // Dot instanced attributes
  private aDotPos!: THREE.InstancedBufferAttribute;
  private aDotColor!: THREE.InstancedBufferAttribute;
  private dotCount = 0;

  // Dynamic sheet geometry buffers
  private sheetPos!: THREE.BufferAttribute;
  private sheetUv!: THREE.BufferAttribute;
  private sheetOrigin!: THREE.BufferAttribute;
  private sheetColor!: THREE.BufferAttribute;
  private sheetParams!: THREE.BufferAttribute;
  private sheetQuadCount = 0;

  // Pre-allocated scratch buffers (zero heap allocation in update)
  private readonly tmpDir = new THREE.Vector3();
  private readonly tmpHit: RayHitResult = { dist: 0, x: 0, y: 0, z: 0, nx: 0, ny: 1, nz: 0, hit: false };
  private readonly tmpMat = new THREE.Matrix4();
  private readonly tmpPos = new THREE.Vector3();
  private readonly tmpAxis = new THREE.Vector3();
  private readonly tmpSide = new THREE.Vector3();
  private readonly cA = new THREE.Color();
  private readonly cB = new THREE.Color();
  private readonly cMix = new THREE.Color();
  private readonly sheetPtsX = new Float32Array(64);
  private readonly sheetPtsY = new Float32Array(64);
  private readonly sheetPtsZ = new Float32Array(64);
  private readonly qVx = new Float32Array(4);
  private readonly qVy = new Float32Array(4);
  private readonly qVz = new Float32Array(4);
  private readonly qUr = new Float32Array([0, 1, 1, 0]);
  private readonly qUs = new Float32Array(4);

  /** what the running look works with, refilled every frame */
  private args!: LookArgs;

  init(ctx: StageContext): void {
    this.args = { beat: 0, show: null!, cue: null!, m: 0, jit: 0, narrow: 1, lift: 0 };
    // 1. Projector housings (Layer 0, 1 instanced draw call)
    const boxMat = ctx.lighting.patch(new THREE.MeshStandardMaterial({ color: 0x111318, roughness: 0.35, metalness: 0.82 }), { gain: 1.0 });
    const small = [...STAGE_EDGE, ...TRUSS_NEAR, ...TRUSS_FAR, ...WALLS];
    const all = [...PROJECTORS, ...small];
    this.housingMesh = new THREE.InstancedMesh(new THREE.BoxGeometry(0.36, 0.24, 0.44), boxMat, all.length);
    all.forEach((e, i) => {
      const k = i < PROJECTORS.length ? 1 : 0.42;
      this.tmpMat.makeScale(k, k, k).setPosition(e.x, e.y - (i < PROJECTORS.length ? 0 : 0.06), e.z);
      this.housingMesh.setMatrixAt(i, this.tmpMat);
    });
    this.housingMesh.instanceMatrix.needsUpdate = true;
    this.housingMesh.frustumCulled = false;
    this.housingMesh.layers.set(0);
    this.group.add(this.housingMesh);

    // 2. Instanced Laser Rays (LAYER_CRISP, 1 draw call)
    const ribbon = new THREE.BufferGeometry();
    ribbon.setAttribute('position', new THREE.BufferAttribute(new Float32Array([
      0, -1, 0,
      1, -1, 0,
      1, 1, 0,
      0, 1, 0,
    ]), 3));
    ribbon.setIndex([0, 1, 2, 0, 2, 3]);

    const rayGeom = new THREE.InstancedBufferGeometry();
    rayGeom.index = ribbon.index;
    rayGeom.attributes.position = ribbon.attributes.position;
    rayGeom.instanceCount = 0;
    rayGeom.boundingSphere = new THREE.Sphere(new THREE.Vector3(0, 6, -18), 65);

    this.aRayStart = new THREE.InstancedBufferAttribute(new Float32Array(MAX_RAYS * 4), 4).setUsage(THREE.DynamicDrawUsage);
    this.aRayEnd = new THREE.InstancedBufferAttribute(new Float32Array(MAX_RAYS * 4), 4).setUsage(THREE.DynamicDrawUsage);
    this.aRayColor = new THREE.InstancedBufferAttribute(new Float32Array(MAX_RAYS * 4), 4).setUsage(THREE.DynamicDrawUsage);
    rayGeom.setAttribute('iStartRad', this.aRayStart);
    rayGeom.setAttribute('iEndSeed', this.aRayEnd);
    rayGeom.setAttribute('iColorInt', this.aRayColor);

    this.rayMat = new THREE.ShaderMaterial({
      vertexShader: RAY_VERT,
      fragmentShader: RAY_FRAG,
      uniforms: { ...ctx.depth, uTime: { value: 0 }, uWhite: this.white },
      transparent: true,
      depthTest: false,
      depthWrite: false,
      side: THREE.DoubleSide,
      blending: THREE.CustomBlending,
      blendEquation: THREE.AddEquation,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.OneFactor,
    });
    this.rayMesh = new THREE.Mesh(rayGeom, this.rayMat);
    this.rayMesh.frustumCulled = false;
    this.rayMesh.renderOrder = 30;
    this.rayMesh.layers.set(LAYER_CRISP);
    this.group.add(this.rayMesh);

    // 3. Continuous Laser Sheets (LAYER_CRISP, 1 draw call)
    const sheetGeom = new THREE.BufferGeometry();
    this.sheetPos = new THREE.BufferAttribute(new Float32Array(MAX_SHEET_VERTS * 3), 3).setUsage(THREE.DynamicDrawUsage);
    this.sheetUv = new THREE.BufferAttribute(new Float32Array(MAX_SHEET_VERTS * 2), 2).setUsage(THREE.DynamicDrawUsage);
    this.sheetOrigin = new THREE.BufferAttribute(new Float32Array(MAX_SHEET_VERTS * 3), 3).setUsage(THREE.DynamicDrawUsage);
    this.sheetColor = new THREE.BufferAttribute(new Float32Array(MAX_SHEET_VERTS * 4), 4).setUsage(THREE.DynamicDrawUsage);
    this.sheetParams = new THREE.BufferAttribute(new Float32Array(MAX_SHEET_VERTS * 4), 4).setUsage(THREE.DynamicDrawUsage);
    const indices = new Uint16Array(MAX_SHEET_INDICES);
    for (let q = 0; q < MAX_SHEET_QUADS; q++) {
      const v = q * 4;
      const idx = q * 6;
      indices[idx] = v;
      indices[idx + 1] = v + 1;
      indices[idx + 2] = v + 2;
      indices[idx + 3] = v;
      indices[idx + 4] = v + 2;
      indices[idx + 5] = v + 3;
    }
    sheetGeom.setAttribute('position', this.sheetPos);
    sheetGeom.setAttribute('aUv', this.sheetUv);
    sheetGeom.setAttribute('aOrigin', this.sheetOrigin);
    sheetGeom.setAttribute('aColor', this.sheetColor);
    sheetGeom.setAttribute('aParams', this.sheetParams);
    sheetGeom.setIndex(new THREE.BufferAttribute(indices, 1));
    sheetGeom.setDrawRange(0, 0);
    sheetGeom.boundingSphere = new THREE.Sphere(new THREE.Vector3(0, 6, -18), 65);

    this.sheetMat = new THREE.ShaderMaterial({
      vertexShader: SHEET_VERT,
      fragmentShader: SHEET_FRAG,
      uniforms: { ...ctx.depth, uTime: { value: 0 }, uWhite: this.white },
      transparent: true,
      depthTest: false,
      depthWrite: false,
      side: THREE.DoubleSide,
      blending: THREE.CustomBlending,
      blendEquation: THREE.AddEquation,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.OneFactor,
    });
    this.sheetMesh = new THREE.Mesh(sheetGeom, this.sheetMat);
    this.sheetMesh.frustumCulled = false;
    this.sheetMesh.renderOrder = 28;
    this.sheetMesh.layers.set(LAYER_CRISP);
    this.group.add(this.sheetMesh);

    // 4. Wall / Ceiling / Floor Impact Dots (LAYER_CRISP, 1 draw call)
    const quad = new THREE.PlaneGeometry(2, 2);
    const dotGeom = new THREE.InstancedBufferGeometry();
    dotGeom.index = quad.index;
    dotGeom.attributes.position = quad.attributes.position;
    dotGeom.instanceCount = 0;
    dotGeom.boundingSphere = new THREE.Sphere(new THREE.Vector3(0, 6, -18), 65);

    this.aDotPos = new THREE.InstancedBufferAttribute(new Float32Array(MAX_RAYS * 4), 4).setUsage(THREE.DynamicDrawUsage);
    this.aDotColor = new THREE.InstancedBufferAttribute(new Float32Array(MAX_RAYS * 4), 4).setUsage(THREE.DynamicDrawUsage);
    dotGeom.setAttribute('iPosSize', this.aDotPos);
    dotGeom.setAttribute('iColorInt', this.aDotColor);

    this.dotMat = new THREE.ShaderMaterial({
      vertexShader: DOT_VERT,
      fragmentShader: DOT_FRAG,
      uniforms: { ...ctx.depth },
      transparent: true,
      depthTest: false,
      depthWrite: false,
      blending: THREE.CustomBlending,
      blendEquation: THREE.AddEquation,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.OneFactor,
    });
    this.dotMesh = new THREE.Mesh(dotGeom, this.dotMat);
    this.dotMesh.frustumCulled = false;
    this.dotMesh.renderOrder = 32;
    this.dotMesh.layers.set(LAYER_CRISP);
    this.group.add(this.dotMesh);

    ctx.scene.add(this.group);
  }

  /** one beam from an emitter in any direction, with the dot where it lands */
  private emitRay(p: Emitter, dx: number, dy: number, dz: number, col: THREE.Color, intensity: number, radius = 0.011, seed = 0): void {
    if (this.rayCount >= MAX_RAYS || intensity <= 0.02) return;
    this.tmpDir.set(dx, dy, dz).normalize();
    enforceLaserEyeSafety(p.x, p.y, p.z, this.tmpDir, 1.75);

    const hit = intersectVenueEnvelope(
      p.x, p.y, p.z,
      this.tmpDir.x, this.tmpDir.y, this.tmpDir.z,
      58.0,
      this.tmpHit,
    );

    const i = this.rayCount++;
    const o = i * 4;
    const sArr = this.aRayStart.array as Float32Array;
    const eArr = this.aRayEnd.array as Float32Array;
    const cArr = this.aRayColor.array as Float32Array;

    sArr[o] = p.x;
    sArr[o + 1] = p.y;
    sArr[o + 2] = p.z;
    sArr[o + 3] = radius;

    eArr[o] = hit.x;
    eArr[o + 1] = hit.y;
    eArr[o + 2] = hit.z;
    eArr[o + 3] = seed;

    cArr[o] = col.r;
    cArr[o + 1] = col.g;
    cArr[o + 2] = col.b;
    cArr[o + 3] = intensity;

    if (hit.hit && this.dotCount < MAX_RAYS) {
      const di = this.dotCount++ * 4;
      const dp = this.aDotPos.array as Float32Array;
      const dc = this.aDotColor.array as Float32Array;
      dp[di] = hit.x + hit.nx * 0.03;
      dp[di + 1] = hit.y + hit.ny * 0.03;
      dp[di + 2] = hit.z + hit.nz * 0.03;
      dp[di + 3] = 0.05 + radius * 2;
      dc[di] = col.r;
      dc[di + 1] = col.g;
      dc[di + 2] = col.b;
      dc[di + 3] = intensity * 0.6;
    }
  }

  /**
   * Emit a continuous galvo-scanned laser sheet (liquid sky, tunnel cone, wave ribbon, curtain).
   * Rays are evaluated by callback (i in 0..segments) -> sets tmpDir, eye-safe clipped to room walls.
   */
  private emitSheet(
    p: Emitter,
    segments: number,
    closedLoop: boolean,
    col: THREE.Color,
    intensity: number,
    edgeGlow: number,
    scanFreq: number,
    seed: number,
    dirAt: (frac: number, out: THREE.Vector3) => void,
  ): void {
    const segs = Math.min(segments, 48);
    if (intensity <= 0.01 || this.sheetQuadCount + segs > MAX_SHEET_QUADS) return;

    const ptCount = closedLoop ? segs : segs + 1;
    for (let k = 0; k < ptCount; k++) {
      const frac = k / segs;
      dirAt(frac, this.tmpDir);
      this.tmpDir.normalize();
      enforceLaserEyeSafety(p.x, p.y, p.z, this.tmpDir, 1.75);
      const hit = intersectVenueEnvelope(
        p.x, p.y, p.z,
        this.tmpDir.x, this.tmpDir.y, this.tmpDir.z,
        58.0,
        this.tmpHit,
      );
      this.sheetPtsX[k] = hit.x;
      this.sheetPtsY[k] = hit.y;
      this.sheetPtsZ[k] = hit.z;
    }

    const posA = this.sheetPos.array as Float32Array;
    const uvA = this.sheetUv.array as Float32Array;
    const oriA = this.sheetOrigin.array as Float32Array;
    const colA = this.sheetColor.array as Float32Array;
    const parA = this.sheetParams.array as Float32Array;
    const closedFlag = closedLoop ? 1 : 0;

    for (let k = 0; k < segs; k++) {
      const kNext = closedLoop ? (k + 1) % segs : k + 1;
      const u0 = k / segs;
      const u1 = (k + 1) / segs;

      const ex0 = this.sheetPtsX[k], ey0 = this.sheetPtsY[k], ez0 = this.sheetPtsZ[k];
      const ex1 = this.sheetPtsX[kNext], ey1 = this.sheetPtsY[kNext], ez1 = this.sheetPtsZ[kNext];

      const vBase = this.sheetQuadCount++ * 4;
      // 4 vertices: v0 = origin(u0), v1 = end0(u0), v2 = end1(u1), v3 = origin(u1)
      this.qVx[0] = p.x; this.qVx[1] = ex0; this.qVx[2] = ex1; this.qVx[3] = p.x;
      this.qVy[0] = p.y; this.qVy[1] = ey0; this.qVy[2] = ey1; this.qVy[3] = p.y;
      this.qVz[0] = p.z; this.qVz[1] = ez0; this.qVz[2] = ez1; this.qVz[3] = p.z;
      this.qUs[0] = u0;  this.qUs[1] = u0;  this.qUs[2] = u1;  this.qUs[3] = u1;

      for (let m = 0; m < 4; m++) {
        const vi = vBase + m;
        const p3 = vi * 3;
        const u2 = vi * 2;
        const c4 = vi * 4;
        posA[p3] = this.qVx[m];
        posA[p3 + 1] = this.qVy[m];
        posA[p3 + 2] = this.qVz[m];
        uvA[u2] = this.qUr[m];
        uvA[u2 + 1] = this.qUs[m];
        oriA[p3] = p.x;
        oriA[p3 + 1] = p.y;
        oriA[p3 + 2] = p.z;
        colA[c4] = col.r;
        colA[c4 + 1] = col.g;
        colA[c4 + 2] = col.b;
        colA[c4 + 3] = intensity;
        parA[c4] = edgeGlow;
        parA[c4 + 1] = scanFreq;
        parA[c4 + 2] = closedFlag;
        parA[c4 + 3] = seed;
      }
    }
  }

  /** two colours for the look, lifted to full brightness: a laser is monochromatic, it has no dark version */
  private pickColors(cue: CueFrame): void {
    this.white.value = cue.chosen ? 0.25 : 1;
    const c = cue.chosen ? WITHOUT_ACCENT[cue.look.laserColors] : cue.look.laserColors;
    const first = c[0], second = c[1] ?? c[0];
    this.pure(first === 'a' ? cue.colA : first === 'b' ? cue.colB : cue.colC, this.cA);
    this.pure(second === 'a' ? cue.colA : second === 'b' ? cue.colB : cue.colC, this.cB);
  }

  private pure(from: THREE.Color, out: THREE.Color): void {
    out.copy(from).multiplyScalar(1 / Math.max(from.r, from.g, from.b, 0.01));
  }

  update(show: ShowState, cue: CueFrame, ctx: StageContext): void {
    this.rayCount = 0;
    this.dotCount = 0;
    this.sheetQuadCount = 0;
    this.rayMat.uniforms.uTime.value = show.time;
    this.sheetMat.uniforms.uTime.value = show.time;

    const m = cue.laserMaster;
    if (cue.laserLook === 'off' || m <= 0.015) {
      this.commitBuffers();
      sharedBeamField.laserEnergy = 0;
      return;
    }

    const beat = show.beatConfidence >= 0.3 ? show.beat : show.time * 2.0;
    // the hands on the deck shake the mirrors, a filter sweep closes the fans and lifts them
    const jit = Math.abs(cue.scratchRate) > 0.05 ? Math.sin(show.time * 26.0) * 0.14 * clamp01(Math.abs(cue.scratchRate) * 0.5) : 0;
    const narrow = cue.filter > 0 ? lerp(1.0, 0.45, cue.filter) : 1.0;
    const lift = cue.filter > 0 ? cue.filter * 0.16 : 0;
    this.pickColors(cue);
    sharedBeamField.laserEnergy = clamp01(m * 0.8);
    ctx.lighting.addHaze(this.cA, m * 0.0012);

    const args = this.args;
    args.beat = beat; args.show = show; args.cue = cue; args.m = m; args.jit = jit; args.narrow = narrow; args.lift = lift;
    LOOKS[cue.laserLook].call(this, args);
    this.commitBuffers();
  }

  // ═════════════════════════ LOOKS ═════════════════════════
  // m = brightness, jit = scratch jitter, narrow / lift = filter sweep. Angles in radians, elevation 0 = level.

  /** Two slow beams that cross high above the crowd once every 16 beats. For calm sections, nothing else is lit */
  lonelyBeams({ beat, m }: LookArgs): void {
    const a = 0.16 + Math.sin(beat * TAU / 32) * 0.34;
    const e = 0.13 + 0.05 * Math.sin(beat * TAU / 64);
    this.emitRay(PROJECTORS[7], a, e, 1, this.cA, m * 1.3, 0.024, 1);
    this.emitRay(PROJECTORS[9], -a, e, 1, this.cA, m * 1.3, 0.024, 2);
  }

  /** One sheet of light under the ceiling with smoke rolling through it */
  liquidSky({ m }: LookArgs): void {
    this.emitSheet(PROJECTORS[4], 48, false, this.cA, m * 1.5, 0.8, 60, 1.3, this.canopyOut);
    this.emitSheet(PROJECTORS[8], 46, false, this.cB, m * 1.15, 0.6, 52, 4.7, this.canopyBack);
  }

  private canopy(frac: number, out: THREE.Vector3, spread: number, base: number, dir: number): void {
    const { beat, show, jit } = this.args;
    const phase = beat * Math.PI * (show.section === 'breakdown' ? 0.09 : 0.22);
    const u = frac * 2 - 1;
    const wave = Math.sin(u * 4.5 + phase * dir) * 0.03 + Math.cos(u * 2.2 - phase * 0.7) * 0.022;
    out.set(Math.sin(u * spread), base + wave + jit * 0.3, -dir * Math.cos(u * spread));
  }
  private readonly canopyOut = (frac: number, out: THREE.Vector3): void => this.canopy(frac, out, 0.86, -0.048 + this.args.lift * 0.3, 1);
  private readonly canopyBack = (frac: number, out: THREE.Vector3): void => this.canopy(frac, out, 0.8, 0, -1);

  /** Three fans on the back wall. Open and shut like hands every two beats, and roll over from bar to bar */
  fingerFan({ beat, m, jit, narrow, lift }: LookArgs): void {
    const open = (0.1 + 0.62 * Math.abs(Math.sin(snapPhase(beat, 1) * Math.PI * 0.25))) * narrow;
    const roll = Math.sin(snapPhase(beat, 4) * Math.PI * 0.125) * 0.75;
    for (let pi = 7; pi <= 9; pi++) {
      const n = pi === 8 ? 13 : 9;
      const r = pi === 7 ? roll : pi === 9 ? -roll : roll * 0.4;
      for (let k = 0; k < n; k++) {
        const u = (k / (n - 1)) * 2 - 1;
        const yaw = u * open * Math.cos(r) + (8 - pi) * 0.16;
        this.emitRay(PROJECTORS[pi], Math.sin(yaw), 0.1 + lift + u * open * Math.sin(r) + jit, Math.cos(yaw), pi === 8 ? this.cB : this.cA, m, 0.011, pi * 20 + k);
      }
    }
  }

  /** Parallel beams from two trusses that bend like grass in the wind, row against row */
  waveComb({ beat, m, jit, narrow, lift }: LookArgs): void {
    const phase = beat * Math.PI * 0.5;
    for (let k = 0; k < TRUSS_NEAR.length; k++) {
      const u = (k / (TRUSS_NEAR.length - 1)) * 2 - 1;
      this.emitRay(TRUSS_NEAR[k], Math.sin(k * 0.62 - phase) * 0.55 * narrow + jit, -1 + lift, 0, this.cA, m, 0.012, k);
      this.emitRay(TRUSS_FAR[k], Math.sin(k * 0.62 + phase) * 0.55 * narrow + jit, -1 + lift, 0, this.cB, m * 0.8, 0.012, 20 + k);
      // the same wave runs through a flat fan above them
      this.emitRay(PROJECTORS[8], u * 0.7, 0.17 + Math.sin(k * 0.62 - phase) * 0.07, 1, this.cMix.lerpColors(this.cA, this.cB, 0.5 + 0.5 * u), m * 0.8, 0.011, 60 + k);
    }
  }

  /** Four blades standing on edge, two rising from the back corners and two falling from the truss, swinging across each other like wipers */
  wiperBlades({ beat, m, jit, narrow, lift }: LookArgs): void {
    const swing = Math.sin(snapPhase(beat, 2) * Math.PI * 0.25) * 0.5;
    for (const pi of BLADE_PROJECTORS) {
      const back = pi >= 7;
      const side = pi === 7 || pi === 5 ? 1 : -1;
      const yaw = side * (back ? 0.42 + swing : 0.35 - swing) + jit;
      for (let k = 0; k < 11; k++) {
        const u = k / 10;
        const e = back ? 0.02 + lift + u * 0.85 * narrow : -0.45 - u * 2.2 * narrow;
        this.emitRay(PROJECTORS[pi], Math.sin(yaw), e, back ? Math.cos(yaw) : -Math.cos(yaw), back ? this.cA : this.cB, m * (k === 0 || k === 10 ? 1.3 : 0.75), 0.012, pi * 20 + k);
      }
    }
  }

  /** Strings from the stage edge running away over the heads. Each string is one band of the music */
  laserHarp({ beat, show, cue, m, jit, lift }: LookArgs): void {
    const n = STAGE_EDGE.length;
    const e = 0.2 + lift + 0.1 * Math.sin(snapPhase(beat, 2) * Math.PI * 0.25);
    const step = Math.floor(beat * cue.stepRate);
    for (let k = 0; k < n; k++) {
      const u = (k / (n - 1)) * 2 - 1;
      const band = show.spectrum[4 + Math.floor(Math.abs(u) * 40)];
      const plucked = (step * 3 + (k < n / 2 ? k : n - 1 - k)) % 7 === 0 ? 1 : 0;
      const level = clamp01(0.12 + band * 0.75 + plucked);
      this.emitRay(STAGE_EDGE[k], u * 0.12 + jit, e, -1, Math.abs(u) < 0.45 ? this.cA : this.cB, m * level * 1.2, 0.012, k);
      this.emitRay(STAGE_EDGE[k], u * 0.5, e + 0.34, -1, this.cB, m * level * 0.7, 0.01, 40 + k);
    }
  }

  /** A wall of parallel beams from the truss that swings over the crowd and back */
  scanningCurtain({ beat, show, cue, m, jit }: LookArgs): void {
    const fast = show.section === 'buildup' ? 0.5 : 0.25;
    const swing = Math.sin(beat * Math.PI * fast);
    const n = TRUSS_NEAR.length;
    for (let k = 0; k < n; k++) {
      const u = (k / (n - 1)) * 2 - 1;
      const lag = Math.sin(beat * Math.PI * fast - Math.abs(u) * 0.9);
      this.emitRay(TRUSS_NEAR[k], jit + u * 0.05, -1, -0.55 + 0.85 * lag, this.cA, m * (0.85 + 0.3 * cue.snare), 0.012, k);
      this.emitRay(TRUSS_FAR[k], swing * 0.3, -1, -0.1 - 0.7 * lag, this.cB, m * 0.8, 0.012, 30 + k);
    }
  }

  /** Build-up: every emitter locks onto one point under the ring that rises and shrinks until the drop */
  convergingBundle({ beat, show, m, jit }: LookArgs): void {
    const b = show.section === 'buildup' ? show.buildup : 0.5 + 0.5 * Math.sin(beat * Math.PI * 0.25);
    const fy = lerp(3.0, 7.7, b), fz = lerp(-19.0, VENUE.ring.z, b);
    const spin = beat * Math.PI * (0.35 + 0.9 * b) + jit * 4;
    const r = lerp(3.4, 0.12, b * b);
    for (let pi = 2; pi < PROJECTORS.length; pi++) for (let k = 0; k < 3; k++) this.aimAtKnot(PROJECTORS[pi], (k / 3) * TAU + spin + pi * 0.6, r, fy, fz, this.cA, m * (0.55 + 0.6 * b), pi * 5 + k);
    // the stage edge joins string by string as the tension grows
    const strings = Math.floor(b * STAGE_EDGE.length + 0.5);
    for (let k = 0; k < strings; k++) this.aimAtKnot(STAGE_EDGE[k % 2 === 0 ? k / 2 : STAGE_EDGE.length - (k + 1) / 2], k * 0.9 - spin, r, fy, fz, this.cB, m * (0.4 + 0.7 * b), 60 + k);
  }

  /** Two diagonal combs from the ends of the stage edge that cut through each other, answered from the back corners */
  crossingFans({ beat, cue, m, jit, narrow, lift }: LookArgs): void {
    const s = snapPhase(beat, 1);
    const swing = Math.sin(s * Math.PI * 0.5) * 0.16;
    const flip = cue.contrastFlip === 1;
    for (let side = 1; side >= -1; side -= 2) {
      const e = side > 0 ? STAGE_EDGE[1] : STAGE_EDGE[STAGE_EDGE.length - 2];
      const gain = cue.dropBeats < 0 || flip === (side < 0) ? 1.15 : 0.45;
      for (let k = 0; k < 13; k++) {
        const u = k / 12;
        this.emitRay(e, side * (0.95 - u * 0.5 * narrow + swing), 0.18 + u * 0.75 + lift + jit, -0.85, this.cA, m * gain, 0.012, k + (side > 0 ? 0 : 20));
      }
    }
    for (const pi of BACK_CORNERS) {
      const side = pi === 7 ? 1 : -1;
      for (let k = 0; k < 10; k++) {
        const u = k / 9;
        this.emitRay(PROJECTORS[pi], side * (0.02 + u * 0.62 - swing), 0.36 - u * 0.3, 1, this.cB, m * 0.9, 0.011, pi * 20 + k);
      }
    }
  }

  /** The DJ stands inside a rotating cone of light that comes from the back wall. Changes shape every two bars */
  tunnelCone({ m }: LookArgs): void {
    for (let k = 0; k < 36; k++) {
      const corner = k % 3 === 0;
      this.tunnelAt(k / 36, this.tmpAxis);
      this.emitRay(PROJECTORS[8], this.tmpAxis.x, this.tmpAxis.y, 1, corner ? this.cB : this.cA, m * (corner ? 1.15 : 0.6), 0.011, k);
    }
    this.emitSheet(PROJECTORS[8], 36, true, this.cA, m * 0.3, 0, 40, 2.1, this.tunnelAt);
  }

  private readonly tunnelAt = (frac: number, out: THREE.Vector3): void => {
    const { beat, cue, jit, narrow, show } = this.args;
    const spin = beat * Math.PI * 0.125 + jit * 3;
    const shape = Math.floor(beat / 8) % 3; // circle, triangle, square
    let r = (0.25 + 0.07 * cue.kick) * narrow * (show.section === 'buildup' ? lerp(1.3, 0.55, show.buildup) : 1);
    const a = frac * TAU;
    if (shape > 0) {
      const seg = TAU / (shape + 2);
      r *= (shape === 1 ? 0.72 : 0.85) / Math.cos((a % seg) - seg * 0.5);
    }
    out.set(Math.cos(a + spin) * r, -0.02 + Math.sin(a + spin) * r, 1);
  };

  /** A cage in the middle of the room: bars from the truss and from both walls, in one plane that faces the DJ */
  latticeGrid({ beat, cue, m, jit }: LookArgs): void {
    const step = Math.floor(beat * (cue.stepRate < 1 ? 0.5 : 1));
    const uprights = step % 4 !== 1, rungs = step % 4 !== 0;
    const lean = Math.sin(snapPhase(beat, 1) * Math.PI * 0.25) * 0.28 + jit;
    if (uprights) for (let k = 0; k < TRUSS_NEAR.length; k++) {
      this.emitRay(TRUSS_NEAR[k], lean, -1, 0, this.cA, m * ((k + step) % 4 === 0 ? 1.35 : 0.8), 0.013, k);
      this.emitRay(TRUSS_NEAR[k], -lean, -1, 0, this.cA, m * 0.7, 0.011, 20 + k);
    }
    if (rungs) for (let k = 0; k < WALLS.length; k++) {
      const left = k < WALL_ROWS;
      this.emitRay(WALLS[k], left ? 1 : -1, (left ? 1 : -1) * lean * 0.35, 0, this.cB, m * 1.05, 0.013, 50 + k);
    }
  }

  /** One beam hits the mirror ball and shatters into the whole room */
  mirrorBurst({ beat, show, cue, m, jit }: LookArgs): void {
    const calm = show.section === 'breakdown';
    const spin = beat * (calm ? 0.05 : 0.2) + (calm ? 0 : Math.floor(beat) * 0.7) + jit * 2;
    const n = calm ? 26 : 64;
    this.emitTo(PROJECTORS[4], MIRROR_BALL, this.cB, m * 1.3, 0.02);
    this.emitTo(PROJECTORS[8], MIRROR_BALL, this.cB, m * 1.3, 0.02);
    for (let k = 0; k < n; k++) {
      // evenly spread over the sphere, so there is no pole and no seam
      const y = 1 - (2 * k + 1) / n;
      const ring = Math.sqrt(1 - y * y);
      const a = k * 2.39996 + spin;
      const twinkle = calm ? 0.35 + 0.65 * Math.pow(0.5 + 0.5 * Math.sin(beat * 0.4 + k * 1.9), 2) : 0.5 + 0.6 * cue.kick;
      this.emitRay(MIRROR_BALL, Math.cos(a) * ring, y * 0.9, Math.sin(a) * ring, k % 2 === 0 ? this.cA : this.cB, m * twinkle, 0.011, k);
    }
  }

  /** Single shots, a new pair on every 1/16. Hard, fast and with a lot of black */
  beamChase({ beat, cue, m, jit }: LookArgs): void {
    const t = beat * cue.stepRate;
    for (let back = 0; back < 3; back++) {
      const step = Math.floor(t) - back;
      const age = t - step;
      const env = Math.exp(-age * 1.1);
      const col = (step & 3) === 0 ? this.cB : this.cA;
      for (let j = 0; j < 4; j++) {
        const h = hash21(step * 1.7 + j * 31.1, 4.2), g = hash21(step * 2.3 + j * 17.9, 9.7);
        const side = j % 2 === 0 ? 1 : -1;
        // left and right always mirror each other, so chance still looks like design
        const base = hash21(step * 1.7 + (j >> 1) * 31.1, 4.2);
        if (j < 2) for (let k = 0; k < 4; k++) this.emitRay(PROJECTORS[j === 0 ? 7 : 9], side * (base * 0.95 - 0.25 + k * 0.05) + jit, 0.05 + base * 0.32 + k * 0.012, 1, col, m * env * 1.5, 0.014, step + k);
        else this.emitRay(TRUSS_NEAR[Math.floor(h * TRUSS_NEAR.length)], (g - 0.5) * 0.9, -1, -0.5 * g, col, m * env * 1.4, 0.014, step + j);
      }
    }
  }

  /** Prisms on the back wall: each splits its beam into two rings of petals that turn against each other and jump open on the kick */
  prismSpin({ beat, cue, m, jit, narrow }: LookArgs): void {
    const spin = beat * Math.PI * 0.25 + jit * 3;
    const open = (0.2 + 0.1 * Math.sin(snapPhase(beat, 1) * Math.PI * 0.5) + 0.06 * cue.kick) * narrow;
    for (let pi = 7; pi <= 9; pi++) {
      const dir = pi === 8 ? -1 : 1;
      const cx = (8 - pi) * 0.12;
      for (let ring = 0; ring < 2; ring++) {
        const n = ring === 0 ? 9 : 5;
        const r = ring === 0 ? open : open * 0.32;
        for (let k = 0; k < n; k++) {
          const a = (k / n) * TAU + spin * dir * (ring === 0 ? 1 : -1.6);
          this.emitRay(PROJECTORS[pi], cx + Math.cos(a) * r, 0.12 + Math.sin(a) * r, 1, ring === 0 ? this.cA : this.cB, m * (ring === 0 ? 1 : 0.85), 0.011, pi * 30 + ring * 9 + k);
        }
      }
    }
  }

  /** Lasers on the LED ring aim down with a twist and weave an hourglass over the dance floor */
  ringVortex({ beat, cue, m, jit, narrow }: LookArgs): void {
    const twist = 1.35 * Math.sin(snapPhase(beat, 2) * Math.PI * 0.25);
    const inward = lerp(0.05, 0.62, 0.5 + 0.5 * Math.cos(snapPhase(beat, 4) * Math.PI * 0.25)) * narrow;
    for (let k = 0; k < RING_EMITTERS; k++) {
      const a = (k / RING_EMITTERS) * TAU;
      const c = Math.cos(a), s = Math.sin(a);
      this.tmpPos.set(c * VENUE.ring.r, -0.15, s * VENUE.ring.r).applyMatrix4(sharedRing.matrix);
      this.tmpSide.set(-c * inward, -1, -s * inward).transformDirection(sharedRing.matrix);
      this.tmpAxis.set(-s, 0, c).transformDirection(sharedRing.matrix);
      const wx = this.tmpAxis.x, wz = this.tmpAxis.z, dx = this.tmpSide.x, dy = this.tmpSide.y, dz = this.tmpSide.z;
      const on = 0.75 + 0.5 * cue.kick;
      this.emitRay(this.tmpPos, dx + wx * twist * 0.6 + jit, dy, dz + wz * twist * 0.6, this.cA, m * on, 0.013, k);
      this.emitRay(this.tmpPos, dx * 0.4 - wx * twist, dy, dz * 0.4 - wz * twist, this.cB, m * on * 0.8, 0.011, 40 + k);
    }
  }

  /** Straight beams falling from two trusses, a new random pattern on every 1/8 */
  crowdRain({ beat, cue, m, jit }: LookArgs): void {
    const t = beat * Math.max(0.5, cue.stepRate * 0.5);
    const step = Math.floor(t);
    const env = cue.stepRate < 1 ? 0.8 : Math.exp(-(t - step) * 1.0);
    for (let k = 0; k < TRUSS_NEAR.length; k++) {
      const near = hash21(k * 3.1, step * 1.7), far = hash21(k * 5.3 + 40, step * 2.9);
      if (near > 0.52) this.emitRay(TRUSS_NEAR[k], jit, -1, -0.04, near > 0.86 ? this.cB : this.cA, m * env * 1.45, 0.017, k);
      if (far > 0.45) this.emitRay(TRUSS_FAR[k], jit, -1, 0, far > 0.8 ? this.cA : this.cB, m * env * 1.2, 0.017, 30 + k);
    }
  }

  /** a beam through the edge of a small circle of radius r around the point where the bundle meets */
  private aimAtKnot(e: Emitter, a: number, r: number, y: number, z: number, col: THREE.Color, intensity: number, seed: number): void {
    this.emitRay(e, Math.cos(a) * r - e.x, y + Math.sin(a) * r * 0.6 - e.y, z + Math.sin(a * 0.7) * r * 0.4 - e.z, col, intensity, 0.012, seed);
  }

  private emitTo(from: Emitter, to: Emitter, col: THREE.Color, intensity: number, radius: number): void {
    const before = this.rayCount;
    this.emitRay(from, to.x - from.x, to.y - from.y, to.z - from.z, col, intensity, radius, 7);
    if (this.rayCount === before) return;
    // it ends at the target, not at the wall behind it
    const e = this.aRayEnd.array as Float32Array, d = this.aDotPos.array as Float32Array;
    const o = before * 4;
    e[o] = to.x; e[o + 1] = to.y; e[o + 2] = to.z;
    const dot = (this.dotCount - 1) * 4;
    if (dot >= 0) { d[dot] = to.x; d[dot + 1] = to.y; d[dot + 2] = to.z; d[dot + 3] = 0.4; }
  }

  private commitBuffers(): void {
    (this.rayMesh.geometry as THREE.InstancedBufferGeometry).instanceCount = this.rayCount;
    if (this.rayCount > 0) {
      upload(this.aRayStart, this.rayCount * 4);
      upload(this.aRayEnd, this.rayCount * 4);
      upload(this.aRayColor, this.rayCount * 4);
    }

    (this.dotMesh.geometry as THREE.InstancedBufferGeometry).instanceCount = this.dotCount;
    if (this.dotCount > 0) {
      upload(this.aDotPos, this.dotCount * 4);
      upload(this.aDotColor, this.dotCount * 4);
    }

    this.sheetMesh.geometry.setDrawRange(0, this.sheetQuadCount * 6);
    if (this.sheetQuadCount > 0) {
      const verts = this.sheetQuadCount * 4;
      upload(this.sheetPos, verts * 3);
      upload(this.sheetUv, verts * 2);
      upload(this.sheetOrigin, verts * 3);
      upload(this.sheetColor, verts * 4);
      upload(this.sheetParams, verts * 4);
    }
  }

  dispose(): void {
    this.housingMesh?.geometry.dispose();
    (this.housingMesh?.material as THREE.Material | undefined)?.dispose();
    this.rayMesh?.geometry.dispose();
    this.rayMat?.dispose();
    this.sheetMesh?.geometry.dispose();
    this.sheetMat?.dispose();
    this.dotMesh?.geometry.dispose();
    this.dotMat?.dispose();
    this.group.removeFromParent();
  }
}

/** sends only the part of a buffer that is used this frame */
function upload(a: THREE.BufferAttribute, count: number): void {
  a.clearUpdateRanges();
  a.addUpdateRange(0, count);
  a.needsUpdate = true;
}

interface LookArgs { beat: number; show: ShowState; cue: CueFrame; m: number; jit: number; narrow: number; lift: number }

const LOOKS: Record<Exclude<LaserLook, 'off'>, (this: LaserSystem, args: LookArgs) => void> = {
  lonely_beams: LaserSystem.prototype.lonelyBeams,
  liquid_sky: LaserSystem.prototype.liquidSky,
  finger_fan: LaserSystem.prototype.fingerFan,
  wave_comb: LaserSystem.prototype.waveComb,
  wiper_blades: LaserSystem.prototype.wiperBlades,
  laser_harp: LaserSystem.prototype.laserHarp,
  scanning_curtain: LaserSystem.prototype.scanningCurtain,
  converging_bundle: LaserSystem.prototype.convergingBundle,
  crossing_fans: LaserSystem.prototype.crossingFans,
  tunnel_cone: LaserSystem.prototype.tunnelCone,
  lattice_grid: LaserSystem.prototype.latticeGrid,
  mirror_burst: LaserSystem.prototype.mirrorBurst,
  beam_chase: LaserSystem.prototype.beamChase,
  prism_spin: LaserSystem.prototype.prismSpin,
  ring_vortex: LaserSystem.prototype.ringVortex,
  crowd_rain: LaserSystem.prototype.crowdRain,
};
