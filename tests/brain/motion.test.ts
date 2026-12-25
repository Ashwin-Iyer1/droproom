import { describe, expect, it } from 'vitest';
import { LabelMotion } from '../../src/brain/motion';
import { BUSY_PC, NORMAL_PC, PretendLabel, type LabelOptions } from './label';
import { kicksOf, readings, STEADY, WRONG_TEMPO, type Recording } from './mac-display';

interface Result { hands: number; stops: number; jumps: Array<{ at: number; delta: number }>; errors: number[]; modes: Array<{ at: number; mode: string }> }
/** plays `seconds` with the given speed. `move` may displace the record, like a hot cue does */
function play(seed: number, pc: LabelOptions, seconds: number, tempo: number, speed: (t: number) => number, move?: (t: number, p: number) => number): Result {
  const label = new PretendLabel(seed, pc), m = new LabelMotion(), dt = 0.002;
  const out: Result = { hands: 0, stops: 0, jumps: [], errors: [], modes: [] };
  let p = 20 + seed * 0.0137, mode = m.mode as string, shown = -1, changed = 0;
  for (let i = 0; i < seconds / dt; i++) {
    const t = i * dt;
    p += speed(t) * dt;
    if (move) p = move(t, p);
    const r = label.step(t, p);
    if (r && r.label !== shown) { shown = r.label; changed = t; }
    if (r && t - changed < 1.5) m.read(r.label, 100 + r.time, tempo); // the bridge does not repeat a label that stands still for longer
    for (const j of m.takeJumps()) out.jumps.push({ at: t, delta: j.delta });
    if (m.mode !== mode) { mode = m.mode; out.modes.push({ at: t, mode }); if (mode === 'hand') out.hands++; if (mode === 'stopped') out.stops++; }
    if (t > 1.5 && i % 25 === 0) out.errors.push(m.position(100 + t) - p);
  }
  return out;
}
const share = (values: number[], q: number) => [...values].sort((a, b) => a - b)[Math.floor(q * (values.length - 1))];
const seeds = (n: number) => Array.from({ length: n }, (_, i) => i * 7 + 1);
/** moves the record once at 3 s */
const once = (delta: number) => (t: number, p: number) => (Math.abs(t - 3) < 0.001 ? p + delta : p);
const loop = (length: number, from = 3, to = 7) => { let start = 0; return (t: number, p: number) => { if (t < 0.01) start = 0; if (t < from || t > to) return p; if (!start) start = p; return p > start + length ? p - length : p; }; };

describe('steady playing on a busy PC', () => {
  for (const tempo of [1, 0.92, 1.08]) it(`tempo x${tempo}: 40 minutes without an invented scratch or jump`, () => {
    const errors: number[] = [];
    let stops = 0;
    for (const s of seeds(40)) {
      const r = play(s, BUSY_PC, 60, tempo, () => tempo);
      expect(r.hands).toBe(0);
      expect(r.jumps).toEqual([]);
      stops += r.stops;
      errors.push(...r.errors);
    }
    expect(stops).toBeLessThan(30);                              // a very long stall may look like a stop for a moment
    expect(Math.abs(share(errors, 0.5))).toBeLessThan(0.02);
    expect(share(errors, 0.05)).toBeGreaterThan(-0.045);
    expect(share(errors, 1)).toBeLessThan(0.01);                 // a label is never early
  });
});

describe('the hands of the DJ', () => {
  const all = (pc: LabelOptions, seconds: number, speed: (t: number) => number, move?: () => (t: number, p: number) => number) => seeds(60).map((s) => play(s, pc, seconds, 1, speed, move?.()));
  it('sees a stop within 0.35 s and nothing else', () => {
    for (const r of all(NORMAL_PC, 5, (t) => (t < 3 ? 1 : 0))) {
      expect(r.modes.map((m) => m.mode)).toEqual(['running', 'stopped']);
      expect(r.modes[1].at).toBeLessThan(3.4);
      expect(r.hands + r.jumps.length).toBe(0);
    }
  });
  it('sees a start at once', () => { for (const r of all(NORMAL_PC, 4, (t) => (t < 2 ? 0 : 1))) { expect(r.modes).toHaveLength(1); expect(r.modes[0].at).toBeLessThan(2.2); } });
  it('sees a start at once after a long pause too', () => {
    for (const r of all(NORMAL_PC, 9, (t) => (t < 6 ? 0 : 1))) { expect(r.modes.map((m) => m.mode)).toEqual(['running']); expect(r.modes[0].at).toBeLessThan(6.2); expect(r.jumps).toEqual([]); }
  });
  it('is not disturbed by nudging the platter', () => { for (const k of [1.2, 0.85]) for (const r of all(NORMAL_PC, 5, (t) => (t > 3 && t < 3.5 ? k : 1))) expect(r.hands + r.jumps.length).toBe(0); });
  it('recognises scratching and spinning back', () => {
    // a movement of only a tenth of a second hides in the steps of the label now and then; then the sound has to tell
    expect(all(NORMAL_PC, 5, (t) => (t < 3 || t > 4 ? 1 : Math.sin((t - 3) * 19) * 2.2)).filter((r) => r.hands > 0).length).toBeGreaterThan(56);
    for (const r of all(NORMAL_PC, 5, (t) => (t < 3 || t > 4.4 ? 1 : Math.sin((t - 3) * 9.4) * -1.8))) expect(r.hands).toBeGreaterThan(0);
    for (const r of all(NORMAL_PC, 5, (t) => (t < 3 ? 1 : t < 3.6 ? -4 + (t - 3) * 5 : 0))) { expect(r.hands).toBe(1); expect(r.modes.find((m) => m.mode === 'hand')!.at).toBeLessThan(3.3); }
  });
  it('measures hot cues and beat jumps', () => {
    for (const delta of [37, -1.967, 1.967, 3.93, -0.984, 0.984]) for (const pc of [NORMAL_PC, BUSY_PC]) for (const r of all(pc, 5, () => 1, () => once(delta))) {
      expect(r.hands).toBe(0);
      expect(r.jumps).toHaveLength(1);
      expect(Math.abs(r.jumps[0].delta - delta)).toBeLessThan(0.13);
      expect(r.jumps[0].at).toBeLessThan(3.45);
      expect(Math.abs(r.errors[r.errors.length - 1])).toBeLessThan(0.05);
    }
  });
  it('sees loops of one beat and longer as jumps back', () => {
    for (const beats of [1, 2, 4]) { const length = beats * 0.4918; for (const r of all(NORMAL_PC, 7, () => 1, () => loop(length))) { expect(r.hands).toBe(0); expect(r.jumps.length).toBeGreaterThanOrEqual(Math.floor(4 / length) - 1); } }
  });
});

describe('rekordbox on a Mac, which draws the time ten times a second', () => {
  /** plays what was read from a real set. How far off is the place in the track at every kick that was heard? Milliseconds */
  function replay(rec: Recording): { errors: number[]; modes: string[]; jumps: number } {
    const m = new LabelMotion(), kicks = kicksOf(rec), errors: number[] = [], modes: string[] = [];
    m.slow = true;
    let k = 0, jumps = 0;
    for (const [t, label] of readings(rec)) {
      for (; k < kicks.length && kicks[k] <= t; k++) {
        const off = (m.position(kicks[k]) - rec.beat) / 0.5;
        errors.push((off - Math.round(off)) * 500);
      }
      m.read(label, t, 1);
      jumps += m.takeJumps().length;
      if (m.mode !== modes[modes.length - 1]) modes.push(m.mode);
    }
    return { errors, modes, jumps };
  }
  it('is followed to a hundredth of a second', () => {
    const { errors, modes, jumps } = replay(STEADY);
    expect(errors.length).toBeGreaterThan(100);
    expect(Math.abs(share(errors, 0.5))).toBeLessThan(10);
    expect(share(errors, 0.05)).toBeGreaterThan(-20);
    expect(share(errors, 0.95)).toBeLessThan(20);
    expect(modes).toEqual(['stopped', 'running']);
    expect(jumps).toBe(0);
  });
  it('is not mistaken for a hand when the tempo display is dead', () => {
    const { errors, modes, jumps } = replay(WRONG_TEMPO);
    expect(share(errors, 0.05)).toBeGreaterThan(-60);
    expect(share(errors, 0.95)).toBeLessThan(60);
    expect(modes).toEqual(['stopped', 'running']);
    expect(jumps).toBe(0);
  });
});
