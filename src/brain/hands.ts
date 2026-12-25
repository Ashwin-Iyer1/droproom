/**
 * HANDS: what the FLX4 itself tells about a deck that rekordbox plays: a hand on the platter, and the pads. Only a Mac lets two programs listen
 * to one controller. The time display of rekordbox shows short movements of the record late or not at all, the platter tells them at once.
 */
import { approach, clamp } from './util';

/** messages of the platter for one turn, and turns of a record in a second */
const TICKS_PER_TURN = 720, TURNS_PER_SECOND = 33.333 / 60;
/** the platter has to move this far before it counts: a hand never lies completely still */
const CLEAR = 6;
/** a hand that was not seen moving for so long has gone, and the FLX4 with it, seconds */
const GONE = 20;

/** rekordbox's pad modes, in the order of their notes */
export const enum PadMode { hotCue, fx1, beatJump, sampler, keyboard, fx2, beatLoop, keyShift }
export interface PadHit { mode: PadMode; pad: number }

export class Hands {
  /** speed of the record under the hand, 1 = as if the motor turned it, negative = backwards */
  speed = 0;
  /** seconds since the hand last moved the record */
  still = Infinity;
  /** the record was playing when the hand came */
  caught = false;
  /** the hand has moved the record */
  moved = false;

  private touching = false;
  /** the platter holds the record (VINYL), otherwise it only bends the tempo */
  private vinyl = true;
  private ticks = 0;
  private path = 0;
  private readonly hits: PadHit[] = [];
  /** seconds since a button has moved the record, and since the hand has left it */
  private sinceButton = Infinity;
  private sinceHand = Infinity;

  /** a hand holds the record */
  get holding(): boolean { return this.touching && this.vinyl; }
  /** it has just let go: the time display still shows what the hand did */
  get letGo(): boolean { return this.sinceHand < 0.5; }
  /** a button of the controller has just moved the record: nothing that the time display shows now is news */
  get placed(): boolean { return this.sinceButton < 0.7; }

  touch(down: boolean, playing: boolean): void {
    if (this.holding && this.moved && !down) this.sinceHand = 0;
    this.touching = down;
    this.caught = down && playing;
    this.moved = false;
    this.speed = down && playing ? 1 : 0;
    this.path = this.ticks = 0;
    this.still = down ? 0 : Infinity;
  }
  /** the platter has been turned. `vinyl` = by its top, with VINYL on */
  turn(ticks: number, vinyl: boolean): void {
    this.vinyl = vinyl;
    if (!this.touching || !vinyl || ticks === 0) return;
    this.ticks += ticks;
    this.path += Math.abs(ticks);
    this.still = 0;
    if (this.path >= CLEAR) this.moved = true;
  }
  pad(mode: PadMode, pad: number): void { this.hits.push({ mode, pad }); }
  /** a button that sends the record to another place, or keeps it there */
  place(): void { this.sinceButton = 0; }
  takeHits(): readonly PadHit[] { return this.hits.length === 0 ? NONE : this.hits.splice(0); }

  update(dt: number): void {
    this.sinceButton += dt;
    this.sinceHand += dt;
    if (!this.touching) return;
    this.speed = approach(this.speed, clamp(this.ticks / TICKS_PER_TURN / TURNS_PER_SECOND / Math.max(dt, 1 / 240), -8, 8), dt, 0.02);
    this.ticks = 0;
    this.still += dt;
    if (this.still > GONE) this.touching = false;
  }
  forget(): void { this.touching = false; this.hits.length = 0; this.sinceButton = this.sinceHand = this.still = Infinity; }
}

const NONE: readonly PadHit[] = [];
