import type { AudioEngine, AudioFeatures, AudioOnset, ClockHint } from '../core/audio-types';
import { BandFilter, Biquad } from './biquad';
import { MusicalClock } from './clock';
import { RealFFT } from './fft';
import { RepeatDetector } from './repeat';

const RING_SIZE = 4096;
const RING_MASK = RING_SIZE - 1;
const SPECTRUM_BANDS = 64;
const ODF_HIST_LEN = 112; // ~0.45 s adaptive mean window
const SNARE_RING_LEN = 32;
const CENTROID_HIST_LEN = 2048; // ~8 s brightness/energy history for multi-scale riser slope

// Drum envelope decay time constants (decay to ~5% in ~200 / ~160 / ~80 ms)
const KICK_TAU = 0.068;
const SNARE_TAU = 0.054;
const HAT_TAU = 0.027;

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function nearestPow2(v: number): number {
  let p = 64;
  while (p < v && p < 1024) p <<= 1;
  return p;
}

function toDb(rms: number): number {
  return 20 * Math.log10(rms > 1e-6 ? rms : 1e-6);
}

/**
 * Pure, DOM-free real-time audio DSP engine.
 * Runs identically inside a Web Worker, vitest, or Node CLI scripts.
 * Zero per-hop allocations; all buffers are preallocated.
 */
export class DspCore implements AudioEngine {
  private sampleRate = 48000;
  private hopSize = 256;
  private hopSec = 256 / 48000;
  private shortFft = new RealFFT(512);
  private longFft = new RealFFT(2048);

  // Sample ring buffer (mono mix)
  private readonly monoRing = new Float32Array(RING_SIZE);
  private ringWrite = 0;
  private hopAccum = 0;
  private hopIndex = 0;

  // Time-domain filter bank (separate sub weight and transient punch)
  private readonly subFilter = new BandFilter(); // 30 - 96 Hz steep top (isolates kick sub, kills vocals)
  private readonly punchFilter = new BandFilter();
  private readonly midFilter = new Biquad();     // 250 - 1600 Hz vocal/mid band
  private readonly snareHpf = new Biquad();      // 1050 Hz HPF
  private readonly snareLpf = new Biquad();      // 4800 Hz LPF
  private readonly hatFilter = new BandFilter(); // 6800 Hz 4th-order HPF

  // Per-hop energy accumulators
  private accFullSq = 0;
  private accSubSq = 0;
  private accPunchSq = 0;
  private accMidSq = 0;
  private accSnareSq = 0;
  private accHatSq = 0;

  // Preallocated FFT magnitude & spectral flux buffers
  private shortMag = new Float32Array(257);
  private prevShortMag = new Float32Array(257);
  private longPow = new Float32Array(1025);

  // 64-band log spectrum bin mapping (precomputed on sampleRate change)
  private readonly bandStartBin = new Float32Array(SPECTRUM_BANDS);
  private readonly bandEndBin = new Float32Array(SPECTRUM_BANDS);
  private readonly bandCenterHz = new Float32Array(SPECTRUM_BANDS);
  private readonly spectrumSmooth = new Float32Array(SPECTRUM_BANDS);

  // Short-FFT band bin ranges
  private shortSnareBinLo = 10;
  private shortSnareBinHi = 52;
  private shortHatBinLo = 70;
  private shortHatBinHi = 180;
  private shortTonalBinLo = 4;
  private shortTonalBinHi = 64;

  // Long-FFT band bin ranges
  private longSubBinLo = 1;
  private longSubBinHi = 6;
  private longRiserMid = 85;  // ~2000 Hz
  private longRiserHi = 430;  // ~10000 Hz

  // Loudness & Auto-Gain state
  private silent = true;
  private silentSec = 10;
  private activeSec = 0;
  private loudnessDb = -60;
  private shortDb = -60;
  private refDb = -12; // auto-gain upper-percentile reference (dBFS)
  private hasGainRef = false;
  private levelSmooth = 0;
  private bassSmooth = 0;
  private midSmooth = 0;
  private highSmooth = 0;

  // Onset detection histories & adaptive thresholds
  private prevSnareLog = 0;
  private prevHatLog = 0;
  private readonly punch = new Float32Array(8);
  private readonly click = new Float32Array(8);
  private readonly deep = new Float32Array(8);
  private knockPeak = 0;
  private readonly flat = new Float32Array(8);
  private readonly volume = new Float32Array(8);
  private lastKickOnsetTime = -10;
  /** low drums that do not sound like a clear kick, newest first */
  private readonly soft = new Float64Array(32).fill(-100);
  /** this record has such a kick: take what is there */
  private softKicks = false;
  /** clear kicks since the last soft one */
  private clearKicks = 0;
  /** a knock that is not a clear kick yet: its click or its deep part may still come */
  private waitTime = 0;
  private waitKnock = 0;
  private waitDeep = 0;
  private waitHops = 0;

  private readonly snareOdfHist = new Float32Array(ODF_HIST_LEN);
  private readonly hatOdfHist = new Float32Array(ODF_HIST_LEN);
  private odfHistPos = 0;
  private odfHistFill = 0;

  private snareOdfP2 = 0;
  private snareOdfP1 = 0;
  private snareP1Time = 0;
  private snareP1SnareRms = 0;
  private snareP1HatRms = 0;
  private snareP1SubRms = 0;
  private lastSnareOnsetTime = -10;

  private hatOdfP2 = 0;
  private hatOdfP1 = 0;
  private hatP1Time = 0;
  private lastHatOnsetTime = -10;

  // Drum envelopes (stored at lastHopTime, extrapolated in sample(now))
  private kickEnv = 0;
  private snareEnv = 0;
  private hatEnv = 0;

  // Musical clock
  private clock = new MusicalClock();

  // Structure cues
  private bassPower = 0;
  private bassRef = 0;
  private duty = 0;
  private gap = 0;
  private gapMusic = 0;
  private priorDuty = 0;
  private returnAge = 0;
  private fullTime = 0;
  private lastImpact = -10;
  private bassPresence = 0;
  private kickPresence = 0;

  // Recent kick & snare timestamp rings for kickPresence & rollRate
  private readonly recentKickTs = new Float64Array(SNARE_RING_LEN);
  private recentKickWrite = 0;
  private recentKickCount = 0;

  private readonly recentSnareTs = new Float64Array(SNARE_RING_LEN);
  private recentSnareWrite = 0;
  private recentSnareCount = 0;
  private readonly snareIoiScratch = new Float64Array(SNARE_RING_LEN);
  private rollRate = 0;

  // Brightness, Riser & Scratch state
  private brightness = 0;
  private readonly brightHist = new Float32Array(CENTROID_HIST_LEN);
  private readonly hiLowHist = new Float32Array(CENTROID_HIST_LEN);
  private readonly loudHist = new Float32Array(CENTROID_HIST_LEN);
  private cueHistWrite = 0;
  private cueHistFill = 0;
  private riser = 0;
  private riserPeakHold = 0;
  private blackoutHoldSec = 0;

  // Scratch detector state
  private prevTonalCentroid = 0;
  private prevTonalVel = 0;
  private scratchAccum = 0;
  private scratch = 0;
  private readonly repeat = new RepeatDetector();

  // Output features (single persistent object mutated in place) & onset queue
  private lastHopTime = 0;
  private hasAudio = false;
  private readonly outSpectrum = new Float32Array(SPECTRUM_BANDS);
  private readonly outFeatures: AudioFeatures;
  private onsetQueue: AudioOnset[] = [];

  constructor(initialSampleRate = 48000) {
    this.outFeatures = {
      time: 0,
      silent: true,
      loudnessDb: -60,
      level: 0,
      bass: 0,
      mid: 0,
      high: 0,
      kick: 0,
      snare: 0,
      hat: 0,
      spectrum: this.outSpectrum,
      bpm: 0,
      beat: 0,
      beatConfidence: 0,
      downbeatConfidence: 0,
      bassPresence: 0,
      kickPresence: 0,
      riser: 0,
      rollRate: 0,
      brightness: 0,
      scratch: 0,
      repeat: 0,
    };
    this.configureSampleRate(initialSampleRate);
  }

  private configureSampleRate(sr: number): void {
    const validSr = sr >= 8000 && sr <= 192000 ? sr : 48000;
    this.sampleRate = validSr;
    this.hopSize = Math.round(validSr * .004);
    this.hopSec = this.hopSize / validSr;
    this.repeat.configure(validSr);

    const shortSize = Math.min(1024, Math.max(256, nearestPow2(this.hopSize * 2)));
    const longSize = Math.min(4096, Math.max(1024, this.shortFft.size * 4));
    if (this.shortFft.size !== shortSize) {
      this.shortFft = new RealFFT(shortSize);
      this.shortMag = new Float32Array(this.shortFft.bins);
      this.prevShortMag = new Float32Array(this.shortFft.bins);
    }
    if (this.longFft.size !== longSize) {
      this.longFft = new RealFFT(longSize);
      this.longPow = new Float32Array(this.longFft.bins);
    }

    // Configure time-domain filters
    this.subFilter.configureBandpassSteepTop(validSr, 30, 96);
    this.punchFilter.configureBandpass4(validSr, 105, 265);
    this.midFilter.setBandpass(validSr, 680, 0.65);
    this.snareHpf.setHighpass(validSr, 1050, 0.70710678);
    this.snareLpf.setLowpass(validSr, 4800, 0.70710678);
    this.hatFilter.configureHighpass4(validSr, 6800);

    // Precompute short-FFT bin bounds
    const shortBinHz = validSr / this.shortFft.size;
    const shortMax = this.shortFft.bins - 1;
    this.shortSnareBinLo = clamp(Math.floor(1050 / shortBinHz), 1, shortMax);
    this.shortSnareBinHi = clamp(Math.ceil(4800 / shortBinHz), this.shortSnareBinLo + 1, shortMax);
    this.shortHatBinLo = clamp(Math.floor(6600 / shortBinHz), 1, shortMax);
    this.shortHatBinHi = clamp(Math.ceil(Math.min(16000, validSr * 0.45) / shortBinHz), this.shortHatBinLo + 1, shortMax);
    this.shortTonalBinLo = clamp(Math.floor(350 / shortBinHz), 1, shortMax);
    this.shortTonalBinHi = clamp(Math.ceil(5500 / shortBinHz), this.shortTonalBinLo + 1, shortMax);

    // Precompute long-FFT bin bounds and 64 log-spaced bands (35 Hz - 16 kHz)
    const longBinHz = validSr / this.longFft.size;
    const longMax = this.longFft.bins - 1;
    this.longSubBinLo = clamp(Math.floor(32 / longBinHz), 1, longMax);
    this.longSubBinHi = clamp(Math.ceil(150 / longBinHz), this.longSubBinLo + 1, longMax);
    this.longRiserHi = clamp(Math.ceil(Math.min(11000, validSr * 0.45) / longBinHz), this.longRiserMid + 2, longMax);

    const fMin = 35;
    const fMax = Math.min(16000, validSr * 0.46);
    const ratio = Math.pow(fMax / fMin, 1 / SPECTRUM_BANDS);
    for (let i = 0; i < SPECTRUM_BANDS; i++) {
      const fLo = fMin * Math.pow(ratio, i);
      const fHi = fLo * ratio;
      this.bandStartBin[i] = clamp(fLo / longBinHz, 1, longMax - 1);
      this.bandEndBin[i] = clamp(fHi / longBinHz, this.bandStartBin[i] + 0.05, longMax);
      this.bandCenterHz[i] = Math.sqrt(fLo * fHi);
    }

    
  }

  push(pcm: Float32Array, sampleRate: number, captureTime: number): void {
    if (sampleRate !== this.sampleRate && sampleRate >= 8000 && sampleRate <= 192000) {
      this.configureSampleRate(sampleRate);
    }

    const frameCount = pcm.length >> 1;
    if (frameCount === 0) return;

    const invSr = 1 / this.sampleRate;
    const hopSize = this.hopSize;
    const ring = this.monoRing;

    for (let f = 0; f < frameCount; f++) {
      const i2 = f << 1;
      const mono = 0.5 * (pcm[i2] + pcm[i2 + 1]);

      ring[this.ringWrite] = mono;
      this.repeat.add(mono);
      this.ringWrite = (this.ringWrite + 1) & RING_MASK;

      // Time-domain band filters
      const ySub = this.subFilter.process(mono);
      const yPunch = this.punchFilter.process(mono);
      const yMid = this.midFilter.process(mono);
      const ySnare = this.snareLpf.process(this.snareHpf.process(mono));
      const yHat = this.hatFilter.process(mono);

      this.accFullSq += mono * mono;
      this.accSubSq += ySub * ySub;
      this.accPunchSq += yPunch * yPunch;
      this.accMidSq += yMid * yMid;
      this.accSnareSq += ySnare * ySnare;
      this.accHatSq += yHat * yHat;

      this.hopAccum++;
      if (this.hopAccum >= hopSize) {
        const hopTime = captureTime + (f + 1) * invSr;
        this.processHop(hopTime);
        this.hopAccum = 0;
        this.accFullSq = 0;
        this.accSubSq = 0;
        this.accPunchSq = 0;
        this.accMidSq = 0;
        this.accSnareSq = 0;
        this.accHatSq = 0;
      }
    }
  }

  setClock(hint: ClockHint | null): void {
    this.clock.setClockHint(hint);
  }

  sample(now = this.lastHopTime): AudioFeatures {
    const out = this.outFeatures;
    const dt = this.hasAudio ? clamp(now - this.lastHopTime, 0, 0.5) : 0;

    out.time = this.lastHopTime;
    out.silent = this.silent;
    out.loudnessDb = clamp(this.loudnessDb, -60, 0);
    out.level = this.levelSmooth;
    out.bass = this.bassSmooth;
    out.mid = this.midSmooth;
    out.high = this.highSmooth;

    // Extrapolate percussive envelopes smoothly to display time `now`
    if (dt > 0) {
      out.kick = this.kickEnv * Math.exp(-dt / KICK_TAU);
      out.snare = this.snareEnv * Math.exp(-dt / SNARE_TAU);
      out.hat = this.hatEnv * Math.exp(-dt / HAT_TAU);
    } else {
      out.kick = this.kickEnv;
      out.snare = this.snareEnv;
      out.hat = this.hatEnv;
    }

    for (let i = 0; i < SPECTRUM_BANDS; i++) {
      this.outSpectrum[i] = this.spectrumSmooth[i];
    }

    out.bpm = this.clock.bpm;
    out.beat = this.silent ? this.clock.sampleBeat(this.lastHopTime) : this.clock.sampleBeat(now);
    out.beatConfidence = this.clock.beatConfidence;
    out.downbeatConfidence = this.clock.downbeatConfidence;

    out.bassPresence = this.bassPresence;
    out.kickPresence = this.kickPresence;
    out.riser = this.riser;
    out.rollRate = this.rollRate;
    out.brightness = this.brightness;
    out.scratch = this.scratch;
    out.repeat = this.repeat.value;

    return out;
  }

  drainOnsets(): AudioOnset[] {
    if (this.onsetQueue.length === 0) return [];
    const drained = this.onsetQueue;
    this.onsetQueue = [];
    return drained;
  }

  reset(): void {
    this.monoRing.fill(0);
    this.ringWrite = 0;
    this.hopAccum = 0;
    this.hopIndex = 0;
    this.subFilter.reset();
    this.punchFilter.reset();
    this.midFilter.reset();
    this.snareHpf.reset();
    this.snareLpf.reset();
    this.hatFilter.reset();
    this.accFullSq = 0;
    this.accSubSq = 0;
    this.accPunchSq = 0;
    this.accMidSq = 0;
    this.accSnareSq = 0;
    this.accHatSq = 0;
    this.shortMag.fill(0);
    this.prevShortMag.fill(0);
    this.longPow.fill(0);
    this.spectrumSmooth.fill(0);
    this.outSpectrum.fill(0);

    this.silent = true;
    this.silentSec = 10;
    this.activeSec = 0;
    this.loudnessDb = -60;
    this.shortDb = -60;
    this.refDb = -12;
    this.hasGainRef = false;
    this.levelSmooth = 0;
    this.bassSmooth = 0;
    this.midSmooth = 0;
    this.highSmooth = 0;

    this.punch.fill(0);
    this.click.fill(0);
    this.deep.fill(0);
    this.knockPeak = 0;
    this.flat.fill(0);
    this.volume.fill(0);
    this.soft.fill(-100);
    this.softKicks = false;
    this.clearKicks = this.waitHops = 0;
    this.prevSnareLog = this.prevHatLog = 0;
    this.snareOdfHist.fill(0);
    this.hatOdfHist.fill(0);
    this.odfHistPos = 0;
    this.odfHistFill = 0;

    this.lastKickOnsetTime = -10;
    this.snareOdfP2 = 0;
    this.snareOdfP1 = 0;
    this.snareP1Time = 0;
    this.snareP1SnareRms = 0;
    this.snareP1HatRms = 0;
    this.snareP1SubRms = 0;
    this.lastSnareOnsetTime = -10;

    this.hatOdfP2 = 0;
    this.hatOdfP1 = 0;
    this.hatP1Time = 0;
    this.lastHatOnsetTime = -10;

    this.kickEnv = 0;
    this.snareEnv = 0;
    this.hatEnv = 0;

    this.clock = new MusicalClock();
    this.bassPower = this.bassRef = this.duty = 0;
    this.gap = this.gapMusic = this.priorDuty = this.returnAge = this.fullTime = 0;
    this.lastImpact = -10;
    this.bassPresence = 0;
    this.kickPresence = 0;
    this.recentKickCount = 0;
    this.recentKickWrite = 0;
    this.recentSnareCount = 0;
    this.recentSnareWrite = 0;
    this.rollRate = 0;

    this.brightness = 0;
    this.brightHist.fill(0);
    this.hiLowHist.fill(0);
    this.loudHist.fill(0);
    this.cueHistWrite = 0;
    this.cueHistFill = 0;
    this.riser = 0;
    this.riserPeakHold = 0;
    this.blackoutHoldSec = 0;

    this.prevTonalCentroid = 0;
    this.prevTonalVel = 0;
    this.scratchAccum = 0;
    this.scratch = 0;
    this.repeat.reset();

    this.lastHopTime = 0;
    this.hasAudio = false;
    this.onsetQueue = [];
  }

  dispose(): void {
    this.onsetQueue = [];
  }

  // ───────────────────────── Core Per-Hop Processing ─────────────────────────

  private processHop(hopTime: number): void {
    const dt = this.hopSec;
    const invHop = 1 / this.hopSize;
    this.lastHopTime = hopTime;
    this.hasAudio = true;
    this.hopIndex++;

    const fullRms = Math.sqrt(this.accFullSq * invHop);
    const subRms = Math.sqrt(this.accSubSq * invHop);
    const punchRms = Math.sqrt(this.accPunchSq * invHop);
    const midRms = Math.sqrt(this.accMidSq * invHop);
    const snareRms = Math.sqrt(this.accSnareSq * invHop);
    const hatRms = Math.sqrt(this.accHatSq * invHop);

    const hopDb = clamp(toDb(fullRms), -60, 6);
    const subDbNow = clamp(toDb(subRms), -60, 6);

    // ── 1. Silence & Loudness ──
    const isUsable = hopDb > -52;
    if (!isUsable) {
      this.silentSec += dt;
      if (this.silentSec >= 0.40) {
        this.silent = true;
        if (this.silentSec > 4) this.activeSec = 0;
      }
    } else {
      if (this.silent && this.silentSec > 4.0) {
        // Re-entering audio after prolonged stop: allow fast gain re-acquisition for new track/setup
        this.hasGainRef = false;
      }
      this.silentSec = 0;
      this.silent = false;
      this.activeSec += dt;
    }

    const loudAlpha = 1 - Math.exp(-dt / 0.065);
    this.loudnessDb += (clamp(hopDb, -60, 0) - this.loudnessDb) * loudAlpha;
    const shortAlpha = 1 - Math.exp(-dt / 0.25);
    this.shortDb += (hopDb - this.shortDb) * shortAlpha;

    // ── 2. Auto-Gain (tens of seconds adaptation, zero pumping during breakdowns) ──
    if (!this.silent) {
      if (!this.hasGainRef) {
        this.refDb = clamp(hopDb, -46, 0);
        this.hasGainRef = true;
      } else if (this.activeSec < 1.8) {
        // Fast initial warm-up to match quiet (-35 dB) or loud (0 dB) setups quickly
        const initA = 1 - Math.exp(-dt / 0.35);
        const target = Math.max(this.shortDb, hopDb - 1.5);
        this.refDb += (clamp(target, -46, 0) - this.refDb) * initA;
      } else {
        const diff = this.shortDb - this.refDb;
        if (diff > 0) {
          // Track louder passages smoothly upward (tau ~1.8 s)
          const upA = 1 - Math.exp(-dt / 1.8);
          this.refDb += diff * upA;
        } else if (diff > -4.5) {
          // Mildly quieter active track: adapt slowly over ~22 s
          const slowDownA = 1 - Math.exp(-dt / 22.0);
          this.refDb += diff * slowDownA;
        } else {
          // Breakdown / quiet passage (>4.5 dB below peak): hold almost frozen (~120 s tau -> zero pumping!)
          const freezeA = 1 - Math.exp(-dt / 120.0);
          this.refDb += diff * freezeA;
        }
        this.refDb = clamp(this.refDb, -46, 0);
      }
    }

    // Linear auto-gain bringing refDb to -10 dBFS equivalent (clamped to [-14 dB .. +36 dB])
    const autoGain = Math.pow(10, clamp((-10 - this.refDb) * 0.05, -0.7, 1.8));

    // Normalized continuous envelopes (react well within 20 ms: attack ~8 ms, release ~60 ms)
    const attA = 1 - Math.exp(-dt / 0.008);
    const relA = 1 - Math.exp(-dt / 0.060);
    const targetLevel = this.silent ? 0 : this.dbToNorm(hopDb, this.refDb + 1.1);
    this.levelSmooth += (targetLevel - this.levelSmooth) * (targetLevel > this.levelSmooth ? attA : relA);

    const targetBass = this.silent ? 0 : this.dbToNorm(Math.max(subDbNow + 3, toDb(punchRms) - 2), this.refDb);
    this.bassSmooth += (targetBass - this.bassSmooth) * (targetBass > this.bassSmooth ? attA : relA);

    const midDb = clamp(toDb(midRms), -60, 6);
    const targetMid = this.silent ? 0 : this.dbToNorm(midDb + 4.5, this.refDb);
    this.midSmooth += (targetMid - this.midSmooth) * (targetMid > this.midSmooth ? attA : relA);

    const hatDb = clamp(toDb(hatRms), -60, 6);
    const targetHigh = this.silent ? 0 : this.dbToNorm(hatDb + 9.5, this.refDb);
    this.highSmooth += (targetHigh - this.highSmooth) * (targetHigh > this.highSmooth ? attA : relA);

    // Decay drum envelopes per hop
    this.kickEnv *= Math.exp(-dt / KICK_TAU);
    this.snareEnv *= Math.exp(-dt / SNARE_TAU);
    this.hatEnv *= Math.exp(-dt / HAT_TAU);

    // ── 3. Short-Window STFT (512-pt every hop = 4 ms) for crisp transient flux & scratch ──
    const shortStart = (this.ringWrite - this.shortFft.size + RING_SIZE) & RING_MASK;
    this.shortFft.magnitudeFromRing(this.monoRing, RING_MASK, shortStart, this.shortMag);

    let fluxSnare = 0;
    let fluxHat = 0;
    let tonalNum = 0;
    let tonalDen = 0;
    let tonalPeak = 0;
    const shortBinHz = this.sampleRate / this.shortFft.size;

    for (let k = this.shortSnareBinLo; k <= this.shortSnareBinHi; k++) {
      const cur = Math.log1p(this.shortMag[k] * autoGain * 24);
      const prev = Math.log1p(this.prevShortMag[k] * autoGain * 24);
      if (cur > prev) fluxSnare += cur - prev;
    }
    fluxSnare /= Math.max(1, this.shortSnareBinHi - this.shortSnareBinLo + 1);

    for (let k = this.shortHatBinLo; k <= this.shortHatBinHi; k++) {
      const cur = Math.log1p(this.shortMag[k] * autoGain * 36);
      const prev = Math.log1p(this.prevShortMag[k] * autoGain * 36);
      if (cur > prev) fluxHat += cur - prev;
    }
    fluxHat /= Math.max(1, this.shortHatBinHi - this.shortHatBinLo + 1);

    // Tonal centroid (350 - 5500 Hz) for vinyl scratch / backspin velocity tracking
    for (let k = this.shortTonalBinLo; k <= this.shortTonalBinHi; k++) {
      const m = this.shortMag[k] * autoGain;
      const w = m * m;
      if (m > tonalPeak) tonalPeak = m;
      tonalNum += Math.log2(k * shortBinHz) * w;
      tonalDen += w;
    }

    // A short tonal knock can leak into every FFT bin for one hop.
    // Check the spread across successive windows before calling it a click.
    const attackGain = Math.max(autoGain, Math.min(100, .18 / (fullRms + .0001)));
    let broad = 0, sum = 0, power = 0;
    for (let k = this.shortSnareBinLo; k <= this.shortSnareBinHi; k++) {
      const m = this.shortMag[k];
      sum += m;
      power += m*m;
      broad += Math.min(.003, m * attackGain);
    }
    const bins = this.shortSnareBinHi - this.shortSnareBinLo + 1;
    this.flat[this.hopIndex & 7] = sum*sum / (bins*power + 1e-12);
    this.volume[this.hopIndex & 7] = fullRms;
    this.prevShortMag.set(this.shortMag);

    // ── 4. Long-Window STFT (2048-pt every 4 hops = 16 ms) for 64-band spectrum, brightness ──

    let hiLowRatioDb = 0;
    if ((this.hopIndex & 3) === 0) {
      const longStart = (this.ringWrite - this.longFft.size + RING_SIZE) & RING_MASK;
      this.longFft.powerFromRing(this.monoRing, RING_MASK, longStart, this.longPow);
      hiLowRatioDb = this.updateLongSpectrum(autoGain, dt * 4);
    } else {
      // Carry forward latest hiLowRatioDb
      const prevIdx = (this.cueHistWrite - 1 + CENTROID_HIST_LEN) & (CENTROID_HIST_LEN - 1);
      hiLowRatioDb = this.cueHistFill > 0 ? this.hiLowHist[prevIdx] : 0;
    }

    // ── 5. Band-Limited Drum Onset Detection (Kick, Snare, Hat) ──
    const subScaled = subRms * autoGain;
    const snareScaled = snareRms * autoGain;
    const hatScaled = hatRms * autoGain;

    // Gentle compression preserves dynamic contrast between punchy kicks and softer offbeat bass swells!
    const snareLog = Math.log1p(snareScaled * 28);
    const hatLog = Math.log1p(hatScaled * 40);

    const rawSnareOdf = this.silent ? 0 : 0.55 * Math.max(0, snareLog - this.prevSnareLog) + 0.85 * fluxSnare;
    const rawHatOdf = this.silent ? 0 : 0.50 * Math.max(0, hatLog - this.prevHatLog) + 0.90 * fluxHat;

    this.prevSnareLog = snareLog;
    this.prevHatLog = hatLog;

    // Push into adaptive threshold & peak rolling windows

    this.snareOdfHist[this.odfHistPos] = rawSnareOdf;
    this.hatOdfHist[this.odfHistPos] = rawHatOdf;
    this.odfHistPos = (this.odfHistPos + 1) % ODF_HIST_LEN;
    if (this.odfHistFill < ODF_HIST_LEN) this.odfHistFill++;

    this.clock.stepHop(hopTime, this.silent);
    this.detectKick(hopTime, punchRms, subRms, broad > .0018 * bins ? snareRms : 0, autoGain);
    this.detectSnarePeak(rawSnareOdf, hopTime, snareRms, hatRms, subRms);
    this.detectHatPeak(rawHatOdf, hopTime, hatRms, snareRms);

    // ── 6. Structure Cues: bassPresence, kickPresence, rollRate, riser, scratch, impact ──
    this.updateBassAndImpact(hopTime, dt, subRms, hopDb);
    this.updateKickPresence(hopTime, dt);
    this.updateRollRate(hopTime);
    this.updateRiser(dt, hiLowRatioDb, hopDb);
    this.updateScratch(dt, tonalNum, tonalDen, tonalPeak, subScaled, fluxSnare);
    this.repeat.update(dt, this.clock.beatPeriod, this.silent);
  }

  private dbToNorm(db: number, refDb: number): number {
    // Maps relDb = 0 dB -> ~0.72 (typical club master), +4 dB -> 1.0, -10 dB -> ~0.34, <= -36 dB -> 0
    const rel = db - refDb;
    if (rel <= -38) return 0;
    const raw = Math.pow(10, (rel - 4.0) / 28.0);
    return clamp((raw - 0.032) / (1.0 - 0.032), 0, 1);
  }

  private updateLongSpectrum(autoGain: number, dt: number): number {
    const pow = this.longPow;
    const attA = 1 - Math.exp(-dt / 0.012);
    const relA = 1 - Math.exp(-dt / 0.070);
    const gain2 = autoGain * autoGain;

    let brightNum = 0;
    let brightDen = 0;

    for (let b = 0; b < SPECTRUM_BANDS; b++) {
      const startF = this.bandStartBin[b];
      const endF = this.bandEndBin[b];
      const i0 = Math.floor(startF);
      const i1 = Math.floor(endF);

      let bandPow = 0;
      if (i0 === i1) {
        // Interpolate smoothly for narrow low-frequency bands (< 150 Hz)
        const frac = 0.5 * (startF + endF) - i0;
        const p0 = pow[i0];
        const p1 = pow[Math.min(i0 + 1, pow.length - 1)];
        bandPow = p0 + (p1 - p0) * frac;
      } else {
        for (let k = i0; k <= i1 && k < pow.length; k++) {
          bandPow += pow[k];
        }
        bandPow /= Math.max(1, i1 - i0 + 1);
      }

      // Mild pink-curve tilt compensation (+2 dB/oct above 200 Hz) so visualizers look balanced
      const hz = this.bandCenterHz[b];
      const tilt = Math.pow(Math.max(hz / 250, 0.4), 0.32);
      const rmsNorm = Math.sqrt(bandPow * gain2) * tilt;
      const db = toDb(rmsNorm);
      const val = this.silent ? 0 : clamp((db + 52) / 48, 0, 1);

      const prev = this.spectrumSmooth[b];
      this.spectrumSmooth[b] = prev + (val - prev) * (val > prev ? attA : relA);

      // Log-frequency centroid weighting for `brightness`
      const w = bandPow * gain2 * Math.sqrt(hz / 200);
      brightNum += (b / (SPECTRUM_BANDS - 1)) * w;
      brightDen += w;
    }

    // Spectral brightness (0 dark .. 1 bright)
    const rawBright = this.silent || brightDen < 1e-10 ? 0 : clamp((brightNum / brightDen - 0.12) / 0.72, 0, 1);
    const bAlpha = 1 - Math.exp(-dt / 0.055);
    this.brightness += (rawBright - this.brightness) * bAlpha;

    let sumLow = 0;
    let sumHi = 0;
    for (let k = this.longSubBinLo; k <= this.longSubBinHi; k++) sumLow += pow[k];
    for (let k = this.longRiserMid; k <= this.longRiserHi; k++) sumHi += pow[k];
    const hiLowDb = 10 * Math.log10((sumHi + 1e-12) / (sumLow + 1e-12));

    return hiLowDb;
  }

  private meanHist(buf: Float32Array): number {
    const n = this.odfHistFill;
    if (n === 0) return 0;
    let s = 0;
    for (let i = 0; i < n; i++) s += buf[i];
    return s / n;
  }

  /**
   * A kick starts with a knock around 100–260 Hz and a short broadband
   * transient. Check the delayed sub response before committing the event.
   * Windows are intentionally wider than half a sub cycle: comparing single
   * 4 ms measurements would detect the zero crossings of a sustained bass.
   */
  private detectKick(t: number, punch: number, sub: number, click: number, gain: number): void {
    const i = this.hopIndex;
    this.punch[i & 7] = punch;
    this.deep[i & 7] = sub;
    this.click[i & 7] = click;
    const knock = Math.max(this.punch[(i-1)&7], this.punch[(i-2)&7]);
    this.knockPeak = Math.max(knock, this.knockPeak * Math.exp(-this.hopSec / 2.8));
    if (this.waitHops > 0 && --this.waitHops < 8 && sub > this.waitDeep && sub * gain > .035) {
      this.waitHops = 0;
      if (this.isSoftKick(this.waitTime)) { this.kick(t, this.waitTime, this.waitKnock); return; }
    }
    const b = this.clock.sampleBeat(t - .013);
    const onGrid = Math.abs(b - Math.round(b)) < .075;
    // Do not block a new, slightly faster record after a hard cut.
    const off = this.clock.regular(t) && !onGrid && t - this.lastKickOnsetTime < this.clock.beatPeriod * .85;
    const quietBeat = onGrid && this.clock.regular(t) && this.shortDb < this.refDb - 7;
    if (quietBeat) gain = Math.max(gain, .24 / Math.max(.001, this.volume[(i-2)&7], this.volume[(i-3)&7]));
    if (this.silent || t - this.lastKickOnsetTime < .155 || knock < this.knockPeak * (quietBeat ? .075 : off ? .8 : .53) ||
        knock * gain < .13) return;
    const prior = Math.max(this.punch[(i-5)&7], this.punch[(i-6)&7], this.punch[(i-7)&7]);
    if (knock < (this.clock.regular(t) && onGrid ? 1.32 : 1.95) * prior) return;
    let spread = 0;
    for (let j = 1; j <= 4; j++) {
      const a = this.flat[(i-j)&7], b = this.flat[(i-j+1)&7];
      spread = Math.max(spread, Math.min(a,b), a*.6);
    }
    const edge = Math.max(this.click[(i-2)&7], this.click[(i-3)&7], this.click[(i-4)&7]);
    const body = Math.max(sub, this.deep[(i-1)&7]);
    if (off &&
        (knock < this.knockPeak * .98 || edge < .2 * knock)) return;
    const time = Math.max(0, t - .013), deep = body >= .16 * knock && body * gain >= .035;
    if (!deep || edge < .055 * knock || body > 1.55 * knock || (spread < .405 && !(this.clock.regular(t) && onGrid && spread > .28))) {
      if (this.waitHops === 0) {
        this.waitTime = time;
        this.waitKnock = knock;
        // where no deep part was heard yet, it has to rise above the bass of the moment before, unless that bass steps aside for the drum
        const before = Math.max(this.deep[(i-5)&7], this.deep[(i-6)&7], this.deep[(i-7)&7]);
        this.waitDeep = Math.max(.3 * knock, deep || body < .5 * before ? 0 : 1.25 * before);
        this.waitHops = 12;
      }
      return;
    }
    // the same hit may have knocked a few hops before its click was clear
    const first = this.waitHops > 0 ? this.waitTime : time;
    this.waitHops = 0;
    if (++this.clearKicks >= 8) this.softKicks = false;
    this.kick(t, first, knock);
  }

  private kick(t: number, time: number, knock: number): void {
    this.lastKickOnsetTime = t;
    this.kickEnv = 1;
    this.emit('kick', time, Math.min(1, 1.15 * knock / this.knockPeak));
    this.clock.onKick(time);
    this.recentKickTs[this.recentKickWrite] = time;
    this.recentKickWrite = (this.recentKickWrite + 1) & (SNARE_RING_LEN - 1);
    this.recentKickCount = Math.min(SNARE_RING_LEN, this.recentKickCount + 1);
  }

  private onBeat(time: number): boolean {
    const b = this.clock.sampleBeat(time);
    return Math.abs(b - Math.round(b)) < .075;
  }

  /**
   * Some records have a round kick: without a click, or with a deep part that comes late. At its first moment it cannot be told from a
   * tom, a plucked bass or a snare. Patience tells it: a low drum that has been playing on nearly every beat is the kick of this record.
   * And when nobody knows the beat, a low drum that has been playing all along is the best guess.
   */
  private isSoftKick(time: number): boolean {
    const s = this.soft, clock = this.clock;
    if (time - s[0] < .155) return false;
    s.copyWithin(1, 0, s.length - 1);
    s[0] = time;
    if (time - this.lastKickOnsetTime > 30) this.softKicks = false;
    const known = clock.beatConfidence > .4;
    if (known && !this.onBeat(time)) return false;
    if (!this.softKicks) {
      let n = 0;
      if (known) {
        const since = time - 15.5 * clock.beatPeriod;
        for (let j = 0; j < s.length && s[j] > since; j++) if (this.onBeat(s[j])) n++;
        if (n < 8) return false;
        for (let j = 0; j < this.recentKickCount; j++) if (this.recentKickTs[j] > since && this.onBeat(this.recentKickTs[j])) n++;
        if (n < 14) return false;
      } else {
        while (n < s.length && time - s[n] < 8) n++;
        if (n < 8 || time - s[n - 1] < 6) return false;
        // the clock may look back at the ones it has missed since the last kick
        const last = this.recentKickCount ? this.recentKickTs[(this.recentKickWrite - 1) & (SNARE_RING_LEN - 1)] : -100;
        for (let j = n - 1; j > 0; j--) if (s[j] > last) clock.onKick(s[j]);
      }
      this.softKicks = true;
    }
    this.clearKicks = 0;
    return true;
  }

  private emit(type: AudioOnset['type'], time: number, strength: number): void {
    if (this.onsetQueue.length >= 256) this.onsetQueue.shift();
    this.onsetQueue.push({ type, time, strength });
  }

  private detectSnarePeak(
    curOdf: number,
    curTime: number,
    snareRms: number,
    hatRms: number,
    subRms: number,
  ): void {
    const p1 = this.snareOdfP1;
    const p2 = this.snareOdfP2;

    if (!this.silent && p1 > 0.16 && p1 >= p2 && p1 > curOdf) {
      const localMean = this.meanHist(this.snareOdfHist);
      const thresh = Math.max(localMean * 2.15 + 0.09, 0.20);
      // 48 ms refractory: rejects multi-tap clap spread (~32 ms) while tracking 1/32 snare rolls (~55-60 ms)
      const minInterval = 0.048;

      if (p1 >= thresh && this.snareP1Time - this.lastSnareOnsetTime >= minInterval) {
        // Reject pure hi-hats (dominated > 6.8 kHz) and solo kick clicks (very weak 1-4.8 kHz vs sub)
        const notPureHat = this.snareP1SnareRms > 0.34 * this.snareP1HatRms;
        const notSoloKick = this.snareP1SnareRms > 0.14 * this.snareP1SubRms || p1 > thresh * 1.45;

        if (notPureHat && notSoloKick) {
          const denom = p2 - 2 * p1 + curOdf;
          const deltaHops = denom < -1e-6 ? clamp(0.5 * (p2 - curOdf) / denom, -0.5, 0.5) : 0;
          const tSnare = Math.max(0, this.snareP1Time + deltaHops * this.hopSec - 0.004);
          const strength = clamp((p1 - thresh * 0.5) / 0.85, 0.25, 1.0);

          this.lastSnareOnsetTime = this.snareP1Time;
          this.snareEnv = 1.0;
          this.emit('snare', tSnare, strength);
          this.clock.percussion(tSnare, true);

          this.recentSnareTs[this.recentSnareWrite] = tSnare;
          this.recentSnareWrite = (this.recentSnareWrite + 1) & (SNARE_RING_LEN - 1);
          if (this.recentSnareCount < SNARE_RING_LEN) this.recentSnareCount++;
        }
      }
    }

    this.snareOdfP2 = p1;
    this.snareOdfP1 = curOdf;
    this.snareP1Time = curTime;
    this.snareP1SnareRms = snareRms;
    this.snareP1HatRms = hatRms;
    this.snareP1SubRms = subRms;
  }

  private detectHatPeak(curOdf: number, curTime: number, hatRms: number, snareRms: number): void {
    const p1 = this.hatOdfP1;
    const p2 = this.hatOdfP2;

    if (!this.silent && p1 > 0.14 && p1 >= p2 && p1 > curOdf) {
      const localMean = this.meanHist(this.hatOdfHist);
      const thresh = Math.max(localMean * 2.05 + 0.08, 0.18);
      const minInterval = 0.045;

      if (p1 >= thresh && this.hatP1Time - this.lastHatOnsetTime >= minInterval) {
        // Ensure genuine high-frequency content rather than pure low-mid snare thump
        if (hatRms > 0.12 * snareRms || p1 > thresh * 1.4) {
          const tHat = Math.max(0, this.hatP1Time - 0.003);
          const strength = clamp((p1 - thresh * 0.5) / 0.85, 0.2, 1.0);

          this.lastHatOnsetTime = this.hatP1Time;
          this.hatEnv = 1.0;
          this.emit('hat', tHat, strength);
          this.clock.percussion(tHat, false);
        }
      }
    }

    this.hatOdfP2 = p1;
    this.hatOdfP1 = curOdf;
    this.hatP1Time = curTime;
  }

  // ───────────────────────── Structure Cues & Impact ─────────────────────────

  private updateBassAndImpact(t: number, dt: number, sub: number, db: number): void {
    const power = sub * sub;
    this.bassPower += (power - this.bassPower) * (1 - Math.exp(-dt / .24));
    // Long, slowly decaying reference with a lower bound relative to master level.
    this.bassRef = Math.max(this.bassPower, this.bassRef * Math.exp(-dt / 95));
    const ref = Math.max(this.bassRef, 10 ** ((this.refDb - 8) / 10));
    const target = this.silent ? 0 : clamp((10 * Math.log10(this.bassPower / ref + 1e-8) + 15) / 12, 0, 1);
    this.bassPresence += (target - this.bassPresence) * (1 - Math.exp(-dt / .055));

    let fast = 0, total = 0;
    for (let j = 0; j < 4; j++) fast += this.deep[(this.hopIndex - j) & 7] ** 2;
    for (let j = 0; j < 4; j++) total += this.volume[(this.hopIndex-j)&7] ** 2;
    fast /= 4;
    const present = fast > .09 * ref || (fast > .001 * ref && fast > .08 * total);
    const period = this.clock.beatPeriod;
    if (!present) {
      if (!this.gap) this.priorDuty = this.duty;
      this.gap += dt;
      if (db > this.refDb - 22) this.gapMusic += dt;
      this.returnAge = 0;
      if (this.silentSec > 2) {
        this.gapMusic = this.gap = this.fullTime = this.duty = this.bassRef = 0;
      }
    } else {
      this.returnAge += dt;
      // Require a sharp return, not a fade, a first downbeat from stop, or the
      // ordinary rests in a sparse rhythm. The duty estimate predates the gap.
      if (this.gap >= 2 * period - .022 && this.gapMusic > .25 && this.fullTime > .65 &&
          (this.recentKickCount >= 3 || this.priorDuty > .68) &&
          (this.priorDuty > .44 || this.gap > 4.5 * period) &&
          this.returnAge <= .05 && fast >= .55 * ref && t - this.lastImpact > 2 * period) {
        this.emit('impact', t, clamp(Math.sqrt(fast / ref), .55, 1));
        this.clock.onImpact(t);
        this.lastImpact = t;
        this.riserPeakHold = this.blackoutHoldSec = 0;
        this.riser *= .2;
      }
      if (fast >= .55 * ref || this.returnAge > .05) this.gap = this.gapMusic = 0;
      this.fullTime += dt;
    }
    this.duty += ((present ? 1 : 0) - this.duty) * (1 - Math.exp(-dt / 2));
  }

  private updateKickPresence(hopTime: number, dt: number): void {
    const period = this.clock.beatPeriod;
    const winSec = clamp(period * 4.2, 1.4, 3.2);
    let count = 0;
    let latest = -100;
    for (let i = 0; i < this.recentKickCount; i++) {
      const idx = (this.recentKickWrite - 1 - i + SNARE_RING_LEN) & (SNARE_RING_LEN - 1);
      const ts = this.recentKickTs[idx];
      if (hopTime - ts <= winSec) {
        count++;
        if (ts > latest) latest = ts;
      }
    }
    const sinceLatest = hopTime - latest;
    let target = clamp(count / 2.6, 0, 1);
    if (sinceLatest > period * 1.55) {
      target *= Math.exp(-(sinceLatest - period * 1.55) / (period * 0.8));
    }
    if (this.silent) target = 0;
    const alpha = 1 - Math.exp(-dt / (target > this.kickPresence ? 0.10 : 0.28));
    this.kickPresence += (target - this.kickPresence) * alpha;
  }

  private updateRollRate(hopTime: number): void {
    if (this.recentSnareCount < 3 || this.silent) {
      this.rollRate = 0;
      return;
    }
    const period = this.clock.beatPeriod;
    const newest = this.recentSnareTs[(this.recentSnareWrite - 1 + SNARE_RING_LEN) & (SNARE_RING_LEN - 1)];
    if (hopTime - newest > Math.max(period * 1.35, 0.55)) {
      this.rollRate = 0;
      return;
    }

    // Gather up to last 8 consecutive recent snares within 2.5 beats
    const maxSpan = Math.max(period * 2.6, 1.35);
    let nIoi = 0;
    let prevT = newest;
    for (let i = 1; i < Math.min(this.recentSnareCount, 10); i++) {
      const idx = (this.recentSnareWrite - 1 - i + SNARE_RING_LEN) & (SNARE_RING_LEN - 1);
      const t = this.recentSnareTs[idx];
      if (newest - t > maxSpan) break;
      const ioi = prevT - t;
      if (ioi >= 0.045 && ioi <= period * 1.30) {
        this.snareIoiScratch[nIoi++] = ioi;
      }
      prevT = t;
    }

    if (nIoi < 2) {
      this.rollRate = 0;
      return;
    }

    // Use the newest 2..5 intervals so doubling (1/4 -> 1/8 -> 1/16 -> 1/32) responds within half a beat
    const useN = Math.min(nIoi, 5);
    let mean = 0;
    for (let i = 0; i < useN; i++) mean += this.snareIoiScratch[i];
    mean /= useN;

    // Check rhythmic regularity (reject irregular melody/vocal percussive hits)
    let varSum = 0;
    for (let i = 0; i < useN; i++) {
      const d = this.snareIoiScratch[i] - mean;
      varSum += d * d;
    }
    const cv = Math.sqrt(varSum / useN) / Math.max(mean, 1e-4);
    if (cv > 0.36) {
      this.rollRate = 0;
      return;
    }

    const rawHitsPerBeat = period / mean;
    // Normal backbeat claps on 2 & 4 are 0.5 hits/beat -> rollRate = 0 in grooves!
    if (rawHitsPerBeat < 0.78) {
      this.rollRate = 0;
      return;
    }

    // Snap cleanly to nearest musical subdivision (1, 2, 4, 8, 16) when close
    if (rawHitsPerBeat < 1.45) this.rollRate = 1;
    else if (rawHitsPerBeat < 2.85) this.rollRate = 2;
    else if (rawHitsPerBeat < 5.7) this.rollRate = 4;
    else if (rawHitsPerBeat < 11.5) this.rollRate = 8;
    else this.rollRate = 16;
  }

  private readonly past2 = { b: 0, hl: 0, l: 0, valid: false };
  private readonly past4 = { b: 0, hl: 0, l: 0, valid: false };

  private readPast(out: typeof this.past2, seconds: number): void {
    const offset = Math.round(seconds / this.hopSec);
    const n = Math.round(.55 / this.hopSec);
    out.valid = this.cueHistFill >= offset + n;
    if (!out.valid) return;
    let b = 0, hl = 0, l = 0;
    for (let i = 0; i < n; i++) {
      const pos = (this.cueHistWrite - 1 - offset - i) & (CENTROID_HIST_LEN - 1);
      b += this.brightHist[pos];
      hl += this.hiLowHist[pos];
      l += this.loudHist[pos];
    }
    out.b = b/n;
    out.hl = hl/n;
    out.l = l/n;
  }

  private updateRiser(dt: number, hiLowRatioDb: number, hopDb: number): void {
    // Store rolling history of brightness, hi-to-low ratio, and loudness (~8 s)
    this.brightHist[this.cueHistWrite] = this.brightness;
    this.hiLowHist[this.cueHistWrite] = hiLowRatioDb;
    this.loudHist[this.cueHistWrite] = hopDb;
    this.cueHistWrite = (this.cueHistWrite + 1) & (CENTROID_HIST_LEN - 1);
    if (this.cueHistFill < CENTROID_HIST_LEN) this.cueHistFill++;

    // Pre-drop blackout hold: if riser was high (>0.45) and audio cuts sharply for <= 1.6 beats,
    // hold tension steady through the blackout beat until the drop slams in!
    const isPreDropBlackout = hopDb < this.refDb - 24 && this.riserPeakHold > 0.45;
    if (isPreDropBlackout && this.blackoutHoldSec < Math.max(this.clock.beatPeriod * 1.75, 0.85)) {
      this.blackoutHoldSec += dt;
      this.riser = Math.max(this.riser * Math.exp(-dt / 3.5), this.riserPeakHold * 0.92);
      return;
    }
    if (!isPreDropBlackout) {
      this.blackoutHoldSec = 0;
    }

    if (this.silent) {
      this.riser *= Math.exp(-dt / 0.5);
      this.riserPeakHold *= Math.exp(-dt / 1.0);
      return;
    }

    // Compare recent 0.45 s vs BOTH 2.0 s ago AND 4.4 s ago to capture fast & slow build-up rises!
    // Crucially requires an actual RISING slope or snare roll (so static bright drums/vocals stay near 0!)
    const recentN = Math.min(this.cueHistFill, Math.max(12, Math.floor(0.45 / dt)));
    let bNow = 0;
    let hlNow = 0;
    let lNow = 0;
    for (let i = 0; i < recentN; i++) {
      const idx = (this.cueHistWrite - 1 - i + CENTROID_HIST_LEN) & (CENTROID_HIST_LEN - 1);
      bNow += this.brightHist[idx];
      hlNow += this.hiLowHist[idx];
      lNow += this.loudHist[idx];
    }
    bNow /= recentN;
    hlNow /= recentN;
    lNow /= recentN;

    const p2 = this.past2, p4 = this.past4;
    this.readPast(p2, 2);
    this.readPast(p4, 4.2);
    const brightSlope = Math.max(
      p2.valid ? Math.max(0, bNow - p2.b) : 0,
      p4.valid ? Math.max(0, bNow - p4.b) * 0.85 : 0,
    );
    const hlSlopeDb = Math.max(
      p2.valid ? Math.max(0, hlNow - p2.hl) : 0,
      p4.valid ? Math.max(0, hlNow - p4.hl) * 0.85 : 0,
    );
    const loudSlopeDb = Math.max(
      p2.valid ? Math.max(0, lNow - p2.l) : 0,
      p4.valid ? Math.max(0, lNow - p4.l) * 0.85 : 0,
    );

    // A backbeat alone is not a build. Require a real doubling or a sweep.
    let cRoll = 0;
    if (this.rollRate >= 8) cRoll = 1.0;
    else if (this.rollRate >= 4) cRoll = 0.94;
    else if (this.rollRate >= 2) cRoll = 0.74;


    // Cue 2: Genuine rising sweep / pitch / noise riser (requires POSITIVE slope, not static brightness!)
    const noBass = clamp(1.15 - 1.15 * this.bassPresence, 0, 1);
    const highPassedContext = clamp((hlNow - 3.0) / 14.0, 0, 1);
    const risingEnergy = clamp(brightSlope * 5.2, 0, 1) * 0.55 +
      clamp((hlSlopeDb - 1.5) / 9.5, 0, 1) * 0.45 +
      clamp((loudSlopeDb - 1.2) / 6.5, 0, 1) * highPassedContext * 0.55;

    const cSweep = noBass * clamp(risingEnergy, 0, 1);

    // Cue 3: Pure HPF sweep even while groove/drums are still running (e.g. DJ sweeps CFX HPF knob)
    const cFilterSweep =
      clamp((hlSlopeDb - 2.5) / 10.0, 0, 1) *
      clamp((1.0 - this.bassPresence) * 1.4, 0, 1) *
      clamp(brightSlope * 5.5 + 0.25, 0, 1);

    // Combine cues; strongly suppress false positives in steady full-bass grooves!
    let rawRiser: number;
    if (this.bassPresence > 0.60 && this.kickPresence > 0.55) {
      rawRiser = cRoll >= 0.85 ? cRoll * 0.75 : Math.max(cRoll * 0.30, cFilterSweep * 0.45);
    } else {
      rawRiser = clamp(Math.max(cRoll * 0.96, cSweep * 0.92, 0.55 * cRoll + 0.55 * cSweep), 0, 1);
    }

    // Smooth response: responsive rise (~0.32 s), steady hold (~1.1 s decay in buildup, fast reset when full bass returns)
    const riseTau = 0.32;
    const fallTau = this.bassPresence > 0.62 ? 0.20 : 1.15;
    if (this.rollRate < 2 && hlNow < 2) rawRiser *= .3;
    if (this.kickPresence > .3 && this.bassPresence > .25) rawRiser *= .35;
    const alpha = 1 - Math.exp(-dt / (rawRiser > this.riser ? riseTau : fallTau));
    this.riser = clamp(this.riser + (rawRiser - this.riser) * alpha, 0, 1);

    if (this.riser > this.riserPeakHold) {
      this.riserPeakHold = this.riser;
    } else {
      this.riserPeakHold *= Math.exp(-dt / (this.bassPresence > 0.65 ? 0.3 : 2.2));
    }
  }

  private updateScratch(
    dt: number,
    tonalNum: number,
    tonalDen: number,
    tonalPeak: number,
    subScaled: number,
    fluxSnare: number,
  ): void {
    if (this.silent || tonalDen < 1e-8) {
      this.scratch *= Math.exp(-dt / 0.15);
      this.scratchAccum *= Math.exp(-dt / 0.25);
      this.prevTonalVel = 0;
      return;
    }

    const centroidOct = tonalNum / tonalDen;
    // Tonality (peak-to-RMS crest in 350-5500 Hz): tonal chirp/scratch has higher crest than white noise
    const rmsTonal = Math.sqrt(tonalDen / Math.max(1, this.shortTonalBinHi - this.shortTonalBinLo + 1));
    const crest = tonalPeak / (rmsTonal + 1e-6);
    const isTonal = crest > 2.4;

    if (this.prevTonalCentroid > 0) {
      const velOctPerSec = (centroidOct - this.prevTonalCentroid) / dt;
      // Ignore single-hop drum click glitches; scratches sustain high chirp velocity or rapid reversals
      const fastGlide = Math.abs(velOctPerSec) > 4.2 && Math.abs(velOctPerSec) < 65 && isTonal;
      // Require sustained motion in one direction. Random bin jitter has
      // many reversals but very few coherent slides.
      const coherent = this.prevTonalVel * velOctPerSec > 36 && crest > 3.3 && tonalDen > .003;
      const evidence = fastGlide && coherent && fluxSnare < .4 && subScaled < .08;
      this.scratchAccum += ((evidence ? 1 : 0) - this.scratchAccum) * (1 - Math.exp(-dt / .15));
      this.prevTonalVel = this.prevTonalVel * 0.55 + velOctPerSec * 0.45;
    }
    this.prevTonalCentroid = centroidOct;

    // Suppress scratch false triggers when steady kicks/bass are locking cleanly
    const target = clamp((this.scratchAccum - 0.22) / 0.30, 0, 1) * (this.kickPresence > 0.75 ? 0.45 : 1.0);
    const alpha = 1 - Math.exp(-dt / (target > this.scratch ? 0.06 : 0.22));
    this.scratch = clamp(this.scratch + (target - this.scratch) * alpha, 0, 1);
  }
}
