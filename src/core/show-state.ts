import type { DeckState, QualitySettings, ShowState } from './types';
import { PALETTES, clonePalette } from './palettes';

export function createDeckState(): DeckState {
  return {
    loaded: false, playing: false, title: '', artist: '', key: '', bpm: 0, positionSec: 0, durationSec: 0, rate: 0, audible: 0,
    trim: 0, hi: 0, mid: 0, low: 0, filter: 0, fader: 0, jogAngle: 0, jogTouched: false, looping: false, synced: false, pads: new Float32Array(8),
  };
}

export function createShowState(): ShowState {
  return {
    time: 0, dt: 0,
    bpm: 0, beat: 0, beatPhase: 0, barPhase: 0, phrasePhase: 0, beatConfidence: 0, skipped: 0, phraseBeat: 0,
    level: 0, bass: 0, mid: 0, high: 0, kick: 0, snare: 0, hat: 0, spectrum: new Float32Array(64),
    section: 'silence', sectionTime: 0, buildup: 0, dropIn: Infinity, dropWaits: false, dropEnergy: 0, energy: 0, hype: 0.42, confusion: 0,
    filter: 0, bassCut: 0, scratch: 0, loop: { beats: 0, start: 0 },
    decks: [createDeckState(), createDeckState()],
    mixer: { crossfader: 0, fxDepth: 0, fxOn: false, blend: 0.5 },
    palette: clonePalette(PALETTES[0]),
    blackout: 0,
    manual: { strobe: false, lasers: false, blackout: false },
  };
}

export const QUALITY_PRESETS: Record<QualitySettings['preset'], Omit<QualitySettings, 'pixelRatio' | 'reduceFlashing' | 'strobeIntensity'> & { scale: number }> = {
  low: { preset: 'low', crowdCount: 350, msaa: 0, scale: 0.6 },
  medium: { preset: 'medium', crowdCount: 700, msaa: 2, scale: 0.8 },
  high: { preset: 'high', crowdCount: 1200, msaa: 4, scale: 1 },
  ultra: { preset: 'ultra', crowdCount: 1800, msaa: 4, scale: 1 },
};

export function createQuality(preset: QualitySettings['preset'], devicePixelRatio: number, overrides: Partial<QualitySettings> = {}): QualitySettings {
  const { scale, ...p } = QUALITY_PRESETS[preset];
  return { ...p, pixelRatio: devicePixelRatio * scale, reduceFlashing: false, strobeIntensity: 1, ...overrides };
}
