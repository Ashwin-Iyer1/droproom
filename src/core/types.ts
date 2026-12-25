/**
 * DROPROOM CORE CONTRACT. Every module depends on this file, so change it only through the integrator.
 *
 * Data flow:  bridge / MIDI / audio  ->  ShowBrain  ->  ShowState + ShowEvents  ->  visual + sound modules
 */
import type * as THREE from 'three';

// ───────────────────────────── DJ state ─────────────────────────────

export type DeckIndex = 0 | 1;

/**
 * A loop button of the controller: begin or end of a loop, a pad that starts so many beats and ends them when it is pressed again, or
 * 4 BEAT/EXIT, which starts four beats and ends every loop
 */
export type LoopButton = 'in' | 'out' | '4 beat/exit' | number;

/** One deck as the crowd should perceive it. All numbers are already normalised. */
export interface DeckState {
  loaded: boolean;
  playing: boolean;
  title: string;
  artist: string;
  key: string;
  /** current (tempo adjusted) BPM, 0 if unknown */
  bpm: number;
  positionSec: number;
  durationSec: number;
  /** playback speed relative to normal: 1 = normal, 0 = stopped, negative = backwards (scratch / backspin) */
  rate: number;
  /** 0..1, how loudly this deck reaches the crowd (fader x crossfader x trim) */
  audible: number;
  trim: number;   // -1..1, 0 = centre
  hi: number;     // -1..1, 0 = centre, -1 = killed
  mid: number;    // -1..1
  low: number;    // -1..1
  filter: number; // -1..1, <0 low-pass, >0 high-pass, 0 = off
  fader: number;  // 0..1
  jogAngle: number; // radians, accumulates with playback, used by the booth model
  jogTouched: boolean;
  looping: boolean;
  synced: boolean;
  /** 8 pad brightness values 0..1 */
  pads: Float32Array;
}

export interface MixerState {
  crossfader: number; // -1 (deck 1) .. 1 (deck 2)
  fxDepth: number;    // 0..1
  fxOn: boolean;
  /** 0 = only deck 1 audible, 1 = only deck 2 audible, 0.5 = equal */
  blend: number;
}

// ───────────────────────────── Music state ─────────────────────────────

export type Section = 'silence' | 'intro' | 'groove' | 'breakdown' | 'buildup' | 'drop' | 'outro';

export interface Palette {
  name: string;
  /** the DJ picked these colours: nothing but them and white may light the room */
  chosen: boolean;
  /** linear-space RGB, components 0..1. a = dominant, b = contrast, c = accent */
  a: THREE.Color;
  b: THREE.Color;
  c: THREE.Color;
}

/** Continuous state, mutated in place every frame. Never store references to nested values across frames. */
export interface ShowState {
  time: number; // seconds since app start
  dt: number;

  // musical clock
  bpm: number;          // 0 = unknown
  beat: number;         // continuous beat counter; Math.floor(beat) is the beat index, beat % 4 < 1 is the downbeat
  beatPhase: number;    // 0..1 inside the beat, 0 = the kick
  barPhase: number;     // 0..1 over 4 beats
  phrasePhase: number;  // 0..1 over 32 beats
  beatConfidence: number; // 0..1, below ~0.3 animate freely instead of locking to the beat
  /**
   * whole beats that `beat` has jumped over so far, to line up with the bars and phrases of a new place in the track. Nobody has heard them:
   * whatever moves smoothly follows `beat - skipped`, which never jumps
   */
  skipped: number;
  /** beats since the phrase of the track began. Stands still while a loop keeps the story waiting */
  phraseBeat: number;

  // audio (all 0..1, auto-gained so that a typical club master sits around 0.6-0.8)
  level: number;
  bass: number;
  mid: number;
  high: number;
  kick: number;   // 1 at every kick, decays within ~200 ms
  snare: number;
  hat: number;
  /** 64 log-spaced bands, 0..1 */
  spectrum: Float32Array;

  // narrative
  section: Section;
  sectionTime: number;  // seconds since the section began
  /** 0..1 tension. Rises through a build-up, 1 right before the drop, 0 otherwise */
  buildup: number;
  /** beats until the next expected drop, Infinity if unknown. Never goes back in a loop */
  dropIn: number;
  /** the DJ keeps the drop waiting, with a loop or by holding the bass back: nobody knows when it comes */
  dropWaits: boolean;
  /** 1 at the drop, decays to 0 over roughly 16 bars */
  dropEnergy: number;
  /** 0..1 how hard the room is going right now (smooth) */
  energy: number;
  /** 0..1 slow memory of how well the night is going */
  hype: number;
  /** 0..1, >0 while two decks clash or the music dies unexpectedly. The crowd gets confused */
  confusion: number;

  // DJ gestures as heard by the crowd
  filter: number;    // -1..1 weighted by audibility
  bassCut: number;   // 0..1, 1 = the bass is fully killed by EQ or filter
  scratch: number;   // 0..1
  /** the loop the crowd is hearing: its length in beats (0 = none) and the beat it was noticed on, which is the beginning of the loop */
  loop: { beats: number; start: number };
  decks: [DeckState, DeckState];
  mixer: MixerState;

  // look
  palette: Palette;
  /** 0 = normal, 1 = all lights out (pre-drop blackout) */
  blackout: number;
  /** manual overrides from the keyboard */
  manual: { strobe: boolean; lasers: boolean; blackout: boolean };
}

export type ShowEventType =
  | 'beat' | 'bar' | 'phrase'
  | 'start' | 'stop'
  | 'groove' | 'breakdown' | 'buildup' | 'preDrop' | 'drop' | 'fakeout'
  | 'bassCut' | 'bassReturn' | 'filterSweep'
  | 'scratch' | 'backspin' | 'hotcue' | 'loopRoll' | 'fxHit'
  | 'trackLoaded' | 'transitionStart' | 'transitionEnd' | 'cut' | 'clash'
  | 'co2' | 'confetti' | 'pyro' | 'wave';

/** One-shot moments. `strength` is 0..1. 'preDrop' fires ~1 beat before the drop. 'wave' = the DJ waves at the crowd. */
export interface ShowEvent {
  type: ShowEventType;
  time: number;
  beat: number;
  strength: number;
  deck?: DeckIndex;
}

// ───────────────────────────── Modules ─────────────────────────────

export interface QualitySettings {
  preset: 'low' | 'medium' | 'high' | 'ultra';
  crowdCount: number;
  /** render resolution multiplier on top of CSS pixels */
  pixelRatio: number;
  msaa: 0 | 2 | 4;
  /** true = no strobing above ~2 Hz, softened flashes. MUST be honoured by every module that flashes */
  reduceFlashing: boolean;
  /** user master brightness for strobes 0..1 */
  strobeIntensity: number;
}

/** live pictures the app can hand to the stage. Values change at runtime, so check them every frame */
export interface StageMedia {
  /** live capture of the rekordbox window for the laptop in the booth, null when unavailable */
  laptop: HTMLVideoElement | null;
  /** the DJ's name for screens and signs, '' when none was given. Can change at any time */
  djName: string;
}

export interface StageContext {
  media: StageMedia;
  renderer: THREE.WebGLRenderer;
  scene: THREE.Scene;
  camera: THREE.PerspectiveCamera;
  quality: QualitySettings;
  lighting: import('../render/lighting').StageLighting;
  /** resolved opaque depth and camera info, valid for objects on LAYER_SOFT / LAYER_CRISP */
  depth: import('../render/pipeline').DepthUniforms;
  /** base URL for files in /public/assets, ends with a slash */
  assetBase: string;
  reportProgress(fraction: number, label: string): void;
}

export interface ShowModule {
  readonly name: string;
  init(ctx: StageContext): Promise<void> | void;
  /** called once per frame before rendering */
  update(show: ShowState, ctx: StageContext): void;
  onEvent?(event: ShowEvent, show: ShowState, ctx: StageContext): void;
  onQualityChanged?(ctx: StageContext): void;
  dispose?(): void;
}

/** Every visual module folder exports this as default from its index.ts */
export type ModuleFactory = () => ShowModule;
