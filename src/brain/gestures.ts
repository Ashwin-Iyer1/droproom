/**
 * GESTURES: what is the DJ doing with their hands, as far as the crowd can hear it?
 * Moves on a deck that is not audible (cueing in the headphones) are ignored on purpose.
 */
import type { AudioFeatures } from '../core/audio-types';
import type { DeckIndex, ShowEventType } from '../core/types';
import type { DeckTracker } from './deck-tracker';
import { DeckTracker as Deck } from './deck-tracker';
import { PadMode, type PadHit } from './hands';
import { highPassThrough, Lead, lowThrough } from './lead';
import { approach, clamp01, smoothstep, wrap } from './util';

export interface MixerInput { crossfader: number; fxDepth: number; fxOn: boolean | null }
export type Emit = (type: ShowEventType, strength: number, deck?: DeckIndex) => void;

/** a record that was stopped or is held for a moment still counts as part of the mix */
const HOLD = 0.6;
/** movements shorter than this can be a hand or a very short loop: only the sound tells them apart */
const SMALL = 0.62;
/** a loop repeats the same samples: the sound matches itself almost perfectly (measured: rolls above 0.94, scratches below 0.31) */
const REPEATS = 0.8;
/** a hand that comes back to a record that stood still for less than this goes on scratching, seconds */
const RESTED = 2.5;
/** pads can be hit faster than anybody could answer, seconds */
const PAD_PAUSE = 0.1;
/** a hand that pulls the record back by more than this in one go is a spin back, seconds of the track */
const PULLED = 1;

interface DeckMemory {
  title: string;
  /** last moment the deck ran normally */
  lastPlaying: number;
  /** last moment the record moved at all */
  lastMoving: number;
  /** seconds the record has been moving in a way no motor does */
  handTime: number;
  reverseTime: number;
  /** seconds of the track it has gone backwards without a stop */
  reversePath: number;
  stillTime: number;
  scratching: boolean;
  scratchEnd: number;
  spun: boolean;
  sweepArmed: boolean;
  lastJump: { time: number; delta: number } | null;
  loopUntil: number;
  looping: boolean;
  loopSeconds: number;
  lastPad: number;
}
const memory = (): DeckMemory => ({
  title: '', lastPlaying: -9, lastMoving: -9, handTime: 0, reverseTime: 0, reversePath: 0, stillTime: 0, scratching: false, scratchEnd: -9, spun: false, sweepArmed: true, lastJump: null, loopUntil: -1, looping: false, loopSeconds: 0, lastPad: -9,
});

export class GestureDetector {
  /** audible share of both decks, 0..1 */
  readonly audible: [number, number] = [0, 0];
  /** which deck tells the story */
  readonly lead = new Lead();
  get dominant(): DeckIndex { return this.lead.deck; }
  /** 1 = there would be bass, but the DJ keeps it away from the crowd */
  bassCut = 0;
  /** the same for each deck alone: how far its own LOW knob and filter close the way for the bass */
  readonly ownCut: [number, number] = [0, 0];
  filter = 0;
  scratch = 0;
  confusion = 0;
  /** both decks can be heard */
  mixing = false;
  /** beats the bass has been away, valid while bassCut is high */
  cutBeats = 0;

  private readonly mem: [DeckMemory, DeckMemory] = [memory(), memory()];
  /** the loudest scratch heard during the last moments */
  private heardScratch = 0;
  private cutActive = false;
  private cutHold = 0;
  /** beats the way has been open again without any bass coming */
  private openBeats = 0;
  /** the deck the bass came from when it was last there */
  private bassFrom: DeckIndex = 0;
  private mixStart = 0;
  private mixBeats = 0;
  private mixQuality = 1;
  private soloTime = 0;
  private soloDeck: DeckIndex | null = null;
  private phaseError = 0;
  private lastCut = -9;
  private lastClash = -99;
  private lastFxOn = false;
  private pendingCut: DeckIndex | null = null;

  /**
   * @param known      rekordbox (or MIDI) values are valid. Without them only the audio is used
   * @param bassExpected the music should have bass right now (groove or drop)
   */
  update(decks: readonly [DeckTracker, DeckTracker], mixer: MixerInput, features: AudioFeatures, known: boolean, bassExpected: boolean, now: number, dt: number, bpm: number, emit: Emit): void {
    const beats = (dt * (bpm || 120)) / 60;
    this.updateAudible(decks, mixer, known, now, beats);
    this.updateBass(decks, features, known, bassExpected, dt, beats, emit);
    this.updateFilter(decks, dt, emit);
    this.heardScratch = features.silent ? 0 : Math.max(features.scratch, this.heardScratch * Math.exp(-dt / 0.3));
    let scratch = known ? 0 : features.scratch > 0.6 ? features.scratch : 0;
    for (const i of [0, 1] as const) scratch = Math.max(scratch, this.updateDeck(i, decks[i], now, dt, features, emit));
    this.scratch = scratch > this.scratch ? scratch : approach(this.scratch, scratch, dt, 0.18);
    this.updateMix(decks, known, now, dt, beats, emit);
    if (mixer.fxOn && !this.lastFxOn) emit('fxHit', 0.4 + 0.6 * mixer.fxDepth);
    this.lastFxOn = mixer.fxOn ?? false;
  }

  private updateAudible(decks: readonly [DeckTracker, DeckTracker], mixer: MixerInput, known: boolean, now: number, beats: number): void {
    for (const i of [0, 1] as const) {
      const d = decks[i], m = this.mem[i];
      if (d.playing || Math.abs(d.rate) > 0.05) m.lastMoving = now;
      this.audible[i] = known && now - m.lastMoving < HOLD ? Deck.gain(d.raw.fader, mixer.crossfader, i) : 0;
    }
    const to = this.lead.update(decks, this.audible, mixer.crossfader, now, beats);
    // a hard switch: the old deck vanished within a moment
    if (to !== null && this.audible[to === 0 ? 1 : 0] < 0.12 && this.audible[to] > 0.4 && this.mixBeats < 1.5 && now - this.lastCut > 2) {
      this.lastCut = now;
      this.pendingCut = to;
    }
  }

  private updateBass(decks: readonly [DeckTracker, DeckTracker], features: AudioFeatures, known: boolean, bassExpected: boolean, dt: number, beats: number, emit: Emit): void {
    let target = 0, arrives = features.bassPresence;
    if (known) {
      // one deck with bass is enough: a second record that is mixed in with its LOW turned down takes nothing away
      let most = 0, could = 0, loud = 0;
      arrives = 0;
      for (const i of [0, 1] as const) {
        const d = decks[i];
        const beat = d.gridBeat(), open = lowThrough(d.raw.low) * highPassThrough(d.raw.cfx);
        const inTrack = d.structure && beat !== null ? d.structure.bass[Math.min(d.structure.beats - 1, Math.max(0, Math.floor(beat)))] : 1;
        const bass = this.audible[i] * Math.max(0.15, inTrack);
        this.ownCut[i] = 1 - open;
        loud = Math.max(loud, this.audible[i]);
        could = Math.max(could, bass);
        arrives += bass * open;
        if (bass * open > Math.max(0.4, most)) { most = bass * open; this.bassFrom = i; }
      }
      // where the tracks have no bass a LOW knob takes nothing away
      target = could > 0.05 ? clamp01(1 - arrives / could) * smoothstep(0.25, 0.45, could / loud) : 0;
    } else if (bassExpected && !features.silent) {
      target = 1 - smoothstep(0.15, 0.55, features.bassPresence);
    }
    this.bassCut = approach(this.bassCut, target, dt, 0.05);
    // without knob values a long absence turns out to be a breakdown of the track, not a move by the DJ
    if (!known && !bassExpected) this.cutActive = false;

    if (!this.cutActive) {
      const away = this.bassCut > 0.62 && (known || bassExpected);
      this.cutHold = away ? this.cutHold + dt : 0;
      this.cutBeats = away && !known ? this.cutBeats + beats : 0;
      // a knob tells it at once. The sound tells it a beat late, and many records leave the bass out for a beat or two by themselves: then the
      // crowd would be surprised in the very moment the bass is back
      if (known ? this.cutHold > 0.18 : this.cutBeats > 1.5) {
        this.cutActive = true;
        this.openBeats = 0;
        // bass that ended by itself was not cut. But the crowd will still notice when the DJ lets the other record's bass in
        const byHand = !known || this.audible[this.bassFrom] * (1 - this.ownCut[this.bassFrom]) < 0.4;
        if (bassExpected && byHand) emit('bassCut', clamp01(0.5 + 0.5 * this.bassCut), this.dominant);
      }
    } else {
      this.cutBeats += beats;
      this.openBeats = this.bassCut < 0.35 ? this.openBeats + beats : 0;
      const back = this.openBeats > 0 && arrives > 0.4;
      if (back && this.cutBeats > 0.75) emit('bassReturn', clamp01(0.3 + this.cutBeats / 20), this.dominant);
      if (back || this.openBeats > 4 || this.cutBeats > 96) { this.cutActive = false; this.cutHold = 0; }
    }
  }
  get bassIsCut(): boolean { return this.cutActive; }

  private updateFilter(decks: readonly [DeckTracker, DeckTracker], dt: number, emit: Emit): void {
    const [a, b] = this.audible;
    const sum = a + b;
    const target = sum > 0.05 ? (a * decks[0].raw.cfx + b * decks[1].raw.cfx) / sum : 0;
    this.filter = approach(this.filter, target, dt, 0.06);
    for (const i of [0, 1] as const) {
      const m = this.mem[i], x = Math.abs(decks[i].raw.cfx);
      if (x < 0.1) m.sweepArmed = true;
      else if (m.sweepArmed && x > 0.32) {
        m.sweepArmed = false;
        if (this.audible[i] > 0.25) emit('filterSweep', clamp01(0.4 + x * 0.6), i);
      }
    }
  }

  /** returns 0..1 scratch amount of this deck */
  private updateDeck(i: DeckIndex, d: DeckTracker, now: number, dt: number, features: AudioFeatures, emit: Emit): number {
    const m = this.mem[i];
    const heard = this.audible[i] > 0.2;
    const title = d.raw.title ?? '';
    if (title !== m.title) {
      m.title = title;
      m.lastJump = null;
      if (d.raw.loaded && title) emit('trackLoaded', 0.5, i);
    }
    const { hands } = d;
    if (d.steady) m.lastPlaying = now;
    for (const hit of hands.takeHits()) if (heard && now - m.lastPad > PAD_PAUSE) this.pad(i, d, hit, m, now, emit);

    // jumps: hot cue, beat jump or loop
    for (const j of d.takeJumps()) {
      const last = m.lastJump, length = Math.abs(j.delta);
      const sameLength = last !== null && j.delta < 0 && Math.abs(j.delta - last.delta) < 0.12 + 0.08 * length;
      const onTime = last !== null && Math.abs((now - last.time) * d.tempo + j.delta) < 0.22 + 0.12 * length;
      if ((sameLength && onTime) || j.known) {
        const beatsLong = (length * (d.raw.bpm || 120)) / 60 / d.tempo;
        if (!m.looping && heard && beatsLong < 2.5) emit('loopRoll', clamp01(1 - beatsLong / 4), i);
        this.loop(m, now, length / d.tempo);
      } else if (heard && !m.scratching && now - m.scratchEnd > 0.5 && j.loop === 0 && !hands.placed) {
        emit('hotcue', clamp01(0.4 + length / 60), i);
      }
      m.lastJump = { time: now, delta: j.delta };
    }

    // a hand on the platter, or a loop so short that the time display only trembles?
    const mode = d.motion.mode, off = Math.abs(d.rate - d.tempo);
    m.handTime = mode === 'hand' ? m.handTime + dt : 0;
    m.reverseTime = d.rate < -0.8 && !hands.holding ? m.reverseTime + dt : 0;
    m.reversePath = d.rate < -0.3 ? m.reversePath - d.rate * dt : 0;
    m.stillTime = mode === 'stopped' ? m.stillTime + dt : 0;
    let hand = mode === 'hand';
    const trembling = mode !== 'running' || d.motion.unsure;
    if (trembling && !m.scratching && !hands.holding && !features.silent && features.repeat > REPEATS && now - m.lastPlaying < 2) {
      if (heard && !m.looping) emit('loopRoll', 0.9, i);
      this.loop(m, now, 0.2);
      m.handTime = 0;
      d.loops.hold();
    }
    // the comparison needs a moment: until then a small movement stays open
    if (hand && !m.scratching && !features.silent && d.motion.handRange < SMALL) hand = m.handTime > 0.2;
    // position and sound agree before the position alone could prove it
    if (mode === 'running' && d.motion.unsure && this.heardScratch > 0.45) hand = true;
    // the pads make the record jump about like a hand does
    if (m.looping || hands.placed) hand = false;
    // the platter itself knows best
    if (hands.holding) hand = hands.moved && hands.still < 0.15;

    if (!m.scratching && heard && hand && (hands.holding ? hands.caught : now - m.lastPlaying < RESTED)) {
      m.scratching = true;
      m.spun = false;
      if (now - m.scratchEnd > 1) emit('scratch', clamp01(0.5 + off * 0.2), i);
      d.loops.elsewhere();
    }
    if (m.scratching) {
      // the display smooths out the short strokes, the platter does not
      const back = hands.holding ? m.reversePath > PULLED : (d.rate < -1.8 && !hands.letGo) || m.reverseTime > 0.3;
      if (!m.spun && back) { m.spun = true; emit('backspin', 1, i); }
      if (hands.holding ? hands.still > HOLD : d.steady || m.stillTime > HOLD) { m.scratching = false; m.scratchEnd = now; }
    }
    if (m.looping && now > m.loopUntil) m.looping = false;
    return heard && m.scratching ? clamp01(0.45 + Math.min(off, 2) * 0.35) : 0;
  }
  /** a pad of the controller. The crowd hears what it does before the time display has moved */
  private pad(i: DeckIndex, d: DeckTracker, { mode, pad, again }: PadHit, m: DeckMemory, now: number, emit: Emit): void {
    if (mode === PadMode.fx1 || mode === PadMode.fx2 || mode === PadMode.sampler) emit('fxHit', 0.6, i);
    else if (mode === PadMode.hotCue) {
      // rekordbox keeps the cues in its database, the analysis files seldom have them. The first press on a pad may only have set its cue: then
      // the time display has to tell
      const cue = d.track?.cues.find((c) => c.hot && c.index === pad);
      if (!cue && !again) return;
      emit('hotcue', cue ? clamp01(0.4 + Math.abs(cue.t - d.position) / 60) : 0.55, i);
      d.hands.place();
    } else if (mode === PadMode.keyboard || mode === PadMode.keyShift) { emit('hotcue', 0.5, i); d.hands.place(); }
    else return;
    m.lastPad = now;
  }
  /** the loop is over when the next jump back does not come in time */
  private loop(m: DeckMemory, now: number, seconds: number): void {
    m.looping = true;
    m.loopSeconds = seconds;
    m.loopUntil = Math.max(m.loopUntil, now + seconds * 1.05 + 0.3);
  }
  isLooping(i: DeckIndex): boolean { return this.mem[i].looping; }
  /** 0 = no loop, otherwise 1/4, 1/2, 1, 2, 4 ... */
  loopBeats(i: DeckIndex, bpm: number): number {
    const m = this.mem[i];
    return m.looping ? Math.pow(2, Math.round(Math.log2(Math.max(0.2, (m.loopSeconds * (bpm || 120)) / 60)))) : 0;
  }
  isScratching(i: DeckIndex): boolean { return this.mem[i].scratching; }

  private updateMix(decks: readonly [DeckTracker, DeckTracker], known: boolean, now: number, dt: number, beats: number, emit: Emit): void {
    const [a, b] = this.audible;
    const both = known && a > 0.12 && b > 0.12;
    if (this.pendingCut !== null) { emit('cut', 0.8, this.pendingCut); this.pendingCut = null; }
    if (both) {
      this.soloTime = 0;
      this.mixBeats += beats;
      if (!this.mixing && this.mixBeats > 2) {
        this.mixing = true;
        this.mixStart = now;
        this.mixQuality = 1;
        emit('transitionStart', 0.6, this.dominant === 0 ? 1 : 0);
      }
    } else {
      this.soloTime += dt;
      if (this.soloTime > 0.35) {
        if (this.mixing) {
          this.mixing = false;
          // only a finished hand-over counts, not a deck that was teased and taken away again
          if (this.soloDeck !== null && this.dominant !== this.soloDeck && now - this.mixStart > 2) emit('transitionEnd', clamp01(this.mixQuality), this.dominant);
        }
        this.mixBeats = 0;
        if (a + b > 0.1) this.soloDeck = this.dominant;
      }
    }

    // do the two records fight each other?
    let clash = 0;
    if (known && a > 0.3 && b > 0.3 && !this.mem[0].scratching && !this.mem[1].scratching) {
      const b0 = decks[0].raw.bpm, b1 = decks[1].raw.bpm;
      if (b0 > 0 && b1 > 0) {
        const ratio = b0 / b1;
        const mismatch = Math.min(Math.abs(ratio - 1), Math.abs(ratio - 2), Math.abs(ratio - 0.5));
        if (mismatch > 0.012) clash = clamp01(mismatch / 0.04);
        else {
          const p0 = decks[0].gridBeat(), p1 = decks[1].gridBeat();
          if (p0 !== null && p1 !== null) {
            // each reading is a bit noisy, the average is not
            this.phaseError = approach(this.phaseError, wrap(p0 - p1, 1), dt, 1.5);
            if (this.mixBeats > 6 && Math.abs(this.phaseError) > 0.17) clash = clamp01((Math.abs(this.phaseError) - 0.12) / 0.2);
          }
        }
      }
    } else this.phaseError = 0;
    if (clash > 0) this.mixQuality = Math.max(0, this.mixQuality - clash * dt * 0.25);
    this.confusion = clash > 0.15 ? Math.min(1, this.confusion + (clash * dt) / 1.6) : approach(this.confusion, 0, dt, 1.2);
    if (this.confusion > 0.6 && now - this.lastClash > 8) { this.lastClash = now; emit('clash', this.confusion); }
  }
}
