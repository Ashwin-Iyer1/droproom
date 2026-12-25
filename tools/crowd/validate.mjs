#!/usr/bin/env node
/**
 * Validates public/assets/crowd/ against every contract rule in src/core/crowd-format.ts.
 *
 * Usage:
 *   node tools/crowd/validate.mjs [--dir public/assets/crowd] [--strict]
 */
import fs from 'node:fs';
import path from 'node:path';

const CROWD_BONES = [
  'pelvis', 'spine', 'spine1', 'spine2', 'neck', 'head',
  'clavicleL', 'upperArmL', 'forearmL', 'handL', 'fingersL', 'fingerTipsL',
  'clavicleR', 'upperArmR', 'forearmR', 'handR', 'fingersR', 'fingerTipsR',
  'thighL', 'calfL', 'footL', 'toeL',
  'thighR', 'calfR', 'footR', 'toeR',
];
const CROWD_PARENTS = [-1, 0, 1, 2, 3, 4, 3, 6, 7, 8, 9, 10, 3, 12, 13, 14, 15, 16, 0, 18, 19, 20, 0, 22, 23, 24];
const VERTEX_STRIDE = 28;
const BONE_COUNT = 26;
const ROW_FLOATS = (BONE_COUNT + 1) * 4;
const ALLOWED_TAGS = new Set([
  'idle', 'talk', 'drink', 'phone', 'torch', 'sway', 'nod', 'bounce', 'twostep', 'groove',
  'fistpump', 'handsUp', 'jump', 'headbang', 'clap', 'superfan', 'reach', 'wave', 'armWave',
  'crouch', 'point', 'cheer', 'applause', 'heart', 'shock', 'shrug', 'earsCovered', 'lookUp',
  'rider', 'carrier', 'barrier', 'balcony', 'security',
]);

const args = process.argv.slice(2);
let assetDir = path.resolve(process.cwd(), 'public/assets/crowd');
let strict = false;
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--dir' && args[i + 1]) assetDir = path.resolve(args[++i]);
  else if (args[i] === '--strict') strict = true;
}

const errors = [];
const warnings = [];
const err = (msg) => errors.push(msg);
const warn = (msg) => warnings.push(msg);

// --- Quaternion & matrix helpers ---
function qMul(a, b) {
  const [ax, ay, az, aw] = a;
  const [bx, by, bz, bw] = b;
  return [
    aw * bx + ax * bw + ay * bz - az * by,
    aw * by - ax * bz + ay * bw + az * bx,
    aw * bz + ax * by - ay * bx + az * bw,
    aw * bw - ax * bx - ay * by - az * bz,
  ];
}
function qRot(q, v) {
  const [qx, qy, qz, qw] = q;
  const [vx, vy, vz] = v;
  const tx = 2 * (qy * vz - qz * vy);
  const ty = 2 * (qz * vx - qx * vz);
  const tz = 2 * (qx * vy - qy * vx);
  return [
    vx + qw * tx + (qy * tz - qz * ty),
    vy + qw * ty + (qz * tx - qx * tz),
    vz + qw * tz + (qx * ty - qy * tx),
  ];
}
function qDot(a, b) {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3];
}
function evalFK(avatar, row, rowOffset) {
  const worldRot = new Array(BONE_COUNT);
  const worldPos = new Array(BONE_COUNT);
  const hip = avatar.hipHeight;
  const rx = row[rowOffset + BONE_COUNT * 4 + 0];
  const ry = row[rowOffset + BONE_COUNT * 4 + 1];
  const rz = row[rowOffset + BONE_COUNT * 4 + 2];
  worldRot[0] = [row[rowOffset], row[rowOffset + 1], row[rowOffset + 2], row[rowOffset + 3]];
  worldPos[0] = [rx * hip, ry * hip, rz * hip];
  for (let b = 1; b < BONE_COUNT; b++) {
    const p = CROWD_PARENTS[b];
    const q = [row[rowOffset + b * 4], row[rowOffset + b * 4 + 1], row[rowOffset + b * 4 + 2], row[rowOffset + b * 4 + 3]];
    worldRot[b] = qMul(worldRot[p], q);
    const off = [avatar.offsets[b * 3], avatar.offsets[b * 3 + 1], avatar.offsets[b * 3 + 2]];
    const roff = qRot(worldRot[p], off);
    worldPos[b] = [worldPos[p][0] + roff[0], worldPos[p][1] + roff[1], worldPos[p][2] + roff[2]];
  }
  return { worldRot, worldPos };
}

/** Parse WebP RIFF container to read width & height (supports VP8, VP8L, VP8X). */
function readWebpSize(filePath) {
  const buf = fs.readFileSync(filePath);
  if (buf.length < 30 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WEBP') {
    return null;
  }
  const chunk = buf.toString('ascii', 12, 16);
  if (chunk === 'VP8X') {
    const w = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16));
    const h = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16));
    return { width: w, height: h, hasAlpha: (buf[20] & 0x10) !== 0, bytes: buf.length };
  }
  if (chunk === 'VP8L') {
    const bits = buf.readUInt32LE(21);
    return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1, hasAlpha: ((bits >> 28) & 1) !== 0, bytes: buf.length };
  }
  if (chunk === 'VP8 ') {
    const w = buf.readUInt16LE(26) & 0x3fff;
    const h = buf.readUInt16LE(28) & 0x3fff;
    return { width: w, height: h, hasAlpha: false, bytes: buf.length };
  }
  return null;
}

// --- 1. Manifest ---
const manifestPath = path.join(assetDir, 'manifest.json');
if (!fs.existsSync(manifestPath)) {
  console.error(`FAIL: Missing ${manifestPath}`);
  process.exit(1);
}
const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
const clipIndex = JSON.parse(fs.readFileSync(path.join(assetDir, 'clips.json'), 'utf8'));
Object.assign(manifest, { fps: clipIndex.fps, clipFile: clipIndex.file, totalFrames: clipIndex.totalFrames, clips: clipIndex.clips });

if (manifest.version !== 1) err(`manifest.version must be 1, got ${manifest.version}`);
if (!Array.isArray(manifest.bones) || manifest.bones.length !== BONE_COUNT || manifest.bones.some((b, i) => b !== CROWD_BONES[i])) {
  err(`manifest.bones does not match CROWD_BONES`);
}
if (!Array.isArray(manifest.parents) || manifest.parents.length !== BONE_COUNT || manifest.parents.some((p, i) => p !== CROWD_PARENTS[i])) {
  err(`manifest.parents does not match CROWD_PARENTS`);
}
if (!(typeof manifest.fps === 'number' && manifest.fps > 0)) err(`manifest.fps must be > 0`);
if (!Array.isArray(manifest.avatars) || manifest.avatars.length === 0) err(`manifest.avatars must be non-empty`);
if (!Array.isArray(manifest.clips) || manifest.clips.length === 0) err(`manifest.clips must be non-empty`);
if (!Array.isArray(manifest.credits) || manifest.credits.length === 0) warn(`manifest.credits is empty`);

// --- 2. mesh.bin ---
const meshPath = path.join(assetDir, manifest.mesh?.file || 'mesh.bin');
let meshBuf = null;
let meshView = null;
let indexArr = null;
if (!fs.existsSync(meshPath)) {
  err(`Missing mesh file: ${meshPath}`);
} else {
  meshBuf = fs.readFileSync(meshPath);
  const { vertexCount, indexOffsetBytes, indexCount } = manifest.mesh;
  const expectedOff = vertexCount * VERTEX_STRIDE;
  const expectedBytes = indexOffsetBytes + indexCount * 4;
  if (indexOffsetBytes !== expectedOff) err(`mesh.indexOffsetBytes=${indexOffsetBytes} !== vertexCount*28 (${expectedOff})`);
  if (indexOffsetBytes % 4 !== 0) err(`mesh.indexOffsetBytes must be 4-byte aligned`);
  if (meshBuf.byteLength !== expectedBytes) err(`mesh.bin size ${meshBuf.byteLength} !== expected ${expectedBytes}`);
  if (meshBuf.byteLength >= expectedBytes) {
    meshView = new DataView(meshBuf.buffer, meshBuf.byteOffset, meshBuf.byteLength);
    indexArr = new Uint32Array(meshBuf.buffer, meshBuf.byteOffset + indexOffsetBytes, indexCount);
  }
}

// --- 2b. faces.bin: per vertex smile, shout and closed-eye offsets, 3 x (x, y, z, 0) as int8 ---
const FACE_STRIDE = 12;
const facesPath = path.join(assetDir, 'faces.bin');
let faces = null;
if (!fs.existsSync(facesPath)) {
  warn('faces.bin is missing: people will have still faces');
} else {
  const fbuf = fs.readFileSync(facesPath);
  if (fbuf.byteLength !== manifest.mesh.vertexCount * FACE_STRIDE) {
    err(`faces.bin size ${fbuf.byteLength} !== vertexCount*${FACE_STRIDE} (${manifest.mesh.vertexCount * FACE_STRIDE})`);
  } else {
    faces = new Int8Array(fbuf.buffer, fbuf.byteOffset, fbuf.byteLength);
  }
}

// --- 3. Avatars ---
const seenIds = new Set();
const lodRanges = [];
for (let ai = 0; ai < (manifest.avatars?.length || 0); ai++) {
  const av = manifest.avatars[ai];
  const tag = `avatar[${ai}:${av.id}]`;
  if (!av.id || seenIds.has(av.id)) err(`${tag} duplicate or empty id`);
  seenIds.add(av.id);
  if (av.sex !== 'f' && av.sex !== 'm') err(`${tag} sex must be 'f' or 'm'`);
  if (!(av.height >= 1.40 && av.height <= 2.10)) err(`${tag} height=${av.height} out of human range`);
  if (!(av.hipHeight >= 0.65 && av.hipHeight <= 1.20)) err(`${tag} hipHeight=${av.hipHeight} out of human range`);

  // offsets & inverseBind
  if (!Array.isArray(av.offsets) || av.offsets.length !== BONE_COUNT * 3) {
    err(`${tag} offsets length must be ${BONE_COUNT * 3}`);
  } else {
    if (av.offsets.some((x) => !Number.isFinite(x))) err(`${tag} non-finite offsets`);
    if (Math.abs(av.offsets[0]) > 0.02 || Math.abs(av.offsets[2]) > 0.02 || Math.abs(av.offsets[1] - av.hipHeight) > 0.02) {
      warn(`${tag} pelvis offset (${av.offsets.slice(0, 3).map((x) => x.toFixed(3))}) differs from (0, ${av.hipHeight.toFixed(3)}, 0)`);
    }
  }
  if (!Array.isArray(av.inverseBind) || av.inverseBind.length !== BONE_COUNT * 12) {
    err(`${tag} inverseBind length must be ${BONE_COUNT * 12}`);
  } else {
    if (av.inverseBind.some((x) => !Number.isFinite(x))) err(`${tag} non-finite inverseBind`);
    for (let b = 0; b < BONE_COUNT; b++) {
      const m = av.inverseBind.slice(b * 12, b * 12 + 12);
      // Orthonormality check on 3x3 upper-left
      const r0 = [m[0], m[1], m[2]], r1 = [m[4], m[5], m[6]], r2 = [m[8], m[9], m[10]];
      const det = r0[0] * (r1[1] * r2[2] - r1[2] * r2[1])
                - r0[1] * (r1[0] * r2[2] - r1[2] * r2[0])
                + r0[2] * (r1[0] * r2[1] - r1[1] * r2[0]);
      if (Math.abs(det - 1) > 0.01) err(`${tag} inverseBind[${b}:${CROWD_BONES[b]}] det=${det.toFixed(4)} !== 1`);
      for (let r = 0; r < 3; r++) {
        const len = Math.hypot(m[r * 4], m[r * 4 + 1], m[r * 4 + 2]);
        if (Math.abs(len - 1) > 0.01) err(`${tag} inverseBind[${b}] row ${r} len=${len.toFixed(4)}`);
      }
    }
  }

  // Textures
  for (const [field, expectedSize] of [['colorMap', 2048], ['detailMap', 1024]]) {
    const fp = path.join(assetDir, av[field] || '');
    if (!av[field] || !fs.existsSync(fp)) {
      err(`${tag} missing ${field}: ${av[field]}`);
    } else {
      const info = readWebpSize(fp);
      if (!info) err(`${tag} ${field} is not a valid WebP file`);
      else if (info.width !== expectedSize || info.height !== expectedSize) {
        err(`${tag} ${field} is ${info.width}x${info.height}, expected ${expectedSize}x${expectedSize}`);
      }
    }
  }

  // LODs & vertex validation
  if (!Array.isArray(av.lods) || av.lods.length !== 4) {
    err(`${tag} must have exactly 4 LODs`);
  } else {
    const triCounts = av.lods.map((l) => l.indexCount / 3);
    if (triCounts[0] > 9000) err(`${tag} lod0 tris=${triCounts[0]} > 9000`);
    if (triCounts[0] < 1000) warn(`${tag} lod0 tris=${triCounts[0]} looks very low`);
    for (let li = 1; li < 4; li++) {
      if (!(triCounts[li] < triCounts[li - 1])) err(`${tag} lod${li} tris (${triCounts[li]}) not < lod${li - 1} (${triCounts[li - 1]})`);
    }
    if (triCounts[1] > 3600 || triCounts[1] < 1800) warn(`${tag} lod1 tris=${triCounts[1]} far from ~2800 target`);
    if (triCounts[2] > 1400 || triCounts[2] < 500) warn(`${tag} lod2 tris=${triCounts[2]} far from ~900 target`);
    if (triCounts[3] > 560 || triCounts[3] < 200) warn(`${tag} lod3 tris=${triCounts[3]} far from ~450 target`);

    for (let li = 0; li < 4; li++) {
      const lod = av.lods[li];
      if (lod.indexCount <= 0 || lod.indexCount % 3 !== 0) err(`${tag} lod${li} invalid indexCount=${lod.indexCount}`);
      if (lod.firstIndex < 0 || lod.firstIndex + lod.indexCount > manifest.mesh.indexCount) {
        err(`${tag} lod${li} index range [${lod.firstIndex}, ${lod.firstIndex + lod.indexCount}) out of bounds`);
        continue;
      }
      lodRanges.push({ start: lod.firstIndex, end: lod.firstIndex + lod.indexCount, label: `${tag}.lod${li}` });

      if (meshView && indexArr) {
        const usedVerts = new Set();
        let badIdx = 0;
        for (let k = lod.firstIndex; k < lod.firstIndex + lod.indexCount; k++) {
          const vi = indexArr[k];
          if (vi >= manifest.mesh.vertexCount) badIdx++;
          else usedVerts.add(vi);
        }
        if (badIdx > 0) err(`${tag} lod${li} has ${badIdx} out-of-range vertex indices`);

        let minY = Infinity, maxY = -Infinity, minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
        let badNorm = 0, badBone = 0, badWeight = 0, badPos = 0;
        let minAO = 127, maxAO = 0, sumAO = 0;
        for (const vi of usedVerts) {
          const off = vi * VERTEX_STRIDE;
          const px = meshView.getFloat32(off + 0, true);
          const py = meshView.getFloat32(off + 4, true);
          const pz = meshView.getFloat32(off + 8, true);
          if (!Number.isFinite(px) || !Number.isFinite(py) || !Number.isFinite(pz)) { badPos++; continue; }
          if (px < minX) minX = px; if (px > maxX) maxX = px;
          if (py < minY) minY = py; if (py > maxY) maxY = py;
          if (pz < minZ) minZ = pz; if (pz > maxZ) maxZ = pz;

          const nx = meshView.getInt8(off + 12) / 127;
          const ny = meshView.getInt8(off + 13) / 127;
          const nz = meshView.getInt8(off + 14) / 127;
          const ao = meshView.getInt8(off + 15);
          const nlen = Math.hypot(nx, ny, nz);
          if (nlen < 0.85 || nlen > 1.15) badNorm++;
          if (ao < 0) badNorm++;
          if (ao < minAO) minAO = ao;
          if (ao > maxAO) maxAO = ao;
          sumAO += ao;

          const b0 = meshView.getUint8(off + 20);
          const b1 = meshView.getUint8(off + 21);
          const b2 = meshView.getUint8(off + 22);
          const b3 = meshView.getUint8(off + 23);
          if (b0 >= BONE_COUNT || b1 >= BONE_COUNT || b2 >= BONE_COUNT || b3 >= BONE_COUNT) badBone++;

          const w0 = meshView.getUint8(off + 24);
          const w1 = meshView.getUint8(off + 25);
          const w2 = meshView.getUint8(off + 26);
          const w3 = meshView.getUint8(off + 27);
          if (w0 + w1 + w2 + w3 !== 255) badWeight++;
        }
        if (faces && li < 2) {
          for (const [shape, name] of ['smile', 'shout', 'closed eyes'].entries()) {
            let moved = 0, stray = 0;
            for (const vi of usedVerts) {
              const f = vi * FACE_STRIDE + shape * 4;
              if (!faces[f] && !faces[f + 1] && !faces[f + 2]) continue;
              moved++;
              if (meshView.getFloat32(vi * VERTEX_STRIDE + 4, true) < av.height * 0.8) stray++;
            }
            if (li === 0 && moved < 8) err(`${tag} has no ${name} (${moved} vertices move)`);
            if (stray) err(`${tag} lod${li} ${name} moves ${stray} vertices below the head`);
          }
        }
        if (badPos) err(`${tag} lod${li} has ${badPos} non-finite vertex positions`);
        if (badNorm) err(`${tag} lod${li} has ${badNorm} invalid normals or negative AO`);
        if (badBone) err(`${tag} lod${li} has ${badBone} bone index >= 26`);
        if (badWeight) err(`${tag} lod${li} has ${badWeight} vertices with weight sum !== 255`);
        if (li === 0) {
          if (Math.abs(minY) > 0.03) err(`${tag} lod0 minY=${minY.toFixed(4)} not standing on y=0`);
          if (Math.abs(maxY - av.height) > 0.04) err(`${tag} lod0 maxY=${maxY.toFixed(4)} !== height=${av.height}`);
          if (maxAO - minAO < 10) err(`${tag} lod0 AO has no contrast (min=${minAO}, max=${maxAO})`);
          // Verify avatar faces +Z: toes should have positive Z
          // Check inverseBind[toeL] translation (since R_bind[toeL]=I, -t is bind position)
          const toeLz = -(av.inverseBind[21 * 12 + 8] * av.inverseBind[21 * 12 + 3]
                        + av.inverseBind[21 * 12 + 9] * av.inverseBind[21 * 12 + 7]
                        + av.inverseBind[21 * 12 + 10] * av.inverseBind[21 * 12 + 11]);
          if (toeLz <= 0.02) err(`${tag} toeL z=${toeLz.toFixed(3)} <= 0.02; avatar may not face +Z`);
        }
      }
    }
  }
}

// Check non-overlapping LOD index ranges
lodRanges.sort((a, b) => a.start - b.start);
for (let i = 1; i < lodRanges.length; i++) {
  if (lodRanges[i].start < lodRanges[i - 1].end) {
    err(`Overlapping index ranges: ${lodRanges[i - 1].label} and ${lodRanges[i].label}`);
  }
}

// --- 4. clips.bin & Clips ---
const clipsPath = path.join(assetDir, manifest.clipFile || 'clips.bin');
let clipData = null;
if (!fs.existsSync(clipsPath)) {
  err(`Missing clip file: ${clipsPath}`);
} else {
  const cbuf = fs.readFileSync(clipsPath);
  const expectedBytes = manifest.totalFrames * ROW_FLOATS * 4;
  if (cbuf.byteLength !== expectedBytes) {
    err(`clips.bin size ${cbuf.byteLength} !== totalFrames*${ROW_FLOATS}*4 (${expectedBytes})`);
  } else {
    clipData = new Float32Array(cbuf.buffer, cbuf.byteOffset, manifest.totalFrames * ROW_FLOATS);
  }
}

const refAvatar = manifest.avatars?.[0];
const clipNames = new Set();
for (let ci = 0; ci < (manifest.clips?.length || 0); ci++) {
  const cl = manifest.clips[ci];
  const tag = `clip[${ci}:${cl.name}]`;
  if (!cl.name || clipNames.has(cl.name)) err(`${tag} duplicate or empty name`);
  clipNames.add(cl.name);
  if (!(cl.frames > 0) || cl.firstFrame < 0 || cl.firstFrame + cl.frames > manifest.totalFrames) {
    err(`${tag} invalid frame range [${cl.firstFrame}, ${cl.firstFrame + cl.frames})`);
    continue;
  }
  if (!(cl.beats >= 0)) err(`${tag} beats must be >= 0`);
  if (!(cl.energy >= 0 && cl.energy <= 1)) err(`${tag} energy=${cl.energy} not in [0,1]`);
  if (!Array.isArray(cl.tags) || cl.tags.length === 0) err(`${tag} must have at least one tag`);
  else {
    for (const t of cl.tags) if (!ALLOWED_TAGS.has(t)) warn(`${tag} unknown tag "${t}"`);
  }
  if (!['f', 'm', 'any'].includes(cl.sex)) err(`${tag} sex must be 'f'|'m'|'any'`);

  if (!clipData) continue;

  let badQuat = 0, badRoot = 0, hemisphereFlips = 0;
  let minRootY = Infinity, maxRootY = -Infinity;
  const rootYs = new Float32Array(cl.frames);
  let minFootY = Infinity;

  for (let f = 0; f < cl.frames; f++) {
    const off = (cl.firstFrame + f) * ROW_FLOATS;
    for (let b = 0; b < BONE_COUNT; b++) {
      const qx = clipData[off + b * 4 + 0];
      const qy = clipData[off + b * 4 + 1];
      const qz = clipData[off + b * 4 + 2];
      const qw = clipData[off + b * 4 + 3];
      if (!Number.isFinite(qx) || !Number.isFinite(qy) || !Number.isFinite(qz) || !Number.isFinite(qw)) {
        badQuat++;
        continue;
      }
      const len = Math.hypot(qx, qy, qz, qw);
      if (Math.abs(len - 1) > 0.005) badQuat++;
      if (f > 0) {
        const prevOff = (cl.firstFrame + f - 1) * ROW_FLOATS;
        const d = qx * clipData[prevOff + b * 4]
                + qy * clipData[prevOff + b * 4 + 1]
                + qz * clipData[prevOff + b * 4 + 2]
                + qw * clipData[prevOff + b * 4 + 3];
        if (d < -0.05) hemisphereFlips++;
      }
    }
    const rx = clipData[off + BONE_COUNT * 4 + 0];
    const ry = clipData[off + BONE_COUNT * 4 + 1];
    const rz = clipData[off + BONE_COUNT * 4 + 2];
    const rw = clipData[off + BONE_COUNT * 4 + 3];
    if (!Number.isFinite(rx) || !Number.isFinite(ry) || !Number.isFinite(rz) || Math.abs(rw) > 1e-5) badRoot++;
    if (ry < minRootY) minRootY = ry;
    if (ry > maxRootY) maxRootY = ry;
    rootYs[f] = ry;

    if (refAvatar) {
      const { worldPos } = evalFK(refAvatar, clipData, off);
      // Check ankle/toe height (foot bone 20/24 is ~0.08-0.11m above sole, toe bone 21/25 is ~0.00-0.02m above sole)
      const lowestToe = Math.min(worldPos[21][1], worldPos[25][1]);
      if (lowestToe < minFootY) minFootY = lowestToe;
    }
  }

  if (badQuat) err(`${tag} has ${badQuat} non-unit or non-finite quaternions`);
  if (badRoot) err(`${tag} has ${badRoot} invalid root entries (non-finite or root.w !== 0)`);
  if (hemisphereFlips) warn(`${tag} has ${hemisphereFlips} quaternion sign flips between adjacent frames`);
  if (minRootY < 0.25 || maxRootY > 2.2) warn(`${tag} root.y range [${minRootY.toFixed(2)}, ${maxRootY.toFixed(2)}] extreme`);
  if (refAvatar && !cl.tags.includes('rider') && minFootY < -0.05) {
    warn(`${tag} toe sinks below floor: minToeY=${minFootY.toFixed(3)}m`);
  }

  // Loop seam check (frame N-1 -> frame 0)
  if (cl.loop && cl.frames >= 4) {
    const off0 = cl.firstFrame * ROW_FLOATS;
    const offLast = (cl.firstFrame + cl.frames - 1) * ROW_FLOATS;
    const off1 = (cl.firstFrame + 1) * ROW_FLOATS;
    // Compare step(N-1 -> 0) against typical frame step(0 -> 1)
    let maxSeamAngle = 0;
    for (let b = 0; b < BONE_COUNT; b++) {
      const q0 = [clipData[off0 + b * 4], clipData[off0 + b * 4 + 1], clipData[off0 + b * 4 + 2], clipData[off0 + b * 4 + 3]];
      const qL = [clipData[offLast + b * 4], clipData[offLast + b * 4 + 1], clipData[offLast + b * 4 + 2], clipData[offLast + b * 4 + 3]];
      const q1 = [clipData[off1 + b * 4], clipData[off1 + b * 4 + 1], clipData[off1 + b * 4 + 2], clipData[off1 + b * 4 + 3]];
      const seamAng = 2 * Math.acos(Math.min(1, Math.abs(qDot(qL, q0))));
      const stepAng = 2 * Math.acos(Math.min(1, Math.abs(qDot(q0, q1))));
      if (seamAng > maxSeamAngle) maxSeamAngle = seamAng;
      if (seamAng > Math.max(0.35, stepAng * 4.5 + 0.12)) {
        warn(`${tag} possible loop seam on bone ${CROWD_BONES[b]}: wrap=${(seamAng * 180 / Math.PI).toFixed(1)}deg vs step=${(stepAng * 180 / Math.PI).toFixed(1)}deg`);
        break;
      }
    }
    const r0 = [clipData[off0 + 104], clipData[off0 + 105], clipData[off0 + 106]];
    const rL = [clipData[offLast + 104], clipData[offLast + 105], clipData[offLast + 106]];
    const rDist = Math.hypot(r0[0] - rL[0], r0[1] - rL[1], r0[2] - rL[2]);
    if (rDist > 0.08) warn(`${tag} root loop seam jump=${rDist.toFixed(3)} (hipHeight units)`);
  }

  // Beat rule check for bounce/jump clips: lowest root.y should be near beat boundary (beatPhase ~ 0)
  if (cl.beats > 0 && (cl.tags.includes('bounce') || cl.tags.includes('jump')) && (maxRootY - minRootY) > 0.03) {
    const fpb = cl.frames / cl.beats;
    // Check average rootY binned by beat phase (at beat 0 vs mid-beat 0.5)
    let beatLowSum = 0, beatLowN = 0, midSum = 0, midN = 0;
    for (let f = 0; f < cl.frames; f++) {
      const phase = ((f / fpb) % 1 + 1) % 1;
      const distBeat = Math.min(phase, 1 - phase);
      if (distBeat <= 0.14) { beatLowSum += rootYs[f]; beatLowN++; }
      else if (Math.abs(phase - 0.5) <= 0.14) { midSum += rootYs[f]; midN++; }
    }
    if (beatLowN > 0 && midN > 0) {
      const avgOnBeat = beatLowSum / beatLowN;
      const avgMidBeat = midSum / midN;
      if (avgOnBeat > avgMidBeat + 0.005) {
        warn(`${tag} beat alignment: avg root.y on beat (${avgOnBeat.toFixed(3)}) > mid-beat (${avgMidBeat.toFixed(3)}); lowest point/landing should be ON the beat`);
      }
    }
  }
}

// --- 5. Total Folder Size ---
let totalBytes = 0;
for (const entry of fs.readdirSync(assetDir)) {
  const st = fs.statSync(path.join(assetDir, entry));
  if (st.isFile()) totalBytes += st.size;
}
const totalMB = totalBytes / (1024 * 1024);
if (totalMB > 42) err(`Total crowd asset folder size ${totalMB.toFixed(2)} MB exceeds ~40 MB budget`);
else if (totalMB > 39) warn(`Total crowd asset folder size ${totalMB.toFixed(2)} MB is close to 40 MB budget`);

// --- Summary ---
console.log(`Validated ${assetDir}`);
console.log(`  Avatars: ${manifest.avatars?.length || 0}  |  Clips: ${manifest.clips?.length || 0}  |  Total frames: ${manifest.totalFrames}`);
console.log(`  Mesh: ${manifest.mesh?.vertexCount} verts, ${manifest.mesh?.indexCount / 3} tris (${((meshBuf?.byteLength || 0) / 1048576).toFixed(2)} MB)`);
console.log(`  Folder size: ${totalMB.toFixed(2)} MB`);
if (warnings.length) {
  console.log(`\nWARNINGS (${warnings.length}):`);
  for (const w of warnings) console.log(`  ! ${w}`);
}
if (errors.length) {
  console.error(`\nERRORS (${errors.length}):`);
  for (const e of errors) console.error(`  x ${e}`);
  process.exit(1);
}
if (strict && warnings.length > 0) {
  console.error(`\nFAIL (--strict): ${warnings.length} warnings`);
  process.exit(1);
}
console.log('\nPASS: All format checks passed.');
