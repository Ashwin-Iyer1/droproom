import { afterEach, describe, expect, it, vi } from 'vitest';
import { SystemSound } from '../../src/input/system-sound';

/** a computer that plays: blocks of 20 ms, each with the time it was played (microseconds, like AudioData) */
function computer(blocks: Array<{ timestamp: number; samples: number[]; channels: number }>): { stopped: () => boolean } {
  let stopped = false;
  const track = { kind: 'audio', readyState: 'live', onended: null, stop: () => { stopped = true; } }, video = { kind: 'video', stop: () => undefined };
  vi.stubGlobal('document', {});
  vi.stubGlobal('navigator', { mediaDevices: { getDisplayMedia: async () => ({ getAudioTracks: () => [track], getVideoTracks: () => [video], getTracks: () => [track, video], removeTrack: () => undefined }) } });
  vi.stubGlobal('MediaStreamTrackProcessor', class {
    readable = new ReadableStream({ start: (c) => {
      for (const { timestamp, samples, channels } of blocks) c.enqueue({ timestamp, numberOfChannels: channels, numberOfFrames: samples.length / channels, sampleRate: 48000, copyTo: (to: Float32Array) => to.set(samples), close: () => undefined });
      c.close();
    } });
  });
  return { stopped: () => stopped };
}
const heard: Array<{ pcm: number[]; rate: number; at: number }> = [];
const listen = async (): Promise<SystemSound> => { heard.length = 0; const ears = new SystemSound((pcm, rate, at) => heard.push({ pcm: [...pcm], rate, at })); await ears.start(); await new Promise((r) => setTimeout(r, 5)); return ears; };
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('the sound of the computer', () => {
  it('comes with the time it was played, not the time it arrived', async () => {
    vi.spyOn(performance, 'now').mockReturnValue(5043);
    const { stopped } = computer([{ timestamp: 5_000_000, samples: [0.5, -0.5, 0.25, 0], channels: 2 }]);
    const ears = await listen();
    expect(ears.state).toBe('ok');
    expect(heard).toEqual([{ pcm: [0.5, -0.5, 0.25, 0], rate: 48000, at: 5 }]);
    expect(ears.peak).toBe(0.5);
    ears.stop();
    expect(stopped()).toBe(true);
  });

  it('is believed only when the time can be right', async () => {
    vi.spyOn(performance, 'now').mockReturnValue(5043);
    computer([{ timestamp: 9_000_000_000, samples: Array(1920).fill(0.1), channels: 2 }, { timestamp: 12_000, samples: Array(1920).fill(0.1), channels: 2 }]);
    await listen();
    expect(heard.map((h) => h.at.toFixed(3))).toEqual(['5.023', '5.023']); // 20 ms of sound that ended just now
  });

  it('is stereo for the ears, whatever the computer has', async () => {
    vi.spyOn(performance, 'now').mockReturnValue(1010);
    computer([{ timestamp: 1_000_000, samples: [0.5, -0.25], channels: 1 }, { timestamp: 1_000_000, samples: [0.5, -0.5, 0.125, 0.25, 0, 0.75, 0.5, 0.5], channels: 4 }]);
    await listen();
    expect(heard.map((h) => h.pcm)).toEqual([[0.5, 0.5, -0.25, -0.25], [0.5, -0.5, 0, 0.75]]);
  });
});
