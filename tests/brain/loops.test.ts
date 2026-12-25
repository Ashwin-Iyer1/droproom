import { describe, expect, it } from 'vitest';
import type { LoopButton } from '../../src/core/types';
import { MAC, NORMAL_PC } from './label';
import { rigWithTrack, type Rig } from './rig';

/**
 * Loops on the way to the drop at beat 160, played for the first time with a real set on 2026-12-25: the countdown started over each time the
 * record jumped back, and the crowd raced through the beats it seemed to have missed.
 */
const BEAT = 60 / 126;
interface Desk { name: string; build: (seed: number) => Rig; buttons: boolean }
const DESKS: Desk[] = [
  { name: 'on a PC', buttons: false, build: (seed) => { const r = rigWithTrack(126, seed, NORMAL_PC); r.soundDelay = 0.1; r.brain.soundDelay.start(0.1); return r; } },
  { name: 'on a Mac', buttons: false, build: (seed) => { const r = rigWithTrack(126, seed, MAC); for (const d of r.brain.decks) d.slowDisplay = true; return r; } },
  { name: 'on a Mac with the buttons of the FLX4', buttons: true, build: (seed) => { const r = rigWithTrack(126, seed, MAC); for (const d of r.brain.decks) d.slowDisplay = true; return r; } },
];
const press = (r: Rig, b: LoopButton): void => r.brain.decks[0].loopPressed(b, r.now);
const drops = (r: Rig, from: number, to = Infinity) => r.log.filter((e) => e.type === 'drop' && e.at >= from && e.at < to);

/** plays the loop so many times, and writes down what the show says meanwhile */
function loop(r: Rig, from: number, beats: number, passes: number, buttons: boolean, after = 0.02): { began: number; ended: number; back: number; skipped: number; slowest: number } {
  const d = r.decks[0], start = d.track!.beats.t[from], s = r.brain.state;
  r.until(0, from + after);
  d.loop = { start, end: start + beats * BEAT };
  if (buttons) press(r, beats === 4 ? '4 beat/exit' : beats);
  const began = r.now, skipped = s.skipped;
  let left = Infinity, back = 0, slowest = Infinity, beat = s.beat;
  // the first pass may end with a surprise when nobody has said where the loop ends
  r.run(BEAT * (beats + 0.6));
  r.run(BEAT * (beats * (passes - 1) - 0.6), () => {
    back = Math.max(back, s.dropIn - left);
    left = s.dropIn;
    slowest = Math.min(slowest, s.beat - beat);
    beat = s.beat;
  });
  d.loop = null;
  if (buttons) press(r, beats === 4 ? '4 beat/exit' : beats);
  return { began, ended: r.now, back, skipped: s.skipped - skipped, slowest };
}

for (const { name, build, buttons } of DESKS) describe(`a loop before the drop, ${name}`, () => {
  for (const [from, beats] of [[152, 4], [150, 2], [156, 4], [158, 2], [159, 1], [152, 8]] as const) it(`beats ${from} to ${from + beats}`, () => {
    for (const seed of [1, 2, 3]) for (const passes of [2, 5]) {
      const r = build(seed), d = r.decks[0], what = `seed ${seed}, ${passes} times`;
      d.seekBeat(100);
      const l = loop(r, from, beats, passes, buttons);
      expect(l.back, `the countdown went back, ${what}`).toBeLessThan(0.3);
      expect(l.skipped, `beats jumped over, ${what}`).toBe(0);
      expect(l.slowest, `the beat stood still, ${what}`).toBeGreaterThan(0);
      if (passes > 2) expect(r.brain.state.dropWaits, what).toBe(true);
      const early = drops(r, l.began, l.ended).length;
      expect(early, `drops inside the loop, ${what}`).toBeLessThanOrEqual(from + beats < 160 || buttons ? 0 : 1);
      r.until(0, 170);
      const real = drops(r, l.ended);
      expect(real, `drops afterwards, ${what}`).toHaveLength(1);
      expect(Math.abs(real[0].deckBeat[0] - 160), `the drop is late, ${what}`).toBeLessThan(buttons ? 0.15 : 0.45);
      expect(r.brain.state.dropWaits, what).toBe(false);
    }
  });

  it('4, 2, 1, 1/2 and 1/4 beats, shorter and shorter', () => {
    for (const seed of [1, 2, 3]) {
      const r = build(seed), d = r.decks[0], start = d.track!.beats.t[156];
      d.seekBeat(120); r.until(0, 156.02);
      const began = r.now;
      for (const beats of [4, 2, 1, 0.5, 0.25]) {
        if (buttons) press(r, beats === 4 ? '4 beat/exit' : beats);
        d.loop = { start, end: start + beats * BEAT };
        while (d.position >= d.loop.end) d.position -= beats * BEAT;
        r.run(BEAT * 4);
      }
      expect(drops(r, began).length, `seed ${seed}`).toBeLessThanOrEqual(buttons ? 0 : 1);
      d.loop = null;
      if (buttons) press(r, '4 beat/exit');
      const ended = r.now;
      r.until(0, 170);
      const real = drops(r, ended);
      expect(real, `seed ${seed}`).toHaveLength(1);
      expect(Math.abs(real[0].deckBeat[0] - 160), `seed ${seed}`).toBeLessThan(0.45);
    }
  });

  it('a loop that is saved in the track is known before its first jump back', () => {
    for (const seed of [1, 2, 3, 4]) {
      const r = build(seed), d = r.decks[0], { t } = d.track!.beats;
      const track = { ...d.track!, cues: [{ index: 1, t: t[156], hot: true, color: null, loop: true, end: t[160] }] };
      r.brain.setTrack(0, track);
      d.seekBeat(100); r.until(0, 110);
      d.seekBeat(156); d.loop = { start: t[156], end: t[160] };
      const began = r.now;
      r.run(BEAT * 16);
      expect(drops(r, began), `seed ${seed}`).toHaveLength(0);
      d.loop = null;
      r.until(0, 170);
      expect(drops(r, began), `seed ${seed}`).toHaveLength(1);
    }
  });
});

describe('the loop buttons of the FLX4', () => {
  const { build } = DESKS[2];
  it('may be wrong: without a loop the drop comes as planned', () => {
    for (const at of [152.1, 155.9, 156.2, 158]) {
      const r = build(1); r.decks[0].seekBeat(100); r.until(0, at);
      press(r, '4 beat/exit');
      r.until(0, 170);
      const real = drops(r, 0);
      expect(real, `pressed at ${at}`).toHaveLength(1);
      expect(Math.abs(real[0].deckBeat[0] - 160), `pressed at ${at}`).toBeLessThan(0.45);
    }
  });
  it('IN and OUT make a loop as well', () => {
    for (const out of [159.8, 160.05]) {
      const r = build(2), d = r.decks[0]; d.seekBeat(120);
      r.until(0, 156.1); press(r, 'in');
      r.until(0, out); press(r, 'out');
      d.loop = { start: d.track!.beats.t[156], end: d.track!.beats.t[160] };
      const began = r.now;
      r.run(BEAT * 12);
      expect(drops(r, began), `OUT at ${out}`).toHaveLength(0);
      d.loop = null;
      r.until(0, 170);
      expect(drops(r, began), `OUT at ${out}`).toHaveLength(1);
    }
  });
  it('let go anywhere in the loop, and the countdown is right again', () => {
    for (const at of [0.1, 0.5, 0.9, 0.97]) {
      const r = build(3), d = r.decks[0]; d.seekBeat(120);
      const l = loop(r, 156, 4, 3, false);
      d.loop = { start: d.track!.beats.t[156], end: d.track!.beats.t[160] };
      r.until(0, 156 + 4 * at);
      d.loop = null; press(r, '4 beat/exit');
      r.run(0.3);
      if (at < 0.9) expect(Math.abs(r.brain.state.dropIn - (160 - d.beat())), `at ${at}`).toBeLessThan(0.15);
      r.until(0, 170);
      expect(drops(r, l.ended), `at ${at}`).toHaveLength(1);
      expect(Math.abs(drops(r, l.ended)[0].deckBeat[0] - 160), `at ${at}`).toBeLessThan(0.15);
    }
  });
});
