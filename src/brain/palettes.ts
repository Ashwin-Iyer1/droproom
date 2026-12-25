/**
 * Chooses the colours of the moment: a new look on every drop, cool colours in breakdowns, slow changes in long grooves.
 * With a gradient picked by the DJ the same moments change the look, but only between its two colours.
 */
import { PALETTES, blendPalette, clonePalette, gradientLooks, type Gradient } from '../core/palettes';
import type { Palette, ShowEvent } from '../core/types';
import { hashString, seeded } from './util';

/** colours to choose from, and which of them suit the calm and the hard parts */
interface Choice { looks: readonly Palette[]; calm: readonly number[]; hard: readonly number[] }

const index = (names: string[]) => names.map((n) => PALETTES.findIndex((p) => p.name === n)).filter((i) => i >= 0);
const MUSIC: Choice = {
  looks: PALETTES,
  calm: index(['Arctic', 'Ultraviolet', 'Lagoon', 'Sunset', 'Emerald']),
  hard: index(['Infrared', 'Magenta', 'Acid', 'Ultraviolet', 'Gold', 'Whiteout', 'Lagoon', 'Emerald']),
};

export class PaletteDirector {
  private random = seeded(7);
  private choice = MUSIC;
  private current = 0;
  private target: Palette = clonePalette(PALETTES[0]);
  private speed = 2;
  private beatsSinceChange = 0;
  private started = false;

  /** every track gets its own sequence of looks */
  seedFrom(title: string): void { if (title) this.random = seeded(hashString(title)); }

  /** stay between two colours. null = the colours follow the music */
  setGradient(gradient: Gradient | null): void {
    const before = this.choice;
    this.choice = gradient ? { looks: gradientLooks(gradient), calm: [2, 3], hard: [0, 1] } : MUSIC;
    // moving one colour of the same gradient does not change which part of it is lit
    if (before === MUSIC || !gradient) this.current = 0;
    this.target = this.choice.looks[this.current];
    this.speed = 0.3;
  }

  private pick(from: readonly number[], seconds: number): void {
    const options = from.filter((i) => i !== this.current);
    this.current = options[Math.floor(this.random() * options.length)] ?? 0;
    this.target = this.choice.looks[this.current];
    this.speed = seconds;
    this.beatsSinceChange = 0;
  }

  onEvent(e: ShowEvent): void {
    const { calm, hard } = this.choice;
    if (e.type === 'drop') this.pick(hard, 0.06);
    else if (e.type === 'breakdown') this.pick(calm, 1.8);
    else if (e.type === 'start') this.pick(calm, 0.5);
    else if (e.type === 'cut' || e.type === 'transitionEnd') this.pick(hard, 0.12);
    else if (e.type === 'phrase' && this.beatsSinceChange >= 64) this.pick(hard, 1.2);
  }

  update(palette: Palette, beats: number, dt: number): void {
    this.beatsSinceChange += beats;
    blendPalette(palette, this.target, this.started ? 1 - Math.exp(-dt / Math.max(0.02, this.speed * 0.5)) : 1);
    this.started = true;
  }
}
