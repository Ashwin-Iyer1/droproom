/**
 * Does the sound repeat itself exactly? A loop roll plays the same samples again and again, so the signal matches itself one loop length
 * earlier almost perfectly. A scratch, which looks similar in rekordbox' time display, never does.
 */
const RATE = 4000;
const SIZE = 4096;
const MASK = SIZE - 1;
/** seconds that are compared */
const WINDOW = 0.18;
const LENGTHS = [0.25, 0.5];

export class RepeatDetector {
  private readonly ring = new Float32Array(SIZE);
  private write = 0;
  private filled = 0;
  private step = 12;
  private rate = RATE;
  private sum = 0;
  private count = 0;
  private wait = 0;
  value = 0;

  configure(sampleRate: number): void {
    this.step = Math.max(1, Math.round(sampleRate / RATE));
    this.rate = sampleRate / this.step;
    this.reset();
  }
  reset(): void { this.ring.fill(0); this.write = this.filled = this.count = this.wait = 0; this.sum = 0; this.value = 0; }

  add(mono: number): void {
    this.sum += mono;
    if (++this.count < this.step) return;
    this.ring[this.write] = this.sum / this.step;
    this.write = (this.write + 1) & MASK;
    if (this.filled < SIZE) this.filled++;
    this.sum = 0;
    this.count = 0;
  }

  /** once per hop */
  update(dt: number, beatSeconds: number, silent: boolean): void {
    this.wait -= dt;
    if (this.wait > 0) return;
    this.wait = 0.032;
    let best = 0;
    if (!silent) for (const beats of LENGTHS) best = Math.max(best, this.match(beats * beatSeconds));
    this.value = best;
  }

  /** correlation (0..1) of the last moments with the moments `lag` seconds before */
  private match(lag: number): number {
    const n = Math.round(WINDOW * this.rate), shift = Math.round(lag * this.rate), ring = this.ring;
    if (n + shift + 3 > this.filled) return 0;
    const end = this.write - 1 + SIZE;
    let best = 0;
    for (let fine = -2; fine <= 2; fine++) {
      let ab = 0, aa = 1e-9, bb = 1e-9;
      for (let i = 0; i < n; i++) {
        const a = ring[(end - i) & MASK], b = ring[(end - i - shift - fine) & MASK];
        ab += a * b; aa += a * a; bb += b * b;
      }
      best = Math.max(best, ab / Math.sqrt(aa * bb));
    }
    return best;
  }
}
