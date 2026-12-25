/**
 * Pure, deterministic scheduling and crowd-behaviour brain.
 * Produces timed voice commands and continuous bed parameters with zero DOM/WebAudio coupling,
 * making timing accuracy, cooldowns, voice limits, and anti-repeat logic fully unit-testable.
 */
import type { Section, ShowEvent, ShowState } from '../core/types';
import type { DistanceLayer } from './room';
import { SAMPLE_ATTACK_OFFSET_SEC, SAMPLE_POOLS, type SampleCategory } from './samples';

export interface ScheduledVoice {
  readonly category: SampleCategory;
  readonly sampleId: string;
  /** AudioContext timestamp (seconds) when BufferSource.start() should fire */
  readonly startTime: number;
  /** Target musical/event timestamp (seconds) for diagnostics & testing */
  readonly targetTime: number;
  readonly gain: number;
  readonly pan: number;
  readonly layer: DistanceLayer;
  readonly playbackRate: number;
  readonly priority: number;
  /** Estimated duration (seconds) used for voice-budget tracking */
  readonly estDuration: number;
}

export interface BedTargets {
  readonly calmGain: number;
  readonly excitedGain: number;
  readonly confusedGain: number;
  /** Dynamic bed ducking multiplier (drops sharply on preDrop hush, gently on loud PA/roars) */
  readonly bedDuck: number;
  /** Gentle one-shot trim so cheers ride cleanly above the PA without masking */
  readonly oneshotDuck: number;
  /** Slow organic movement so loops never feel static */
  readonly calmPan: number;
  readonly excitedPan: number;
  readonly calmFilterHz: number;
  readonly excitedFilterHz: number;
  readonly calmRate: number;
  readonly excitedRate: number;
}

export const BEAT_CONFIDENCE_THRESHOLD = 0.3;
export const LOOKAHEAD_SEC = 0.12;
export const MAX_SIMULTANEOUS_VOICES = 14;

const CATEGORY_EST_DUR: Readonly<Record<SampleCategory, number>> = {
  roar: 6.4,
  cheer: 3.5,
  whoop: 1.4,
  whistle: 1.8,
  scream: 2.3,
  ooh: 2.8,
  aww: 2.9,
  groan: 3.3,
  applause: 5.5,
  clap_single: 0.14,
  clap_group: 0.25,
  hey: 0.45,
  laugh: 3.1,
};

const COOLDOWNS_SEC: Readonly<Record<string, number>> = {
  drop: 3.5,
  buildup: 3.0,
  preDrop: 2.5,
  bassCut: 2.2,
  bassReturn: 1.8,
  scratch: 1.8,
  backspin: 1.8,
  transitionEnd: 2.2,
  cut: 2.0,
  clash: 2.6,
  fakeout: 2.8,
  stop: 3.0,
  trackLoaded: 4.5,
  co2: 2.0,
  confetti: 2.2,
  pyro: 2.0,
  wave: 2.4,
  filterSweep: 3.5,
  loopRoll: 3.0,
  hotcue: 2.5,
  fxHit: 2.5,
  confusionGroan: 5.5,
  buildupExcite: 3.8,
};

const clamp01 = (x: number): number => (x < 0 ? 0 : x > 1 ? 1 : x);
const clamp = (x: number, lo: number, hi: number): number => (x < lo ? lo : x > hi ? hi : x);

function makeRng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Tracks active voice lifetimes for deterministic polyphony capping. */
interface ActiveVoiceSlot {
  endTime: number;
  priority: number;
}

export class CrowdScheduler {
  private readonly rng: () => number;
  private readonly lastPicked = new Map<SampleCategory, number>();
  private readonly cooldownUntil = new Map<string, number>();
  private readonly activeVoices: ActiveVoiceSlot[] = [];

  // Rhythmic clock state
  private lastBeat = -1;
  private lastClapSlot = -Infinity;
  private lastHeySlot = -Infinity;

  // Narrative reaction windows
  private preDropHushUntil = -Infinity;
  private roarDuckUntil = -Infinity;
  private lastDropAudioTime = -Infinity;
  private chantStartBeat = -Infinity;
  private chantEndBeat = -Infinity;
  private chantStrength = 0;
  private buildupWhoopTier = 0;
  private prevSection: Section = 'silence';

  constructor(seed = 0x2026c0de) {
    this.rng = makeRng(seed);
  }

  /** Reset scheduling state (e.g. on dispose or fresh start). */
  reset(): void {
    this.lastPicked.clear();
    this.cooldownUntil.clear();
    this.activeVoices.length = 0;
    this.lastBeat = -1;
    this.lastClapSlot = -Infinity;
    this.lastHeySlot = -Infinity;
    this.preDropHushUntil = -Infinity;
    this.roarDuckUntil = -Infinity;
    this.lastDropAudioTime = -Infinity;
    this.chantStartBeat = -Infinity;
    this.chantEndBeat = -Infinity;
    this.chantStrength = 0;
    this.buildupWhoopTier = 0;
    this.prevSection = 'silence';
  }

  /** Pick a sample from a category without ever returning the same entry twice in a row (for pools >= 2). */
  pickSample(category: SampleCategory): string {
    const pool = SAMPLE_POOLS[category];
    if (pool.length <= 1) return pool[0];
    const prev = this.lastPicked.get(category) ?? -1;
    let idx = Math.floor(this.rng() * pool.length);
    if (idx === prev) {
      idx = (idx + 1 + Math.floor(this.rng() * (pool.length - 1))) % pool.length;
    }
    this.lastPicked.set(category, idx);
    return pool[idx];
  }

  /** Current count of active voices at audio timestamp `now`. */
  getActiveVoiceCount(now: number): number {
    this.pruneVoices(now);
    return this.activeVoices.length;
  }

  private pruneVoices(now: number): void {
    let write = 0;
    for (let i = 0; i < this.activeVoices.length; i++) {
      if (this.activeVoices[i].endTime > now) {
        this.activeVoices[write++] = this.activeVoices[i];
      }
    }
    this.activeVoices.length = write;
  }

  private canTrigger(key: string, now: number): boolean {
    const until = this.cooldownUntil.get(key) ?? -Infinity;
    return now >= until;
  }

  private markCooldown(key: string, now: number, overrideSec?: number): void {
    const dur = overrideSec ?? COOLDOWNS_SEC[key] ?? 2.0;
    this.cooldownUntil.set(key, now + dur);
  }

  private tryReserveVoice(
    now: number,
    out: ScheduledVoice[],
    spec: {
      category: SampleCategory;
      targetTime: number;
      gain: number;
      pan: number;
      layer: DistanceLayer;
      priority: number;
      rateSpread?: number;
      jitterSec?: number;
      compensateAttack?: boolean;
    },
  ): boolean {
    this.pruneVoices(now);
    const estDur = CATEGORY_EST_DUR[spec.category];
    const attackOffset = spec.compensateAttack ? SAMPLE_ATTACK_OFFSET_SEC[spec.category] : 0;
    const startTime = Math.max(now, spec.targetTime - attackOffset + (spec.jitterSec ?? 0));

    // Enforce simultaneous voice limit, stealing only a lower-priority voice if full
    if (this.activeVoices.length >= MAX_SIMULTANEOUS_VOICES) {
      let victimIdx = -1;
      let lowestPrio = spec.priority;
      let earliestEnd = Infinity;
      for (let i = 0; i < this.activeVoices.length; i++) {
        const v = this.activeVoices[i];
        if (v.priority < lowestPrio || (v.priority === lowestPrio && v.priority < spec.priority && v.endTime < earliestEnd)) {
          lowestPrio = v.priority;
          earliestEnd = v.endTime;
          victimIdx = i;
        }
      }
      if (victimIdx < 0) return false;
      this.activeVoices.splice(victimIdx, 1);
    }

    const spread = spec.rateSpread ?? 0.035;
    const playbackRate = 1 + (this.rng() * 2 - 1) * spread;
    const sampleId = this.pickSample(spec.category);

    this.activeVoices.push({ endTime: startTime + estDur, priority: spec.priority });
    out.push({
      category: spec.category,
      sampleId,
      startTime,
      targetTime: spec.targetTime,
      gain: clamp(spec.gain, 0, 1.4),
      pan: clamp(spec.pan, -0.92, 0.92),
      layer: spec.layer,
      playbackRate,
      priority: spec.priority,
      estDuration: estDur,
    });
    return true;
  }

  private randRange(lo: number, hi: number): number {
    return lo + this.rng() * (hi - lo);
  }

  /**
   * Process one-shot show events and return scheduled voices.
   */
  handleEvent(event: ShowEvent, show: ShowState, now: number): ScheduledVoice[] {
    const out: ScheduledVoice[] = [];
    const strength = clamp01(Number.isFinite(event.strength) ? event.strength : 0.7);
    const spb = show.bpm > 0 ? 60 / show.bpm : 0;
    // Map event.beat onto the AudioContext clock when the beat clock is confident
    let eventTime = now;
    if (spb > 0 && show.beatConfidence >= BEAT_CONFIDENCE_THRESHOLD && Number.isFinite(event.beat) && Number.isFinite(show.beat)) {
      const deltaSec = (event.beat - show.beat) * spb;
      if (deltaSec >= -0.05 && deltaSec <= 0.15) {
        eventTime = Math.max(now, now + deltaSec);
      }
    }

    switch (event.type) {
      case 'drop': {
        if (!this.canTrigger('drop', now)) break;
        this.markCooldown('drop', now);
        this.preDropHushUntil = -Infinity;
        this.lastDropAudioTime = now;
        this.roarDuckUntil = now + 3.4;

        const scale = 0.60 + 0.58 * strength;
        // Main roar lands right on beat 1 (mid + far layers for massive club depth)
        this.tryReserveVoice(now, out, {
          category: 'roar',
          targetTime: eventTime,
          gain: 1.05 * scale,
          pan: this.randRange(-0.14, 0.14),
          layer: 'mid',
          priority: 10,
          rateSpread: 0.025,
          compensateAttack: true,
        });
        if (strength >= 0.45) {
          this.tryReserveVoice(now, out, {
            category: 'roar',
            targetTime: eventTime + 0.030,
            gain: 0.68 * scale,
            pan: this.randRange(-0.22, 0.22),
            layer: 'far',
            priority: 9,
            rateSpread: 0.03,
            compensateAttack: true,
          });
        }
        // Bright near-crowd scream/whoop accents on big drops
        if (strength >= 0.65) {
          this.tryReserveVoice(now, out, {
            category: 'scream',
            targetTime: eventTime + this.randRange(0.06, 0.16),
            gain: 0.34 * strength,
            pan: this.randRange(-0.78, -0.25),
            layer: 'near',
            priority: 6,
          });
          this.tryReserveVoice(now, out, {
            category: this.rng() < 0.5 ? 'whistle' : 'whoop',
            targetTime: eventTime + this.randRange(0.18, 0.38),
            gain: 0.30 * strength,
            pan: this.randRange(0.25, 0.80),
            layer: 'near',
            priority: 4,
          });
        }
        // Open "hey-hey" chant window in bars 2 and 4 of a strong drop
        if (strength >= 0.55 && Number.isFinite(event.beat)) {
          this.chantStartBeat = Math.round(event.beat) + 4;
          this.chantEndBeat = Math.round(event.beat) + 16;
          this.chantStrength = strength;
        }
        break;
      }

      case 'buildup': {
        if (!this.canTrigger('buildup', now)) break;
        this.markCooldown('buildup', now);
        this.buildupWhoopTier = 0;
        // Restrained initial lift so the room visibly wakes up into the build
        this.tryReserveVoice(now, out, {
          category: 'whoop',
          targetTime: eventTime + this.randRange(0.05, 0.18),
          gain: 0.28 + 0.18 * strength,
          pan: this.randRange(-0.72, 0.72),
          layer: 'near',
          priority: 4,
        });
        break;
      }

      case 'preDrop': {
        if (!this.canTrigger('preDrop', now)) break;
        this.markCooldown('preDrop', now);
        // Sudden hush until beat 1 arrives (~1.05 beats)
        const hushDur = spb > 0 ? Math.min(0.85, spb * 1.05) : 0.50;
        this.preDropHushUntil = now + hushDur;
        // Exposed near/mid screams cutting through the hush
        this.tryReserveVoice(now, out, {
          category: 'scream',
          targetTime: eventTime + 0.03,
          gain: 0.42 + 0.22 * strength,
          pan: this.randRange(-0.75, -0.20),
          layer: 'near',
          priority: 7,
        });
        this.tryReserveVoice(now, out, {
          category: 'whoop',
          targetTime: eventTime + this.randRange(0.09, 0.18),
          gain: 0.34 + 0.18 * strength,
          pan: this.randRange(0.25, 0.78),
          layer: 'mid',
          priority: 5,
        });
        break;
      }

      case 'bassCut': {
        if (!this.canTrigger('bassCut', now)) break;
        this.markCooldown('bassCut', now);
        this.tryReserveVoice(now, out, {
          category: 'ooh',
          targetTime: eventTime,
          gain: 0.56 + 0.28 * strength,
          pan: this.randRange(-0.25, 0.25),
          layer: 'mid',
          priority: 7,
        });
        if (strength >= 0.55) {
          this.tryReserveVoice(now, out, {
            category: 'whoop',
            targetTime: eventTime + this.randRange(0.12, 0.28),
            gain: 0.26 * strength,
            pan: this.randRange(-0.75, 0.75),
            layer: 'near',
            priority: 4,
          });
        }
        break;
      }

      case 'bassReturn': {
        if (!this.canTrigger('bassReturn', now)) break;
        this.markCooldown('bassReturn', now);
        // Stay restrained when a bassReturn coincides with entering a dark breakdown
        if (show.section === 'breakdown') {
          this.tryReserveVoice(now, out, {
            category: 'whoop',
            targetTime: eventTime,
            gain: 0.24 + 0.16 * strength,
            pan: this.randRange(-0.55, 0.55),
            layer: 'mid',
            priority: 5,
          });
          break;
        }
        this.tryReserveVoice(now, out, {
          category: 'cheer',
          targetTime: eventTime,
          gain: 0.48 + 0.32 * strength,
          pan: this.randRange(-0.25, 0.25),
          layer: 'mid',
          priority: 7,
          compensateAttack: true,
        });
        if (strength >= 0.55) {
          this.tryReserveVoice(now, out, {
            category: 'hey',
            targetTime: eventTime,
            gain: 0.44 * strength,
            pan: this.randRange(-0.4, 0.4),
            layer: 'near',
            priority: 7,
            compensateAttack: true,
          });
        }
        break;
      }

      case 'scratch':
      case 'backspin': {
        if (!this.canTrigger(event.type, now)) break;
        this.markCooldown('scratch', now);
        this.markCooldown('backspin', now);
        this.tryReserveVoice(now, out, {
          category: 'cheer',
          targetTime: eventTime + 0.04,
          gain: 0.44 + 0.26 * strength,
          pan: this.randRange(-0.35, 0.35),
          layer: 'mid',
          priority: 6,
        });
        this.tryReserveVoice(now, out, {
          category: 'laugh',
          targetTime: eventTime + this.randRange(0.12, 0.24),
          gain: 0.36 + 0.18 * strength,
          pan: this.randRange(-0.65, 0.65),
          layer: 'near',
          priority: 5,
        });
        if (strength >= 0.65) {
          this.tryReserveVoice(now, out, {
            category: 'whoop',
            targetTime: eventTime + 0.08,
            gain: 0.28 * strength,
            pan: this.randRange(-0.80, 0.80),
            layer: 'near',
            priority: 4,
          });
        }
        break;
      }

      case 'transitionEnd':
      case 'cut': {
        if (show.confusion > 0.3) break;
        if (!this.canTrigger(event.type, now)) break;
        this.markCooldown(event.type, now);
        const cat: SampleCategory = this.rng() < 0.35 ? 'whistle' : 'whoop';
        this.tryReserveVoice(now, out, {
          category: cat,
          targetTime: eventTime + 0.02,
          gain: 0.34 + 0.24 * strength,
          pan: this.randRange(-0.75, 0.75),
          layer: 'near',
          priority: 5,
        });
        if (strength >= 0.65 && show.hype >= 0.45) {
          this.tryReserveVoice(now, out, {
            category: cat === 'whistle' ? 'whoop' : 'whistle',
            targetTime: eventTime + this.randRange(0.14, 0.28),
            gain: 0.26 * strength,
            pan: this.randRange(-0.70, 0.70),
            layer: 'mid',
            priority: 4,
          });
        }
        break;
      }

      case 'clash': {
        if (!this.canTrigger('clash', now)) break;
        this.markCooldown('clash', now);
        this.markCooldown('confusionGroan', now, 4.0);
        this.tryReserveVoice(now, out, {
          category: 'aww',
          targetTime: eventTime + 0.04,
          gain: 0.50 + 0.26 * strength,
          pan: this.randRange(-0.30, 0.30),
          layer: 'mid',
          priority: 7,
        });
        this.tryReserveVoice(now, out, {
          category: 'groan',
          targetTime: eventTime + 0.14,
          gain: 0.44 + 0.22 * strength,
          pan: this.randRange(-0.20, 0.20),
          layer: 'far',
          priority: 6,
        });
        break;
      }

      case 'fakeout': {
        if (!this.canTrigger('fakeout', now)) break;
        this.markCooldown('fakeout', now);
        this.preDropHushUntil = -Infinity;
        this.tryReserveVoice(now, out, {
          category: 'ooh',
          targetTime: eventTime + 0.02,
          gain: 0.50 + 0.24 * strength,
          pan: this.randRange(-0.25, 0.25),
          layer: 'mid',
          priority: 7,
        });
        this.tryReserveVoice(now, out, {
          category: 'laugh',
          targetTime: eventTime + this.randRange(0.18, 0.34),
          gain: 0.46 + 0.22 * strength,
          pan: this.randRange(-0.65, 0.65),
          layer: 'near',
          priority: 6,
        });
        break;
      }

      case 'stop': {
        if (!this.canTrigger('stop', now)) break;
        this.markCooldown('stop', now);
        this.chantEndBeat = -Infinity;
        // Graceful ending (outro or calm/settled set without confusion) -> applause; abrupt stop -> confused murmur & aww.
        // The story already says silence when this event arrives: what counts is how the music was before
        const last = show.section === 'silence' ? this.prevSection : show.section;
        const gracefulEnd =
          last === 'outro' ||
          (show.confusion < 0.25 && show.hype >= 0.45 && show.energy < 0.55 && last !== 'drop');
        if (gracefulEnd) {
          this.tryReserveVoice(now, out, {
            category: 'applause',
            targetTime: eventTime + 0.08,
            gain: 0.66 + 0.22 * show.hype,
            pan: 0,
            layer: 'mid',
            priority: 8,
          });
          this.tryReserveVoice(now, out, {
            category: 'whoop',
            targetTime: eventTime + this.randRange(0.35, 0.70),
            gain: 0.30 * show.hype,
            pan: this.randRange(-0.7, 0.7),
            layer: 'near',
            priority: 4,
          });
        } else {
          this.tryReserveVoice(now, out, {
            category: 'aww',
            targetTime: eventTime + 0.10,
            gain: 0.46 + 0.20 * strength,
            pan: this.randRange(-0.3, 0.3),
            layer: 'mid',
            priority: 7,
          });
          this.tryReserveVoice(now, out, {
            category: 'groan',
            targetTime: eventTime + 0.22,
            gain: 0.38,
            pan: 0,
            layer: 'far',
            priority: 6,
          });
        }
        break;
      }

      case 'trackLoaded': {
        // Restraint: stay quiet most of the time; occasionally one quiet distant whoop if hyped
        if (!this.canTrigger('trackLoaded', now)) break;
        this.markCooldown('trackLoaded', now);
        if (show.hype >= 0.5 && this.rng() < 0.35) {
          this.tryReserveVoice(now, out, {
            category: 'whoop',
            targetTime: eventTime + this.randRange(0.15, 0.40),
            gain: 0.22,
            pan: this.randRange(-0.75, 0.75),
            layer: 'far',
            priority: 2,
          });
        }
        break;
      }

      case 'co2':
      case 'confetti':
      case 'pyro': {
        if (!this.canTrigger(event.type, now)) break;
        this.markCooldown(event.type, now);
        // If fired simultaneously with a drop roar, add only a restrained high scream shimmer
        const onDrop = now - this.lastDropAudioTime < 0.35;
        if (onDrop && event.type === 'co2') break;
        this.tryReserveVoice(now, out, {
          category: 'scream',
          targetTime: eventTime + (onDrop ? 0.10 : 0.03),
          gain: (onDrop ? 0.30 : 0.52) * (0.65 + 0.35 * strength),
          pan: this.randRange(-0.78, 0.78),
          layer: 'near',
          priority: 6,
        });
        if (!onDrop && strength >= 0.6) {
          this.tryReserveVoice(now, out, {
            category: this.rng() < 0.5 ? 'whistle' : 'cheer',
            targetTime: eventTime + this.randRange(0.08, 0.20),
            gain: 0.36 * strength,
            pan: this.randRange(-0.55, 0.55),
            layer: 'mid',
            priority: 5,
          });
        }
        break;
      }

      case 'wave': {
        if (!this.canTrigger('wave', now)) break;
        this.markCooldown('wave', now);
        this.tryReserveVoice(now, out, {
          category: 'cheer',
          targetTime: eventTime + 0.05,
          gain: 0.56 + 0.24 * strength,
          pan: this.randRange(-0.30, 0.30),
          layer: 'mid',
          priority: 7,
        });
        this.tryReserveVoice(now, out, {
          category: this.rng() < 0.5 ? 'whoop' : 'whistle',
          targetTime: eventTime + this.randRange(0.12, 0.28),
          gain: 0.32,
          pan: this.randRange(-0.75, 0.75),
          layer: 'near',
          priority: 4,
        });
        break;
      }

      case 'filterSweep':
      case 'loopRoll':
      case 'hotcue':
      case 'fxHit': {
        if (strength < 0.6 || !this.canTrigger(event.type, now)) break;
        this.markCooldown(event.type, now);
        if (this.rng() < 0.45) {
          this.tryReserveVoice(now, out, {
            category: 'whoop',
            targetTime: eventTime + this.randRange(0.06, 0.18),
            gain: 0.22 + 0.12 * strength,
            pan: this.randRange(-0.75, 0.75),
            layer: 'near',
            priority: 3,
          });
        }
        break;
      }

      case 'beat':
      case 'bar':
      case 'phrase':
      case 'start':
      case 'groove':
      case 'breakdown':
      case 'transitionStart':
        // Handled continuously by bed controller & beat scheduler
        break;
    }

    return out;
  }

  /**
   * Frame update: computes continuous bed targets and schedules lookahead beat-locked claps,
   * "hey!" drop chants, buildup excitement accents, and sustained confusion reactions.
   */
  update(show: ShowState, now: number): { voices: ScheduledVoice[]; bed: BedTargets } {
    const voices: ScheduledVoice[] = [];

    // Detect seeks or loop wraps so rhythmic slot tracking never stalls or fires in the past
    if (this.lastBeat >= 0 && (show.beat < this.lastBeat - 0.5 || show.beat > this.lastBeat + 4)) {
      this.lastClapSlot = -Infinity;
      this.lastHeySlot = -Infinity;
      this.chantStartBeat = -Infinity;
      this.chantEndBeat = -Infinity;
      this.buildupWhoopTier = 0;
    }
    this.lastBeat = show.beat;

    // Reset buildup tier when leaving buildup
    if (show.section !== 'buildup' && this.prevSection === 'buildup') {
      this.buildupWhoopTier = 0;
    }
    this.prevSection = show.section;

    // 1. Beat-locked claps & "hey!" chants (STRICTLY suppressed if beatConfidence is low or BPM invalid)
    if (
      show.bpm > 0 &&
      show.beatConfidence >= BEAT_CONFIDENCE_THRESHOLD &&
      show.section !== 'silence' &&
      show.blackout < 0.5 &&
      now >= this.preDropHushUntil
    ) {
      const bps = show.bpm / 60;
      const spb = 60 / show.bpm;
      const windowEndBeat = show.beat + LOOKAHEAD_SEC * bps;

      this.scheduleClaps(show, now, spb, windowEndBeat, voices);
      this.scheduleHeyChants(show, now, spb, windowEndBeat, voices);
    }

    // 2. Buildup rising excitement accents (whoops/whistles as tension climbs)
    if (show.section === 'buildup' && show.blackout < 0.5 && (show.dropIn > 2.0 || show.dropWaits)) {
      if (show.buildup >= 0.48 && this.buildupWhoopTier < 1 && this.canTrigger('buildupExcite', now)) {
        this.buildupWhoopTier = 1;
        this.markCooldown('buildupExcite', now, 3.2);
        this.tryReserveVoice(now, voices, {
          category: 'whistle',
          targetTime: now + 0.04,
          gain: 0.28,
          pan: this.randRange(-0.75, 0.75),
          layer: 'mid',
          priority: 4,
        });
      } else if (show.buildup >= 0.78 && this.buildupWhoopTier < 2 && this.canTrigger('buildupExcite', now)) {
        this.buildupWhoopTier = 2;
        this.markCooldown('buildupExcite', now, 3.2);
        this.tryReserveVoice(now, voices, {
          category: 'cheer',
          targetTime: now + 0.03,
          gain: 0.34,
          pan: this.randRange(-0.35, 0.35),
          layer: 'far',
          priority: 5,
        });
      } else if (show.dropWaits && this.canTrigger('buildupExcite', now)) {
        // they know what the DJ is doing, and they beg for it
        this.markCooldown('buildupExcite', now, 3.2);
        this.tryReserveVoice(now, voices, {
          category: this.rng() < 0.5 ? 'whoop' : 'scream',
          targetTime: now + 0.03,
          gain: 0.3,
          pan: this.randRange(-0.75, 0.75),
          layer: 'mid',
          priority: 4,
        });
      }
    }

    // 3. Continuous confusion reaction (when confusion stays elevated without a fresh clash event)
    if (show.confusion > 0.4 && this.canTrigger('confusionGroan', now)) {
      this.markCooldown('confusionGroan', now);
      this.tryReserveVoice(now, voices, {
        category: this.rng() < 0.5 ? 'groan' : 'aww',
        targetTime: now + 0.05,
        gain: 0.34 + 0.24 * clamp01(show.confusion),
        pan: this.randRange(-0.35, 0.35),
        layer: 'mid',
        priority: 5,
      });
    }

    const bed = this.computeBedTargets(show, now);
    return { voices, bed };
  }

  private scheduleClaps(
    show: ShowState,
    now: number,
    spb: number,
    windowEndBeat: number,
    voices: ScheduledVoice[],
  ): void {
    const inGoodGroove =
      show.section === 'groove' &&
      show.energy >= 0.46 &&
      show.hype >= 0.42 &&
      show.bassCut < 0.5 &&
      show.confusion < 0.25;

    // right before the drop everybody holds their breath, but not for a drop that the DJ keeps waiting
    const inBuildup = show.section === 'buildup' && (show.dropIn > 1.1 || show.dropWaits) && show.confusion < 0.3;

    if (!inGoodGroove && !inBuildup) return;

    // Determine rhythmic grid step (in beats)
    let step = 1.0;
    let onlyBackbeat = false;
    let intensity = 0.5;

    if (inBuildup) {
      // Doubling clap-along: quarter -> eighth -> sixteenth as tension climbs
      if (show.buildup < 0.36) {
        step = 1.0;
      } else if (show.buildup < 0.68) {
        step = 0.5;
      } else {
        step = 0.25;
      }
      intensity = 0.45 + 0.50 * clamp01(show.buildup);
    } else {
      // Good groove: off-beat (beats 2 & 4) clap-alongs during energetic bars (rests periodically so it feels human)
      const phraseBeat = ((Math.floor(show.beat) % 32) + 32) % 32;
      if (phraseBeat < 4 || phraseBeat >= 28) return;
      step = 1.0;
      onlyBackbeat = true;
      intensity = 0.36 + 0.34 * clamp01((show.energy + show.hype) * 0.5);
    }

    const firstSlotIdx = Math.ceil((show.beat - 1e-4) / step);
    const lastSlotIdx = Math.floor(windowEndBeat / step);

    for (let idx = firstSlotIdx; idx <= lastSlotIdx; idx++) {
      const slotBeat = idx * step;
      if (slotBeat <= this.lastClapSlot + 1e-4) continue;
      if (inBuildup && !show.dropWaits && show.dropIn - (slotBeat - show.beat) <= 1.02) continue;

      if (onlyBackbeat) {
        const beatInt = Math.round(slotBeat);
        // Backbeat (beats 2 & 4 in 4/4, i.e. odd 0-indexed beats)
        if (((beatInt % 2) + 2) % 2 !== 1) continue;
      }

      const targetTime = now + (slotBeat - show.beat) * spb;
      if (targetTime < now - 0.01) continue;
      this.lastClapSlot = slotBeat;

      // Slight human anticipation/spread (-4 ms .. +5 ms), never late
      const humanSpread = this.randRange(-0.004, 0.005);

      // Core group clap in mid layer
      this.tryReserveVoice(now, voices, {
        category: 'clap_group',
        targetTime,
        gain: (0.34 + 0.36 * intensity) * (step <= 0.25 ? 0.78 : 1.0),
        pan: this.randRange(-0.18, 0.18),
        layer: 'mid',
        priority: 7,
        rateSpread: 0.03,
        jitterSec: humanSpread,
        compensateAttack: true,
      });

      // Add a crisp near-field single clap on quarter/eighth claps for close-up stereo realism
      if (step >= 0.5) {
        this.tryReserveVoice(now, voices, {
          category: 'clap_single',
          targetTime,
          gain: 0.16 + 0.14 * intensity,
          pan: this.randRange(-0.82, 0.82),
          layer: 'near',
          priority: 5,
          rateSpread: 0.05,
          jitterSec: this.randRange(-0.006, 0.009),
          compensateAttack: true,
        });
      }
    }
  }

  private scheduleHeyChants(
    show: ShowState,
    now: number,
    spb: number,
    windowEndBeat: number,
    voices: ScheduledVoice[],
  ): void {
    if (show.section !== 'drop' || show.confusion > 0.25) return;
    if (show.beat > this.chantEndBeat + 1 || windowEndBeat < this.chantStartBeat) return;

    const firstBeat = Math.ceil(Math.max(show.beat - 1e-4, this.chantStartBeat));
    const lastBeat = Math.floor(Math.min(windowEndBeat, this.chantEndBeat - 1e-4));

    for (let b = firstBeat; b <= lastBeat; b++) {
      if (b <= this.lastHeySlot + 1e-4) continue;
      const offset = b - this.chantStartBeat;
      // Two punchy 4-beat chant bursts: bar 2 (offsets 0..3) and bar 4 (offsets 8..11)
      const inBurst = (offset >= 0 && offset < 4) || (offset >= 8 && offset < 12);
      if (!inBurst) continue;

      const targetTime = now + (b - show.beat) * spb;
      if (targetTime < now - 0.01) continue;
      this.lastHeySlot = b;

      const accent = offset % 4 === 0 ? 1.08 : 0.96;
      const gain = (0.72 + 0.34 * this.chantStrength) * accent;

      this.tryReserveVoice(now, voices, {
        category: 'hey',
        targetTime,
        gain,
        pan: this.randRange(-0.24, 0.24),
        layer: 'mid',
        priority: 8,
        rateSpread: 0.025,
        jitterSec: this.randRange(-0.004, 0.004),
        compensateAttack: true,
      });
    }
  }

  private computeBedTargets(show: ShowState, now: number): BedTargets {
    const energy = clamp01(show.energy);
    const hype = clamp01(show.hype);
    const buildup = clamp01(show.buildup);
    const confusion = clamp01(show.confusion);
    const t = Number.isFinite(show.time) ? show.time : now;

    // Three incommensurate slow waves so beds drift continuously and never sound looped
    const driftA = Math.sin(t * ((2 * Math.PI) / 7.31));
    const driftB = Math.sin(t * ((2 * Math.PI) / 11.87) + 1.4);
    const driftC = Math.sin(t * ((2 * Math.PI) / 19.43) + 2.7);
    const swellCalm = 1 + 0.10 * driftA + 0.06 * driftC;
    const swellExc = 1 + 0.11 * driftB - 0.06 * driftA;

    let calmBase = 0;
    let excBase = 0;
    switch (show.section) {
      case 'silence':
        calmBase = show.level > 0.02 ? 0.04 : 0.0;
        excBase = 0.0;
        break;
      case 'intro':
        calmBase = 0.16 + 0.10 * hype;
        excBase = 0.04 * energy;
        break;
      case 'breakdown':
        // Space and contrast: calm, intimate room murmur
        calmBase = 0.19 + 0.08 * hype;
        excBase = 0.04 + 0.07 * energy;
        break;
      case 'groove':
        calmBase = 0.18 * (1 - 0.35 * energy) + 0.06 * hype;
        excBase = 0.14 + 0.20 * energy * (0.6 + 0.4 * hype);
        break;
      case 'buildup':
        calmBase = 0.12 * (1 - 0.7 * buildup);
        excBase = 0.20 + 0.38 * buildup * (0.7 + 0.3 * hype);
        break;
      case 'drop':
        calmBase = 0.08;
        excBase = 0.40 + 0.30 * (0.55 * energy + 0.45 * clamp01(show.dropEnergy)) * (0.7 + 0.3 * hype);
        break;
      case 'outro':
        calmBase = 0.18 + 0.08 * hype;
        excBase = 0.04 * energy;
        break;
    }

    // Confusion pulls back excited chatter and brings up tense/confused murmur
    const confMix = clamp01(confusion * 1.15);
    const calmGain = clamp(calmBase * (1 - 0.45 * confMix) * swellCalm, 0, 0.75);
    const excitedGain = clamp(excBase * (1 - 0.75 * confMix) * swellExc, 0, 0.85);
    const confusedGain = clamp(confMix * 0.44 * (0.9 + 0.1 * driftC), 0, 0.65);

    // Dynamic ducking:
    //  1) Sudden hush during preDrop or blackout so exposed screams pop right before beat 1
    //  2) Gentle duck during a huge drop roar so the bed doesn't muddy the roar
    //  3) Gentle music-level / kick breathing so the crowd sits around the PA instead of masking it
    const isHush = show.blackout >= 0.5 || now < this.preDropHushUntil;
    let bedDuck = 1.0;
    if (isHush) {
      bedDuck = 0.12;
    } else {
      const musicDuck = 1 - 0.22 * clamp01(show.level) - 0.10 * clamp01(show.kick);
      const roarDuck = now < this.roarDuckUntil ? 0.72 : 1.0;
      bedDuck = clamp(musicDuck * roarDuck, 0.32, 1.0);
    }

    // One-shots ride clearly on top of the DJ's PA with only subtle trim at extreme loudness
    const oneshotDuck = clamp(1 - 0.12 * clamp01(show.level), 0.82, 1.0);

    return {
      calmGain,
      excitedGain,
      confusedGain,
      bedDuck,
      oneshotDuck,
      calmPan: 0.14 * driftA + 0.06 * driftC,
      excitedPan: -0.14 * driftB + 0.05 * driftC,
      calmFilterHz: 6200 + 2600 * (0.5 + 0.5 * driftB) + 1800 * energy,
      excitedFilterHz: 7600 + 2800 * (0.5 + 0.5 * driftA) + 2200 * Math.max(energy, buildup),
      calmRate: 1 + 0.011 * driftC,
      excitedRate: 1 - 0.012 * driftB,
    };
  }
}
