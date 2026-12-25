import type { AudioSourceKind } from '../core/bridge-protocol';
import type { CameraPresetName } from '../core/venue';
import { GRADIENTS, type Gradient } from '../core/palettes';
import type { QualitySettings } from '../core/types';

export interface Settings {
  /** shown on the LED wall, '' = DROPROOM */
  djName: string;
  quality: QualitySettings['preset'];
  /** 0 = use the preset's crowd size */
  crowdCount: number;
  reduceFlashing: boolean;
  /** the flashing-lights choice was made at least once */
  flashingAnswered: boolean;
  strobeIntensity: number;
  /** 'music' = new colours on every drop, the id of one of the GRADIENTS, or 'own' = from ownFrom to ownTo */
  colors: string;
  /** #rrggbb */
  ownFrom: string;
  ownTo: string;
  crowdVolume: number;
  crowdMuted: boolean;
  crowdOutput: string;
  demoVolume: number;
  audioSource: AudioSourceKind;
  lineInput: string;
  /** milliseconds, + = lights earlier */
  syncOffset: number;
  /** milliseconds the sound comes after the time in rekordbox: played by the PC (PC MASTER OUT), or by the controller. Measured while playing */
  delayPc: number;
  delayController: number;
  camera: CameraPresetName;
  autoCamera: boolean;
  fov: number;
  headMotion: boolean;
  hud: boolean;
}

export const DEFAULT_SETTINGS: Settings = {
  djName: '', quality: 'high', crowdCount: 0, reduceFlashing: false, flashingAnswered: false, strobeIntensity: 1, colors: 'music', ownFrom: '#ff7a00', ownTo: '#ff0014', crowdVolume: 0.55, crowdMuted: false, crowdOutput: '',
  demoVolume: 0.8, audioSource: 'rekordbox', lineInput: '', syncOffset: 20, delayPc: 90, delayController: 20, camera: 'pov', autoCamera: false, fov: 64, headMotion: true, hud: true,
};

/** what the light show may use, null = everything, chosen by the music */
export function gradientOf({ colors, ownFrom, ownTo }: Pick<Settings, 'colors' | 'ownFrom' | 'ownTo'>): Gradient | null {
  if (colors === 'own') return { id: 'own', name: 'Your colors', from: ownFrom, to: ownTo };
  return GRADIENTS.find((g) => g.id === colors) ?? null;
}

const KEY = 'droproom.settings.v1';

export function loadSettings(): Settings {
  try {
    const stored = JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<Settings>;
    const known = Object.fromEntries(Object.entries(stored).filter(([k, v]) => k in DEFAULT_SETTINGS && typeof v === typeof DEFAULT_SETTINGS[k as keyof Settings]));
    return { ...DEFAULT_SETTINGS, ...known };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

export function saveSettings(settings: Settings): void {
  localStorage.setItem(KEY, JSON.stringify(settings));
}
