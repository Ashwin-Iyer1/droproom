import { describe, expect, it } from 'vitest';
import { CLUB_TRACK, Rig, rigWithTrack, type Part } from './rig';

/** two decks, both loud and with all their bass. Taken from a real set on 2026-12-25: the crowd slept through a drop, and short cuts told it another story each time */
const BEAT = 60 / 126;
/** deck 1 is on beat `a` of the club track, deck 2 on beat `b` */
function both(a: number, b: number, seed = 1): Rig {
  const r = rigWithTrack(126, seed);
  r.decks[0].seekBeat(a - 8);
  r.run(BEAT * 4);
  r.load(1, 'Track B', CLUB_TRACK, 126);
  r.decks[1].position = r.decks[0].position + (b - a) * BEAT;
  r.decks[1].playing = true;
  r.until(0, a);
  return r;
}
const drops = (r: Rig, from = 0) => r.log.slice(from).filter((e) => e.type === 'drop');
/** no hand moves a fader in an instant */
function fade(r: Rig, i: 0 | 1, to: number, seconds: number, look?: () => void): void {
  const from = r.decks[i].fader, start = r.now;
  r.run(seconds, () => { r.decks[i].fader = from + (to - from) * Math.min(1, (r.now - start) / seconds); look?.(); });
  r.decks[i].fader = to;
}

describe('two records at full volume', () => {
  it('the drop of the second one counts while the first is in its breakdown', () => {
    for (const seed of [1, 2, 3]) {
      const r = both(100, 136, seed);
      r.until(1, 152);
      expect(r.brain.state.section).toBe('buildup');
      expect(Math.abs(r.brain.state.dropIn - 8)).toBeLessThan(0.3);
      r.until(1, 166);
      expect(drops(r)).toHaveLength(1);
      expect(Math.abs(drops(r)[0].deckBeat[1] - 160)).toBeLessThan(0.15);
      expect(r.brain.state.section).toBe('drop');
    }
  });
  it('a fader that is closed for a moment before the drop does not end the wait', () => {
    for (const beats of [1, 2.7, 3.5]) for (const takes of [0.02, 0.15, 0.3]) {
      // the second record runs in its groove all the time
      const r = both(140, 40);
      r.until(0, 151.5);
      const s = r.brain.state, tension = s.buildup, from = r.log.length;
      let least = 1, back = 0, left = s.dropIn;
      const look = () => { least = Math.min(least, s.buildup); back = Math.max(back, s.dropIn - left); left = s.dropIn; };
      fade(r, 0, 0, takes, look); r.run(beats * BEAT - 2 * takes, look);
      fade(r, 0, 1, takes, look); r.until(0, 159, look);
      expect(least, `${beats} beats`).toBeGreaterThan(tension - 0.05);
      expect(back, `${beats} beats`).toBeLessThan(0.3);
      r.until(0, 168);
      expect(drops(r, from), `${beats} beats`).toHaveLength(1);
      expect(Math.abs(drops(r, from)[0].deckBeat[0] - 160), `${beats} beats`).toBeLessThan(0.15);
    }
  });
  it('fast cuts after a drop are part of it', () => {
    const r = both(140, 40);
    r.until(0, 168);
    const from = r.log.length, { skipped } = r.brain.state;
    for (let k = 0; k < 12; k++) { r.crossfader = k % 2 ? -1 : 1; r.run(BEAT * (k % 3 === 0 ? 1 : 0.5)); }
    r.crossfader = -1; r.run(BEAT * 2);
    expect(drops(r, from)).toHaveLength(0);
    expect(r.brain.state.section).toBe('drop');
    expect(r.brain.state.skipped).toBe(skipped);
    expect(r.brain.gestures.dominant).toBe(0);
  });
  it('after a bar the record that is still there takes over', () => {
    const r = both(140, 40);
    r.until(0, 150);
    r.decks[0].fader = 0; r.run(BEAT * 3);
    expect(r.brain.gestures.dominant).toBe(0);
    r.run(BEAT * 2);
    expect(r.brain.gestures.dominant).toBe(1);
    expect(r.brain.state.section).toBe('groove');
  });
});

describe('a record that is faded in and out over a running beat', () => {
  /** on paper beats 64 to 192 are a breakdown, but kick and bass go on */
  const CALM_ON_PAPER: Part[] = [{ beats: 64, bass: 1, level: 0.9, kind: 'up' }, { beats: 128, bass: 0.2, level: 0.5, kind: 'down' }, { beats: 64, bass: 1, level: 1, kind: 'chorus' }];
  it('brings no drop, wherever the other one says it is', () => {
    for (const takes of [0.05, 0.4, 1.5]) for (const seed of [1, 2]) {
      const r = rigWithTrack(126, seed);
      r.decks[0].seekBeat(150); r.run(BEAT * 4);
      r.load(1, 'Calm on paper', CALM_ON_PAPER, 126);
      r.decks[1].parts = CALM_ON_PAPER.map((p, i) => (i === 1 ? { ...p, bass: 0.9 } : p));
      r.decks[1].position = r.decks[0].position - 70 * BEAT; r.decks[1].playing = true;
      r.until(0, 186);
      const from = r.log.length;
      for (let k = 0; k < 3; k++) { fade(r, 0, 0, takes); r.run(BEAT * 7); fade(r, 0, 1, takes); r.run(BEAT * 5); }
      expect(drops(r, from), `${takes} s, seed ${seed}`).toHaveLength(0);
      expect(r.types(from).filter((t) => t === 'breakdown'), `${takes} s, seed ${seed}`).toEqual([]);
    }
  });
  it('may take over right before its calm part: the party goes on', () => {
    for (const before of [3, 1, 0]) {
      const r = rigWithTrack(126); r.decks[0].seekBeat(180); r.run(BEAT * 4);
      r.load(1, 'Calm on paper', CALM_ON_PAPER, 126);
      r.decks[1].parts = CALM_ON_PAPER.map((p, i) => (i === 1 ? { ...p, bass: 0.9 } : p));
      r.decks[1].fader = 0; r.decks[1].position = r.decks[0].position - 150 * BEAT; r.decks[1].playing = true;
      r.until(1, 64 - before - 1);
      const from = r.log.length;
      r.decks[1].fader = 1; fade(r, 0, 0, 0.1); r.run(BEAT * 24);
      expect(r.brain.gestures.dominant, `${before} beats`).toBe(1);
      expect(r.types(from).filter((t) => t === 'breakdown' || t === 'drop'), `${before} beats`).toEqual([]);
    }
  });
  it('and its real breakdown is one, two beats later at most', () => {
    const r = rigWithTrack(126); r.decks[0].seekBeat(180); r.run(BEAT * 4);
    r.load(1, 'Track B', CLUB_TRACK, 126);
    r.decks[1].fader = 0; r.decks[1].position = r.decks[0].position - 100 * BEAT; r.decks[1].playing = true;
    r.until(1, 94);
    const from = r.log.length;
    r.decks[1].fader = 1; fade(r, 0, 0, 0.1); r.run(BEAT * 10);
    const calm = r.log.slice(from).filter((e) => e.type === 'breakdown');
    expect(calm).toHaveLength(1);
    expect(calm[0].deckBeat[1] - 96).toBeLessThan(4);
  });
  it('brings one when the room was without bass', () => {
    // the first record goes on unheard to beat 176, the second one is in its breakdown
    const r = both(150, 98); r.decks[0].fader = 0; r.run(BEAT * 26);
    expect(r.brain.state.section).toBe('breakdown');
    const from = r.log.length;
    fade(r, 0, 1, 0.1); r.run(BEAT * 6);
    expect(drops(r, from)).toHaveLength(1);
  });
});

describe('a cut to the other record', () => {
  it('right before its drop leads to that drop', () => {
    for (const before of [0.5, 2, 4]) {
      const r = both(150, 100); r.crossfader = -1;
      r.decks[1].position += (160 - 50 - before - r.decks[1].beat() + 50) * BEAT - 4 * BEAT; // 4 beats of the first record are still to come
      r.run(BEAT * 4);
      r.crossfader = 1;
      const from = r.log.length;
      r.until(1, 166);
      expect(drops(r, from), `${before} beats`).toHaveLength(1);
      expect(Math.abs(drops(r, from)[0].deckBeat[1] - 160), `${before} beats`).toBeLessThan(0.3);
      expect(r.log.slice(from).filter((e) => e.type === 'cut'), `${before} beats`).toHaveLength(1);
    }
  });
  it('into its groove counts at once when it was not there before', () => {
    const r = both(140, 40); r.crossfader = -1; r.run(BEAT * 8);
    expect(r.brain.state.section).toBe('buildup');
    r.crossfader = 1; r.run(BEAT * 0.5);
    expect(r.brain.gestures.dominant).toBe(1);
    expect(r.brain.state.section).toBe('groove');
    expect(r.find('cut')).toHaveLength(1);
  });
});

describe('what is heard and what the analysis says', () => {
  /** on paper beats 64 to 128 are a breakdown, but the kick goes on */
  const PAPER: Part[] = [{ beats: 64, bass: 1, level: 0.9, kind: 'up' }, { beats: 64, bass: 0.2, level: 0.5, kind: 'down' }, { beats: 64, bass: 1, level: 1, kind: 'chorus' }];
  const played = (bass: number): Rig => {
    const r = new Rig(3); r.load(0, 'Pumping', PAPER, 126);
    r.decks[0].parts = PAPER.map((p, i) => (i === 1 ? { ...p, bass } : p));
    r.decks[0].playing = true; r.decks[0].seekBeat(50); r.until(0, 80);
    return r;
  };
  it('a breakdown with kick and bass is none', () => {
    const r = played(0.9);
    expect(r.brain.state.section).toBe('groove');
    // and the crowd misses the bass when the DJ takes it away
    r.decks[0].low = -1; r.run(BEAT * 4);
    r.decks[0].low = 0; r.run(BEAT * 6);
    expect(r.brain.state.section).toBe('groove');
    r.until(0, 130);
    expect(drops(r)).toHaveLength(1);
  });
  it('a real one stays a breakdown', () => { expect(played(0.05).brain.state.section).toBe('breakdown'); });
  it('a LOW knob takes nothing away where there is no bass', () => {
    const r = rigWithTrack(126); r.decks[0].seekBeat(96); r.until(0, 110);
    r.decks[0].low = -1; r.run(2);
    expect(r.brain.state.bassCut).toBeLessThan(0.1);
    expect(r.types()).not.toContain('bassCut');
  });
});

describe('the time display hiccups', () => {
  it('rekordbox stood still for a moment: that is no hot cue', () => {
    for (const gap of [0.5, 0.85, 1.1]) for (const seed of [1, 2, 3]) {
      const r = rigWithTrack(126, seed), d = r.decks[0]; d.seekBeat(200); r.run(4);
      const from = r.log.length;
      r.rekordbox = false; d.playing = false; r.run(gap); // neither the record nor the readings move
      r.rekordbox = true; d.playing = true; r.run(3);
      expect(r.types(from).filter((t) => t === 'hotcue' || t === 'scratch'), `${gap} s, seed ${seed}`).toEqual([]);
    }
  });
  it('a pushed platter is no hot cue either', () => {
    for (const push of [0.21, 0.3, -0.21]) for (const seed of [1, 2, 3]) {
      const r = rigWithTrack(126, seed), d = r.decks[0]; d.seekBeat(200); r.run(4);
      const from = r.log.length;
      d.position += push; r.run(3);
      expect(r.types(from).filter((t) => t === 'hotcue'), `${push} s, seed ${seed}`).toEqual([]);
    }
  });
  it('a pause is noticed within a second and a half', () => {
    const r = rigWithTrack(126), d = r.decks[0]; d.seekBeat(200); r.run(4);
    const at = r.now; d.playing = false; r.run(2.5);
    expect(r.find('stop')).toHaveLength(1);
    expect(r.find('stop')[0].at - at).toBeLessThan(1.4);
  });
});
