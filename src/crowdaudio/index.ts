/**
 * Droproom crowd audio module entrypoint.
 * Default-exports the CrowdAudioFactory specified in src/core/crowd-audio-types.ts.
 */
import type { CrowdAudioFactory } from '../core/crowd-audio-types';
import { CrowdAudioEngine } from './engine';

const createCrowdAudio: CrowdAudioFactory = (assetBase: string) => new CrowdAudioEngine(assetBase);

export default createCrowdAudio;
export { CrowdAudioEngine } from './engine';
export type { CrowdAudioEngineOptions } from './engine';
export { CrowdScheduler, BEAT_CONFIDENCE_THRESHOLD, LOOKAHEAD_SEC, MAX_SIMULTANEOUS_VOICES } from './scheduler';
export type { BedTargets, ScheduledVoice } from './scheduler';
export { buildClubImpulseResponse, createClubRoomGraph } from './room';
export { BED_IDS, SAMPLE_ATTACK_OFFSET_SEC, SAMPLE_POOLS, listAllSampleIds, loadSampleBank } from './samples';
