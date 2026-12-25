/**
 * DDJ-FLX4 MIDI. Windows gives the port to one program at a time, so there it is used only while rekordbox is not running. A Mac lets
 * everybody listen: there it is used all the time.
 * Message numbers: official AlphaTheta "DDJ-FLX4 List of MIDI messages", see docs/reference.
 */
import type { RbDeckDelta } from '../core/bridge-protocol';
import type { DeckIndex, LoopButton } from '../core/types';

export type Flx4Control =
  | { kind: 'deck'; deck: DeckIndex; delta: RbDeckDelta }
  | { kind: 'mixer'; crossfader?: number; fxDepth?: number }
  | { kind: 'button'; deck: DeckIndex; name: 'play' | 'cue' | 'sync' | 'shift' | 'loopIn' | 'loopOut' | 'beatLoop' | 'load'; down: boolean }
  | { kind: 'pad'; deck: DeckIndex; bank: number; pad: number; down: boolean; shift: boolean }
  | { kind: 'fx'; down: boolean }
  /** ticks > 0 = clockwise. `top` = hand on the platter surface (scratching) */
  | { kind: 'jog'; deck: DeckIndex; ticks: number; top: boolean }
  | { kind: 'jogTouch'; deck: DeckIndex; down: boolean }
  | { kind: 'trim'; deck: DeckIndex; value: number }
  | { kind: 'tempo'; deck: DeckIndex; value: number };

/**
 * While we hold the port, the FLX4 reports every knob and fader several times per second, moved or not.
 * This keeps the positions and tells real movements from repetitions.
 */
export class Flx4Panel {
  /** name of the control -> last position that counted as a movement. Deck controls are called `0.hi`, `1.fader`, … */
  readonly positions = new Map<string, number>();

  /** the names of the controls the DJ moved with this message. The first report of a control only says where it stands */
  moved(values: ReadonlyArray<readonly [string, number]>): string[] {
    const out: string[] = [];
    for (const [name, value] of values) {
      const before = this.positions.get(name);
      // the two halves of a value arrive one after the other, together they are up to 0.016 apart
      if (before !== undefined && Math.abs(value - before) < 0.02) continue;
      this.positions.set(name, value);
      if (before !== undefined) out.push(name);
    }
    return out;
  }
}

/** knobs and faders in a message as [name, position], empty for buttons, pads and jog wheels */
export function positionsIn(c: Flx4Control): Array<[string, number]> {
  if (c.kind === 'deck') return (['hi', 'mid', 'low', 'cfx', 'fader'] as const).flatMap((k) => (c.delta[k] === undefined ? [] : [[`${c.deck}.${k}`, c.delta[k]] as [string, number]]));
  if (c.kind === 'mixer') return (['crossfader', 'fxDepth'] as const).flatMap((k) => (c[k] === undefined ? [] : [[k, c[k]] as [string, number]]));
  if (c.kind === 'tempo' || c.kind === 'trim') return [[`${c.deck}.${c.kind}`, c.value]];
  return [];
}

const BUTTONS: Record<number, 'play' | 'cue' | 'sync' | 'shift' | 'loopIn' | 'loopOut' | 'beatLoop'> = {
  0x0b: 'play', 0x0c: 'cue', 0x58: 'sync', 0x3f: 'shift', 0x10: 'loopIn', 0x11: 'loopOut', 0x4d: 'beatLoop',
};
const EQ: Record<number, 'hi' | 'mid' | 'low'> = { 0x07: 'hi', 0x0b: 'mid', 0x0f: 'low' };

/** the pads in rekordbox's modes BEAT JUMP and BEAT LOOP, beats */
export const JUMP_PADS = [-1, 1, -2, 2, -4, 4, -8, 8];
export const LOOP_PADS = [0.25, 0.5, 1, 2, 4, 8, 16, 32];
export const BEAT_JUMP = 2, BEAT_LOOP = 6;

const LOOP_BUTTONS: Partial<Record<string, LoopButton>> = { loopIn: 'in', loopOut: 'out', beatLoop: '4 beat/exit' };

/** the loop button that was pressed with this message, or null */
export function loopButton(c: Flx4Control): LoopButton | null {
  if (c.kind === 'button') return (c.down && LOOP_BUTTONS[c.name]) || null;
  return c.kind === 'pad' && c.down && !c.shift && c.bank === BEAT_LOOP ? LOOP_PADS[c.pad] : null;
}

export class Flx4Decoder {
  /** high bytes of the 14-bit controls, waiting for their low byte */
  private readonly high = new Map<number, number>();

  /** 14-bit value 0..1, or null while only half of it arrived. Works for controllers that send the high byte first */
  private fine(channel: number, cc: number, value: number): { cc: number; value: number } | null {
    const isLow = cc >= 0x20 && cc < 0x40;
    const base = isLow ? cc - 0x20 : cc;
    const key = (channel << 8) | base;
    if (!isLow) { this.high.set(key, value); return { cc: base, value: ((value << 7) | (value === 127 ? 127 : 0)) / 16383 }; }
    const high = this.high.get(key);
    return high === undefined ? null : { cc: base, value: ((high << 7) | value) / 16383 };
  }

  decode(data: readonly number[]): Flx4Control | null {
    const [status, d1, d2 = 0] = data;
    if (status === undefined || d1 === undefined) return null;
    const type = status & 0xf0, channel = status & 0x0f;
    if (type === 0xb0) return this.controlChange(channel, d1, d2);
    if (type === 0x90 || type === 0x80) return this.note(channel, d1, type === 0x90 && d2 > 0);
    return null;
  }

  private controlChange(channel: number, cc: number, value: number): Flx4Control | null {
    if (channel <= 1) {
      const deck = channel as DeckIndex;
      // relative jog wheel messages share the number range of the low bytes, so they come first
      if (cc === 0x21 || cc === 0x22 || cc === 0x23 || cc === 0x29) return { kind: 'jog', deck, ticks: value - 0x40, top: cc === 0x22 || cc === 0x29 };
      const f = this.fine(channel, cc, value);
      if (!f) return null;
      const centred = f.value * 2 - 1;
      const eq = EQ[f.cc];
      if (eq) return { kind: 'deck', deck, delta: { [eq]: centred } };
      if (f.cc === 0x13) return { kind: 'deck', deck, delta: { fader: f.value } };
      if (f.cc === 0x04) return { kind: 'trim', deck, value: centred };
      if (f.cc === 0x00) return { kind: 'tempo', deck, value: centred };
      return null;
    }
    if (channel === 6) {
      const f = this.fine(channel, cc, value);
      if (!f) return null;
      if (f.cc === 0x17 || f.cc === 0x18) return { kind: 'deck', deck: f.cc === 0x17 ? 0 : 1, delta: { cfx: f.value * 2 - 1 } };
      if (f.cc === 0x1f) return { kind: 'mixer', crossfader: f.value * 2 - 1 };
      return null;
    }
    if (channel === 4 || channel === 5) {
      const f = this.fine(channel, cc, value);
      if (f?.cc === 0x02) return { kind: 'mixer', fxDepth: f.value };
    }
    return null;
  }

  private note(channel: number, note: number, down: boolean): Flx4Control | null {
    if (channel <= 1) {
      const deck = channel as DeckIndex;
      if (note === 0x36 || note === 0x67) return { kind: 'jogTouch', deck, down };
      const name = BUTTONS[note];
      return name ? { kind: 'button', deck, name, down } : null;
    }
    if (channel === 6 && (note === 0x46 || note === 0x47)) return { kind: 'button', deck: note === 0x46 ? 0 : 1, name: 'load', down };
    if (channel >= 7 && channel <= 10) {
      const pad = note & 0x0f;
      if (pad > 7) return null;
      return { kind: 'pad', deck: channel <= 8 ? 0 : 1, bank: note >> 4, pad, down, shift: channel === 8 || channel === 10 };
    }
    if ((channel === 4 || channel === 5) && (note === 0x47 || note === 0x43)) return { kind: 'fx', down };
    return null;
  }
}
