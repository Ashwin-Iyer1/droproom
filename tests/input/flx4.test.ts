import { describe, expect, it } from 'vitest';
import { Flx4Decoder, Flx4Panel, loopButton, positionsIn } from '../../src/input/flx4';

/** message numbers from the official AlphaTheta list */
describe('FLX4 decoder', () => {
  const d = new Flx4Decoder();
  it('reads buttons of both decks', () => {
    expect(d.decode([0x90, 0x0b, 0x7f])).toEqual({ kind: 'button', deck: 0, name: 'play', down: true });
    expect(d.decode([0x91, 0x0c, 0x00])).toEqual({ kind: 'button', deck: 1, name: 'cue', down: false });
    expect(d.decode([0x90, 0x58, 0x7f])).toEqual({ kind: 'button', deck: 0, name: 'sync', down: true });
  });
  it('joins the two halves of a fader', () => {
    d.decode([0xb0, 0x13, 0x40]);
    const c = d.decode([0xb0, 0x33, 0x00]);
    expect(c).toMatchObject({ kind: 'deck', deck: 0 });
    expect(c!.kind === 'deck' ? c!.delta.fader! : 0).toBeCloseTo(0.5, 2);
  });
  it('reaches both ends of a knob', () => {
    const low = d.decode([0xb1, 0x0f, 0x00]), full = d.decode([0xb1, 0x0f, 0x7f]);
    expect(low).toEqual({ kind: 'deck', deck: 1, delta: { low: -1 } });
    expect(full).toEqual({ kind: 'deck', deck: 1, delta: { low: 1 } });
  });
  it('reads the crossfader and both CFX knobs from the mixer channel', () => {
    expect(d.decode([0xb6, 0x1f, 0x00])).toEqual({ kind: 'mixer', crossfader: -1 });
    expect(d.decode([0xb6, 0x17, 0x7f])).toEqual({ kind: 'deck', deck: 0, delta: { cfx: 1 } });
    expect(d.decode([0xb6, 0x18, 0x00])).toEqual({ kind: 'deck', deck: 1, delta: { cfx: -1 } });
  });
  it('reads the jog wheels in both directions', () => {
    expect(d.decode([0xb0, 0x22, 0x43])).toEqual({ kind: 'jog', deck: 0, ticks: 3, top: true });
    expect(d.decode([0xb1, 0x21, 0x3e])).toEqual({ kind: 'jog', deck: 1, ticks: -2, top: false });
    expect(d.decode([0x90, 0x36, 0x7f])).toEqual({ kind: 'jogTouch', deck: 0, down: true });
  });
  it('reads pads with bank and shift', () => {
    expect(d.decode([0x97, 0x03, 0x7f])).toEqual({ kind: 'pad', deck: 0, bank: 0, pad: 3, down: true, shift: false });
    expect(d.decode([0x9a, 0x65, 0x7f])).toEqual({ kind: 'pad', deck: 1, bank: 6, pad: 5, down: true, shift: true });
  });
  it('knows the loop buttons', () => {
    const button = (...data: number[]) => loopButton(new Flx4Decoder().decode(data)!);
    expect(button(0x90, 0x4d, 127)).toBe('4 beat/exit');
    expect(button(0x91, 0x10, 127)).toBe('in');
    expect(button(0x90, 0x11, 127)).toBe('out');
    expect(button(0x90, 0x4d, 0)).toBeNull();
    expect([0, 1, 2, 3, 4, 5, 6, 7].map((pad) => button(0x97, 0x60 + pad, 127))).toEqual([0.25, 0.5, 1, 2, 4, 8, 16, 32]);
    expect(button(0x97, 0x05, 127)).toBeNull();
    expect(button(0x90, 0x0b, 127)).toBeNull();
  });
  it('reads the LOAD buttons', () => {
    expect(d.decode([0x96, 0x46, 0x7f])).toEqual({ kind: 'button', deck: 0, name: 'load', down: true });
    expect(d.decode([0x96, 0x47, 0x00])).toEqual({ kind: 'button', deck: 1, name: 'load', down: false });
  });
  it('ignores what it does not know', () => {
    expect(d.decode([0xf0, 0x00, 0x40])).toBeNull();
    expect(d.decode([])).toBeNull();
  });
});

/** the FLX4 reports all positions every 200 ms, each as two messages: high byte, then low byte */
describe('FLX4 panel: moved or only repeated?', () => {
  const both = (d: Flx4Decoder, p: Flx4Panel, status: number, cc: number, value: number): string[] =>
    [[status, cc, value >> 7], [status, cc + 0x20, value & 127]].flatMap((m) => { const c = d.decode(m); return c ? p.moved(positionsIn(c)) : []; });

  it('repeated positions are not movements, whatever the low byte is', () => {
    const d = new Flx4Decoder(), p = new Flx4Panel();
    let moved = 0;
    for (let i = 0; i < 20; i++) for (const [status, cc, value] of [[0xb0, 0x13, 9000], [0xb1, 0x13, 127], [0xb6, 0x1f, 8191], [0xb0, 0x0f, 16383], [0xb1, 0x00, 8255], [0xb4, 0x02, 300]] as const) moved += both(d, p, status, cc, value).length;
    expect(moved).toBe(0);
    expect(p.positions.size).toBe(6);
  });
  it('a real movement names the control once it is clear', () => {
    const d = new Flx4Decoder(), p = new Flx4Panel();
    both(d, p, 0xb0, 0x13, 16383);
    both(d, p, 0xb6, 0x1f, 8192);
    expect(both(d, p, 0xb0, 0x13, 16300)).toEqual([]);
    expect(both(d, p, 0xb0, 0x13, 15000)).toContain('0.fader');
    expect(both(d, p, 0xb6, 0x1f, 4000)).toContain('crossfader');
  });
  it('slow movements add up', () => {
    const d = new Flx4Decoder(), p = new Flx4Panel();
    let moved = 0;
    for (let v = 8000; v < 9200; v += 20) moved += both(d, p, 0xb1, 0x07, v).length;
    expect(moved).toBeGreaterThan(3);
  });
  it('buttons, pads and jog wheels have no position', () => {
    const d = new Flx4Decoder();
    for (const m of [[0x90, 0x0b, 0x7f], [0x97, 0x03, 0x7f], [0xb0, 0x22, 0x43]]) expect(positionsIn(d.decode(m)!)).toEqual([]);
  });
});
