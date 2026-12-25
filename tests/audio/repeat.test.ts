import { describe, expect, it } from 'vitest';
import { DspCore } from '../../src/audio/dsp-core';
import { makeFourOnFloorFixture } from './synth-fixtures';

const BPM = 126, RATE = 48000, beat = 60 / BPM;
/** plays the fixture along any path through its time, like a turntable or a looper does */
function follow(path: (t: number) => number, seconds: number): Array<{ time: number; repeat: number }> {
  const { pcm } = makeFourOnFloorFixture('source', BPM, 14, RATE), core = new DspCore(), out: Array<{ time: number; repeat: number }> = [];
  core.setClock({ bpm: BPM, beat: 0, time: 0, confidence: 1 });
  const block = new Float32Array(960);
  for (let start = 0; start < seconds * RATE; start += 480) {
    for (let i = 0; i < 480; i++) {
      const at = path((start + i) / RATE) * RATE, k = Math.floor(at), f = at - k;
      for (let c = 0; c < 2; c++) block[i * 2 + c] = (pcm[k * 2 + c] ?? 0) * (1 - f) + (pcm[k * 2 + 2 + c] ?? 0) * f;
    }
    core.push(block, RATE, start / RATE);
    out.push({ time: (start + 480) / RATE, repeat: core.sample().repeat });
  }
  return out;
}
const during = (r: Array<{ time: number; repeat: number }>, a: number, b: number) => r.filter((x) => x.time > a && x.time < b).map((x) => x.repeat);

describe('exact repetition tells a loop roll from a scratch', () => {
  for (const part of [2, 4, 8]) it(`a 1/${part} beat roll repeats itself`, () => {
    const r = follow((t) => (t < 4 ? t : 4 + ((t - 4) % (beat / part))), 6);
    expect(Math.min(...during(r, 4.5, 6))).toBeGreaterThan(0.9);
  });
  for (const [hz, amount] of [[3, 2.2], [1.5, 1.8], [5, 4]]) it(`scratching at ${hz} Hz does not`, () => {
    const w = hz * 2 * Math.PI;
    const r = follow((t) => (t < 4 ? t : 4 - (amount / w) * (Math.cos((t - 4) * w) - 1)), 6);
    expect(Math.max(...during(r, 4.3, 6))).toBeLessThan(0.7);
  });
});
