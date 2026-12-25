/**
 * TRACK STRUCTURE: where are the drops, build-ups and breakdowns of a track?
 *
 * rekordbox's phrase labels alone are not reliable enough ("Up", "Chorus" ...), but the boundaries are, and its waveform data tells
 * us how much bass every single beat has. A drop is a beat where the low end comes back hard after being thin, ideally on a phrase
 * boundary. The weights below were tuned by eye against ~1,000 analysed club tracks.
 *
 * All beat numbers in the result are 0-based indices into the track's beat grid.
 */
import type { Section } from '../core/types';
import type { PhraseKind, TrackMsg } from '../core/bridge-protocol';

export interface PlannedDrop {
  beat: number;
  /** 0.25 (little lift) .. 1 (huge) */
  strength: number;
  /** first beat of the build-up in front of it */
  buildFrom: number;
}

export interface Segment { start: number; end: number; section: Section }

export interface TrackStructure {
  beats: number;
  drops: PlannedDrop[];
  segments: Segment[];
  /** phrase start beats, ascending */
  phraseStarts: number[];
  /** expected bass per beat, 0..1 */
  bass: Float32Array;
  /** the same for the eight beats before or after, whichever has more: does the record drive the room here? A fill of one beat changes nothing */
  drive: Float32Array;
  /** expected loudness per beat, 0..1 */
  level: Float32Array;
}

const MIN_DROP_DISTANCE = 24;
const DROP_BEATS = 64;

class RunningSum {
  private readonly sums: Float64Array;
  constructor(values: ArrayLike<number>) {
    this.sums = new Float64Array(values.length + 1);
    for (let i = 0; i < values.length; i++) this.sums[i + 1] = this.sums[i] + values[i];
  }
  /** mean over [from, to), clipped to the track */
  mean(from: number, to: number): number {
    const a = Math.max(0, from), b = Math.min(this.sums.length - 1, to);
    return b > a ? (this.sums[b] - this.sums[a]) / (b - a) : 0;
  }
}

function quantile(values: ArrayLike<number>, q: number): number {
  const v = Float64Array.from(values).sort();
  return v.length ? v[Math.min(v.length - 1, Math.floor(q * v.length))] : 0;
}

/** how much a phrase change hints at a drop */
function labelBonus(previous: PhraseKind, next: PhraseKind): number {
  if (next === 'chorus' && previous !== 'chorus') return previous === 'up' || previous === 'down' || previous === 'bridge' ? 0.16 : 0.1;
  if (next === 'up' && previous === 'down') return 0.05;
  return 0.03;
}

/** per-beat curve, or the coarse overview resampled when the detailed data is missing */
function perBeat(track: TrackMsg, detailed: number[], overview: number[]): Float32Array {
  const n = track.beats.t.length;
  const out = new Float32Array(n);
  if (detailed.length >= n - 1) {
    for (let i = 0; i < n; i++) out[i] = detailed[Math.min(i, detailed.length - 1)];
  } else if (overview.length > 1 && track.durationSec > 0) {
    for (let i = 0; i < n; i++) {
      const p = (track.beats.t[i] / track.durationSec) * (overview.length - 1);
      const k = Math.min(overview.length - 2, Math.max(0, Math.floor(p)));
      out[i] = overview[k] + (overview[k + 1] - overview[k]) * Math.min(1, Math.max(0, p - k));
    }
  }
  return out;
}

function findDrops(n: number, barPosition: number[], phraseStarts: number[], kinds: PhraseKind[], bass: RunningSum, level: RunningSum): Array<{ beat: number; strength: number }> {
  const bonus = new Map<number, number>();
  for (let i = 1; i < phraseStarts.length; i++) bonus.set(phraseStarts[i], labelBonus(kinds[i - 1], kinds[i]));
  const anchor = phraseStarts[1] ?? 0;

  const found: Array<{ beat: number; score: number }> = [];
  for (let b = 12; b <= n - 16; b++) {
    const onBar = barPosition[b] === 1 || bonus.has(b);
    const after = Math.min(bass.mean(b, b + 4), bass.mean(b, b + 16));
    if (after <= 0.5) continue;
    const before = Math.min(bass.mean(b - 8, b), bass.mean(b - 16, b) * 0.9 + 0.05);
    const gap = bass.mean(b - 2, b);
    const jump = after - before;
    // some grids have beat 1 in the wrong place: accept other beats too if the bass switches on sharply
    if (!onBar && !(jump > 0.45 && bass.mean(b, b + 1) - bass.mean(b - 1, b) > 0.35)) continue;
    const label = Math.max(bonus.get(b - 1) ?? 0, bonus.get(b) ?? 0, bonus.get(b + 1) ?? 0);
    const isDrop = jump > 0.28 || (jump > 0.1 && label >= 0.1 && after - gap > 0.25);
    if (!isDrop) continue;
    const offset = (((b - anchor) % 16) + 16) % 16;
    const grid = (offset === 0 ? 0.06 : offset === 8 ? 0.03 : 0) + (onBar ? 0.08 : 0);
    const louder = level.mean(b, b + 16) - level.mean(b - 8, b);
    found.push({ beat: b, score: jump + label + grid + 0.12 * Math.max(0, after - gap) + 0.15 * louder });
  }

  found.sort((x, y) => y.score - x.score);
  const kept: typeof found = [];
  for (const f of found) if (kept.every((k) => Math.abs(k.beat - f.beat) >= MIN_DROP_DISTANCE)) kept.push(f);
  return kept
    .sort((x, y) => x.beat - y.beat)
    .map((k) => ({ beat: k.beat, strength: Math.min(1, Math.max(0.25, (k.score - 0.28) / 0.75)) }));
}

/**
 * rekordbox sometimes puts beat 1 of the bar one beat too early or too late, and then the drop would hit a beat away from the bass.
 * The drop is where bass and loudness really step up.
 */
function stepUp(beat: number, bass: Float32Array, level: Float32Array): number {
  const louder = (b: number): number => level[b] - level[b - 1], deeper = (b: number): number => bass[b] - bass[b - 1];
  const step = (b: number): number => deeper(b) + 0.8 * louder(b), here = step(beat);
  if (step(beat + 1) > Math.max(0.6, 2 * here) && bass[beat] < 0.55) return beat + 1;
  if (step(beat - 1) > Math.max(0.9, 3 * here) && bass[beat - 1] > 0.8 && here < 0.15) return beat - 1;
  return beat;
}

/** the build-up starts where the energy turns upwards inside the thin part before the drop */
function findBuildStart(drop: number, previousDrop: number, bass: RunningSum, level: RunningSum): number {
  const limit = Math.max(previousDrop + 16, drop - 32, 0);
  // walk back over the part without real bass
  let thin = drop;
  while (thin - 4 >= limit && bass.mean(thin - 4, thin) < 0.6) thin -= 4;
  const length = drop - thin;
  if (length <= 8) return Math.max(limit, drop - 8);
  let best = drop - Math.min(16, length), bestRise = -Infinity;
  for (let b = thin; b <= drop - 8; b += 4) {
    const rise = level.mean(b, drop) - level.mean(Math.max(limit, b - 16), b) + (drop - b) * 0.003;
    if (rise > bestRise) { bestRise = rise; best = b; }
  }
  return best;
}

export function analyseTrack(track: TrackMsg): TrackStructure | null {
  const n = track.beats.t.length;
  if (n < 48) return null;
  const rawBass = perBeat(track, track.perBeat.low, track.wave.low);
  const level = perBeat(track, track.perBeat.level, track.wave.level);
  const peak = Math.max(quantile(rawBass, 0.9), 1e-6);
  const bass = rawBass.map((v) => Math.min(1, v / peak));
  const bassSum = new RunningSum(bass), levelSum = new RunningSum(level);

  const phrases = track.phrases.length ? track.phrases : [{ beat: 1, endBeat: n, kind: 'unknown' as PhraseKind, label: '' }];
  const phraseStarts = phrases.map((p) => Math.min(n - 1, Math.max(0, p.beat - 1)));
  const kinds = phrases.map((p) => p.kind);

  const raw = findDrops(n, track.beats.n, phraseStarts, kinds, bassSum, levelSum).map((d) => ({ ...d, beat: stepUp(d.beat, bass, level) }));
  const drops: PlannedDrop[] = raw.map((d, i) => ({ ...d, buildFrom: findBuildStart(d.beat, raw[i - 1]?.beat ?? -16, bassSum, levelSum) }));

  // label every beat, then join equal neighbours
  const labels = new Array<Section>(n);
  let dropIndex = -1;
  let calm = 0;
  for (let b = 0; b < n; b++) {
    if (drops[dropIndex + 1]?.beat === b) dropIndex++;
    const last = drops[dropIndex], next = drops[dropIndex + 1];
    const phrase = kinds[Math.max(0, phraseStarts.findLastIndex((s) => s <= b))];
    const thin = bassSum.mean(b, b + 8) < 0.42 && bass[b] < 0.6;
    calm = thin ? calm + 1 : 0;
    const sinceDrop = last ? b - last.beat : Infinity;
    if (next && b >= next.buildFrom) labels[b] = 'buildup';
    else if (sinceDrop < DROP_BEATS && calm < 4 && (last?.strength ?? 0) > 0.3) labels[b] = 'drop';
    else if (!next && phrase === 'outro' && sinceDrop > 32) labels[b] = 'outro';
    else if (thin) labels[b] = b < 32 && phrase === 'intro' ? 'intro' : 'breakdown';
    else labels[b] = phrase === 'intro' && !last ? 'intro' : 'groove';
  }
  const segments: Segment[] = [];
  for (let b = 0; b < n; b++) {
    const s = segments[segments.length - 1];
    if (s && s.section === labels[b]) s.end = b + 1;
    else segments.push({ start: b, end: b + 1, section: labels[b] });
  }
  // swallow slivers shorter than 4 beats, except build-ups
  for (let i = segments.length - 2; i > 0; i--) {
    if (segments[i].end - segments[i].start < 4 && segments[i].section !== 'buildup') {
      segments[i - 1].end = segments[i].end;
      segments.splice(i, 1);
    }
  }
  return { beats: n, drops, segments, phraseStarts, bass, drive: bass.map((_, b) => Math.max(bassSum.mean(b - 8, b), bassSum.mean(b, b + 8))), level };
}

export function sectionAtBeat(structure: TrackStructure, beat: number): Segment | null {
  // before the first beat counts as the first segment, after the last beat as the last one
  const b = Math.min(structure.beats - 1, Math.max(0, Math.floor(beat)));
  for (const s of structure.segments) if (b >= s.start && b < s.end) return s;
  return null;
}

export function nextDrop(structure: TrackStructure, beat: number): PlannedDrop | null {
  for (const d of structure.drops) if (d.beat > beat) return d;
  return null;
}
