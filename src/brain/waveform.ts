/** WAVEFORM: rekordbox' own picture of a track over time. It lets the show recognise in the sound exactly where the track is. */
import type { TrackMsg } from '../core/bridge-protocol';

export interface Waveform {
  /** values per second */
  rate: number;
  /** how suddenly the track gets louder at this moment, 0..1. High where a drum hits */
  rise: Float32Array;
}

const bytes = (base64: string): Uint8Array => Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
const jump = (v: Uint8Array, i: number): number => Math.max(0, v[i] - (v[i - 1] + v[i - 2] + v[i - 3]) / 3);

export function readWaveform(env: TrackMsg['env']): Waveform | null {
  if (!env || !(env.rate > 0)) return null;
  const low = bytes(env.low), level = bytes(env.level), n = Math.min(low.length, level.length);
  if (n < env.rate * 4) return null;
  const rise = new Float32Array(n);
  for (let i = 3; i < n; i++) rise[i] = (jump(low, i) + jump(level, i)) / 510;
  return { rate: env.rate, rise };
}

/** the value at this moment of the track, 0 outside of it */
export function riseAt(w: Waveform, seconds: number): number {
  const x = seconds * w.rate, i = Math.floor(x);
  return i < 0 || i + 1 >= w.rise.length ? 0 : w.rise[i] + (w.rise[i + 1] - w.rise[i]) * (x - i);
}
