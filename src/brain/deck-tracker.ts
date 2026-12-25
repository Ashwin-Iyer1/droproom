/**
 * DECK TRACKER: everything the show knows about one deck: the knobs, the track with its analysis, and where in the track we are.
 */
import type { DeckState } from '../core/types';
import { pastCrossfader } from '../core/crossfader';
import type { RbDeckDelta, TrackMsg } from '../core/bridge-protocol';
import { ExactMotion, LabelMotion, type DeckJump, type Motion } from './motion';
import { analyseTrack, type TrackStructure } from './track-structure';
import { readWaveform, type Waveform } from './waveform';

/** the built-in decks report like the label, which on average shows half a step too little */
const LABEL_BIAS = 0.05;
const PLATTER_RPS = 33.333 / 60;
/** below this the library entry is more likely another version of the track, and its beat grid would be wrong */
const SURE_ENOUGH = 0.6;

const EMPTY = { hi: 0, mid: 0, low: 0, fader: 1, cfx: 0, bpm: 0, trackBpm: 0, loaded: false };

export class DeckTracker {
  /** last raw values from rekordbox */
  raw: typeof EMPTY & RbDeckDelta = { ...EMPTY };
  track: TrackMsg | null = null;
  structure: TrackStructure | null = null;
  waveform: Waveform | null = null;
  /** position in the track, seconds, extrapolated */
  position = 0;
  /** the channel fader has been read at least once */
  faderKnown = false;
  /** the last moment any value of this deck changed because the DJ moved something (seconds) */
  lastTouch = -Infinity;

  private readonly labels = new LabelMotion();
  private readonly exact = new ExactMotion();
  motion: Motion = this.labels;
  /** analysis that arrived before the title of its track */
  private early: TrackMsg | null = null;

  apply(delta: RbDeckDelta, time: number): void {
    for (const k of ['hi', 'mid', 'low', 'fader', 'cfx'] as const) if (delta[k] !== undefined && Math.abs(delta[k] - this.raw[k]) > 0.02) this.lastTouch = time;
    const newTitle = delta.title !== undefined && delta.title !== this.raw.title;
    Object.assign(this.raw, delta);
    if (delta.fader !== undefined) this.faderKnown = true;
    if (newTitle || delta.loaded === false) {
      this.track = this.structure = this.waveform = null;
      this.motion.reset();
      this.raw.bpm = delta.bpm ?? 0;
      this.raw.trackBpm = delta.trackBpm ?? 0;
      if (this.early && this.early.title === this.raw.title) this.adopt(this.early);
      this.early = null;
    }
    if (delta.elapsed === undefined) return;
    if (delta.rate !== undefined) {
      this.use(this.exact);
      this.exact.report(delta.elapsed + LABEL_BIAS, delta.rate, delta.playing ?? delta.rate !== 0, time);
    } else {
      this.use(this.labels);
      this.labels.read(delta.elapsed, time - (delta.elapsedAge ?? 0) / 1000, this.tempo);
    }
  }
  private use(m: Motion): void { if (this.motion !== m) { m.reset(); this.motion = m; } }

  setTrack(track: TrackMsg): void {
    // title and analysis travel separately: the analysis of another track must never end up on this one
    if (track.title !== (this.raw.title ?? '')) { this.early = track; return; }
    this.adopt(track);
  }
  private adopt(track: TrackMsg): void {
    this.track = track.beats.t.length > 1 && track.confidence >= SURE_ENOUGH ? track : null;
    this.structure = this.track ? analyseTrack(this.track) : null;
    this.waveform = this.track ? readWaveform(this.track.env) : null;
  }

  /** back to an empty deck of which nothing is known */
  forget(): void {
    this.raw = { ...EMPTY };
    this.track = this.structure = this.waveform = this.early = null;
    this.faderKnown = false;
    this.position = 0;
    this.motion.reset();
  }

  takeJumps(): readonly DeckJump[] { return this.motion.takeJumps(); }
  update(now: number): void { this.position = this.motion.position(now); }

  /** the motor turns the record. False while a hand is on it */
  get playing(): boolean { return this.motion.mode === 'running'; }
  /** the beat grid can be trusted at this moment */
  get steady(): boolean { return this.motion.mode === 'running' && !this.motion.unsure; }
  get rate(): number { return this.motion.speed; }
  /** the position comes with the sound itself (built-in decks), not from a time display */
  get exactly(): boolean { return this.motion === this.exact; }
  /** speed the tempo slider asks for */
  get tempo(): number {
    const { bpm, trackBpm } = this.raw;
    const r = bpm > 0 && trackBpm > 0 ? bpm / trackBpm : 1;
    return r > 0.5 && r < 2 ? r : 1;
  }

  /** continuous 0-based index into the beat grid, or null without a grid. Extrapolates before the first and after the last beat */
  gridBeat(position = this.position): number | null {
    const t = this.track?.beats.t;
    if (!t || t.length < 2) return null;
    if (position <= t[0]) return (position - t[0]) / (t[1] - t[0]);
    const last = t.length - 1;
    if (position >= t[last]) return last + (position - t[last]) / (t[last] - t[last - 1]);
    let lo = 0, hi = last;
    while (hi - lo > 1) { const m = (lo + hi) >> 1; if (t[m] <= position) lo = m; else hi = m; }
    return lo + (position - t[lo]) / (t[hi] - t[lo]);
  }

  /** like gridBeat, but shifted so that beat % 4 === 0 is a downbeat */
  barBeat(): number | null {
    const g = this.gridBeat();
    if (g === null) return null;
    return g + ((this.track!.beats.n[0] ?? 1) - 1);
  }

  /** how much of this deck reaches the crowd, before EQ */
  static gain(fader: number, crossfader: number, side: 0 | 1): number {
    return Math.pow(Math.max(0, Math.min(1, fader)), 1.6) * pastCrossfader(crossfader, side);
  }

  /** copy into the shared deck state used by the booth and the crowd */
  write(out: DeckState, crossfader: number, side: 0 | 1, dt: number, beat: number): void {
    const r = this.raw;
    out.loaded = r.loaded; out.title = r.title ?? ''; out.artist = r.artist ?? ''; out.key = r.key ?? '';
    out.playing = this.playing; out.bpm = r.bpm; out.positionSec = this.position;
    out.durationSec = this.track?.durationSec ?? ((r.elapsed ?? 0) + (r.remaining ?? 0));
    out.rate = this.rate;
    out.hi = r.hi; out.mid = r.mid; out.low = r.low; out.filter = r.cfx; out.fader = r.fader;
    out.audible = this.playing || Math.abs(this.rate) > 0.05 ? DeckTracker.gain(r.fader, crossfader, side) : 0;
    out.synced = r.sync ?? false;
    out.jogAngle += this.rate * PLATTER_RPS * Math.PI * 2 * dt;
    if (r.pads) for (let i = 0; i < 8; i++) out.pads[i] = r.pads[i] ?? 0;
    else {
      // no pad information: show the hot cues of the track softly, pulsing on the beat
      const cues = this.track?.cues;
      const pulse = 0.75 + 0.25 * Math.exp(-(beat - Math.floor(beat)) * 4);
      for (let i = 0; i < 8; i++) out.pads[i] = cues?.some((c) => c.hot && c.index === i) ? 0.55 * (this.playing ? pulse : 1) : 0.04;
    }
  }
}
