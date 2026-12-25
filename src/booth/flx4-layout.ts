/**
 * Exact Pioneer DDJ-FLX4 physical layout in millimetres, measured directly from the top and rear reference drawings.
 *
 * Coordinate frame (local to controller centre):
 *   +X = DJ's right (Deck 2), -X = DJ's left (Deck 1)
 *   +Z = front edge towards DJ (PLAY / TEMPO / CROSSFADER), -Z = rear edge towards crowd (LOAD / JACKS)
 *   +Y = up; y = 0 is the bottom of the chassis (sitting on the isolation riser)
 */

export const MM = 0.001; // metres per millimetre

export const FLX4 = {
  /** Real outer dimensions (mm) */
  width: 482.0,
  depth: 272.8,
  /** Main chassis thickness (mm); total height with knobs/jog = 59.2 mm */
  bodyH: 36.0,
  /** Slightly raised centre mixer section (+2.2 mm step) */
  mixerRaise: 2.2,
  /** Corner radius of chassis (mm) */
  cornerR: 8.5,
  /** Vertical seam boundaries of the centre mixer section */
  mixerHalfW: 77.0,
  /** Inner channel strip boundaries */
  innerHalfW: 40.0,
  /** Exact translation offset from Deck 1 to Deck 2 (identical layout, not mirrored) */
  deckShiftX: 314.8,
  /** True jog platter diameter = 111.6 mm */
  jogPlatterR: 55.8,
  jogOuterR: 64.0,
  jogWellR: 67.5,
  jogHeight: 19.5,
} as const;

export interface Vec2MM {
  readonly x: number;
  readonly z: number;
}

/** Deck 1 control coordinates in mm (add FLX4.deckShiftX to x for Deck 2). */
export const DECK1_LAYOUT = {
  jog: { x: -157.4, z: -22.5 },
  loopIn: { x: -218.2, z: -108.5 },
  loopOut: { x: -192.7, z: -108.5 },
  loop4Beat: { x: -167.2, z: -108.5 },
  callLeft: { x: -142.2, z: -108.5 },
  callRight: { x: -121.0, z: -108.5 },
  beatSync: { x: -96.3, z: -108.5 },
  shift: { x: -218.2, z: 49.0 },
  cue: { x: -218.2, z: 77.0 },
  play: { x: -218.2, z: 106.0 },
  padColsX: [-190.7, -168.6, -146.5, -124.4] as readonly number[],
  padModeZ: 65.0,
  padRowsZ: [88.2, 110.6] as readonly number[],
  padSize: 15.2,
  padRimSize: 17.8,
  tempoX: -96.8,
  tempoZ: 79.0,
  tempoSlotLen: 66.0,
  tempoTravel: 24.5, // half-travel (±24.5 mm)
} as const;

export const MIXER_LAYOUT = {
  browse: { x: 0, z: -122.0 },
  load: [
    { x: -32.0, z: -118.5 },
    { x: 32.0, z: -118.5 },
  ] as readonly [Vec2MM, Vec2MM],
  backBtn: { x: 0, z: -108.0 },
  viewBtn: { x: 32.0, z: -108.0 },

  /** Channel EQ & Filter columns */
  chX: [-20.0, 20.0] as readonly [number, number],
  trimZ: -97.0,
  hiZ: -73.0,
  midZ: -45.0,
  lowZ: -15.5,
  cfxZ: 10.5,
  chCueZ: 30.5,

  /** Channel level meters (2 columns x 5 elongated LED bars) */
  meterX: [-4.5, 4.5] as readonly [number, number],
  meterSegsZ: [-29.5, -38.2, -46.9, -55.6, -64.3] as readonly number[], // bottom -> top (peak)
  midiLed: { x: 0, z: -84.0 },

  /** Channel faders */
  chFaderZ: 69.5,
  chFaderSlotLen: 48.0,
  chFaderTravel: 18.5, // half-travel: +18.5 (0) to -18.5 (1)

  /** Crossfader */
  crossfaderZ: 117.5,
  crossfaderSlotLen: 50.0,
  crossfaderTravel: 19.5, // half-travel: -19.5 (deck 1) to +19.5 (deck 2)

  /** Left mixer column */
  leftColX: -57.2,
  micLevel: { x: -57.2, z: -48.5 },
  smartCfx: { x: -57.2, z: 3.0 },
  hpMix: { x: -57.2, z: 34.5 },
  hpLevel: { x: -57.2, z: 62.5 },
  smartFader: { x: -57.2, z: 89.0 },

  /** Right mixer column (MASTER + BEAT FX) */
  rightColX: 57.2,
  masterLevel: { x: 57.2, z: -97.0 },
  masterCue: { x: 57.2, z: -72.0 },
  fxChSwitch: { x: 57.2, z: -24.0 },
  fxSelect: { x: 57.2, z: 3.0 },
  fxBeatLeft: { x: 50.2, z: 29.0 },
  fxBeatRight: { x: 64.2, z: 29.0 },
  fxDepth: { x: 57.2, z: 59.5 },
  fxOnOff: { x: 57.2, z: 89.0 },
} as const;

/** Rear panel ports at z = -FLX4.depth / 2 (mm from centre along X). */
export const REAR_PORTS = {
  kensingtonX: -147.0,
  micAttX: -123.0,
  micJackX: -108.0,
  rcaLeftX: -74.0,
  rcaRightX: -60.0,
  monoSwitchX: 31.0,
  usbDataX: 55.0,
  usbPowerX: 75.0,
  /** Front panel 3.5mm headphone jack at z = +FLX4.depth / 2 */
  frontHeadphoneX: -57.2,
} as const;

/** Helper to get a deck control position in mm for deck 0 or 1. */
export function deckPosMM(deck: 0 | 1, p: Vec2MM): Vec2MM {
  return deck === 0 ? p : { x: p.x + FLX4.deckShiftX, z: p.z };
}

/** Convert controller mm (x, z) to UV [0..1] on the top faceplate canvas (u left->right, v rear->front for canvas Y). */
export function mmToCanvasUV(xMM: number, zMM: number): [number, number] {
  return [xMM / FLX4.width + 0.5, zMM / FLX4.depth + 0.5];
}
