/**
 * CO2 CRYOGENIC JETS
 *
 * 10 nozzles:
 *   - 4 columns at the crowd barrier left and right of the DJ's view
 *   - 6 on the side balconies blasting in over the heads
 *
 * Analytical drag-decelerated physics from (show.time - triggerTime) so every screenshot is
 * 100% deterministic. Plumes render on LAYER_SOFT (premultiplied alpha) and are lit dynamically
 * by the live club lighting (DR_LIGHTING_PARS: washes, pools, strobe, ambient).
 */
import * as THREE from 'three';
import type { ShowState, StageContext } from '../core/types';
import { VENUE } from '../core/venue';
import { DR_LIGHTING_PARS } from '../render/lighting';
import { DR_DEPTH_PARS, LAYER_SOFT } from '../render/pipeline';
import { clamp01, hash11, hash21 } from '../lights/math';

interface NozzleSpec {
  x: number;
  y: number;
  z: number;
  dx: number;
  dy: number;
  dz: number;
}

const rail = VENUE.sideBalcony.innerX - 0.2;
const NOZZLES: readonly NozzleSpec[] = [-1, 1].flatMap((s): NozzleSpec[] => [
  // columns at the crowd barrier, outside the DJ's centre of view
  { x: s * 4.6, y: 1.15, z: VENUE.barrierZ, dx: s * 0.12, dy: 0.95, dz: -0.2 },
  { x: s * 7.8, y: 1.15, z: VENUE.barrierZ, dx: s * 0.12, dy: 0.95, dz: -0.2 },
  // from the side balconies in over the heads, towards the middle of the floor
  { x: s * rail, y: VENUE.balconyY - 0.1, z: -10, dx: -s * 0.95, dy: 0.24, dz: 0 },
  { x: s * rail, y: VENUE.balconyY - 0.1, z: -17, dx: -s * 0.95, dy: 0.24, dz: 0 },
  { x: s * rail, y: VENUE.balconyY - 0.1, z: -24, dx: -s * 0.95, dy: 0.24, dz: 0 },
]);

const PUFFS_PER_NOZZLE = 96;
const TOTAL_PUFFS = NOZZLES.length * PUFFS_PER_NOZZLE;
const JET_BLAST_SEC = 1.45;
const PUFF_LIFE_SEC = 2.05;
export const CO2_TOTAL_DURATION = JET_BLAST_SEC + PUFF_LIFE_SEC;

const CO2_VERT = /* glsl */ `
attribute vec4 iPosSize;   // xyz = world center, w = billboard radius
attribute vec4 iMeta;      // x = lifeFrac (0..1), y = rotation rad, z = opacity, w = seed

varying vec2 vUv;
varying vec3 vWorldPos;
varying vec4 vMeta;
varying float vViewDist;
varying vec3 vCamRight;
varying vec3 vCamUp;

void main() {
  vUv = position.xy * 0.5 + 0.5;
  vMeta = iMeta;
  float sz = iPosSize.w;
  if (sz <= 0.001 || iMeta.z <= 0.002) {
    gl_Position = vec4(0.0, 0.0, 2.0, 1.0);
    vWorldPos = vec3(0.0);
    vViewDist = 1.0;
    vCamRight = vec3(1.0, 0.0, 0.0);
    vCamUp = vec3(0.0, 1.0, 0.0);
    return;
  }

  // Camera-aligned billboard rotated by puff spin
  vec3 camRight = vec3(viewMatrix[0][0], viewMatrix[1][0], viewMatrix[2][0]);
  vec3 camUp = vec3(viewMatrix[0][1], viewMatrix[1][1], viewMatrix[2][1]);
  float c = cos(iMeta.y);
  float s = sin(iMeta.y);
  // Elongate slightly along vertical jet axis near nozzle so the base reads as a cohesive pressurized jet!
  float stretchY = mix(1.55, 1.0, smoothstep(0.0, 0.35, iMeta.x));
  vec2 rot = vec2(position.x * c - position.y * s, (position.x * s + position.y * c) * stretchY) * sz;

  vec3 wp = iPosSize.xyz + camRight * rot.x + camUp * rot.y;
  vec4 mvPos = viewMatrix * vec4(wp, 1.0);

  vWorldPos = wp;
  vViewDist = -mvPos.z;
  vCamRight = camRight;
  vCamUp = camUp;
  gl_Position = projectionMatrix * mvPos;
}
`;

const CO2_FRAG = /* glsl */ `
precision highp float;
${DR_LIGHTING_PARS}
${DR_DEPTH_PARS}

uniform float uTime;

varying vec2 vUv;
varying vec3 vWorldPos;
varying vec4 vMeta;
varying float vViewDist;
varying vec3 vCamRight;
varying vec3 vCamUp;

float hash2(vec2 p) {
  return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
}

float vnoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(hash2(i), hash2(i + vec2(1.0, 0.0)), u.x),
    mix(hash2(i + vec2(0.0, 1.0)), hash2(i + vec2(1.0, 1.0)), u.x),
    u.y
  );
}

float billowFbm(vec2 p) {
  float v = 0.0;
  float a = 0.52;
  mat2 rot = mat2(0.8, -0.6, 0.6, 0.8);
  for (int i = 0; i < 4; i++) {
    v += a * vnoise(p);
    p = rot * p * 2.07 + vec2(1.7, -1.3);
    a *= 0.5;
  }
  return v;
}

void main() {
  float baseAlpha = vMeta.z;
  if (baseAlpha <= 0.002) discard;

  vec2 p = vUv * 2.0 - 1.0;
  float r2 = dot(p, p);
  if (r2 >= 1.0) discard;

  float life = vMeta.x;
  float seed = vMeta.w;

  // Turbulent cauliflower cryogenic cloud texture that erodes into airy wisps as it ages
  vec2 nCoord = p * (1.85 + life * 1.15) + vec2(seed * 7.3, seed * 13.1 - uTime * 0.65);
  float fbm = billowFbm(nCoord);
  float radial = pow(1.0 - r2, 1.35);
  float erosion = mix(0.22, 0.58, life);
  float density = smoothstep(erosion, erosion + 0.45, radial * 0.72 + fbm * 0.58) * radial;

  float depthFade = drSoftFade(vViewDist, 0.85);
  float nearCam = smoothstep(1.5, 4.5, vViewDist);
  float alpha = clamp(density * baseAlpha * depthFade * nearCam, 0.0, 0.92);
  if (alpha <= 0.003) discard;

  // Approximate 3D puff normal so washes, pools and strobes sculpt directional cloud depth!
  vec3 camFwd = normalize(cameraPosition - vWorldPos);
  vec3 n = normalize(vCamRight * p.x * 0.75 + vCamUp * p.y * 0.75 + camFwd * sqrt(max(1.0 - r2, 0.05)));

  // Crisp icy-white cryogenic cloud lit vividly by show washes, pools & strobes
  vec3 litFront = drDiffuse(vWorldPos, n);
  vec3 litBack = drDiffuse(vWorldPos, -n) * 0.44;
  vec3 iceTint = vec3(0.88, 0.95, 1.04);
  vec3 scatter = (litFront * 0.78 + litBack * 0.62) * iceTint + uDrHaze.rgb * 1.2 + vec3(0.06, 0.075, 0.095);

  // Subtle rim highlight along backlit cauliflower edges
  float rim = pow(clamp(r2, 0.0, 1.0), 1.4) * (0.35 + 0.65 * fbm);
  scatter += (uDrWash[1] * 0.38 + uDrWash[0] * 0.28 + uDrStrobe * 0.35) * iceTint * rim;
  scatter = min(scatter, vec3(2.4));
  scatter = drApplyHaze(scatter, vWorldPos);

  // Premultiplied alpha for LAYER_SOFT (One, OneMinusSrcAlpha)
  gl_FragColor = vec4(scatter * alpha, alpha);
}
`;

export class Co2System {
  private readonly group = new THREE.Group();
  private nozzleMesh!: THREE.InstancedMesh;
  private puffMesh!: THREE.Mesh;
  private puffMat!: THREE.ShaderMaterial;
  private aPosSize!: THREE.InstancedBufferAttribute;
  private aMeta!: THREE.InstancedBufferAttribute;

  private readonly tmpMat = new THREE.Matrix4();
  private readonly tmpPos = new THREE.Vector3();
  private readonly tmpDir = new THREE.Vector3();
  private readonly tmpQuat = new THREE.Quaternion();
  private readonly tmpScale = new THREE.Vector3(1, 1, 1);
  private readonly upY = new THREE.Vector3(0, 1, 0);

  init(ctx: StageContext): void {
    // 1. Sleek compact matte-black cryogenic cannon housings (Layer 0)
    const nozGeom = new THREE.CylinderGeometry(0.042, 0.058, 0.20, 10);
    const nozMat = ctx.lighting.patch(new THREE.MeshStandardMaterial({
      color: 0x0e1014,
      roughness: 0.42,
      metalness: 0.85,
    }), { gain: 1.0 });
    this.nozzleMesh = new THREE.InstancedMesh(nozGeom, nozMat, NOZZLES.length);
    for (let i = 0; i < NOZZLES.length; i++) {
      const n = NOZZLES[i];
      this.tmpPos.set(n.x, n.y, n.z);
      this.tmpDir.set(n.dx, n.dy, n.dz).normalize();
      this.tmpQuat.setFromUnitVectors(this.upY, this.tmpDir);
      this.tmpMat.compose(this.tmpPos, this.tmpQuat, this.tmpScale);
      this.nozzleMesh.setMatrixAt(i, this.tmpMat);
    }
    this.nozzleMesh.instanceMatrix.needsUpdate = true;
    this.nozzleMesh.frustumCulled = false;
    this.nozzleMesh.layers.set(0);
    this.group.add(this.nozzleMesh);

    // 2. Billowing CO2 plume instanced billboards (LAYER_SOFT, 1 draw call)
    const quad = new THREE.PlaneGeometry(2, 2);
    const geom = new THREE.InstancedBufferGeometry();
    geom.index = quad.index;
    geom.attributes.position = quad.attributes.position;
    geom.instanceCount = 0;
    geom.boundingSphere = new THREE.Sphere(new THREE.Vector3(0, 5, -4), 30);

    this.aPosSize = new THREE.InstancedBufferAttribute(new Float32Array(TOTAL_PUFFS * 4), 4).setUsage(THREE.DynamicDrawUsage);
    this.aMeta = new THREE.InstancedBufferAttribute(new Float32Array(TOTAL_PUFFS * 4), 4).setUsage(THREE.DynamicDrawUsage);
    geom.setAttribute('iPosSize', this.aPosSize);
    geom.setAttribute('iMeta', this.aMeta);

    this.puffMat = new THREE.ShaderMaterial({
      vertexShader: CO2_VERT,
      fragmentShader: CO2_FRAG,
      uniforms: {
        ...ctx.lighting.uniforms,
        ...ctx.depth,
        uTime: { value: 0 },
      },
      transparent: true,
      depthTest: false,
      depthWrite: false,
      blending: THREE.CustomBlending,
      blendEquation: THREE.AddEquation,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.OneMinusSrcAlphaFactor,
    });
    this.puffMesh = new THREE.Mesh(geom, this.puffMat);
    this.puffMesh.frustumCulled = false;
    this.puffMesh.renderOrder = 22;
    this.puffMesh.layers.set(LAYER_SOFT);
    this.group.add(this.puffMesh);

    ctx.scene.add(this.group);
  }

  /**
   * Updates all 10 CO2 plumes deterministically from `burstAge` (seconds since latest CO2 trigger).
   * Negative or > CO2_TOTAL_DURATION means inactive (0 instances drawn).
   */
  update(show: ShowState, burstAge: number, strength: number, ctx: StageContext): void {
    this.puffMat.uniforms.uTime.value = show.time;
    const geom = this.puffMesh.geometry as THREE.InstancedBufferGeometry;

    if (burstAge < 0 || burstAge > CO2_TOTAL_DURATION || strength <= 0.01) {
      geom.instanceCount = 0;
      return;
    }

    const posArr = this.aPosSize.array as Float32Array;
    const metaArr = this.aMeta.array as Float32Array;
    const stride = ctx.quality.preset === 'low' ? 2 : 1;
    let activeCount = 0;

    // Subtle club-wide haze thickening while cryogenic vapor lingers
    const hangEnv = clamp01(1.0 - burstAge / CO2_TOTAL_DURATION);
    ctx.lighting.hazeDensity += 0.002 * hangEnv * strength;

    for (let ni = 0; ni < NOZZLES.length; ni++) {
      const n = NOZZLES[ni];
      // Normalize jet axis
      const invLen = 1 / Math.sqrt(n.dx * n.dx + n.dy * n.dy + n.dz * n.dz);
      const ax = n.dx * invLen;
      const ay = n.dy * invLen;
      const az = n.dz * invLen;

      // Orthogonal basis perpendicular to jet axis for turbulent spread
      const rx = 1;
      const ry = 0;
      const rz = 0;
      // Compute u = cross(a, up/side)
      const ux = ay * 0 - az * 1;
      const uy = az * 0 - ax * 0;
      const uz = ax * 1 - ay * 0;
      const uLen = Math.sqrt(ux * ux + uy * uy + uz * uz);
      const b1x = uLen > 0.01 ? ux / uLen : rx;
      const b1y = uLen > 0.01 ? uy / uLen : ry;
      const b1z = uLen > 0.01 ? uz / uLen : rz;
      const b2x = ay * b1z - az * b1y;
      const b2y = az * b1x - ax * b1z;
      const b2z = ax * b1y - ay * b1x;

      for (let k = 0; k < PUFFS_PER_NOZZLE; k += stride) {
        const seed = ni * 131 + k;
        const emitT = (k / PUFFS_PER_NOZZLE) * JET_BLAST_SEC + (hash11(seed * 1.7) - 0.5) * 0.025;
        const pa = burstAge - emitT;
        if (pa <= 0.001 || pa >= PUFF_LIFE_SEC) continue;

        const life = pa / PUFF_LIFE_SEC;
        // High-velocity pressurized CO2 jet rapidly braking via aerodynamic drag -> tall dense mushroom column!
        const v0 = 21.5 * (0.86 + 0.28 * hash11(seed * 3.1));
        const drag = 2.65 + 0.55 * hash11(seed * 5.3);
        const travel = (v0 / drag) * (1 - Math.exp(-pa * drag));

        // Swirling conical expansion + cold vapor curl & slight downward settle late in life
        const coneAngle = hash21(seed, 11.3) * Math.PI * 2;
        const radialSpread = (0.06 + travel * 0.145 + Math.pow(pa, 1.35) * 0.72) * (0.4 + 0.75 * hash11(seed * 7.9));
        const curlX = Math.cos(coneAngle + pa * 1.8) * radialSpread;
        const curlY = Math.sin(coneAngle + pa * 1.8) * radialSpread;

        // Cold CO2 sinks slightly after losing jet momentum; gentle room draft carries forward (-Z)
        const settleY = -0.32 * pa * pa;
        const driftZ = -0.55 * pa;

        const px = n.x + ax * travel + b1x * curlX + b2x * curlY;
        const py = Math.max(0.25, n.y + ay * travel + b1y * curlX + b2y * curlY + settleY);
        const pz = n.z + az * travel + b1z * curlX + b2z * curlY + driftZ;

        // Cohesive overlapping cryogenic jet (0.24m tight launch -> 1.18m billowing mushroom plume)
        const radius = (0.24 + Math.pow(life, 0.62) * 0.96) * (0.85 + 0.30 * hash11(seed * 9.7));

        // Dense billowing cryogenic column with zero bead gaps
        const fadeIn = Math.min(1, pa * 28.0);
        const fadeOut = Math.pow(1.0 - life, 1.55);
        const opacity = fadeIn * fadeOut * (0.30 * strength) * (stride === 2 ? 1.35 : 1.0);

        const o4 = activeCount++ * 4;
        posArr[o4] = px;
        posArr[o4 + 1] = py;
        posArr[o4 + 2] = pz;
        posArr[o4 + 3] = radius;

        metaArr[o4] = life;
        metaArr[o4 + 1] = seed * 2.3 + pa * (hash11(seed) > 0.5 ? 1.4 : -1.4);
        metaArr[o4 + 2] = opacity;
        metaArr[o4 + 3] = hash11(seed * 13.7);
      }
    }

    geom.instanceCount = activeCount;
    if (activeCount > 0) {
      this.aPosSize.clearUpdateRanges();
      this.aPosSize.addUpdateRange(0, activeCount * 4);
      this.aPosSize.needsUpdate = true;
      this.aMeta.clearUpdateRanges();
      this.aMeta.addUpdateRange(0, activeCount * 4);
      this.aMeta.needsUpdate = true;
    }
  }

  dispose(): void {
    this.nozzleMesh?.geometry.dispose();
    (this.nozzleMesh?.material as THREE.Material | undefined)?.dispose();
    this.puffMesh?.geometry.dispose();
    this.puffMat?.dispose();
    this.group.removeFromParent();
  }
}
