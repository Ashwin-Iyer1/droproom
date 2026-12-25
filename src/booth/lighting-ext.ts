/**
 * Local booth lighting extension on top of StageLighting.patch().
 * Adds zero three.js lights: injects the gooseneck tungsten lamp cone, soft laptop screen
 * bounce, and desk LED rim fill directly into the booth PBR fragment shaders.
 */
import * as THREE from 'three';
import type { PatchOptions, StageLighting } from '../render/lighting';

export interface BoothLocalLightUniforms extends Record<string, THREE.IUniform> {
  uBoothLampPos: THREE.IUniform<THREE.Vector3>;
  uBoothLampDir: THREE.IUniform<THREE.Vector3>;
  uBoothLampCol: THREE.IUniform<THREE.Color>;
  uBoothLaptopPos: THREE.IUniform<THREE.Vector3>;
  uBoothLaptopDir: THREE.IUniform<THREE.Vector3>;
  uBoothLaptopCol: THREE.IUniform<THREE.Color>;
  uBoothEdgeCol: THREE.IUniform<THREE.Color>;
  uBoothEdgeY: THREE.IUniform<number>;
  uBoothEdgeZ: THREE.IUniform<number>;
}

export function createBoothLocalUniforms(): BoothLocalLightUniforms {
  return {
    uBoothLampPos: { value: new THREE.Vector3(0.28, 2.63, -0.41) },
    uBoothLampDir: { value: new THREE.Vector3(-0.46, -0.84, 0.28).normalize() },
    uBoothLampCol: { value: new THREE.Color(1.0, 0.46, 0.14).multiplyScalar(0.95) },
    uBoothLaptopPos: { value: new THREE.Vector3(-0.52, 2.52, -0.30) },
    uBoothLaptopDir: { value: new THREE.Vector3(0.45, -0.22, 0.86).normalize() },
    uBoothLaptopCol: { value: new THREE.Color(0.24, 0.46, 0.88).multiplyScalar(0.26) },
    uBoothEdgeCol: { value: new THREE.Color(0.2, 0.5, 1.0).multiplyScalar(0.08) },
    uBoothEdgeY: { value: 2.412 },
    uBoothEdgeZ: { value: 0.036 },
  };
}

const BOOTH_LOCAL_PARS = /* glsl */ `
#ifndef DR_BOOTH_LOCAL_PARS
#define DR_BOOTH_LOCAL_PARS
uniform vec3 uBoothLampPos;
uniform vec3 uBoothLampDir;
uniform vec3 uBoothLampCol;
uniform vec3 uBoothLaptopPos;
uniform vec3 uBoothLaptopDir;
uniform vec3 uBoothLaptopCol;
uniform vec3 uBoothEdgeCol;
uniform float uBoothEdgeY;
uniform float uBoothEdgeZ;

float drBoothWrap(float ndl, float w) { return max((ndl + w) / (1.0 + w), 0.0); }

float drBoothSpec(vec3 n, vec3 v, vec3 L, float rough) {
  vec3 h = normalize(L + v);
  float a = max(rough * rough, 0.012);
  float a2 = a * a;
  float nh = max(dot(n, h), 0.0);
  float d = nh * nh * (a2 - 1.0) + 1.0;
  float nl = max(dot(n, L), 0.0);
  float vis = 0.25 / mix(max(nl, 0.05), 1.0, a);
  return min(a2 / (d * d) * vis, 24.0) * nl;
}

void drBoothLocalLights(
  vec3 wp, vec3 n, vec3 v, float rough, vec3 f0,
  out vec3 outDiff, out vec3 outSpec
) {
  outDiff = vec3(0.0);
  outSpec = vec3(0.0);

  // 1. Gooseneck warm tungsten spot pool
  {
    vec3 toL = uBoothLampPos - wp;
    float d2 = dot(toL, toL);
    float d = sqrt(max(d2, 1e-5));
    vec3 L = toL / d;
    float cosA = dot(-L, uBoothLampDir);
    // Warm focused tungsten pool (~46 deg half cone, smooth feathered edge)
    float cone = smoothstep(0.50, 0.88, cosA);
    float att = cone / (0.048 + d2 * 3.6);
    vec3 rad = uBoothLampCol * att;
    outDiff += rad * drBoothWrap(dot(n, L), 0.14);
    outSpec += rad * drBoothSpec(n, v, L, max(rough, 0.10)) * f0;
  }

  // 2. Laptop screen soft area bounce
  {
    vec3 toL = uBoothLaptopPos - wp;
    float d2 = dot(toL, toL);
    float d = sqrt(max(d2, 1e-5));
    vec3 L = toL / d;
    float front = smoothstep(-0.15, 0.65, dot(-L, uBoothLaptopDir));
    float att = front / (0.08 + d2 * 5.2);
    vec3 rad = uBoothLaptopCol * att;
    outDiff += rad * drBoothWrap(dot(n, L), 0.35);
    outSpec += rad * drBoothSpec(n, v, L, max(rough, 0.22)) * f0 * 0.7;
  }

  // 3. Subtle DJ-edge palette LED bar bounce onto near desk & controller front bevel
  {
    vec3 nearPt = vec3(clamp(wp.x, -0.76, 0.76), uBoothEdgeY, uBoothEdgeZ);
    vec3 toL = nearPt - wp;
    float d2 = dot(toL, toL);
    float d = sqrt(max(d2, 1e-5));
    vec3 L = toL / d;
    float att = 1.0 / (0.03 + d2 * 16.0);
    outDiff += uBoothEdgeCol * att * drBoothWrap(dot(n, L), 0.4);
  }
}
#endif
`;

/**
 * Patches a MeshStandardMaterial with StageLighting AND local booth lights (gooseneck lamp + laptop glow).
 */
export function patchBoothMaterial<T extends THREE.MeshStandardMaterial>(
  lighting: StageLighting,
  material: T,
  localUniforms: BoothLocalLightUniforms,
  options: PatchOptions = {},
): T {
  lighting.patch(material, options);
  const prevCompile = material.onBeforeCompile;
  const prevKey = material.customProgramCacheKey;
  material.onBeforeCompile = (shader, renderer) => {
    prevCompile.call(material, shader, renderer);
    Object.assign(shader.uniforms, localUniforms);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>\n${BOOTH_LOCAL_PARS}`)
      .replace(
        'reflectedLight.directSpecular += drSpecular(drWorldPos, drN, drV, material.roughness) * drF * drAo *',
        `{
          vec3 blDiff = vec3(0.0);
          vec3 blSpec = vec3(0.0);
          drBoothLocalLights(drWorldPos, drN, drV, material.roughness, drF, blDiff, blSpec);
          reflectedLight.directDiffuse += blDiff * material.diffuseContribution;
          reflectedLight.directSpecular += blSpec;
        }
        reflectedLight.directSpecular += drSpecular(drWorldPos, drN, drV, material.roughness) * drF * drAo *`,
      );
  };
  material.customProgramCacheKey = () => `${prevKey.call(material)}:boothLocal`;
  material.needsUpdate = true;
  return material;
}
