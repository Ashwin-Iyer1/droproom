/**
 * SHARED STAGE LIGHTING
 *
 * There are no three.js lights in Droproom. Hundreds of moving heads would be far too slow, so every
 * surface (crowd, walls, booth) is lit by the same small set of inputs:
 *
 *   1. five broad WASHES     stage (LED wall + front truss, lights the faces), back (rim light), left, right, top
 *   2. POOLS                 a top-down map of every spot beam that hits the floor / crowd, with direction
 *   3. STROBE                a flat flash over everything
 *   4. AMBIENT + HAZE        base level and the glowing fog
 *
 * Per frame:  beginFrame()  ->  modules call addWash / addPool / addStrobe / addAmbient  ->  commit()  ->  render
 * Everything is additive and reset by beginFrame(), so several modules can contribute to the same wash.
 */
import * as THREE from 'three';
import { LIGHTMAP_AREA, VENUE } from '../core/venue';

export type WashName = 'stage' | 'back' | 'left' | 'right' | 'top';
const WASH_INDEX: Record<WashName, number> = { stage: 0, back: 1, left: 2, right: 3, top: 4 };

export interface PoolSpot {
  /** lamp position */
  origin: THREE.Vector3;
  /** normalised beam axis */
  direction: THREE.Vector3;
  /** linear RGB */
  color: THREE.Color;
  /** ~1 = clearly visible pool, 4 = blazing */
  intensity: number;
  /** half cone angle in radians */
  halfAngle: number;
  /** 0 = hard edge, 1 = very soft. Default 0.5 */
  softness?: number;
  /** 0 open, 1 dots, 2 breakup, 3 bars, 4 star */
  gobo?: number;
  goboRotation?: number;
}

const MAX_POOLS = 256;
const MAP_W = 512;
const MAP_H = 624;
/** pools are evaluated at chest height of the crowd */
const PLANE_Y = 1.3;
/** centre of the mirror ball */
export const MIRROR_BALL = new THREE.Vector3(VENUE.ring.x, 7.9, VENUE.ring.z);

/** GLSL (works in GLSL1-style three shaders and GLSL3 raw shaders with `#define texture2D texture`). */
export const DR_LIGHTING_PARS = /* glsl */ `
#ifndef DR_LIGHTING_PARS
#define DR_LIGHTING_PARS
uniform highp sampler2D uDrPool;
uniform highp sampler2D uDrPoolDir;
uniform sampler2D uDrOccupancy;
uniform vec4 uDrArea;      // minX, minZ, 1/width, 1/depth
uniform vec3 uDrAmbient;
uniform vec3 uDrWash[5];   // stage, back, left, right, top
uniform vec3 uDrStrobe;
uniform vec4 uDrHaze;      // rgb = glow colour, a = density per metre
uniform vec3 uDrEnvTint;
uniform vec4 uDrMirror;    // rgb = colour of the mirror ball dots, a = rotation

/** the light dots of the mirror ball: a grid of latitude rows around the ball, projected outwards onto everything */
vec3 drMirrorDots(vec3 wp, vec3 n) {
  if (uDrMirror.r + uDrMirror.g + uDrMirror.b < 1e-3) return vec3(0.0);
  vec3 d = wp - vec3(${VENUE.ring.x.toFixed(2)}, 7.90, ${VENUE.ring.z.toFixed(2)});
  float len = length(d);
  d /= max(len, 1e-3);
  const float ROW = 0.09817; // 2 pi / 64
  float lat = asin(clamp(d.y, -1.0, 1.0));
  float row = floor(lat / ROW);
  float ring = cos((row + 0.5) * ROW);
  float cells = max(3.0, floor(ring * 64.0));
  float cell = (atan(d.z, d.x) + uDrMirror.a) / 6.2831853 * cells;
  vec2 q = vec2((fract(cell) - 0.5) * 6.2831853 / cells * ring, lat - (row + 0.5) * ROW) / ROW;
  float id = fract(sin(dot(vec2(row, mod(floor(cell), cells)), vec2(12.9898, 78.233))) * 43758.5453);
  float spot = (1.0 - smoothstep(0.10, 0.23, length(q))) * step(0.30, id) * (0.35 + id * id);
  return uDrMirror.rgb * spot * (0.25 + 0.75 * max(dot(n, -d), 0.0)) / (1.0 + len * len * 0.004);
}

float drWrap(float ndl, float w) { return max((ndl + w) / (1.0 + w), 0.0); }

/** 0..1 how tightly packed the crowd is at this floor position (0 outside the crowd) */
float drOccupancy(vec3 wp) {
  vec2 uv = (wp.xz - uDrArea.xy) * uDrArea.zw;
  return texture2D(uDrOccupancy, uv).r;
}

/** contact darkening for the floor and lower bodies inside a dense crowd */
float drCrowdAO(vec3 wp) {
  return 1.0 - 0.82 * drOccupancy(wp) * (1.0 - smoothstep(0.0, 1.55, wp.y));
}

vec3 drPoolDirection(vec3 wp, out vec3 irradiance, out float focus) {
  vec2 uv = (wp.xz - uDrArea.xy) * uDrArea.zw;
  vec4 d = texture2D(uDrPoolDir, uv);
  vec3 L = normalize(d.xyz + vec3(0.0, 1e-4, 0.0));
  // follow the slant of the beam for surfaces above or below the reference plane
  vec2 shift = L.xz / max(L.y, 0.25) * (${PLANE_Y.toFixed(2)} - wp.y);
  uv = (wp.xz + clamp(shift, -4.0, 4.0) - uDrArea.xy) * uDrArea.zw;
  irradiance = texture2D(uDrPool, uv).rgb;
  d = texture2D(uDrPoolDir, uv);
  focus = clamp(length(d.xyz) / max(d.w, 1e-4), 0.0, 1.0);
  return normalize(d.xyz + vec3(0.0, 1e-4, 0.0));
}

/** direction towards wash light i and its attenuation at wp */
vec3 drWashDir(int i, vec3 wp, out float att) {
  vec3 p;
  float r;
  if (i == 0) { p = vec3(clamp(wp.x, -7.0, 7.0) * 0.55, 5.4, 4.2); r = 13.0; }
  else if (i == 1) { p = vec3(wp.x * 0.6, 9.2, -37.0); r = 17.0; }
  else if (i == 2) { p = vec3(-17.5, 6.4, wp.z); r = 13.0; }
  else if (i == 3) { p = vec3(17.5, 6.4, wp.z); r = 13.0; }
  else { p = vec3(wp.x, 11.0, wp.z); r = 40.0; }
  vec3 d = p - wp;
  float len = length(d);
  att = 1.0 / (1.0 + (len * len) / (r * r));
  return d / max(len, 1e-3);
}

/** Total diffuse light on a surface. Multiply by the albedo to get reflected light. n must be world space. */
vec3 drDiffuse(vec3 wp, vec3 n) {
  vec3 c = uDrAmbient * (0.72 + 0.28 * n.y);
  float att;
  vec3 L;
  L = drWashDir(0, wp, att); c += uDrWash[0] * att * drWrap(dot(n, L), 0.25);
  L = drWashDir(1, wp, att); c += uDrWash[1] * att * drWrap(dot(n, L), 0.10);
  L = drWashDir(2, wp, att); c += uDrWash[2] * att * drWrap(dot(n, L), 0.20);
  L = drWashDir(3, wp, att); c += uDrWash[3] * att * drWrap(dot(n, L), 0.20);
  c += uDrWash[4] * drWrap(n.y, 0.35) * 0.9;
  c += uDrStrobe * (0.30 + 0.70 * drWrap(dot(n, vec3(0.0, 0.62, 0.785)), 0.3));
  vec3 pool;
  float focus;
  L = drPoolDirection(wp, pool, focus);
  c += pool * mix(0.5, drWrap(dot(n, L), 0.18), focus);
  return c + drMirrorDots(wp, n);
}

float drSpecLobe(vec3 n, vec3 v, vec3 L, float rough) {
  vec3 h = normalize(L + v);
  float a = max(rough * rough, 0.012);
  float a2 = a * a;
  float nh = max(dot(n, h), 0.0);
  float d = nh * nh * (a2 - 1.0) + 1.0;
  // GGX with a cheap visibility term
  float nl = max(dot(n, L), 0.0);
  float vis = 0.25 / mix(max(nl, 0.05), 1.0, a);
  return min(a2 / (d * d) * vis, 24.0) * nl;
}

/** Specular light. Multiply by F0 (0.04 for normal materials, the tint for metals). */
vec3 drSpecular(vec3 wp, vec3 n, vec3 v, float rough) {
  vec3 c = vec3(0.0);
  float att;
  vec3 L;
  float wr = max(rough, 0.28); // washes are large sources, so never pin-sharp
  L = drWashDir(0, wp, att); c += uDrWash[0] * att * drSpecLobe(n, v, L, wr);
  L = drWashDir(1, wp, att); c += uDrWash[1] * att * drSpecLobe(n, v, L, wr);
  L = drWashDir(2, wp, att); c += uDrWash[2] * att * drSpecLobe(n, v, L, wr);
  L = drWashDir(3, wp, att); c += uDrWash[3] * att * drSpecLobe(n, v, L, wr);
  c += uDrWash[4] * drSpecLobe(n, v, vec3(0.0, 1.0, 0.0), wr);
  c += uDrStrobe * drSpecLobe(n, v, vec3(0.0, 0.62, 0.785), max(rough, 0.2));
  vec3 pool;
  float focus;
  L = drPoolDirection(wp, pool, focus);
  c += pool * drSpecLobe(n, v, L, max(rough, 0.16)) * focus;
  return c;
}

/** Haze between the camera and the surface. Call last, in linear HDR. */
vec3 drApplyHaze(vec3 color, vec3 wp) {
  float dist = length(wp - cameraPosition);
  // thicker near the floor and the stage, thinner under the ceiling
  float f = 1.0 - exp(-uDrHaze.a * dist * (1.0 - 0.35 * smoothstep(3.0, 11.0, wp.y)));
  return mix(color, uDrHaze.rgb, f);
}
#endif
`;

const POOL_VERT = /* glsl */ `
precision highp float;
in vec2 position;
in vec4 iQuad;
in vec4 iOrigin;
in vec4 iAxis;
in vec4 iColor;
uniform vec4 uDrArea;
out vec2 vP;
flat out vec4 vOrigin;
flat out vec4 vAxis;
flat out vec4 vColor;
flat out float vSoft;
void main() {
  vec2 p = iQuad.xy + position * iQuad.z;
  vP = p;
  vOrigin = iOrigin; vAxis = iAxis; vColor = iColor; vSoft = iQuad.w;
  vec2 uv = (p - uDrArea.xy) * uDrArea.zw;
  gl_Position = vec4(uv * 2.0 - 1.0, 0.0, 1.0);
}`;

const POOL_FRAG = /* glsl */ `
precision highp float;
in vec2 vP;
flat in vec4 vOrigin;
flat in vec4 vAxis;
flat in vec4 vColor;
flat in float vSoft;
layout(location = 0) out vec4 oColor;
layout(location = 1) out vec4 oDir;

float hash(vec2 p) { return fract(sin(dot(p, vec2(41.3, 289.1))) * 43758.5453); }

float gobo(vec2 g, float id) {
  if (id < 0.5) return 1.0;
  float r = length(g);
  float a = atan(g.y, g.x);
  if (id < 1.5) { // ring of dots
    float ring = floor(r * 3.2);
    float n = max(1.0, ring * 6.0);
    float seg = 6.2831853 / n;
    float aa = mod(a + 0.5 * seg, seg) - 0.5 * seg;
    float rr = (fract(r * 3.2) - 0.5) / 3.2;
    float d = length(vec2(aa * max(r, 0.12), rr));
    return smoothstep(0.115, 0.07, d) * 2.2;
  }
  if (id < 2.5) { // organic breakup
    float s = sin(g.x * 9.0 + sin(g.y * 7.0) * 1.6) * sin(g.y * 8.0 + sin(g.x * 6.0) * 1.9);
    return smoothstep(-0.05, 0.35, s) * 1.7;
  }
  if (id < 3.5) { // bars
    return smoothstep(0.15, 0.45, sin(g.x * 14.0)) * 1.9;
  }
  float star = cos(a * 5.0) * 0.5 + 0.5; // star
  return smoothstep(0.0, 0.18, mix(0.28, 0.95, pow(star, 1.5)) - r) * 1.7;
}

void main() {
  vec3 P = vec3(vP.x, ${PLANE_Y.toFixed(2)}, vP.y);
  vec3 d = P - vOrigin.xyz;
  float dist = length(d);
  d /= max(dist, 1e-3);
  vec3 axis = vAxis.xyz;
  float cosOuter = vOrigin.w;
  float t = clamp((dot(d, axis) - cosOuter) / max(1.0 - cosOuter, 1e-5), 0.0, 1.0);
  if (t <= 0.0) discard;
  float edge = smoothstep(0.0, mix(0.10, 1.0, vSoft), t);
  float id = vAxis.w;
  if (id > 0.5) {
    vec3 right = normalize(cross(axis, abs(axis.y) > 0.99 ? vec3(0.0, 0.0, 1.0) : vec3(0.0, 1.0, 0.0)));
    vec3 up = cross(right, axis);
    float s = sqrt(max(1.0 - cosOuter * cosOuter, 1e-5));
    vec2 g = vec2(dot(d, right), dot(d, up)) / s;
    float cr = cos(vColor.w), sr = sin(vColor.w);
    edge *= gobo(mat2(cr, -sr, sr, cr) * g, id);
  }
  float att = 1.0 / (1.0 + dist * dist * 0.012);
  vec3 col = vColor.rgb * edge * att;
  float lum = dot(col, vec3(0.34, 0.46, 0.2));
  oColor = vec4(col, lum);
  oDir = vec4(-d * lum, lum);
}`;

export interface PatchOptions {
  /** darken by crowd density near the floor (use for the dance floor) */
  crowdAO?: boolean;
  /** apply distance haze. Default true */
  haze?: boolean;
  /** scales diffuse + specular from the shared rig. Default 1 */
  gain?: number;
}

export class StageLighting {
  /** Spread into any ShaderMaterial: `uniforms: { ...ctx.lighting.uniforms, uMine: {value: 1} }` and include DR_LIGHTING_PARS. */
  readonly uniforms: Record<string, THREE.IUniform>;

  /** summed wash colours for this frame, handy for tinting particles, haze and LED reflections */
  readonly washes: Record<WashName, THREE.Color> = {
    stage: new THREE.Color(0, 0, 0), back: new THREE.Color(0, 0, 0), left: new THREE.Color(0, 0, 0), right: new THREE.Color(0, 0, 0), top: new THREE.Color(0, 0, 0),
  };
  readonly strobe = new THREE.Color(0, 0, 0);
  readonly ambient = new THREE.Color(0, 0, 0);
  readonly hazeColor = new THREE.Color(0, 0, 0);
  /** extinction per metre. 0.012 = light haze, 0.05 = thick */
  hazeDensity = 0.014;
  /** glossy reflections: assign `material.envMap = lighting.environment` (or leave scene.environment, set by the runtime) */
  environment: THREE.Texture | null = null;

  private readonly target: THREE.WebGLRenderTarget;
  private readonly scene = new THREE.Scene();
  private readonly camera = new THREE.Camera();
  private readonly geometry: THREE.InstancedBufferGeometry;
  private readonly aQuad = new THREE.InstancedBufferAttribute(new Float32Array(MAX_POOLS * 4), 4).setUsage(THREE.DynamicDrawUsage);
  private readonly aOrigin = new THREE.InstancedBufferAttribute(new Float32Array(MAX_POOLS * 4), 4).setUsage(THREE.DynamicDrawUsage);
  private readonly aAxis = new THREE.InstancedBufferAttribute(new Float32Array(MAX_POOLS * 4), 4).setUsage(THREE.DynamicDrawUsage);
  private readonly aColor = new THREE.InstancedBufferAttribute(new Float32Array(MAX_POOLS * 4), 4).setUsage(THREE.DynamicDrawUsage);
  private readonly noOccupancy: THREE.DataTexture;
  private count = 0;

  constructor() {
    const a = LIGHTMAP_AREA;
    this.target = new THREE.WebGLRenderTarget(MAP_W, MAP_H, {
      count: 2, type: THREE.HalfFloatType, format: THREE.RGBAFormat, depthBuffer: false,
      minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter, generateMipmaps: false,
    });
    this.noOccupancy = new THREE.DataTexture(new Uint8Array([0, 0, 0, 255]), 1, 1);
    this.noOccupancy.needsUpdate = true;

    this.uniforms = {
      uDrPool: { value: this.target.textures[0] },
      uDrPoolDir: { value: this.target.textures[1] },
      uDrOccupancy: { value: this.noOccupancy },
      uDrArea: { value: new THREE.Vector4(a.minX, a.minZ, 1 / (a.maxX - a.minX), 1 / (a.maxZ - a.minZ)) },
      uDrAmbient: { value: new THREE.Color() },
      uDrWash: { value: [new THREE.Color(), new THREE.Color(), new THREE.Color(), new THREE.Color(), new THREE.Color()] },
      uDrStrobe: { value: new THREE.Color() },
      uDrHaze: { value: new THREE.Vector4(0, 0, 0, 0.014) },
      uDrEnvTint: { value: new THREE.Color(0.2, 0.2, 0.2) },
      uDrMirror: { value: new THREE.Vector4() },
    };

    this.geometry = new THREE.InstancedBufferGeometry();
    this.geometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array([-1, -1, 1, -1, 1, 1, -1, -1, 1, 1, -1, 1]), 2));
    this.geometry.setAttribute('iQuad', this.aQuad);
    this.geometry.setAttribute('iOrigin', this.aOrigin);
    this.geometry.setAttribute('iAxis', this.aAxis);
    this.geometry.setAttribute('iColor', this.aColor);
    this.geometry.instanceCount = 0;
    this.geometry.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 100);
    const material = new THREE.RawShaderMaterial({
      glslVersion: THREE.GLSL3, vertexShader: POOL_VERT, fragmentShader: POOL_FRAG,
      uniforms: { uDrArea: this.uniforms.uDrArea },
      depthTest: false, depthWrite: false, transparent: true, side: THREE.DoubleSide,
      blending: THREE.CustomBlending, blendEquation: THREE.AddEquation, blendSrc: THREE.OneFactor, blendDst: THREE.OneFactor,
    });
    const mesh = new THREE.Mesh(this.geometry, material);
    mesh.frustumCulled = false;
    this.scene.add(mesh);
  }

  /** The crowd module supplies a density map (R channel, same area as LIGHTMAP_AREA, v = 0 at minZ). */
  setOccupancy(texture: THREE.Texture | null): void {
    this.uniforms.uDrOccupancy.value = texture ?? this.noOccupancy;
  }

  beginFrame(): void {
    this.count = 0;
    for (const w of Object.values(this.washes)) w.setRGB(0, 0, 0);
    this.strobe.setRGB(0, 0, 0);
    this.ambient.setRGB(0.006, 0.006, 0.009);
    this.hazeColor.setRGB(0.0015, 0.0015, 0.0022);
    this.hazeDensity = 0.014;
    (this.uniforms.uDrMirror.value as THREE.Vector4).set(0, 0, 0, 0);
  }

  /** light dots of the mirror ball wandering over the whole room. intensity 1 = clearly visible in a dark breakdown */
  setMirrorBall(color: THREE.Color, intensity: number, angle: number): void {
    (this.uniforms.uDrMirror.value as THREE.Vector4).set(color.r * intensity, color.g * intensity, color.b * intensity, angle);
  }

  /** intensity ~1 = strong wash. Colours are linear. */
  addWash(name: WashName, color: THREE.Color, intensity = 1): void {
    const w = this.washes[name];
    w.r += color.r * intensity; w.g += color.g * intensity; w.b += color.b * intensity;
  }

  /** intensity 1 = normal strobe hit, 3 = blinding */
  addStrobe(color: THREE.Color, intensity = 1): void {
    this.strobe.r += color.r * intensity; this.strobe.g += color.g * intensity; this.strobe.b += color.b * intensity;
  }

  addAmbient(color: THREE.Color, intensity = 1): void {
    this.ambient.r += color.r * intensity; this.ambient.g += color.g * intensity; this.ambient.b += color.b * intensity;
  }

  /** extra glow in the haze */
  addHaze(color: THREE.Color, intensity = 1): void {
    this.hazeColor.r += color.r * intensity; this.hazeColor.g += color.g * intensity; this.hazeColor.b += color.b * intensity;
  }

  /** one spot beam landing on the crowd or floor. Max 256 per frame, extra calls are ignored */
  addPool(s: PoolSpot): void {
    if (this.count >= MAX_POOLS || s.intensity <= 0.001) return;
    const o = s.origin, d = s.direction;
    if (d.y > -0.08) return; // never reaches the crowd plane
    const t = (PLANE_Y - o.y) / d.y;
    if (t <= 0) return;
    const cx = o.x + d.x * t, cz = o.z + d.z * t;
    const half = Math.min(18, (t * Math.tan(Math.min(s.halfAngle, 1.2))) / Math.max(0.12, -d.y) * 1.25 + 0.2);
    const a = LIGHTMAP_AREA;
    if (cx + half < a.minX || cx - half > a.maxX || cz + half < a.minZ || cz - half > a.maxZ) return;
    const i = this.count++ * 4;
    const q = this.aQuad.array as Float32Array, or = this.aOrigin.array as Float32Array;
    const ax = this.aAxis.array as Float32Array, co = this.aColor.array as Float32Array;
    q[i] = cx; q[i + 1] = cz; q[i + 2] = half; q[i + 3] = s.softness ?? 0.5;
    or[i] = o.x; or[i + 1] = o.y; or[i + 2] = o.z; or[i + 3] = Math.cos(s.halfAngle);
    ax[i] = d.x; ax[i + 1] = d.y; ax[i + 2] = d.z; ax[i + 3] = s.gobo ?? 0;
    co[i] = s.color.r * s.intensity; co[i + 1] = s.color.g * s.intensity; co[i + 2] = s.color.b * s.intensity; co[i + 3] = s.goboRotation ?? 0;
  }

  /** upload uniforms and draw the pool map. Called by the runtime after all modules updated */
  commit(renderer: THREE.WebGLRenderer): void {
    const u = this.uniforms;
    const w = u.uDrWash.value as THREE.Color[];
    for (const [name, i] of Object.entries(WASH_INDEX)) w[i].copy(this.washes[name as WashName]);
    (u.uDrAmbient.value as THREE.Color).copy(this.ambient);
    (u.uDrStrobe.value as THREE.Color).copy(this.strobe);

    // haze picks up a little of every source
    const s = this.washes;
    const mix = (k: 'r' | 'g' | 'b') =>
      this.hazeColor[k] + s.stage[k] * 0.011 + s.back[k] * 0.020 + (s.left[k] + s.right[k]) * 0.009 + s.top[k] * 0.012 + this.strobe[k] * 0.055 + this.ambient[k] * 0.25;
    (u.uDrHaze.value as THREE.Vector4).set(mix('r'), mix('g'), mix('b'), this.hazeDensity);
    const env = (k: 'r' | 'g' | 'b') =>
      0.02 + this.ambient[k] + s.stage[k] * 0.35 + s.back[k] * 0.22 + (s.left[k] + s.right[k]) * 0.16 + s.top[k] * 0.3 + this.strobe[k] * 0.8;
    (u.uDrEnvTint.value as THREE.Color).setRGB(env('r'), env('g'), env('b'));

    if (this.count > 0) {
      for (const attr of [this.aQuad, this.aOrigin, this.aAxis, this.aColor]) {
        attr.clearUpdateRanges();
        attr.addUpdateRange(0, this.count * 4);
        attr.needsUpdate = true;
      }
    }
    this.geometry.instanceCount = this.count;
    const prevTarget = renderer.getRenderTarget();
    const prevAlpha = renderer.getClearAlpha();
    renderer.setRenderTarget(this.target);
    renderer.setClearColor(0x000000, 0);
    renderer.clear(true, false, false);
    renderer.render(this.scene, this.camera);
    renderer.setRenderTarget(prevTarget);
    renderer.setClearColor(0x000000, prevAlpha);
  }

  /**
   * Make a MeshStandardMaterial / MeshPhysicalMaterial react to the shared rig.
   * Emissive maps keep working. The environment reflection is tinted by the current light colours.
   */
  patch<T extends THREE.MeshStandardMaterial>(material: T, options: PatchOptions = {}): T {
    const haze = options.haze ?? true;
    const ao = options.crowdAO ?? false;
    const gain = (options.gain ?? 1).toFixed(3);
    material.onBeforeCompile = (shader) => {
      Object.assign(shader.uniforms, this.uniforms);
      shader.fragmentShader = shader.fragmentShader
        .replace('#include <common>', `#include <common>\n${DR_LIGHTING_PARS}`)
        .replace('#include <lights_fragment_maps>', `#include <lights_fragment_maps>
          #if defined( RE_IndirectDiffuse )
            irradiance *= uDrEnvTint;
          #endif
          #if defined( RE_IndirectSpecular )
            radiance *= uDrEnvTint;
          #endif
          #ifdef USE_CLEARCOAT
            clearcoatRadiance *= uDrEnvTint;
          #endif`)
        .replace('#include <lights_fragment_end>', `#include <lights_fragment_end>
          vec3 drWorldPos = cameraPosition + (vec4(-vViewPosition, 0.0) * viewMatrix).xyz;
          vec3 drN = inverseTransformDirection(normal, viewMatrix);
          vec3 drV = normalize(cameraPosition - drWorldPos);
          {
            float drAo = ${ao ? 'drCrowdAO(drWorldPos)' : '1.0'};
            reflectedLight.directDiffuse += drDiffuse(drWorldPos, drN) * material.diffuseContribution * drAo * ${gain};
            float drFres = pow(1.0 - clamp(dot(drN, drV), 0.0, 1.0), 5.0);
            vec3 drF = material.specularColorBlended + (vec3(1.0) - material.specularColorBlended) * drFres * (1.0 - material.roughness * 0.7);
            reflectedLight.directSpecular += drSpecular(drWorldPos, drN, drV, material.roughness) * drF * drAo * ${gain};
          }`);
      if (haze) {
        shader.fragmentShader = shader.fragmentShader.replace('#include <opaque_fragment>',
          '#include <opaque_fragment>\n  gl_FragColor.rgb = drApplyHaze(gl_FragColor.rgb, drWorldPos);');
      }
    };
    material.customProgramCacheKey = () => `dr:${haze}:${ao}:${gain}`;
    material.needsUpdate = true;
    return material;
  }

  /** Small procedural "dark club" reflection map so glossy things have something to reflect. */
  buildEnvironment(renderer: THREE.WebGLRenderer): THREE.Texture {
    const s = new THREE.Scene();
    s.background = new THREE.Color(0.012, 0.012, 0.016);
    const strip = (w: number, h: number, x: number, y: number, z: number, k: number) => {
      const m = new THREE.Mesh(new THREE.PlaneGeometry(w, h), new THREE.MeshBasicMaterial({ color: new THREE.Color(k, k, k), side: THREE.DoubleSide }));
      m.position.set(x, y, z);
      m.lookAt(0, 0, 0);
      s.add(m);
    };
    strip(11, 5, 0, 2.6, 7, 3.2);                                      // LED wall behind the DJ
    for (const z of [-4, -9, -15]) for (const x of [-7, -3.5, 0, 3.5, 7]) strip(0.7, 0.7, x, 7, z, 9); // truss heads
    strip(0.5, 9, -10, 3, -3, 3); strip(0.5, 9, 10, 3, -3, 3);        // side strips
    strip(9, 1.4, 0, 4.2, -16, 1.6);                                   // back screen
    const pmrem = new THREE.PMREMGenerator(renderer);
    const rt = pmrem.fromScene(s, 0.015, 0.1, 60);
    pmrem.dispose();
    this.environment = rt.texture;
    return rt.texture;
  }

  dispose(): void {
    this.target.dispose();
    this.geometry.dispose();
    this.noOccupancy.dispose();
  }
}
