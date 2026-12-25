/**
 * Deterministic synthetic audio generators for testing & evaluating DspCore.
 * Covers: house 124, techno 138, hip-hop 90, half-time 140, drum & bass 174,
 * broken beat, bass kills, filter sweeps, silence, hard tempo cuts, +-8% pitch ramps,
 * crowd-loud & quiet input levels, clipping, pure bassline, pure vocal, and vinyl scratch.
 */

export interface SynthFixture {
  name: string;
  sampleRate: number;
  pcm: Float32Array; // interleaved stereo
  durationSec: number;
  expectedBpm?: number;
  /** true beat times in seconds (for phase error evaluation) */
  beatTimes?: number[];
  /** true kick onset times in seconds */
  kickTimes?: number[];
  /** true drop / impact times in seconds */
  dropTimes?: number[];
  /** expected buildup intervals [startSec, endSec] (last 4 bars) */
  buildupLast4Bars?: Array<[number, number]>;
  /** expected groove intervals [startSec, endSec] */
  grooveWindows?: Array<[number, number]>;
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function addMonoToStereo(buf: Float32Array, startFrame: number, sig: Float32Array, gainL: number, gainR = gainL): void {
  const totalFrames = buf.length >> 1;
  const s0 = Math.max(0, startFrame);
  const s1 = Math.min(totalFrames, startFrame + sig.length);
  for (let f = s0; f < s1; f++) {
    const v = sig[f - startFrame];
    const i2 = f << 1;
    buf[i2] += v * gainL;
    buf[i2 + 1] += v * gainR;
  }
}

export function synthKickShot(sr: number, fEnd = 46, dur = 0.24, clickAmt = 0.35): Float32Array {
  const n = Math.floor(dur * sr);
  const out = new Float32Array(n);
  const rng = mulberry32(101);
  let phase = 0;
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    const f = fEnd + 165 * Math.exp(-t / 0.012) + 45 * Math.exp(-t / 0.042);
    phase += (2 * Math.PI * f) / sr;
    const env = (1 - Math.exp(-t / 0.0012)) * Math.exp(-t / 0.095);
    const click = (rng() * 2 - 1) * Math.exp(-t / 0.003) * clickAmt;
    out[i] = Math.tanh((Math.sin(phase) * env + click) * 1.4) / Math.tanh(1.4);
  }
  return out;
}

export function synthSnareShot(sr: number, pitchScale = 1.0, dur = 0.16): Float32Array {
  const n = Math.floor(dur * sr);
  const out = new Float32Array(n);
  const rng = mulberry32(202);
  let phase = 0;
  // Simple 1-pole high-pass on noise to focus snare snap in 1.2-6 kHz
  let prevN = 0;
  let lpN = 0;
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    const f = (195 + 110 * Math.exp(-t / 0.012)) * pitchScale;
    phase += (2 * Math.PI * f) / sr;
    const body = Math.sin(phase) * Math.exp(-t / 0.036);
    const wn = rng() * 2 - 1;
    const hp = wn - prevN;
    prevN = wn * 0.72;
    lpN += (hp - lpN) * 0.45;
    const snap = lpN * Math.exp(-t / 0.055);
    out[i] = Math.tanh((body * 0.52 + snap * 0.95) * 1.3);
  }
  return out;
}

export function synthHatShot(sr: number, open = false): Float32Array {
  const dur = open ? 0.18 : 0.042;
  const n = Math.floor(dur * sr);
  const out = new Float32Array(n);
  const rng = mulberry32(open ? 303 : 304);
  let prev1 = 0;
  let prev2 = 0;
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    const wn = rng() * 2 - 1;
    // 2nd-order difference emphasizes > 7 kHz
    const hp1 = wn - prev1;
    prev1 = wn;
    const hp2 = hp1 - prev2;
    prev2 = hp1;
    const env = Math.exp(-t / (open ? 0.055 : 0.011));
    out[i] = hp2 * env * 0.36;
  }
  return out;
}

function addRollingBass(
  buf: Float32Array,
  sr: number,
  startSec: number,
  endSec: number,
  bpm: number,
  gain = 0.42,
  sidechainKicks?: number[],
): void {
  const s0 = Math.max(0, Math.floor(startSec * sr));
  const s1 = Math.min(buf.length >> 1, Math.floor(endSec * sr));
  const beatSec = 60 / bpm;
  const roots = [55.0, 49.0, 51.91, 46.25];
  let phase = 0;
  let kickIdx = 0;

  for (let f = s0; f < s1; f++) {
    const t = f / sr;
    const beat = t / beatSec;
    const bar = Math.floor(beat / 4);
    const f0 = roots[bar & 3];
    phase += (2 * Math.PI * f0) / sr;
    // Sub + warm 2nd/3rd harmonics
    let sig = Math.sin(phase) * 0.72 + Math.sin(2 * phase) * 0.25 + Math.sin(3 * phase) * 0.11;
    // Sidechain duck around kicks
    let duck = 1.0;
    if (sidechainKicks) {
      while (kickIdx + 1 < sidechainKicks.length && sidechainKicks[kickIdx + 1] <= t) kickIdx++;
      const dt = t - sidechainKicks[kickIdx];
      if (dt >= 0 && dt < 0.18) {
        duck = 0.08 + 0.92 * (1 - Math.exp(-dt / 0.05));
      }
    }
    const v = sig * gain * duck;
    const i2 = f << 1;
    buf[i2] += v;
    buf[i2 + 1] += v;
  }
}

function addMidPad(buf: Float32Array, sr: number, startSec: number, endSec: number, gain = 0.22): void {
  const s0 = Math.max(0, Math.floor(startSec * sr));
  const s1 = Math.min(buf.length >> 1, Math.floor(endSec * sr));
  const freqs = [261.63, 311.13, 392.0, 466.16, 523.25];
  for (let f = s0; f < s1; f++) {
    const t = f / sr;
    let l = 0;
    let r = 0;
    for (let k = 0; k < freqs.length; k++) {
      const w = 2 * Math.PI * freqs[k] * t;
      const v = Math.sin(w) + 0.3 * Math.sin(2 * w);
      if (k % 2 === 0) {
        l += v;
        r += v * 0.65;
      } else {
        l += v * 0.65;
        r += v;
      }
    }
    const s = (gain / freqs.length) * 0.9;
    const i2 = f << 1;
    buf[i2] += l * s;
    buf[i2 + 1] += r * s;
  }
}

/** Generate a standard 4-on-the-floor club pattern (e.g. house 124, techno 138). */
export function makeFourOnFloorFixture(
  name: string,
  bpm: number,
  durationSec = 20,
  sr = 48000,
  opts: { levelScale?: number; clipDrive?: number; denseSynths?: boolean } = {},
): SynthFixture {
  const frames = Math.floor(durationSec * sr);
  const pcm = new Float32Array(frames * 2);
  const kick = synthKickShot(sr);
  const snare = synthSnareShot(sr);
  const hatC = synthHatShot(sr, false);
  const hatO = synthHatShot(sr, true);

  const beatSec = 60 / bpm;
  const totalBeats = Math.floor(durationSec / beatSec);
  const beatTimes: number[] = [];
  const kickTimes: number[] = [];

  for (let b = 0; b < totalBeats; b++) {
    const t = b * beatSec;
    beatTimes.push(t);
    kickTimes.push(t);
    addMonoToStereo(pcm, Math.round(t * sr), kick, 0.72);
    if (b % 2 === 1) {
      addMonoToStereo(pcm, Math.round(t * sr), snare, 0.48, 0.44);
    }
    addMonoToStereo(pcm, Math.round((t + 0.5 * beatSec) * sr), hatO, 0.30, 0.34);
    addMonoToStereo(pcm, Math.round((t + 0.25 * beatSec) * sr), hatC, 0.20, 0.16);
    addMonoToStereo(pcm, Math.round((t + 0.75 * beatSec) * sr), hatC, 0.16, 0.22);
  }

  addRollingBass(pcm, sr, 0, durationSec, bpm, 0.34, kickTimes);
  if (opts.denseSynths !== false) {
    addMidPad(pcm, sr, 0, durationSec, 0.20);
  }

  const scale = opts.levelScale ?? 0.85;
  const clipDrive = opts.clipDrive ?? 0;
  for (let i = 0; i < pcm.length; i++) {
    let v = pcm[i] * scale;
    if (clipDrive > 0) {
      v = Math.max(-0.98, Math.min(0.98, v * clipDrive));
    } else {
      v = Math.tanh(v);
    }
    pcm[i] = v;
  }

  return { name, sampleRate: sr, pcm, durationSec, expectedBpm: bpm, beatTimes, kickTimes, dropTimes: [] };
}

/** Genre pattern generator for hip-hop 90, half-time 140, drum & bass 174, broken beat 125. */
export function makeGenreFixture(
  kind: 'hiphop90' | 'halftime140' | 'dnb174' | 'broken125',
  durationSec = 24,
  sr = 48000,
): SynthFixture {
  const bpmMap = { hiphop90: 90, halftime140: 140, dnb174: 174, broken125: 125 } as const;
  const bpm = bpmMap[kind];
  const frames = Math.floor(durationSec * sr);
  const pcm = new Float32Array(frames * 2);
  const kick = synthKickShot(sr, kind === 'hiphop90' || kind === 'halftime140' ? 42 : 50);
  const snare = synthSnareShot(sr);
  const hatC = synthHatShot(sr, false);
  const hatO = synthHatShot(sr, true);

  const beatSec = 60 / bpm;
  const totalBars = Math.floor(durationSec / (4 * beatSec));
  const beatTimes: number[] = [];
  const kickTimes: number[] = [];

  for (let bar = 0; bar < totalBars; bar++) {
    const b0 = bar * 4;
    for (let b = 0; b < 4; b++) beatTimes.push((b0 + b) * beatSec);

    if (kind === 'hiphop90') {
      // Classic boom-bap 90 BPM: kick on 0, 2, 2.75; snare on 1, 3; 8th hats
      for (const off of [0, 2, 2.75]) {
        const t = (b0 + off) * beatSec;
        kickTimes.push(t);
        addMonoToStereo(pcm, Math.round(t * sr), kick, 0.78);
      }
      for (const off of [1, 3]) {
        addMonoToStereo(pcm, Math.round((b0 + off) * beatSec * sr), snare, 0.62);
      }
      for (let i = 0; i < 8; i++) {
        addMonoToStereo(pcm, Math.round((b0 + i * 0.5) * beatSec * sr), hatC, 0.24);
      }
    } else if (kind === 'halftime140') {
      // 140 BPM half-time (dubstep/trap): kick on 0 (and 2.5 every other bar), snare on 2, driving 8th/16th hats
      const kOffs = bar % 2 === 0 ? [0] : [0, 2.5];
      for (const off of kOffs) {
        const t = (b0 + off) * beatSec;
        kickTimes.push(t);
        addMonoToStereo(pcm, Math.round(t * sr), kick, 0.80);
      }
      addMonoToStereo(pcm, Math.round((b0 + 2) * beatSec * sr), snare, 0.68);
      for (let i = 0; i < 8; i++) {
        addMonoToStereo(pcm, Math.round((b0 + i * 0.5) * beatSec * sr), i % 2 === 1 ? hatO : hatC, 0.26);
      }
    } else if (kind === 'dnb174') {
      // 174 BPM two-step DnB: kick on 0 & 2.5, snare on 1 & 3, fast 8th hats
      for (const off of [0, 2.5]) {
        const t = (b0 + off) * beatSec;
        kickTimes.push(t);
        addMonoToStereo(pcm, Math.round(t * sr), kick, 0.76);
      }
      for (const off of [1, 3]) {
        addMonoToStereo(pcm, Math.round((b0 + off) * beatSec * sr), snare, 0.65);
      }
      for (let i = 0; i < 8; i++) {
        addMonoToStereo(pcm, Math.round((b0 + i * 0.5) * beatSec * sr), hatC, 0.25);
      }
    } else {
      // Broken beat 125 BPM: kick on 0, 1.5, 3; snare on 1, 2.75; swung hats
      for (const off of [0, 1.5, 3]) {
        const t = (b0 + off) * beatSec;
        kickTimes.push(t);
        addMonoToStereo(pcm, Math.round(t * sr), kick, 0.74);
      }
      for (const off of [1, 2.75]) {
        addMonoToStereo(pcm, Math.round((b0 + off) * beatSec * sr), snare, 0.56);
      }
      for (let i = 0; i < 8; i++) {
        addMonoToStereo(pcm, Math.round((b0 + i * 0.5) * beatSec * sr), i % 2 === 1 ? hatO : hatC, 0.24);
      }
    }
  }

  addMidPad(pcm, sr, 0, durationSec, 0.16);
  for (let i = 0; i < pcm.length; i++) pcm[i] = Math.tanh(pcm[i] * 0.85);

  return { name: kind, sampleRate: sr, pcm, durationSec, expectedBpm: bpm, beatTimes, kickTimes, dropTimes: [] };
}

/** Hard cut between two tempos (e.g. 124 BPM -> 138 BPM at t = 12 s). */
export function makeHardCutFixture(bpm1 = 124, bpm2 = 138, cutSec = 12, durationSec = 26, sr = 48000): SynthFixture {
  const frames = Math.floor(durationSec * sr);
  const pcm = new Float32Array(frames * 2);
  const kick = synthKickShot(sr);
  const snare = synthSnareShot(sr);
  const hatC = synthHatShot(sr, false);

  const kickTimes: number[] = [];
  const beatTimes: number[] = [];

  // Segment 1
  const p1 = 60 / bpm1;
  for (let t = 0; t < cutSec - 0.05; t += p1) {
    kickTimes.push(t);
    beatTimes.push(t);
    addMonoToStereo(pcm, Math.round(t * sr), kick, 0.74);
    addMonoToStereo(pcm, Math.round((t + 0.5 * p1) * sr), hatC, 0.25);
  }
  // Segment 2 starts cleanly on cutSec with an intentional phase + tempo jump
  const p2 = 60 / bpm2;
  let b2 = 0;
  for (let t = cutSec + 0.11; t < durationSec - 0.1; t += p2, b2++) {
    kickTimes.push(t);
    beatTimes.push(t);
    addMonoToStereo(pcm, Math.round(t * sr), kick, 0.76);
    if (b2 % 2 === 1) addMonoToStereo(pcm, Math.round(t * sr), snare, 0.5);
    addMonoToStereo(pcm, Math.round((t + 0.5 * p2) * sr), hatC, 0.25);
  }
  addRollingBass(pcm, sr, 0, cutSec, bpm1, 0.30, kickTimes);
  addRollingBass(pcm, sr, cutSec + 0.11, durationSec, bpm2, 0.30, kickTimes);

  for (let i = 0; i < pcm.length; i++) pcm[i] = Math.tanh(pcm[i] * 0.85);
  return { name: `hard_cut_${bpm1}_to_${bpm2}`, sampleRate: sr, pcm, durationSec, expectedBpm: bpm2, beatTimes, kickTimes };
}

/** Pitch fader ramp: starts steady at 126 BPM, ramps +8% (to 136.08 BPM) or -8% (to 115.92 BPM) over 8 s, holds steady. */
export function makePitchRampFixture(
  startBpm = 126,
  endBpm = 136.08,
  steady1Sec = 8,
  rampSec = 8,
  steady2Sec = 8,
  sr = 48000,
): SynthFixture {
  const durationSec = steady1Sec + rampSec + steady2Sec;
  const frames = Math.floor(durationSec * sr);
  const pcm = new Float32Array(frames * 2);
  const kick = synthKickShot(sr);
  const hatC = synthHatShot(sr, false);

  const kickTimes: number[] = [];
  const beatTimes: number[] = [];
  let t = 0;
  while (t < durationSec - 0.1) {
    const curBpm =
      t < steady1Sec
        ? startBpm
        : t < steady1Sec + rampSec
          ? startBpm + ((endBpm - startBpm) * (t - steady1Sec)) / rampSec
          : endBpm;
    kickTimes.push(t);
    beatTimes.push(t);
    addMonoToStereo(pcm, Math.round(t * sr), kick, 0.74);
    const p = 60 / curBpm;
    addMonoToStereo(pcm, Math.round((t + 0.5 * p) * sr), hatC, 0.24);
    t += p;
  }
  addMidPad(pcm, sr, 0, durationSec, 0.14);
  for (let i = 0; i < pcm.length; i++) pcm[i] = Math.tanh(pcm[i] * 0.85);
  return { name: `pitch_ramp_${startBpm}_to_${endBpm.toFixed(1)}`, sampleRate: sr, pcm, durationSec, expectedBpm: endBpm, beatTimes, kickTimes };
}

/** Bass kill (4 beats low-end removed mid-groove, then slammed back -> real impact!) */
export function makeBassKillFixture(bpm = 126, sr = 48000, beats = 4): SynthFixture {
  const beatSec = 60 / bpm;
  const totalBeats = 48; // 12 bars: 4 bars full -> 4 beats bass kill (beats 16..19) -> 7 bars full!
  const durationSec = totalBeats * beatSec;
  const frames = Math.floor(durationSec * sr);
  const pcm = new Float32Array(frames * 2);
  const kick = synthKickShot(sr);
  const snare = synthSnareShot(sr);
  const hatO = synthHatShot(sr, true);

  const kickTimes: number[] = [];
  for (let b = 0; b < totalBeats; b++) {
    const t = b * beatSec;
    const inKill = b >= 16 && b < 16 + beats; // 4 full beats (>= 2 beats) bass + kick killed
    if (!inKill) {
      kickTimes.push(t);
      addMonoToStereo(pcm, Math.round(t * sr), kick, 0.76);
    }
    if (b % 2 === 1) addMonoToStereo(pcm, Math.round(t * sr), snare, 0.46);
    addMonoToStereo(pcm, Math.round((t + 0.5 * beatSec) * sr), hatO, 0.28);
  }
  addRollingBass(pcm, sr, 0, 16 * beatSec, bpm, 0.38, kickTimes);
  addRollingBass(pcm, sr, (16 + beats) * beatSec, durationSec, bpm, 0.38, kickTimes);
  addMidPad(pcm, sr, 0, durationSec, 0.24);
  for (let i = 0; i < pcm.length; i++) pcm[i] = Math.tanh(pcm[i] * 0.85);
  return {
    name: `bass_kill_${beats}beats`,
    sampleRate: sr,
    pcm,
    durationSec,
    expectedBpm: bpm,
    kickTimes,
    dropTimes: beats >= 2 ? [(16 + beats) * beatSec] : [],
  };
}

/** High-pass filter sweep + rising noise riser (8 bars) into drop. */
export function makeFilterSweepRiserFixture(bpm = 126, sr = 48000, stress = false): SynthFixture {
  const beatSec = 60 / bpm;
  const durationSec = 48 * beatSec; // 4 bars groove (0..16), 4 bars HPF sweep + riser (16..32), 4 bars drop (32..48)
  const frames = Math.floor(durationSec * sr);
  const pcm = new Float32Array(frames * 2);
  const kick = synthKickShot(sr);
  const snare = synthSnareShot(sr);
  const hatC = synthHatShot(sr, false);
  const rng = mulberry32(777);

  const kickTimes: number[] = [];
  for (let b = 0; b < 48; b++) {
    const t = b * beatSec;
    if (b < 16 || b >= 32) {
      kickTimes.push(t);
      addMonoToStereo(pcm, Math.round(t * sr), kick, 0.76);
      if (b % 2 === 1) addMonoToStereo(pcm, Math.round(t * sr), snare, 0.45);
      addMonoToStereo(pcm, Math.round((t + 0.5 * beatSec) * sr), hatC, 0.28);
    }
  }
  addRollingBass(pcm, sr, 0, 16 * beatSec, bpm, 0.36, kickTimes);
  addRollingBass(pcm, sr, 32 * beatSec, 48 * beatSec, bpm, 0.38, kickTimes);
  addMidPad(pcm, sr, 0, 16 * beatSec, 0.20);
  addMidPad(pcm, sr, 32 * beatSec, 48 * beatSec, 0.22);

  // Beats 16..31: rising high-pass noise sweep + rising sine pitch + doubling snare roll!
  const s0 = Math.floor(16 * beatSec * sr);
  const s1 = Math.floor(31 * beatSec * sr);
  let phase = 0;
  let hpState = 0;
  for (let f = s0; f < s1; f++) {
    const prog = (f - s0) / (s1 - s0);
    const freq = 320 * Math.pow(18, prog);
    phase += (2 * Math.PI * freq) / sr;
    const wn = rng() * 2 - 1;
    // Simple sweeping 1-pole highpass
    const rc = 1 / (2 * Math.PI * (300 * Math.pow(24, prog)));
    const alpha = rc / (rc + 1 / sr);
    hpState = alpha * hpState + (stress ? alpha : 1 - alpha) * wn;
    const env = 0.12 + 0.52 * prog * prog;
    const sig = (Math.sin(phase) * 0.25 + (wn - hpState) * 0.45) * env;
    const i2 = f << 1;
    pcm[i2] += sig;
    pcm[i2 + 1] += sig;
  }
  // Doubling snare roll in beats 16..31: 1/4 -> 1/8 -> 1/16 -> 1/32
  for (let i = 0; i < 4; i++) addMonoToStereo(pcm, Math.round((16 + i) * beatSec * sr), synthSnareShot(sr, 1.0), 0.32);
  for (let i = 0; i < 8; i++) addMonoToStereo(pcm, Math.round((20 + i * 0.5) * beatSec * sr), synthSnareShot(sr, 1.15), 0.40);
  for (let i = 0; i < 16; i++) addMonoToStereo(pcm, Math.round((24 + i * 0.25) * beatSec * sr), synthSnareShot(sr, 1.35), 0.46);
  for (let i = 0; i < 24; i++) addMonoToStereo(pcm, Math.round((28 + i * 0.125) * beatSec * sr), synthSnareShot(sr, 1.55), 0.50);

  for (let i = 0; i < pcm.length; i++) pcm[i] = Math.tanh(pcm[i] * 0.85);
  return {
    name: 'filter_sweep_riser',
    sampleRate: sr,
    pcm,
    durationSec,
    expectedBpm: bpm,
    kickTimes,
    dropTimes: [32 * beatSec],
    buildupLast4Bars: [[16 * beatSec, 32 * beatSec]],
    grooveWindows: [[2 * beatSec, 15 * beatSec]],
  };
}

/** Pure vocal-like formant signal (NO kicks -> must fire 0 kicks!). */
export function makePureVocalFixture(durationSec = 10, sr = 48000, stress = false): SynthFixture {
  const frames = Math.floor(durationSec * sr);
  const pcm = new Float32Array(frames * 2);
  let phase = 0;
  // Rhythmic syllables at ~2.5 Hz with formant harmonics at 320, 780, 1450, 2600 Hz (zero sub < 120 Hz)
  for (let f = 0; f < frames; f++) {
    const t = f / sr;
    const syllEnv = Math.pow(Math.max(0, Math.sin(2 * Math.PI * 2.2 * t)), 3);
    const f0 = 240 + 40 * Math.sin(2 * Math.PI * 0.7 * t);
    // Keep the original time-multiplied chirp as a separate stress test.
    phase = stress ? 2 * Math.PI * f0 * t : phase + 2 * Math.PI * f0 / sr;
    const sig =
      (Math.sin(phase) * 0.45 +
        Math.sin(phase * 2.5) * 0.55 +
        Math.sin(phase * 5.2) * 0.40 +
        Math.sin(phase * 9.0) * 0.25) *
      syllEnv *
      0.55;
    const i2 = f << 1;
    pcm[i2] = sig;
    pcm[i2 + 1] = sig;
  }
  return { name: 'pure_vocal_no_kicks', sampleRate: sr, pcm, durationSec, kickTimes: [], dropTimes: [] };
}

/** Pure smooth/rolling bassline (NO kicks -> must fire 0 or near-0 kicks!). */
export function makePureBasslineFixture(durationSec = 10, sr = 48000): SynthFixture {
  const frames = Math.floor(durationSec * sr);
  const pcm = new Float32Array(frames * 2);
  // Legato / smooth analog bassline changing pitches every half beat at 126 BPM (no drum attack!)
  const notes = [55.0, 55.0, 65.41, 61.74, 55.0, 73.42, 65.41, 58.27];
  const noteSec = 60 / 126 / 2;
  let phase = 0;
  let curFreq = notes[0];
  for (let f = 0; f < frames; f++) {
    const t = f / sr;
    const targetFreq = notes[Math.floor(t / noteSec) % notes.length];
    curFreq += (targetFreq - curFreq) * 0.004; // smooth portamento glide
    phase += (2 * Math.PI * curFreq) / sr;
    // Gentle swelling envelope (no percussive transient)
    const mod = 0.72 + 0.28 * Math.sin(2 * Math.PI * (1 / noteSec) * t);
    const sig = (Math.sin(phase) * 0.78 + Math.sin(2 * phase) * 0.22 + Math.sin(3 * phase) * 0.08) * mod * 0.58;
    const i2 = f << 1;
    pcm[i2] = sig;
    pcm[i2 + 1] = sig;
  }
  return { name: 'pure_bassline_no_kicks', sampleRate: sr, pcm, durationSec, kickTimes: [], dropTimes: [] };
}

/** Vinyl scratch / backspin gesture (rapid bidirectional pitch chirp). */
export function makeScratchFixture(durationSec = 6, sr = 48000): SynthFixture {
  const frames = Math.floor(durationSec * sr);
  const pcm = new Float32Array(frames * 2);
  // 2s quiet tone -> 2.5s rhythmic baby/chirp vinyl scratch (2..4s) -> 1.5s quiet
  let phase = 0;
  for (let f = 0; f < frames; f++) {
    const t = f / sr;
    let sig = 0;
    if (t >= 1.5 && t < 4.5) {
      const lt = t - 1.5;
      // Back-and-forth platter velocity at ~3.5 Hz sweeping pitch between 450 Hz and 3400 Hz
      const vel = Math.sin(2 * Math.PI * 3.5 * lt);
      const freq = 450 + 2800 * Math.abs(vel);
      phase += (2 * Math.PI * freq) / sr;
      const env = Math.min(1, Math.abs(vel) * 2.2);
      sig = (Math.sin(phase) * 0.65 + Math.sin(2 * phase) * 0.30 + Math.sin(3 * phase) * 0.15) * env * 0.52;
    }
    const i2 = f << 1;
    pcm[i2] = sig;
    pcm[i2 + 1] = sig;
  }
  return { name: 'vinyl_scratch', sampleRate: sr, pcm, durationSec, kickTimes: [], dropTimes: [] };
}

/** Pure silence fixture. */
export function makeSilenceFixture(durationSec = 3, sr = 48000): SynthFixture {
  return {
    name: 'silence',
    sampleRate: sr,
    pcm: new Float32Array(Math.floor(durationSec * sr) * 2),
    durationSec,
    kickTimes: [],
    dropTimes: [],
  };
}

/** A round kick without any click over a bass that never stops, and quiet hats: the beat of tests/e2e/start.mjs. No clear kick in it. */
export function makeRoundKickFixture(bpm = 124, durationSec = 20, sr = 48000): SynthFixture {
  const frames = Math.floor(durationSec * sr), pcm = new Float32Array(frames * 2), beatTimes: number[] = [], rng = mulberry32(5);
  for (let b = 0; (b * 60) / bpm < durationSec; b++) beatTimes.push((b * 60) / bpm);
  for (let f = 0; f < frames; f++) {
    const beat = ((f / sr) * bpm) / 60, t = ((beat % 1) * 60) / bpm, off = (((beat + 0.5) % 1) * 60) / bpm;
    const kick = Math.sin(2 * Math.PI * (50 * t + 12 * (1 - Math.exp(-t * 30)))) * Math.exp(-t * 9);
    const bass = Math.sin(2 * Math.PI * 55 * t) * Math.min(1, t * 8) * 0.35, hat = (rng() * 2 - 1) * Math.exp(-off * 60) * 0.25;
    pcm[f * 2] = pcm[f * 2 + 1] = Math.max(-1, Math.min(1, kick * 0.8 + bass + hat)) * 0.79;
  }
  return { name: `round_kick_${bpm}`, sampleRate: sr, pcm, durationSec, expectedBpm: bpm, beatTimes, kickTimes: beatTimes };
}

/** Kick, bass line, clap and hats. Kick and bass are left out for the last `gap` beats of every 16, from beat 32 on */
export function makeBassGapFixture(bpm: number, gap: number, beats = 96, sr = 48000): SynthFixture {
  const beatSec = 60 / bpm, pcm = new Float32Array(Math.floor(beats * beatSec * sr) * 2), kick = synthKickShot(sr), snare = synthSnareShot(sr), hat = synthHatShot(sr, true);
  const away = (b: number) => b >= 32 && b % 16 >= 16 - gap, beatTimes: number[] = [], kickTimes: number[] = [];
  for (let b = 0; b < beats; b++) {
    beatTimes.push(b * beatSec);
    if (!away(b)) { kickTimes.push(b * beatSec); addMonoToStereo(pcm, Math.round(b * beatSec * sr), kick, 0.76); }
    if (b % 2 === 1) addMonoToStereo(pcm, Math.round(b * beatSec * sr), snare, 0.42);
    addMonoToStereo(pcm, Math.round((b + 0.5) * beatSec * sr), hat, 0.3);
  }
  for (let i = 0; i < pcm.length / 2; i++) {
    const b = i / sr / beatSec;
    const bass = away(b) ? 0 : Math.sin((2 * Math.PI * 52 * i) / sr) * 0.3 * Math.min(1, (b % 1) * 6);
    pcm[2 * i] = Math.tanh((pcm[2 * i] + bass) * 0.85); pcm[2 * i + 1] = Math.tanh((pcm[2 * i + 1] + bass) * 0.85);
  }
  return { name: `bass_gap_${gap}`, sampleRate: sr, pcm, durationSec: beats * beatSec, expectedBpm: bpm, beatTimes, kickTimes };
}

/** A groove, then kicks on every `step` beats for `length` seconds, then the groove again. The hats and the clap go on all the time. */
export function makeKickPatternFixture(bpm: number, step: number, from = 20, length = 8, durationSec = 40, sr = 48000): SynthFixture {
  const pcm = new Float32Array(Math.floor(durationSec * sr) * 2), beatSec = 60 / bpm, kick = synthKickShot(sr), snare = synthSnareShot(sr), hat = synthHatShot(sr, true);
  const beatTimes: number[] = [], kickTimes: number[] = [], start = Math.ceil(from / beatSec / 4) * 4, end = start + Math.round(length / beatSec / 4) * 4;
  for (let b = 0; b * beatSec < durationSec; b++) {
    beatTimes.push(b * beatSec);
    if (b < start || b >= end) kickTimes.push(b * beatSec);
    if (b % 2 === 1) addMonoToStereo(pcm, Math.round(b * beatSec * sr), snare, 0.42);
    addMonoToStereo(pcm, Math.round((b + 0.5) * beatSec * sr), hat, 0.3);
  }
  for (let b = start; b < end; b += step) kickTimes.push(b * beatSec);
  kickTimes.sort((a, b) => a - b);
  for (const t of kickTimes) addMonoToStereo(pcm, Math.round(t * sr), kick, 0.76);
  for (let i = 0; i < pcm.length; i++) pcm[i] = Math.tanh(pcm[i] * 0.85);
  return { name: `kicks_every_${step}`, sampleRate: sr, pcm, durationSec, expectedBpm: bpm, beatTimes, kickTimes };
}
