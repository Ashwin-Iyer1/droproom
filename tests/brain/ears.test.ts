/**
 * The real ears and the real brain together, with nothing from rekordbox: what a Mac, a browser or a track without analysis gives.
 * The two demo tracks are played through the sound engine and the story is held against their real sections.
 */
import { describe, expect, it } from 'vitest';
import type { AudioEngine } from '../../src/core/audio-types';
import type { Section, ShowEvent } from '../../src/core/types';
import { DspCore } from '../../src/audio/dsp-core';
import { ShowBrain } from '../../src/brain/brain';
import { decodeToF32, demoFile, demoInfo, hasFfmpeg } from '../audio/decode';
import { makeRoundKickFixture } from '../audio/synth-fixtures';

interface Demo { audioFile: string; bpm: number; totalBeats: number; sections: Array<{ startBeat: number; endBeat: number; kind: Section }> }
interface Night { brain: ShowBrain; events: Array<ShowEvent & { trackBeat: number }>; /** the section at every quarter beat of the track */ story: Section[]; at(beat: number): Section }

/** plays beats [from, to) of a track. The sound is heard 20 ms late, 60 pictures per second */
function listen(demo: Pick<Demo, 'bpm' | 'totalBeats'>, pcm: Float32Array, from = 0, to = demo.totalBeats): Night {
  const core = new DspCore(), rate = 48000, block = 480, late = 0.02;
  const brain = new ShowBrain(core as unknown as AudioEngine);
  const start = Math.round((from * 60 * rate) / demo.bpm), end = Math.min(pcm.length / 2, (to * 60 * rate) / demo.bpm);
  const events: Night['events'] = [], story: Section[] = [];
  let sent = 0;
  for (let now = 0; ; now += 1 / 60) {
    while (sent / rate + late < now && start + sent < end) { core.push(pcm.subarray((start + sent) * 2, (start + sent + block) * 2), rate, sent / rate); sent += block; }
    if (start + now * rate >= end) break;
    const trackBeat = from + ((now - late) * demo.bpm) / 60;
    for (const e of brain.update(now, 1 / 60)) events.push({ ...e, trackBeat });
    story[Math.max(0, Math.floor((trackBeat - from) * 4))] = brain.state.section;
  }
  return { brain, events, story, at: (beat) => story[Math.floor((beat - from) * 4)] };
}

describe.skipIf(!hasFfmpeg)('sound alone, no rekordbox', () => {
  for (const file of ['demo.json', 'demo2.json']) {
    it(`tells the story of ${file}`, { timeout: 30000 }, () => {
      const demo = demoInfo<Demo>(file), night = listen(demo, decodeToF32(demoFile(demo.audioFile)));
      // STORY=1 npx vitest run tests/brain/ears.test.ts --silent=false
      if (process.env.STORY) { const runs: string[] = []; night.story.forEach((s, i) => { if (s !== night.story[i - 1]) runs.push(`${i / 4} ${s}`); }); console.log(file, demo.sections.map((s) => `${s.startBeat} ${s.kind}`).join(', '), '\n  heard:', runs.join(', '), '\n  drops:', night.events.filter((e) => e.type === 'drop').map((e) => `${e.trackBeat.toFixed(2)} (${e.strength.toFixed(2)})`).join(', ')); }
      const drops = demo.sections.filter((s) => s.kind === 'drop').map((s) => s.startBeat), heard = night.events.filter((e) => e.type === 'drop');
      expect(heard).toHaveLength(drops.length);
      drops.forEach((beat, i) => {
        expect(Math.abs(heard[i].trackBeat - beat)).toBeLessThan(0.35);
        // the party goes on after the first moment
        for (let b = beat + 1; b < beat + 48; b++) expect(`${b} ${night.at(b)}`).toBe(`${b} drop`);
      });
      for (const s of demo.sections) if (s.kind === 'buildup' || s.kind === 'breakdown') expect(`${s.endBeat - 4} ${night.at(s.endBeat - 4)}`).toBe(`${s.endBeat - 4} ${s.kind}`);
      // no nervous changes, and nobody was fooled
      expect(night.story.filter((s, i) => s !== night.story[i - 1]).length).toBeLessThanOrEqual(demo.sections.length + 2);
      expect(night.events.filter((e) => e.type === 'fakeout')).toHaveLength(0);
    });
  }
});

it('dances to a record with a round kick, too', () => {
  const fx = makeRoundKickFixture(124, 24), night = listen({ bpm: 124, totalBeats: 48 }, fx.pcm);
  expect(Math.abs(night.brain.state.bpm - 124)).toBeLessThan(0.3);
  expect(night.brain.state.beatConfidence).toBeGreaterThan(0.5);
  expect(night.at(47)).toBe('groove');
});
