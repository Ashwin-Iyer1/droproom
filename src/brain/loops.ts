/**
 * LOOPS: the same beats again and again. The crowd dances on, but the story of the track stands still: nobody gets closer to the drop.
 *
 * A jump back by 1/4, 1/2, 1, 2, ... 16 beats is a loop or a beat jump. Either way the record comes to the same place once more, so the story
 * waits there until the record is past it. (32 beats are a whole phrase: its story is told again.)
 * A loop that is saved in the track or started with a button of the controller is known before its first jump back.
 */

/** the longest jump back that keeps the story waiting, beats */
const LONGEST = 16;
/** the story waits this much before the end of the loop: what begins there has not been played yet */
const BEFORE = 0.02;
/** the wrap of a loop shorter than this is noticed later, seconds */
const SHORT = 0.45;
/** so close to the end of the loop nobody knows yet whether the record jumps back or goes on, beats */
const CLOSE = 0.05;

export class LoopWatch {
  /** beats the loops have added while the story waits: the bars go on counting */
  extra = 0;
  /** changes whenever the record goes to another place, where the story has to be picked up again */
  place = 0;
  /** beats of the loop */
  length = 0;
  /** a loop is running although it has not jumped back yet */
  expected = false;
  /** the DJ has ended the loop, but the record may just have jumped back for the last time */
  private ending = false;

  /** the story does not get past this beat, null = no loop */
  private end: number | null = null;
  /** how far the story has come */
  private told = 0;

  get waiting(): boolean { return this.end !== null; }

  /** where the story is while the record is at `beat` */
  tell(beat: number): number {
    this.told = this.end === null ? beat : Math.max(this.told, Math.min(beat, this.end));
    return this.told;
  }

  /**
   * The record has jumped.
   * @param from    the beat on which that was noticed
   * @param length  beats of the loop that fits, 0 = another kind of jump
   * @param late    beats the record may have gone on before anybody noticed
   */
  jumped(from: number, length: number, late: number): void {
    if (length === 0 || length > LONGEST) { this.elsewhere(); return; }
    if (this.ending) { this.leave(); return; }
    // most loops end on a beat
    const beat = Math.floor(from + 0.15);
    this.end = Math.max(this.end ?? -Infinity, beat > from - late ? beat - BEFORE : from - late);
    this.told = this.end;
    this.length = length;
    this.extra += length;
    this.expected = false;
  }

  /** a loop of `length` beats that will end on beat `end` begins, or takes the place of another one */
  expect(end: number, length: number, beat: number): void {
    if (end <= beat || length > LONGEST) return;
    this.end = end - BEFORE;
    this.told = beat;
    this.length = length;
    this.expected = true;
    this.ending = false;
  }

  /** the DJ ends the loop while the record is at `beat`, null = unknown */
  exit(beat: number | null): void {
    if (this.end !== null && beat !== null && beat < this.end - CLOSE) this.leave(); else this.ending = this.end !== null;
  }

  /** the record trembles in a loop too short for the time display: the story waits where it is */
  hold(): void { this.end ??= this.told; }

  /**
   * The time display says `beat`. Is the record out of the loop?
   * @param late  seconds after which a jump back would have been noticed
   * @param rate  beats per second
   */
  follow(beat: number, late: number, rate: number): void {
    if (this.end === null) return;
    const patience = this.length > 0 && this.length < SHORT * rate ? Math.max(late, 0.32) : late;
    if (beat > this.end + BEFORE + patience * rate) this.leave();
  }

  /** the loop is over, the story goes on from here */
  leave(): void { this.end = null; this.extra = this.length = 0; this.expected = this.ending = false; }
  /** the record is somewhere else now */
  elsewhere(): void { this.leave(); this.place++; }
}
