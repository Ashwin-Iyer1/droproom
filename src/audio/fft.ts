/**
 * Zero-allocation iterative Radix-2 Real FFT for real-time audio analysis.
 * Preallocates all trig tables, bit-reversal indices, window and scratch buffers.
 */
export class RealFFT {
  readonly size: number;
  readonly bins: number;

  private readonly bitRev: Int32Array;
  private readonly cosTable: Float32Array;
  private readonly sinTable: Float32Array;
  private readonly window: Float32Array;
  private readonly re: Float32Array;
  private readonly im: Float32Array;
  private readonly invNorm: number;

  constructor(size: number) {
    if ((size & (size - 1)) !== 0 || size < 16) {
      throw new Error(`FFT size must be a power of 2 >= 16, got ${size}`);
    }
    this.size = size;
    this.bins = (size >> 1) + 1;
    this.bitRev = new Int32Array(size);
    this.cosTable = new Float32Array(size >> 1);
    this.sinTable = new Float32Array(size >> 1);
    this.window = new Float32Array(size);
    this.re = new Float32Array(size);
    this.im = new Float32Array(size);

    const bits = Math.round(Math.log2(size));
    for (let i = 0; i < size; i++) {
      let x = i;
      let rev = 0;
      for (let b = 0; b < bits; b++) {
        rev = (rev << 1) | (x & 1);
        x >>= 1;
      }
      this.bitRev[i] = rev;
    }

    const half = size >> 1;
    for (let i = 0; i < half; i++) {
      const angle = (-2 * Math.PI * i) / size;
      this.cosTable[i] = Math.cos(angle);
      this.sinTable[i] = Math.sin(angle);
    }

    // Periodic Hann window (sum = size / 2)
    let winSum = 0;
    for (let i = 0; i < size; i++) {
      const w = 0.5 * (1 - Math.cos((2 * Math.PI * i) / size));
      this.window[i] = w;
      winSum += w;
    }
    // Scale so a unit-amplitude sine wave yields magnitude ~1.0 at its bin
    this.invNorm = 2 / winSum;
  }

  /**
   * Compute windowed magnitude spectrum from a ring buffer starting at `ringOffset`.
   * Writes `size / 2 + 1` magnitudes into `magOut`. Zero allocations.
   */
  magnitudeFromRing(ring: Float32Array, ringMask: number, ringStart: number, magOut: Float32Array): void {
    const n = this.size;
    const bitRev = this.bitRev;
    const win = this.window;
    const re = this.re;
    const im = this.im;

    for (let i = 0; i < n; i++) {
      const j = bitRev[i];
      re[j] = ring[(ringStart + i) & ringMask] * win[i];
      im[j] = 0;
    }

    this.transformInPlace();

    const bins = this.bins;
    const invNorm = this.invNorm;
    for (let k = 0; k < bins; k++) {
      const r = re[k];
      const m = im[k];
      magOut[k] = Math.sqrt(r * r + m * m) * invNorm;
    }
    magOut[0] *= 0.5;
    magOut[bins - 1] *= 0.5;
  }

  /**
   * Compute windowed power spectrum from a ring buffer starting at `ringStart`.
   * Writes `size / 2 + 1` power values (mag^2) into `powOut`. Zero allocations.
   */
  powerFromRing(ring: Float32Array, ringMask: number, ringStart: number, powOut: Float32Array): void {
    const n = this.size;
    const bitRev = this.bitRev;
    const win = this.window;
    const re = this.re;
    const im = this.im;

    for (let i = 0; i < n; i++) {
      const j = bitRev[i];
      re[j] = ring[(ringStart + i) & ringMask] * win[i];
      im[j] = 0;
    }

    this.transformInPlace();

    const bins = this.bins;
    const invNorm2 = this.invNorm * this.invNorm;
    for (let k = 0; k < bins; k++) {
      const r = re[k];
      const m = im[k];
      powOut[k] = (r * r + m * m) * invNorm2;
    }
    powOut[0] *= 0.25;
    powOut[bins - 1] *= 0.25;
  }

  private transformInPlace(): void {
    const n = this.size;
    const re = this.re;
    const im = this.im;
    const cosTable = this.cosTable;
    const sinTable = this.sinTable;

    for (let len = 2; len <= n; len <<= 1) {
      const half = len >> 1;
      const step = n / len;
      for (let i = 0; i < n; i += len) {
        let twIdx = 0;
        for (let j = 0; j < half; j++) {
          const uIdx = i + j;
          const vIdx = uIdx + half;
          const wr = cosTable[twIdx];
          const wi = sinTable[twIdx];
          twIdx += step;

          const vr = re[vIdx];
          const vi = im[vIdx];
          const tr = vr * wr - vi * wi;
          const ti = vr * wi + vi * wr;

          re[vIdx] = re[uIdx] - tr;
          im[vIdx] = im[uIdx] - ti;
          re[uIdx] += tr;
          im[uIdx] += ti;
        }
      }
    }
  }
}
