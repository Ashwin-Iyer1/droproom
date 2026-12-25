/**
 * CROWD ASSET FORMAT v1. Written by tools/crowd (Blender + Python), read by src/crowd.
 * Files live in public/assets/crowd/:
 *   people: manifest.json, mesh.bin, faces.bin, color-XX.webp, detail-XX.webp
 *   dances: clips.json, clips.bin      (separate, so people and dances can be rebuilt independently)
 *
 * Space: metres, Y up, right handed. An avatar stands on y = 0 at the origin and FACES +Z (towards the DJ).
 * Quaternions are x, y, z, w.
 */

/** 26 deform bones in this exact order. Rocketbox source bone in brackets, all others are merged into their nearest listed parent. */
export const CROWD_BONES = [
  'pelvis',       // Bip01 Pelvis
  'spine',        // Bip01 Spine
  'spine1',       // Bip01 Spine1
  'spine2',       // Bip01 Spine2
  'neck',         // Bip01 Neck
  'head',         // Bip01 Head (jaw, eyes, face bones merged in)
  'clavicleL', 'upperArmL', 'forearmL', 'handL',
  'fingersL',     // the four fingers' first joints as one bone
  'fingerTipsL',  // their middle + end joints as one bone (thumb is merged into handL)
  'clavicleR', 'upperArmR', 'forearmR', 'handR', 'fingersR', 'fingerTipsR',
  'thighL', 'calfL', 'footL', 'toeL',
  'thighR', 'calfR', 'footR', 'toeR',
] as const;
export type CrowdBone = (typeof CROWD_BONES)[number];
export const CROWD_BONE_COUNT = CROWD_BONES.length; // 26
/** parent index of every bone, -1 = model root */
export const CROWD_PARENTS: readonly number[] = [-1, 0, 1, 2, 3, 4, 3, 6, 7, 8, 9, 10, 3, 12, 13, 14, 15, 16, 0, 18, 19, 20, 0, 22, 23, 24];

/**
 * mesh.bin = all vertices of all avatars and LODs (28 byte stride), then all indices (u32, already offset to the global vertex buffer).
 *   0  f32 x3  position (bind pose, metres)
 *   12 i8n x4  normal xyz, w = baked ambient occlusion (127 = open, 0 = fully occluded)
 *   16 u16n x2 uv (v = 0 is the TOP row of the image)
 *   20 u8  x4  bone indices
 *   24 u8n x4  bone weights, sum = 255
 */
export const CROWD_VERTEX_STRIDE = 28;

/**
 * faces.bin: one 12 byte record per vertex of mesh.bin, in the same order = three morph targets of i8n x4 each. xyz = how far the vertex
 * moves at weight 1, in units of CROWD_FACE_RANGE metres (bind pose, model space), w = 0. Only head vertices move, all others are 0.
 *   byte 0  smile   a broad, happy smile: mouth corners up and out, cheeks up, eyes slightly narrowed, a hint of teeth
 *   byte 4  shout   mouth wide open, cheering or singing along, brows up
 *   byte 8  closed  both eyelids closed (blinking, dancing with closed eyes)
 */
export const CROWD_FACE_STRIDE = 12;
export const CROWD_FACE_RANGE = 0.04;

export interface CrowdLod { firstIndex: number; indexCount: number }

export interface CrowdAvatar {
  id: string;
  sex: 'f' | 'm';
  /** metres, top of the head */
  height: number;
  /** metres, pelvis bone above the floor in the bind pose */
  hipHeight: number;
  /** 26 x 3: rest translation of each bone in its parent's space. Pelvis: its rest position in model space */
  offsets: number[];
  /** 26 x 12: model-space inverse bind matrices, 3 rows x 4 columns, row major */
  inverseBind: number[];
  /** lod0 <= 9000 triangles, lod1 ~2800, lod2 ~900, lod3 ~250 */
  lods: CrowdLod[];
  /** sRGB colour atlas (body + head + hair), alpha = opacity (hair cards) */
  colorMap: string;
  /** linear: R,G = tangent space normal xy, B = roughness, A = 1 on clothing that may be recoloured, 0 on skin / hair / face */
  detailMap: string;
}

export interface CrowdClip {
  name: string;
  /** first row in clips.bin */
  firstFrame: number;
  /** number of rows. A loop does NOT repeat its first frame at the end: the runtime wraps around */
  frames: number;
  /** musical length. The runtime maps frames onto beats so clips stay locked at any BPM. 0 = plays in real time at `fps` */
  beats: number;
  loop: boolean;
  /** 0 calm .. 1 maximum */
  energy: number;
  /** see docs/ARCHITECTURE.md for the vocabulary, e.g. jump, bounce, handsUp, clap, sway, cheer, idle, phone, crouch */
  tags: string[];
  sex: 'f' | 'm' | 'any';
}

/**
 * clips.bin = Float32, one row per frame: 26 local bone rotations (quaternions, relative to the parent bone, FULL local rotation, not
 * relative to the rest pose) followed by root xyz + 0. Root is the pelvis position in model space divided by the avatar's hipHeight,
 * so (0, 1, 0) is standing. Row length = 27 * 4 floats. For beat clips frame 0 is exactly on the beat (downbeat of the loop) and the
 * lowest point of a bounce / the landing of a jump is ON the beat.
 */
export const CROWD_ROW_FLOATS = (CROWD_BONE_COUNT + 1) * 4;

/** clips.json. The loader copies these values over the clip fields of CrowdManifest */
export interface CrowdClipIndex {
  version: 1;
  fps: number;
  file: string;
  totalFrames: number;
  clips: CrowdClip[];
  credits: string[];
}

/** manifest.json as the runtime sees it: the clip fields (fps, clipFile, totalFrames, clips) are filled from clips.json */
export interface CrowdManifest {
  version: 1;
  bones: string[];
  parents: number[];
  fps: number;
  mesh: { file: string; vertexCount: number; indexOffsetBytes: number; indexCount: number };
  /** facial expressions, see CROWD_FACE_STRIDE. Missing in old asset sets */
  faces?: { file: string };
  clipFile: string;
  totalFrames: number;
  avatars: CrowdAvatar[];
  clips: CrowdClip[];
  credits: string[];
}
