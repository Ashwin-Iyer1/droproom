/**
 * NARRATOR: tells the story of the night. Decides which section we are in and when the drop happens.
 *
 * With rekordbox analysis (a "plan") the drop is known in advance and fires exactly on the beat. The DJ still has the last word:
 *   - bass killed at the planned moment  -> the drop waits (max 32 beats) and lands when the bass comes back
 *   - a hot cue right onto the drop      -> that is the drop
 *   - a hand on the platter              -> everything waits until the record plays again
 *   - the fader is closed for a moment   -> the story goes on; a drop that passes meanwhile comes when the fader opens
 *   - the deck is not audible            -> nothing happens
 *   - no bass arrives after all          -> the party calms down again
 * A small drop, or one that the DJ jumped into the middle of, only counts when the bass is really heard.
 * Without a plan the audio cues decide.
 */
import type { AudioFeatures, AudioOnset } from '../core/audio-types';
import type { Section } from '../core/types';
import type { Emit } from './gestures';
import { nextDrop, sectionAtBeat, type TrackStructure } from './track-structure';
import { approach, clamp01, smoothstep } from './util';

export interface Plan {
  structure: TrackStructure;
  /** 0-based grid beat, continuous */
  beat: number;
  /** changes when another track or deck becomes dominant */
  id: string;
  looping: boolean;
}

const DROP_BEATS = 64;
const HOLD_BEATS = 32;
/** a deck quieter than this does not tell the story */
const AUDIBLE = 0.12;
/** a drop needs this many beats before the next one can count as a new moment */
const DROP_AGAIN = 20;
/** a fader that is closed for less than this is a cut, not the end of the track */
const CUT_BEATS = 8;
/** drops weaker than this are not worth announcing: they need the sound as a witness */
const SURE_DROP = 0.45;
/** without analysis: 4 beats of a strong riser or 8 of a soft one are a build-up */
const RISING = 1.5;
/** seconds the sound engine looks back to tell whether the sound is rising */
const RISER_MEMORY = 4.8;

export class Narrator {
  section: Section = 'silence';
  sectionTime = 0;
  sectionBeats = 0;
  buildup = 0;
  dropIn = Infinity;
  blackout = 0;
  dropEnergy = 0;
  /** strength of the drop that is coming or just happened */
  dropStrength = 0.6;

  private silentFor = 0;
  private lastPlanBeat: number | null = null;
  /** the furthest beat reached without a jump. The beat may tremble backwards a little, a drop must not fire twice */
  private reached = 0;
  private lastPlanId = '';
  /** the DJ is holding back a planned drop */
  private held = 0;
  private heldStrength = 0;
  private verifyFor = 0;
  /** a drop that only counts if the bass arrives within the next `left` beats */
  private expected: { strength: number; left: number } | null = null;
  /** beats since the fader of the leading deck was closed */
  private closedFor = Infinity;
  /** a planned drop passed while the fader was closed */
  private missed: { strength: number; ago: number } | null = null;
  private preDropped = false;
  private bassAway = 0;
  private quiet = 0;
  private peakRiser = 0;
  /** how long and how strongly the sound has been rising. A short roll in a breakdown is not a build-up */
  private rising = 0;
  /** seconds without bass */
  private bassGone = 0;
  private slowLevel = 0.5;
  private gapFor = 0;
  private cooldown = 0;

  private go(section: Section, emit: Emit, strength = 1): void {
    if (section === this.section) return;
    const previous = this.section;
    this.section = section;
    this.sectionTime = 0;
    this.sectionBeats = 0;
    if (section !== 'buildup') this.preDropped = false;
    if (previous === 'silence' && section !== 'silence') emit('start', strength);
    if (section === 'silence') emit('stop', strength);
    else if (section === 'groove' || section === 'breakdown' || section === 'buildup') emit(section, strength);
  }

  private drop(strength: number, emit: Emit): void {
    this.dropStrength = strength;
    this.section = 'drop';
    this.sectionTime = 0;
    this.sectionBeats = 0;
    this.buildup = 0;
    this.held = 0;
    this.expected = this.missed = null;
    this.blackout = 0;
    this.preDropped = false;
    this.dropEnergy = Math.max(this.dropEnergy, 0.35 + 0.65 * strength);
    this.cooldown = 12;
    this.silentFor = 0; // its first kick may still be on the way
    this.bassAway = this.quiet = this.rising = 0;
    this.peakRiser = 0;
    emit('drop', strength);
  }

  /**
   * @param heard  loudness share of the deck the plan belongs to, 0..1
   * @param bassCut the DJ is keeping the bass away, 0..1
   * @param audio   false when no audio arrives (then the plan alone drives the show)
   * @param hand    a hand is on the platter of the deck the plan belongs to
   */
  update(plan: Plan | null, features: AudioFeatures, onsets: readonly AudioOnset[], heard: number, bassCut: number, audio: boolean, anyDeckPlaying: boolean, dt: number, bpm: number, emit: Emit, hand = false): void {
    const beats = (dt * (bpm || 120)) / 60;
    this.sectionTime += dt;
    this.sectionBeats += beats;
    this.cooldown = Math.max(0, this.cooldown - beats);
    this.dropEnergy *= Math.exp(-beats / 40);
    if (this.dropEnergy < 0.004) this.dropEnergy = 0;

    // ── silence ──
    const quiet = audio ? features.silent : !anyDeckPlaying;
    this.silentFor = quiet ? this.silentFor + dt : 0;
    // the bar of silence right before a planned drop belongs to the track
    const breath = plan !== null && heard > AUDIBLE && this.dropIn < 8 && this.silentFor < 5;
    // a DJ who cuts the sound of a running record is about to bring it back
    const cut = hand || (plan !== null && heard <= AUDIBLE && this.lastPlanBeat !== null);
    if (this.silentFor > (cut ? 1.6 : 0.9) && this.section !== 'silence' && !breath) {
      this.go('silence', emit, clamp01(this.sectionBeats / 32));
      this.dropEnergy = 0;
    }
    if (this.section === 'silence') {
      this.buildup = approach(this.buildup, 0, dt, 0.2);
      this.blackout = 0;
      this.dropIn = Infinity;
      this.lastPlanBeat = null;
      if (quiet) return;
      const first = plan ? this.entry(plan) : 'intro';
      if (first === 'drop') { emit('start', 1); this.drop(this.landedOn(plan!)?.strength ?? 0.5, emit); }
      else this.go(first, emit);
    }

    this.trackAudio(features, audio, beats, dt);
    this.closedFor = heard > AUDIBLE ? 0 : this.closedFor + beats;
    if (hand) this.wait(dt);
    else if (plan && (this.closedFor === 0 || (this.closedFor < CUT_BEATS && this.lastPlanBeat !== null && this.lastPlanId === plan.id))) this.followPlan(plan, features, bassCut, audio, beats, dt, emit);
    else {
      this.lastPlanBeat = null;
      this.held = 0;
      this.expected = this.missed = null;
      this.followAudio(features, onsets, bassCut, beats, dt, emit);
    }
  }

  /** the record is under a hand: nobody knows where it will go on */
  private wait(dt: number): void {
    this.lastPlanBeat = null;
    this.held = 0;
    this.expected = this.missed = null;
    this.dropIn = Infinity;
    this.blackout = approach(this.blackout, 0, dt, 0.05);
  }

  private entry(plan: Plan): Section {
    const s = sectionAtBeat(plan.structure, plan.beat)?.section ?? 'groove';
    return s === 'silence' ? 'intro' : s;
  }

  /** the drop that has just begun here. One that is still a moment away will be crossed */
  private landedOn(plan: Plan): TrackStructure['drops'][number] | undefined {
    return plan.structure.drops.find((d) => plan.beat >= d.beat && plan.beat - d.beat < 1.3);
  }

  private trackAudio(f: AudioFeatures, audio: boolean, beats: number, dt: number): void {
    if (!audio) return;
    this.bassAway = f.bassPresence < 0.35 ? this.bassAway + beats : 0;
    this.quiet = f.bassPresence < 0.4 && f.kickPresence < 0.4 ? this.quiet + beats : 0;
    this.peakRiser = Math.max(this.peakRiser * Math.exp(-beats / 24), f.riser);
    // the riser is measured against the last seconds. When the bass has just left, everything is brighter than before: only a drum roll counts then
    this.bassGone = f.bassPresence < 0.35 ? this.bassGone + dt : 0;
    const honest = f.rollRate >= 2 || this.bassGone === 0 || this.bassGone > RISER_MEMORY;
    this.rising = Math.min(RISING * 1.5, Math.max(0, this.rising + beats * ((honest ? f.riser : 0) - 0.5)));
    this.slowLevel = approach(this.slowLevel, f.level, dt, 3);
  }

  // ───────────── with rekordbox analysis ─────────────

  private followPlan(plan: Plan, f: AudioFeatures, bassCut: number, audio: boolean, beats: number, dt: number, emit: Emit): void {
    const { structure, beat } = plan;
    const previous = this.lastPlanId === plan.id ? this.lastPlanBeat : null;
    const continuous = previous !== null && beat > previous - 0.3 && beat - previous < 1.5;
    const reached = this.reached;
    this.reached = continuous ? Math.max(reached, beat) : beat;
    this.lastPlanBeat = beat;
    this.lastPlanId = plan.id;

    const segment = sectionAtBeat(structure, beat);
    const next = nextDrop(structure, beat);
    const recent = this.section === 'drop' && this.sectionBeats < DROP_AGAIN;
    this.dropIn = next ? next.beat - beat : Infinity;

    // ── the fader is closed for a moment ──
    if (this.missed) this.missed.ago += beats;
    if (this.closedFor > 0) {
      const passed = continuous && !recent ? structure.drops.find((d) => d.beat > reached && d.beat <= beat) : undefined;
      if (passed) this.missed = { strength: passed.strength, ago: 0 };
      this.blackout = approach(this.blackout, 0, dt, 0.05);
      return;
    }
    if (this.missed) {
      if (this.missed.ago < CUT_BEATS && !recent) this.expected = { strength: Math.max(0.5, this.missed.strength), left: 2 };
      this.missed = null;
    }

    if (!continuous) {
      // the DJ went somewhere else: a drop that was held back is gone
      this.held = 0;
      const landed = recent || plan.looping ? undefined : this.landedOn(plan);
      if (landed && bassCut < 0.5) this.arrive(Math.max(0.5, landed.strength), audio, emit);
    }
    // ── a planned drop is due right now ──
    const crossed = continuous && !recent ? structure.drops.find((d) => d.beat > reached && d.beat <= beat) : undefined;
    if (crossed) {
      if (bassCut < 0.5 && audio && crossed.strength < SURE_DROP) this.expected = { strength: crossed.strength, left: 1.5 };
      else if (bassCut < 0.5) this.arrive(crossed.strength, audio, emit);
      else {
        this.held = HOLD_BEATS;
        this.heldStrength = Math.min(1, crossed.strength + 0.15);
        if (this.section !== 'buildup') this.go('buildup', emit, 0.8);
      }
    }
    if (this.held > 0) {
      this.held -= beats;
      this.dropIn = 0.5;
      this.buildup = Math.max(this.buildup, 0.9);
      this.blackout = 0;
      if (bassCut < 0.4) this.drop(this.heldStrength, emit);
      else if (this.held <= 0) { this.held = 0; this.go('breakdown', emit, 0.5); emit('fakeout', 0.6); }
      return;
    }

    if (this.expected) {
      this.expected.left -= beats;
      if (!audio || (f.bassPresence > 0.35 && bassCut < 0.5)) this.drop(this.expected.strength, emit);
      else if (this.expected.left <= 0) this.expected = null;
      else return;
    }

    // did the bass really arrive? (wrong analysis, or the track was faded out)
    if (this.verifyFor > 0) {
      this.verifyFor -= beats;
      if (f.bassPresence > 0.4 || f.kickPresence > 0.5) this.verifyFor = 0;
      else if (this.verifyFor <= 0 && this.sectionBeats < 8) { this.dropEnergy *= 0.35; this.go('groove', emit, 0.3); }
    }

    const planned = segment?.section ?? 'groove';
    if (this.section === 'drop') {
      if (planned !== 'drop' && this.sectionBeats > 6) this.go(planned === 'silence' ? 'groove' : planned, emit, 0.8);
      else if (this.sectionBeats > DROP_BEATS) this.go('groove', emit, 0.8);
    } else if (planned === 'drop') {
      // we joined in the middle of a drop section, for example after a cut or a hot cue: with bass that is a drop moment of its own
      if (!continuous && this.section !== 'groove' && bassCut < 0.5) this.expected = { strength: 0.5, left: 2 };
      else if (this.section !== 'groove') this.go('groove', emit, 0.8);
    } else if (planned !== this.section) {
      const build = planned === 'buildup' && next ? next.strength : 0.8;
      if (!(plan.looping && this.section === 'buildup')) this.go(planned, emit, build);
    }

    if (this.section === 'buildup' && next) {
      const length = Math.max(4, next.beat - next.buildFrom);
      const t = clamp01((beat - next.buildFrom) / length);
      const target = (0.12 + 0.88 * Math.pow(t, 1.25)) * (0.55 + 0.45 * smoothstep(0.2, 0.6, next.strength));
      // a loop inside the build-up keeps the tension rising although the track stands still
      this.buildup = plan.looping ? Math.min(1, Math.max(this.buildup, target) + beats * 0.012) : approach(this.buildup, target, dt, 0.12);
      this.dropStrength = next.strength;
      if (this.dropIn <= 1.02 && !this.preDropped && next.strength > 0.3) { this.preDropped = true; emit('preDrop', next.strength); }
      const dark = this.dropIn <= 1 && next.strength > 0.35 && this.sectionBeats > 2;
      this.blackout = approach(this.blackout, dark ? 1 : 0, dt, 0.03);
    } else {
      this.buildup = approach(this.buildup, 0, dt, 0.4);
      this.blackout = approach(this.blackout, 0, dt, 0.05);
    }
  }

  private arrive(strength: number, audio: boolean, emit: Emit): void {
    this.drop(strength, emit);
    this.verifyFor = audio ? 4 : 0;
  }

  // ───────────── audio only ─────────────

  private followAudio(f: AudioFeatures, onsets: readonly AudioOnset[], bassCut: number, beats: number, dt: number, emit: Emit): void {
    this.dropIn = Infinity;
    const impact = onsets.find((o) => o.type === 'impact');
    if (impact && this.cooldown === 0) {
      const waited = this.section === 'buildup' || this.section === 'breakdown' ? this.sectionBeats : 0;
      if (waited > 6 || this.peakRiser > 0.6) {
        this.drop(clamp01(0.4 + 0.3 * Math.min(1, waited / 32) + 0.35 * this.peakRiser), emit);
        return;
      }
      emit('bassReturn', 0.5);
      this.cooldown = 4;
    }

    switch (this.section) {
      case 'intro':
      case 'outro':
        if (f.kickPresence > 0.55 && f.bassPresence > 0.5 && this.sectionBeats > 8) this.go('groove', emit, 0.7);
        break;
      case 'groove':
      case 'drop':
        if (this.quiet > 8 && bassCut < 0.5) this.go('breakdown', emit, 0.8);
        else if (this.section === 'drop' && this.sectionBeats > DROP_BEATS) this.go('groove', emit, 0.8);
        else if (this.rising > RISING && this.bassAway > 4) this.go('buildup', emit, 0.8);
        break;
      case 'breakdown':
        if (this.rising > RISING && this.sectionBeats > 2) this.go('buildup', emit, 0.9);
        else if (f.kickPresence > 0.6 && f.bassPresence > 0.55 && this.sectionBeats > 6) this.go('groove', emit, 0.7);
        break;
      case 'buildup':
        if (f.riser < 0.25 && f.level > 0.25 && this.sectionBeats > 8) {
          if (f.kickPresence > 0.6 && f.bassPresence > 0.5) this.go('groove', emit, 0.6);
          else if (f.riser < 0.15 && this.bassAway > 1) { if (this.peakRiser > 0.6) emit('fakeout', 0.7); this.go('breakdown', emit, 0.6); }
        }
        break;
      default:
        break;
    }

    const target = this.section === 'buildup' ? clamp01(0.25 + 0.55 * f.riser + Math.min(0.3, this.sectionBeats / 80)) : 0;
    this.buildup = approach(this.buildup, target, dt, this.section === 'buildup' ? 0.35 : 0.3);
    // the typical moment of silence right before the drop
    const gap = this.section === 'buildup' && this.buildup > 0.5 && f.level < this.slowLevel * 0.35;
    this.gapFor = gap ? this.gapFor + beats : 0;
    if (gap && !this.preDropped) { this.preDropped = true; emit('preDrop', this.buildup); }
    this.blackout = approach(this.blackout, gap && this.gapFor < 2.2 ? 1 : 0, dt, 0.03);
  }
}
