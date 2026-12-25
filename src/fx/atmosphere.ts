/**
 * LOW ROLLING STAGE FOG & BEAM-REACTIVE DUST MOTES
 *
 * 1. Low-Lying Stage Fog (LAYER_SOFT, 1 instanced draw call):
 *    - 110 soft billowing mist sheets hugging the stage floor and spilling over the stage front lip
 *      toward the crowd barrier. Lit dynamically via DR_LIGHTING_PARS so it glows richly with the show.
 *
 * 2. Atmospheric Dust Motes (LAYER_CRISP, 1 instanced draw call):
 *    - 2,400 drifting dust & haze particles floating across the club and near the DJ POV.
 *    - Samples both StageLighting's pool map (`uDrPool`) AND up to 16 live beams from `sharedBeamField`
 *      so motes stay dark in shadow and sparkle vividly whenever a moving-head beam, floor shaft, or
 *      strobe passes through them!
 */
import * as THREE from 'three';
import type { ShowState, StageContext } from '../core/types';
import { VENUE } from '../core/venue';
import { DR_LIGHTING_PARS } from '../render/lighting';
import { DR_DEPTH_PARS, LAYER_CRISP, LAYER_SOFT } from '../render/pipeline';
import { clamp01, hash11, hash21 } from '../lights/math';
import { sharedBeamField } from '../lights/shared';

const FOG_COUNT = 68;
const MOTE_COUNT = 2400;
const GPU_BEAM_SLOTS = 16;

const FOG_VERT = /* glsl */ `
attribute vec4 iHomeSize;   // xyz = home center, w = radius
attribute vec4 iMeta;       // x = seed, y = driftSpeed, z = isSpill (0 stage, 1 front spill), w = baseOpacity

uniform float uTime;
uniform float uBlow;        // 0..1 outward push during drops / CO2 blasts

varying vec2 vUv;
varying vec3 vWorldPos;
varying vec2 vSeedOp;
varying float vViewDist;

void main() {
  vUv = position.xy * 0.5 + 0.5;
  float seed = iMeta.x;
  float spd = iMeta.y;
  float isSpill = iMeta.z;

  // Deterministic rolling fog drift across stage and spilling slowly forward toward -Z
  float t = uTime * spd + seed * 31.7;
  vec3 center = iHomeSize.xyz;
  center.x += sin(t * 0.45 + seed * 6.28) * 1.15;
  center.z += cos(t * 0.35 + seed * 9.1) * 0.85 - uBlow * (0.65 + isSpill * 1.1);
  center.y += sin(t * 0.6 + seed * 4.3) * 0.14 + uBlow * 0.18;

  // Camera-facing softly tilted horizontal-ish mist cloud so it looks lush from both POV and drone!
  vec3 camRight = vec3(viewMatrix[0][0], viewMatrix[1][0], viewMatrix[2][0]);
  vec3 camUp = vec3(viewMatrix[0][1], viewMatrix[1][1], viewMatrix[2][1]);
  // Flatten strongly vertically so chilled dry-ice mist genuinely hugs the stage deck knees!
  float r = iHomeSize.w * (1.0 + uBlow * 0.14);
  vec3 wp = center + camRight * (position.x * r * 1.35) + camUp * (position.y * r * 0.34);

  vec4 mvPos = viewMatrix * vec4(wp, 1.0);
  vWorldPos = wp;
  vViewDist = -mvPos.z;
  vSeedOp = vec2(seed, iMeta.w);
  gl_Position = projectionMatrix * mvPos;
}
`;

const FOG_FRAG = /* glsl */ `
precision highp float;
${DR_LIGHTING_PARS}
${DR_DEPTH_PARS}

uniform float uTime;
uniform float uMaster;

varying vec2 vUv;
varying vec3 vWorldPos;
varying vec2 vSeedOp;
varying float vViewDist;

float hash2(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
float vnoise(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(hash2(i), hash2(i + vec2(1.0, 0.0)), u.x),
    mix(hash2(i + vec2(0.0, 1.0)), hash2(i + vec2(1.0, 1.0)), u.x),
    u.y
  );
}

void main() {
  if (uMaster <= 0.01) discard;
  vec2 p = vUv * 2.0 - 1.0;
  float r2 = dot(p, p);
  if (r2 >= 1.0) discard;

  float seed = vSeedOp.x;
  vec2 np = p * 2.1 + vec2(uTime * 0.16 + seed * 11.3, -uTime * 0.11 + seed * 7.7);
  float n = vnoise(np) * 0.65 + vnoise(np * 2.3 - vec2(uTime * 0.22, 0.0)) * 0.35;
  float shape = pow(1.0 - r2, 1.65) * smoothstep(0.18, 0.85, n);

  float depthFade = drSoftFade(vViewDist, 0.95);
  // Keep clear line-of-sight right in front of the DJ camera lens
  float camFade = smoothstep(2.4, 5.2, vViewDist);
  float alpha = clamp(shape * vSeedOp.y * depthFade * camFade * uMaster, 0.0, 0.24);
  if (alpha <= 0.002) discard;

  // Moody saturated low mist: attenuate harsh white strobe washout on ground fog
  vec3 lit = (uDrAmbient + uDrWash[0] * 0.32 + uDrWash[1] * 0.28 + uDrWash[2] * 0.24 + uDrWash[3] * 0.24 + uDrStrobe * 0.18) * 0.72;
  vec3 pool; float focus;
  drPoolDirection(vWorldPos, pool, focus);
  lit += pool * 0.35 + uDrHaze.rgb * 1.2;
  lit = min(lit, vec3(1.15));
  lit = drApplyHaze(lit, vWorldPos);

  gl_FragColor = vec4(lit * alpha, alpha);
}
`;

const MOTE_VERT = /* glsl */ `
attribute vec4 iHomeSize;   // xyz = home position, w = particle radius
attribute vec4 iDriftSeed;  // xyz = drift freqs, w = seed

${DR_LIGHTING_PARS}

uniform float uTime;
uniform float uMaster;
uniform int uBeamCount;
uniform vec4 uBeamOriginCos[${GPU_BEAM_SLOTS}];
uniform vec4 uBeamDirRange[${GPU_BEAM_SLOTS}];
uniform vec4 uBeamColorInt[${GPU_BEAM_SLOTS}];

varying vec2 vUv;
varying vec3 vColor;
varying float vViewDist;

void main() {
  vUv = position.xy * 0.5 + 0.5;
  float seed = iDriftSeed.w;

  // Lazy turbulent 3D air-current drift, 100% deterministic from uTime
  vec3 wp = iHomeSize.xyz;
  wp.x += sin(uTime * iDriftSeed.x + seed * 17.3) * 0.75 + cos(uTime * 0.19 + seed * 5.1) * 0.45;
  wp.y += cos(uTime * iDriftSeed.y + seed * 23.1) * 0.45 + sin(uTime * 0.23 + seed * 8.7) * 0.25;
  wp.z += sin(uTime * iDriftSeed.z + seed * 11.9) * 0.75;

  // Evaluate direct illumination at this mote from:
  //   1) Shared pool lightmap (all 32 overhead truss beams + gobos!)
  vec3 poolIrr;
  float poolFocus;
  drPoolDirection(wp, poolIrr, poolFocus);
  vec3 beamLit = poolIrr * (1.25 + 1.45 * poolFocus);

  //   2) Direct 3D cone test against active floor/balcony/hero beams from sharedBeamField!
  for (int i = 0; i < ${GPU_BEAM_SLOTS}; i++) {
    if (i >= uBeamCount) break;
    vec3 o = uBeamOriginCos[i].xyz;
    float cosA = uBeamOriginCos[i].w;
    vec3 d = uBeamDirRange[i].xyz;
    float rng = uBeamDirRange[i].w;
    vec3 toM = wp - o;
    float dist = length(toM);
    if (dist > 0.2 && dist < rng) {
      float cd = dot(toM / dist, d);
      float inCone = smoothstep(cosA - 0.025, cosA + 0.035, cd);
      if (inCone > 0.001) {
        float att = 1.0 / (1.0 + dist * dist * 0.015);
        beamLit += uBeamColorInt[i].rgb * (uBeamColorInt[i].w * inCone * att * 2.8);
      }
    }
  }

  //   3) Restrained ambient/strobe catch so motes glow primarily INSIDE active beams (never white snowballs on strobes)
  vec3 totalLit = beamLit + uDrStrobe * 0.22 + uDrWash[0] * 0.03 + uDrWash[1] * 0.03;
  float lum = max(totalLit.r, max(totalLit.g, totalLit.b));

  // Cull dark motes in shadow so only illuminated dust in beams sparkles!
  if (lum < 0.08 || uMaster <= 0.01) {
    gl_Position = vec4(0.0, 0.0, 2.0, 1.0);
    vColor = vec3(0.0);
    vViewDist = 1.0;
    return;
  }

  // Subtle delicate sparkle shimmer as mote tumbles in air
  float twinkle = 0.65 + 0.45 * sin(uTime * (3.5 + fract(seed * 7.1) * 4.0) + seed * 41.3);

  vec4 mvPos = viewMatrix * vec4(wp, 1.0);
  vViewDist = -mvPos.z;

  // Keep motes razor-delicate (1.5-3 px) and cap angular size near the camera lens
  float distFade = smoothstep(1.2, 2.8, vViewDist) * smoothstep(38.0, 14.0, vViewDist);
  float baseSz = clamp(iHomeSize.w, vViewDist * 0.0012, vViewDist * 0.0034);
  float sz = baseSz * (0.85 + 0.28 * min(lum, 1.8));
  mvPos.xy += position.xy * sz;

  vColor = min(totalLit, vec3(3.2)) * (twinkle * distFade * uMaster * 1.25);
  gl_Position = projectionMatrix * mvPos;
}
`;

const MOTE_FRAG = /* glsl */ `
precision highp float;
${DR_DEPTH_PARS}

varying vec2 vUv;
varying vec3 vColor;
varying float vViewDist;

void main() {
  vec2 p = vUv * 2.0 - 1.0;
  float r2 = dot(p, p);
  if (r2 >= 1.0) discard;
  float dotShape = exp(-r2 * 10.5) * (1.0 - r2);
  float occ = drSoftFade(vViewDist, 0.32);
  vec3 col = vColor * (dotShape * occ);
  if (max(col.r, max(col.g, col.b)) < 0.003) discard;
  gl_FragColor = vec4(col, 1.0);
}
`;

export class AtmosphereSystem {
  private readonly group = new THREE.Group();
  private fogMesh!: THREE.Mesh;
  private fogMat!: THREE.ShaderMaterial;
  private moteMesh!: THREE.Mesh;
  private moteMat!: THREE.ShaderMaterial;

  private readonly beamOriginUniforms: THREE.Vector4[] = [];
  private readonly beamDirUniforms: THREE.Vector4[] = [];
  private readonly beamColorUniforms: THREE.Vector4[] = [];

  constructor() {
    for (let i = 0; i < GPU_BEAM_SLOTS; i++) {
      this.beamOriginUniforms.push(new THREE.Vector4());
      this.beamDirUniforms.push(new THREE.Vector4());
      this.beamColorUniforms.push(new THREE.Vector4());
    }
  }

  init(ctx: StageContext): void {
    const quad = new THREE.PlaneGeometry(2, 2);

    // ─── 1. Low Rolling Stage Fog (LAYER_SOFT, 1 draw call) ───
    const fogGeom = new THREE.InstancedBufferGeometry();
    fogGeom.index = quad.index;
    fogGeom.attributes.position = quad.attributes.position;
    fogGeom.instanceCount = FOG_COUNT;
    fogGeom.boundingSphere = new THREE.Sphere(new THREE.Vector3(0, 1.5, -1), 20);

    const fogHome = new Float32Array(FOG_COUNT * 4);
    const fogMeta = new Float32Array(FOG_COUNT * 4);

    for (let i = 0; i < FOG_COUNT; i++) {
      const r0 = hash11(i * 1.91 + 0.5);
      const r1 = hash11(i * 3.73 + 2.1);
      const r2 = hash11(i * 5.17 + 6.9);
      const r3 = hash21(i, 13.7);
      const isSpill = i >= 40 ? 1 : 0;

      let x: number, y: number, z: number, radius: number, op: number;
      if (isSpill === 0) {
        // Low chilled mist hugging the stage deck knees (keeps crowd view crisp!)
        x = (r0 * 2 - 1) * (VENUE.stageHalfW - 0.6);
        z = VENUE.stageFrontZ + 0.25 + r1 * (VENUE.stageBackZ - VENUE.stageFrontZ - 1.0);
        y = VENUE.stageY + 0.14 + r2 * 0.26;
        radius = 1.45 + r3 * 1.35;
        op = 0.065 + r2 * 0.055;
      } else {
        // Cascading chill fog spilling off the stage lip down toward the front row barrier
        x = (r0 * 2 - 1) * (VENUE.stageHalfW + 1.0);
        const spillDist = r1 * 3.6;
        z = VENUE.stageFrontZ - spillDist;
        y = Math.max(0.22, VENUE.stageY - 0.18 - spillDist * 0.36 + r2 * 0.22);
        radius = 1.65 + r3 * 1.35;
        op = 0.06 + (1 - r1) * 0.055;
      }

      const o4 = i * 4;
      fogHome[o4] = x;
      fogHome[o4 + 1] = y;
      fogHome[o4 + 2] = z;
      fogHome[o4 + 3] = radius;

      fogMeta[o4] = hash11(i * 9.3);
      fogMeta[o4 + 1] = 0.45 + r3 * 0.55;
      fogMeta[o4 + 2] = isSpill;
      fogMeta[o4 + 3] = op;
    }

    fogGeom.setAttribute('iHomeSize', new THREE.InstancedBufferAttribute(fogHome, 4));
    fogGeom.setAttribute('iMeta', new THREE.InstancedBufferAttribute(fogMeta, 4));

    this.fogMat = new THREE.ShaderMaterial({
      vertexShader: FOG_VERT,
      fragmentShader: FOG_FRAG,
      uniforms: {
        ...ctx.lighting.uniforms,
        ...ctx.depth,
        uTime: { value: 0 },
        uBlow: { value: 0 },
        uMaster: { value: 1 },
      },
      transparent: true,
      depthTest: false,
      depthWrite: false,
      blending: THREE.CustomBlending,
      blendEquation: THREE.AddEquation,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.OneMinusSrcAlphaFactor,
    });
    this.fogMesh = new THREE.Mesh(fogGeom, this.fogMat);
    this.fogMesh.frustumCulled = false;
    this.fogMesh.renderOrder = 16;
    this.fogMesh.layers.set(LAYER_SOFT);
    this.group.add(this.fogMesh);

    // ─── 2. Beam-Reactive Dust Motes (LAYER_CRISP, 1 draw call) ───
    const moteGeom = new THREE.InstancedBufferGeometry();
    moteGeom.index = quad.index;
    moteGeom.attributes.position = quad.attributes.position;
    moteGeom.instanceCount = MOTE_COUNT;
    moteGeom.boundingSphere = new THREE.Sphere(new THREE.Vector3(0, 5.5, -16), 45);

    const moteHome = new Float32Array(MOTE_COUNT * 4);
    const moteDrift = new Float32Array(MOTE_COUNT * 4);

    for (let i = 0; i < MOTE_COUNT; i++) {
      const r0 = hash11(i * 1.23 + 0.4);
      const r1 = hash11(i * 2.89 + 4.7);
      const r2 = hash11(i * 4.61 + 8.3);
      const r3 = hash21(i, 23.1);

      let x: number, y: number, z: number;
      if (i < 900) {
        // Near-field dense atmospheric motes around stage & front crowd (great in POV!)
        x = (r0 * 2 - 1) * 12.5;
        y = 1.6 + r1 * 7.6;
        z = 3.5 - r2 * 18.0;
      } else {
        // Full club hall motes catching truss & balcony beams
        x = (r0 * 2 - 1) * 17.5;
        y = 1.4 + r1 * 9.5;
        z = -2.0 - r2 * 35.0;
      }

      const o4 = i * 4;
      moteHome[o4] = x;
      moteHome[o4 + 1] = y;
      moteHome[o4 + 2] = z;
      moteHome[o4 + 3] = 0.0055 + r3 * 0.0065;

      moteDrift[o4] = 0.25 + r0 * 0.45;
      moteDrift[o4 + 1] = 0.20 + r1 * 0.40;
      moteDrift[o4 + 2] = 0.22 + r2 * 0.42;
      moteDrift[o4 + 3] = hash11(i * 13.7 + 1.9);
    }

    moteGeom.setAttribute('iHomeSize', new THREE.InstancedBufferAttribute(moteHome, 4));
    moteGeom.setAttribute('iDriftSeed', new THREE.InstancedBufferAttribute(moteDrift, 4));

    this.moteMat = new THREE.ShaderMaterial({
      vertexShader: MOTE_VERT,
      fragmentShader: MOTE_FRAG,
      uniforms: {
        ...ctx.lighting.uniforms,
        ...ctx.depth,
        uTime: { value: 0 },
        uMaster: { value: 1 },
        uBeamCount: { value: 0 },
        uBeamOriginCos: { value: this.beamOriginUniforms },
        uBeamDirRange: { value: this.beamDirUniforms },
        uBeamColorInt: { value: this.beamColorUniforms },
      },
      transparent: true,
      depthTest: false,
      depthWrite: false,
      blending: THREE.CustomBlending,
      blendEquation: THREE.AddEquation,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.OneFactor,
    });
    this.moteMesh = new THREE.Mesh(moteGeom, this.moteMat);
    this.moteMesh.frustumCulled = false;
    this.moteMesh.renderOrder = 22;
    this.moteMesh.layers.set(LAYER_CRISP);
    this.group.add(this.moteMesh);

    ctx.scene.add(this.group);
    this.onQualityChanged(ctx);
  }

  onQualityChanged(ctx: StageContext): void {
    const fg = this.fogMesh?.geometry as THREE.InstancedBufferGeometry | undefined;
    const mg = this.moteMesh?.geometry as THREE.InstancedBufferGeometry | undefined;
    if (fg) fg.instanceCount = ctx.quality.preset === 'low' ? 64 : FOG_COUNT;
    if (mg) mg.instanceCount = ctx.quality.preset === 'low' ? 1100 : ctx.quality.preset === 'medium' ? 1700 : MOTE_COUNT;
  }

  update(show: ShowState, co2Blow: number): void {
    const on = (1 - show.blackout) * (show.manual.blackout ? 0 : 1);

    // ─── Low Stage Fog ───
    const fogPresence = show.section === 'silence' ? 0.22 : show.section === 'breakdown' ? 1.0 : 0.82;
    this.fogMat.uniforms.uTime.value = show.time;
    this.fogMat.uniforms.uBlow.value = clamp01(co2Blow + show.dropEnergy * 0.4);
    this.fogMat.uniforms.uMaster.value = fogPresence * on;

    // ─── Dust Motes ───
    this.moteMat.uniforms.uTime.value = show.time;
    this.moteMat.uniforms.uMaster.value = on;

    // Upload up to 16 active beams (prioritising upward floor & balcony beams not in the downward pool map!)
    let uploaded = 0;
    if (Math.abs(sharedBeamField.frameTime - show.time) < 0.05 && sharedBeamField.count > 0) {
      const total = sharedBeamField.count;
      // First pass: pick beams pointing upward / horizontally (floor & balcony beams)
      for (let i = 0; i < total && uploaded < GPU_BEAM_SLOTS; i++) {
        const o = i * 4;
        if (sharedBeamField.dirRange[o + 1] > -0.15) {
          this.beamOriginUniforms[uploaded].set(
            sharedBeamField.originCos[o], sharedBeamField.originCos[o + 1],
            sharedBeamField.originCos[o + 2], sharedBeamField.originCos[o + 3],
          );
          this.beamDirUniforms[uploaded].set(
            sharedBeamField.dirRange[o], sharedBeamField.dirRange[o + 1],
            sharedBeamField.dirRange[o + 2], sharedBeamField.dirRange[o + 3],
          );
          this.beamColorUniforms[uploaded].set(
            sharedBeamField.colorInt[o], sharedBeamField.colorInt[o + 1],
            sharedBeamField.colorInt[o + 2], sharedBeamField.colorInt[o + 3],
          );
          uploaded++;
        }
      }
      // Second pass: fill any remaining slots with brightest overhead truss beams
      for (let i = 0; i < total && uploaded < GPU_BEAM_SLOTS; i += 2) {
        const o = i * 4;
        if (sharedBeamField.dirRange[o + 1] <= -0.15) {
          this.beamOriginUniforms[uploaded].set(
            sharedBeamField.originCos[o], sharedBeamField.originCos[o + 1],
            sharedBeamField.originCos[o + 2], sharedBeamField.originCos[o + 3],
          );
          this.beamDirUniforms[uploaded].set(
            sharedBeamField.dirRange[o], sharedBeamField.dirRange[o + 1],
            sharedBeamField.dirRange[o + 2], sharedBeamField.dirRange[o + 3],
          );
          this.beamColorUniforms[uploaded].set(
            sharedBeamField.colorInt[o], sharedBeamField.colorInt[o + 1],
            sharedBeamField.colorInt[o + 2], sharedBeamField.colorInt[o + 3],
          );
          uploaded++;
        }
      }
    }
    this.moteMat.uniforms.uBeamCount.value = uploaded;
  }

  dispose(): void {
    this.fogMesh?.geometry.dispose();
    this.fogMat?.dispose();
    this.moteMesh?.geometry.dispose();
    this.moteMat?.dispose();
    this.group.removeFromParent();
  }
}

