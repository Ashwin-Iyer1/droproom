/**
 * SOUND DELAY: how much later than rekordbox' time display does the sound arrive?
 *
 * PC MASTER OUT plays about a tenth of a second behind the decks. Without correcting that, the lights would hit before every kick and
 * the drop would come before the bass. The delay belongs to the computer and its sound settings, not to the track, so it is measured
 * all night: every kick that is heard is held against the waveform of the track. The shift at which kicks and waveform agree is the delay.
 * On a Mac the app hears the sound before any loudspeaker has played it, and even before rekordbox has drawn the time: there it is negative.
 */
import { riseAt, type Waveform } from './waveform';

const FROM = -0.06;
const STEP = 0.005;
/** a range of 0.36 s. Half a beat more or less would look right as well, so it must stay below one beat */
const SHIFTS = 73;
/** older kicks count less and less: about the last 60 matter */
const KEEP = 0.985;
const DECIDE_EVERY = 12;
const ENOUGH = 18;
/** a different delay must be found this many times in a row before the show believes it */
const SURE = 3;

export class SoundDelay {
  seconds = 0;
  /** found in the sound, not just assumed */
  measured = false;

  /** the smallest delay that is looked for */
  private from = FROM;
  private readonly score = new Float64Array(SHIFTS);
  private readonly here = new Float64Array(SHIFTS);
  private count = 0;
  private waiting = 0;
  private candidate = 0;
  private agreed = 0;

  /** another sound source: begin with what is known about it */
  start(seconds: number, from = FROM): void {
    this.seconds = seconds;
    this.from = from;
    this.measured = false;
    this.score.fill(0);
    this.count = this.waiting = this.agreed = 0;
  }

  /** a kick was heard while the display said `position` (seconds in the track). `tempo` = track seconds per second */
  hear(waveform: Waveform, position: number, tempo: number): void {
    let mean = 0;
    for (let i = 0; i < SHIFTS; i++) mean += this.here[i] = riseAt(waveform, position - (this.from + i * STEP) * tempo);
    mean /= SHIFTS;
    for (let i = 0; i < SHIFTS; i++) this.score[i] = this.score[i] * KEEP + this.here[i] - mean;
    this.count = this.count * KEEP + 1;
    if (++this.waiting < DECIDE_EVERY || this.count < ENOUGH) return;
    this.waiting = 0;
    this.decide();
  }

  private decide(): void {
    const s = this.score;
    let best = 0, second = 0;
    for (let i = 1; i < SHIFTS; i++) if (s[i] > s[best]) best = i;
    for (let i = 0; i < SHIFTS; i++) if (Math.abs(i - best) > 8) second = Math.max(second, s[i]);
    if (best === 0 || best === SHIFTS - 1 || s[best] < 0.04 * this.count || s[best] < 1.2 * second) { this.agreed = 0; return; }
    // the top lies between two steps
    const a = s[best - 1], c = s[best + 1], bend = a - 2 * s[best] + c;
    const found = this.from + STEP * (best + (bend < 0 ? (0.5 * (a - c)) / bend : 0));
    if (Math.abs(found - this.seconds) < 0.025) {
      this.seconds += (found - this.seconds) * 0.3;
      this.measured = true;
      this.agreed = 0;
      return;
    }
    this.agreed = Math.abs(found - this.candidate) < 0.02 ? this.agreed + 1 : 1;
    this.candidate = found;
    if (this.agreed < SURE) return;
    this.seconds = found;
    this.measured = true;
    this.agreed = 0;
  }
}
