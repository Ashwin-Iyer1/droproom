import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { CROWD_VERTEX_STRIDE, type CrowdManifest } from '../../src/core/crowd-format';
import { hairTwins } from '../../src/crowd/hair-twins';

const read = (name: string): Buffer => readFileSync(new URL(`../../public/assets/crowd/${name}`, import.meta.url));
const manifest = JSON.parse(read('manifest.json').toString()) as CrowdManifest, bin = read('mesh.bin'), mesh = new DataView(bin.buffer, bin.byteOffset, bin.byteLength);
const { vertexCount, indexCount } = manifest.mesh, start = vertexCount * CROWD_VERTEX_STRIDE;
const index = Uint32Array.from({ length: indexCount }, (_, i) => mesh.getUint32(start + i * 4, true));
const isHair = (v: number): boolean => mesh.getUint16(v * CROWD_VERTEX_STRIDE + 16, true) < 32768 && mesh.getUint16(v * CROWD_VERTEX_STRIDE + 18, true) >= 32768;

describe('hair that is seen from both sides', () => {
  const twins = hairTwins(manifest, mesh, index), original = (v: number): number => (v < vertexCount ? v : twins.vertices[v - vertexCount]);

  it('keeps every triangle of everybody, in the same order', () => {
    manifest.avatars.forEach((a, i) => a.lods.forEach((lod, l) => {
      const now = twins.lods[i][l];
      expect(now.indexCount).toBeGreaterThanOrEqual(lod.indexCount);
      let same = 0;
      for (let k = 0; k < lod.indexCount; k++) if (twins.index[now.firstIndex + k] === index[lod.firstIndex + k]) same++;
      expect(same).toBe(lod.indexCount);
    }));
  });

  it('adds one twin for every hair card, turned round, and none for skin and clothes', () => {
    let cards = 0;
    manifest.avatars.forEach((a, i) => a.lods.forEach((lod, l) => {
      const now = twins.lods[i][l], hair: number[] = [];
      for (let k = lod.firstIndex; k < lod.firstIndex + lod.indexCount; k += 3) if (isHair(index[k]) && isHair(index[k + 1]) && isHair(index[k + 2])) hair.push(k);
      expect(now.indexCount - lod.indexCount).toBe(hair.length * 3);
      cards += hair.length;
      let wrong = 0;
      hair.forEach((k, n) => {
        const [p, q, r] = [0, 1, 2].map((c) => twins.index[now.firstIndex + lod.indexCount + n * 3 + c]);
        // the other way round, and vertices of its own because the normal is turned
        if (original(p) !== index[k] || original(q) !== index[k + 2] || original(r) !== index[k + 1] || Math.min(p, q, r) < vertexCount) wrong++;
      });
      expect(wrong).toBe(0);
    }));
    expect(cards).toBeGreaterThan(1000);
    expect(Math.max(...twins.vertices)).toBeLessThan(vertexCount);
  });
});
