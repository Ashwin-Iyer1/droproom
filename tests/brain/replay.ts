/**
 * Plays a recorded trace (tools/live-log.mjs --trace, numbers only) through the show brain again: `node tools/replay.mjs trace.json`.
 * What the DJ did stays the same, so a change of the brain can be judged on a real set. The sound features are the recorded ones too:
 * the engine's beat still follows the hints it got at that time.
 */
import type { AudioEngine, AudioFeatures, AudioOnset } from '../../src/core/audio-types';
import type { TrackMsg } from '../../src/core/bridge-protocol';
import { ShowBrain } from '../../src/brain/brain';
import { Flx4Decoder } from '../../src/input/flx4';

type Frame = [now: number, dt: number, beat: number, bpm: number, beatConfidence: number, bassPresence: number, kickPresence: number, level: number, silent: number, clockBeat: number, dominant: number,
  p0: number, r0: number, p1: number, r1: number, crossfader: number, scratch: number, riser: number, hint: number | null, kick: number, repeat?: number, downbeatConfidence?: number, fxOn?: number | null];
export interface Trace {
  reads: Array<{ at: number; t: number; i: 0 | 1; newTitle?: boolean } & Record<string, unknown>>;
  frames: Frame[];
  tracks: Array<{ at: number; deck: 0 | 1 } & Pick<TrackMsg, 'beats' | 'perBeat' | 'phrases' | 'durationSec' | 'env'>>;
  /** missing in old traces: then the kicks are taken from their envelope */
  onsets?: Array<[time: number, type: AudioOnset['type'], strength: number]>;
  /** a Mac only: what the FLX4 sent. Decks, fader and EQ are in `reads` already */
  midi?: Array<[time: number, status: number, data1: number, data2: number]>;
  raw: Array<Record<string, unknown>>;
  mixer: { crossfader: number; fxDepth: number; fxOn: boolean | null };
}

class RecordedAudio implements AudioEngine {
  readonly f: AudioFeatures = {
    time: 0, silent: true, loudnessDb: -60, level: 0, bass: 0, mid: 0, high: 0, kick: 0, snare: 0, hat: 0, spectrum: new Float32Array(64), bpm: 0, beat: 0,
    beatConfidence: 0, downbeatConfidence: 0.7, bassPresence: 0, kickPresence: 0, riser: 0, rollRate: 0, brightness: 0.4, scratch: 0, repeat: 0,
  };
  onsets: AudioOnset[] = [];
  push(): void { /* the features come from the trace */ }
  setClock(): void { /* recorded features do not react */ }
  sample(): AudioFeatures { return this.f; }
  drainOnsets(): AudioOnset[] { return this.onsets.splice(0); }
  reset(): void { /* nothing to reset */ }
  dispose(): void { /* nothing to release */ }
}

export interface Replay { brain: ShowBrain; frame: Frame; time: number }

/**
 * calls `each` after every frame with the events of that frame. `delay` = what the show believes at first about the delay of the sound, seconds.
 * `soundOnly` = as if rekordbox could not be read. `slowDisplay` = the trace comes from a Mac
 */
export function replay(trace: Trace, each: (r: Replay, events: ReturnType<ShowBrain['update']>) => void, delay = 0.09, soundOnly = false, slowDisplay = false): ShowBrain {
  const audio = new RecordedAudio(), brain = new ShowBrain(audio), names = [0, 0];
  const title = (i: number): string => `deck ${i + 1} track ${names[i]}`;
  brain.decksKnown = !soundOnly;
  brain.soundDelay.start(delay);
  for (const d of brain.decks) d.slowDisplay = slowDisplay;
  const flx4 = new Flx4Decoder();
  trace.raw.forEach((raw, i) => brain.decks[i].apply({ ...raw, title: title(i) } as never, trace.frames[0][0] - 1));
  Object.assign(brain.mixer, trace.mixer);
  let nextRead = 0, nextMidi = 0, nextTrack = 0, nextOnset = 0, lastKick = 0;
  const start = trace.frames[0][0];
  const takeTracks = (until: number): void => {
    for (; nextTrack < trace.tracks.length && trace.tracks[nextTrack].at <= until; nextTrack++) {
      const { deck, at: _, ...t } = trace.tracks[nextTrack];
      brain.setTrack(deck, { type: 'track', time: 0, deck, title: title(deck), artist: '', confidence: 1, mood: 'high', cues: [], wave: { level: [], low: [] }, ...t } as TrackMsg);
    }
  };
  for (const frame of trace.frames) {
    const now = frame[0];
    for (; nextRead < trace.reads.length && trace.reads[nextRead].at <= now; nextRead++) {
      const { at, t, i, newTitle, ...delta } = trace.reads[nextRead];
      takeTracks(at);
      if (newTitle) names[i]++;
      brain.decks[i].apply({ ...delta, ...(newTitle ? { title: title(i) } : {}) } as never, t);
    }
    takeTracks(now);
    if (trace.midi) for (; nextMidi < trace.midi.length && trace.midi[nextMidi][0] <= now; nextMidi++) {
      const [time, ...data] = trace.midi[nextMidi], c = flx4.decode(data);
      if (c && c.kind !== 'deck' && 'deck' in c) brain.decks[c.deck].controller(c, time);
    }
    const f = audio.f;
    f.beat = frame[2]; f.bpm = frame[3]; f.beatConfidence = frame[4]; f.bassPresence = frame[5]; f.kickPresence = frame[6]; f.level = frame[7]; f.silent = frame[8] === 1;
    f.scratch = frame[16]; f.riser = frame[17]; f.kick = frame[19]; f.repeat = frame[20] ?? 0; f.downbeatConfidence = frame[21] ?? 0.7; f.bass = f.bassPresence * (0.4 + 0.6 * f.kick);
    if (trace.onsets) for (; nextOnset < trace.onsets.length && trace.onsets[nextOnset][0] <= now; nextOnset++) { const [time, type, strength] = trace.onsets[nextOnset]; audio.onsets.push({ time, type, strength }); }
    else if (f.kick > lastKick + 0.12 && f.kick > 0.25) audio.onsets.push({ type: 'kick', time: now + 0.02 + 0.068 * Math.log(f.kick), strength: f.kick });
    lastKick = f.kick;
    brain.mixer.crossfader = frame[15];
    if (frame[22] !== undefined) brain.mixer.fxOn = frame[22] === null ? null : frame[22] === 1;
    const events = brain.update(now, frame[1]);
    each({ brain, frame, time: now - start }, events);
  }
  return brain;
}
