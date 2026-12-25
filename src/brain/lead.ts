/**
 * LEAD: which of the two records tells the story?
 *
 * During a mix both decks are loud. The crowd follows the record that drives the room: the one that builds up to the next drop, otherwise the
 * one with the bass. A DJ who works with the crossfader says with it where to go.
 * A record that is cut away for a moment goes on turning in silence. While the crowd is waiting for its drop, or has just got it, it keeps the lead.
 */
import type { DeckIndex } from '../core/types';
import type { DeckTracker } from './deck-tracker';
import { nextDrop } from './track-structure';
import { smoothstep } from './util';

/** share of the low end that survives the EQ knob (0 = killed) */
export const lowThrough = (low: number): number => (low >= 0 ? 1 : Math.pow(1 + low, 1.5));
/** share of the low end that survives the colour filter turned right (high-pass) */
export const highPassThrough = (cfx: number): number => 1 - smoothstep(0.1, 0.6, cfx);

/** drops weaker than this are no reason to follow a record */
const SURE_DROP = 0.45;
/** everybody waits for a drop that is so close, beats */
const SOON = 16;
/** a drop holds the room on its record for so long, beats */
const FRESH = 32;
/** how much both count against a record that just runs */
const THRILL = 1.5;
/** a record that is cut away for less than this keeps the lead, beats */
const PATIENCE = 4;
/** a deck quieter than this is not heard */
const GONE = 0.12;
/** a fader on its way: after this nobody has to wait any longer to see where it stops, beats */
const ON_ITS_WAY = 0.75;

/** beats until the drop this record is building up to, Infinity = it is not */
function untilDrop(d: DeckTracker): number {
  const beat = d.gridBeat(), drop = beat !== null && d.structure ? nextDrop(d.structure, beat) : null;
  return drop && drop.strength >= SURE_DROP && beat! >= drop.buildFrom ? drop.beat - beat! : Infinity;
}
/** beats since its last drop */
function sinceDrop(d: DeckTracker): number {
  const beat = d.gridBeat(), drop = beat !== null ? d.structure?.drops.findLast((x) => x.strength >= SURE_DROP && x.beat <= beat) : undefined;
  return drop ? beat! - drop.beat : Infinity;
}

export class Lead {
  deck: DeckIndex = 0;
  /** 0 = only deck 1 counts, 1 = only deck 2 */
  blend = 0.5;
  /** beats since another record took over */
  since = Infinity;

  /** beats the leading record has been turning unheard */
  private cutFor = 0;
  /** beats each deck has been heard without a break */
  private readonly heardFor: [number, number] = [0, 0];
  private rival: DeckIndex | null = null;
  /** beats the other record has counted for more while both could be heard */
  private rivalFor = 0;
  private crossfaderRest = NaN;
  private crossfaderMoved = -99;

  /** returns the deck that suddenly counts for more than the leading one, also when the lead does not change yet. Otherwise null */
  update(decks: readonly [DeckTracker, DeckTracker], audible: readonly [number, number], crossfader: number, now: number, beats: number): DeckIndex | null {
    this.since += beats;
    for (const i of [0, 1] as const) this.heardFor[i] = audible[i] > GONE ? this.heardFor[i] + beats : 0;
    this.cutFor = audible[this.deck] < GONE ? this.cutFor + beats : 0;
    if (Math.abs(crossfader - this.crossfaderRest) > 0.15) { this.crossfaderMoved = now; this.crossfaderRest = crossfader; }
    else if (Number.isNaN(this.crossfaderRest)) this.crossfaderRest = crossfader;
    if (audible[0] + audible[1] < 0.02) return null;

    const pointing = now - this.crossfaderMoved < 12;
    const claim = (i: DeckIndex): number => {
      const d = decks[i], { low, cfx } = d.raw, away = Math.min(1, Math.max(0, i === 0 ? crossfader : -crossfader));
      const open = lowThrough(low) * highPassThrough(cfx), beat = d.gridBeat(), s = d.structure;
      const thrill = audible[i] > 0.3 && open > 0.5 && (untilDrop(d) <= SOON || sinceDrop(d) < FRESH);
      const bass = thrill || !s || beat === null ? 1 : s.drive[Math.min(s.beats - 1, Math.max(0, Math.floor(beat)))];
      return audible[i] * (0.35 + 0.65 * open * bass) * (thrill ? THRILL : 1) * (pointing ? 0.2 + 0.8 * Math.cos((away * Math.PI) / 2) : 1);
    };
    const one = claim(0), two = claim(1);
    this.blend = two / (one + two);
    const next: DeckIndex = this.blend > (this.deck === 0 ? 0.56 : 0.44) ? 1 : 0;
    if (next === this.deck) { this.rival = null; return null; }
    const sudden = this.rival !== next;
    this.rival = next;
    this.rivalFor = sudden || this.cutFor > 0 ? 0 : this.rivalFor + beats;
    if (!this.keeps(decks[this.deck], decks[next], next)) {
      this.deck = next;
      this.since = this.cutFor = 0;
      this.rival = null;
    }
    return sudden ? next : null;
  }

  private keeps(lead: DeckTracker, other: DeckTracker, next: DeckIndex): boolean {
    if (this.cutFor > PATIENCE || !lead.playing) return false;
    // the DJ has cut to the drop of the other record
    if (untilDrop(other) <= PATIENCE || sinceDrop(other) < 1.3) return false;
    if (this.cutFor === 0) return this.rivalFor < ON_ITS_WAY;
    // a record that was there all the time is nothing new. One that comes in with this cut may be the release everybody was waiting for
    return sinceDrop(lead) < FRESH || (untilDrop(lead) < Infinity && this.heardFor[next] - this.cutFor > PATIENCE);
  }
}
