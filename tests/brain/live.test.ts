/** Faults that were found while playing with real rekordbox, or by the review. Each has its own test so that it cannot come back. */
import { describe, expect, it } from 'vitest';
import { BUSY_PC } from './label';
import { CLUB_TRACK, Rig, makeTrack, rigWithTrack, type Part } from './rig';
import { analyseTrack } from '../../src/brain/track-structure';
import { wrap } from '../../src/brain/util';

const STORY = ['trackLoaded', 'start', 'groove', 'breakdown', 'buildup', 'preDrop', 'drop', 'groove', 'breakdown', 'buildup', 'preDrop', 'drop', 'groove'];

describe('a busy PC next to rekordbox', () => {
  it('tells the same story whatever the readings do', () => {
    for (let seed = 1; seed <= 12; seed++) {
      const r = rigWithTrack(122 + seed, seed, BUSY_PC);
      r.until(0, 420);
      expect(r.types(), `seed ${seed}`).toEqual(STORY);
      for (const [i, beat] of [160, 304].entries()) expect(Math.abs(r.find('drop')[i].deckBeat[0] - beat), `seed ${seed}`).toBeLessThan(0.12);
      const beats = r.find('beat');
      for (let k = 1; k < beats.length; k++) expect(beats[k].at - beats[k - 1].at).toBeGreaterThan(0.25);
    }
  });
});

describe('loops, beat jumps and hot cues', () => {
  const groove = (seed: number, beat = 180): Rig => { const r = rigWithTrack(126, seed); r.decks[0].seekBeat(beat); r.run(4); return r; };
  const beatLength = 60 / 126;
  for (const beats of [1, 2, 4, 8]) it(`a ${beats} beat loop is a loop, not a scratch`, () => {
    for (let seed = 1; seed <= 8; seed++) {
      const r = groove(seed), d = r.decks[0];
      r.until(0, Math.ceil(d.beat()) + 1);
      const from = r.log.length;
      d.loop = { start: d.position, end: d.position + beats * beatLength };
      r.run(beats * beatLength * 4 + 0.6);
      expect(r.brain.gestures.isLooping(0), `seed ${seed}`).toBe(true);
      expect(r.brain.state.loop.beats, `seed ${seed}`).toBe(beats);
      // the pictures jump together with the music: the noticed beginning is a beginning of the loop
      const into = ((r.brain.state.beat - r.brain.state.loop.start) % beats) - ((d.position - d.loop!.start) / beatLength);
      expect(Math.abs(wrap(into, beats)), `seed ${seed}`).toBeLessThan(0.15);
      d.loop = null;
      r.run(4.6);
      expect(r.brain.gestures.isLooping(0)).toBe(false);
      expect(r.brain.state.loop.beats).toBe(0);
      const seen = r.types(from).filter((t) => t !== 'loopRoll');
      expect(seen, `seed ${seed}`).toEqual([]);
      expect(r.types(from).filter((t) => t === 'loopRoll').length).toBe(beats <= 2 ? 1 : 0);
    }
  });
  for (const part of [2, 4]) it(`a 1/${part} beat roll is a roll`, () => {
    let rolls = 0;
    for (let seed = 1; seed <= 12; seed++) {
      const r = groove(seed), from = r.log.length, d = r.decks[0];
      d.loop = { start: d.position, end: d.position + beatLength / part };
      r.run(2);
      d.loop = null;
      r.run(3);
      expect(r.types(from).filter((t) => t === 'scratch' || t === 'backspin'), `seed ${seed}`).toEqual([]);
      if (r.types(from).includes('loopRoll')) rolls++;
    }
    expect(rolls).toBeGreaterThanOrEqual(10);
  });
  it('a beat jump keeps the place in the track and is no scratch', () => {
    for (const beats of [4, -4, 8, -8]) for (let seed = 1; seed <= 6; seed++) {
      const r = groove(seed, 200), from = r.log.length;
      r.decks[0].position += beats * beatLength;
      r.run(0.5);
      expect(Math.abs(r.brain.decks[0].position - r.decks[0].position)).toBeLessThan(0.06);
      r.run(2);
      expect(r.types(from).filter((t) => t === 'scratch' || t === 'backspin')).toEqual([]);
    }
  });
  it('a hot cue on a paused deck is not a gesture', () => {
    const r = rigWithTrack();
    r.decks[0].seekBeat(60); r.run(4);
    r.load(1, 'Track B', CLUB_TRACK, 126);
    r.run(1);
    const from = r.log.length;
    for (const beat of [160, 96, 300]) { r.decks[1].seekBeat(beat); r.run(0.8); }
    expect(r.types(from).filter((t) => ['scratch', 'backspin', 'hotcue', 'loopRoll'].includes(t))).toEqual([]);
  });
  it('a hot cue from the groove onto the drop is the drop', () => {
    for (let seed = 1; seed <= 10; seed++) for (const [here, there] of [[60, 160], [60, 304], [200, 304], [220, 160]]) {
      const r = rigWithTrack(126, seed);
      r.decks[0].seekBeat(here); r.run(10);
      const from = r.log.length;
      r.decks[0].seekBeat(there); r.run(2);
      expect(r.types(from).filter((t) => t === 'drop'), `seed ${seed}: ${here} -> ${there}`).toHaveLength(1);
    }
  });
  it('hitting the drop cue again and again is one drop', () => {
    const r = rigWithTrack();
    r.decks[0].seekBeat(60); r.run(6);
    for (let i = 0; i < 6; i++) { r.decks[0].seekBeat(160); r.run(beatLength); }
    expect(r.find('drop')).toHaveLength(1);
  });
});

describe('the drop', () => {
  const withGap: Part[] = [
    { beats: 64, bass: 0.9, level: 0.75, kind: 'up' }, { beats: 28, bass: 0.1, level: 0.6, kind: 'up', riser: true }, { beats: 4, bass: 0, level: 0, kind: 'up' },
    { beats: 64, bass: 1, level: 0.95, kind: 'chorus' }, { beats: 32, bass: 0.1, level: 0.4, kind: 'down' },
  ];
  it('comes after a bar of silence, at any tempo', () => {
    for (const bpm of [100, 122, 128, 140, 150, 174]) {
      const r = new Rig(bpm); r.load(0, 'Gap', withGap, bpm); r.decks[0].playing = true;
      r.decks[0].seekBeat(40); r.until(0, 110);
      expect(r.find('drop'), `${bpm} BPM`).toHaveLength(1);
      expect(Math.abs(r.find('drop')[0].deckBeat[0] - 96), `${bpm} BPM`).toBeLessThan(0.15);
      expect(r.find('stop')).toHaveLength(0);
    }
  });
  it('comes with the fader half open', () => {
    const r = rigWithTrack(); r.decks[0].fader = 0.5;
    r.decks[0].seekBeat(100); r.until(0, 170);
    expect(r.types()).toEqual(expect.arrayContaining(['buildup', 'preDrop', 'drop']));
  });
  it('does not follow the DJ back into the breakdown', () => {
    const r = rigWithTrack();
    r.decks[0].seekBeat(140); r.until(0, 157);
    r.decks[0].low = -1; r.until(0, 164);
    expect(r.find('drop')).toHaveLength(0);
    r.decks[0].seekBeat(100); r.run(1.5);
    r.decks[0].low = 0; r.until(0, 120);
    expect(r.find('drop')).toHaveLength(0);
    r.until(0, 163);
    expect(r.find('drop')).toHaveLength(1);
  });
  it('wakes the room when the music starts right on it', () => {
    const r = rigWithTrack(); r.decks[0].playing = false; r.run(3);
    r.decks[0].seekBeat(160); r.run(0.5); r.decks[0].playing = true; r.run(2);
    expect(r.types()).toEqual(expect.arrayContaining(['start', 'drop']));
  });
});

describe('PC MASTER OUT plays later than rekordbox shows', () => {
  const late = (seconds: number, guess: number, bpm = 124, seed = 1): Rig => {
    const r = new Rig(seed); r.soundDelay = seconds; r.brain.soundDelay.start(guess);
    r.load(0, 'Track A', CLUB_TRACK, bpm); r.decks[0].playing = true; r.decks[0].seekBeat(33);
    return r;
  };
  it('finds the delay in the sound, whatever it guessed first', () => {
    for (const [seconds, guess] of [[0.105, 0.1], [0.105, 0], [0.03, 0.1], [0.2, 0.1], [0.1, 0.25]]) for (const bpm of [100, 124, 140, 174]) {
      const r = late(seconds, guess, bpm);
      r.decks[0].seekBeat(161); r.until(0, 250);
      expect(r.brain.soundDelay.measured, `${seconds} from ${guess} at ${bpm}`).toBe(true);
      // the display itself is a little late too, so the difference is a little smaller
      const found = seconds - r.brain.soundDelay.seconds;
      expect(found, `${seconds} from ${guess} at ${bpm}`).toBeGreaterThan(-0.01);
      expect(found, `${seconds} from ${guess} at ${bpm}`).toBeLessThan(0.04);
    }
  });
  it('also when the sound is ahead of the display, as on a Mac', () => {
    for (const [ahead, guess] of [[0.03, -0.045], [0.05, 0.09], [0.08, -0.045]]) for (const bpm of [100, 124, 140, 174]) {
      const r = new Rig(3); r.displayLate = ahead; r.brain.soundDelay.start(guess, -0.15);
      r.load(0, 'Track A', CLUB_TRACK, bpm); r.decks[0].playing = true; r.decks[0].seekBeat(161); r.until(0, 250);
      expect(r.brain.soundDelay.measured, `${ahead} from ${guess} at ${bpm}`).toBe(true);
      const found = -ahead - r.brain.soundDelay.seconds;
      expect(found, `${ahead} from ${guess} at ${bpm}`).toBeGreaterThan(-0.01);
      expect(found, `${ahead} from ${guess} at ${bpm}`).toBeLessThan(0.04);
    }
  });
  it('and the drop comes together with the bass', () => {
    for (let seed = 1; seed <= 6; seed++) {
      const r = late(0.11, 0.1, 124, seed);
      r.until(0, 163);
      const [drop] = r.find('drop');
      expect(Math.abs(((drop.deckBeat[0] - 160) * 60) / 124 - 0.11), `seed ${seed}`).toBeLessThan(0.045);
    }
  });
  it('a hot cue onto the drop waits for the sound as well', () => {
    const r = late(0.12, 0.12); r.run(8);
    r.decks[0].seekBeat(160); r.run(2);
    expect(r.find('drop')).toHaveLength(1);
    expect(((r.find('drop')[0].deckBeat[0] - 160) * 60) / 124).toBeGreaterThan(0.09);
  });
});

describe('hands on the audible deck', () => {
  it('a spin back after the drop does not tell the story backwards', () => {
    for (let seed = 1; seed <= 8; seed++) {
      const r = rigWithTrack(122, seed), d = r.decks[0];
      d.seekBeat(120); r.until(0, 165);
      expect(r.find('drop')).toHaveLength(1);
      const from = r.log.length;
      d.hand = -6; r.run(1.6); d.hand = 0.2; r.run(0.4); d.hand = 9; r.run(1.2); d.hand = null;
      r.run(1);
      const seen = r.log.slice(from).filter((e) => !['beat', 'bar', 'co2'].includes(e.type)).map((e) => e.type);
      expect(seen.filter((t) => t !== 'scratch' && t !== 'backspin'), `seed ${seed}`).toEqual([]);
      expect(seen, `seed ${seed}`).toContain('backspin');
    }
  });
  it('a fader cut inside the drop is not another drop', () => {
    for (const beats of [0.5, 1, 2, 3]) {
      const r = rigWithTrack(124); r.decks[0].seekBeat(120); r.until(0, 200);
      const from = r.log.length;
      r.decks[0].fader = 0; r.run((beats * 60) / 124); r.decks[0].fader = 1; r.run(6);
      expect(r.types(from), `${beats} beats`).toEqual([]);
    }
  });
  it('a fader that opens just after the drop is the drop', () => {
    const r = rigWithTrack(124); r.decks[0].seekBeat(120); r.until(0, 157);
    r.decks[0].fader = 0; r.until(0, 161.5);
    expect(r.find('drop')).toHaveLength(0);
    r.decks[0].fader = 1; r.run(1);
    expect(r.find('drop')).toHaveLength(1);
  });
});

describe('mixing with the LOW knobs', () => {
  /** deck 1 plays, deck 2 is brought in `ahead` beats further on in its track, with its LOW turned down */
  const blend = (from: number, ahead: number): Rig => {
    const r = rigWithTrack(124), d = r.decks[1];
    r.decks[0].seekBeat(from); r.run(6);
    d.fader = 0; d.low = -1; r.load(1, 'Track B', CLUB_TRACK, 124);
    d.position = r.decks[0].position + (ahead * 60) / 124; d.playing = true; r.run(1);
    r.run(2, () => { d.fader = Math.min(1, d.fader + 0.01); });
    return r;
  };
  const swap = (r: Rig): void => { r.run(1, () => { r.decks[0].low = Math.max(-1, r.decks[0].low - 0.03); r.decks[1].low = Math.min(0, r.decks[1].low + 0.03); }); };

  it('a second record without its bass takes nothing away', () => {
    const r = blend(34, 0); r.run(8);
    expect(r.brain.state.bassCut).toBeLessThan(0.1);
    expect(r.brain.gestures.dominant).toBe(0);
    expect(r.types()).not.toContain('bassCut');
  });
  it('after the first record has lost its bass, the swap brings it back', () => {
    const r = blend(72, -40); r.until(0, 104);
    expect(r.brain.state.bassCut).toBeGreaterThan(0.7);
    expect(r.types()).not.toContain('bassCut');
    swap(r); r.run(1);
    expect(r.brain.state.bassCut).toBeLessThan(0.1);
    expect(r.find('bassReturn')).toHaveLength(1);
  });
  it('the drop of the second record is on the beat although the LOW of the first is down', () => {
    const r = blend(34, 90); r.until(1, 150);
    swap(r); r.until(1, 164);
    expect(r.find('drop')).toHaveLength(1);
    expect(Math.abs(r.find('drop')[0].deckBeat[1] - 160)).toBeLessThan(0.1);
    expect(r.find('bassReturn')).toHaveLength(0);
  });
});

describe('what the analysis promises and the sound does not keep', () => {
  const soft = (heard: number): Rig => {
    // the waveform shows a little lift, the speakers play `heard`
    const parts: Part[] = [{ beats: 64, bass: 1, level: 0.9, kind: 'up' }, { beats: 32, bass: 0.35, level: 0.5, kind: 'up' }, { beats: 64, bass: 0.68, level: 0.55, kind: 'up' }];
    const r = new Rig(3); r.load(0, 'Soft', parts, 124); r.decks[0].parts = parts.map((p) => (p.bass === 0.68 ? { ...p, bass: heard } : p.bass === 0.35 ? { ...p, bass: 0.05 } : p));
    r.decks[0].playing = true; r.decks[0].seekBeat(50); r.until(0, 110);
    return r;
  };
  it('a small lift without bass is not a drop', () => {
    expect(soft(0.68).brain.decks[0].structure!.drops.map((d) => d.beat)).toEqual([96]);
    expect(soft(0.68).brain.decks[0].structure!.drops[0].strength).toBeLessThan(0.45);
    expect(soft(0.68).find('drop')).toHaveLength(1);
    expect(soft(0.1).find('drop')).toHaveLength(0);
  });
  it('a bar line that is one beat off does not move the drop away from the bass', () => {
    for (const shift of [1, -1]) {
      const parts: Part[] = [{ beats: 64, bass: 0.9, level: 0.7, kind: 'up' }, { beats: 32 + shift, bass: 0.05, level: 0.35, kind: 'down' }, { beats: 64, bass: 1, level: 1, kind: 'chorus' }];
      const t = makeTrack('Shifted', parts, 124); t.phrases[2].beat -= shift;
      expect(analyseTrack(t)!.drops.map((d) => d.beat), `${shift}`).toEqual([96 + shift]);
    }
  });
  it('the beat stays on the grid when the audio engine takes the off-beat for the beat', () => {
    const r = rigWithTrack(124); r.decks[0].seekBeat(40); r.run(4);
    r.engineError = 0.5; r.run(6);
    const grid = r.brain.decks[0].gridBeat()!;
    expect(Math.abs(wrap(r.brain.clock.beat - grid, 1))).toBeLessThan(0.1);
    const beats = r.find('beat');
    for (let k = 2; k < beats.length; k++) expect(beats[k].at - beats[k - 1].at).toBeGreaterThan(0.25);
  });
});

describe('what the bridge may do wrong', () => {
  const track = (title: string, bpm: number, confidence = 1) => ({ ...makeTrack(title, CLUB_TRACK, bpm), confidence });
  it('the analysis may arrive before the title', () => {
    const r = new Rig(), d = r.brain.decks[0];
    d.setTrack(track('New', 128));
    expect(d.track).toBeNull();
    d.apply({ loaded: true, title: 'New', bpm: 128, trackBpm: 128 }, 1);
    expect(d.track?.title).toBe('New');
  });
  it('the analysis of the previous track may arrive last', () => {
    const r = new Rig(), d = r.brain.decks[0];
    d.apply({ loaded: true, title: 'First', bpm: 120, trackBpm: 120 }, 1);
    d.apply({ title: 'Second', bpm: 128, trackBpm: 128 }, 2);
    d.setTrack(track('Second', 128));
    d.setTrack(track('First', 120));
    expect(d.track?.title).toBe('Second');
  });
  it('a doubtful library match is not used', () => {
    const r = new Rig(), d = r.brain.decks[0];
    d.apply({ loaded: true, title: 'New', bpm: 128, trackBpm: 128 }, 1);
    d.setTrack(track('New', 128, 0.5));
    expect(d.track).toBeNull();
  });
  it('a track without analysis frees the audio engine from the old tempo', () => {
    const r = rigWithTrack(); r.decks[0].seekBeat(60); r.run(4);
    expect(r.audio.hint?.bpm).toBe(126);
    r.brain.decks[0].apply({ title: 'Unknown', elapsed: 0 }, r.now);
    r.run(1.5);
    expect(r.audio.hint).toBeNull();
  });
});

describe('silence', () => {
  it('confuses the crowd when the music breaks off in the middle of a track, but not for ever', () => {
    const r = rigWithTrack(); r.decks[0].seekBeat(60); r.run(4);
    r.decks[0].playing = false; r.run(4);
    expect(r.brain.state.section).toBe('silence');
    expect(r.brain.state.confusion).toBeGreaterThan(0.5);
    r.run(14);
    expect(r.brain.state.confusion).toBeLessThan(0.05);
  });
  it('confuses nobody before the first track, after the end of a track, or when the DJ leaves the booth', () => {
    const most = (r: Rig, seconds: number): number => { let top = 0; r.run(seconds, () => { top = Math.max(top, r.brain.state.confusion); }); expect(r.brain.state.section).toBe('silence'); return top; };
    expect(most(new Rig(), 15)).toBe(0);
    const end = rigWithTrack(); end.decks[0].seekBeat(405); end.until(0, 430);
    expect(end.brain.state.section).toBe('outro');
    expect(most(end, 10)).toBe(0);
    const gone = rigWithTrack(); gone.decks[0].seekBeat(60); gone.run(4);
    gone.brain.endSet(); gone.decks[0].playing = false;
    expect(most(gone, 10)).toBe(0);
  });
  it('stays silent when the master volume goes down', () => {
    const r = rigWithTrack(); r.decks[0].seekBeat(60); r.run(4);
    const from = r.log.length;
    r.audioFeed = false; r.run(12);
    expect(r.types(from)).toEqual(['stop']);
    r.audioFeed = true; r.run(1);
    expect(r.types(from)).toContain('start');
  });
  it('lets the analysis drive the show when PC MASTER OUT is off', () => {
    const r = rigWithTrack(); r.audioFeed = false; r.brain.feedBroken = true;
    r.decks[0].seekBeat(120); r.until(0, 165);
    expect(r.find('drop')).toHaveLength(1);
  });
});
