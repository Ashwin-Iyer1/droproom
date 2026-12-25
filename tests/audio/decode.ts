/** the demo tracks as samples. Needs ffmpeg: tests that use it are skipped where it is not installed */
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const DEMO = new URL('../../public/assets/demo/', import.meta.url);
export const demoFile = (name: string): string => fileURLToPath(new URL(name, DEMO));
export const demoInfo = <T>(name: string): T => JSON.parse(readFileSync(demoFile(name), 'utf8')) as T;

export const hasFfmpeg = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0;
if (!hasFfmpeg) console.warn('ffmpeg is not installed: the tests with the demo tracks are skipped (Mac: brew install ffmpeg)');

/** interleaved stereo */
export function decodeToF32(file: string, sampleRate = 48000): Float32Array {
  const raw = execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-f', 'f32le', '-ac', '2', '-ar', String(sampleRate), '-'], { maxBuffer: 512 * 1024 * 1024 });
  const copy = new ArrayBuffer(raw.byteLength);
  new Uint8Array(copy).set(raw);
  return new Float32Array(copy);
}
