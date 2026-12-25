import { describe, expect, it } from 'vitest';
import { PadMode } from '../../src/brain/hands';
import { MAC } from './label';
import { rigWithTrack, type Rig } from './rig';

/** beside rekordbox on a Mac the FLX4 tells what the hands do. The time display missed half of the scratching in a real set */
const TICKS = 720 * (33.333 / 60);
function mac(beat = 200): Rig {
  const r = rigWithTrack(126, 3, MAC);
  for (const d of r.brain.decks) d.slowDisplay = true;
  r.decks[0].seekBeat(beat); r.run(4);
  return r;
}
/** a hand on the platter moves the record with this speed, 1 = normal */
function hold(r: Rig, seconds: number, speed: (t: number) => number): void {
  const d = r.decks[0], { hands } = r.brain.decks[0], from = r.now;
  let rest = 0;
  hands.touch(true, r.brain.decks[0].playing);
  r.run(seconds, () => {
    d.hand = speed(r.now - from);
    rest += d.hand * TICKS / 60;
    const ticks = Math.trunc(rest); rest -= ticks;
    if (ticks !== 0) hands.turn(ticks, true);
  });
  hands.touch(false, false);
  d.hand = null;
}

describe('the platter', () => {
  it('tells a scratch at once, also a very short one', () => {
    for (const [reach, pace] of [[2.4, 9], [1.2, 25], [0.8, 40]]) {
      const r = mac(), from = r.log.length, at = r.now, s = r.brain.state;
      let seen = 0, frames = 0;
      hold(r, 2, (t) => { frames++; if (s.scratch > 0.4) seen++; return Math.sin(t * pace) * reach; });
      const scratches = r.log.slice(from).filter((e) => e.type === 'scratch');
      expect(scratches, `${reach} ${pace}`).toHaveLength(1);
      expect(scratches[0].at - at, `${reach} ${pace}`).toBeLessThan(0.15);
      expect(seen / frames, `${reach} ${pace}`).toBeGreaterThan(0.85);
      r.run(1.2);
      expect(s.scratch).toBeLessThan(0.1);
      expect(r.types(from).filter((t) => t !== 'scratch'), `${reach} ${pace}`).toEqual([]);
    }
  });
  it('a hand that rests on the record and then moves it goes on scratching', () => {
    const r = mac(), from = r.log.length;
    hold(r, 3, (t) => (t < 1.5 ? 0 : Math.sin(t * 10) * 2));
    expect(r.types(from).filter((t) => t === 'scratch')).toHaveLength(1);
  });
  it('a long pull is a spin back, a short one is not', () => {
    const r = mac(), from = r.log.length;
    hold(r, 0.6, () => -4); r.run(1);
    expect(r.types(from).filter((t) => t === 'backspin')).toHaveLength(1);
  });
  it('a hand that lifts between two strokes goes on scratching', () => {
    const r = mac(), from = r.log.length, s = r.brain.state;
    hold(r, 0.7, () => 0); r.run(0.1);
    hold(r, 0.5, (t) => Math.sin(t * 14) * 2.5);
    expect(r.types(from).filter((t) => t === 'scratch')).toHaveLength(1);
    expect(s.scratch).toBeGreaterThan(0.4);
  });
  it('a finger that brushes the top while it turns the ring does not', () => {
    const r = mac(), from = r.log.length, { hands } = r.brain.decks[0];
    hands.touch(true, true);
    for (let k = 0; k < 3; k++) { hands.turn(2, true); r.run(1 / 60); }
    hands.touch(false, false); r.run(1);
    expect(r.types(from)).toEqual([]);
  });
  it('without VINYL it only bends the tempo', () => {
    const r = mac(), from = r.log.length, { hands } = r.brain.decks[0];
    hands.turn(1, false); hands.touch(true, true);
    r.run(1, () => hands.turn(4, false));
    hands.touch(false, false); r.run(1);
    expect(r.types(from)).toEqual([]);
  });
  it('on a deck that nobody hears it means nothing', () => {
    const r = mac(), from = r.log.length, { hands } = r.brain.decks[1];
    hands.touch(true, false); r.run(1, () => hands.turn(9, true)); hands.touch(false, false); r.run(1);
    expect(r.types(from)).toEqual([]);
  });
});

describe('the pads', () => {
  it('a hot cue is answered at once, and only once', () => {
    const r = mac(), d = r.decks[0], { t } = d.track!.beats;
    r.brain.setTrack(0, { ...d.track!, cues: [{ index: 2, t: t[64], hot: true, color: null, loop: false }] });
    r.run(0.5);
    const from = r.log.length, at = r.now;
    r.brain.decks[0].hands.pad(PadMode.hotCue, 2);
    d.seekBeat(64); r.run(2);
    const cues = r.log.slice(from).filter((e) => e.type === 'hotcue');
    expect(cues).toHaveLength(1);
    expect(cues[0].at - at).toBeLessThan(0.05);
  });
  it('drumming on a hot cue is no scratch', () => {
    for (const every of [0.12, 0.24, 0.31]) {
      const r = mac(), d = r.decks[0], { t } = d.track!.beats;
      r.brain.setTrack(0, { ...d.track!, cues: [{ index: 0, t: t[164], hot: true, color: null, loop: false }] });
      r.run(0.5);
      const from = r.log.length;
      for (let k = 0; k < 12; k++) { r.brain.decks[0].hands.pad(PadMode.hotCue, 0); d.seekBeat(164); r.run(every); }
      r.run(1.5);
      const seen = r.types(from);
      expect(seen.filter((x) => x === 'scratch' || x === 'backspin'), `every ${every} s`).toEqual([]);
      expect(seen.filter((x) => x === 'hotcue').length, `every ${every} s`).toBeGreaterThan(8);
    }
  });
  it('from the second press on a pad is a hot cue, also when the track knows of none', () => {
    const press = (r: Rig, pad: number, shift = false) => r.brain.decks[0].controller({ kind: 'pad', deck: 0, bank: PadMode.hotCue, pad, down: true, shift }, r.now);
    const hits = (r: Rig, from: number) => r.log.slice(from).filter((e) => e.type === 'hotcue');
    const r = mac(), d = r.decks[0]; let from = r.log.length;
    press(r, 0); d.seekBeat(64); r.run(2); // this one had a cue: the time display tells
    expect(hits(r, from)).toHaveLength(1);
    from = r.log.length; const at = r.now;
    press(r, 0); d.seekBeat(64); r.run(2);
    expect(hits(r, from)).toHaveLength(1);
    expect(hits(r, from)[0].at - at).toBeLessThan(0.05);
    from = r.log.length;
    press(r, 5); r.run(2); // this one was empty and only remembers the place
    expect(hits(r, from)).toHaveLength(0);
    press(r, 5); d.seekBeat(70); r.run(2);
    expect(hits(r, from)).toHaveLength(1);
    from = r.log.length;
    press(r, 5, true); press(r, 5); r.run(2); // deleted, and set again
    expect(hits(r, from)).toHaveLength(0);
  });
  it('drumming on them is no scratch either', () => {
    for (const every of [0.12, 0.24, 0.31]) {
      const r = mac(), d = r.decks[0], from = r.log.length;
      for (let k = 0; k < 16; k++) { r.brain.decks[0].hands.pad(PadMode.hotCue, k % 2); d.seekBeat(k % 2 ? 100 : 164); r.run(every); }
      r.run(1.5);
      const seen = r.types(from);
      expect(seen.filter((x) => x === 'scratch' || x === 'backspin'), `every ${every} s`).toEqual([]);
      expect(seen.filter((x) => x === 'hotcue').length, `every ${every} s`).toBeGreaterThan(11);
    }
  });
  it('an effect pad is an effect', () => {
    const r = mac(), from = r.log.length;
    r.brain.decks[0].hands.pad(PadMode.fx1, 3); r.run(1);
    expect(r.types(from)).toEqual(['fxHit']);
  });
  it('CUE on a running deck is no hot cue', () => {
    const r = mac(), d = r.decks[0], from = r.log.length;
    r.brain.decks[0].hands.place(); d.seekBeat(32); d.playing = false; r.run(2);
    expect(r.types(from)).toContain('stop');
    expect(r.types(from)).not.toContain('hotcue');
  });
});
