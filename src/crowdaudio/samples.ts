/**
 * Sample catalog, attack timing offsets, and parallel Web Audio decoding for crowd assets.
 * Every sample lives in `<assetBase>crowdaudio/<id>.ogg` (48 kHz stereo Opus).
 */

export type BedId = 'bed_calm' | 'bed_excited' | 'bed_confused';

export type SampleCategory =
  | 'roar'
  | 'cheer'
  | 'whoop'
  | 'whistle'
  | 'scream'
  | 'ooh'
  | 'aww'
  | 'groan'
  | 'applause'
  | 'clap_single'
  | 'clap_group'
  | 'hey'
  | 'laugh';

export const BED_IDS: readonly BedId[] = ['bed_calm', 'bed_excited', 'bed_confused'] as const;

export const SAMPLE_POOLS: Readonly<Record<SampleCategory, readonly string[]>> = {
  roar: ['roar_1', 'roar_2', 'roar_3'],
  cheer: ['cheer_1', 'cheer_2', 'cheer_3', 'cheer_4'],
  whoop: ['whoop_1', 'whoop_2', 'whoop_3', 'whoop_4', 'whoop_5'],
  whistle: ['whistle_1', 'whistle_2', 'whistle_3', 'whistle_4'],
  scream: ['scream_1', 'scream_2', 'scream_3'],
  ooh: ['ooh_1', 'ooh_2'],
  aww: ['aww_1', 'aww_2'],
  groan: ['groan_1'],
  applause: ['applause_1', 'applause_2', 'applause_3'],
  clap_single: ['clap_single_1', 'clap_single_2', 'clap_single_3', 'clap_single_4'],
  clap_group: ['clap_group_1', 'clap_group_2', 'clap_group_3', 'clap_group_4'],
  hey: ['hey_1', 'hey_2', 'hey_3', 'hey_4'],
  laugh: ['laugh_1', 'laugh_2', 'laugh_3'],
} as const;

/**
 * Perceptual attack offset (seconds from buffer start to peak energy centroid).
 * Subtracted when scheduling rhythmic or beat-locked hits so transients land ON the beat.
 */
export const SAMPLE_ATTACK_OFFSET_SEC: Readonly<Record<SampleCategory, number>> = {
  roar: 0.016,
  cheer: 0.032,
  whoop: 0.025,
  whistle: 0.035,
  scream: 0.028,
  ooh: 0.140,
  aww: 0.140,
  groan: 0.220,
  applause: 0.160,
  clap_single: 0.008,
  clap_group: 0.024,
  hey: 0.032,
  laugh: 0.080,
};

export function listAllSampleIds(): string[] {
  const ids: string[] = [...BED_IDS];
  for (const pool of Object.values(SAMPLE_POOLS)) {
    for (const id of pool) ids.push(id);
  }
  return ids;
}

export type SampleBank = Map<string, AudioBuffer>;

/**
 * Fetch and decode all crowd samples into the given AudioContext / OfflineAudioContext.
 * Individual decode failures are tolerated so a single missing file never breaks the show.
 */
export async function loadSampleBank(
  ctx: BaseAudioContext,
  assetBase: string,
  fetchImpl: typeof fetch = fetch,
): Promise<SampleBank> {
  const base = assetBase.endsWith('/') ? assetBase : `${assetBase}/`;
  const dir = `${base}crowdaudio/`;
  const ids = listAllSampleIds();
  const bank: SampleBank = new Map();

  // Decode in moderate batches so we don't spike RAM or browser decoder threads
  const batchSize = 8;
  for (let i = 0; i < ids.length; i += batchSize) {
    const slice = ids.slice(i, i + batchSize);
    await Promise.all(
      slice.map(async (id) => {
        try {
          const resp = await fetchImpl(`${dir}${id}.ogg`);
          if (!resp.ok) return;
          const arr = await resp.arrayBuffer();
          const buf = await ctx.decodeAudioData(arr);
          bank.set(id, buf);
        } catch {
          // Swallow per-asset errors so the engine still runs cleanly with remaining samples
        }
      }),
    );
  }
  return bank;
}
