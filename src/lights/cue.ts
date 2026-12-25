/**
 * LIGHTING CUE ENGINE
 *
 * Works like a live console operator with a prepared cue list:
 *   - every section has its own list of looks. A look lasts 32 beats, walks through the whole list before anything
 *     repeats, and never follows itself, not even across two sections of the same kind (drop 1 and drop 2)
 *   - every look carries two laser looks, 16 beats each
 *   - a drop is played from a SCORE, a string with one character per 1/8 note that says which part of the rig may be on:
 *     beams only, lasers only, strobes only, everything, or nothing. The black in between is what makes a drop hit
 *   - the DJ's gestures bend whatever is running
 *
 * Flash safety: strobes are locked to 1/4, 1/8 or 1/16 notes, stay below 12 flashes per second and stop after 8 bars.
 * With reduceFlashing the score is replaced by one slow pulse below 2 Hz and strobes become a soft swell.
 */
import * as THREE from 'three';
import type { QualitySettings, Section, ShowEvent, ShowState } from '../core/types';
import { clamp, clamp01, lerp } from './math';

export type MovePattern =
  | 'fan_wide' | 'wave_sweep' | 'cross_blades' | 'circle_ballyhoo' | 'mirror_tilt' | 'pillars_down'
  | 'converge_center' | 'crowd_horizon' | 'diagonal_slash' | 'slow_cathedral' | 'lonely_booth';

export type ColorScheme =
  | 'split_ab' | 'alternating_abc' | 'truss_bands' | 'mono_a' | 'mono_b' | 'cool_white_a' | 'warm_gold_a' | 'high_contrast_ac';

export type DimmerPattern =
  | 'steady' | 'kick_pump' | 'odd_even_beat' | 'truss_wave' | 'bar_chase' | 'snare_snap' | 'breathe_slow' | 'half_sparse' | 'all_full';

/** which of the 32 truss heads a look uses. Fewer beams with black between them read stronger than all of them */
export type HeadMask = 'all' | 'tight' | 'spots' | 'outer' | 'inner' | 'far';
export type FloorRole = 'off' | 'wings_up' | 'shoulders_fan' | 'cross_high' | 'pulse_out';
export type BalconyRole = 'off' | 'crowd_rim' | 'flare_sweep' | 'cross_stage' | 'high_fan';
export type RingMode = 'off' | 'breathe' | 'spin_chase' | 'vu_bars' | 'drop_explode' | 'descend_pulse' | 'split_strobe';
export type TubeMode = 'off' | 'slow_glow' | 'vu_meters' | 'z_wave' | 'rain_chase' | 'rising_fill' | 'drop_bars';

export type LaserLook =
  | 'off'
  | 'lonely_beams' | 'liquid_sky' | 'finger_fan' | 'wave_comb' | 'wiper_blades' | 'laser_harp' | 'scanning_curtain'
  | 'converging_bundle' | 'crossing_fans' | 'tunnel_cone' | 'lattice_grid' | 'mirror_burst' | 'beam_chase'
  | 'prism_spin' | 'ring_vortex' | 'crowd_rain';

/** which palette colours the lasers take, chosen to differ from the beams of the same look */
export type LaserColors = 'a' | 'b' | 'c' | 'ab' | 'bc' | 'ac';
export type StrobeMode = 'off' | 'snare_tick' | 'buildup_ramp' | 'score';
export type BlinderMode = 'off' | 'warm_ambience' | 'bar_pop' | 'buildup_swell' | 'score';

export interface LookPreset {
  readonly id: string;
  readonly move: MovePattern;
  /** movement cycles per bar */
  readonly moveSpeed: number;
  /** 0..1 angular amplitude */
  readonly moveAmp: number;
  /** 0 = flowing movement, otherwise the heads move in snaps, one every `step` beats */
  readonly step: number;
  readonly heads: HeadMask;
  readonly colorScheme: ColorScheme;
  readonly dimmer: DimmerPattern;
  /** 0 open, 1 dots, 2 breakup, 3 bars, 4 star, -1 mixed */
  readonly gobo: number;
  readonly beamScale: number;
  readonly intensity: number;
  readonly floor: FloorRole;
  readonly balcony: BalconyRole;
  readonly ring: RingMode;
  readonly tubes: TubeMode;
  /** first and second half of the 32 beats */
  readonly lasers: readonly [LaserLook, LaserLook];
  readonly laserColors: LaserColors;
  readonly laserIntensity: number;
  readonly strobe: StrobeMode;
  readonly blinder: BlinderMode;
  /** drop only: the first 4 bars and the 4-bar loop that follows, 32 eighth notes each */
  readonly impact: string;
  readonly loop: string;
}

const BASE: Omit<LookPreset, 'id' | 'move'> = {
  moveSpeed: 0.25, moveAmp: 0.6, step: 0, heads: 'all', colorScheme: 'mono_a', dimmer: 'steady', gobo: 0, beamScale: 0.9, intensity: 0.7,
  floor: 'off', balcony: 'off', ring: 'off', tubes: 'off', lasers: ['off', 'off'], laserColors: 'b', laserIntensity: 0.8,
  strobe: 'off', blinder: 'off', impact: '', loop: '',
};
const make = (defaults: Partial<LookPreset>) => (id: string, move: MovePattern, o: Partial<LookPreset>): LookPreset => ({ ...BASE, ...defaults, ...o, id, move });

const silence = make({ colorScheme: 'warm_gold_a', intensity: 0.15, moveSpeed: 0.02, moveAmp: 0.04 });
const intro = make({ moveAmp: 0.35, ring: 'breathe', tubes: 'slow_glow', intensity: 0.55, laserIntensity: 0.6 });
const groove = make({ step: 2, intensity: 0.85, balcony: 'crowd_rim', laserIntensity: 0.75, strobe: 'snare_tick', blinder: 'bar_pop' });
const breakdown = make({ moveAmp: 0.38, ring: 'breathe', tubes: 'slow_glow', intensity: 0.6, laserIntensity: 0.8 });
const buildup = make({ moveAmp: 0.8, intensity: 0.95, beamScale: 0.62, ring: 'descend_pulse', tubes: 'rising_fill', laserIntensity: 0.95, strobe: 'buildup_ramp', blinder: 'buildup_swell' });
const drop = make({ step: 1, moveAmp: 1, intensity: 1, beamScale: 0.72, ring: 'drop_explode', tubes: 'drop_bars', laserIntensity: 1.2, strobe: 'score', blinder: 'score' });

/*
 * SCORE characters, one per 1/8 note:
 *   A everything    B beams (heads hit the crowd)    L lasers alone in a black room    S strobes alone, 1/16
 *   F floor beams and pixels    W blinder hit    P beams and lasers pumping on the kick    . black
 */
export const SECTION_LOOKS: Record<Section, readonly LookPreset[]> = {
  silence: [
    silence('silence-work', 'lonely_booth', {}),
    silence('silence-standby', 'lonely_booth', { intensity: 0.14 }),
    silence('silence-dim', 'lonely_booth', { intensity: 0.13 }),
    silence('silence-idle', 'lonely_booth', { intensity: 0.145 }),
  ],
  intro: [
    intro('intro-cathedral', 'slow_cathedral', { moveSpeed: 0.12, heads: 'spots', gobo: 2, dimmer: 'breathe_slow', balcony: 'crowd_rim', lasers: ['off', 'lonely_beams'] }),
    intro('intro-pillars', 'pillars_down', { moveSpeed: 0.15, heads: 'tight', dimmer: 'truss_wave', beamScale: 0.8, tubes: 'rain_chase', lasers: ['lonely_beams', 'off'], laserColors: 'c' }),
    intro('intro-far-fan', 'fan_wide', { moveSpeed: 0.2, heads: 'far', dimmer: 'half_sparse', floor: 'wings_up', ring: 'spin_chase', lasers: ['lonely_beams', 'lonely_beams'] }),
    intro('intro-horizon', 'crowd_horizon', { moveSpeed: 0.14, heads: 'inner', colorScheme: 'mono_b', dimmer: 'breathe_slow', gobo: 3, balcony: 'high_fan', tubes: 'z_wave', lasers: ['off', 'lonely_beams'], laserColors: 'a' }),
  ],
  groove: [
    groove('groove-fan-drive', 'fan_wide', { step: 4, heads: 'tight', colorScheme: 'split_ab', dimmer: 'kick_pump', floor: 'shoulders_fan', ring: 'spin_chase', tubes: 'vu_meters', lasers: ['off', 'finger_fan'], laserColors: 'c' }),
    groove('groove-wave-sky', 'wave_sweep', { moveSpeed: 0.35, step: 0, heads: 'spots', colorScheme: 'truss_bands', dimmer: 'truss_wave', gobo: 2, ring: 'vu_bars', tubes: 'z_wave', lasers: ['liquid_sky', 'wave_comb'], laserColors: 'bc' }),
    groove('groove-cross-pulse', 'cross_blades', { heads: 'outer', colorScheme: 'mono_a', dimmer: 'odd_even_beat', balcony: 'cross_stage', ring: 'spin_chase', tubes: 'rain_chase', lasers: ['off', 'laser_harp'], laserColors: 'b' }),
    groove('groove-mirror-bars', 'mirror_tilt', { heads: 'inner', colorScheme: 'high_contrast_ac', dimmer: 'bar_chase', gobo: 4, floor: 'pulse_out', balcony: 'high_fan', ring: 'vu_bars', tubes: 'z_wave', lasers: ['scanning_curtain', 'off'], laserColors: 'b' }),
    groove('groove-diagonal', 'diagonal_slash', { heads: 'tight', colorScheme: 'truss_bands', dimmer: 'kick_pump', gobo: 1, ring: 'spin_chase', tubes: 'vu_meters', lasers: ['off', 'wiper_blades'], laserColors: 'ac' }),
    groove('groove-ballyhoo', 'circle_ballyhoo', { moveSpeed: 0.3, step: 0, heads: 'far', colorScheme: 'mono_b', dimmer: 'all_full', floor: 'wings_up', ring: 'vu_bars', tubes: 'rain_chase', lasers: ['wave_comb', 'finger_fan'], laserColors: 'a' }),
  ],
  breakdown: [
    breakdown('break-cathedral', 'slow_cathedral', { moveSpeed: 0.07, heads: 'spots', gobo: 2, beamScale: 1.1, dimmer: 'half_sparse', lasers: ['lonely_beams', 'lonely_beams'] }),
    breakdown('break-liquid-canopy', 'pillars_down', { moveSpeed: 0.06, heads: 'inner', colorScheme: 'mono_b', dimmer: 'breathe_slow', intensity: 0.4, lasers: ['liquid_sky', 'liquid_sky'], laserColors: 'a' }),
    breakdown('break-mirror-ball', 'crowd_horizon', { moveSpeed: 0.05, heads: 'far', dimmer: 'half_sparse', intensity: 0.45, balcony: 'high_fan', lasers: ['mirror_burst', 'lonely_beams'], laserColors: 'c', laserIntensity: 0.6 }),
    breakdown('break-amber-drift', 'fan_wide', { moveSpeed: 0.06, heads: 'tight', colorScheme: 'warm_gold_a', dimmer: 'breathe_slow', floor: 'wings_up', tubes: 'rain_chase', blinder: 'warm_ambience', lasers: ['lonely_beams', 'liquid_sky'], laserColors: 'a' }),
  ],
  buildup: [
    buildup('build-converge', 'converge_center', { moveSpeed: 0.5, heads: 'tight', colorScheme: 'cool_white_a', dimmer: 'truss_wave', floor: 'cross_high', lasers: ['converging_bundle', 'converging_bundle'], laserColors: 'a' }),
    buildup('build-curtain', 'mirror_tilt', { moveSpeed: 0.65, heads: 'inner', colorScheme: 'high_contrast_ac', dimmer: 'odd_even_beat', gobo: 3, lasers: ['scanning_curtain', 'converging_bundle'], laserColors: 'b' }),
    buildup('build-tunnel', 'converge_center', { moveSpeed: 0.55, heads: 'far', colorScheme: 'mono_a', dimmer: 'bar_chase', floor: 'wings_up', balcony: 'flare_sweep', lasers: ['tunnel_cone', 'converging_bundle'], laserColors: 'ac' }),
    buildup('build-blades', 'cross_blades', { moveSpeed: 0.75, heads: 'outer', colorScheme: 'split_ab', dimmer: 'snare_snap', floor: 'cross_high', balcony: 'high_fan', lasers: ['wiper_blades', 'converging_bundle'], laserColors: 'c' }),
  ],
  drop: [
    drop('drop-prism', 'circle_ballyhoo', { moveSpeed: 0.75, step: 0, heads: 'all', colorScheme: 'split_ab', dimmer: 'all_full', floor: 'shoulders_fan', balcony: 'flare_sweep', lasers: ['prism_spin', 'crossing_fans'], laserColors: 'bc',
      impact: 'AAA.LLL.BB.BLLL.AA..LLLLBBLLSSSS', loop: 'PPPPPPPPPPPPPPPPPPPPPPPPLLLLSSSS' }),
    drop('drop-crossfire', 'cross_blades', { moveSpeed: 0.85, heads: 'outer', colorScheme: 'mono_a', dimmer: 'odd_even_beat', floor: 'cross_high', balcony: 'cross_stage', ring: 'split_strobe', lasers: ['crossing_fans', 'beam_chase'], laserColors: 'bc',
      impact: 'AA.SLLLLB.B.LLLLW...LLLLBLBLSSSS', loop: 'BBLLBBLLBBLLBBLLBBLLBBLLLLLLSS..' }),
    drop('drop-tunnel', 'fan_wide', { moveSpeed: 0.7, heads: 'all', colorScheme: 'mono_b', dimmer: 'kick_pump', gobo: 4, floor: 'pulse_out', tubes: 'vu_meters', lasers: ['tunnel_cone', 'prism_spin'], laserColors: 'ac',
      impact: 'A...LLLLBBBBLLLLS.S.BBBBLLLLSSSS', loop: 'LLLLLLLLBBBBBBBBLLLLLLLLBBBBSSSS' }),
    drop('drop-cage', 'diagonal_slash', { moveSpeed: 0.8, heads: 'all', colorScheme: 'truss_bands', dimmer: 'snare_snap', balcony: 'high_fan', ring: 'split_strobe', tubes: 'z_wave', lasers: ['lattice_grid', 'crowd_rain'], laserColors: 'b',
      impact: 'AALLBBLLFF..LLLLAALLBBLLS.S.SSSS', loop: 'BBBBLLBBBBBBLLBBBBBBLLBBB.B.SSSS' }),
    drop('drop-mirror', 'wave_sweep', { moveSpeed: 0.9, heads: 'far', colorScheme: 'high_contrast_ac', dimmer: 'bar_chase', floor: 'cross_high', balcony: 'flare_sweep', lasers: ['mirror_burst', 'finger_fan'], laserColors: 'ab',
      impact: 'A..ALLLLB..BLLLLWWLLBBLLBB..SSSS', loop: 'PPPPLLLLPPPPLLLLPPPPLLLLPPSSPPSS' }),
    drop('drop-vortex', 'mirror_tilt', { moveSpeed: 0.8, heads: 'outer', colorScheme: 'split_ab', dimmer: 'kick_pump', floor: 'shoulders_fan', balcony: 'cross_stage', ring: 'split_strobe', lasers: ['ring_vortex', 'tunnel_cone'], laserColors: 'c',
      impact: 'AA..LLLLLL..BBBBAA..LLLLSS..SSSS', loop: 'BBPPBBPPBBPPLLLLBBPPBBPPLLLLSSSS' }),
    drop('drop-rain', 'pillars_down', { moveSpeed: 0.7, heads: 'all', colorScheme: 'alternating_abc', dimmer: 'odd_even_beat', gobo: 1, beamScale: 0.6, floor: 'pulse_out', tubes: 'rain_chase', lasers: ['crowd_rain', 'ring_vortex'], laserColors: 'ab',
      impact: 'AAFFLLLLBBFFLLLLS...LLLLBBLLSSSS', loop: 'LLLLBBBBLLLLBBBBLLLLBBBBLLBBSS..' }),
    drop('drop-chase', 'circle_ballyhoo', { moveSpeed: 0.6, heads: 'all', colorScheme: 'mono_a', dimmer: 'bar_chase', floor: 'cross_high', balcony: 'high_fan', tubes: 'z_wave', lasers: ['beam_chase', 'lattice_grid'], laserColors: 'ac',
      impact: 'A.A.LLLLBBLLBBLLA.A.LLLL....SSSS', loop: 'PPPPPPLLPPPPPPLLPPPPPPLLBB..SSSS' }),
  ],
  outro: [
    intro('outro-pillars', 'pillars_down', { moveSpeed: 0.1, heads: 'inner', gobo: 2, dimmer: 'half_sparse', intensity: 0.45, lasers: ['lonely_beams', 'off'] }),
    intro('outro-warm-drift', 'slow_cathedral', { moveSpeed: 0.08, heads: 'far', colorScheme: 'warm_gold_a', dimmer: 'breathe_slow', intensity: 0.42, blinder: 'warm_ambience' }),
    intro('outro-thin-fan', 'fan_wide', { moveSpeed: 0.12, heads: 'tight', colorScheme: 'mono_b', dimmer: 'half_sparse', intensity: 0.4, tubes: 'rain_chase', lasers: ['off', 'lonely_beams'], laserColors: 'a' }),
    intro('outro-horizon', 'crowd_horizon', { moveSpeed: 0.09, heads: 'outer', dimmer: 'breathe_slow', intensity: 0.38, balcony: 'crowd_rim', ring: 'off' }),
  ],
};

const SECTION_START: Record<Section, number> = { silence: 0, intro: 2, groove: 0, breakdown: 0, buildup: 0, drop: 5, outro: 1 };

/** Walks through all looks of a section in a fixed stride, so that every one appears before any repeats. */
export function selectPhraseLook(section: Section, phraseIndex: number): LookPreset {
  const list = SECTION_LOOKS[section];
  const n = list.length;
  const stride = n === 8 ? 3 : n === 6 ? 5 : n - 1;
  return list[(Math.max(0, phraseIndex) * stride + SECTION_START[section]) % n];
}

/** the 1/8 note of the score that is playing */
export function scoreAt(look: LookPreset, dropBeats: number): string {
  if (dropBeats < 0 || !look.impact) return 'P';
  const eighth = Math.floor(dropBeats * 2 + 1e-4);
  return eighth < 32 ? look.impact[eighth] : look.loop[eighth % 32];
}

export interface CueFrame {
  look: LookPreset;
  /** true on the frame a new look starts: dark fixtures jump to their new position */
  snapCue: boolean;
  /** 0 = blackout, 1 = full */
  master: number;
  inDropImpact: boolean;
  /** beats since the drop, -1 outside a drop */
  dropBeats: number;
  /** 1 on the first beat of a drop, gone after about a beat */
  dropBeat1Burst: number;
  /** alternates every beat during a drop */
  contrastFlip: number;

  // how far each part of the rig is up right now
  beams: number;
  floor: number;
  wash: number;
  pixels: number;
  /** scales the light of the LED walls on the room, so that black really is black */
  room: number;

  /** kick and snare as the rig may use them (one slow pulse with reduceFlashing) */
  kick: number;
  snare: number;
  /** steps per beat for fast on/off patterns */
  stepRate: number;

  strobeFlash: number;
  /** how strongly the strobe lights the whole room */
  strobeRoom: number;
  strobeAll: boolean;
  blinderDrive: number;

  colA: THREE.Color;
  colB: THREE.Color;
  colC: THREE.Color;
  /** the DJ picked the colours: nothing but them and white */
  chosen: boolean;
  bleach: number;

  laserLook: LaserLook;
  laserMaster: number;
  /** beats since this laser look started */
  laserBeats: number;

  scratchRate: number;
  accentPop: number;
  /** 0.15..1, the rig stumbles while decks clash */
  hesitation: number;
  bassCut: number;
  filter: number;
  backspinSpin: number;
  loopRoll: number;
  hazeDensity: number;
}

const HAZE: Record<Section, number> = { silence: 0.008, intro: 0.015, groove: 0.014, breakdown: 0.02, buildup: 0.016, drop: 0.0125, outro: 0.015 };
/** seconds a strobe flash is fully lit, then fades. About three frames at 60 fps, so no flash is ever missed */
const FLASH_ON = 0.034;
const FLASH_FADE = 0.02;
const MAX_FLASH_HZ = 11.9;
const MAX_STROBE_BEATS = 32;

/** 1 while a flash of a strobe with `div` flashes per beat is lit */
function strobeGate(beat: number, div: number, bps: number): number {
  const p = beat * div;
  const t = (p - Math.floor(p)) / (div * bps);
  return t < FLASH_ON ? 1 : clamp01(1 - (t - FLASH_ON) / FLASH_FADE);
}

/** 1 at the moment of an event, fading out over `length` seconds */
function decay(age: number, rate: number, length: number): number {
  return age >= 0 && age < length ? Math.exp(-age * rate) : 0;
}

export class CueEngine {
  readonly frame: CueFrame = {
    look: SECTION_LOOKS.groove[0], snapCue: false, master: 1, inDropImpact: false, dropBeats: -1, dropBeat1Burst: 0, contrastFlip: 0,
    beams: 1, floor: 1, wash: 0.2, pixels: 1, room: 1, kick: 0, snare: 0, stepRate: 4,
    strobeFlash: 0, strobeRoom: 1, strobeAll: false, blinderDrive: 0,
    colA: new THREE.Color(1, 1, 1), colB: new THREE.Color(1, 1, 1), colC: new THREE.Color(1, 1, 1), chosen: false, bleach: 0,
    laserLook: 'off', laserMaster: 0, laserBeats: 0,
    scratchRate: 0, accentPop: 0, hesitation: 1, bassCut: 0, filter: 0, backspinSpin: 0, loopRoll: 0, hazeDensity: 0.015,
  };

  private lastTime = -1;
  private calm = false;
  private cutSwapUntil = -1;
  private cutParity = 0;
  private fxAccentTime = -10;
  private fxAccentStrength = 0;
  private bassReturnTime = -10;
  private backspinTime = -10;
  private loopRollTime = -10;
  private fakeoutTime = -10;
  private loopTurn = 0;
  private strobeBeats = 0;

  // cue list position
  private section: Section | null = null;
  private sectionBeat = 0;
  private lastSectionTime = 0;
  private slot = -1;
  private look: LookPreset = SECTION_LOOKS.groove[0];
  private readonly usedPhrase = new Map<Section, number>();
  private readonly usedLook = new Map<Section, string>();

  reset(): void {
    this.lastTime = -1;
    this.cutSwapUntil = -1;
    this.cutParity = 0;
    this.fxAccentTime = this.bassReturnTime = this.backspinTime = this.loopRollTime = this.fakeoutTime = -10;
    this.fxAccentStrength = 0;
    this.strobeBeats = 0;
    this.section = null;
    this.usedPhrase.clear();
    this.usedLook.clear();
  }

  onEvent(event: ShowEvent): void {
    switch (event.type) {
      case 'cut':
        this.cutParity = 1 - this.cutParity;
        this.cutSwapUntil = event.time + 4.0;
        this.accent(event.time, 0.7 * event.strength);
        break;
      case 'fxHit':
      case 'hotcue':
        this.accent(event.time, 0.65 + 0.35 * event.strength);
        break;
      case 'bassReturn':
        this.bassReturnTime = event.time;
        break;
      case 'backspin':
        this.backspinTime = event.time;
        break;
      case 'loopRoll':
        this.loopRollTime = event.time;
        break;
      case 'fakeout':
        this.fakeoutTime = event.time;
        break;
      default:
        break;
    }
  }

  private accent(time: number, strength: number): void {
    // somebody who drums on the pads must not make the room flicker
    if (this.calm && time - this.fxAccentTime < 0.6 && time >= this.fxAccentTime) return;
    this.fxAccentTime = time;
    this.fxAccentStrength = clamp01(strength);
  }

  /** keeps track of the section and picks the look. Everything counts from the beat the section started on */
  private followCueList(show: ShowState, beat: number, bps: number): boolean {
    // a new section, or the same one again (a second drop straight after the first)
    const restarted = show.sectionTime < this.lastSectionTime - 0.05;
    const joined = this.section === null || beat < this.sectionBeat - 1;
    if (this.section !== show.section || restarted || joined) {
      this.section = show.section;
      this.sectionBeat = joined ? Math.round(beat - show.sectionTime * bps) : Math.round(beat);
      this.slot = -1;
    }
    this.lastSectionTime = show.sectionTime;

    const slot = Math.max(0, Math.floor((beat - this.sectionBeat + 1e-3) / 32));
    if (slot === this.slot) return false;
    this.slot = slot;
    const s = show.section;
    let phrase = Math.max(0, Math.floor((this.sectionBeat + 0.5) / 32)) + slot;
    const last = this.usedPhrase.get(s);
    if (last !== undefined && phrase <= last) phrase = last + 1;
    if (selectPhraseLook(s, phrase).id === this.usedLook.get(s)) phrase++;
    this.usedPhrase.set(s, phrase);
    this.look = selectPhraseLook(s, phrase);
    this.usedLook.set(s, this.look.id);
    return true;
  }

  update(show: ShowState, quality: QualitySettings): CueFrame {
    if (this.lastTime >= 0 && (show.time < this.lastTime - 0.01 || show.time - this.lastTime > 0.5)) this.reset();
    this.lastTime = show.time;

    const f = this.frame;
    const calm = this.calm = quality.reduceFlashing;
    const bps = (show.bpm > 10 ? show.bpm : 128) / 60;
    const locked = show.beatConfidence >= 0.3;
    const beat = locked ? show.beat : show.time * bps;
    const beatPhase = beat - Math.floor(beat);

    f.snapCue = this.followCueList(show, beat, bps);
    const look = f.look = this.look;
    const inSection = Math.max(0, beat - this.sectionBeat);
    const inLook = inSection % 32;

    const fakeoutAge = show.time - this.fakeoutTime;
    const fakeoutDim = fakeoutAge >= 0.15 && fakeoutAge < 0.75 ? 0.12 : 1.0;
    f.master = clamp01((1 - (show.manual.blackout ? 1 : show.blackout)) * fakeoutDim);

    const isDrop = show.section === 'drop';
    f.dropBeats = isDrop ? inSection : -1;
    f.inDropImpact = isDrop && inSection < 16;
    f.dropBeat1Burst = isDrop && inSection < 1.25 ? Math.exp(-inSection * 3.4) : 0;
    f.contrastFlip = isDrop ? Math.floor(inSection + 1e-4) & 1 : 0;

    // One pulse for the whole rig. The beat grid keeps it going when the audio has no clear kick
    if (calm) {
      const slow = 0.5 + 0.5 * Math.cos(beat * Math.PI);
      f.kick = 0.25 + 0.4 * slow * slow;
      f.snare = 0.3;
    } else {
      f.kick = isDrop && locked ? Math.max(show.kick, 0.9 * Math.exp(-beatPhase * 5)) : show.kick;
      f.snare = show.snare;
    }
    f.stepRate = calm ? 0.5 : 4;

    // every time a loop jumps back, the rig hits
    const turn = show.loop.beats >= (calm ? 2 : 1) ? Math.floor((show.beat - show.loop.start) / show.loop.beats + 0.02) : 0;
    if (turn > this.loopTurn) this.accent(show.time, 0.55);
    this.loopTurn = turn;

    // ─── accents that decay from the moment of an event ───
    const fxPop = decay(show.time - this.fxAccentTime, 5.2, 1.2) * this.fxAccentStrength;
    const bassPop = decay(show.time - this.bassReturnTime, 5, 0.9);
    const barPop = locked && !calm && show.barPhase < 0.12 ? Math.exp(-show.barPhase * 28) * 0.35 : 0;
    f.accentPop = clamp01(Math.max(fxPop, bassPop, barPop, f.dropBeat1Burst));
    f.backspinSpin = decay(show.time - this.backspinTime, 2.2, 1.6);
    f.loopRoll = calm ? 0 : decay(show.time - this.loopRollTime, 2.4, 1.5);

    // ─── the DJ's hands ───
    f.bassCut = clamp01(show.bassCut);
    f.filter = clamp(show.filter, -1, 1);
    let rate = 0;
    if (show.scratch > 0.05) {
      const d = show.decks[0].audible >= show.decks[1].audible ? show.decks[0] : show.decks[1];
      rate = Math.abs(d.rate) > 0.05 ? d.rate : Math.sin(show.time * 24) * 2.0;
    }
    f.scratchRate = rate * show.scratch;
    f.hesitation = show.confusion > 0.05
      ? lerp(1, 0.25 + 0.55 * (0.5 + 0.5 * Math.sin(show.time * (calm ? 3 : 11.3) + Math.sin(show.time * 4.7) * 2)), show.confusion)
      : 1;

    this.levels(show, look, inSection, inLook, calm, beatPhase);
    this.colours(show, inSection);
    this.strobes(show, quality, look, beat, bps, inSection, fxPop);

    // ─── blinders ───
    let blinder = f.blinderDrive;
    if (look.blinder === 'warm_ambience') blinder = Math.max(blinder, 0.14 + 0.08 * Math.sin(beat * 0.35));
    else if (look.blinder === 'bar_pop') blinder = Math.max(blinder, barPop * 0.8);
    else if (look.blinder === 'buildup_swell') blinder = Math.max(blinder, Math.pow(show.buildup, 3) * 0.28);
    blinder = Math.max(blinder, fxPop * 0.8, bassPop * 0.85);
    if (show.section === 'silence' || show.manual.strobe) blinder = 0;
    f.blinderDrive = clamp01(blinder * (calm ? 0.55 : 1)) * f.master;

    // ─── lasers ───
    const half = inLook < 16 ? 0 : 1;
    f.laserLook = look.lasers[half];
    f.laserBeats = inLook - half * 16;
    if (show.manual.lasers && show.section !== 'silence') {
      if (f.laserLook === 'off' || f.laserLook === 'lonely_beams' || f.laserLook === 'liquid_sky') f.laserLook = 'prism_spin';
      f.laserMaster = 1.25 * f.master;
    } else if (show.manual.lasers) {
      f.laserLook = 'finger_fan';
      f.laserMaster = f.master;
    } else {
      f.laserMaster *= look.laserIntensity * (1 - f.bassCut * 0.2) * f.master * f.hesitation;
    }
    if (f.laserLook === 'off') f.laserMaster = 0;

    f.hazeDensity = HAZE[show.section];
    return f;
  }

  /** how far up every part of the rig is */
  private levels(show: ShowState, look: LookPreset, inSection: number, inLook: number, calm: boolean, beatPhase: number): void {
    const f = this.frame;
    const k = f.kick;
    // the light on the people follows the kick too, but stays long enough to see their faces
    const g = calm ? k : Math.max(k, Math.exp(-beatPhase * 2.3));
    f.blinderDrive = 0;
    f.room = 1;
    f.strobeAll = false;
    switch (show.section) {
      case 'silence':
        f.beams = f.floor = f.pixels = f.laserMaster = 0; f.wash = 0.08;
        return;
      case 'intro':
      case 'outro':
        f.beams = 0.9; f.floor = 0.6; f.wash = 0.1 + 0.05 * k; f.pixels = 0.55; f.laserMaster = 1; f.room = 0.6;
        return;
      case 'groove':
        // lasers breathe: two bars of space, then they come in for the rest of their 16 beats
        f.beams = 1; f.floor = 0.8; f.wash = 0.1 + 0.5 * g; f.pixels = 0.75; f.room = 0.55;
        f.laserMaster = inLook % 16 >= 8 || look.lasers[0] === look.lasers[1] ? 1 : 0;
        return;
      case 'breakdown':
        f.beams = 0.85; f.floor = 0.5; f.wash = 0.05; f.pixels = 0.35; f.laserMaster = 1; f.room = 0.45;
        return;
      case 'buildup': {
        const b = show.buildup;
        f.beams = lerp(0.5, 1.1, b); f.floor = lerp(0.35, 1.1, b); f.wash = 0.04 + 0.08 * b * f.snare; f.pixels = lerp(0.4, 1.2, b);
        f.laserMaster = lerp(0.55, 1.15, b); f.room = 0.55;
        return;
      }
      case 'drop':
        break;
    }

    const c = calm ? 'P' : scoreAt(look, inSection);
    f.beams = f.floor = f.wash = f.laserMaster = 0; f.pixels = 0.04; f.room = 0.16;
    switch (c) {
      case 'A':
        f.beams = 1.15; f.floor = 1.1; f.wash = 0.6 + 1.6 * g; f.pixels = 1.1; f.laserMaster = 1.1; f.room = 0.6; f.blinderDrive = 0.75 * k;
        break;
      case 'P':
        f.beams = 0.1 + 1.05 * k; f.floor = 0.1 + 0.9 * k; f.wash = 0.2 + 2.2 * g; f.pixels = 0.35 + 0.5 * k; f.laserMaster = 0.85; f.room = 0.45;
        break;
      case 'B':
        f.beams = 0.12 + 1.1 * k; f.floor = 0.7 * k; f.wash = 0.15 + 2.3 * g; f.pixels = 0.3 + 0.4 * k; f.room = 0.45;
        break;
      case 'L':
        // the beams themselves throw a little of their colour on the heads below
        f.laserMaster = 1.2; f.wash = 0.3 + 0.5 * g;
        break;
      case 'S':
        f.strobeAll = true; f.pixels = 0; f.room = 0.08;
        break;
      case 'F':
        f.floor = 1.2; f.pixels = 0.9; f.wash = 0.3 + 0.8 * g;
        break;
      case 'W':
        f.blinderDrive = 1; f.wash = 0.1; f.pixels = 0.2;
        break;
      default:
        break;
    }
    // hands on the record come first: a scratch opens the rig, whatever the score says
    if (show.scratch > 0.05) {
      f.strobeAll = false;
      f.beams = Math.max(f.beams, 0.9);
      f.laserMaster = Math.max(f.laserMaster, 0.9);
      f.wash = Math.max(f.wash, 0.12);
    }
  }

  private colours(show: ShowState, inSection: number): void {
    const f = this.frame;
    const cutSwap = show.time < this.cutSwapUntil && this.cutParity === 1;
    // colours trade places every beat of the impact, then every two bars
    const dropSwap = show.section === 'drop' && (f.inDropImpact ? f.contrastFlip === 1 : (Math.floor(inSection / 8) & 1) === 1);
    const swap = cutSwap !== dropSwap;
    f.colA.copy(swap ? show.palette.b : show.palette.a);
    f.colB.copy(swap ? show.palette.a : show.palette.b);
    f.colC.copy(show.palette.c);
    f.chosen = show.palette.chosen;

    const build = show.section === 'buildup' ? Math.pow(show.buildup, 1.9) * 0.7 : 0;
    f.bleach = clamp01(Math.max(build, f.filter > 0 ? f.filter * 0.62 : 0));
    if (f.bleach > 0.001) {
      f.colA.lerp(WHITE, f.bleach);
      f.colB.lerp(WHITE, f.bleach * 0.8);
      f.colC.lerp(WHITE, f.bleach * 0.7);
    }
  }

  private strobes(show: ShowState, quality: QualitySettings, look: LookPreset, beat: number, bps: number, inSection: number, fxPop: number): void {
    const f = this.frame;
    const manual = show.manual.strobe;
    const sixteenth = bps * 4 <= MAX_FLASH_HZ ? 4 : 2;
    const beats = show.dt * bps;
    let flash = 0;
    let running = false;
    f.strobeRoom = 0.5;

    if (quality.reduceFlashing) {
      // no flashes at all: a slow white swell, one per two bars, and nothing else goes dark for it
      if (manual || (look.strobe === 'score' && inSection % 16 >= 12)) {
        const swell = 0.5 - 0.5 * Math.cos(beat * Math.PI * 0.25);
        flash = 0.3 * swell;
      }
      f.strobeAll = false;
    } else if (manual || f.strobeAll) {
      running = true;
      // after 8 bars without a break only the beat itself is left
      const div = this.strobeBeats > MAX_STROBE_BEATS ? 1 : manual && beat % 8 < 4 ? 2 : sixteenth;
      flash = strobeGate(beat, div, bps);
      f.strobeRoom = 3.4;
      if (manual) {
        f.strobeAll = true;
        f.beams = f.floor = f.wash = f.pixels = f.laserMaster = 0;
        f.room = 0.05;
      }
    } else if (look.strobe === 'buildup_ramp' && show.buildup > 0.35) {
      // 1/4, 1/8, 1/16 like the snare roll
      running = true;
      const div = show.buildup < 0.6 ? 1 : show.buildup < 0.82 ? 2 : sixteenth;
      flash = strobeGate(beat, div, bps) * lerp(0.25, 1, (show.buildup - 0.35) / 0.65);
      f.strobeRoom = lerp(0.15, 0.4, show.buildup);
    } else if (look.strobe === 'snare_tick' && f.snare > 0.8) {
      flash = (f.snare - 0.8) * 1.4;
      f.strobeRoom = 0.3;
    }
    if (f.dropBeat1Burst > 0.3 && !quality.reduceFlashing) {
      flash = Math.max(flash, f.dropBeat1Burst);
      f.strobeRoom = Math.max(f.strobeRoom, 1.3);
    }
    if (fxPop > 0.35) flash = Math.max(flash, fxPop * (quality.reduceFlashing ? 0.2 : 0.7));

    this.strobeBeats = running ? this.strobeBeats + beats : Math.max(0, this.strobeBeats - beats * 2);
    f.strobeFlash = clamp01(flash) * clamp01(quality.strobeIntensity) * f.master;
  }
}

const WHITE = new THREE.Color(1, 1, 1);
