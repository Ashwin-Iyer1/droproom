import type { AudioSourceKind } from '../core/bridge-protocol';
import type { CameraPresetName } from '../core/venue';
import { GRADIENTS, type Gradient } from '../core/palettes';
import type { QualitySettings } from '../core/types';

export interface Settings {
  /** shown on the LED wall, '' = DROPROOM */
  djName: string;
  /** 'auto' = what this computer can draw in time (auto-quality.ts). Everything else was chosen by the user and stays */
  quality: 'auto' | QualitySettings['preset'];
  /** 0 = as many as the quality says */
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
  /** milliseconds the sound comes after the time in rekordbox: played by the PC (PC MASTER OUT), by the controller, or heard by the app itself (Mac). Measured while playing */
  delayPc: number;
  delayController: number;
  delayEars: number;
  camera: CameraPresetName;
  autoCamera: boolean;
  fov: number;
  headMotion: boolean;
  hud: boolean;
  /** 1 = from before there was an automatic quality, when every start stored 'high' although nobody had chosen it */
  version: number;
}

export const DEFAULT_SETTINGS: Settings = {
  djName: '', quality: 'auto', crowdCount: 0, reduceFlashing: false, flashingAnswered: false, strobeIntensity: 1, colors: 'music', ownFrom: '#ff7a00', ownTo: '#ff0014', crowdVolume: 0.55, crowdMuted: false, crowdOutput: '',
  demoVolume: 0.8, audioSource: 'rekordbox', lineInput: '', syncOffset: 20, delayPc: 90, delayController: 20, delayEars: -45, camera: 'pov', autoCamera: false, fov: 64, headMotion: true, hud: true, version: 2,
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
    const known: Partial<Settings> = Object.fromEntries(Object.entries(stored).filter(([k, v]) => k in DEFAULT_SETTINGS && typeof v === typeof DEFAULT_SETTINGS[k as keyof Settings]));
    if ((known.version ?? 1) === 1 && known.quality === 'high') delete known.quality;
    return { ...DEFAULT_SETTINGS, ...known, version: DEFAULT_SETTINGS.version };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

export function saveSettings(settings: Settings): void {
  localStorage.setItem(KEY, JSON.stringify(settings));
}
