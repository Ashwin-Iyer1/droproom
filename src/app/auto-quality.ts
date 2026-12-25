/**
 * AUTOMATIC QUALITY: one rule for every computer, so that nobody has to know about Settings > Quality.
 *
 * Behind the loading screen the app draws the club in two sizes and waits for the graphics chip. That gives the price of a picture: a fixed part,
 * which is mostly people, and a part for every million pixels. A computer that can draw everything in time draws everything. On the others pixels
 * go first (a Retina screen has plenty), then smooth edges, then people. The name of the system or of the graphics card is never asked.
 *
 * At the entrance it looks a second time, because another program may have kept the computer busy at the start. During a set nothing gets better again, and
 * it gets worse only when the chip stays behind for seconds: a laptop got warm, or another program needs it.
 */
import type { QualitySettings } from '../core/types';

/** milliseconds for one picture = fixed + perMegapixel * million pixels */
export interface Price { fixed: number; perMegapixel: number }
/** what this computer can draw. How many pixels follows from the price, for every size of the window */
export interface Tuned { preset: QualitySettings['preset']; msaa: QualitySettings['msaa']; price: Price }

/** what is given up, in this order. `least` = go on to the next one when fewer pixels than this fit, counted per point of the window */
const STEPS: ReadonlyArray<Omit<Tuned, 'price'> & { least: number }> = [
  { preset: 'high', msaa: 4, least: 1 },
  { preset: 'high', msaa: 2, least: 1 },
  { preset: 'medium', msaa: 2, least: 0.75 },
  { preset: 'low', msaa: 0, least: 0 },
];
/** only the club at rest can be measured before the doors open. A drop costs about this much more */
const DROP = 1.15;
/** milliseconds. A computer that draws a drop in this time keeps everything */
const ENOUGH = 15;
/** the others plan with this part of the time between two pictures. The rest is for rekordbox, and for a laptop that gets warm */
const SHARE = 0.87;
/** a window with more points than full HD has pixels to give away, too */
const FULL_HD = (1920 * 1080) / 1e6;
/** pixels per point, in each direction. Fewer than this look like fog */
const FOG = 0.6;

const cost = (p: Price, megapixels: number): number => p.fixed + p.perMegapixel * megapixels;

/**
 * Real pixels per point of the window.
 * `density` = what the screen has, `beat` = milliseconds between two pictures on this screen (see Rhythm)
 */
export function pixelsPerPoint({ price }: Tuned, width: number, height: number, density: number, beat: number): number {
  const points = (width * height) / 1e6;
  if (cost(price, points * density * density) * DROP <= ENOUGH) return density;
  const fits = (beat * SHARE / DROP - price.fixed) / price.perMegapixel;
  return Math.min(density, Math.sqrt(Math.max(fits, FOG * FOG * Math.min(points, FULL_HD)) / points));
}

/** nothing had to be given up */
export const drawsEverything = (t: Tuned, pixelRatio: number, density: number): boolean => t.preset === STEPS[0].preset && t.msaa === STEPS[0].msaa && pixelRatio >= density;

/**
 * Finds out what this computer can draw. `time` draws the club with these settings and this part of the screen's pixels, and tells the milliseconds per picture.
 * People and edges are chosen for the whole screen (`width` x `height` points): going to full screen during a set must not send anybody home.
 */
export async function tune(time: (step: Omit<Tuned, 'price'>, part: number) => Promise<number>, width: number, height: number, density: number, beat: number): Promise<Tuned> {
  const points = (width * height) / 1e6, all = points * density * density, lowest = STEPS.length - 1;
  for (let i = 0; ; i++) {
    let few = await time(STEPS[i], 0.25);
    // hopeless: the steps between would only make the loading longer
    if (i < lowest && few > 4 * beat) few = await time(STEPS[i = lowest], 0.25);
    const { least, ...step } = STEPS[i];
    const perMegapixel = Math.max(0.01, (await time(step, 1) - few) / (all * 0.75));
    const tuned: Tuned = { ...step, price: { fixed: Math.max(0, few - perMegapixel * all * 0.25), perMegapixel } };
    const ratio = pixelsPerPoint(tuned, width, height, density, beat);
    if (i === lowest || ratio >= density || ratio * ratio * points >= least * least * Math.min(points, FULL_HD)) return tuned;
  }
}

/** the same computer, measured twice. It cannot be faster than it is, but something else may have kept it busy: the better result is the right one */
export function better(a: Tuned, b: Tuned): Tuned {
  const step = (t: Tuned): number => STEPS.findIndex((s) => s.preset === t.preset && s.msaa === t.msaa);
  return (step(a) - step(b) || cost(a.price, FULL_HD) - cost(b.price, FULL_HD)) < 0 ? a : b;
}

/** the chip needs `ms` for a picture of so many pixels, and that is longer than expected: the same rule with a new price. Nobody leaves the room for it */
export function slower(t: Tuned, ms: number, megapixels: number): Tuned {
  const factor = Math.max(1.1, ms / (cost(t.price, megapixels) * DROP));
  return { ...t, price: { fixed: t.price.fixed * factor, perMegapixel: t.price.perMegapixel * factor } };
}

/**
 * A fast screen shows 120 pictures a second. A computer that can draw 80 of them looks restless there: some stay for one refresh of the screen, some
 * for two. Every second refresh is even, needs less power and leaves time for more pixels.
 */
export class Rhythm {
  /** milliseconds between two refreshes of the screen */
  refresh = 1000 / 60;
  private readonly gaps = new Float64Array(48);
  private n = 0;
  private last = 0;
  private passed = 0;

  /** refreshes per picture that come closest to 60 pictures a second. 54 are still fine, 50 are not */
  get every(): number {
    const hz = 1000 / this.refresh, n = Math.max(1, Math.round(hz / 60));
    return n > 1 && hz / n < 54 ? n - 1 : n;
  }
  /** milliseconds between two pictures. A screen with 75 to 100 refreshes gets as many as it can, but that is no reason to send people home */
  get beat(): number { return Math.min(17, Math.max(13, this.every * this.refresh)); }

  /** call it for every refresh. Is it time for the next picture? */
  due(at: number, even: boolean): boolean {
    const gap = at - this.last;
    this.last = at;
    if (gap > 1 && gap < 100) this.gaps[this.n++] = gap;
    if (this.n === this.gaps.length) this.look();
    // refreshes are counted, because their times tremble by several milliseconds on a busy Mac. A long gap means that some were missed
    this.passed += Math.max(1, Math.round(gap / this.refresh));
    if (even && this.passed < this.every) return false;
    this.passed = 0;
    return true;
  }

  /** The window can move to another screen at any time. Small differences are only noise, and every change moves the number of pixels */
  look(): void {
    const { gaps, n } = this;
    this.n = 0;
    if (n < 12) return;
    const list = gaps.subarray(0, n).sort(), middle = list[n >> 1];
    if (Math.abs(middle / this.refresh - 1) < 0.2) return;
    // late pictures make long gaps, too, but then there are short ones among them
    if (middle > this.refresh && list[n >> 3] < this.refresh * 1.2) return;
    let sum = 0, count = 0;
    for (const g of list) if (g > middle * 0.65 && g < middle * 1.35) { sum += g; count++; }
    this.refresh = sum / count;
  }
}

/** Notices when the graphics chip stays behind. Three times two seconds in a row, then it is not a short hiccup any more */
export class SlowWatch {
  private last = 0;
  private time = 0;
  private pictures = 0;
  private late = 0;
  private slow = 0;
  private quietUntil = 0;

  /**
   * Once per picture, all in milliseconds. `busy` = the chip was still drawing the last picture when this one began, `script` = what the page itself
   * needed for it: when that is the reason, fewer pixels do not help. The same goes for a slow screen, where the chip has nothing to do.
   * Returns the milliseconds per picture when it is time to do something, else 0.
   */
  read(at: number, busy: boolean, script: number): number {
    const gap = at - this.last;
    this.last = at;
    // the window was hidden, or the computer asleep
    if (gap > 250) { this.time = this.pictures = this.late = this.slow = 0; return 0; }
    this.time += gap;
    this.pictures++;
    if (busy && script < gap * 0.6) this.late++;
    if (this.time < 2000) return 0;
    const ms = this.time / this.pictures, behind = ms > 19 && this.late > this.pictures * 0.7;
    this.time = this.pictures = this.late = 0;
    this.slow = behind ? this.slow + 1 : 0;
    if (this.slow < 3 || at < this.quietUntil) return 0;
    this.slow = 0;
    this.quietUntil = at + 60_000;
    return ms;
  }
}
