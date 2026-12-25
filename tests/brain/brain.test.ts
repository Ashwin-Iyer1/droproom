import { describe, expect, it } from 'vitest';
import { analyseTrack } from '../../src/brain/track-structure';
import { CLUB_TRACK, Rig, makeTrack, rigWithTrack } from './rig';

describe('track structure', () => {
  it('finds both drops and their build-ups', () => {
    const s = analyseTrack(makeTrack('x', CLUB_TRACK, 126))!;
    expect(s.drops.map((d) => d.beat)).toEqual([160, 304]);
    expect(s.drops[0].buildFrom).toBeGreaterThanOrEqual(128);
    expect(s.drops[0].buildFrom).toBeLessThanOrEqual(144);
    expect(s.segments.find((g) => g.section === 'breakdown')!.start).toBe(96);
  });
});

describe('a normal track with rekordbox analysis', () => {
  const r = rigWithTrack();
  r.until(0, 420);
  it('tells the story in the right order', () => {
    expect(r.types()).toEqual(['trackLoaded', 'start', 'groove', 'breakdown', 'buildup', 'preDrop', 'drop', 'groove', 'breakdown', 'buildup', 'preDrop', 'drop', 'groove'].filter(Boolean));
  });
  it('drops exactly on the beat', () => {
    for (const [i, beat] of [160, 304].entries()) expect(Math.abs(r.find('drop')[i].deckBeat[0] - beat)).toBeLessThan(0.15);
  });
  it('announces the drop one beat earlier', () => { expect(Math.abs(r.find('preDrop')[0].deckBeat[0] - 159)).toBeLessThan(0.2); });
  it('starts a 32 beat phrase on the drop', () => {
    const d = r.find('drop')[0];
    expect(d.beat % 32 < 1 || d.beat % 32 > 31).toBe(true);
  });
  it('fires one beat event per beat, never two at once', () => {
    const beats = r.find('beat');
    expect(Math.abs(beats.length - 420)).toBeLessThan(8);
    for (let i = 1; i < beats.length; i++) expect(beats[i].at - beats[i - 1].at).toBeGreaterThan(0.3);
  });
});

describe('the build-up', () => {
  it('raises the tension, goes dark for one beat and lights up on the drop', () => {
    const r = rigWithTrack();
    r.decks[0].seekBeat(120);
    r.until(0, 145);
    const early = r.brain.state.buildup;
    r.until(0, 158);
    expect(r.brain.state.buildup).toBeGreaterThan(early + 0.2);
    expect(r.brain.state.blackout).toBeLessThan(0.1);
    r.until(0, 159.6);
    expect(r.brain.state.blackout).toBeGreaterThan(0.9);
    r.until(0, 160.3);
    expect(r.brain.state.blackout).toBeLessThan(0.1);
    expect(r.brain.state.dropEnergy).toBeGreaterThan(0.6);
    expect(r.brain.state.energy).toBeGreaterThan(0.9);
  });
});

describe('the DJ is in charge', () => {
  it('holds the drop while the bass is killed and lands it when the bass returns', () => {
    const r = rigWithTrack();
    r.decks[0].seekBeat(130);
    r.until(0, 150);
    r.decks[0].low = -1;
    r.until(0, 168);
    expect(r.find('drop')).toHaveLength(0);
    expect(r.brain.state.buildup).toBeGreaterThan(0.85);
    r.decks[0].low = 0;
    r.until(0, 172);
    expect(r.find('drop')).toHaveLength(1);
    expect(r.find('drop')[0].deckBeat[0]).toBeLessThan(168.6);
  });

  it('answers a bass kill in the groove without calling it a drop', () => {
    const r = rigWithTrack();
    r.decks[0].seekBeat(40);
    r.until(0, 56);
    const from = r.log.length;
    r.decks[0].low = -1;
    r.until(0, 60);
    expect(r.brain.state.bassCut).toBeGreaterThan(0.9);
    r.until(0, 64);
    r.decks[0].low = 0;
    r.until(0, 72);
    expect(r.types(from)).toEqual(['bassCut', 'bassReturn']);
  });

  it('sees a filter sweep once', () => {
    const r = rigWithTrack();
    r.decks[0].seekBeat(40);
    r.until(0, 48);
    const from = r.log.length;
    r.run(3, (x) => { x.decks[0].cfx = Math.min(0.5, x.decks[0].cfx + 0.004); });
    r.run(2, (x) => { x.decks[0].cfx = Math.max(0, x.decks[0].cfx - 0.01); });
    expect(r.types(from).filter((t) => t === 'filterSweep')).toHaveLength(1);
  });

  it('reacts to scratching on the audible deck only', () => {
    const r = rigWithTrack();
    r.load(1, 'Track B', CLUB_TRACK, 126);
    r.crossfader = -1;
    r.decks[0].seekBeat(200);
    r.run(3);
    const from = r.log.length;
    r.decks[1].playing = true;
    r.run(1.2, (x) => { x.decks[1].hand = Math.sin(x.now * 9) * 2.4; });
    r.decks[1].hand = null; r.decks[1].playing = false;
    r.run(1);
    expect(r.types(from)).toEqual([]);
    r.run(1.2, (x) => { x.decks[0].hand = Math.sin(x.now * 9) * 1.5; });
    r.decks[0].hand = null;
    r.run(1);
    expect(r.types(from)).toContain('scratch');
    expect(r.types(from).filter((t) => t === 'hotcue')).toHaveLength(0);
    expect(r.brain.state.scratch).toBeLessThan(0.1);
  });

  it('recognises a backspin', () => {
    const r = rigWithTrack();
    r.decks[0].seekBeat(200);
    r.run(3);
    r.run(0.5, (x) => { x.decks[0].hand = -3; });
    r.decks[0].hand = null;
    r.run(1);
    expect(r.find('backspin')).toHaveLength(1);
  });

  it('drops when the DJ hot-cues straight into the chorus', () => {
    const r = rigWithTrack();
    r.decks[0].seekBeat(100);
    r.run(4);
    const from = r.log.length;
    r.decks[0].seekBeat(160);
    r.run(1.5);
    expect(r.types(from)).toContain('hotcue');
    expect(r.types(from).filter((t) => t === 'drop')).toHaveLength(1);
  });

  it('keeps building while a loop holds the build-up, then drops on time', () => {
    const r = rigWithTrack();
    const d = r.decks[0];
    d.seekBeat(130);
    r.until(0, 151.9);
    const beatLen = 60 / 126;
    const start = d.track!.beats.t[148];
    d.loop = { start, end: start + 4 * beatLen };
    r.run(beatLen * 24);
    expect(r.find('drop')).toHaveLength(0);
    expect(r.brain.state.section).toBe('buildup');
    expect(r.brain.gestures.isLooping(0)).toBe(true);
    d.loop = null;
    r.until(0, 163);
    expect(r.find('drop')).toHaveLength(1);
    expect(Math.abs(r.find('drop')[0].deckBeat[0] - 160)).toBeLessThan(0.15);
  });
});

describe('two decks', () => {
  const start = (bpmB: number): Rig => {
    const r = rigWithTrack();
    r.load(1, 'Track B', CLUB_TRACK, bpmB);
    r.decks[1].fader = 0;
    r.decks[0].seekBeat(200);
    r.run(3);
    r.decks[1].seekBeat(Math.round(r.decks[0].beat() / 4) * 4 - 160 + (r.decks[0].beat() % 1));
    r.decks[1].playing = true;
    return r;
  };
  it('follows a clean transition', () => {
    const r = start(126);
    const from = r.log.length;
    r.run(6, (x) => { x.decks[1].fader = Math.min(1, x.decks[1].fader + 0.004); });
    r.run(6, (x) => { x.decks[0].fader = Math.max(0, x.decks[0].fader - 0.004); });
    r.run(2);
    const t = r.types(from);
    expect(t.filter((x) => x === 'transitionStart')).toHaveLength(1);
    expect(t.filter((x) => x === 'transitionEnd')).toHaveLength(1);
    expect(r.find('transitionEnd')[0].strength).toBeGreaterThan(0.8);
    expect(t).not.toContain('clash');
    expect(r.brain.gestures.dominant).toBe(1);
  });
  it('notices a hard cut', () => {
    const r = start(126);
    r.decks[1].fader = 1; r.crossfader = -1;
    r.run(2);
    r.crossfader = 1;
    r.run(1);
    expect(r.find('cut')).toHaveLength(1);
    expect(r.find('transitionEnd')).toHaveLength(0);
  });
  it('gets confused when the tempos fight', () => {
    const r = start(131);
    r.decks[1].fader = 1;
    r.run(5);
    expect(r.find('clash').length).toBeGreaterThan(0);
    expect(r.brain.state.confusion).toBeGreaterThan(0.6);
  });
});

describe('stopping and missing inputs', () => {
  it('goes silent when the music stops and wakes up again', () => {
    const r = rigWithTrack();
    r.decks[0].seekBeat(60);
    r.run(4);
    r.decks[0].playing = false;
    r.run(3);
    expect(r.brain.state.section).toBe('silence');
    expect(r.find('stop')).toHaveLength(1);
    r.decks[0].playing = true;
    r.run(2);
    expect(r.find('start')).toHaveLength(2);
  });
  it('still runs the show from rekordbox alone when no audio arrives', () => {
    const r = rigWithTrack();
    r.audioFeed = false;
    r.decks[0].seekBeat(140);
    r.until(0, 170);
    expect(r.find('drop')).toHaveLength(1);
    expect(Math.abs(r.find('drop')[0].deckBeat[0] - 160)).toBeLessThan(0.35);
    expect(r.brain.state.level).toBeGreaterThan(0.4);
  });
  it('works from audio alone', () => {
    const r = new Rig();
    r.rekordbox = false;
    r.load(0, 'Any', CLUB_TRACK, 126);
    r.decks[0].playing = true;
    r.until(0, 330);
    const t = r.types();
    expect(t.filter((x) => x === 'drop')).toHaveLength(2);
    expect(t).toContain('breakdown');
    expect(t).toContain('buildup');
    for (const [i, beat] of [160, 304].entries()) expect(Math.abs(r.find('drop')[i].deckBeat[0] - beat)).toBeLessThan(0.6);
  });
});
