/**
 * What the shaders need to know about each person, in two small textures: one that never changes and one that is uploaded once per
 * frame. Meshes and props only carry the person's index, so a frame costs one upload instead of hundreds of small ones.
 */
import * as THREE from 'three';
import type { CrowdSimOutput } from './director';
import type { PlacedPerson } from './placement';

const LIVE_TEXELS = 3;
const FIXED_TEXELS = 3;

export type Rgb = readonly [number, number, number];

/** GLSL: declares the textures and the fetches */
export const PERSON_PARS = /* glsl */ `
uniform highp sampler2D uLive;  // 0: x, y, z, heading   1: smile, shout, closed eyes, sweat   2: phone, torch, sign, free
uniform highp sampler2D uFixed; // 0: top colour, recolour strength   1: trousers colour, waist height   2: scale, skin tint, hair tint, on a balcony
vec4 drLive(int person, int k) { return texelFetch(uLive, ivec2(k, person), 0); }
vec4 drFixed(int person, int k) { return texelFetch(uFixed, ivec2(k, person), 0); }
`;

function floatTexture(data: Float32Array<ArrayBuffer>, width: number, height: number): THREE.DataTexture {
  const tex = new THREE.DataTexture(data, width, height, THREE.RGBAFormat, THREE.FloatType);
  tex.minFilter = THREE.NearestFilter;
  tex.magFilter = THREE.NearestFilter;
  tex.generateMipmaps = false;
  tex.needsUpdate = true;
  return tex;
}

export class PersonData {
  readonly uniforms: { uLive: { value: THREE.DataTexture }; uFixed: { value: THREE.DataTexture } };
  private readonly live: Float32Array<ArrayBuffer>;

  constructor(people: readonly PlacedPerson[], waist: (p: PlacedPerson) => number, top: (p: PlacedPerson) => Rgb, bottom: (p: PlacedPerson) => Rgb) {
    const n = people.length;
    this.live = new Float32Array(n * LIVE_TEXELS * 4);
    const fixed = new Float32Array(n * FIXED_TEXELS * 4);
    people.forEach((p, i) => {
      const o = i * FIXED_TEXELS * 4;
      fixed.set([...top(p), p.recolorStrength], o);
      fixed.set([...bottom(p), waist(p)], o + 4);
      fixed.set([p.scale, p.skinTint, p.hairTint, p.y > 1 ? 1 : 0], o + 8);
    });
    this.uniforms = {
      uLive: { value: floatTexture(this.live, LIVE_TEXELS, n) },
      uFixed: { value: floatTexture(fixed, FIXED_TEXELS, n) },
    };
  }

  update(sim: CrowdSimOutput): void {
    const live = this.live;
    for (let i = 0; i < sim.count; i++) {
      const o = i * LIVE_TEXELS * 4;
      const f = i * 4;
      live[o] = sim.posX[i];
      live[o + 1] = sim.posY[i];
      live[o + 2] = sim.posZ[i];
      live[o + 3] = sim.heading[i];
      live[o + 4] = sim.face[f];
      live[o + 5] = sim.face[f + 1];
      live[o + 6] = sim.face[f + 2];
      live[o + 7] = sim.sweatLevel[i];
      live[o + 8] = sim.phoneActive[i];
      live[o + 9] = sim.torchActive[i];
      live[o + 10] = sim.signActive[i];
    }
    this.uniforms.uLive.value.needsUpdate = true;
  }

  dispose(): void {
    this.uniforms.uLive.value.dispose();
    this.uniforms.uFixed.value.dispose();
  }
}
