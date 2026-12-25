import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { gradientOf, loadSettings, DEFAULT_SETTINGS } from '../../src/app/settings';
import { PaletteDirector } from '../../src/brain/palettes';
import { GRADIENTS, PALETTES, clonePalette, gradientLooks, lampColor, type Gradient } from '../../src/core/palettes';
import type { Palette, ShowEventType } from '../../src/core/types';

const ORANGE_RED = GRADIENTS.find((g) => g.id === 'orange-red')!;
const luminance = (c: THREE.Color) => 0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b;
/** how far a colour is from the straight line between two others */
function offLine(c: THREE.Color, from: THREE.Color, to: THREE.Color): number {
  const v = (x: THREE.Color) => new THREE.Vector3(x.r, x.g, x.b);
  return new THREE.Line3(v(from), v(to)).closestPointToPoint(v(c), true, new THREE.Vector3()).distanceTo(v(c));
}
function night(gradient: Gradient | null, each: (p: Palette, event: ShowEventType | '') => void): void {
  const director = new PaletteDirector(), palette = clonePalette(PALETTES[0]);
  director.seedFrom('Some track');
  director.setGradient(gradient);
  const story: ShowEventType[] = ['start', 'phrase', 'breakdown', 'drop', 'phrase', 'cut', 'breakdown', 'drop', 'transitionEnd', 'drop', 'drop'];
  director.update(palette, 0, 1 / 60);
  each(palette, '');
  for (const type of story) {
    director.onEvent({ type, time: 0, beat: 0, strength: 1 });
    for (let i = 0; i < 1200; i++) director.update(palette, 2 / 60, 1 / 60);
    each(palette, type);
  }
}

describe('light colors picked by the DJ', () => {
  it('stay between the two colors all night', () => {
    const from = lampColor(ORANGE_RED.from)!, to = lampColor(ORANGE_RED.to)!;
    night(ORANGE_RED, (p) => {
      expect(p.chosen).toBe(true);
      expect(offLine(p.a, from, to)).toBeLessThan(0.02);
      expect(offLine(p.b, from, to)).toBeLessThan(0.02);
      expect(p.a.b + p.b.b).toBeLessThan(0.2); // no blue anywhere
    });
  });
  it('still change with every drop', () => {
    let before = '';
    night(ORANGE_RED, (p, event) => {
      const now = `${p.a.getHexString()} ${p.b.getHexString()}`;
      if (event === 'drop') expect(now).not.toBe(before);
      before = now;
    });
  });
  it('are there from the first frame on', () => {
    const director = new PaletteDirector(), palette = clonePalette(PALETTES[0]);
    director.setGradient(ORANGE_RED);
    director.update(palette, 0, 1 / 60);
    expect(palette.a.r).toBeGreaterThan(0.9);
    expect(palette.a.b).toBeLessThan(0.05);
  });
  it('give way to the music again', () => {
    const seen = new Set<string>();
    night(null, (p) => { expect(p.chosen).toBe(false); seen.add(p.name); });
    expect(seen.size).toBeGreaterThan(4);
  });
  it('move without a jump while one of them is being changed', () => {
    const director = new PaletteDirector(), palette = clonePalette(PALETTES[0]);
    director.setGradient(ORANGE_RED);
    director.update(palette, 0, 1 / 60);
    director.onEvent({ type: 'drop', time: 0, beat: 0, strength: 1 });
    for (let i = 0; i < 60; i++) director.update(palette, 0, 1 / 60);
    const before = palette.a.clone();
    director.setGradient({ ...ORANGE_RED, from: '#ff7c04' });
    for (let i = 0; i < 60; i++) director.update(palette, 0, 1 / 60);
    expect(Math.abs(palette.a.r - before.r) + Math.abs(palette.a.g - before.g) + Math.abs(palette.a.b - before.b)).toBeLessThan(0.05);
  });
});

describe('lamps', () => {
  it('show every color in a brightness the room is made for', () => {
    for (const hex of ['#000030', '#0000ff', '#330000', '#ffffff', '#ffff00', '#00ffff', '#ff0000', '#804000', ...GRADIENTS.flatMap((g) => [g.from, g.to])]) {
      const c = lampColor(hex)!;
      expect(luminance(c), hex).toBeGreaterThan(0.119);
      expect(luminance(c), hex).toBeLessThan(0.751);
      expect(Math.min(c.r, c.g, c.b), hex).toBeGreaterThanOrEqual(0);
      expect(Math.max(c.r, c.g, c.b), hex).toBeLessThanOrEqual(1);
    }
  });
  it('treat black as the other color, and two times black as white', () => {
    const [only] = gradientLooks({ id: '', name: '', from: '#000000', to: '#ff0014' });
    expect(only.a.getHexString()).toBe(only.b.getHexString());
    expect(gradientLooks({ id: '', name: '', from: '#000000', to: '#000000' })[0].a.getHexString()).toBe('ffffff');
  });
  it('have an accent that is lighter than both colors', () => {
    for (const g of GRADIENTS) for (const p of gradientLooks(g)) expect(luminance(p.c), g.name).toBeGreaterThanOrEqual(Math.max(luminance(p.a), luminance(p.b)) * 0.99);
  });
});

describe('the setting', () => {
  it('knows the ready-made gradients, the own one and nothing else', () => {
    expect(new Set(GRADIENTS.map((g) => g.id)).size).toBe(GRADIENTS.length);
    for (const g of GRADIENTS) { expect(lampColor(g.from)).not.toBeNull(); expect(lampColor(g.to)).not.toBeNull(); }
    expect(gradientOf(DEFAULT_SETTINGS)).toBeNull();
    expect(gradientOf({ ...DEFAULT_SETTINGS, colors: 'orange-red' })).toEqual(ORANGE_RED);
    expect(gradientOf({ ...DEFAULT_SETTINGS, colors: 'own', ownFrom: '#123456', ownTo: '#abcdef' })).toMatchObject({ from: '#123456', to: '#abcdef' });
    expect(gradientOf({ ...DEFAULT_SETTINGS, colors: 'something old' })).toBeNull();
  });
  it('survives damaged settings', () => {
    const store = new Map([['droproom.settings.v1', JSON.stringify({ colors: 'own', ownFrom: 'red', ownTo: 5 })]]);
    (globalThis as { localStorage?: unknown }).localStorage = { getItem: (k: string) => store.get(k) ?? null, setItem: () => undefined };
    const g = gradientOf(loadSettings())!;
    delete (globalThis as { localStorage?: unknown }).localStorage;
    expect(g.to).toBe(DEFAULT_SETTINGS.ownTo);
    const [look] = gradientLooks(g);
    expect(look.a.getHexString()).toBe(look.b.getHexString()); // the color that cannot be read counts as the other one
  });
});
