import { describe, expect, it } from 'vitest';
import { Flx4Decoder } from '../../src/input/flx4';
import { KnobMerge, type WindowValues } from '../../src/input/knob-merge';

const window = (values: Partial<WindowValues>): WindowValues => ({ decks: [{}, {}], ...values });

describe('one knob from the FLX4 and from the window', () => {
  it('the window alone is taken as it is', () => {
    const m = new KnobMerge(), msg = window({ decks: [{ low: -1, title: 'A', elapsed: 3 }, { fader: 0.5 }], mixer: { crossfader: 1 } });
    expect(m.window(msg, 10)).toEqual(msg);
    expect(m.due(20)).toBeNull();
  });
  it('late values wait until the hand has let go, everything else passes', () => {
    const m = new KnobMerge();
    m.controller({ kind: 'deck', deck: 0, delta: { low: -0.6 } }, 10);
    expect(m.window(window({ decks: [{ low: -0.4, hi: 0.2, elapsed: 7 }, { low: 0.1 }], mixer: { crossfader: 0.3 } }), 10.02)).toEqual(window({ decks: [{ hi: 0.2, elapsed: 7 }, { low: 0.1 }], mixer: { crossfader: 0.3 } }));
    expect(m.due(10.2)).toBeNull();
    expect(m.due(10.26)).toEqual({ decks: [{ low: -0.4 }, {}], mixer: {} });
    expect(m.due(10.3)).toBeNull();
  });
  it('a new movement makes the waiting value worthless', () => {
    const m = new KnobMerge();
    m.controller({ kind: 'mixer', crossfader: 0 }, 1);
    expect(m.window(window({ mixer: { crossfader: -0.1, fxOn: true } }), 1.1).mixer).toEqual({ fxOn: true });
    m.controller({ kind: 'mixer', crossfader: 0.2 }, 1.2);
    expect(m.due(1.3)).toBeNull();
    expect(m.due(2)).toBeNull();
    // the mouse moves it later
    expect(m.window(window({ mixer: { crossfader: 0.9 } }), 3).mixer).toEqual({ crossfader: 0.9 });
  });
  it('a newer value of the window replaces the one that waits', () => {
    const m = new KnobMerge();
    m.controller({ kind: 'deck', deck: 1, delta: { fader: 1 } }, 5);
    m.window(window({ decks: [{}, { fader: 0.8 }] }), 5.05);
    m.window(window({ decks: [{}, { fader: 0.99 }] }), 5.1);
    expect(m.due(5.3)).toEqual({ decks: [{}, { fader: 0.99 }], mixer: {} });
  });
  it('does not change the message it was given', () => {
    const m = new KnobMerge(), msg = window({ decks: [{ low: -0.4 }, {}] });
    m.controller({ kind: 'deck', deck: 0, delta: { low: 0 } }, 1);
    m.window(msg, 1);
    expect(msg.decks[0]).toEqual({ low: -0.4 });
  });

  /** a fader pushed up in 0.4 s: the FLX4 at 100 messages a second, the window 60 times a second and 30 ms late */
  it('a moving fader never goes back, and ends where the window says', () => {
    const m = new KnobMerge(), d = new Flx4Decoder(), at = (t: number) => Math.min(1, Math.max(0, t / 0.4));
    const seen: number[] = [];
    const take = (v: WindowValues | null) => { if (v?.decks[0].fader !== undefined) seen.push(v.decks[0].fader); };
    for (let ms = 0; ms <= 900; ms++) {
      const now = ms / 1000;
      if (ms <= 400 && ms % 10 === 0) for (const half of [[0xb0, 0x13, Math.round(at(now) * 16383) >> 7], [0xb0, 0x33, Math.round(at(now) * 16383) & 127]]) {
        const c = d.decode(half)!;
        m.controller(c, now);
        if (half[1] === 0x33 && c.kind === 'deck') take({ decks: [c.delta, {}] });
      }
      if (ms % 16 === 0 && ms <= 440) take(m.window(window({ decks: [{ fader: at(now - 0.03) }, {}] }), now));
      take(m.due(now));
    }
    for (let i = 1; i < seen.length; i++) expect(seen[i]).toBeGreaterThanOrEqual(seen[i - 1] - 1e-9);
    expect(seen.at(-1)).toBe(1);
    expect(seen.length).toBeGreaterThan(40);
  });
});
