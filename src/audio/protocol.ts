import type { AudioFeatures, AudioOnset, ClockHint } from '../core/audio-types';

export const SNAP_LEN = 128; // Float64Array(128) = 1024 bytes
export const SNAP_SPECTRUM_OFFSET = 20;
export const SNAP_SPECTRUM_LEN = 64;
export const SNAP_ONSET_COUNT_IDX = 84;
export const SNAP_ONSET_DATA_OFFSET = 85;
export const SNAP_MAX_ONSETS = 14; // 85 + 14 * 3 = 127 < 128
const SNAP_REPEAT_IDX = 127;

const ONSET_TYPES: readonly AudioOnset['type'][] = ['kick', 'snare', 'hat', 'impact'];

export function encodeOnsetType(t: AudioOnset['type']): number {
  switch (t) {
    case 'kick': return 0;
    case 'snare': return 1;
    case 'hat': return 2;
    case 'impact': return 3;
  }
}

export function packSnapshot(
  buf: Float64Array,
  features: AudioFeatures,
  onsets: readonly AudioOnset[],
): void {
  buf[0] = features.time;
  buf[1] = features.silent ? 1 : 0;
  buf[2] = features.loudnessDb;
  buf[3] = features.level;
  buf[4] = features.bass;
  buf[5] = features.mid;
  buf[6] = features.high;
  buf[7] = features.kick;
  buf[8] = features.snare;
  buf[9] = features.hat;
  buf[10] = features.bpm;
  buf[11] = features.beat;
  buf[12] = features.beatConfidence;
  buf[13] = features.downbeatConfidence;
  buf[14] = features.bassPresence;
  buf[15] = features.kickPresence;
  buf[16] = features.riser;
  buf[17] = features.rollRate;
  buf[18] = features.brightness;
  buf[19] = features.scratch;
  buf[SNAP_REPEAT_IDX] = features.repeat;

  const spec = features.spectrum;
  for (let i = 0; i < SNAP_SPECTRUM_LEN; i++) {
    buf[SNAP_SPECTRUM_OFFSET + i] = spec[i];
  }

  const count = Math.min(onsets.length, SNAP_MAX_ONSETS);
  buf[SNAP_ONSET_COUNT_IDX] = count;
  for (let i = 0; i < count; i++) {
    const o = onsets[i];
    const base = SNAP_ONSET_DATA_OFFSET + i * 3;
    buf[base] = encodeOnsetType(o.type);
    buf[base + 1] = o.time;
    buf[base + 2] = o.strength;
  }
}

export function unpackSnapshot(
  buf: Float64Array,
  target: AudioFeatures,
  onsetOut: AudioOnset[],
  maxOnsetQueue: number,
): void {
  target.time = buf[0];
  target.silent = buf[1] > 0.5;
  target.loudnessDb = buf[2];
  target.level = buf[3];
  target.bass = buf[4];
  target.mid = buf[5];
  target.high = buf[6];
  target.kick = buf[7];
  target.snare = buf[8];
  target.hat = buf[9];
  target.bpm = buf[10];
  target.beat = buf[11];
  target.beatConfidence = buf[12];
  target.downbeatConfidence = buf[13];
  target.bassPresence = buf[14];
  target.kickPresence = buf[15];
  target.riser = buf[16];
  target.rollRate = buf[17];
  target.brightness = buf[18];
  target.scratch = buf[19];
  target.repeat = buf[SNAP_REPEAT_IDX];

  const spec = target.spectrum;
  for (let i = 0; i < SNAP_SPECTRUM_LEN; i++) {
    spec[i] = buf[SNAP_SPECTRUM_OFFSET + i];
  }

  const count = Math.min(Math.max(0, Math.round(buf[SNAP_ONSET_COUNT_IDX])), SNAP_MAX_ONSETS);
  for (let i = 0; i < count; i++) {
    const base = SNAP_ONSET_DATA_OFFSET + i * 3;
    const code = Math.round(buf[base]);
    const type = ONSET_TYPES[code] ?? 'kick';
    if (onsetOut.length >= maxOnsetQueue) {
      onsetOut.shift();
    }
    onsetOut.push({ type, time: buf[base + 1], strength: buf[base + 2] });
  }
}

export type MainToWorkerMsg =
  | {
      type: 'pcm';
      buffer: ArrayBuffer;
      length: number;
      sampleRate: number;
      captureTime: number;
      returnSnap?: ArrayBuffer;
    }
  | { type: 'clock'; hint: ClockHint | null }
  | { type: 'reset' };

export type WorkerToMainMsg = {
  type: 'snapshot';
  pcmBuffer: ArrayBuffer;
  snapBuffer: ArrayBuffer;
};
