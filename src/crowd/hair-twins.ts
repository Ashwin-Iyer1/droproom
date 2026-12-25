/**
 * HAIR HAS TWO SIDES, EVERYTHING ELSE HAS ONE
 *
 * Bodies, faces and clothes are closed: nobody ever sees their far side. Hair is made of flat cards that are seen from both sides. Every card gets a
 * twin that faces the other way, so that the graphics card can leave out the far side of everybody. The picture stays the same, and on an Apple chip
 * the people cost a quarter less: they are made of many tiny triangles, and those are expensive.
 */
import { CROWD_VERTEX_STRIDE, type CrowdLod, type CrowdManifest } from '../core/crowd-format';

export interface HairTwins {
  /** vertices that are needed once more, with the normal turned round. The first one gets the number `vertexCount` */
  vertices: Uint32Array;
  /** all triangles, those of the twins included */
  index: Uint32Array<ArrayBuffer>;
  /** [avatar][level of detail]: where its triangles are in `index` */
  lods: CrowdLod[][];
}

/** `mesh` and `index` as they are in mesh.bin. Hair cards are in the lower left quarter of the texture, like in the shader of the crowd */
export function hairTwins(manifest: CrowdManifest, mesh: DataView, index: Uint32Array): HairTwins {
  const { vertexCount } = manifest.mesh;
  const isHair = (v: number): boolean => mesh.getUint16(v * CROWD_VERTEX_STRIDE + 16, true) < 32768 && mesh.getUint16(v * CROWD_VERTEX_STRIDE + 18, true) >= 32768;
  const twin = new Map<number, number>(), vertices: number[] = [], out: number[] = [];
  const twinOf = (v: number): number => {
    let t = twin.get(v);
    if (t === undefined) { t = vertexCount + vertices.length; twin.set(v, t); vertices.push(v); }
    return t;
  };
  const lods = manifest.avatars.map((a) => a.lods.map(({ firstIndex, indexCount }) => {
    const from = out.length;
    for (let i = firstIndex; i < firstIndex + indexCount; i++) out.push(index[i]);
    for (let i = firstIndex; i < firstIndex + indexCount; i += 3) {
      if (isHair(index[i]) && isHair(index[i + 1]) && isHair(index[i + 2])) out.push(twinOf(index[i]), twinOf(index[i + 2]), twinOf(index[i + 1]));
    }
    return { firstIndex: from, indexCount: out.length - from };
  }));
  return { vertices: Uint32Array.from(vertices), index: Uint32Array.from(out), lods };
}
