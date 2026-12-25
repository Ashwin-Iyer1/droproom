import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { createQuality, createShowState } from '../core/show-state';
import type { Section } from '../core/types';
import { VENUE } from '../core/venue';
import { CueEngine, type CueFrame, SECTION_LOOKS, selectPhraseLook } from './cue';
import { enforceLaserEyeSafety, intersectVenueEnvelope } from './math';

describe('CueEngine & Lighting Rig Safety', () => {
  it('provides at least 4 looks per section and never repeats two phrases in a row', () => {
    const sections: Section[] = ['silence', 'intro', 'groove', 'breakdown', 'buildup', 'drop', 'outro'];
    for (const sec of sections) {
      expect(SECTION_LOOKS[sec].length).toBeGreaterThanOrEqual(4);
      let prevId = '';
      for (let phrase = 0; phrase < 40; phrase++) {
        const a = selectPhraseLook(sec, phrase);
        const b = selectPhraseLook(sec, phrase);
        expect(a.id).toBe(b.id); // deterministic
        expect(a.id).not.toBe(prevId); // never twice in a row
        prevId = a.id;
      }
    }
  });

  it('obeys blackout, drop beat 1 impact, 4-bar contrast, and manual overrides', () => {
    const engine = new CueEngine();
    const q = createQuality('high', 1);
    const show = createShowState();
    show.bpm = 128;
    show.beatConfidence = 1;

    // Pre-drop blackout
    show.section = 'buildup';
    show.blackout = 1;
    show.time = 44.7;
    show.dt = 1 / 60;
    let frame = engine.update(show, q);
    expect(frame.master).toBe(0);
    expect(frame.strobeFlash).toBe(0);
    expect(frame.laserMaster).toBe(0);

    // Beat 1 of drop
    show.blackout = 0;
    show.section = 'drop';
    show.sectionTime = 0.05;
    show.time = 45.05;
    show.beat = 96.1;
    show.dropEnergy = 1;
    show.energy = 0.95;
    frame = engine.update(show, q);
    expect(frame.master).toBe(1);
    expect(frame.dropBeat1Burst).toBeGreaterThan(0.5);
    expect(frame.inDropImpact).toBe(true);
    expect(frame.laserMaster).toBeGreaterThan(1);
    expect(frame.beams).toBeGreaterThan(1);

    // Manual blackout overrides everything
    show.manual.blackout = true;
    frame = engine.update(show, q);
    expect(frame.master).toBe(0);
    expect(frame.strobeFlash).toBe(0);
  });

  it('reacts visibly to DJ gestures (filter bleach, cut swap, scratch, confusion, silence)', () => {
    const engine = new CueEngine();
    const q = createQuality('high', 1);
    const show = createShowState();
    show.bpm = 128;
    show.beatConfidence = 1;
    show.section = 'groove';
    show.time = 10;
    show.dt = 1 / 60;
    show.palette.a.setRGB(0.2, 0.0, 1.0);
    show.palette.b.setRGB(0.0, 0.8, 0.9);

    const baseFrame = engine.update(show, q);
    const baseAR = baseFrame.colA.r;
    const baseAG = baseFrame.colA.g;

    // Cut event swaps A and B colours
    engine.onEvent({ type: 'cut', time: 10.01, beat: 21.3, strength: 0.8 });
    show.time = 10.05;
    const cutFrame = engine.update(show, q);
    expect(cutFrame.colA.g).toBeGreaterThan(baseAG + 0.5);
    expect(cutFrame.colA.r).toBeLessThan(baseAR);

    // High-pass filter bleaches toward white
    show.filter = 0.9;
    show.time = 10.1;
    const filtFrame = engine.update(show, q);
    expect(filtFrame.bleach).toBeGreaterThan(0.5);

    // Scratch picks up active deck rate
    show.filter = 0;
    show.scratch = 1;
    show.decks[0].audible = 1;
    show.decks[0].rate = -2.1;
    show.time = 10.15;
    const scratchFrame = engine.update(show, q);
    expect(scratchFrame.scratchRate).toBeCloseTo(-2.1, 2);

    // Confusion drops hesitation multiplier
    show.scratch = 0;
    show.confusion = 1;
    show.time = 10.2;
    const confFrame = engine.update(show, q);
    expect(confFrame.hesitation).toBeLessThan(0.85);

    // Silence leaves lasers off and dim work light
    show.confusion = 0;
    show.section = 'silence';
    show.time = 10.25;
    const silFrame = engine.update(show, q);
    expect(silFrame.laserLook).toBe('off');
    expect(silFrame.laserMaster).toBe(0);
  });

  it('honours reduceFlashing and strobeIntensity strictly', () => {
    const engine = new CueEngine();
    const show = createShowState();
    show.bpm = 128;
    show.beatConfidence = 1;
    show.section = 'drop';
    show.sectionTime = 1.0;
    show.dropEnergy = 0.95;
    show.manual.strobe = true;
    show.dt = 1 / 60;

    // strobeIntensity = 0 completely silences strobes
    const qZero = createQuality('high', 1, { strobeIntensity: 0 });
    show.time = 46.0;
    expect(engine.update(show, qZero).strobeFlash).toBe(0);

    // reduceFlashing keeps peaks softened and strictly <= 2 Hz (at most 2 rising crossings per second)
    const qSafe = createQuality('high', 1, { reduceFlashing: true, strobeIntensity: 1 });
    let risingCrossings = 0;
    let prev = 0;
    let maxVal = 0;
    for (let i = 0; i < 120; i++) {
      show.time = 46.0 + i / 60;
      const v = engine.update(show, qSafe).strobeFlash;
      if (v > maxVal) maxVal = v;
      if (prev <= 0.2 && v > 0.2) risingCrossings++;
      prev = v;
    }
    expect(maxVal).toBeLessThanOrEqual(0.5);
    expect(risingCrossings).toBeLessThanOrEqual(4); // 2 seconds * <= 2 Hz
  });

  it('deflects any laser aimed directly at the DJ camera eye position', () => {
    const origins: Array<[number, number, number]> = [
      [0, 8.25, VENUE.roomBackZ + 1.5],
      [-9.5, 7.45, VENUE.roomBackZ + 1.5],
      [8.8, 3.55, -1.65],
      [0, 7.25, 4.45],
    ];
    for (const [ox, oy, oz] of origins) {
      const dir = new THREE.Vector3(VENUE.eye[0] - ox, VENUE.eye[1] - oy, VENUE.eye[2] - oz).normalize();
      enforceLaserEyeSafety(ox, oy, oz, dir, 1.75);
      // Verify closest point on deflected ray to VENUE.eye is >= 1.6m away
      const ex = VENUE.eye[0] - ox;
      const ey = VENUE.eye[1] - oy;
      const ez = VENUE.eye[2] - oz;
      const t = Math.max(0, ex * dir.x + ey * dir.y + ez * dir.z);
      const dx = ox + dir.x * t - VENUE.eye[0];
      const dy = oy + dir.y * t - VENUE.eye[1];
      const dz = oz + dir.z * t - VENUE.eye[2];
      const clearance = Math.sqrt(dx * dx + dy * dy + dz * dz);
      expect(clearance).toBeGreaterThan(1.55);
    }

    // Verify venue envelope intersection hits back wall accurately
    const hit = { dist: 0, x: 0, y: 0, z: 0, nx: 0, ny: 0, nz: 0, hit: false };
    intersectVenueEnvelope(0, 6, 0, 0, 0, -1, 60, hit);
    expect(hit.hit).toBe(true);
    expect(hit.z).toBeCloseTo(VENUE.roomBackZ + 0.15, 1);
  });

  /** plays a section list through the engine at 60 fps, the way the app does */
  function play(sections: Array<[Section, number]>, onFrame: (f: CueFrame, section: Section, beat: number) => void, options = {}): void {
    const engine = new CueEngine();
    const q = createQuality('high', 1, options);
    const show = createShowState();
    show.bpm = 128;
    show.beatConfidence = 1;
    show.dt = 1 / 60;
    const bps = 128 / 60;
    let from = 0;
    for (const [section, beats] of sections) {
      for (; show.beat < from + beats; show.time += show.dt, show.beat = show.time * bps) {
        show.section = section;
        show.sectionTime = show.time - from / bps;
        show.buildup = section === 'buildup' ? (show.beat - from) / beats : 0;
        show.kick = Math.exp(-(show.beat % 1) * 5);
        onFrame(engine.update(show, q), section, show.beat - from);
      }
      from += beats;
    }
  }
  const SET: Array<[Section, number]> = [['intro', 32], ['groove', 64], ['breakdown', 32], ['buildup', 32], ['drop', 64], ['groove', 32], ['breakdown', 32], ['buildup', 32], ['drop', 64]];

  it('shows at least 10 laser looks in a 3 minute set and gives the two drops different looks', () => {
    const lasers = new Set<string>();
    const drops: string[][] = [];
    let lastBeat = 1e9;
    play(SET, (f, section, beat) => {
      if (f.laserMaster > 0.3) lasers.add(f.laserLook);
      if (section !== 'drop') return;
      if (beat < lastBeat) drops.push([]);
      lastBeat = beat;
      const list = drops[drops.length - 1];
      if (list[list.length - 1] !== f.look.id) list.push(f.look.id);
    });
    expect(lasers.size).toBeGreaterThanOrEqual(10);
    expect(drops).toHaveLength(2);
    expect(new Set(drops.flat()).size).toBe(drops.flat().length);
  });

  it('keeps the rig open while the DJ scratches, even in a black moment of the score', () => {
    const engine = new CueEngine();
    const show = createShowState();
    show.bpm = 128;
    show.beatConfidence = 1;
    show.section = 'drop';
    show.scratch = 1;
    show.dt = 1 / 60;
    for (let i = 0; i < 16 * 28; i++) {
      show.time = i / 60;
      show.sectionTime = show.time;
      show.beat = show.time * (128 / 60);
      const f = engine.update(show, createQuality('high', 1));
      expect(f.beams).toBeGreaterThanOrEqual(0.9);
    }
  });

  it('writes every drop score in full, with black, lasers alone and strobes alone in the first 4 bars', () => {
    for (const look of SECTION_LOOKS.drop) {
      expect(look.impact, look.id).toMatch(/^A[ABLSFWP.]{31}$/);
      expect(look.loop, look.id).toMatch(/^[ABLSFWP.]{32}$/);
      for (const part of ['L', 'S', '.']) expect(look.impact, look.id).toContain(part);
    }
  });

  it('never strobes faster than 12 flashes per second, and has none at all with reduceFlashing', () => {
    const count = (options = {}): number => {
      const starts: number[] = [];
      let prev = 0;
      let frames = 0;
      play(SET, (f) => {
        if (prev < 0.35 && f.strobeFlash >= 0.35) starts.push(frames / 60);
        prev = f.strobeFlash;
        frames++;
      }, options);
      let most = 0;
      for (let i = 0; i < starts.length; i++) most = Math.max(most, starts.filter((t) => t >= starts[i] && t < starts[i] + 1).length);
      return most;
    };
    expect(count()).toBeGreaterThan(4);
    expect(count()).toBeLessThanOrEqual(12);
    expect(count({ reduceFlashing: true })).toBe(0);
  });
});
