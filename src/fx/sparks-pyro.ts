/**
 * COLD-SPARK FOUNTAINS & FLAME JETS (PYRO)
 *
 * 1. Cold-Spark Fountains (Sparkular):
 *    - 8 emitters on the side balcony rails + 2 at the stage edge, 4 m fountains of incandescent titanium sparks.
 *    - 2,400 velocity-stretched HDR spark streaks on LAYER_CRISP (1 GPU-driven draw call).
 *    - Short bursts only, fx/index.ts decides when.
 *
 * 2. Flame Jets (Pyro):
 *    - 6 stage flame projectors roaring 5m turbulent blackbody fire columns.
 *    - 360 instanced flame puffs on LAYER_SOFT (1 draw call), with blue-white burner core ->
 *      incandescent yellow -> licking crimson-orange fire tongues + real warm illumination on stage!
 *    - Active on `pyro` events.
 */
import * as THREE from 'three';
import type { ShowState, StageContext } from '../core/types';
import { VENUE } from '../core/venue';
import { DR_DEPTH_PARS, LAYER_CRISP, LAYER_SOFT } from '../render/pipeline';
import { clamp01, hash11, hash21, TAU } from '../lights/math';

/** Sparks stand on the rails of both side balconies and at the outer stage edge: a frame around the crowd, nothing in front of it */
const RAIL_X = VENUE.sideBalcony.innerX - 0.15;
const RAIL_Y = VENUE.balconyY + 0.1;
const SPARK_EMITTERS: ReadonlyArray<readonly [number, number, number]> = [-1, 1].flatMap((s): Array<readonly [number, number, number]> => [
  [s * RAIL_X, RAIL_Y, -10.5], [s * RAIL_X, RAIL_Y, -16], [s * RAIL_X, RAIL_Y, -21.5], [s * RAIL_X, RAIL_Y, -27], [s * 7.6, VENUE.stageY + 0.08, VENUE.stageFrontZ + 0.18],
]);
const SPARK_COUNT = 2400;

/** flames shoot up from the crowd barrier, left and right of the DJ's view */
const FLAME_EMITTERS = [-9.0, -6.6, -4.3, 4.3, 6.6, 9.0];
const FLAME_Z = VENUE.barrierZ + 0.15;
const FLAME_Y = 1.1;
const FLAME_PUFFS_PER = 44;
const TOTAL_FLAME_PUFFS = FLAME_EMITTERS.length * FLAME_PUFFS_PER;
export const PYRO_DURATION = 2.4;

const SPARK_VERT = /* glsl */ `
attribute vec4 iOriginPhase;  // xyz = emitter pos, w = cycle offset 0..1
attribute vec4 iVelLife;      // xyz = initial velocity, w = lifetime sec
attribute vec2 iSeedSize;     // x = random seed, y = size scale

uniform float uTime;
uniform float uDrive;         // 0..1 intensity & height

varying vec2 vUv;
varying float vLife;
varying float vSeed;
varying float vViewDist;

void main() {
  vUv = position.xy * 0.5 + 0.5;
  vSeed = iSeedSize.x;

  if (uDrive <= 0.01) {
    gl_Position = vec4(0.0, 0.0, 2.0, 1.0);
    vLife = 1.0;
    vViewDist = 1.0;
    return;
  }

  float lifeDur = iVelLife.w;
  float cycle = fract(uTime / lifeDur + iOriginPhase.w);
  float age = cycle * lifeDur;
  vLife = cycle;

  // Scale jet height with drive so fountains surge up cleanly
  float hScale = 0.55 + 0.55 * uDrive;
  vec3 v0 = iVelLife.xyz * vec3(1.0, hScale, 1.0);
  // Subtle turbulent wander
  float sway = sin(uTime * 5.0 + iSeedSize.x * 23.0) * 0.18 * age;
  vec3 grav = vec3(0.0, -9.8, 0.0);

  // Ballistic parabola with slight air drag
  float drag = 0.65;
  float tEff = (1.0 - exp(-age * drag)) / drag;
  vec3 pos = iOriginPhase.xyz + v0 * tEff + 0.5 * grav * age * age + vec3(sway, 0.0, 0.0);
  vec3 vel = v0 * exp(-age * drag) + grav * age;

  if (pos.y < ${(VENUE.stageY - 0.15).toFixed(2)}) {
    gl_Position = vec4(0.0, 0.0, 2.0, 1.0);
    vViewDist = 1.0;
    return;
  }

  // Stretch ribbon along instantaneous velocity vector for crisp motion-blurred titanium sparks!
  float speed = max(length(vel), 0.2);
  vec3 dir = vel / speed;
  vec3 toCam = normalize(cameraPosition - pos);
  vec3 side = cross(dir, toCam);
  float sLen = length(side);
  side = sLen > 1e-4 ? side / sLen : vec3(1.0, 0.0, 0.0);

  float camDist = max(length(cameraPosition - pos), 0.2);
  float width = max(0.016 * iSeedSize.y, camDist * 0.0022);
  float streakLen = clamp(speed * 0.036, 0.06, 0.42) * iSeedSize.y;

  vec3 wp = pos + side * (position.x * width) + dir * (position.y * streakLen);
  vec4 mvPos = viewMatrix * vec4(wp, 1.0);
  vViewDist = -mvPos.z;
  gl_Position = projectionMatrix * mvPos;
}
`;

const SPARK_FRAG = /* glsl */ `
precision highp float;
${DR_DEPTH_PARS}

uniform float uTime;
uniform float uDrive;

varying vec2 vUv;
varying float vLife;
varying float vSeed;
varying float vViewDist;

void main() {
  if (uDrive <= 0.01) discard;
  vec2 p = vUv * 2.0 - 1.0;
  float shape = exp(-p.x * p.x * 8.5 - p.y * p.y * 3.8);
  if (shape < 0.02) discard;

  // High-frequency incandescent titanium crackle & flicker
  float crackle = 0.55 + 0.45 * sin(uTime * 48.0 + vSeed * 91.7 + vLife * 14.0);
  float fade = smoothstep(0.0, 0.06, vLife) * pow(1.0 - vLife, 1.15);
  float occ = drSoftFade(vViewDist, 0.25);

  // Hot white-gold core cooling to rich ember orange at tips
  vec3 hotCore = vec3(1.0, 0.94, 0.72);
  vec3 gold = vec3(1.0, 0.62, 0.16);
  vec3 ember = vec3(1.0, 0.22, 0.02);
  vec3 col = vLife < 0.45
    ? mix(hotCore, gold, vLife / 0.45)
    : mix(gold, ember, (vLife - 0.45) / 0.55);

  float gain = shape * fade * crackle * occ * uDrive * 6.8;
  gl_FragColor = vec4(col * gain, 1.0);
}
`;

const FLAME_VERT = /* glsl */ `
attribute vec4 iPosSize;   // xyz = puff world pos, w = radius
attribute vec4 iMeta;      // x = heat/life (0=base hot, 1=tip cool), y = rot, z = intensity, w = seed

varying vec2 vUv;
varying vec4 vMeta;
varying float vViewDist;

void main() {
  vUv = position.xy * 0.5 + 0.5;
  vMeta = iMeta;
  float sz = iPosSize.w;
  if (sz <= 0.001 || iMeta.z <= 0.002) {
    gl_Position = vec4(0.0, 0.0, 2.0, 1.0);
    vViewDist = 1.0;
    return;
  }

  vec3 camRight = vec3(viewMatrix[0][0], viewMatrix[1][0], viewMatrix[2][0]);
  vec3 camUp = vec3(viewMatrix[0][1], viewMatrix[1][1], viewMatrix[2][1]);
  float c = cos(iMeta.y);
  float s = sin(iMeta.y);
  // Vertically stretch flame tongues for sharp roaring hydrocarbon fire blades
  vec2 rot = vec2(position.x * c - position.y * s, (position.x * s + position.y * c) * 1.68) * sz;

  vec3 wp = iPosSize.xyz + camRight * rot.x + camUp * rot.y;
  vec4 mvPos = viewMatrix * vec4(wp, 1.0);
  vViewDist = -mvPos.z;
  gl_Position = projectionMatrix * mvPos;
}
`;

const FLAME_FRAG = /* glsl */ `
precision highp float;
${DR_DEPTH_PARS}

uniform float uTime;

varying vec2 vUv;
varying vec4 vMeta;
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

float flameFbm(vec2 p) {
  float v = 0.0, a = 0.55;
  for (int i = 0; i < 4; i++) {
    v += a * vnoise(p);
    p = p * 2.15 + vec2(0.0, -uTime * 3.8);
    a *= 0.48;
  }
  return v;
}

void main() {
  float inten = vMeta.z;
  if (inten <= 0.002) discard;

  vec2 p = vUv * 2.0 - 1.0;
  float r2 = dot(p, p);
  if (r2 >= 1.0) discard;

  float life = vMeta.x;
  float seed = vMeta.w;

  // Sharp turbulent licking hydrocarbon flame silhouette
  vec2 fp = vec2(p.x * 2.8, p.y * 1.9);
  float n = flameFbm(fp + vec2(seed * 9.1, -uTime * 6.5 + seed * 4.3));
  float tapered = 1.0 - dot(vec2(p.x * (1.15 + life * 0.5), p.y), vec2(p.x * (1.15 + life * 0.5), p.y));
  float mask = smoothstep(0.30 + life * 0.34, 0.88, tapered * 0.72 + n * 0.62);
  if (mask <= 0.01) discard;

  float occ = drSoftFade(vViewDist, 0.55);
  float temp = clamp((1.0 - life * 0.92) * (0.45 + 0.75 * n) * clamp(tapered, 0.0, 1.0), 0.0, 1.0);

  // Rich high-contrast blackbody ramp: deep crimson licks -> fiery orange -> gold core (never flat yellow blob!)
  vec3 col = mix(vec3(0.65, 0.03, 0.002), vec3(1.0, 0.24, 0.01), smoothstep(0.06, 0.38, temp));
  col = mix(col, vec3(1.0, 0.66, 0.12), smoothstep(0.38, 0.74, temp));
  col = mix(col, vec3(1.0, 0.95, 0.78), smoothstep(0.74, 0.98, temp));

  // Subtle blue burner ignition right at nozzle base
  if (life < 0.12) {
    col = mix(vec3(0.25, 0.52, 1.0), col, life / 0.12);
  }

  float hdr = (0.38 + 2.05 * temp * temp) * mask * inten * occ;
  float alpha = clamp(mask * inten * occ * (0.18 + 0.28 * life), 0.0, 0.55);
  gl_FragColor = vec4(col * hdr, alpha);
}
`;

export class SparksAndPyroSystem {
  private readonly group = new THREE.Group();
  private sparkMesh!: THREE.Mesh;
  private sparkMat!: THREE.ShaderMaterial;
  private flameMesh!: THREE.Mesh;
  private flameMat!: THREE.ShaderMaterial;
  private aFlamePos!: THREE.InstancedBufferAttribute;
  private aFlameMeta!: THREE.InstancedBufferAttribute;

  private readonly warmGlow = new THREE.Color();

  init(ctx: StageContext): void {
    // ─── 1. Cold-Spark Fountains (LAYER_CRISP, 1 GPU-driven draw call) ───
    const quad = new THREE.PlaneGeometry(2, 2);
    const sparkGeom = new THREE.InstancedBufferGeometry();
    sparkGeom.index = quad.index;
    sparkGeom.attributes.position = quad.attributes.position;
    sparkGeom.instanceCount = SPARK_COUNT;
    sparkGeom.boundingSphere = new THREE.Sphere(new THREE.Vector3(0, 5, -16), 30);

    const originPhase = new Float32Array(SPARK_COUNT * 4);
    const velLife = new Float32Array(SPARK_COUNT * 4);
    const seedSize = new Float32Array(SPARK_COUNT * 2);

    for (let i = 0; i < SPARK_COUNT; i++) {
      const ei = i % SPARK_EMITTERS.length;
      const [ex, ey, ez] = SPARK_EMITTERS[ei];
      const r0 = hash11(i * 1.37 + 0.3);
      const r1 = hash11(i * 3.11 + 5.7);
      const r2 = hash11(i * 5.73 + 9.1);
      const r3 = hash21(i, 17.3);

      const angle = r0 * TAU;
      const spread = (0.35 + 1.15 * Math.pow(r1, 0.65));
      const vy = 6.2 + r2 * 4.4;

      const o4 = i * 4;
      originPhase[o4] = ex + (r3 - 0.5) * 0.14;
      originPhase[o4 + 1] = ey;
      originPhase[o4 + 2] = ez + (r0 - 0.5) * 0.12;
      originPhase[o4 + 3] = hash11(i * 7.19);

      velLife[o4] = Math.cos(angle) * spread;
      velLife[o4 + 1] = vy;
      velLife[o4 + 2] = Math.sin(angle) * spread;
      velLife[o4 + 3] = 0.62 + r3 * 0.58;

      const s2 = i * 2;
      seedSize[s2] = hash11(i * 11.7);
      seedSize[s2 + 1] = 0.65 + r2 * 0.85;
    }

    sparkGeom.setAttribute('iOriginPhase', new THREE.InstancedBufferAttribute(originPhase, 4));
    sparkGeom.setAttribute('iVelLife', new THREE.InstancedBufferAttribute(velLife, 4));
    sparkGeom.setAttribute('iSeedSize', new THREE.InstancedBufferAttribute(seedSize, 2));

    this.sparkMat = new THREE.ShaderMaterial({
      vertexShader: SPARK_VERT,
      fragmentShader: SPARK_FRAG,
      uniforms: {
        ...ctx.depth,
        uTime: { value: 0 },
        uDrive: { value: 0 },
      },
      transparent: true,
      depthTest: false,
      depthWrite: false,
      blending: THREE.CustomBlending,
      blendEquation: THREE.AddEquation,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.OneFactor,
    });
    this.sparkMesh = new THREE.Mesh(sparkGeom, this.sparkMat);
    this.sparkMesh.frustumCulled = false;
    this.sparkMesh.renderOrder = 34;
    this.sparkMesh.layers.set(LAYER_CRISP);
    this.group.add(this.sparkMesh);

    // ─── 2. Flame Jets (LAYER_SOFT, 1 instanced draw call) ───
    const flameGeom = new THREE.InstancedBufferGeometry();
    flameGeom.index = quad.index;
    flameGeom.attributes.position = quad.attributes.position;
    flameGeom.instanceCount = 0;
    flameGeom.boundingSphere = new THREE.Sphere(new THREE.Vector3(0, 4.5, -2), 18);

    this.aFlamePos = new THREE.InstancedBufferAttribute(new Float32Array(TOTAL_FLAME_PUFFS * 4), 4).setUsage(THREE.DynamicDrawUsage);
    this.aFlameMeta = new THREE.InstancedBufferAttribute(new Float32Array(TOTAL_FLAME_PUFFS * 4), 4).setUsage(THREE.DynamicDrawUsage);
    flameGeom.setAttribute('iPosSize', this.aFlamePos);
    flameGeom.setAttribute('iMeta', this.aFlameMeta);

    this.flameMat = new THREE.ShaderMaterial({
      vertexShader: FLAME_VERT,
      fragmentShader: FLAME_FRAG,
      uniforms: { ...ctx.depth, uTime: { value: 0 } },
      transparent: true,
      depthTest: false,
      depthWrite: false,
      blending: THREE.CustomBlending,
      blendEquation: THREE.AddEquation,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.OneMinusSrcAlphaFactor,
    });
    this.flameMesh = new THREE.Mesh(flameGeom, this.flameMat);
    this.flameMesh.frustumCulled = false;
    this.flameMesh.renderOrder = 26;
    this.flameMesh.layers.set(LAYER_SOFT);
    this.group.add(this.flameMesh);

    ctx.scene.add(this.group);
    this.onQualityChanged(ctx);
  }

  onQualityChanged(ctx: StageContext): void {
    const geom = this.sparkMesh?.geometry as THREE.InstancedBufferGeometry | undefined;
    if (geom) {
      geom.instanceCount = ctx.quality.preset === 'low' ? 1000 : ctx.quality.preset === 'medium' ? 1600 : SPARK_COUNT;
    }
  }

  update(
    show: ShowState,
    sparkDrive: number,
    pyroAge: number,
    pyroStrength: number,
    ctx: StageContext,
  ): void {
    // ─── Cold-Spark Fountains ───
    const effSpark = clamp01(sparkDrive * (1 - show.blackout) * (show.manual.blackout ? 0 : 1));
    this.sparkMat.uniforms.uTime.value = show.time;
    this.sparkMat.uniforms.uDrive.value = effSpark;
    this.sparkMesh.visible = effSpark > 0.01;

    if (effSpark > 0.02) {
      this.warmGlow.setRGB(1.0, 0.62, 0.16);
      ctx.lighting.addWash('stage', this.warmGlow, effSpark * 0.05);
      ctx.lighting.addWash('left', this.warmGlow, effSpark * 0.13);
      ctx.lighting.addWash('right', this.warmGlow, effSpark * 0.13);
    }

    // ─── Flame Jets (Pyro) ───
    this.flameMat.uniforms.uTime.value = show.time;
    const flameGeom = this.flameMesh.geometry as THREE.InstancedBufferGeometry;

    if (pyroAge < 0 || pyroAge > PYRO_DURATION || pyroStrength <= 0.01 || show.blackout > 0.8 || show.manual.blackout) {
      flameGeom.instanceCount = 0;
      return;
    }

    // Flame jet envelope: fast ignition (0.12s), full roaring jet (1.35s), fireball mushroom lift & burn-out (0.93s)
    const activeJetDur = 1.45;
    const puffLife = 0.95;
    const posArr = this.aFlamePos.array as Float32Array;
    const metaArr = this.aFlameMeta.array as Float32Array;
    let activeCount = 0;

    // Fiery warm stage + haze glow while flames roar!
    const flameEnv = Math.min(1, pyroAge * 9.0) * clamp01(1.0 - Math.max(0, pyroAge - 1.3) / 1.1) * pyroStrength;
    if (flameEnv > 0.01) {
      const flicker = 0.85 + 0.15 * Math.sin(show.time * 29.0);
      this.warmGlow.setRGB(1.0, 0.34, 0.03);
      ctx.lighting.addWash('stage', this.warmGlow, flameEnv * 0.72 * flicker);
      ctx.lighting.addHaze(this.warmGlow, flameEnv * 0.006 * flicker);
    }

    for (let ei = 0; ei < FLAME_EMITTERS.length; ei++) {
      const ex = FLAME_EMITTERS[ei];
      for (let k = 0; k < FLAME_PUFFS_PER; k++) {
        const seed = ei * 97 + k;
        const emitT = (k / FLAME_PUFFS_PER) * activeJetDur;
        const pa = pyroAge - emitT;
        if (pa <= 0.001 || pa >= puffLife) continue;

        const life = pa / puffLife;
        // High buoyancy upward roaring fire column (~4.5m tall!)
        const riseSpeed = (6.4 + 2.1 * hash11(seed * 2.3)) * pyroStrength;
        const drag = 1.45;
        const height = (riseSpeed / drag) * (1 - Math.exp(-pa * drag)) + 1.4 * pa * pa;

        const swayA = seed * 3.7 + show.time * 5.0;
        const spread = (0.05 + life * 0.34) * (0.5 + 0.7 * hash11(seed * 5.1));
        const px = ex + Math.cos(swayA) * spread;
        const py = FLAME_Y + height;
        const pz = FLAME_Z + Math.sin(swayA) * spread * 0.5;

        // Sleek sculpted fireball column (0.16..0.54m radius instead of bloated yellow clouds)
        const radius = (0.16 + Math.sin(life * Math.PI * 0.82) * 0.42) * (0.8 + 0.35 * hash11(seed * 7.3)) * (0.72 + 0.28 * pyroStrength);
        const inten = Math.sin(Math.pow(life, 0.65) * Math.PI) * pyroStrength;

        const o4 = activeCount++ * 4;
        posArr[o4] = px;
        posArr[o4 + 1] = py;
        posArr[o4 + 2] = pz;
        posArr[o4 + 3] = radius;

        metaArr[o4] = life;
        metaArr[o4 + 1] = (hash11(seed * 11.3) - 0.5) * 0.6;
        metaArr[o4 + 2] = inten;
        metaArr[o4 + 3] = hash11(seed * 13.9);
      }
    }

    flameGeom.instanceCount = activeCount;
    if (activeCount > 0) {
      this.aFlamePos.clearUpdateRanges();
      this.aFlamePos.addUpdateRange(0, activeCount * 4);
      this.aFlamePos.needsUpdate = true;
      this.aFlameMeta.clearUpdateRanges();
      this.aFlameMeta.addUpdateRange(0, activeCount * 4);
      this.aFlameMeta.needsUpdate = true;
    }
  }

  dispose(): void {
    this.sparkMesh?.geometry.dispose();
    this.sparkMat?.dispose();
    this.flameMesh?.geometry.dispose();
    this.flameMat?.dispose();
    this.group.removeFromParent();
  }
}
