/**
 * Zero-allocation RBJ Biquad and 4th-order Butterworth cascade filters
 * for sharp, low-latency time-domain band separation.
 */
export class Biquad {
  private b0 = 1;
  private b1 = 0;
  private b2 = 0;
  private a1 = 0;
  private a2 = 0;
  private z1 = 0;
  private z2 = 0;

  reset(): void {
    this.z1 = 0;
    this.z2 = 0;
  }

  setLowpass(sampleRate: number, freqHz: number, q: number): void {
    const fc = Math.min(Math.max(freqHz, 10), sampleRate * 0.46);
    const w0 = (2 * Math.PI * fc) / sampleRate;
    const cosW0 = Math.cos(w0);
    const alpha = Math.sin(w0) / (2 * q);
    const a0Inv = 1 / (1 + alpha);
    const b0 = ((1 - cosW0) * 0.5) * a0Inv;
    this.b0 = b0;
    this.b1 = (1 - cosW0) * a0Inv;
    this.b2 = b0;
    this.a1 = (-2 * cosW0) * a0Inv;
    this.a2 = (1 - alpha) * a0Inv;
  }

  setHighpass(sampleRate: number, freqHz: number, q: number): void {
    const fc = Math.min(Math.max(freqHz, 10), sampleRate * 0.46);
    const w0 = (2 * Math.PI * fc) / sampleRate;
    const cosW0 = Math.cos(w0);
    const alpha = Math.sin(w0) / (2 * q);
    const a0Inv = 1 / (1 + alpha);
    const b0 = ((1 + cosW0) * 0.5) * a0Inv;
    this.b0 = b0;
    this.b1 = -(1 + cosW0) * a0Inv;
    this.b2 = b0;
    this.a1 = (-2 * cosW0) * a0Inv;
    this.a2 = (1 - alpha) * a0Inv;
  }

  setBandpass(sampleRate: number, freqHz: number, q: number): void {
    const fc = Math.min(Math.max(freqHz, 10), sampleRate * 0.46);
    const w0 = (2 * Math.PI * fc) / sampleRate;
    const cosW0 = Math.cos(w0);
    const alpha = Math.sin(w0) / (2 * q);
    const a0Inv = 1 / (1 + alpha);
    this.b0 = alpha * a0Inv;
    this.b1 = 0;
    this.b2 = -alpha * a0Inv;
    this.a1 = (-2 * cosW0) * a0Inv;
    this.a2 = (1 - alpha) * a0Inv;
  }

  /** Transposed Direct Form II for numerical stability at low frequencies. */
  process(x: number): number {
    const y = this.b0 * x + this.z1;
    this.z1 = this.b1 * x - this.a1 * y + this.z2;
    this.z2 = this.b2 * x - this.a2 * y;
    return y;
  }
}

// 4th-order Butterworth Q values: 1 / (2 * cos(pi/8)) and 1 / (2 * cos(3*pi/8))
const BW4_Q1 = 0.541196100146197;
const BW4_Q2 = 1.3065629648763766;

/**
 * 24 dB/oct Butterworth lowpass, highpass, or cascaded bandpass (HPF2 + LPF2 or HPF4 + LPF4).
 */
export class BandFilter {
  private readonly s1 = new Biquad();
  private readonly s2 = new Biquad();
  private readonly s3 = new Biquad();
  private readonly s4 = new Biquad();
  private stages = 2;

  reset(): void {
    this.s1.reset();
    this.s2.reset();
    this.s3.reset();
    this.s4.reset();
  }

  configureLowpass4(sampleRate: number, cutoffHz: number): void {
    this.s1.setLowpass(sampleRate, cutoffHz, BW4_Q1);
    this.s2.setLowpass(sampleRate, cutoffHz, BW4_Q2);
    this.stages = 2;
  }

  configureHighpass4(sampleRate: number, cutoffHz: number): void {
    this.s1.setHighpass(sampleRate, cutoffHz, BW4_Q1);
    this.s2.setHighpass(sampleRate, cutoffHz, BW4_Q2);
    this.stages = 2;
  }

  /** Steep bandpass: 2nd-order HPF + 4th-order LPF (strong rejection of higher-band bleed, e.g. vocals into kick). */
  configureBandpassSteepTop(sampleRate: number, lowHz: number, highHz: number): void {
    this.s1.setHighpass(sampleRate, lowHz, 0.70710678);
    this.s2.setLowpass(sampleRate, highHz, BW4_Q1);
    this.s3.setLowpass(sampleRate, highHz, BW4_Q2);
    this.stages = 3;
  }

  /** Symmetric 24 dB/oct bandpass: 4th-order HPF + 4th-order LPF. */
  configureBandpass4(sampleRate: number, lowHz: number, highHz: number): void {
    this.s1.setHighpass(sampleRate, lowHz, BW4_Q1);
    this.s2.setHighpass(sampleRate, lowHz, BW4_Q2);
    this.s3.setLowpass(sampleRate, highHz, BW4_Q1);
    this.s4.setLowpass(sampleRate, highHz, BW4_Q2);
    this.stages = 4;
  }

  process(x: number): number {
    let y = this.s2.process(this.s1.process(x));
    if (this.stages >= 3) y = this.s3.process(y);
    if (this.stages >= 4) y = this.s4.process(y);
    return y;
  }
}
