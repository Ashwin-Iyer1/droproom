/**
 * Tag-based clip library and musical frame sampler.
 * Clips are picked by tag, energy and sex, never by name. Tags must match exactly: a fuzzy match once turned "bouncer" into "bounce"
 * and gave the security staff raised arms.
 */
import type { CrowdClip } from '../core/crowd-format';
import { CROWD_BONE_COUNT, CROWD_ROW_FLOATS } from '../core/crowd-format';

/** What the choreography asks for */
export type ClipGoal =
  | 'idle' | 'tired' | 'talk' | 'drink' | 'shrug' | 'nod' | 'sway' | 'hug' | 'lookUp'
  | 'bounce' | 'twoStep' | 'groove' | 'grooveHard' | 'float'
  | 'clap' | 'clapFast' | 'applause' | 'armWave' | 'handsUp' | 'riseUp' | 'reachUp' | 'fistPump' | 'crouch' | 'stutterHop'
  | 'jump' | 'jumpWild' | 'headbang'
  | 'phone' | 'phoneTorch' | 'point' | 'wave' | 'heart' | 'cheer' | 'wince' | 'handsOnHead'
  | 'leanBarrier' | 'barrierDrive' | 'balconyRail' | 'shoulderRide' | 'carry' | 'security';

interface GoalSpec {
  /** the first tag that has any clip wins */
  tags: readonly string[];
  /** clips that also carry one of these are left out as long as something else remains */
  avoid?: readonly string[];
  energy: number;
}

const GOAL_SPECS: Record<ClipGoal, GoalSpec> = {
  idle: { tags: ['idle', 'sway', 'nod'], energy: 0.1 },
  tired: { tags: ['tired', 'idle'], energy: 0.04 },
  talk: { tags: ['talk', 'idle'], energy: 0.17 },
  drink: { tags: ['drink', 'talk', 'idle'], energy: 0.16 },
  shrug: { tags: ['shrug', 'idle'], energy: 0.18 },
  nod: { tags: ['nod', 'sway', 'idle'], energy: 0.22 },
  sway: { tags: ['sway', 'nod', 'idle'], energy: 0.27 },
  hug: { tags: ['hug', 'sway', 'idle'], energy: 0.2 },
  lookUp: { tags: ['lookup', 'idle'], energy: 0.3 },
  bounce: { tags: ['bounce', 'groove'], avoid: ['handsup', 'jump', 'superfan'], energy: 0.53 },
  twoStep: { tags: ['twostep', 'groove', 'bounce'], avoid: ['superfan', 'handsup'], energy: 0.55 },
  groove: { tags: ['groove', 'bounce'], avoid: ['superfan', 'handsup'], energy: 0.55 },
  grooveHard: { tags: ['groovehard', 'twostep', 'groove', 'bounce'], avoid: ['superfan'], energy: 0.8 },
  float: { tags: ['float', 'armwave', 'sway'], energy: 0.4 },
  clap: { tags: ['clap', 'applause', 'bounce'], energy: 0.65 },
  clapFast: { tags: ['clap', 'applause', 'bounce'], energy: 0.8 },
  applause: { tags: ['applause', 'clap', 'cheer'], energy: 0.6 },
  armWave: { tags: ['armwave', 'sway'], energy: 0.4 },
  handsUp: { tags: ['handsup', 'cheer', 'bounce'], avoid: ['jump', 'reach'], energy: 0.8 },
  riseUp: { tags: ['reach', 'handsup'], energy: 0.72 },
  reachUp: { tags: ['reach', 'handsup', 'cheer'], energy: 0.72 },
  fistPump: { tags: ['fistpump', 'handsup', 'bounce'], avoid: ['superfan'], energy: 0.86 },
  crouch: { tags: ['crouch', 'idle'], energy: 0.44 },
  stutterHop: { tags: ['stutterhop', 'bounce', 'jump'], avoid: ['handsup'], energy: 0.6 },
  jump: { tags: ['jump', 'handsup', 'bounce'], energy: 0.94 },
  jumpWild: { tags: ['superfan', 'jump', 'handsup'], energy: 0.97 },
  headbang: { tags: ['headbang', 'jump', 'bounce'], energy: 0.92 },
  phone: { tags: ['phone', 'idle'], energy: 0.24 },
  phoneTorch: { tags: ['torch', 'phonetorch', 'phone', 'sway'], energy: 0.32 },
  point: { tags: ['point', 'reach', 'fistpump', 'cheer'], energy: 0.69 },
  wave: { tags: ['wave', 'armwave', 'cheer'], energy: 0.48 },
  heart: { tags: ['heart', 'wave', 'cheer'], energy: 0.4 },
  cheer: { tags: ['cheer', 'handsup', 'jump'], energy: 0.88 },
  wince: { tags: ['earscovered', 'wince', 'shrug', 'idle'], energy: 0.22 },
  handsOnHead: { tags: ['shock', 'handsonhead', 'cheer'], energy: 0.63 },
  leanBarrier: { tags: ['barrier', 'leanbarrier', 'nod', 'idle'], energy: 0.4 },
  barrierDrive: { tags: ['barrier', 'leanbarrier', 'bounce'], energy: 0.62 },
  balconyRail: { tags: ['balcony', 'barrier', 'leanbarrier', 'idle'], energy: 0.25 },
  shoulderRide: { tags: ['rider', 'shoulderride', 'handsup', 'cheer', 'jump'], energy: 0.89 },
  carry: { tags: ['carrier', 'bounce', 'idle'], energy: 0.55 },
  security: { tags: ['security', 'idle', 'nod', 'sway'], energy: 0.04 },
};

/** places in the array that ClipLibrary.sample() works on */
export const FRAME_A = 0, FRAME_B = 1, FRACTION = 2, CLOCK = 3, REAL = 4;

/** people of similar energy choose between this many clips */
const CHOICE = 4;
const normalise = (tag: string): string => tag.toLowerCase().replace(/[^a-z0-9]/g, '');

export class ClipLibrary {
  readonly clips: readonly CrowdClip[];
  readonly fps: number;
  private readonly pools: Record<'f' | 'm', Record<ClipGoal, Int16Array>>;
  // flat copies for the sampler, which runs up to four times per person and frame
  private readonly first: Float32Array;
  private readonly frames: Float32Array;
  private readonly beats: Float32Array;
  private readonly loops: Uint8Array;
  private readonly energy: Float32Array;
  private readonly data: Float32Array | null;

  constructor(clips: readonly CrowdClip[], fps: number, data: Float32Array | null = null) {
    this.clips = clips;
    this.fps = Math.max(1, fps);
    this.pools = { f: this.buildPools('f'), m: this.buildPools('m') };
    this.first = Float32Array.from(clips, (c) => c.firstFrame);
    this.frames = Float32Array.from(clips, (c) => Math.max(1, c.frames));
    this.beats = Float32Array.from(clips, (c) => c.beats);
    this.loops = Uint8Array.from(clips, (c) => (c.loop ? 1 : 0));
    this.energy = Float32Array.from(clips, (c) => c.energy);
    this.data = data;
  }

  private buildPools(sex: 'f' | 'm'): Record<ClipGoal, Int16Array> {
    const usable = this.clips
      .map((c, index) => ({ index, energy: c.energy, tags: c.tags.map(normalise), ok: c.frames > 0 && (c.sex === 'any' || c.sex === sex) }))
      .filter((c) => c.ok);
    const out = {} as Record<ClipGoal, Int16Array>;
    for (const goal of Object.keys(GOAL_SPECS) as ClipGoal[]) {
      const spec = GOAL_SPECS[goal];
      let found: typeof usable = [];
      for (const tag of spec.tags) {
        found = usable.filter((c) => c.tags.includes(tag));
        if (found.length > 0) break;
      }
      const clean = spec.avoid ? found.filter((c) => !c.tags.some((t) => spec.avoid!.includes(t))) : found;
      if (clean.length > 0) found = clean;
      // nothing fits: the clip with the closest energy is the least wrong one
      if (found.length === 0) {
        const distance = (c: { energy: number }) => Math.abs(c.energy - spec.energy);
        found = usable.slice().sort((a, b) => distance(a) - distance(b)).slice(0, 1);
      }
      out[goal] = Int16Array.from(found.slice().sort((a, b) => a.energy - b.energy), (c) => c.index);
    }
    return out;
  }

  /**
   * One of the clips for this goal whose energy is close to the wanted one. The same person and variant always gets the same clip,
   * so nobody flickers between moves.
   */
  pick(goal: ClipGoal, sex: 'f' | 'm', variant: number, energy = GOAL_SPECS[goal].energy): number {
    const pool = this.pools[sex][goal];
    const n = pool.length;
    if (n === 0) return 0;
    if (n <= CHOICE) return pool[(variant >>> 0) % n];
    let at = 0;
    while (at < n - 1 && this.energy[pool[at]] < energy) at++;
    const from = Math.max(0, Math.min(n - CHOICE, at - (CHOICE >> 1)));
    return pool[from + ((variant >>> 0) % CHOICE)];
  }

  /** Where the clip puts the pelvis at a moment of its loop, in hip heights. Without clip data: standing */
  root(clipIndex: number, clock: number, out: Float32Array): void {
    out[0] = 0;
    out[1] = 0.96;
    out[2] = 0;
    if (this.data === null) return;
    const n = this.frames[clipIndex];
    const cycle = clock / Math.max(1, this.beats[clipIndex]);
    const f = (cycle - Math.floor(cycle)) * n;
    const a = Math.min(n - 1, Math.floor(f));
    const b = a + 1 >= n ? 0 : a + 1;
    const oa = (this.first[clipIndex] + a) * CROWD_ROW_FLOATS + CROWD_BONE_COUNT * 4;
    const ob = (this.first[clipIndex] + b) * CROWD_ROW_FLOATS + CROWD_BONE_COUNT * 4;
    for (let k = 0; k < 3; k++) out[k] = this.data[oa + k] + (this.data[ob + k] - this.data[oa + k]) * (f - a);
  }

  /**
   * Which two rows to blend at out[CLOCK] beats (out[REAL] seconds for clips without a beat). Beat clips have frame 0 on the beat.
   * Numbers go in and out through the array, so that no call creates garbage: this runs up to four times per person and frame.
   */
  sample(clipIndex: number, out: Float64Array): void {
    const n = this.frames[clipIndex];
    const beats = this.beats[clipIndex];
    const cycle = beats > 0 ? out[CLOCK] / beats : (out[REAL] * this.fps) / n;
    let a: number;
    let b: number;
    let f: number;
    if (this.loops[clipIndex] === 1) {
      f = (cycle - Math.floor(cycle)) * n;
      a = Math.min(n - 1, Math.floor(f));
      b = a + 1 >= n ? 0 : a + 1;
    } else {
      f = (cycle < 0 ? 0 : cycle > 1 ? 1 : cycle) * (n - 1);
      a = Math.floor(f);
      b = Math.min(n - 1, a + 1);
    }
    out[FRAME_A] = this.first[clipIndex] + a;
    out[FRAME_B] = this.first[clipIndex] + b;
    out[FRACTION] = f - a;
  }
}
