/**
 * MUSICAL CLOCK: one smooth, ever-growing beat counter for the whole show.
 *
 * Sources, best first: the audio engine (tight phase from real kicks), rekordbox's beat grid (knows bar and phrase, but is only
 * accurate to about +-50 ms), and free running at the last tempo. The counter never moves backwards. Whole-beat corrections (wrong bar
 * position, new phrase) are made as forward jumps of whole beats, and only when they are due, so animations do not flicker.
 */
import type { AudioFeatures } from '../core/audio-types';
import type { DeckTracker } from './deck-tracker';
import { approach, mod, wrap } from './util';

export class ShowClock {
  bpm = 0;
  beat = 0;
  confidence = 0;
  /** beats since the current phrase began */
  phraseBeat = 0;
  /** all the beats that were skipped so far */
  jumped = 0;
  private barDoubt = 0;
  private phraseStart: number | null = null;
  private skipped = 0;

  /** the music that was heard belongs to another evening */
  forget(): void { this.bpm = this.confidence = 0; }

  /** whole beats the counter was moved forward by since the last call. They were not played, so they are not beats of the music */
  takeSkipped(): number { const n = this.skipped; this.skipped = 0; return n; }
  private skip(beats: number): void { this.beat += beats; this.skipped += beats; this.jumped += beats; }

  /** `deck` = the deck the crowd hears, or null */
  update(features: AudioFeatures, deck: DeckTracker | null, dt: number): void {
    const audioOk = features.beatConfidence > 0.35 && features.bpm > 0;
    const steady = deck !== null && deck.steady;
    const bar = steady ? deck.barBeat() : null;
    const deckBpm = deck?.raw.bpm ?? 0;

    let bpm = this.bpm;
    if (steady && deckBpm > 0) bpm = deckBpm;
    else if (audioOk) bpm = features.bpm;
    if (this.bpm === 0 || Math.abs(bpm - this.bpm) > 4) this.bpm = bpm;
    else this.bpm = approach(this.bpm, bpm, dt, 0.25);

    this.beat += (dt * this.bpm) / 60;
    // the grid of a running deck is right to about a tenth of a beat: an engine that disagrees by more has taken the off-beat for the beat
    const offBeat = audioOk && bar !== null && Math.abs(wrap(features.beat - bar, 1)) > 0.2;
    const target = audioOk && !offBeat ? features.beat : bar;
    if (target !== null && this.bpm > 0) {
      // sub-beat phase: glide
      const error = wrap(target - this.beat, 1);
      this.beat += error * (1 - Math.exp(-dt * (Math.abs(error) > 0.2 ? 14 : 7)));
    }

    // which beat of the bar? the grid knows best, the audio engine guesses
    const barSource = bar ?? (audioOk && features.downbeatConfidence > 0.4 ? features.beat : null);
    if (barSource !== null) {
      const off = Math.round(mod(barSource - this.beat, 4)) % 4;
      this.barDoubt = off !== 0 ? this.barDoubt + dt : 0;
      if (this.barDoubt > 0.7) { this.skip(off); this.barDoubt = 0; }
    }
    this.confidence = approach(this.confidence, audioOk ? features.beatConfidence : bar !== null ? 0.8 : 0, dt, 0.3);
  }

  /**
   * Line the counter up with the phrase of the audible track, so that beat % 32 === 0 is a phrase start.
   * `sinceStart` = beats since the phrase began. Returns true when a new phrase starts.
   */
  alignPhrase(phraseStart: number, sinceStart: number, force = false): boolean {
    const isNew = phraseStart !== this.phraseStart;
    if (isNew || force) {
      this.phraseStart = phraseStart;
      const off = Math.round(mod(sinceStart - this.beat, 32)) % 32;
      if (off !== 0) this.skip(off);
    }
    return isNew;
  }

  /** a drop without track data: make this very moment beat 0 of a phrase */
  restartPhrase(): void {
    this.phraseStart = null;
    this.skip(mod(-Math.round(this.beat), 32));
  }
}
