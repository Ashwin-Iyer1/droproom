import type { ShowEvent, ShowState } from './types';

/** CROWD SOUND CONTRACT. Implemented by src/crowdaudio, driven by the app once per frame. */
export interface CrowdAudio {
  /** create the AudioContext and load the samples. The app calls it after the first click */
  start(): Promise<void>;
  /** once per frame */
  update(show: ShowState): void;
  onEvent(event: ShowEvent, show: ShowState): void;
  /** 0..1 */
  setVolume(volume: number): void;
  setMuted(muted: boolean): void;
  /** '' = system default */
  setOutputDevice(deviceId: string): Promise<void>;
  dispose(): void;
}

/** src/crowdaudio/index.ts default-exports this. assetBase ends with a slash; samples live in assetBase + 'crowdaudio/' */
export type CrowdAudioFactory = (assetBase: string) => CrowdAudio;
