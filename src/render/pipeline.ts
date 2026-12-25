/**
 * RENDER PIPELINE (WebGL2, linear HDR until the very last pass)
 *
 *   1. opaque     layer 0             MSAA RGBA16F + depth texture
 *   2. soft       LAYER_SOFT          half resolution, premultiplied alpha: light beams, smoke, CO2
 *   3. composite  depth-aware upsample of the soft layer over the opaque image
 *   4. crisp      LAYER_CRISP         full resolution, additive: lasers, sparks, lens dots
 *   5. bloom + tone map + grade       to the canvas
 *
 * There is NO hardware depth test in passes 2 and 4. Include DR_DEPTH_PARS and use drSoftFade().
 */
import * as THREE from 'three';
import type { QualitySettings } from '../core/types';

export const LAYER_SOFT = 1;
export const LAYER_CRISP = 2;

export interface DepthUniforms extends Record<string, THREE.IUniform> {
  uDrDepth: THREE.IUniform<THREE.Texture | null>;
  /** 1 / size of the render target that is being drawn right now */
  uDrInvSize: THREE.IUniform<THREE.Vector2>;
  uDrNearFar: THREE.IUniform<THREE.Vector2>;
  uDrInvViewProj: THREE.IUniform<THREE.Matrix4>;
}

/** Include in the fragment shader of anything on LAYER_SOFT or LAYER_CRISP. */
export const DR_DEPTH_PARS = /* glsl */ `
#ifndef DR_DEPTH_PARS
#define DR_DEPTH_PARS
uniform highp sampler2D uDrDepth;
uniform vec2 uDrInvSize;
uniform vec2 uDrNearFar;
uniform highp mat4 uDrInvViewProj;
float drRawDepth() { return texture2D(uDrDepth, gl_FragCoord.xy * uDrInvSize).x; }
/** distance along the view axis (metres) of the solid surface behind this pixel */
float drSceneDist() {
  float z = drRawDepth();
  return uDrNearFar.x * uDrNearFar.y / (uDrNearFar.y - z * (uDrNearFar.y - uDrNearFar.x));
}
/** 1 in front of solid things, fading to 0 over 'range' metres where it touches them. viewDist = -mvPosition.z */
float drSoftFade(float viewDist, float range) { return clamp((drSceneDist() - viewDist) / max(range, 1e-3), 0.0, 1.0); }
vec3 drSceneWorldPos() {
  vec4 p = uDrInvViewProj * vec4(vec3(gl_FragCoord.xy * uDrInvSize, drRawDepth()) * 2.0 - 1.0, 1.0);
  return p.xyz / p.w;
}
#endif
`;

const FS_VERT = /* glsl */ `
precision highp float;
in vec3 position;
out vec2 vUv;
void main() { vUv = position.xy * 0.5 + 0.5; gl_Position = vec4(position.xy, 0.0, 1.0); }`;

const COMPOSITE_FRAG = /* glsl */ `
precision highp float;
in vec2 vUv;
out vec4 o;
uniform sampler2D uScene;
uniform sampler2D uSoft;
uniform highp sampler2D uDepth;
uniform vec2 uSoftSize;
uniform vec2 uNearFar;
float lin(float z) { return uNearFar.x * uNearFar.y / (uNearFar.y - z * (uNearFar.y - uNearFar.x)); }
void main() {
  vec3 scene = texture(uScene, vUv).rgb;
  // joint bilateral upsample: keep heads in front of a beam crisp
  float d0 = lin(texture(uDepth, vUv).x);
  vec2 p = vUv * uSoftSize - 0.5;
  vec2 f = fract(p);
  vec2 base = (floor(p) + 0.5) / uSoftSize;
  vec2 px = 1.0 / uSoftSize;
  vec4 sum = vec4(0.0);
  float w = 0.0;
  for (int j = 0; j < 2; j++) for (int i = 0; i < 2; i++) {
    vec2 uv = base + vec2(float(i), float(j)) * px;
    float bw = (i == 0 ? 1.0 - f.x : f.x) * (j == 0 ? 1.0 - f.y : f.y);
    float d = lin(texture(uDepth, uv).x);
    float dw = 1.0 / (0.02 + abs(d - d0) / max(d0, 0.1));
    float k = bw * dw + 1e-5;
    sum += texture(uSoft, uv) * k;
    w += k;
  }
  sum /= w;
  o = vec4(scene * (1.0 - clamp(sum.a, 0.0, 1.0)) + sum.rgb, 1.0);
}`;

const DOWN_FRAG = /* glsl */ `
precision highp float;
in vec2 vUv;
out vec4 o;
uniform sampler2D uTex;
uniform vec2 uPx;
uniform float uFirst;
vec3 s(vec2 d) { return min(texture(uTex, vUv + d * uPx).rgb, vec3(64.0)); }
float karis(vec3 c) { return 1.0 / (1.0 + max(max(c.r, c.g), c.b)); }
void main() {
  vec3 a = s(vec2(-2, 2)), b = s(vec2(0, 2)), c = s(vec2(2, 2));
  vec3 d = s(vec2(-2, 0)), e = s(vec2(0)), f = s(vec2(2, 0));
  vec3 g = s(vec2(-2, -2)), h = s(vec2(0, -2)), i = s(vec2(2, -2));
  vec3 j = s(vec2(-1, 1)), k = s(vec2(1, 1)), l = s(vec2(-1, -1)), m = s(vec2(1, -1));
  if (uFirst > 0.5) {
    vec3 q0 = (a + b + d + e) * 0.25, q1 = (b + c + e + f) * 0.25, q2 = (d + e + g + h) * 0.25, q3 = (e + f + h + i) * 0.25, q4 = (j + k + l + m) * 0.25;
    float w0 = karis(q0) * 0.125, w1 = karis(q1) * 0.125, w2 = karis(q2) * 0.125, w3 = karis(q3) * 0.125, w4 = karis(q4) * 0.5;
    o = vec4((q0 * w0 + q1 * w1 + q2 * w2 + q3 * w3 + q4 * w4) / (w0 + w1 + w2 + w3 + w4), 1.0);
  } else {
    o = vec4(e * 0.125 + (a + c + g + i) * 0.03125 + (b + d + f + h) * 0.0625 + (j + k + l + m) * 0.125, 1.0);
  }
}`;

const UP_FRAG = /* glsl */ `
precision highp float;
in vec2 vUv;
out vec4 o;
uniform sampler2D uTex;   // smaller level
uniform sampler2D uBase;  // same level from the down chain
uniform vec2 uPx;
uniform float uMix;
void main() {
  vec3 c = texture(uTex, vUv).rgb * 4.0;
  c += (texture(uTex, vUv + vec2(uPx.x, 0)).rgb + texture(uTex, vUv - vec2(uPx.x, 0)).rgb + texture(uTex, vUv + vec2(0, uPx.y)).rgb + texture(uTex, vUv - vec2(0, uPx.y)).rgb) * 2.0;
  c += texture(uTex, vUv + uPx).rgb + texture(uTex, vUv - uPx).rgb + texture(uTex, vUv + vec2(uPx.x, -uPx.y)).rgb + texture(uTex, vUv + vec2(-uPx.x, uPx.y)).rgb;
  o = vec4(mix(texture(uBase, vUv).rgb, c / 16.0, uMix), 1.0);
}`;

const FINAL_FRAG = /* glsl */ `
precision highp float;
in vec2 vUv;
out vec4 o;
uniform sampler2D uScene;
uniform sampler2D uBloom;
uniform sampler2D uBloomWide;
uniform vec2 uSize;
uniform float uTime;
uniform float uExposure;
uniform float uBloomAmt;
uniform float uVignette;
uniform float uGrain;
uniform float uAberration;
uniform float uFlash;
uniform vec3 uFlashColor;
uniform float uSaturation;

float hash(vec3 p) { p = fract(p * 0.1031); p += dot(p, p.yzx + 33.33); return fract((p.x + p.y) * p.z); }

/** filmic curve on the peak channel: keeps laser and LED colours saturated, only the hottest cores go white */
vec3 tonemap(vec3 c) {
  c = max(c, vec3(0.0));
  float peak = max(max(c.r, c.g), max(c.b, 1e-5));
  vec3 ratio = c / peak;
  float x = peak * 1.05;
  float t = (x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14);
  float desat = smoothstep(1.2, 14.0, peak) * 0.85;
  ratio = mix(ratio, vec3(1.0), desat);
  // skin and mid tones follow a soft per channel curve so they do not look plastic
  vec3 y = c * 1.05;
  vec3 perChannel = (y * (2.51 * y + 0.03)) / (y * (2.43 * y + 0.59) + 0.14);
  return clamp(mix(perChannel, ratio * clamp(t, 0.0, 1.0), 0.62), 0.0, 1.0);
}
vec3 toSrgb(vec3 c) { return mix(c * 12.92, 1.055 * pow(max(c, vec3(0.0031308)), vec3(1.0 / 2.4)) - 0.055, step(vec3(0.0031308), c)); }

void main() {
  vec2 q = vUv - 0.5;
  float r2 = dot(q, q);
  vec3 scene;
  if (uAberration > 0.0) {
    vec2 off = q * r2 * uAberration;
    scene = vec3(texture(uScene, vUv + off).r, texture(uScene, vUv).g, texture(uScene, vUv - off).b);
  } else scene = texture(uScene, vUv).rgb;
  vec3 bloom = texture(uBloom, vUv).rgb;
  vec3 wide = texture(uBloomWide, vUv).rgb;
  vec3 c = mix(scene, bloom, uBloomAmt) + wide * uBloomAmt * 0.35;
  c += uFlashColor * uFlash * (0.35 + 0.65 * (1.0 - r2));
  c *= uExposure * (1.0 - uVignette * smoothstep(0.12, 0.72, r2));
  float l = dot(c, vec3(0.2126, 0.7152, 0.0722));
  c = max(mix(vec3(l), c, uSaturation), vec3(0.0));
  c = toSrgb(tonemap(c));
  float g = hash(vec3(gl_FragCoord.xy, mod(uTime * 60.0, 1024.0))) - 0.5;
  c += g * (uGrain * (1.0 - 0.6 * l) + 1.0 / 255.0);
  o = vec4(c, 1.0);
}`;

class Pass {
  private static readonly geometry = (() => {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(new Float32Array([-1, -1, 0, 3, -1, 0, -1, 3, 0]), 3));
    g.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 4);
    return g;
  })();
  private static readonly camera = new THREE.Camera();
  readonly material: THREE.RawShaderMaterial;
  private readonly scene = new THREE.Scene();
  constructor(fragmentShader: string, readonly uniforms: Record<string, THREE.IUniform>) {
    this.material = new THREE.RawShaderMaterial({ glslVersion: THREE.GLSL3, vertexShader: FS_VERT, fragmentShader, uniforms, depthTest: false, depthWrite: false });
    const mesh = new THREE.Mesh(Pass.geometry, this.material);
    mesh.frustumCulled = false;
    this.scene.add(mesh);
  }
  render(renderer: THREE.WebGLRenderer, target: THREE.WebGLRenderTarget | null): void {
    renderer.setRenderTarget(target);
    renderer.render(this.scene, Pass.camera);
  }
}

export interface PostSettings {
  exposure: number;
  /** 0..1, typical 0.08-0.2 */
  bloom: number;
  vignette: number;
  grain: number;
  aberration: number;
  saturation: number;
  /** full screen flash 0..1, for blinders and pyro */
  flash: number;
  flashColor: THREE.Color;
}

const BLOOM_LEVELS = 7;

export class RenderPipeline {
  readonly depth: DepthUniforms = {
    uDrDepth: { value: null },
    uDrInvSize: { value: new THREE.Vector2(1, 1) },
    uDrNearFar: { value: new THREE.Vector2(0.05, 160) },
    uDrInvViewProj: { value: new THREE.Matrix4() },
  };
  readonly post: PostSettings = {
    exposure: 1, bloom: 0.13, vignette: 0.42, grain: 0.022, aberration: 0.005, saturation: 1.06, flash: 0, flashColor: new THREE.Color(1, 1, 1),
  };
  width = 0;
  height = 0;
  /** where the finished picture goes. null = to the screen */
  screen: THREE.WebGLRenderTarget | null = null;

  private hdr!: THREE.WebGLRenderTarget;
  private composite!: THREE.WebGLRenderTarget;
  private soft!: THREE.WebGLRenderTarget;
  private down: THREE.WebGLRenderTarget[] = [];
  private up: THREE.WebGLRenderTarget[] = [];
  private msaa = -1;

  private readonly compositePass = new Pass(COMPOSITE_FRAG, {
    uScene: { value: null }, uSoft: { value: null }, uDepth: { value: null }, uSoftSize: { value: new THREE.Vector2() }, uNearFar: this.depth.uDrNearFar,
  });
  private readonly downPass = new Pass(DOWN_FRAG, { uTex: { value: null }, uPx: { value: new THREE.Vector2() }, uFirst: { value: 0 } });
  private readonly upPass = new Pass(UP_FRAG, { uTex: { value: null }, uBase: { value: null }, uPx: { value: new THREE.Vector2() }, uMix: { value: 0.62 } });
  private readonly finalPass = new Pass(FINAL_FRAG, {
    uScene: { value: null }, uBloom: { value: null }, uBloomWide: { value: null }, uSize: { value: new THREE.Vector2() }, uTime: { value: 0 },
    uExposure: { value: 1 }, uBloomAmt: { value: 0.1 }, uVignette: { value: 0.4 }, uGrain: { value: 0.02 }, uAberration: { value: 0 },
    uFlash: { value: 0 }, uFlashColor: { value: this.post.flashColor }, uSaturation: { value: 1 },
  });

  constructor(private readonly renderer: THREE.WebGLRenderer, private readonly scene: THREE.Scene, private readonly camera: THREE.PerspectiveCamera) {
    renderer.autoClear = false;
    renderer.toneMapping = THREE.NoToneMapping;
    renderer.info.autoReset = false;
  }

  /** width / height are device pixels */
  resize(width: number, height: number, quality: QualitySettings): void {
    width = Math.max(16, Math.floor(width));
    height = Math.max(16, Math.floor(height));
    if (width === this.width && height === this.height && quality.msaa === this.msaa) return;
    this.width = width; this.height = height; this.msaa = quality.msaa;
    this.disposeTargets();
    const opts = { type: THREE.HalfFloatType, format: THREE.RGBAFormat, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter, generateMipmaps: false, depthBuffer: false } as const;
    const depthTexture = new THREE.DepthTexture(width, height, THREE.UnsignedIntType);
    depthTexture.minFilter = depthTexture.magFilter = THREE.NearestFilter;
    this.hdr = new THREE.WebGLRenderTarget(width, height, { ...opts, depthBuffer: true, samples: quality.msaa, depthTexture });
    this.composite = new THREE.WebGLRenderTarget(width, height, opts);
    const sw = Math.ceil(width / 2), sh = Math.ceil(height / 2);
    this.soft = new THREE.WebGLRenderTarget(sw, sh, opts);
    let w = sw, h = sh;
    this.down = []; this.up = [];
    for (let i = 0; i < BLOOM_LEVELS && w > 4 && h > 4; i++) {
      this.down.push(new THREE.WebGLRenderTarget(w, h, opts));
      this.up.push(new THREE.WebGLRenderTarget(w, h, opts));
      w = Math.ceil(w / 2); h = Math.ceil(h / 2);
    }
    this.depth.uDrDepth.value = depthTexture;
  }

  render(time: number): void {
    const { renderer, scene, camera } = this;
    renderer.info.reset();
    camera.updateMatrixWorld();
    this.depth.uDrNearFar.value.set(camera.near, camera.far);
    this.depth.uDrInvViewProj.value.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse).invert();

    // 1 opaque
    camera.layers.set(0);
    renderer.setRenderTarget(this.hdr);
    renderer.setClearColor(0x000000, 1);
    renderer.clear(true, true, false);
    renderer.render(scene, camera);

    // 2 soft volumetrics, half resolution
    camera.layers.set(LAYER_SOFT);
    this.depth.uDrInvSize.value.set(1 / this.soft.width, 1 / this.soft.height);
    renderer.setRenderTarget(this.soft);
    renderer.setClearColor(0x000000, 0);
    renderer.clear(true, false, false);
    renderer.render(scene, camera);

    // 3 composite
    const cu = this.compositePass.uniforms;
    cu.uScene.value = this.hdr.texture; cu.uSoft.value = this.soft.texture; cu.uDepth.value = this.depth.uDrDepth.value;
    cu.uSoftSize.value.set(this.soft.width, this.soft.height);
    this.compositePass.render(renderer, this.composite);

    // 4 crisp additive
    camera.layers.set(LAYER_CRISP);
    this.depth.uDrInvSize.value.set(1 / this.width, 1 / this.height);
    renderer.setRenderTarget(this.composite);
    renderer.render(scene, camera);
    camera.layers.set(0);

    // 5 bloom
    let src: THREE.WebGLRenderTarget = this.composite;
    this.down.forEach((dst, i) => {
      const u = this.downPass.uniforms;
      u.uTex.value = src.texture; u.uPx.value.set(1 / src.width, 1 / src.height); u.uFirst.value = i === 0 ? 1 : 0;
      this.downPass.render(renderer, dst);
      src = dst;
    });
    let small: THREE.WebGLRenderTarget = this.down[this.down.length - 1];
    for (let i = this.down.length - 2; i >= 0; i--) {
      const u = this.upPass.uniforms;
      u.uTex.value = small.texture; u.uBase.value = this.down[i].texture; u.uPx.value.set(1 / small.width, 1 / small.height);
      this.upPass.render(renderer, this.up[i]);
      small = this.up[i];
    }

    const f = this.finalPass.uniforms, p = this.post;
    f.uScene.value = this.composite.texture; f.uBloom.value = small.texture; f.uBloomWide.value = this.up[Math.min(3, this.up.length - 2)].texture;
    f.uSize.value.set(this.width, this.height); f.uTime.value = time;
    f.uExposure.value = p.exposure; f.uBloomAmt.value = p.bloom; f.uVignette.value = p.vignette; f.uGrain.value = p.grain;
    f.uAberration.value = p.aberration; f.uFlash.value = p.flash; f.uSaturation.value = p.saturation;
    this.finalPass.render(renderer, this.screen);
  }

  private disposeTargets(): void {
    if (!this.hdr) return;
    this.hdr.depthTexture?.dispose();
    for (const t of [this.hdr, this.composite, this.soft, ...this.down, ...this.up]) t.dispose();
  }

  dispose(): void { this.disposeTargets(); }
}
