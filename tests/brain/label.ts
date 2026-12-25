/**
 * rekordbox' time label as the bridge sees it: steps of 0.1 s, redrawn about 30 times per second but sometimes a quarter of a second late,
 * read about 25 times per second, and now and then the reading itself is late as well.
 */
export interface LabelReading { label: number; time: number }

export function random(seed: number): () => number {
  let s = seed >>> 0;
  return () => { s = (s + 0x6d2b79f5) >>> 0; let t = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

export interface LabelOptions {
  /** share of redraws that hang, and how long they hang at most */
  drawStalls: number; drawStallMax: number;
  /** share of readings that are late, and how late at most */
  readStalls: number; readStallMax: number;
  /** seconds between two redraws and between two readings, if they differ from a PC's */
  drawEvery?: number; readEvery?: number;
}
export const NORMAL_PC: LabelOptions = { drawStalls: 0.01, drawStallMax: 0.12, readStalls: 0.02, readStallMax: 0.08 };
/** a PC that is rendering a club next to rekordbox */
export const BUSY_PC: LabelOptions = { drawStalls: 0.03, drawStallMax: 0.2, readStalls: 0.05, readStallMax: 0.16 };
/** rekordbox on a Mac draws the time only ten times a second, but it can be read as often as one likes */
export const MAC: LabelOptions = { ...NORMAL_PC, drawEvery: 0.1003, readEvery: 0.0176 };

export class PretendLabel {
  private shown = -1;
  private nextDraw = 0;
  private nextRead = 0;
  private readonly rnd: () => number;
  constructor(seed = 1, private readonly o: LabelOptions = NORMAL_PC) { this.rnd = random(seed); this.nextDraw = this.rnd() * 0.03; this.nextRead = this.rnd() * 0.04; }

  /** call it often (every few milliseconds) with the true position. Returns a reading when the bridge made one */
  step(now: number, position: number): LabelReading | null {
    if (now >= this.nextDraw || this.shown < 0) {
      this.shown = Math.floor(Math.max(0, position) * 10 + 1e-7) / 10;
      this.nextDraw = now + (this.rnd() < this.o.drawStalls ? 0.04 + this.rnd() * this.o.drawStallMax : this.o.drawEvery ?? 1 / 30);
    }
    if (now < this.nextRead) return null;
    this.nextRead = now + (this.o.readEvery ?? 0.04) + this.rnd() * 0.006 + (this.rnd() < this.o.readStalls ? this.rnd() * this.o.readStallMax : 0);
    return { label: this.shown, time: now };
  }
}
