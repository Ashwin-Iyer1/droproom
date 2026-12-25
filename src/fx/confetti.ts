/**
 * CONFETTI CANNONS & FALLING FOIL (4,000 Pieces, 1 Instanced Draw Call)
 *
 * - ~4,000 tumbling metallic & vibrant foil pieces launched on `confetti` events & drops.
 * - 100% GPU-evaluated analytical aerodynamic physics from `uAge = show.time - triggerTime`:
 *   explosive cannon launch -> rapid air-drag stall -> slow fluttering descent over ~15 s.
 * - Includes booth-flank cannons so foreground pieces drift right past the first-person DJ camera!
 * - Lit cleanly on Layer 0 through DR_LIGHTING_PARS (drDiffuse + metallic drSpecular + drApplyHaze).
 */
import * as THREE from 'three';
import type { ShowState, StageContext } from '../core/types';
import { VENUE } from '../core/venue';
import { DR_LIGHTING_PARS } from '../render/lighting';
import { hash11, hash21, TAU } from '../lights/math';

const MAX_CONFETTI = 4000;
export const CONFETTI_DURATION = 16.5;

const CONFETTI_VERT = /* glsl */ `
attribute vec4 iOriginDrag;   // xyz = cannon origin, w = aerodynamic drag coeff
attribute vec4 iInitVelFall;  // xyz = initial cannon velocity, w = terminal fall speed (positive)
attribute vec4 iSeedSize;     // x = phase seed, y = tumble freq, z = color slot (0..4), w = scale

uniform float uAge;
uniform float uTime;
uniform vec3 uColA;
uniform vec3 uColB;
uniform vec3 uColC;

varying vec3 vWorldPos;
varying vec3 vWorldNormal;
varying vec3 vAlbedo;
varying float vMetal;
varying float vFade;

void main() {
  float delay = fract(iSeedSize.x * 7.31) * 0.45;
  float age = uAge - delay;
  if (age <= 0.0 || age >= ${CONFETTI_DURATION.toFixed(1)}) {
    gl_Position = vec4(0.0, 0.0, 2.0, 1.0);
    vWorldPos = vec3(0.0);
    vWorldNormal = vec3(0.0, 1.0, 0.0);
    vAlbedo = vec3(1.0);
    vMetal = 0.5;
    vFade = 0.0;
    return;
  }

  float drag = iOriginDrag.w;
  float expDrag = exp(-age * drag);
  float dragIntegral = (1.0 - expDrag) / drag;

  // Analytical cannon burst + rapid air drag + slow fluttering terminal fall
  vec3 pos = iOriginDrag.xyz + iInitVelFall.xyz * dragIntegral;
  float vTerm = iInitVelFall.w;
  float settle = smoothstep(0.0, 1.6, age);
  pos.y -= vTerm * (age - (1.0 - exp(-age * 1.4)) / 1.4);

  // Sideways paper-flutter glide (classic confetti drift in club air currents)
  float seed = iSeedSize.x;
  float freq = iSeedSize.y;
  float sway = settle * (0.45 + 0.35 * sin(seed * 19.1));
  pos.x += sin(age * freq + seed * 6.28318) * sway + cos(age * 0.42 + seed * 11.3) * 0.55 * settle;
  pos.z += cos(age * freq * 0.83 + seed * 13.7) * sway - age * 0.16 * settle;

  // Hide once settled onto the floor
  if (pos.y < 0.05) {
    gl_Position = vec4(0.0, 0.0, 2.0, 1.0);
    vWorldPos = pos;
    vWorldNormal = vec3(0.0, 1.0, 0.0);
    vAlbedo = vec3(1.0);
    vMetal = 0.5;
    vFade = 0.0;
    return;
  }

  // Dual-axis fluttering tumble rotation
  float a1 = age * freq * 2.4 + seed * 17.0;
  float a2 = age * freq * 1.7 + seed * 29.0;
  float a3 = age * 1.1 + seed * 7.0;

  float c1 = cos(a1), s1 = sin(a1);
  float c2 = cos(a2), s2 = sin(a2);
  float c3 = cos(a3), s3 = sin(a3);

  mat3 rx = mat3(1.0, 0.0, 0.0,  0.0, c1, -s1,  0.0, s1, c1);
  mat3 ry = mat3(c2, 0.0, s2,    0.0, 1.0, 0.0, -s2, 0.0, c2);
  mat3 rz = mat3(c3, -s3, 0.0,   s3, c3, 0.0,   0.0, 0.0, 1.0);
  mat3 rot = rz * ry * rx;

  float sz = iSeedSize.w * smoothstep(0.0, 0.08, age) * smoothstep(${CONFETTI_DURATION.toFixed(1)}, ${(CONFETTI_DURATION - 1.5).toFixed(1)}, age);
  vec3 localP = rot * (position * sz);
  vec3 wp = pos + localP;
  vec3 wn = normalize(rot * normal);

  // Palette-harmonised + metallic gold & silver foil pieces
  float slot = iSeedSize.z;
  vec3 col = uColA;
  float metal = 0.45;
  if (slot < 1.0) { col = mix(uColA, vec3(1.0), 0.18); metal = 0.35; }
  else if (slot < 2.0) { col = mix(uColB, vec3(1.0), 0.18); metal = 0.35; }
  else if (slot < 3.0) { col = mix(uColC, vec3(1.0), 0.18); metal = 0.40; }
  else if (slot < 4.0) { col = vec3(1.0, 0.82, 0.36); metal = 0.92; } // gold foil
  else { col = vec3(0.95, 0.97, 1.0); metal = 0.92; }                  // silver mylar

  vWorldPos = wp;
  vWorldNormal = wn;
  vAlbedo = col;
  vMetal = metal;
  vFade = 1.0;

  gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
}
`;

const CONFETTI_FRAG = /* glsl */ `
precision highp float;
${DR_LIGHTING_PARS}

varying vec3 vWorldPos;
varying vec3 vWorldNormal;
varying vec3 vAlbedo;
varying float vMetal;
varying float vFade;

void main() {
  if (vFade <= 0.01) discard;
  vec3 n = normalize(gl_FrontFacing ? vWorldNormal : -vWorldNormal);
  vec3 v = normalize(cameraPosition - vWorldPos);

  // Lit authentically through the shared stage rig (washes, pools, strobes)
  vec3 diff = drDiffuse(vWorldPos, n);
  vec3 spec = drSpecular(vWorldPos, n, v, mix(0.38, 0.14, vMetal));
  vec3 f0 = mix(vec3(0.05), vAlbedo, vMetal);
  vec3 col = diff * vAlbedo * mix(1.05, 0.55, vMetal) + spec * f0 * mix(1.0, 2.4, vMetal);

  // Slight translucent backlit transmission on paper pieces
  vec3 backLit = drDiffuse(vWorldPos, -n) * vAlbedo * 0.22 * (1.0 - vMetal * 0.6);
  col += backLit;
  col = drApplyHaze(col, vWorldPos);

  gl_FragColor = vec4(col, 1.0);
}
`;

export class ConfettiSystem {
  private mesh!: THREE.Mesh;
  private mat!: THREE.ShaderMaterial;
  private maxCount = MAX_CONFETTI;

  init(ctx: StageContext): void {
    // Thin rectangular confetti strip (4.6cm x 2.2cm)
    const card = new THREE.PlaneGeometry(0.048, 0.024);
    const geom = new THREE.InstancedBufferGeometry();
    geom.index = card.index;
    geom.attributes.position = card.attributes.position;
    geom.attributes.normal = card.attributes.normal;
    geom.instanceCount = 0;
    geom.boundingSphere = new THREE.Sphere(new THREE.Vector3(0, 6, -15), 45);

    const originDrag = new Float32Array(MAX_CONFETTI * 4);
    const initVelFall = new Float32Array(MAX_CONFETTI * 4);
    const seedSize = new Float32Array(MAX_CONFETTI * 4);

    // Cannon sources:
    //  0..5: 6 stage-front cannons blasting high across the crowd
    //  6..7: 2 booth-side cannons launching pieces that flutter right past the DJ POV camera!
    //  8..11: 4 overhead mid-room truss droppers filling the deep dance floor
    const cannons: Array<{ x: number; y: number; z: number; vx: number; vy: number; vz: number; spread: number; kind: 'cannon' | 'booth' | 'truss' }> = [
      { x: -7.5, y: 1.7, z: -2.0, vx: -1.8, vy: 16.5, vz: -9.5, spread: 5.5, kind: 'cannon' },
      { x: -4.5, y: 1.7, z: -2.0, vx: -0.9, vy: 18.0, vz: -11.5, spread: 5.8, kind: 'cannon' },
      { x: -1.7, y: 1.7, z: -2.0, vx: -0.4, vy: 18.5, vz: -10.5, spread: 5.2, kind: 'cannon' },
      { x: 1.7, y: 1.7, z: -2.0, vx: 0.4, vy: 18.5, vz: -10.5, spread: 5.2, kind: 'cannon' },
      { x: 4.5, y: 1.7, z: -2.0, vx: 0.9, vy: 18.0, vz: -11.5, spread: 5.8, kind: 'cannon' },
      { x: 7.5, y: 1.7, z: -2.0, vx: 1.8, vy: 16.5, vz: -9.5, spread: 5.5, kind: 'cannon' },
      // Booth-vicinity cannons: loft pieces above & slightly in front of DJ so foreground confetti crosses POV!
      { x: -3.2, y: 2.2, z: 1.2, vx: 3.4, vy: 8.8, vz: -3.4, spread: 4.2, kind: 'booth' },
      { x: 3.2, y: 2.2, z: 1.2, vx: -3.4, vy: 8.8, vz: -3.4, spread: 4.2, kind: 'booth' },
      // Overhead truss droppers spanning the whole dance floor
      { x: 0, y: VENUE.trussY - 0.4, z: VENUE.trussZ[0], vx: 0, vy: 2.2, vz: -2.5, spread: 13.0, kind: 'truss' },
      { x: 0, y: VENUE.trussY - 0.4, z: VENUE.trussZ[1], vx: 0, vy: 2.2, vz: -2.5, spread: 14.0, kind: 'truss' },
      { x: 0, y: VENUE.trussY - 0.4, z: VENUE.trussZ[2], vx: 0, vy: 2.0, vz: -2.0, spread: 14.0, kind: 'truss' },
      { x: 0, y: VENUE.trussY - 0.4, z: VENUE.trussZ[3], vx: 0, vy: 2.0, vz: -1.5, spread: 13.5, kind: 'truss' },
    ];

    for (let i = 0; i < MAX_CONFETTI; i++) {
      const r0 = hash11(i * 1.13 + 0.7);
      const r1 = hash11(i * 2.71 + 3.1);
      const r2 = hash11(i * 4.19 + 7.9);
      const r3 = hash11(i * 6.37 + 11.3);
      const r4 = hash21(i, 19.7);
      const r5 = hash21(i, 37.3);

      // Weight: 52% stage cannons, 14% booth/camera-crossing, 34% overhead truss droppers
      let ci: number;
      if (r0 < 0.52) ci = Math.floor((r0 / 0.52) * 6);
      else if (r0 < 0.66) ci = 6 + (r0 < 0.59 ? 0 : 1);
      else ci = 8 + Math.min(3, Math.floor(((r0 - 0.66) / 0.34) * 4));

      const c = cannons[ci];
      const a = r1 * TAU;
      const rad = Math.sqrt(r2);

      let ox = c.x;
      let oy = c.y;
      let oz = c.z;
      let vx = c.vx;
      let vy = c.vy;
      let vz = c.vz;

      if (c.kind === 'truss') {
        ox += (r3 * 2 - 1) * c.spread;
        oz += (r4 * 2 - 1) * 3.8;
        vx = (r5 * 2 - 1) * 3.2;
        vy = 0.5 + r2 * 2.5;
        vz = (r1 * 2 - 1) * 3.2;
      } else {
        ox += (r5 - 0.5) * 0.45;
        oz += (r4 - 0.5) * 0.35;
        const speedScale = 0.62 + 0.65 * r3;
        vx = c.vx * speedScale + Math.cos(a) * rad * c.spread;
        vy = c.vy * (0.68 + 0.52 * r4);
        vz = c.vz * speedScale + Math.sin(a) * rad * c.spread;
      }

      const o4 = i * 4;
      originDrag[o4] = ox;
      originDrag[o4 + 1] = oy;
      originDrag[o4 + 2] = oz;
      originDrag[o4 + 3] = 2.05 + r5 * 0.95; // crisp air drag stalls burst mid-air

      initVelFall[o4] = vx;
      initVelFall[o4 + 1] = vy;
      initVelFall[o4 + 2] = vz;
      initVelFall[o4 + 3] = 0.58 + r2 * 0.55; // slow floaty terminal fall speed (m/s)

      seedSize[o4] = hash11(i * 8.91 + 5.3);
      seedSize[o4 + 1] = 2.4 + r1 * 3.2;      // flutter frequency
      seedSize[o4 + 2] = Math.floor(r4 * 5);  // 0,1,2 palette, 3 gold foil, 4 silver mylar
      seedSize[o4 + 3] = 0.82 + r3 * 0.72;
    }

    geom.setAttribute('iOriginDrag', new THREE.InstancedBufferAttribute(originDrag, 4));
    geom.setAttribute('iInitVelFall', new THREE.InstancedBufferAttribute(initVelFall, 4));
    geom.setAttribute('iSeedSize', new THREE.InstancedBufferAttribute(seedSize, 4));

    this.mat = new THREE.ShaderMaterial({
      vertexShader: CONFETTI_VERT,
      fragmentShader: CONFETTI_FRAG,
      uniforms: {
        ...ctx.lighting.uniforms,
        uAge: { value: -1 },
        uTime: { value: 0 },
        uColA: { value: new THREE.Color(1, 1, 1) },
        uColB: { value: new THREE.Color(1, 1, 1) },
        uColC: { value: new THREE.Color(1, 1, 1) },
      },
      side: THREE.DoubleSide,
    });

    this.mesh = new THREE.Mesh(geom, this.mat);
    this.mesh.frustumCulled = false;
    this.mesh.layers.set(0); // Opaque MSAA Layer 0 with full depth occlusion & drDiffuse
    ctx.scene.add(this.mesh);
    this.onQualityChanged(ctx);
  }

  onQualityChanged(ctx: StageContext): void {
    this.maxCount = ctx.quality.preset === 'low' ? 2000 : ctx.quality.preset === 'medium' ? 3000 : MAX_CONFETTI;
  }

  update(show: ShowState, age: number): void {
    const geom = this.mesh.geometry as THREE.InstancedBufferGeometry;
    if (age < 0 || age > CONFETTI_DURATION) {
      geom.instanceCount = 0;
      return;
    }
    geom.instanceCount = this.maxCount;
    this.mat.uniforms.uAge.value = age;
    this.mat.uniforms.uTime.value = show.time;
    (this.mat.uniforms.uColA.value as THREE.Color).copy(show.palette.a);
    (this.mat.uniforms.uColB.value as THREE.Color).copy(show.palette.b);
    (this.mat.uniforms.uColC.value as THREE.Color).copy(show.palette.c);
  }

  dispose(): void {
    this.mesh?.geometry.dispose();
    this.mat?.dispose();
    this.mesh?.removeFromParent();
  }
}
