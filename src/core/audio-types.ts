/** AUDIO ANALYSIS CONTRACT. Implemented by src/audio (runs in a Worker), consumed by src/brain. Times are app seconds (performance.now() / 1000). */

export interface AudioFeatures {
  /** time the newest analysed samples were captured */
  time: number;
  /** no usable signal for more than ~0.4 s */
  silent: boolean;
  /** raw short-term loudness, dBFS (about -60..0) */
  loudnessDb: number;

  // auto-gained 0..1. A typical club master sits around 0.6-0.8
  level: number;
  bass: number;
  mid: number;
  high: number;
  /** envelopes: jump to 1 at a hit, then decay (kick ~200 ms, snare ~160 ms, hat ~80 ms) */
  kick: number;
  snare: number;
  hat: number;
  /** 64 log-spaced bands 35 Hz - 16 kHz */
  spectrum: Float32Array;

  // musical clock
  /** 0 = unknown */
  bpm: number;
  /** continuous beat position; integers fall on the kicks. beat % 4 == 0 is the best guess for the downbeat */
  beat: number;
  beatConfidence: number;
  downbeatConfidence: number;

  // structure cues, all 0..1
  /** low end compared with the loudest passages of the last few minutes. 0 = killed, 1 = full */
  bassPresence: number;
  /** kicks are arriving on the beat right now */
  kickPresence: number;
  /** a riser / snare roll / filter sweep build-up is running */
  riser: number;
  /** percussion hits per beat (1, 2, 4, 8 ...), 0 if none */
  rollRate: number;
  /** spectral centre, 0 dark .. 1 bright */
  brightness: number;
  /** record scratching / backspin likelihood. Only reliable in passages without bass */
  scratch: number;
  /** how exactly the sound repeats itself every 1/4 or 1/2 beat. Close to 1 in a loop roll, low while scratching */
  repeat: number;
}

export interface AudioOnset {
  /** 'impact' = the full low end slams back in after being away for at least 2 beats (an audio drop) */
  type: 'kick' | 'snare' | 'hat' | 'impact';
  time: number;
  strength: number;
}

/** external knowledge of the grid, e.g. from rekordbox. Position error can be +-80 ms, the engine must refine it with the kicks */
export interface ClockHint {
  bpm: number;
  /** continuous beat position at `time`; beat % 4 == 0 is a downbeat */
  beat: number;
  time: number;
  /** 0..1 */
  confidence: number;
}

export interface AudioEngine {
  /** interleaved stereo. captureTime = app time of the first frame */
  push(pcm: Float32Array, sampleRate: number, captureTime: number): void;
  setClock(hint: ClockHint | null): void;
  /** features extrapolated to `now`, so that beat phase is correct at display time. Returns the same object every call */
  sample(now: number): AudioFeatures;
  /** onsets since the last call */
  drainOnsets(): AudioOnset[];
  reset(): void;
  dispose(): void;
}
