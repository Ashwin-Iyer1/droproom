/**
 * Crowd asset loader & bind-pose anchor extractor.
 * Loads manifest.json, mesh.bin, clips.bin, and color/detail atlases from assetBase + 'crowd/'.
 * Automatically falls back to the in-memory procedural stand-in if assets are not yet present or fail.
 */
import * as THREE from 'three';
import { CROWD_BONE_COUNT, CROWD_FACE_STRIDE, CROWD_ROW_FLOATS, CROWD_VERTEX_STRIDE, type CrowdAvatar, type CrowdClipIndex, type CrowdManifest } from '../core/crowd-format';
import { buildStandinCrowd, type LoadedCrowdData } from './standin';

const HEAD_BONE = 5;

export interface AvatarAnchors {
  /** Bind-pose model-space anchor points extracted from inverseBind */
  headCenter: THREE.Vector3;
  neck: THREE.Vector3;
  eyeCenter: THREE.Vector3;
  crownTop: THREE.Vector3;
  /** false when the hair is too big for a cap */
  capFits: boolean;
  handL: THREE.Vector3;
  handR: THREE.Vector3;
  wristL: THREE.Vector3;
  wristLDir: THREE.Vector3;
  handLDir: THREE.Vector3;
  handRDir: THREE.Vector3;
}

export interface CrowdAssets extends LoadedCrowdData {
  /** faces.bin, null for old asset sets and the stand-in (neutral faces) */
  faces: Int8Array | null;
  anchors: AvatarAnchors[];
}

/** Invert a 3x4 row-major affine matrix to recover its bind-pose translation (column 3 of B = invBind^-1). */
export function bindPositionFromInverseBind(invBind: readonly number[], boneIdx: number, out: THREE.Vector3): THREE.Vector3 {
  const o = boneIdx * 12;
  const m00 = invBind[o + 0], m01 = invBind[o + 1], m02 = invBind[o + 2], tx = invBind[o + 3];
  const m10 = invBind[o + 4], m11 = invBind[o + 5], m12 = invBind[o + 6], ty = invBind[o + 7];
  const m20 = invBind[o + 8], m21 = invBind[o + 9], m22 = invBind[o + 10], tz = invBind[o + 11];
  // Compute inverse of 3x3 linear part M
  const c00 = m11 * m22 - m12 * m21;
  const c01 = m12 * m20 - m10 * m22;
  const c02 = m10 * m21 - m11 * m20;
  const det = m00 * c00 + m01 * c01 + m02 * c02;
  if (Math.abs(det) < 1e-8) return out.set(0, 0, 0);
  const idet = 1 / det;
  const i00 = c00 * idet;
  const i01 = (m02 * m21 - m01 * m22) * idet;
  const i02 = (m01 * m12 - m02 * m11) * idet;
  const i10 = c01 * idet;
  const i11 = (m00 * m22 - m02 * m20) * idet;
  const i12 = (m02 * m10 - m00 * m12) * idet;
  const i20 = c02 * idet;
  const i21 = (m01 * m20 - m00 * m21) * idet;
  const i22 = (m00 * m11 - m01 * m10) * idet;
  // pos = -M^-1 * t
  return out.set(
    -(i00 * tx + i01 * ty + i02 * tz),
    -(i10 * tx + i11 * ty + i12 * tz),
    -(i20 * tx + i21 * ty + i22 * tz),
  );
}

/** Derive exact head/hand prop anchors in bind-pose model space from inverseBind (works for Rocketbox & stand-in!). */
export function computeAvatarAnchors(avatar: CrowdAvatar): AvatarAnchors {
  const headJoint = bindPositionFromInverseBind(avatar.inverseBind, 5, new THREE.Vector3());
  const foreLJ = bindPositionFromInverseBind(avatar.inverseBind, 8, new THREE.Vector3());
  const handLJ = bindPositionFromInverseBind(avatar.inverseBind, 9, new THREE.Vector3());
  const fingLJ = bindPositionFromInverseBind(avatar.inverseBind, 10, new THREE.Vector3());
  const handRJ = bindPositionFromInverseBind(avatar.inverseBind, 15, new THREE.Vector3());
  const fingRJ = bindPositionFromInverseBind(avatar.inverseBind, 16, new THREE.Vector3());

  const h = avatar.height > 0.5 ? avatar.height : 1.72;
  const headCenter = new THREE.Vector3(headJoint.x, Math.min(h - 0.095, headJoint.y + 0.085), headJoint.z + 0.01);
  const eyeCenter = new THREE.Vector3(headJoint.x, h - 0.112, headJoint.z + 0.092);
  const crownTop = new THREE.Vector3(headJoint.x, h - 0.042, headJoint.z + 0.005);

  const handL = handLJ.clone().lerp(fingLJ, 0.45);
  const handR = handRJ.clone().lerp(fingRJ, 0.45);
  // Sit glow bracelets snugly on the lower forearm/wrist (~3 cm up from the wrist joint)
  const wristL = handLJ.clone().lerp(foreLJ, 0.14);
  const wristLDir = handLJ.clone().sub(foreLJ);
  if (wristLDir.lengthSq() < 1e-5) wristLDir.set(0.15, -1, 0);
  wristLDir.normalize();
  const handLDir = fingLJ.clone().sub(handLJ);
  if (handLDir.lengthSq() < 1e-5) handLDir.set(0.15, -1, 0);
  handLDir.normalize();
  const handRDir = fingRJ.clone().sub(handRJ);
  if (handRDir.lengthSq() < 1e-5) handRDir.set(-0.15, -1, 0);
  handRDir.normalize();

  const neck = bindPositionFromInverseBind(avatar.inverseBind, 4, new THREE.Vector3());
  return { headCenter, neck, capFits: true, eyeCenter, crownTop, handL, handR, wristL, wristLDir, handLDir, handRDir };
}

/** half axes of the cap in props.ts, metres */
export const CAP_RADII = [0.093, 0.086, 0.106] as const;

/**
 * Puts glasses and caps where this head really is. The lids are the vertices that the closed-eyes morph moves most, the crown is the
 * highest part of the head including the hair.
 */
export function fitHead(avatar: CrowdAvatar, vertices: DataView, indices: Uint32Array, faces: Int8Array, out: AvatarAnchors): void {
  const lod = avatar.lods[0];
  const ids = new Set(indices.subarray(lod.firstIndex, lod.firstIndex + lod.indexCount));
  const at = (v: number, axis: number): number => vertices.getFloat32(v * CROWD_VERTEX_STRIDE + axis * 4, true);
  const lid = (v: number): number => Math.hypot(faces[v * CROWD_FACE_STRIDE + 8], faces[v * CROWD_FACE_STRIDE + 9], faces[v * CROWD_FACE_STRIDE + 10]);
  let most = 0;
  let top = -Infinity;
  for (const v of ids) {
    most = Math.max(most, lid(v));
    if (vertices.getUint8(v * CROWD_VERTEX_STRIDE + 20) === HEAD_BONE) top = Math.max(top, at(v, 1));
  }
  if (most < 8 || !Number.isFinite(top)) return;

  let minX = Infinity, maxX = -Infinity, y = 0, z = -Infinity, n = 0;
  const box = new THREE.Box3();
  const p = new THREE.Vector3();
  for (const v of ids) {
    p.set(at(v, 0), at(v, 1), at(v, 2));
    if (lid(v) > most * 0.5) {
      minX = Math.min(minX, p.x);
      maxX = Math.max(maxX, p.x);
      z = Math.max(z, p.z);
      y += p.y;
      n++;
    }
    if (p.y > top - 0.08 && vertices.getUint8(v * CROWD_VERTEX_STRIDE + 20) === HEAD_BONE) box.expandByPoint(p);
  }
  out.eyeCenter.set((minX + maxX) / 2, y / n, z + 0.008);
  const size = box.getSize(p);
  out.capFits = size.x / 2 < CAP_RADII[0] * 1.02 && size.z / 2 < CAP_RADII[2] * 1.06;
  box.getCenter(out.crownTop).setY(top - CAP_RADII[1] + 0.012);
}

async function loadTexture(url: string, srgb: boolean): Promise<THREE.Texture> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status} loading ${url}`);
  const blob = await res.blob();
  // The detail atlas keeps the clothing mask in alpha. Premultiplied (the default) would erase normals and roughness on all skin and hair
  const bitmap = await createImageBitmap(blob, { imageOrientation: 'none', colorSpaceConversion: 'none', premultiplyAlpha: 'none' });
  const tex = new THREE.Texture(bitmap);
  tex.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  tex.flipY = false; // v = 0 is the TOP row of the image per crowd-format.ts
  tex.generateMipmaps = true;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.anisotropy = 4;
  tex.needsUpdate = true;
  return tex;
}

export async function loadCrowdAssets(
  assetBase: string,
  reportProgress?: (fraction: number, label: string) => void,
): Promise<CrowdAssets> {
  const base = `${assetBase}crowd/`;
  try {
    reportProgress?.(0.05, 'crowd manifest');
    const [mRes, cRes] = await Promise.all([fetch(`${base}manifest.json`), fetch(`${base}clips.json`)]);
    if (!mRes.ok) throw new Error(`manifest HTTP ${mRes.status}`);
    if (!cRes.ok) throw new Error(`clips.json HTTP ${cRes.status}`);
    const manifest = (await mRes.json()) as CrowdManifest;
    const index = (await cRes.json()) as CrowdClipIndex;
    manifest.fps = index.fps;
    manifest.clipFile = index.file;
    manifest.totalFrames = index.totalFrames;
    manifest.clips = index.clips;
    if (
      manifest.version !== 1 ||
      !Array.isArray(manifest.avatars) ||
      manifest.avatars.length === 0 ||
      !Array.isArray(manifest.clips) ||
      manifest.clips.length === 0 ||
      manifest.bones.length !== CROWD_BONE_COUNT
    ) {
      throw new Error('invalid crowd manifest schema');
    }

    reportProgress?.(0.2, 'crowd meshes & clips');
    const [meshRes, clipsRes] = await Promise.all([
      fetch(`${base}${manifest.mesh.file}`),
      fetch(`${base}${manifest.clipFile}`),
    ]);
    if (!meshRes.ok) throw new Error(`mesh HTTP ${meshRes.status}`);
    if (!clipsRes.ok) throw new Error(`clips HTTP ${clipsRes.status}`);

    const [meshBuffer, clipsBuf] = await Promise.all([meshRes.arrayBuffer(), clipsRes.arrayBuffer()]);
    const clipsData = new Float32Array(clipsBuf);
    if (clipsData.length < manifest.totalFrames * CROWD_ROW_FLOATS) {
      throw new Error('clips.bin smaller than manifest.totalFrames');
    }

    let faces: Int8Array | null = null;
    if (manifest.faces) {
      const res = await fetch(`${base}${manifest.faces.file}`);
      const buf = res.ok ? await res.arrayBuffer() : null;
      // a file of another build would distort every head, neutral faces are the better answer
      if (buf && buf.byteLength === manifest.mesh.vertexCount * CROWD_FACE_STRIDE) faces = new Int8Array(buf);
    }

    reportProgress?.(0.55, 'crowd textures');
    const colorMaps = await Promise.all(manifest.avatars.map((a) => loadTexture(`${base}${a.colorMap}`, true)));
    const detailMaps = await Promise.all(manifest.avatars.map((a) => loadTexture(`${base}${a.detailMap}`, false)));

    reportProgress?.(0.9, 'crowd anchors');
    const anchors = manifest.avatars.map(computeAvatarAnchors);
    if (faces) {
      const vertices = new DataView(meshBuffer);
      const indices = new Uint32Array(meshBuffer, manifest.mesh.indexOffsetBytes, manifest.mesh.indexCount);
      for (let i = 0; i < anchors.length; i++) fitHead(manifest.avatars[i], vertices, indices, faces, anchors[i]);
    }
    return { manifest, meshBuffer, clipsData, colorMaps, detailMaps, faces, isStandin: false, anchors };
  } catch {
    reportProgress?.(0.3, 'crowd stand-in');
    const standin = buildStandinCrowd();
    const anchors = standin.manifest.avatars.map(computeAvatarAnchors);
    reportProgress?.(0.9, 'crowd ready');
    return { ...standin, faces: null, anchors };
  }
}
