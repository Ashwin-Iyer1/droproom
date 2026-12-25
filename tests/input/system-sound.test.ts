import { afterEach, describe, expect, it, vi } from 'vitest';
import { SoundClock, SystemSound } from '../../src/input/system-sound';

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

describe('when a block of sound began', () => {
  /** blocks of 10 ms with these time stamps: how far is the clock away from `right`, in milliseconds? */
  const errors = (stamps: number[], right = (i: number) => 100 + i * 0.01): number[] => {
    const clock = new SoundClock();
    return stamps.map((stamp, i) => (clock.begin(stamp, 0.01) - right(i)) * 1000);
  };
  const blocks = (n: number, stamp: (i: number) => number): number[] => Array.from({ length: n }, (_, i) => stamp(i));
  const worst = (list: number[]): number => Math.max(...list.map(Math.abs));

  it('exact stamps stay as they are', () => {
    expect(worst(errors(blocks(500, (i) => 100 + i * 0.01)))).toBeLessThan(0.001);
  });

  it('two of four stamps are 9 ms late, like in a busy Chrome', () => {
    for (const first of [0, 1, 2, 3]) {
      const found = errors(blocks(500, (i) => 100 + i * 0.01 + ((i + first) % 4 < 2 ? 0.009 : 0)));
      expect(worst(found.slice(2))).toBeLessThan(0.001);
    }
  });

  it('lost sound is noticed within a third of a second', () => {
    const lost = (i: number) => 100 + i * 0.01 + (i >= 200 ? 0.05 : 0);
    expect(worst(errors(blocks(500, lost), lost).slice(255))).toBeLessThan(0.001);
  });

  it('a pause counts at once', () => {
    const pause = (i: number) => 100 + i * 0.01 + (i >= 200 ? 4 : 0);
    expect(worst(errors(blocks(500, pause), pause))).toBeLessThan(0.001);
  });

  it('follows a sound card that is faster or slower than it says', () => {
    for (const [speed, most] of [[0.98, 10], [0.999, 0.6], [1.001, 0.6], [1.02, 10]]) {
      const real = (i: number) => 100 + (i * 0.01) / speed;
      expect(worst(errors(blocks(3000, real), real))).toBeLessThan(most);
    }
  });
});
