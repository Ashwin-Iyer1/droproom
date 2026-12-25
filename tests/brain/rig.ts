/**
 * Test rig: a pretend DJ, a pretend rekordbox (only the time label and the knobs, read irregularly and late, like the real one, see label.ts)
 * and a pretend audio engine (features derived from what the pretend mixer lets through, 30 ms late, or later with `soundDelay`).
 */
import type { AudioEngine, AudioFeatures, AudioOnset, ClockHint } from '../../src/core/audio-types';
import type { TrackMsg } from '../../src/core/bridge-protocol';
import type { ShowEvent } from '../../src/core/types';
import { ShowBrain } from '../../src/brain/brain';
import { DeckTracker } from '../../src/brain/deck-tracker';
import { NORMAL_PC, PretendLabel, random, type LabelOptions } from './label';

export interface Part { beats: number; bass: number; level: number; kind: TrackMsg['phrases'][number]['kind']; riser?: boolean }

/** intro 32, groove 64, breakdown 32, build 32, DROP at 160, 96 beats, breakdown 32, build 16, DROP at 304 */
export const CLUB_TRACK: Part[] = [
  { beats: 32, bass: 0.7, level: 0.5, kind: 'intro' },
  { beats: 64, bass: 0.9, level: 0.75, kind: 'up' },
  { beats: 32, bass: 0.08, level: 0.4, kind: 'down' },
  { beats: 32, bass: 0.12, level: 0.6, kind: 'up', riser: true },
  { beats: 96, bass: 1, level: 0.95, kind: 'chorus' },
  { beats: 32, bass: 0.1, level: 0.4, kind: 'down' },
  { beats: 16, bass: 0.1, level: 0.6, kind: 'up', riser: true },
  { beats: 96, bass: 1, level: 1, kind: 'chorus' },
  { beats: 32, bass: 0.6, level: 0.5, kind: 'outro' },
];

/** the waveform: a kick on every beat with bass, a hat between two beats */
function drawWaveform(beats: number[], low: number[], level: number[]): TrackMsg['env'] {
  const rate = 75, n = Math.ceil((beats[beats.length - 1] + 2) * rate), a = new Uint8Array(n), b = new Uint8Array(n);
  beats.forEach((t, i) => {
    const length = (beats[i + 1] ?? t + 0.5) - t;
    for (let k = Math.floor(t * rate); k < Math.min(n, (t + length) * rate); k++) {
      const s = k / rate - t, kick = low[i] > 0.5 && s >= 0 ? Math.exp(-s / 0.09) : 0, hat = s > length / 2 ? Math.exp(-(s - length / 2) / 0.04) : 0;
      a[k] = 255 * Math.min(1, low[i] * (0.35 + 0.65 * kick));
      b[k] = 255 * Math.min(1, level[i] * (0.45 + 0.55 * kick + 0.25 * hat));
    }
  });
  const text = (v: Uint8Array): string => btoa(String.fromCharCode(...v));
  return { rate, low: text(a), level: text(b) };
}

export function makeTrack(title: string, parts: Part[], bpm: number, firstBeat = 0.15): TrackMsg {
  const t: number[] = [], n: number[] = [], low: number[] = [], level: number[] = [];
  const phrases: TrackMsg['phrases'] = [];
  let b = 0;
  for (const p of parts) {
    phrases.push({ beat: b + 1, endBeat: b + p.beats + 1, kind: p.kind, label: p.kind });
    for (let i = 0; i < p.beats; i++, b++) {
      t.push(firstBeat + (b * 60) / bpm); n.push((b % 4) + 1); low.push(p.bass); level.push(p.riser ? p.level * (0.7 + (0.4 * i) / p.beats) : p.level);
    }
  }
  return {
    type: 'track', time: 0, deck: 0, title, artist: 'Test', confidence: 1, durationSec: t[t.length - 1] + 2, beats: { t, n }, mood: 'high', phrases, cues: [],
    wave: { level: [], low: [] }, perBeat: { low, level, high: level.slice() }, env: drawWaveform(t, low, level),
  };
}

export class PretendDeck {
  track: TrackMsg | null = null;
  parts: Part[] = [];
  bpm = 126;
  position = 0;
  playing = false;
  /** extra speed from the hand on the platter, null = normal */
  hand: number | null = null;
  low = 0; cfx = 0; fader = 1;
  loop: { start: number; end: number } | null = null;

  load(title: string, parts: Part[], bpm: number): void { this.track = makeTrack(title, parts, bpm); this.parts = parts; this.bpm = bpm; this.position = 0; this.playing = false; }
  speed(): number { return this.hand !== null ? this.hand : this.playing ? 1 : 0; }
  advance(dt: number): void {
    this.position += this.speed() * dt;
    if (this.loop && this.position >= this.loop.end) this.position -= this.loop.end - this.loop.start;
  }
  beat(): number { return this.track ? ((this.position - this.track.beats.t[0]) * this.bpm) / 60 : 0; }
  seekBeat(b: number): void { this.position = this.track!.beats.t[0] + (b * 60) / this.bpm; }
  /** as it is now, for the sound that arrives later */
  copy(): PretendDeck { return Object.assign(new PretendDeck(), this); }
  part(): Part | null {
    let b = Math.floor(this.beat());
    if (b < 0) return this.parts[0] ?? null;
    for (const p of this.parts) { if (b < p.beats) return p; b -= p.beats; }
    return null;
  }
}

class PretendAudio implements AudioEngine {
  readonly f: AudioFeatures = {
    time: 0, silent: true, loudnessDb: -60, level: 0, bass: 0, mid: 0, high: 0, kick: 0, snare: 0, hat: 0, spectrum: new Float32Array(64), bpm: 0, beat: 0,
    beatConfidence: 0, downbeatConfidence: 0, bassPresence: 0, kickPresence: 0, riser: 0, rollRate: 0, brightness: 0.4, scratch: 0, repeat: 0,
  };
  onsets: AudioOnset[] = [];
  hint: ClockHint | null = null;
  push(): void { /* the rig writes features directly */ }
  setClock(h: ClockHint | null): void { this.hint = h; }
  sample(): AudioFeatures { return this.f; }
  drainOnsets(): AudioOnset[] { return this.onsets.splice(0); }
  reset(): void { /* nothing to reset */ }
  dispose(): void { /* nothing to release */ }
}

export class Rig {
  readonly audio = new PretendAudio();
  readonly brain = new ShowBrain(this.audio);
  readonly decks: [PretendDeck, PretendDeck] = [new PretendDeck(), new PretendDeck()];
  crossfader = 0;
  now = 100;
  readonly log: Array<ShowEvent & { deckBeat: [number, number]; at: number }> = [];
  /** set to false to imitate the master volume being down (or, together with brain.feedBroken, PC MASTER OUT being off) */
  audioFeed = true;
  /** seconds the sound is behind the decks, like PC MASTER OUT */
  soundDelay = 0;
  /** seconds the time in the window is behind the decks. On a Mac the app hears the sound earlier than that */
  displayLate = 0;
  /** beats by which the audio engine has the wrong idea of the beat */
  engineError = 0;
  /** set to false to imitate rekordbox not being readable */
  rekordbox = true;
  /** set to false to imitate the hidden Mixer panel */
  mixerPanel = true;
  private readonly delayed: Array<{ at: number; run: () => void }> = [];
  private readonly past: Array<{ at: number; decks: PretendDeck[]; crossfader: number }> = [];
  private kicked = -1;
  private readonly labels: [PretendLabel, PretendLabel];
  private readonly rnd: () => number;
  private bassAwayBeats = 0;
  private presence = 0;
  private scratchSound = 0;
  private rolling = 0;

  constructor(seed = 1, pc: LabelOptions = NORMAL_PC) {
    this.labels = [new PretendLabel(seed * 2 + 1, pc), new PretendLabel(seed * 2 + 2, pc)];
    this.rnd = random(seed + 77);
  }

  load(i: 0 | 1, title: string, parts: Part[], bpm: number): void {
    const d = this.decks[i];
    d.load(title, parts, bpm);
    if (!this.rekordbox) return;
    this.brain.decks[i].apply({ loaded: true, title, bpm, trackBpm: bpm, elapsed: 0, low: 0, cfx: 0, ...(this.mixerPanel ? { fader: d.fader } : {}) }, this.now);
    this.brain.setTrack(i, d.track!);
    this.brain.decksKnown = true;
  }

  /** the bridge reads the time label of a deck and sends it with the knobs a few milliseconds later */
  private read(dt: number): void {
    this.decks.forEach((d, i) => {
      if (!d.track) return;
      for (let k = 3; k >= 0; k--) {
        const r = this.labels[i].step(this.now - (k * dt) / 4, d.position - ((k * dt) / 4 + this.displayLate) * d.speed());
        if (!r) continue;
        const age = this.rnd() * 6, { low, cfx, fader, bpm } = d, crossfader = this.crossfader;
        const sent = r.time + age / 1000;
        this.delayed.push({ at: sent + 0.002 + this.rnd() * 0.012, run: () => {
          this.brain.decks[i].apply({ elapsed: r.label, elapsedAge: age, low, cfx, bpm, trackBpm: bpm, ...(this.mixerPanel ? { fader } : {}) }, sent);
          this.brain.mixer.crossfader = crossfader;
        } });
      }
    });
  }

  private hear(dt: number): void {
    const f = this.audio.f;
    let bass = 0, level = 0, riser = 0, loud = 0, lead: PretendDeck | null = null, leadGain = 0;
    this.past.push({ at: this.now, decks: this.decks.map((d) => d.copy()), crossfader: this.crossfader });
    while (this.past.length > 1 && this.past[1].at <= this.now - this.soundDelay + 1e-6) this.past.shift();
    const { decks, crossfader } = this.past[0];
    decks.forEach((d, i) => {
      if (!d.track || Math.abs(d.speed()) < 0.05) return;
      const p = d.part();
      if (!p) return;
      const g = DeckTracker.gain(d.fader, crossfader, i as 0 | 1);
      loud = Math.max(loud, g);
      bass += g * p.bass * (d.low < 0 ? Math.pow(1 + d.low, 1.5) : 1) * (1 - Math.min(1, Math.max(0, d.cfx - 0.1) * 2));
      level = Math.max(level, g * p.level);
      if (p.riser) riser = Math.max(riser, g);
      if (g > leadGain) { leadGain = g; lead = d; }
    });
    const active = this.audioFeed && loud > 0.03 && level > 0.02;
    f.silent = !active;
    if (!active) { f.level = f.bass = f.kick = f.bassPresence = f.kickPresence = f.riser = f.beatConfidence = f.scratch = 0; this.presence = this.scratchSound = 0; return; }
    const d = lead! as PretendDeck;
    const target = Math.min(1, bass);
    this.presence += (target - this.presence) * (1 - Math.exp(-dt / 0.05));
    const beats = (dt * d.bpm) / 60;
    if (this.presence < 0.35) this.bassAwayBeats += beats;
    else if (this.presence > 0.7) { if (this.bassAwayBeats >= 2) this.audio.onsets.push({ type: 'impact', time: this.now, strength: 1 }); this.bassAwayBeats = 0; }
    f.level += (level - f.level) * 0.2; f.bass = target; f.mid = level * 0.7; f.high = level * 0.5;
    f.bassPresence = this.presence; f.kickPresence = target > 0.5 ? 1 : 0;
    f.riser += (riser * 0.85 - f.riser) * (1 - Math.exp(-dt / 0.8));
    f.bpm = d.bpm;
    f.beat += ((d.speed() > 0.5 ? 1 : 0) * dt * d.bpm) / 60;
    const err = d.beat() + this.engineError - f.beat; f.beat += Math.abs(err) > 0.6 ? err : err * 0.1;
    const whole = Math.floor(d.beat());
    if (target > 0.5 && whole !== this.kicked && d.speed() > 0.5) this.audio.onsets.push({ type: 'kick', time: this.now - ((d.beat() - whole) * 60) / d.bpm, strength: 1 });
    this.kicked = whole;
    f.beatConfidence = 0.9; f.downbeatConfidence = 0.7;
    f.kick = target > 0.5 ? Math.exp(-(((d.beat() % 1) + 1) % 1) * 7) : 0;
    // a record that is pushed or pulled sounds like it
    const bent = d.hand !== null && Math.abs(d.hand - 1) > 0.4 ? 0.7 : 0;
    this.scratchSound += (bent - this.scratchSound) * (1 - Math.exp(-dt / (bent > this.scratchSound ? 0.09 : 0.22)));
    f.scratch = this.scratchSound;
    // the audio engine compares the last moments with those before: a short loop is found after about 0.4 s
    this.rolling = d.loop && d.loop.end - d.loop.start < 32 / d.bpm ? this.rolling + dt : 0;
    f.repeat = this.rolling > 0.42 ? 0.97 : 0.2;
  }

  step(dt = 1 / 60): void {
    this.now += dt;
    for (const d of this.decks) d.advance(dt);
    if (this.rekordbox) this.read(dt);
    this.delayed.sort((a, b) => a.at - b.at);
    while (this.delayed.length && this.delayed[0].at <= this.now) this.delayed.shift()!.run();
    this.hear(dt);
    for (const e of this.brain.update(this.now, dt)) this.log.push({ ...e, deckBeat: [this.decks[0].beat(), this.decks[1].beat()], at: this.now });
  }

  run(seconds: number, each?: (rig: Rig) => void): void { for (let i = 0; i < seconds * 60; i++) { each?.(this); this.step(); } }
  /** run until the deck reaches this beat */
  until(deck: 0 | 1, beat: number, each?: (rig: Rig) => void): void { for (let i = 0; i < 60 * 600 && this.decks[deck].beat() < beat; i++) { each?.(this); this.step(); } }
  types(from = 0): string[] { return this.log.slice(from).filter((e) => !['beat', 'bar', 'phrase', 'co2', 'confetti', 'pyro'].includes(e.type)).map((e) => e.type); }
  find(type: string): (typeof this.log)[number][] { return this.log.filter((e) => e.type === type); }
}

export function rigWithTrack(bpm = 126, seed = 1, pc: LabelOptions = NORMAL_PC): Rig {
  const r = new Rig(seed, pc);
  r.load(0, 'Track A', CLUB_TRACK, bpm);
  r.decks[0].playing = true;
  return r;
}
