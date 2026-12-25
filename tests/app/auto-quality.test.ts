import { afterEach, describe, expect, it } from 'vitest';
import { better, drawsEverything, pixelsPerPoint, Rhythm, slower, SlowWatch, tune, type Tuned } from '../../src/app/auto-quality';
import { DEFAULT_SETTINGS, loadSettings } from '../../src/app/settings';

/** a pretended computer: milliseconds for the people and per million pixels with everything on, and what is saved without smooth edges */
interface Computer { people: number; megapixel: number; edges: number; width: number; height: number; density: number; hz: number }
const MACBOOK: Computer = { people: 6.4, megapixel: 2.5, edges: 0.3, width: 1512, height: 982, density: 2, hz: 120 };
const GAMING_4K: Computer = { people: 1.6, megapixel: 0.45, edges: 0.15, width: 3840, height: 2160, density: 1, hz: 144 };
const CROWD = { ultra: 1, high: 1, medium: 0.6, low: 0.3 };

async function meet(c: Computer): Promise<{ tuned: Tuned; asked: string[]; ratio: (w?: number, h?: number) => number; beat: number }> {
  const rhythm = new Rhythm(), asked: string[] = [];
  for (let i = 0; i < 30; i++) rhythm.due(1000 + (i * 1000) / c.hz, false);
  rhythm.look();
  const tuned = await tune(async ({ preset, msaa }, part) => {
    asked.push(`${preset} ${msaa}x ${part}`);
    const megapixels = (c.width * c.height * c.density ** 2 * part) / 1e6;
    return c.people * CROWD[preset] + c.megapixel * (1 - c.edges * (1 - msaa / 4)) * megapixels;
  }, c.width, c.height, c.density, rhythm.beat);
  return { tuned, asked, beat: rhythm.beat, ratio: (w = c.width, h = c.height) => pixelsPerPoint(tuned, w, h, c.density, rhythm.beat) };
}

describe('automatic quality', () => {
  it('a fast computer keeps everything, and asks only once', async () => {
    const pc = await meet(GAMING_4K);
    expect(pc.tuned).toMatchObject({ preset: 'high', msaa: 4 });
    expect(pc.ratio()).toBe(1);
    expect(drawsEverything(pc.tuned, pc.ratio(), 1)).toBe(true);
    expect(pc.asked).toHaveLength(2);
    const scaled = await meet({ ...GAMING_4K, width: 2560, height: 1440, density: 1.5 });
    expect(scaled.ratio()).toBe(1.5);
  });

  it('a MacBook gives away pixels, and nothing else', async () => {
    const mac = await meet(MACBOOK);
    expect(mac.tuned).toMatchObject({ preset: 'high', msaa: 4 });
    expect(mac.ratio()).toBeGreaterThan(1.2);
    expect(mac.ratio()).toBeLessThan(1.6);
    // a smaller window has room for more, up to what the screen can show
    expect(mac.ratio(1512, 868)).toBeGreaterThan(mac.ratio());
    expect(mac.ratio(800, 450)).toBe(2);
    expect(drawsEverything(mac.tuned, mac.ratio(), 2)).toBe(false);
  });

  it('then smooth edges go, then people', async () => {
    const steps: string[] = [];
    for (const f of [1, 1.6, 2.1, 3, 6]) {
      const c = await meet({ ...MACBOOK, people: MACBOOK.people * f * 0.6, megapixel: MACBOOK.megapixel * f, density: 1, width: 1920, height: 1080, hz: 60 });
      steps.push(`${c.tuned.preset} ${c.tuned.msaa}`);
      expect(c.ratio()).toBeGreaterThanOrEqual(0.6);
    }
    const order = ['high 4', 'high 2', 'medium 2', 'low 0'];
    expect(steps.map((s) => order.indexOf(s))).toEqual([...steps.map((s) => order.indexOf(s))].sort());
    expect(new Set(steps).size).toBeGreaterThanOrEqual(3);
    expect(steps.at(-1)).toBe('low 0');
  });

  it('a hopeless computer is not kept waiting', async () => {
    const old = await meet({ people: 90, megapixel: 60, edges: 0.3, width: 1024, height: 768, density: 1, hz: 60 });
    expect(old.tuned.preset).toBe('low');
    expect(old.asked).toEqual(['high 4x 0.25', 'low 0x 0.25', 'low 0x 1']);
  });

  it('a busy moment at the start does not count when the second look is better', async () => {
    const calm = await meet(MACBOOK), busy = await meet({ ...MACBOOK, people: 14, megapixel: 6 });
    expect(busy.ratio()).toBeLessThan(calm.ratio());
    expect(better(busy.tuned, calm.tuned)).toBe(calm.tuned);
    expect(better(calm.tuned, busy.tuned)).toBe(calm.tuned);
    const people = { ...busy.tuned, preset: 'low', msaa: 0, price: { fixed: 1, perMegapixel: 1 } } as Tuned;
    expect(better(people, calm.tuned)).toBe(calm.tuned);
  });

  it('a laptop that got warm draws fewer pixels, not fewer people', async () => {
    const mac = await meet(MACBOOK), before = mac.ratio(), warm = slower(mac.tuned, 22, (1512 * 982 * before ** 2) / 1e6);
    const after = pixelsPerPoint(warm, 1512, 982, 2, mac.beat);
    expect(after).toBeLessThan(before * 0.97);
    expect(after).toBeGreaterThan(0.6);
    expect(warm).toMatchObject({ preset: 'high', msaa: 4 });
  });
});

describe('rhythm of the screen', () => {
  const feed = (r: Rhythm, gaps: number[], even = false, start = 1000): number => { let at = start, drawn = 0; for (const g of gaps) { at += g; if (r.due(at, even)) drawn++; } return drawn; };
  const screen = (hz: number): Rhythm => { const r = new Rhythm(); feed(r, Array(60).fill(1000 / hz)); return r; };

  it('comes close to 60 pictures a second on every screen', () => {
    for (const [hz, every] of [[60, 1], [75, 1], [90, 1], [100, 1], [120, 2], [144, 2], [165, 3], [240, 4]]) expect(`${hz}: ${screen(hz).every}`).toBe(`${hz}: ${every}`);
    expect(screen(120).beat).toBeCloseTo(16.67, 1);
    expect(screen(144).beat).toBeCloseTo(13.9, 1);
  });

  it('draws every second refresh when it has to save, and every one when not', () => {
    expect(feed(screen(120), Array(240).fill(1000 / 120), true, 2000)).toBeGreaterThanOrEqual(119);
    expect(feed(screen(120), Array(240).fill(1000 / 120), true, 2000)).toBeLessThanOrEqual(121);
    expect(feed(screen(120), Array(240).fill(1000 / 120), false, 2000)).toBe(240);
    expect(feed(screen(60), Array(240).fill(1000 / 60), true, 2000)).toBe(240);
  });

  it('holds still while the pictures are late and the clock trembles', () => {
    const r = screen(120), first = r.refresh;
    let seed = 7;
    const random = (): number => (seed = (seed * 16807) % 2147483647) / 2147483647;
    // measured on a MacBook beside rekordbox: 120 refreshes a second, 4.5 to 10.5 ms apart
    const real = Array.from({ length: 960 }, () => { const x = random(); return x < 0.08 ? 4.5 + random() * 1.5 : x < 0.3 ? 6 + random() * 1.5 : x < 0.8 ? 7.5 + random() : 8.5 + random() * 2; });
    feed(r, real, false, 5000);
    expect(r.refresh).toBe(first);
    expect(feed(r, real, true, 50000)).toBe(480); // still every second one
    feed(r, Array.from({ length: 480 }, (_, i) => (i % 4 ? 1000 / 60 : 1000 / 120)), false, 90000);
    expect(r.refresh).toBe(first);
  });

  it('follows the window to another screen', () => {
    const r = screen(120);
    feed(r, Array(100).fill(1000 / 60), false, 5000);
    expect(r.every).toBe(1);
    feed(r, Array(100).fill(1000 / 120), false, 20000);
    expect(r.every).toBe(2);
    const fast = screen(165);
    feed(fast, Array(100).fill(1000 / 75), false, 5000);
    expect(fast.every).toBe(1);
  });

  it('makes up for a refresh that was missed', () => {
    const r = screen(120);
    expect(feed(r, [8.3, 8.3, 16.7, 16.7, 8.3, 8.3], true, 5000)).toBe(4);
  });
});

describe('a chip that stays behind', () => {
  /** seconds of pictures, returns when it was told to do something */
  const run = (w: SlowWatch, seconds: number, gap: number, busy: boolean, script = 4, from = 0): number[] => { const told: number[] = []; for (let at = from; at < from + seconds * 1000; at += gap) if (w.read(at, busy, script) > 0) told.push((at - from) / 1000); return told; };

  it('takes one calm step after six seconds, and then waits a minute', () => {
    const told = run(new SlowWatch(), 80, 25, true);
    expect(told).toHaveLength(2);
    expect(told[0]).toBeGreaterThan(5.5);
    expect(told[0]).toBeLessThan(7);
    expect(told[1] - told[0]).toBeGreaterThan(59);
  });

  it('leaves the picture alone when fewer pixels would not help', () => {
    expect(run(new SlowWatch(), 60, 1000 / 60, true)).toEqual([]); // busy, but in time
    expect(run(new SlowWatch(), 60, 25, false)).toEqual([]); // the chip waits for the page
    expect(run(new SlowWatch(), 60, 25, true, 22)).toEqual([]); // the page itself needs the time
  });

  it('forgives a hiccup, and a window that was hidden', () => {
    const w = new SlowWatch();
    expect([...run(w, 4, 30, true), ...run(w, 10, 1000 / 60, true, 4, 4000), ...run(w, 4, 30, true, 4, 14000)]).toEqual([]);
    expect([...run(w, 5, 30, true, 4, 60000), ...run(w, 5, 30, true, 4, 70000)]).toEqual([]);
  });
});

describe('the quality in the settings', () => {
  const load = (stored: object): ReturnType<typeof loadSettings> => { (globalThis as { localStorage?: unknown }).localStorage = { getItem: () => JSON.stringify(stored) }; return loadSettings(); };
  afterEach(() => { delete (globalThis as { localStorage?: unknown }).localStorage; });

  it('is automatic until somebody chooses', () => {
    expect(DEFAULT_SETTINGS.quality).toBe('auto');
    expect(load({}).quality).toBe('auto');
    expect(load({ quality: 'high', djName: 'A' })).toMatchObject({ quality: 'auto', djName: 'A' }); // version 1.0.0 wrote 'high' for everybody
  });

  it('stays as it was chosen', () => {
    for (const quality of ['low', 'medium', 'ultra']) expect(load({ quality }).quality).toBe(quality);
    for (const quality of ['auto', 'low', 'medium', 'high', 'ultra']) expect(load({ ...DEFAULT_SETTINGS, quality }).quality).toBe(quality);
  });
});
