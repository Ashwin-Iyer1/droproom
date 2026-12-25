import type { AudioEngine, AudioFeatures, AudioOnset, ClockHint } from '../core/audio-types';
import { DspCore } from './dsp-core';
import { SNAP_LEN, unpackSnapshot, type MainToWorkerMsg, type WorkerToMainMsg } from './protocol';

export { DspCore } from './dsp-core';

const KICK_TAU = 0.068;
const SNARE_TAU = 0.054;
const HAT_TAU = 0.027;
/** seconds without new sound until the last analysis counts as outdated */
const STALE = 0.6;
const MAX_PCM_POOL = 12;
const MAX_ONSET_QUEUE = 256;

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function createEmptyFeatures(): AudioFeatures {
  return {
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
    spectrum: new Float32Array(64),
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
}

/**
 * Main-thread AudioEngine facade backed by a dedicated Web Worker.
 * Recycles ArrayBuffers in both directions so memory stays flat over hours.
 */
class WorkerAudioEngine implements AudioEngine {
  private readonly worker: Worker;
  private readonly pcmPool: ArrayBuffer[] = [];
  private readonly snapReturnPool: ArrayBuffer[] = [];

  // Latest raw snapshot from worker + persistent extrapolated output returned by sample(now)
  private readonly latest = createEmptyFeatures();
  private readonly out = createEmptyFeatures();
  private onsetQueue: AudioOnset[] = [];
  private disposed = false;

  constructor(worker: Worker) {
    this.worker = worker;
    this.worker.onmessage = (ev: MessageEvent<WorkerToMainMsg>) => {
      if (this.disposed) return;
      const msg = ev.data;
      if (msg.type !== 'snapshot') return;

      if (this.pcmPool.length < MAX_PCM_POOL) {
        this.pcmPool.push(msg.pcmBuffer);
      }

      const view = new Float64Array(msg.snapBuffer, 0, SNAP_LEN);
      unpackSnapshot(view, this.latest, this.onsetQueue, MAX_ONSET_QUEUE);

      if (this.snapReturnPool.length < 4) {
        this.snapReturnPool.push(msg.snapBuffer);
      }
    };
  }

  push(pcm: Float32Array, sampleRate: number, captureTime: number): void {
    if (this.disposed || pcm.length === 0) return;

    const neededBytes = pcm.byteLength;
    let buf: ArrayBuffer | undefined;
    while (this.pcmPool.length > 0) {
      const candidate = this.pcmPool.pop()!;
      if (candidate.byteLength >= neededBytes) {
        buf = candidate;
        break;
      }
    }
    if (!buf) {
      buf = new ArrayBuffer(neededBytes);
    }
    new Float32Array(buf, 0, pcm.length).set(pcm);

    const returnSnap = this.snapReturnPool.pop();
    const msg: MainToWorkerMsg = {
      type: 'pcm',
      buffer: buf,
      length: pcm.length,
      sampleRate,
      captureTime,
      returnSnap,
    };
    const transfer: Transferable[] = returnSnap ? [buf, returnSnap] : [buf];
    this.worker.postMessage(msg, transfer);
  }

  setClock(hint: ClockHint | null): void {
    if (this.disposed) return;
    const msg: MainToWorkerMsg = { type: 'clock', hint };
    this.worker.postMessage(msg);
  }

  sample(now: number): AudioFeatures {
    const src = this.latest;
    const dst = this.out;
    const clockDelta = src.time > 0 ? clamp(now - src.time, -.1, .5) : 0;
    const dt = Math.max(0, clockDelta);
    // no new sound for half a second (the input helper hangs): the old numbers must not keep the party going
    if (src.time > 0 && now - src.time > STALE) {
      src.silent = true;
      src.level = src.bass = src.mid = src.high = src.kick = src.snare = src.hat = src.riser = src.scratch = src.repeat = src.kickPresence = src.bassPresence = 0;
      src.spectrum.fill(0);
    }

    dst.time = src.time;
    dst.silent = src.silent;
    dst.loudnessDb = src.loudnessDb;
    dst.level = src.level;
    dst.bass = src.bass;
    dst.mid = src.mid;
    dst.high = src.high;

    if (dt > 0) {
      dst.kick = src.kick * Math.exp(-dt / KICK_TAU);
      dst.snare = src.snare * Math.exp(-dt / SNARE_TAU);
      dst.hat = src.hat * Math.exp(-dt / HAT_TAU);
    } else {
      dst.kick = src.kick;
      dst.snare = src.snare;
      dst.hat = src.hat;
    }

    dst.spectrum.set(src.spectrum);

    dst.bpm = src.bpm;
    dst.beat = !src.silent && src.bpm > 0 ? src.beat + clockDelta * (src.bpm / 60) : src.beat;
    dst.beatConfidence = src.beatConfidence;
    dst.downbeatConfidence = src.downbeatConfidence;

    dst.bassPresence = src.bassPresence;
    dst.kickPresence = src.kickPresence;
    dst.riser = src.riser;
    dst.rollRate = src.rollRate;
    dst.brightness = src.brightness;
    dst.scratch = src.scratch;
    dst.repeat = src.repeat;

    return dst;
  }

  drainOnsets(): AudioOnset[] {
    if (this.onsetQueue.length === 0) return [];
    const drained = this.onsetQueue;
    this.onsetQueue = [];
    return drained;
  }

  reset(): void {
    if (this.disposed) return;
    this.onsetQueue = [];
    Object.assign(this.latest, createEmptyFeatures(), { spectrum: this.latest.spectrum });
    this.latest.spectrum.fill(0);
    this.out.spectrum.fill(0);
    const msg: MainToWorkerMsg = { type: 'reset' };
    this.worker.postMessage(msg);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.worker.onmessage = null;
    this.worker.terminate();
    this.pcmPool.length = 0;
    this.snapReturnPool.length = 0;
    this.onsetQueue = [];
  }
}

/**
 * Create the Droproom audio analysis engine.
 * Runs DSP off the main thread in a Web Worker when available (browser / Electron),
 * and seamlessly falls back to synchronous DspCore in Node / vitest environments.
 */
export function createAudioEngine(): AudioEngine {
  if (typeof Worker !== 'undefined') {
    const worker = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });
    return new WorkerAudioEngine(worker);
  }
  return new DspCore();
}
