import * as THREE from 'three';
import type { Palette } from './types';

/** linear RGB, deliberately saturated. a = dominant, b = contrast, c = accent */
const raw: Array<[string, [number, number, number], [number, number, number], [number, number, number]]> = [
  ['Ultraviolet', [0.30, 0.02, 1.00], [0.00, 0.62, 1.00], [1.00, 0.03, 0.42]],
  ['Infrared', [1.00, 0.015, 0.02], [1.00, 0.26, 0.02], [1.00, 0.72, 0.42]],
  ['Arctic', [0.02, 0.34, 1.00], [0.30, 0.86, 1.00], [0.90, 0.96, 1.00]],
  ['Acid', [0.12, 1.00, 0.04], [0.00, 0.10, 0.90], [0.80, 1.00, 0.12]],
  ['Sunset', [1.00, 0.16, 0.02], [0.80, 0.01, 0.36], [1.00, 0.55, 0.10]],
  ['Magenta', [1.00, 0.02, 0.50], [0.10, 0.04, 1.00], [0.10, 0.90, 1.00]],
  ['Emerald', [0.00, 0.85, 0.32], [0.00, 0.40, 0.90], [0.65, 1.00, 0.75]],
  ['Gold', [1.00, 0.42, 0.05], [1.00, 0.08, 0.01], [1.00, 0.86, 0.60]],
  ['Lagoon', [0.00, 0.70, 0.75], [0.45, 0.02, 1.00], [1.00, 0.30, 0.55]],
  ['Whiteout', [0.80, 0.90, 1.00], [0.04, 0.20, 1.00], [1.00, 1.00, 1.00]],
];

export const PALETTES: readonly Palette[] = raw.map(([name, a, b, c]) => ({
  name, chosen: false, a: new THREE.Color().setRGB(...a), b: new THREE.Color().setRGB(...b), c: new THREE.Color().setRGB(...c),
}));

export function clonePalette(p: Palette): Palette {
  return { name: p.name, chosen: p.chosen, a: p.a.clone(), b: p.b.clone(), c: p.c.clone() };
}

/** move `target` towards `to` by k (0..1) */
export function blendPalette(target: Palette, to: Palette, k: number): void {
  target.name = to.name; target.chosen = to.chosen;
  target.a.lerp(to.a, k); target.b.lerp(to.b, k); target.c.lerp(to.c, k);
}

// ───────────── colours picked by the DJ ─────────────

/** two colours, #rrggbb. The whole show stays between them */
export interface Gradient { id: string; name: string; from: string; to: string }

export const GRADIENTS: readonly Gradient[] = [
  { id: 'blue-pink', name: 'Blue to pink', from: '#1f3bff', to: '#ff1a8c' },
  { id: 'orange-red', name: 'Orange to red', from: '#ff7a00', to: '#ff0014' },
  { id: 'gold-pink', name: 'Gold to pink', from: '#ffb000', to: '#ff1f6b' },
  { id: 'red-purple', name: 'Red to purple', from: '#ff0a28', to: '#7a14ff' },
  { id: 'purple-cyan', name: 'Purple to cyan', from: '#7a1cff', to: '#00c8ff' },
  { id: 'green-blue', name: 'Green to blue', from: '#16e05a', to: '#0a50ff' },
  { id: 'green-yellow', name: 'Green to yellow', from: '#1fe04a', to: '#ffe100' },
  { id: 'white-blue', name: 'White to blue', from: '#e8f4ff', to: '#1450ff' },
];

const WHITE = new THREE.Color(1, 1, 1);
const luminance = (c: THREE.Color): number => 0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b;
/** the rig is balanced for colours between these two: deep blue would leave the room dark, white on white would burn it out */
const DARKEST = 0.12, BRIGHTEST = 0.75;

/** the colour as a lamp shows it. Lamps have no dark colours, only less light: black is null */
export function lampColor(hex: string): THREE.Color | null {
  if (!/^#[0-9a-f]{6}$/i.test(hex)) return null;
  const c = new THREE.Color(hex), most = Math.max(c.r, c.g, c.b);
  if (most < 0.004) return null;
  c.multiplyScalar(1 / most);
  const l = luminance(c);
  if (l < DARKEST) c.lerp(WHITE, (DARKEST - l) / (1 - l));
  else if (l > BRIGHTEST) c.multiplyScalar(BRIGHTEST / l);
  return c;
}

/** the looks inside one gradient: all of it, both ways round (for the hard parts), then its two halves (for the calm parts) */
export function gradientLooks({ name, from, to }: Gradient): Palette[] {
  const a = lampColor(from) ?? lampColor(to) ?? WHITE.clone(), b = lampColor(to) ?? a.clone();
  const middle = a.clone().lerp(b, 0.5);
  // sparkle: a light tint of the brighter end
  const light = luminance(a) > luminance(b) ? a : b;
  const c = new THREE.Color(Math.sqrt(light.r), Math.sqrt(light.g), Math.sqrt(light.b)).lerp(WHITE, 0.2);
  return [[a, b], [b, a], [a, middle], [middle, b]].map(([x, y]) => ({ name, chosen: true, a: x.clone(), b: y.clone(), c: c.clone() }));
}
