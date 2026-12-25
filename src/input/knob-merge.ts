/**
 * THE SAME KNOB TWICE: on a Mac the FLX4 tells every movement at once, and the window of rekordbox shows it a moment later. The late
 * value would pull a moving knob back, so while the FLX4 talks about a control, the window has to wait. When the hand has let go, the
 * word of the window counts: rekordbox also knows about the mouse, and where everything stood before Droproom was opened.
 */
import type { RbDeckDelta, RbMsg } from '../core/bridge-protocol';
import { positionsIn, type Flx4Control } from './flx4';

/** so long after the last word of the FLX4 the window is heard again, seconds */
const QUIET = 0.25;
const DECK = ['hi', 'mid', 'low', 'cfx', 'fader'] as const;
const MIXER = ['crossfader', 'fxDepth'] as const;

export type WindowValues = Pick<RbMsg, 'decks' | 'mixer'>;

export class KnobMerge {
  /** when the FLX4 last spoke about a control. The names are those of positionsIn: `0.hi`, `1.fader`, `crossfader`, … */
  private readonly spoke = new Map<string, number>();
  /** what the window said in the meantime */
  private readonly waiting = new Map<string, number>();

  /** a message of the FLX4. It is always used as it is */
  controller(c: Flx4Control, now: number): void {
    for (const [name] of positionsIn(c)) { this.spoke.set(name, now); this.waiting.delete(name); }
  }

  /** a message of the window without the values that have to wait */
  window<T extends WindowValues>(msg: T, now: number): T {
    const left = <V extends object, K extends keyof V & string>(values: V, keys: readonly K[], prefix: string): V => {
      let out = values;
      for (const key of keys) {
        const value = values[key] as number | undefined, name = prefix + key;
        if (value === undefined) continue;
        if (now - (this.spoke.get(name) ?? -Infinity) >= QUIET) { this.waiting.delete(name); continue; }
        this.waiting.set(name, value);
        if (out === values) out = { ...values };
        delete out[key];
      }
      return out;
    };
    const decks: [RbDeckDelta, RbDeckDelta] = [left(msg.decks[0], DECK, '0.'), left(msg.decks[1], DECK, '1.')];
    return { ...msg, decks, ...(msg.mixer ? { mixer: left(msg.mixer, MIXER, '') } : {}) };
  }

  /** the values that have waited long enough, or null. Ask often */
  due(now: number): WindowValues | null {
    let out: WindowValues | null = null;
    for (const [name, value] of this.waiting) {
      if (now - this.spoke.get(name)! < QUIET) continue;
      this.waiting.delete(name);
      out ??= { decks: [{}, {}], mixer: {} };
      const [deck, key] = name.split('.');
      Object.assign(key === undefined ? out.mixer! : out.decks[Number(deck)], { [key ?? deck]: value });
    }
    return out;
  }

  forget(): void { this.spoke.clear(); this.waiting.clear(); }
}
