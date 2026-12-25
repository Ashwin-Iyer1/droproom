import { describe, expect, it } from 'vitest';
import { DspCore } from '../../src/audio/dsp-core';
import { createAudioEngine } from '../../src/audio/index';
import {
  SNAP_LEN,
  packSnapshot,
  unpackSnapshot,
  type MainToWorkerMsg,
  type WorkerToMainMsg,
} from '../../src/audio/protocol';
import type { AudioFeatures, AudioOnset } from '../../src/core/audio-types';
import { makeFourOnFloorFixture } from './synth-fixtures';

function blankFeatures(): AudioFeatures {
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

describe('Worker binary protocol & buffer recycling', () => {
  it('round-trips all AudioFeatures, 64 spectrum bands, and onsets without precision loss', () => {
    const src = blankFeatures();
    src.time = 123.456789;
    src.silent = false;
    src.loudnessDb = -9.4;
    src.level = 0.74;
    src.bass = 0.81;
    src.mid = 0.63;
    src.high = 0.52;
    src.kick = 0.95;
    src.snare = 0.42;
    src.hat = 0.31;
    src.bpm = 126.02;
    src.beat = 320.125;
    src.beatConfidence = 0.94;
    src.downbeatConfidence = 0.88;
    src.bassPresence = 0.91;
    src.kickPresence = 0.96;
    src.riser = 0.12;
    src.rollRate = 4;
    src.repeat = 0.97;
    src.brightness = 0.58;
    src.scratch = 0.04;
    for (let i = 0; i < 64; i++) src.spectrum[i] = i / 63;

    const onsets: AudioOnset[] = [
      { type: 'kick', time: 123.4, strength: 0.9 },
      { type: 'snare', time: 123.41, strength: 0.7 },
      { type: 'hat', time: 123.42, strength: 0.5 },
      { type: 'impact', time: 123.43, strength: 1.0 },
    ];

    const buf = new Float64Array(SNAP_LEN);
    packSnapshot(buf, src, onsets);

    const dst = blankFeatures();
    const outOnsets: AudioOnset[] = [];
    unpackSnapshot(buf, dst, outOnsets, 64);

    expect(dst.time).toBeCloseTo(src.time, 6);
    expect(dst.silent).toBe(false);
    expect(dst.loudnessDb).toBeCloseTo(src.loudnessDb, 5);
    expect(dst.level).toBeCloseTo(src.level, 5);
    expect(dst.bpm).toBeCloseTo(src.bpm, 5);
    expect(dst.beat).toBeCloseTo(src.beat, 6);
    expect(dst.rollRate).toBe(4);
    expect(dst.spectrum[0]).toBeCloseTo(0, 5);
    expect(dst.spectrum[63]).toBeCloseTo(1, 5);
    expect(outOnsets).toEqual(onsets);
  });

  it('bounds onset queue size when caller never drains (no unbounded memory growth)', () => {
    const src = blankFeatures();
    const batch: AudioOnset[] = Array.from({ length: 10 }, (_, i) => ({
      type: 'kick',
      time: i * 0.01,
      strength: 0.8,
    }));
    const buf = new Float64Array(SNAP_LEN);
    packSnapshot(buf, src, batch);

    const dst = blankFeatures();
    const queue: AudioOnset[] = [];
    for (let k = 0; k < 50; k++) {
      unpackSnapshot(buf, dst, queue, 32);
    }
    expect(queue.length).toBe(32);
  });

  it('recycles transferred PCM & snapshot ArrayBuffers cleanly in WorkerAudioEngine', () => {
    // Install a synchronous mock Worker executing the exact worker.ts transfer protocol
    const originalWorker = globalThis.Worker;
    let postedMsgs = 0;
    const uniquePcmBuffers = new Set<ArrayBuffer>();
    const uniqueSnapBuffers = new Set<ArrayBuffer>();

    class MockWorker {
      onmessage: ((ev: MessageEvent<WorkerToMainMsg>) => void) | null = null;
      private readonly core = new DspCore();
      private readonly snapPool: ArrayBuffer[] = [
        new ArrayBuffer(SNAP_LEN * 8),
        new ArrayBuffer(SNAP_LEN * 8),
      ];

      postMessage(msg: MainToWorkerMsg, _transfer?: Transferable[]): void {
        postedMsgs++;
        if (msg.type === 'pcm') {
          uniquePcmBuffers.add(msg.buffer);
          if (msg.returnSnap && this.snapPool.length < 6) {
            this.snapPool.push(msg.returnSnap);
          }
          const pcm = new Float32Array(msg.buffer, 0, msg.length);
          this.core.push(pcm, msg.sampleRate, msg.captureTime);
          const features = this.core.sample();
          const onsets = this.core.drainOnsets();
          const snapBuf = this.snapPool.pop() ?? new ArrayBuffer(SNAP_LEN * 8);
          uniqueSnapBuffers.add(snapBuf);
          packSnapshot(new Float64Array(snapBuf, 0, SNAP_LEN), features, onsets);
          this.onmessage?.({ data: { type: 'snapshot', pcmBuffer: msg.buffer, snapBuffer: snapBuf } } as MessageEvent<WorkerToMainMsg>);
        } else if (msg.type === 'clock') {
          this.core.setClock(msg.hint);
        } else if (msg.type === 'reset') {
          this.core.reset();
        }
      }

      terminate(): void {
        this.core.dispose();
      }
    }

    (globalThis as unknown as { Worker: unknown }).Worker = MockWorker;
    try {
      const engine = createAudioEngine();
      const fx = makeFourOnFloorFixture('worker_test', 124, 10, 48000);
      const chunkFrames = 480;
      const callerBuf = new Float32Array(chunkFrames * 2);

      for (let f = 0; f + chunkFrames <= (fx.pcm.length >> 1); f += chunkFrames) {
        callerBuf.set(fx.pcm.subarray(f * 2, (f + chunkFrames) * 2));
        engine.push(callerBuf, 48000, f / 48000);
        // Caller's buffer must NOT be neutered by worker transfer
        expect(callerBuf.length).toBe(chunkFrames * 2);
      }

      // 10 seconds = 1000 chunks, yet only 1-2 buffers should have been allocated and endlessly recycled!
      expect(postedMsgs).toBe(1000);
      expect(uniquePcmBuffers.size).toBeLessThanOrEqual(2);
      expect(uniqueSnapBuffers.size).toBeLessThanOrEqual(3);

      const s1 = engine.sample(10.0);
      const s2 = engine.sample(10.05);
      // Same persistent AudioFeatures reference every call
      expect(s2).toBe(s1);
      expect(s1.bpm).toBeGreaterThan(120);
      expect(s1.bpm).toBeLessThan(128);
      // Extrapolation moves beat forward cleanly
      const beatAt10 = engine.sample(10.0).beat;
      const beatAt10_1 = engine.sample(10.1).beat;
      expect(beatAt10_1 - beatAt10).toBeCloseTo(0.1 * (s1.bpm / 60), 3);

      const onsets = engine.drainOnsets();
      expect(onsets.filter((o) => o.type === 'kick').length).toBeGreaterThan(14);
      expect(engine.drainOnsets().length).toBe(0);

      engine.reset();
      expect(engine.sample(10.2).silent).toBe(true);
      engine.dispose();
    } finally {
      (globalThis as unknown as { Worker: unknown }).Worker = originalWorker;
    }
  });
});
