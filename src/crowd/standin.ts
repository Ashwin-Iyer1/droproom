/**
 * Procedural stand-in crowd generator in the EXACT CrowdManifest v1 binary format (src/core/crowd-format.ts).
 * Produces 8 diverse human archetypes with 4 true LODs each, 26-bone rigs, painted color/detail atlases,
 * alpha-feathered hair cards, and 30 musical procedural dance/behaviour clips.
 * Used automatically whenever public/assets/crowd/manifest.json is absent or fails to load.
 */
import * as THREE from 'three';
import {
  CROWD_BONES,
  CROWD_BONE_COUNT,
  CROWD_PARENTS,
  CROWD_ROW_FLOATS,
  CROWD_VERTEX_STRIDE,
  type CrowdAvatar,
  type CrowdClip,
  type CrowdLod,
  type CrowdManifest,
} from '../core/crowd-format';
import { SeededRng, clamp, clamp01 } from './rng';

export interface LoadedCrowdData {
  manifest: CrowdManifest;
  meshBuffer: ArrayBuffer;
  clipsData: Float32Array;
  colorMaps: THREE.Texture[];
  detailMaps: THREE.Texture[];
  isStandin: boolean;
}

interface ArchetypeSpec {
  id: string;
  sex: 'f' | 'm';
  height: number;
  shoulderW: number;
  chestD: number;
  waistW: number;
  hipW: number;
  sleeveRatio: number; // 0 = tank, 0.4 = tee, 1.0 = long sleeve
  jacket: boolean;
  skirt: boolean;
  hairStyle: 'fade' | 'curly' | 'bob' | 'ponytail' | 'long' | 'bun' | 'spiky' | 'wavy';
  skinRgb: [number, number, number];
  hairRgb: [number, number, number];
  baseTopRgb: [number, number, number];
  baseBotRgb: [number, number, number];
  shoeRgb: [number, number, number];
}

const ARCHETYPES: readonly ArchetypeSpec[] = [
  {
    id: 'standin_f0', sex: 'f', height: 1.65, shoulderW: 0.175, chestD: 0.112, waistW: 0.118, hipW: 0.168,
    sleeveRatio: 0.0, jacket: false, skirt: false, hairStyle: 'long',
    skinRgb: [216, 174, 146], hairRgb: [36, 24, 18], baseTopRgb: [165, 165, 170], baseBotRgb: [120, 128, 142], shoeRgb: [220, 220, 225],
  },
  {
    id: 'standin_m0', sex: 'm', height: 1.81, shoulderW: 0.218, chestD: 0.128, waistW: 0.152, hipW: 0.165,
    sleeveRatio: 0.38, jacket: false, skirt: false, hairStyle: 'fade',
    skinRgb: [198, 152, 122], hairRgb: [28, 22, 18], baseTopRgb: [160, 160, 164], baseBotRgb: [115, 120, 130], shoeRgb: [32, 32, 36],
  },
  {
    id: 'standin_f1', sex: 'f', height: 1.71, shoulderW: 0.180, chestD: 0.110, waistW: 0.122, hipW: 0.166,
    sleeveRatio: 0.95, jacket: true, skirt: true, hairStyle: 'bob',
    skinRgb: [116, 78, 56], hairRgb: [18, 15, 14], baseTopRgb: [152, 152, 158], baseBotRgb: [130, 130, 136], shoeRgb: [28, 26, 30],
  },
  {
    id: 'standin_m1', sex: 'm', height: 1.76, shoulderW: 0.208, chestD: 0.124, waistW: 0.148, hipW: 0.160,
    sleeveRatio: 0.98, jacket: true, skirt: false, hairStyle: 'curly',
    skinRgb: [148, 102, 74], hairRgb: [22, 18, 16], baseTopRgb: [158, 158, 164], baseBotRgb: [118, 126, 140], shoeRgb: [215, 212, 205],
  },
  {
    id: 'standin_f2', sex: 'f', height: 1.62, shoulderW: 0.170, chestD: 0.106, waistW: 0.114, hipW: 0.160,
    sleeveRatio: 0.35, jacket: false, skirt: false, hairStyle: 'ponytail',
    skinRgb: [226, 188, 158], hairRgb: [174, 132, 74], baseTopRgb: [172, 172, 176], baseBotRgb: [122, 130, 146], shoeRgb: [232, 232, 236],
  },
  {
    id: 'standin_m2', sex: 'm', height: 1.86, shoulderW: 0.228, chestD: 0.136, waistW: 0.164, hipW: 0.174,
    sleeveRatio: 0.42, jacket: false, skirt: false, hairStyle: 'spiky',
    skinRgb: [224, 184, 158], hairRgb: [72, 52, 34], baseTopRgb: [164, 164, 168], baseBotRgb: [110, 114, 124], shoeRgb: [40, 42, 46],
  },
  {
    id: 'standin_f3', sex: 'f', height: 1.68, shoulderW: 0.178, chestD: 0.112, waistW: 0.120, hipW: 0.170,
    sleeveRatio: 0.25, jacket: false, skirt: true, hairStyle: 'wavy',
    skinRgb: [176, 130, 98], hairRgb: [92, 34, 24], baseTopRgb: [168, 168, 174], baseBotRgb: [126, 126, 134], shoeRgb: [36, 32, 34],
  },
  {
    id: 'standin_m3', sex: 'm', height: 1.73, shoulderW: 0.200, chestD: 0.120, waistW: 0.144, hipW: 0.156,
    sleeveRatio: 0.96, jacket: true, skirt: false, hairStyle: 'bun',
    skinRgb: [88, 56, 40], hairRgb: [16, 14, 14], baseTopRgb: [155, 155, 162], baseBotRgb: [112, 118, 130], shoeRgb: [200, 200, 208],
  },
];

// ───────────────────────────── Skeleton Builder ─────────────────────────────

interface RigJoints {
  hipHeight: number;
  offsets: number[];
  bindPos: Array<[number, number, number]>;
  inverseBind: number[];
}

function buildRig(spec: ArchetypeSpec): RigJoints {
  const h = spec.height;
  const s = h / 1.75;
  const hipY = h * 0.525;
  const shX = spec.shoulderW;
  const hipX = spec.hipW * 0.56;

  // Model-space bind positions of all 26 bones (facing +Z, +X = avatar's left, -X = avatar's right)
  const bp: Array<[number, number, number]> = new Array(CROWD_BONE_COUNT);
  bp[0] = [0, hipY, 0];                        // pelvis
  bp[1] = [0, hipY + 0.11 * s, 0];             // spine
  bp[2] = [0, hipY + 0.25 * s, 0.005 * s];     // spine1
  bp[3] = [0, hipY + 0.40 * s, 0.005 * s];     // spine2
  bp[4] = [0, hipY + 0.55 * s, 0.005 * s];     // neck
  bp[5] = [0, hipY + 0.64 * s, 0.01 * s];      // head

  const shY = hipY + 0.50 * s;
  const armOut = 0.035 * s;
  // Left arm (+X)
  bp[6] = [shX * 0.35, shY + 0.01 * s, 0];                        // clavicleL
  bp[7] = [shX, shY, 0];                                           // upperArmL
  bp[8] = [shX + armOut, shY - 0.275 * s, -0.01 * s];              // forearmL
  bp[9] = [shX + armOut * 1.5, shY - 0.52 * s, 0.01 * s];          // handL
  bp[10] = [shX + armOut * 1.65, shY - 0.60 * s, 0.02 * s];        // fingersL
  bp[11] = [shX + armOut * 1.75, shY - 0.665 * s, 0.025 * s];      // fingerTipsL

  // Right arm (-X)
  bp[12] = [-shX * 0.35, shY + 0.01 * s, 0];                       // clavicleR
  bp[13] = [-shX, shY, 0];                                         // upperArmR
  bp[14] = [-shX - armOut, shY - 0.275 * s, -0.01 * s];            // forearmR
  bp[15] = [-shX - armOut * 1.5, shY - 0.52 * s, 0.01 * s];        // handR
  bp[16] = [-shX - armOut * 1.65, shY - 0.60 * s, 0.02 * s];       // fingersR
  bp[17] = [-shX - armOut * 1.75, shY - 0.665 * s, 0.025 * s];     // fingerTipsR

  // Left leg (+X)
  bp[18] = [hipX, hipY - 0.04 * s, 0];                             // thighL
  bp[19] = [hipX * 1.02, hipY * 0.52, 0.01 * s];                   // calfL
  bp[20] = [hipX * 1.03, 0.075 * s, -0.01 * s];                    // footL
  bp[21] = [hipX * 1.03, 0.022 * s, 0.10 * s];                     // toeL

  // Right leg (-X)
  bp[22] = [-hipX, hipY - 0.04 * s, 0];                            // thighR
  bp[23] = [-hipX * 1.02, hipY * 0.52, 0.01 * s];                  // calfR
  bp[24] = [-hipX * 1.03, 0.075 * s, -0.01 * s];                   // footR
  bp[25] = [-hipX * 1.03, 0.022 * s, 0.10 * s];                    // toeR

  const offsets: number[] = [];
  const inverseBind: number[] = [];
  for (let b = 0; b < CROWD_BONE_COUNT; b++) {
    const p = CROWD_PARENTS[b];
    if (p < 0) {
      offsets.push(bp[b][0], bp[b][1], bp[b][2]);
    } else {
      offsets.push(bp[b][0] - bp[p][0], bp[b][1] - bp[p][1], bp[b][2] - bp[p][2]);
    }
    // Bind pose has identity rotations, so inverseBind is pure translation (-bp[b])
    inverseBind.push(
      1, 0, 0, -bp[b][0],
      0, 1, 0, -bp[b][1],
      0, 0, 1, -bp[b][2],
    );
  }

  return { hipHeight: hipY, offsets, bindPos: bp, inverseBind };
}

// ───────────────────────────── Mesh Builder ─────────────────────────────

interface RawVert {
  x: number; y: number; z: number;
  nx: number; ny: number; nz: number;
  ao: number;
  u: number; v: number;
  j0: number; j1: number; j2: number; j3: number;
  w0: number; w1: number; w2: number; w3: number;
}

class MeshBuilder {
  readonly verts: RawVert[] = [];
  readonly indices: number[] = [];

  addVert(v: RawVert): number {
    const idx = this.verts.length;
    this.verts.push(v);
    return idx;
  }

  addTri(a: number, b: number, c: number): void {
    this.indices.push(a, b, c);
  }

  /** Loft a closed tubular cross-section sequence with smooth normals and multi-bone skinning */
  addTube(
    rings: Array<{
      cx: number; cy: number; cz: number;
      rx: number; rz: number;
      frontBump?: number; backBump?: number;
      u0: number; u1: number; v: number;
      ao: number;
      j0: number; j1: number; w0: number; w1: number;
    }>,
    radialSegs: number,
    capBottom = false,
    capTop = false,
  ): void {
    const base = this.verts.length;
    const cols = radialSegs + 1;

    for (let r = 0; r < rings.length; r++) {
      const rg = rings[r];
      for (let c = 0; c <= radialSegs; c++) {
        const t = c / radialSegs;
        const ang = t * Math.PI * 2;
        const sx = Math.sin(ang);
        const cz = Math.cos(ang);
        // Subtle anatomical chest/back shaping
        const fBump = cz > 0 ? (rg.frontBump ?? 0) * cz * cz : 0;
        const bBump = cz < 0 ? (rg.backBump ?? 0) * cz * cz : 0;
        const x = rg.cx + sx * rg.rx;
        const z = rg.cz + cz * rg.rz + fBump - bBump;
        const y = rg.cy;
        // Initial normal approximation (recomputed smoothly from adjacent rings below)
        const nx = sx / Math.max(0.005, rg.rx);
        const nz = cz / Math.max(0.005, rg.rz);
        const nl = Math.hypot(nx, nz) || 1;
        this.addVert({
          x, y, z,
          nx: nx / nl, ny: 0, nz: nz / nl,
          ao: rg.ao,
          u: rg.u0 + (rg.u1 - rg.u0) * t,
          v: rg.v,
          j0: rg.j0, j1: rg.j1, j2: 0, j3: 0,
          w0: rg.w0, w1: rg.w1, w2: 0, w3: 0,
        });
      }
    }

    // Recompute accurate smooth vertical tangent normals along the loft
    for (let r = 0; r < rings.length; r++) {
      const rPrev = Math.max(0, r - 1);
      const rNext = Math.min(rings.length - 1, r + 1);
      for (let c = 0; c <= radialSegs; c++) {
        const cPrev = c === 0 ? radialSegs - 1 : c - 1;
        const cNext = c === radialSegs ? 1 : c + 1;
        const vCurr = this.verts[base + r * cols + c];
        const vUp = this.verts[base + rNext * cols + c];
        const vDn = this.verts[base + rPrev * cols + c];
        const vL = this.verts[base + r * cols + cPrev];
        const vR = this.verts[base + r * cols + cNext];
        const tx = vR.x - vL.x, ty = vR.y - vL.y, tz = vR.z - vL.z;
        const bx = vUp.x - vDn.x, by = vUp.y - vDn.y, bz = vUp.z - vDn.z;
        // Outward normal: B x T (check: at front ang=0, T=(+1,0,0), B=(0,+1,0) -> B x T = (0,0,-1); so T x B = (0,0,+1)!)
        const nx = ty * bz - tz * by;
        const ny = tz * bx - tx * bz;
        const nz = tx * by - ty * bx;
        const len = Math.hypot(nx, ny, nz);
        if (len > 1e-5) {
          vCurr.nx = nx / len;
          vCurr.ny = ny / len;
          vCurr.nz = nz / len;
        }
      }
    }

    for (let r = 0; r < rings.length - 1; r++) {
      for (let c = 0; c < radialSegs; c++) {
        const a = base + r * cols + c;
        const b = base + r * cols + c + 1;
        const d = base + (r + 1) * cols + c;
        const e = base + (r + 1) * cols + c + 1;
        // Front CCW winding: a(r,c), b(r,c+1), e(r+1,c+1) -> (b-a) x (e-a) = (+X) x (+Y) = +Z outward!
        this.addTri(a, b, e);
        this.addTri(a, e, d);
      }
    }

    if (capBottom && rings.length > 0) {
      const rg = rings[0];
      const cIdx = this.addVert({
        x: rg.cx, y: rg.cy, z: rg.cz, nx: 0, ny: -1, nz: 0, ao: rg.ao * 0.85,
        u: (rg.u0 + rg.u1) * 0.5, v: rg.v,
        j0: rg.j0, j1: rg.j1, j2: 0, j3: 0, w0: rg.w0, w1: rg.w1, w2: 0, w3: 0,
      });
      for (let c = 0; c < radialSegs; c++) {
        this.addTri(cIdx, base + c + 1, base + c);
      }
    }
    if (capTop && rings.length > 0) {
      const rLast = rings.length - 1;
      const rg = rings[rLast];
      const cIdx = this.addVert({
        x: rg.cx, y: rg.cy, z: rg.cz, nx: 0, ny: 1, nz: 0, ao: rg.ao,
        u: (rg.u0 + rg.u1) * 0.5, v: rg.v,
        j0: rg.j0, j1: rg.j1, j2: 0, j3: 0, w0: rg.w0, w1: rg.w1, w2: 0, w3: 0,
      });
      for (let c = 0; c < radialSegs; c++) {
        this.addTri(cIdx, base + rLast * cols + c, base + rLast * cols + c + 1);
      }
    }
  }

  /** Sculpted head ellipsoid with chin, jaw, nose bridge, and face UV mapping */
  addHead(cx: number, cy: number, cz: number, rx: number, ry: number, rz: number, latSegs: number, lonSegs: number): void {
    const base = this.verts.length;
    const cols = lonSegs + 1;
    for (let j = 0; j <= latSegs; j++) {
      const vFrac = j / latSegs; // 0 = top of head, 1 = chin
      const phi = vFrac * Math.PI;
      const sinP = Math.sin(phi);
      const cosP = Math.cos(phi);
      for (let i = 0; i <= lonSegs; i++) {
        const uFrac = i / lonSegs; // 0.5 = front (+Z)
        const theta = (uFrac - 0.5) * Math.PI * 2;
        const sinT = Math.sin(theta);
        const cosT = Math.cos(theta);

        let lx = sinP * sinT * rx;
        let ly = cosP * ry;
        let lz = sinP * cosT * rz;

        // Taper jaw/chin cleanly below cheekbones
        if (cosP < 0) {
          const chinT = -cosP;
          lx *= 1 - chinT * 0.28;
          lz *= 1 - chinT * 0.14;
          if (cosT > 0.3) lz += chinT * (1 - chinT) * 0.015; // chin forward
        }
        // Subtle nose protrusion at front center (theta ~ 0, phi ~ 0.54*PI)
        const noseAng = Math.exp(-theta * theta * 28) * Math.exp(-Math.pow((vFrac - 0.56) * 8.5, 2));
        lz += noseAng * 0.018;
        // Subtle brow ridge
        const brow = Math.exp(-theta * theta * 6) * Math.exp(-Math.pow((vFrac - 0.42) * 14, 2));
        lz += brow * 0.006;

        const nx = lx / (rx * rx);
        const ny = ly / (ry * ry);
        const nz = lz / (rz * rz);
        const nl = Math.hypot(nx, ny, nz) || 1;
        // Darker AO under chin and eye sockets
        const ao = clamp(0.62 + 0.38 * (cosP * 0.5 + 0.5) - noseAng * 0.06, 0.48, 1.0);
        // Map into Face quadrant: u in [0.02, 0.48], v in [0.02, 0.48] (v=0 is top!)
        const u = 0.02 + uFrac * 0.46;
        const v = 0.02 + vFrac * 0.46;
        const neckW = vFrac > 0.85 ? (vFrac - 0.85) * 2.5 : 0;
        this.addVert({
          x: cx + lx, y: cy + ly, z: cz + lz,
          nx: nx / nl, ny: ny / nl, nz: nz / nl,
          ao, u, v,
          j0: 5, j1: 4, j2: 0, j3: 0,
          w0: 1 - neckW, w1: neckW, w2: 0, w3: 0,
        });
      }
    }
    for (let j = 0; j < latSegs; j++) {
      for (let i = 0; i < lonSegs; i++) {
        const a = base + j * cols + i;
        const b = base + j * cols + i + 1;
        const d = base + (j + 1) * cols + i;
        const e = base + (j + 1) * cols + i + 1;
        // Outward CCW: a(top,L), d(bot,L), e(bot,R) -> check at front: d-a = -Y, e-a = +X-Y -> (-Y)x(+X) = +Z!
        this.addTri(a, d, e);
        this.addTri(a, e, b);
      }
    }
  }

  /** Alpha-feathered curved hair cards around cranium / shoulders */
  addHairCards(
    spec: ArchetypeSpec,
    headCx: number, headCy: number, headCz: number,
    rx: number, ry: number, rz: number,
    lod: number,
  ): void {
    const style = spec.hairStyle;
    const cardCount = lod === 0 ? 18 : lod === 1 ? 12 : lod === 2 ? 7 : 4;
    const segsY = lod <= 1 ? 4 : 2;
    const lengthMap: Record<ArchetypeSpec['hairStyle'], number> = {
      fade: 0.09, spiky: 0.12, curly: 0.15, bun: 0.13, bob: 0.25, ponytail: 0.28, wavy: 0.36, long: 0.44,
    };
    const len = lengthMap[style];
    const puff = style === 'curly' ? 1.24 : style === 'wavy' || style === 'long' ? 1.14 : style === 'spiky' ? 1.18 : 1.09;

    // Crown cap shell so no bald spots appear between cards
    const capLat = lod <= 1 ? 4 : 3;
    const capLon = lod === 0 ? 12 : lod === 1 ? 10 : 7;
    const capBase = this.verts.length;
    const cols = capLon + 1;
    const maxPhi = style === 'fade' ? 0.44 * Math.PI : 0.58 * Math.PI;
    for (let j = 0; j <= capLat; j++) {
      const f = j / capLat;
      const phi = f * maxPhi;
      for (let i = 0; i <= capLon; i++) {
        const uf = i / capLon;
        const theta = (uf - 0.5) * Math.PI * 2;
        // Leave forehead clear in front
        const frontCut = Math.max(0, Math.cos(theta)) * (style === 'fade' ? 0.28 : 0.16);
        const effPhi = phi * (1 - frontCut);
        const sp = Math.sin(effPhi), cp = Math.cos(effPhi);
        const x = headCx + sp * Math.sin(theta) * rx * puff;
        const y = headCy + cp * ry * (style === 'curly' || style === 'spiky' ? 1.18 : 1.07);
        const z = headCz + sp * Math.cos(theta) * rz * puff;
        const nx = sp * Math.sin(theta), ny = cp, nz = sp * Math.cos(theta);
        const nl = Math.hypot(nx, ny, nz) || 1;
        this.addVert({
          x, y, z, nx: nx / nl, ny: ny / nl, nz: nz / nl, ao: 0.85,
          u: 0.54 + uf * 0.42, v: 0.04 + f * 0.22,
          j0: 5, j1: 4, j2: 0, j3: 0, w0: 1, w1: 0, w2: 0, w3: 0,
        });
      }
    }
    for (let j = 0; j < capLat; j++) {
      for (let i = 0; i < capLon; i++) {
        const a = capBase + j * cols + i;
        const b = capBase + j * cols + i + 1;
        const d = capBase + (j + 1) * cols + i;
        const e = capBase + (j + 1) * cols + i + 1;
        this.addTri(a, d, e);
        this.addTri(a, e, b);
      }
    }

    // Hanging / layered feathered hair card strips (drape over back & sides; alpha-to-coverage!)
    if (style !== 'fade') {
      const rng = new SeededRng(spec.id.charCodeAt(spec.id.length - 1) * 997 + 17);
      for (let k = 0; k < cardCount; k++) {
        // Concentrate around back & sides, leave front face open
        const frac = (k + 0.5) / cardCount;
        const ang = Math.PI * 0.28 + frac * Math.PI * 1.44 + rng.range(-0.08, 0.08);
        const cardW = (0.055 + (style === 'long' || style === 'wavy' ? 0.025 : 0)) * (12 / Math.max(6, cardCount));
        const tx = Math.cos(ang), tz = -Math.sin(ang);
        const rxDir = Math.sin(ang), rzDir = Math.cos(ang);
        const startY = headCy + ry * rng.range(0.35, 0.72);
        const stripLen = len * rng.range(0.82, 1.15);
        const sBase = this.verts.length;
        for (let sy = 0; sy <= segsY; sy++) {
          const sf = sy / segsY;
          const outPush = rx * puff * (1.0 + sf * (style === 'wavy' ? 0.35 : 0.16) + Math.sin(sf * 4.5 + k) * (style === 'wavy' ? 0.12 : 0.03));
          const py = startY - sf * stripLen;
          const px = headCx + rxDir * outPush;
          const pz = headCz + rzDir * (rz / rx) * outPush;
          const halfW = cardW * (1 - sf * 0.25);
          // Long hair tips blend softly with upper spine so hair doesn't pierce chest when head nods
          const headW = clamp(1 - sf * 0.55, 0.45, 1.0);
          const vUv = 0.06 + sf * 0.41; // v in [0.06..0.47] -> alpha fades smoothly to feathered strands at bottom!
          for (const side of [-1, 1]) {
            this.addVert({
              x: px + tx * side * halfW,
              y: py,
              z: pz + tz * side * halfW,
              nx: rxDir, ny: 0.2 * (1 - sf), nz: rzDir,
              ao: 0.78 + 0.22 * (1 - sf),
              u: side < 0 ? 0.53 : 0.97,
              v: vUv,
              j0: 5, j1: 3, j2: 0, j3: 0,
              w0: headW, w1: 1 - headW, w2: 0, w3: 0,
            });
          }
        }
        for (let sy = 0; sy < segsY; sy++) {
          const a = sBase + sy * 2;
          const b = a + 1;
          const d = a + 2;
          const e = a + 3;
          this.addTri(a, d, e);
          this.addTri(a, e, b);
        }
      }
    }

    // Ponytail / top bun volume
    if (style === 'ponytail' || style === 'bun') {
      const seg = lod <= 1 ? 8 : 5;
      const by = style === 'bun' ? headCy + ry * 1.15 : headCy + ry * 0.35;
      const bz = style === 'bun' ? headCz - rz * 0.35 : headCz - rz * 1.12;
      const rB = style === 'bun' ? 0.052 : 0.042;
      const tailLen = style === 'bun' ? 0.06 : 0.24;
      this.addTube(
        [
          { cx: headCx, cy: by - tailLen, cz: bz - (style === 'ponytail' ? 0.05 : 0), rx: rB * 0.4, rz: rB * 0.4, u0: 0.55, u1: 0.95, v: 0.44, ao: 0.75, j0: 5, j1: 3, w0: 0.7, w1: 0.3 },
          { cx: headCx, cy: by - tailLen * 0.4, cz: bz - (style === 'ponytail' ? 0.025 : 0), rx: rB, rz: rB, u0: 0.55, u1: 0.95, v: 0.22, ao: 0.88, j0: 5, j1: 4, w0: 1, w1: 0 },
          { cx: headCx, cy: by, cz: bz, rx: rB * 0.65, rz: rB * 0.65, u0: 0.55, u1: 0.95, v: 0.06, ao: 0.9, j0: 5, j1: 4, w0: 1, w1: 0 },
        ],
        seg,
        true,
        true,
      );
    }
  }
}

function buildAvatarLod(spec: ArchetypeSpec, rig: RigJoints, lod: number): MeshBuilder {
  const mb = new MeshBuilder();
  const bp = rig.bindPos;
  const s = spec.height / 1.75;

  const torsoSegs = lod === 0 ? 18 : lod === 1 ? 12 : lod === 2 ? 8 : 6;
  const limbSegs = lod === 0 ? 12 : lod === 1 ? 8 : lod === 2 ? 6 : 5;
  const headLat = lod === 0 ? 12 : lod === 1 ? 8 : lod === 2 ? 6 : 4;
  const headLon = lod === 0 ? 16 : lod === 1 ? 12 : lod === 2 ? 8 : 6;

  const hipY = bp[0][1];
  const spY = bp[1][1];
  const sp1Y = bp[2][1];
  const sp2Y = bp[3][1];
  const neckY = bp[4][1];
  const headY = bp[5][1];
  const jackBoost = spec.jacket ? 0.016 : 0;

  // 1. Torso + Neck (UV u: 0.02..0.48, top cloth v: 0.52..0.80, neck skin v: 0.84..0.96)
  mb.addTube(
    [
      { cx: 0, cy: hipY - 0.07 * s, cz: 0, rx: spec.hipW * 0.96, rz: spec.chestD * 0.92, backBump: 0.015, u0: 0.52, u1: 0.98, v: 0.52, ao: 0.52, j0: 0, j1: 0, w0: 1, w1: 0 },
      { cx: 0, cy: hipY + 0.01 * s, cz: 0, rx: spec.hipW, rz: spec.chestD * 0.94, backBump: 0.018, u0: 0.02, u1: 0.48, v: 0.79, ao: 0.65, j0: 0, j1: 1, w0: 0.75, w1: 0.25 },
      { cx: 0, cy: spY + 0.02 * s, cz: 0, rx: spec.waistW + jackBoost, rz: spec.chestD * 0.86 + jackBoost, u0: 0.02, u1: 0.48, v: 0.73, ao: 0.74, j0: 1, j1: 2, w0: 0.65, w1: 0.35 },
      { cx: 0, cy: sp1Y + 0.02 * s, cz: 0.004 * s, rx: (spec.waistW + spec.shoulderW) * 0.46 + jackBoost, rz: spec.chestD * 0.96 + jackBoost, frontBump: spec.sex === 'f' ? 0.016 : 0.008, u0: 0.02, u1: 0.48, v: 0.66, ao: 0.84, j0: 2, j1: 3, w0: 0.6, w1: 0.4 },
      { cx: 0, cy: sp2Y + 0.03 * s, cz: 0.004 * s, rx: spec.shoulderW * 0.96 + jackBoost, rz: spec.chestD * 1.04 + jackBoost, frontBump: spec.sex === 'f' ? 0.026 : 0.014, u0: 0.02, u1: 0.48, v: 0.59, ao: 0.92, j0: 3, j1: 2, w0: 0.82, w1: 0.18 },
      { cx: 0, cy: neckY - 0.02 * s, cz: 0.004 * s, rx: spec.shoulderW * 0.82 + jackBoost * 0.5, rz: spec.chestD * 0.76, u0: 0.02, u1: 0.48, v: 0.53, ao: 0.94, j0: 3, j1: 4, w0: 0.8, w1: 0.2 },
      { cx: 0, cy: neckY + 0.005 * s, cz: 0.006 * s, rx: 0.056 * s, rz: 0.058 * s, u0: 0.04, u1: 0.46, v: 0.85, ao: 0.78, j0: 4, j1: 3, w0: 0.75, w1: 0.25 },
      { cx: 0, cy: headY + 0.01 * s, cz: 0.008 * s, rx: 0.052 * s, rz: 0.054 * s, u0: 0.04, u1: 0.46, v: 0.94, ao: 0.70, j0: 4, j1: 5, w0: 0.55, w1: 0.45 },
    ],
    torsoSegs,
    true,
    false,
  );

  // 2. Sculpted Head + Hair Cards
  const headRx = (spec.sex === 'f' ? 0.080 : 0.086) * s;
  const headRy = (spec.sex === 'f' ? 0.106 : 0.112) * s;
  const headRz = (spec.sex === 'f' ? 0.095 : 0.102) * s;
  const headCenterY = spec.height - headRy * 1.03;
  mb.addHead(0, headCenterY, 0.014 * s, headRx, headRy, headRz, headLat, headLon);
  mb.addHairCards(spec, 0, headCenterY, 0.014 * s, headRx, headRy, headRz, lod);

  // 3. Arms (Left = +1, Right = -1)
  for (const side of [1, -1] as const) {
    const bClav = side > 0 ? 6 : 12;
    const bUp = side > 0 ? 7 : 13;
    const bFore = side > 0 ? 8 : 14;
    const bHand = side > 0 ? 9 : 15;
    const bFing = side > 0 ? 10 : 16;
    const bTip = side > 0 ? 11 : 17;

    const sh = bp[bUp];
    const el = bp[bFore];
    const wr = bp[bHand];
    const fi = bp[bFing];
    const ti = bp[bTip];

    const armR = (spec.sex === 'f' ? 0.046 : 0.054) * s;
    const sl = spec.sleeveRatio;
    const vCloth = (t: number) => (t <= sl ? 0.54 + t * 0.24 : 0.85 + (t - sl) * 0.12);
    const rBoost = (t: number) => (t <= sl ? (spec.jacket ? 0.012 : 0.005) : 0);

    const midUpX = (sh[0] + el[0]) * 0.5;
    const midUpY = (sh[1] + el[1]) * 0.5;
    const midUpZ = (sh[2] + el[2]) * 0.5;
    const midFoX = (el[0] + wr[0]) * 0.5;
    const midFoY = (el[1] + wr[1]) * 0.5;
    const midFoZ = (el[2] + wr[2]) * 0.5;

    mb.addTube(
      [
        { cx: ti[0], cy: ti[1] - 0.03 * s, cz: ti[2], rx: 0.022 * s, rz: 0.013 * s, u0: 0.06, u1: 0.44, v: 0.96, ao: 0.88, j0: bTip, j1: bFing, w0: 0.8, w1: 0.2 },
        { cx: fi[0], cy: fi[1], cz: fi[2], rx: 0.030 * s, rz: 0.018 * s, u0: 0.06, u1: 0.44, v: 0.94, ao: 0.86, j0: bFing, j1: bHand, w0: 0.7, w1: 0.3 },
        { cx: wr[0], cy: wr[1], cz: wr[2], rx: armR * 0.62, rz: armR * 0.54, u0: 0.06, u1: 0.44, v: vCloth(0.95), ao: 0.84, j0: bHand, j1: bFore, w0: 0.65, w1: 0.35 },
        { cx: midFoX, cy: midFoY, cz: midFoZ, rx: armR * 0.78 + rBoost(0.72), rz: armR * 0.75 + rBoost(0.72), u0: 0.04, u1: 0.46, v: vCloth(0.72), ao: 0.86, j0: bFore, j1: bHand, w0: 0.88, w1: 0.12 },
        { cx: el[0], cy: el[1], cz: el[2], rx: armR * 0.88 + rBoost(0.5), rz: armR * 0.86 + rBoost(0.5), u0: 0.04, u1: 0.46, v: vCloth(0.5), ao: 0.82, j0: bUp, j1: bFore, w0: 0.5, w1: 0.5 },
        { cx: midUpX, cy: midUpY, cz: midUpZ, rx: armR * 0.98 + rBoost(0.25), rz: armR * 0.95 + rBoost(0.25), u0: 0.04, u1: 0.46, v: vCloth(0.25), ao: 0.78, j0: bUp, j1: bFore, w0: 0.88, w1: 0.12 },
        { cx: sh[0] - side * 0.02 * s, cy: sh[1] + 0.015 * s, cz: sh[2], rx: armR * 1.12 + rBoost(0.05), rz: armR * 1.08 + rBoost(0.05), u0: 0.04, u1: 0.46, v: vCloth(0.05), ao: 0.76, j0: bUp, j1: bClav, w0: 0.65, w1: 0.35 },
      ],
      limbSegs,
      true,
      true,
    );
  }

  // 4. Optional Skirt flare
  if (spec.skirt) {
    mb.addTube(
      [
        { cx: 0, cy: hipY - 0.32 * s, cz: 0, rx: spec.hipW * 1.24, rz: spec.chestD * 1.18, u0: 0.52, u1: 0.98, v: 0.78, ao: 0.62, j0: 0, j1: 18, w0: 0.7, w1: 0.3 },
        { cx: 0, cy: hipY - 0.14 * s, cz: 0, rx: spec.hipW * 1.10, rz: spec.chestD * 1.06, u0: 0.52, u1: 0.98, v: 0.65, ao: 0.72, j0: 0, j1: 0, w0: 1, w1: 0 },
        { cx: 0, cy: hipY + 0.02 * s, cz: 0, rx: spec.hipW * 1.01, rz: spec.chestD * 0.97, u0: 0.52, u1: 0.98, v: 0.53, ao: 0.80, j0: 0, j1: 1, w0: 0.85, w1: 0.15 },
      ],
      torsoSegs,
      false,
      false,
    );
  }

  // 5. Legs + Sneakers (Left = +1, Right = -1)
  for (const side of [1, -1] as const) {
    const bThigh = side > 0 ? 18 : 22;
    const bCalf = side > 0 ? 19 : 23;
    const bFoot = side > 0 ? 20 : 24;
    const bToe = side > 0 ? 21 : 25;

    const th = bp[bThigh];
    const kn = bp[bCalf];
    const an = bp[bFoot];
    const to = bp[bToe];

    const thighR = (spec.sex === 'f' ? 0.076 : 0.084) * s;
    const skinLegs = spec.skirt;
    const uLeg0 = skinLegs ? 0.06 : 0.53;
    const uLeg1 = skinLegs ? 0.44 : 0.97;
    const vLeg = (t: number) => (skinLegs ? 0.85 + t * 0.11 : 0.53 + t * 0.30);

    mb.addTube(
      [
        { cx: an[0], cy: an[1], cz: an[2], rx: thighR * 0.48, rz: thighR * 0.52, u0: uLeg0, u1: uLeg1, v: vLeg(0.95), ao: 0.58, j0: bFoot, j1: bCalf, w0: 0.55, w1: 0.45 },
        { cx: (kn[0] + an[0]) * 0.5, cy: (kn[1] + an[1]) * 0.5, cz: (kn[2] + an[2]) * 0.5 - 0.008 * s, rx: thighR * 0.66, rz: thighR * 0.70, u0: uLeg0, u1: uLeg1, v: vLeg(0.72), ao: 0.64, j0: bCalf, j1: bFoot, w0: 0.88, w1: 0.12 },
        { cx: kn[0], cy: kn[1], cz: kn[2], rx: thighR * 0.74, rz: thighR * 0.76, u0: uLeg0, u1: uLeg1, v: vLeg(0.5), ao: 0.68, j0: bThigh, j1: bCalf, w0: 0.5, w1: 0.5 },
        { cx: (th[0] + kn[0]) * 0.5, cy: (th[1] + kn[1]) * 0.5, cz: (th[2] + kn[2]) * 0.5, rx: thighR * 0.92, rz: thighR * 0.94, u0: uLeg0, u1: uLeg1, v: vLeg(0.25), ao: 0.64, j0: bThigh, j1: bCalf, w0: 0.88, w1: 0.12 },
        { cx: th[0], cy: th[1] + 0.03 * s, cz: th[2], rx: thighR * 1.02, rz: thighR * 1.04, u0: 0.53, u1: 0.97, v: 0.54, ao: 0.56, j0: bThigh, j1: 0, w0: 0.65, w1: 0.35 },
      ],
      limbSegs,
      false,
      true,
    );

    // Sculpted sneaker resting solidly on y = 0
    const shoeX = an[0];
    mb.addTube(
      [
        { cx: shoeX, cy: 0.0, cz: an[2] + 0.055 * s, rx: 0.048 * s, rz: 0.118 * s, u0: 0.54, u1: 0.96, v: 0.97, ao: 0.42, j0: bFoot, j1: bToe, w0: 0.6, w1: 0.4 },
        { cx: shoeX, cy: 0.032 * s, cz: an[2] + 0.050 * s, rx: 0.050 * s, rz: 0.115 * s, u0: 0.54, u1: 0.96, v: 0.91, ao: 0.56, j0: bFoot, j1: bToe, w0: 0.65, w1: 0.35 },
        { cx: shoeX, cy: 0.068 * s, cz: an[2] + 0.015 * s, rx: 0.044 * s, rz: 0.068 * s, u0: 0.54, u1: 0.96, v: 0.87, ao: 0.62, j0: bFoot, j1: bCalf, w0: 0.85, w1: 0.15 },
      ],
      Math.max(6, limbSegs),
      true,
      true,
    );
    // Keep toe bone subtly referenced on front of shoe
    void to;
  }

  return mb;
}

// ───────────────────────────── Procedural Textures ─────────────────────────────

function createAtlasTextures(spec: ArchetypeSpec, seed: number): { colorMap: THREE.Texture; detailMap: THREE.Texture } {
  const size = 256;
  const rng = new SeededRng(seed);

  // Fallback for Node/Vitest environments where document is undefined
  if (typeof document === 'undefined') {
    const cData = new Uint8Array(4 * 4 * 4).fill(180);
    const dData = new Uint8Array(4 * 4 * 4);
    for (let i = 0; i < 16; i++) {
      dData[i * 4 + 0] = 128;
      dData[i * 4 + 1] = 128;
      dData[i * 4 + 2] = 180;
      dData[i * 4 + 3] = 255;
    }
    const colorMap = new THREE.DataTexture(cData, 4, 4, THREE.RGBAFormat);
    colorMap.colorSpace = THREE.SRGBColorSpace;
    colorMap.flipY = false;
    colorMap.needsUpdate = true;
    const detailMap = new THREE.DataTexture(dData, 4, 4, THREE.RGBAFormat);
    detailMap.colorSpace = THREE.NoColorSpace;
    detailMap.flipY = false;
    detailMap.needsUpdate = true;
    return { colorMap, detailMap };
  }

  const cCanvas = document.createElement('canvas');
  cCanvas.width = size;
  cCanvas.height = size;
  const cCtx = cCanvas.getContext('2d')!;

  const dCanvas = document.createElement('canvas');
  dCanvas.width = size;
  dCanvas.height = size;
  const dCtx = dCanvas.getContext('2d')!;

  const half = size / 2;
  const [sr, sg, sb] = spec.skinRgb;
  const [hr, hg, hb] = spec.hairRgb;
  const [tr, tg, tb] = spec.baseTopRgb;
  const [br, bg, bb] = spec.baseBotRgb;
  const [shr, shg, shb] = spec.shoeRgb;

  // --- COLOR ATLAS (sRGB, v=0 at top) ---
  // 1. Face quadrant (0..half, 0..half)
  cCtx.fillStyle = `rgb(${sr},${sg},${sb})`;
  cCtx.fillRect(0, 0, half, half);

  // Subtle warm blush & forehead/jaw shading
  const faceGrad = cCtx.createRadialGradient(half * 0.5, half * 0.52, 4, half * 0.5, half * 0.52, half * 0.45);
  faceGrad.addColorStop(0, `rgba(${Math.min(255, sr + 14)},${Math.min(255, sg + 8)},${Math.min(255, sb + 6)},0.45)`);
  faceGrad.addColorStop(0.7, 'rgba(0,0,0,0)');
  faceGrad.addColorStop(1, `rgba(${Math.max(0, sr - 42)},${Math.max(0, sg - 36)},${Math.max(0, sb - 30)},0.5)`);
  cCtx.fillStyle = faceGrad;
  cCtx.fillRect(0, 0, half, half);

  // Hairline across top & back of head
  cCtx.fillStyle = `rgb(${hr},${hg},${hb})`;
  cCtx.fillRect(0, 0, half, half * 0.25);
  cCtx.fillRect(0, 0, half * 0.24, half * 0.72);
  cCtx.fillRect(half * 0.76, 0, half * 0.24, half * 0.72);

  // Eyebrows
  cCtx.strokeStyle = `rgb(${Math.max(10, hr - 5)},${Math.max(8, hg - 5)},${Math.max(8, hb - 5)})`;
  cCtx.lineWidth = 3;
  cCtx.lineCap = 'round';
  cCtx.beginPath();
  cCtx.moveTo(half * 0.37, half * 0.44);
  cCtx.quadraticCurveTo(half * 0.42, half * 0.41, half * 0.47, half * 0.44);
  cCtx.moveTo(half * 0.53, half * 0.44);
  cCtx.quadraticCurveTo(half * 0.58, half * 0.41, half * 0.63, half * 0.44);
  cCtx.stroke();

  // Eyes (soft socket shadow + sclera + dark iris + catchlight)
  for (const ex of [half * 0.42, half * 0.58]) {
    const ey = half * 0.50;
    cCtx.fillStyle = `rgba(${Math.max(0, sr - 55)},${Math.max(0, sg - 48)},${Math.max(0, sb - 42)},0.55)`;
    cCtx.beginPath(); cCtx.ellipse(ex, ey, 7.5, 4.5, 0, 0, Math.PI * 2); cCtx.fill();
    cCtx.fillStyle = 'rgb(225,222,218)';
    cCtx.beginPath(); cCtx.ellipse(ex, ey, 5.2, 2.8, 0, 0, Math.PI * 2); cCtx.fill();
    cCtx.fillStyle = 'rgb(38,28,22)';
    cCtx.beginPath(); cCtx.arc(ex, ey, 2.6, 0, Math.PI * 2); cCtx.fill();
    cCtx.fillStyle = 'rgb(14,12,12)';
    cCtx.beginPath(); cCtx.arc(ex, ey, 1.3, 0, Math.PI * 2); cCtx.fill();
  }

  // Subtle nose bridge & nostril shadow
  cCtx.fillStyle = `rgba(${Math.max(0, sr - 38)},${Math.max(0, sg - 32)},${Math.max(0, sb - 28)},0.45)`;
  cCtx.beginPath(); cCtx.ellipse(half * 0.5, half * 0.60, 4.5, 2.2, 0, 0, Math.PI * 2); cCtx.fill();

  // Lips (natural warm rosy tone, slight happy smile!)
  cCtx.fillStyle = `rgb(${clamp(sr - 20, 60, 210)},${clamp(sg - 52, 35, 140)},${clamp(sb - 45, 35, 130)})`;
  cCtx.beginPath();
  cCtx.ellipse(half * 0.5, half * 0.70, 9.5, 3.4, 0, 0, Math.PI * 2);
  cCtx.fill();
  cCtx.strokeStyle = `rgba(${Math.max(0, sr - 75)},${Math.max(0, sg - 75)},${Math.max(0, sb - 70)},0.6)`;
  cCtx.lineWidth = 1.2;
  cCtx.beginPath();
  cCtx.moveTo(half * 0.43, half * 0.695);
  cCtx.quadraticCurveTo(half * 0.5, half * 0.715, half * 0.57, half * 0.695);
  cCtx.stroke();

  // 2. Hair quadrant (half..size, 0..half) with feathered alpha strands at the bottom!
  cCtx.clearRect(half, 0, half, half);
  for (let i = 0; i < 180; i++) {
    const sx = half + rng.range(0, half);
    const w = rng.range(1.5, 4.5);
    const tipY = rng.range(half * 0.64, half * 0.98);
    const shade = rng.range(0.75, 1.32);
    const grad = cCtx.createLinearGradient(sx, 0, sx, tipY);
    grad.addColorStop(0, `rgba(${clamp(hr * shade, 0, 255)},${clamp(hg * shade, 0, 255)},${clamp(hb * shade, 0, 255)},1)`);
    grad.addColorStop(0.72, `rgba(${clamp(hr * shade, 0, 255)},${clamp(hg * shade, 0, 255)},${clamp(hb * shade, 0, 255)},0.92)`);
    grad.addColorStop(1, `rgba(${clamp(hr * shade, 0, 255)},${clamp(hg * shade, 0, 255)},${clamp(hb * shade, 0, 255)},0)`);
    cCtx.fillStyle = grad;
    cCtx.fillRect(sx, 0, w, tipY);
  }

  // 3. Upper clothing (0..half, half..size*0.82) + exposed skin (0..half, size*0.82..size)
  cCtx.fillStyle = `rgb(${tr},${tg},${tb})`;
  cCtx.fillRect(0, half, half, size * 0.32);
  // Subtle fabric fold & stitch texture
  for (let i = 0; i < 140; i++) {
    const v = rng.range(-18, 18);
    cCtx.fillStyle = `rgba(${v > 0 ? 255 : 0},${v > 0 ? 255 : 0},${v > 0 ? 255 : 0},${Math.abs(v) / 255})`;
    cCtx.fillRect(rng.range(0, half), half + rng.range(0, size * 0.31), rng.range(2, 16), rng.range(1, 3));
  }
  // Collar line & center jacket zip seam if jacket
  cCtx.fillStyle = 'rgba(0,0,0,0.22)';
  cCtx.fillRect(0, half, half, 4);
  if (spec.jacket) {
    cCtx.fillRect(half * 0.49, half, 3, size * 0.32);
  }
  // Exposed skin strip
  cCtx.fillStyle = `rgb(${sr},${sg},${sb})`;
  cCtx.fillRect(0, size * 0.82, half, size * 0.18);

  // 4. Lower clothing (half..size, half..size*0.85) + shoes (half..size, size*0.85..size)
  cCtx.fillStyle = `rgb(${br},${bg},${bb})`;
  cCtx.fillRect(half, half, half, size * 0.35);
  for (let i = 0; i < 160; i++) {
    const shade = rng.next() < 0.5 ? 'rgba(255,255,255,0.06)' : 'rgba(0,0,0,0.09)';
    cCtx.fillStyle = shade;
    cCtx.fillRect(half + rng.range(0, half), half + rng.range(0, size * 0.34), rng.range(1, 3), rng.range(4, 18));
  }
  // Shoes
  cCtx.fillStyle = `rgb(${shr},${shg},${shb})`;
  cCtx.fillRect(half, size * 0.85, half, size * 0.15);
  // Contrast midsole stripe at bottom of shoe
  cCtx.fillStyle = shr < 80 ? 'rgb(205,205,212)' : 'rgb(245,245,248)';
  cCtx.fillRect(half, size * 0.955, half, size * 0.045);

  // --- DETAIL ATLAS (linear: R,G = tangent normal XY, B = roughness, A = clothMask 255 or 0) ---
  const dImg = dCtx.createImageData(size, size);
  const dp = dImg.data;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const idx = (y * size + x) * 4;
      let nx = 0;
      let ny = 0;
      let rough = 0.5;
      let mask = 0;

      if (x < half && y < half) {
        // Face / skin
        rough = 0.46;
        mask = 0;
      } else if (x >= half && y < half) {
        // Hair strands normal ripple
        nx = Math.sin(x * 1.35) * 0.28;
        ny = 0;
        rough = 0.38;
        mask = 0;
      } else if (x < half && y >= half) {
        if (y < size * 0.82) {
          // Top clothing: cloth weave normal & clothMask = 1
          const weave = Math.sin(x * 1.6) * Math.cos(y * 1.6);
          nx = weave * 0.18;
          ny = Math.sin(y * 0.45) * 0.12;
          rough = spec.jacket ? 0.44 : 0.78;
          mask = 255;
        } else {
          // Exposed limb skin
          rough = 0.48;
          mask = 0;
        }
      } else {
        if (y < size * 0.85) {
          // Lower clothing (denim twill)
          nx = Math.sin((x + y) * 1.4) * 0.22;
          ny = Math.cos((x - y) * 1.4) * 0.16;
          rough = 0.82;
          mask = 255;
        } else {
          // Shoes
          rough = 0.52;
          mask = 0;
        }
      }

      dp[idx + 0] = clamp(Math.round((nx * 0.5 + 0.5) * 255), 0, 255);
      dp[idx + 1] = clamp(Math.round((ny * 0.5 + 0.5) * 255), 0, 255);
      dp[idx + 2] = clamp(Math.round(rough * 255), 0, 255);
      dp[idx + 3] = mask;
    }
  }
  dCtx.putImageData(dImg, 0, 0);

  const colorMap = new THREE.CanvasTexture(cCanvas);
  colorMap.colorSpace = THREE.SRGBColorSpace;
  colorMap.flipY = false;
  colorMap.anisotropy = 4;
  colorMap.needsUpdate = true;

  const detailMap = new THREE.CanvasTexture(dCanvas);
  detailMap.colorSpace = THREE.NoColorSpace;
  detailMap.flipY = false;
  detailMap.anisotropy = 4;
  detailMap.needsUpdate = true;

  return { colorMap, detailMap };
}

// ───────────────────────────── Procedural Clips Builder ─────────────────────────────

/** Quaternion from intrinsic Y * X * Z Euler angles (radians) -> [x, y, z, w] */
function eulerYXZ(rx: number, ry: number, rz: number, out: Float32Array, offset: number): void {
  const c1 = Math.cos(rx * 0.5), s1 = Math.sin(rx * 0.5);
  const c2 = Math.cos(ry * 0.5), s2 = Math.sin(ry * 0.5);
  const c3 = Math.cos(rz * 0.5), s3 = Math.sin(rz * 0.5);
  out[offset + 0] = s1 * c2 * c3 + c1 * s2 * s3;
  out[offset + 1] = c1 * s2 * c3 - s1 * c2 * s3;
  out[offset + 2] = c1 * c2 * s3 - s1 * s2 * c3;
  out[offset + 3] = c1 * c2 * c3 + s1 * s2 * s3;
}

type PoseFn = (
  p: number, // normalized cycle phase [0, 1)
  rot: Float32Array, // 26 * 3 Euler (rx, ry, rz)
  root: [number, number, number],
) => void;

const B = {
  pelvis: 0, spine: 1, spine1: 2, spine2: 3, neck: 4, head: 5,
  clavL: 6, armL: 7, foreL: 8, handL: 9, fingL: 10, tipL: 11,
  clavR: 12, armR: 13, foreR: 14, handR: 15, fingR: 16, tipR: 17,
  thighL: 18, calfL: 19, footL: 20, toeL: 21,
  thighR: 22, calfR: 23, footR: 24, toeR: 25,
} as const;

function setB(rot: Float32Array, bone: number, rx: number, ry = 0, rz = 0): void {
  const o = bone * 3;
  rot[o] = rx;
  rot[o + 1] = ry;
  rot[o + 2] = rz;
}

/** Helper to pose a clean knee bend keeping feet roughly planted */
function kneeBend(rot: Float32Array, root: [number, number, number], depth: number, shiftX = 0): void {
  root[0] += shiftX;
  root[1] -= depth * 0.34;
  const th = -depth * 0.85;
  const cf = depth * 1.65;
  const ft = -depth * 0.78;
  setB(rot, B.thighL, th, 0, -shiftX * 0.4);
  setB(rot, B.calfL, cf);
  setB(rot, B.footL, ft);
  setB(rot, B.thighR, th, 0, -shiftX * 0.4);
  setB(rot, B.calfR, cf);
  setB(rot, B.footR, ft);
}

interface ClipDef {
  name: string;
  frames: number;
  beats: number;
  loop: boolean;
  energy: number;
  tags: string[];
  sex: 'f' | 'm' | 'any';
  fn: PoseFn;
}

const TAU = Math.PI * 2;

const CLIP_DEFS: readonly ClipDef[] = [
  {
    name: 'idle', frames: 32, beats: 4, loop: true, energy: 0.08, tags: ['idle', 'stand'], sex: 'any',
    fn: (p, r, root) => {
      const s = Math.sin(p * TAU);
      root[0] = s * 0.02;
      root[1] = 1.0 - Math.abs(s) * 0.01;
      setB(r, B.spine, 0.03, s * 0.04, s * 0.03);
      setB(r, B.head, -0.02 + Math.sin(p * TAU * 2) * 0.03, Math.sin(p * TAU) * 0.08);
      setB(r, B.armL, -0.08, 0, 0.06); setB(r, B.foreL, -0.25);
      setB(r, B.armR, -0.08, 0, -0.06); setB(r, B.foreR, -0.25);
    },
  },
  {
    name: 'security', frames: 32, beats: 0, loop: true, energy: 0.05, tags: ['security', 'guard'], sex: 'any',
    fn: (p, r, root) => {
      const s = Math.sin(p * TAU);
      root[1] = 1.0;
      setB(r, B.spine, -0.02, s * 0.03);
      // Arms folded/clasped calmly in front of torso
      setB(r, B.armL, -0.52, -0.28, -0.25); setB(r, B.foreL, -1.15, -0.45, -0.2);
      setB(r, B.armR, -0.52, 0.28, 0.25); setB(r, B.foreR, -1.15, 0.45, 0.2);
      setB(r, B.thighL, 0, 0, 0.07); setB(r, B.thighR, 0, 0, -0.07);
    },
  },
  {
    name: 'talk', frames: 32, beats: 0, loop: true, energy: 0.16, tags: ['talk', 'chat', 'social'], sex: 'any',
    fn: (p, r, root) => {
      const s = Math.sin(p * TAU), g = Math.sin(p * TAU * 2);
      root[0] = s * 0.03;
      setB(r, B.spine1, 0.04, 0.25 + s * 0.08, s * 0.03);
      setB(r, B.head, -0.03 + g * 0.06, 0.18 + s * 0.12);
      setB(r, B.armL, -0.35 + g * 0.15, 0, 0.12); setB(r, B.foreL, -1.1 + g * 0.25);
      setB(r, B.armR, -0.15, 0, -0.08); setB(r, B.foreR, -0.45);
    },
  },
  {
    name: 'drink', frames: 32, beats: 4, loop: true, energy: 0.15, tags: ['drink', 'sip', 'cup'], sex: 'any',
    fn: (p, r, root) => {
      const sip = Math.max(0, Math.sin(p * TAU - 0.5));
      const nod = Math.cos(p * TAU * 2) * 0.5 + 0.5;
      kneeBend(r, root, 0.04 * (1 - nod));
      setB(r, B.head, -0.05 * sip + (1 - nod) * 0.06);
      // Left hand holds drink cup steadily at chest height, occasionally lifting to sip
      setB(r, B.armL, -0.42 - sip * 0.45, -0.18, -0.06);
      setB(r, B.foreL, -1.35 - sip * 0.4);
      setB(r, B.armR, -0.15, 0, -0.08); setB(r, B.foreR, -0.35);
    },
  },
  {
    name: 'shrug', frames: 24, beats: 0, loop: true, energy: 0.2, tags: ['shrug', 'impatient'], sex: 'any',
    fn: (p, r, root) => {
      const up = Math.sin(p * TAU) * 0.5 + 0.5;
      root[1] = 1.0;
      setB(r, B.clavL, 0, 0, 0.22 * up); setB(r, B.clavR, 0, 0, -0.22 * up);
      setB(r, B.armL, -0.35 - 0.2 * up, 0, 0.35 + 0.25 * up); setB(r, B.foreL, -1.25);
      setB(r, B.armR, -0.35 - 0.2 * up, 0, -0.35 - 0.25 * up); setB(r, B.foreR, -1.25);
      setB(r, B.head, -0.04, Math.sin(p * TAU * 2) * 0.18, 0.12 * up);
    },
  },
  {
    name: 'nod', frames: 24, beats: 2, loop: true, energy: 0.26, tags: ['nod', 'headnod'], sex: 'any',
    fn: (p, r, root) => {
      // Lowest point EXACTLY on beat (p = 0, p = 0.5)
      const beatCos = Math.cos(p * TAU * 2); // +1 at p=0 and p=0.5
      kneeBend(r, root, 0.07 * (beatCos * 0.5 + 0.5));
      setB(r, B.spine1, 0.05 * (beatCos * 0.5 + 0.5));
      setB(r, B.head, 0.16 * beatCos);
      setB(r, B.armL, -0.22, 0, 0.08); setB(r, B.foreL, -0.68);
      setB(r, B.armR, -0.22, 0, -0.08); setB(r, B.foreR, -0.68);
    },
  },
  {
    name: 'sway', frames: 32, beats: 4, loop: true, energy: 0.30, tags: ['sway', 'slow', 'breakdown'], sex: 'any',
    fn: (p, r, root) => {
      const sway = Math.sin(p * TAU);
      const dip = (Math.cos(p * TAU * 2) * 0.5 + 0.5);
      kneeBend(r, root, 0.08 * dip, sway * 0.08);
      setB(r, B.spine, 0.03, sway * 0.12, -sway * 0.10);
      setB(r, B.spine2, 0, sway * 0.10, -sway * 0.08);
      setB(r, B.head, -0.08, -sway * 0.08, sway * 0.08);
      setB(r, B.armL, -0.55 - sway * 0.18, 0, 0.25 + sway * 0.14); setB(r, B.foreL, -0.85);
      setB(r, B.armR, -0.55 + sway * 0.18, 0, -0.25 + sway * 0.14); setB(r, B.foreR, -0.85);
    },
  },
  {
    name: 'bounce', frames: 24, beats: 2, loop: true, energy: 0.54, tags: ['bounce', 'groove', 'dance'], sex: 'any',
    fn: (p, r, root) => {
      // Lowest point EXACTLY on each beat (p=0, p=0.5 -> beatCos = +1)
      const beatCos = Math.cos(p * TAU * 2);
      const down = beatCos * 0.5 + 0.5;
      const sway = Math.sin(p * TAU);
      kneeBend(r, root, 0.22 * down, sway * 0.05);
      setB(r, B.spine1, 0.11 * down, sway * 0.14, -sway * 0.07);
      setB(r, B.spine2, 0.06 * down, -sway * 0.10);
      setB(r, B.head, 0.12 * beatCos);
      setB(r, B.armL, -0.68 - 0.24 * (1 - down), 0, 0.24 + sway * 0.12); setB(r, B.foreL, -1.25 - 0.22 * down);
      setB(r, B.armR, -0.68 - 0.24 * (1 - down), 0, -0.24 + sway * 0.12); setB(r, B.foreR, -1.25 - 0.22 * down);
      setB(r, B.fingL, -0.7); setB(r, B.fingR, -0.7);
    },
  },
  {
    name: 'twoStep', frames: 32, beats: 4, loop: true, energy: 0.56, tags: ['twostep', 'groove', 'bounce'], sex: 'any',
    fn: (p, r, root) => {
      const beatCos = Math.cos(p * TAU * 4);
      const down = beatCos * 0.5 + 0.5;
      const step = Math.sin(p * TAU);
      kneeBend(r, root, 0.18 * down, step * 0.12);
      setB(r, B.pelvis, 0, step * 0.18, -step * 0.06);
      setB(r, B.spine1, 0.08 * down, -step * 0.14, step * 0.06);
      setB(r, B.head, 0.10 * beatCos, -step * 0.08);
      setB(r, B.armL, -0.62 - step * 0.35, 0, 0.22); setB(r, B.foreL, -1.3 + step * 0.2);
      setB(r, B.armR, -0.62 + step * 0.35, 0, -0.22); setB(r, B.foreR, -1.3 - step * 0.2);
    },
  },
  {
    name: 'grooveHard', frames: 24, beats: 2, loop: true, energy: 0.80, tags: ['groovehard', 'rave', 'dance', 'groove'], sex: 'any',
    fn: (p, r, root) => {
      const beatCos = Math.cos(p * TAU * 2);
      const down = beatCos * 0.5 + 0.5;
      const twist = Math.sin(p * TAU);
      kneeBend(r, root, 0.30 * down, twist * 0.07);
      setB(r, B.spine, 0.14 * down, twist * 0.22, -twist * 0.10);
      setB(r, B.spine2, 0.08 * down, -twist * 0.16);
      setB(r, B.head, 0.18 * beatCos);
      setB(r, B.armL, -1.25 - 0.55 * (1 - down) + twist * 0.3, 0, 0.32); setB(r, B.foreL, -1.1 + 0.3 * down);
      setB(r, B.armR, -1.25 - 0.55 * (1 - down) - twist * 0.3, 0, -0.32); setB(r, B.foreR, -1.1 + 0.3 * down);
      setB(r, B.fingL, -1.1); setB(r, B.fingR, -1.1);
    },
  },
  {
    name: 'armWave', frames: 32, beats: 4, loop: true, energy: 0.44, tags: ['armwave', 'wave'], sex: 'any',
    fn: (p, r, root) => {
      const wave = Math.sin(p * TAU);
      const down = Math.cos(p * TAU * 2) * 0.5 + 0.5;
      kneeBend(r, root, 0.10 * down, wave * 0.06);
      setB(r, B.spine1, 0, 0, -wave * 0.10);
      setB(r, B.head, -0.10, -wave * 0.08, wave * 0.08);
      // Both arms raised overhead sweeping side to side in sync!
      setB(r, B.armL, -2.55, 0, 0.22 + wave * 0.48); setB(r, B.foreL, -0.25 + wave * 0.18);
      setB(r, B.armR, -2.55, 0, -0.22 + wave * 0.48); setB(r, B.foreR, -0.25 - wave * 0.18);
    },
  },
  {
    name: 'clap', frames: 24, beats: 2, loop: true, energy: 0.62, tags: ['clap', 'clapping'], sex: 'any',
    fn: (p, r, root) => {
      // Clap hits sharply on every beat (p = 0, p = 0.5)
      const beatCos = Math.cos(p * TAU * 2);
      const hit = Math.pow(beatCos * 0.5 + 0.5, 2.0);
      kneeBend(r, root, 0.12 * hit);
      setB(r, B.head, -0.10 + 0.08 * hit);
      // Overhead clap: arms high, sweeping inward together on the beat!
      setB(r, B.armL, -2.15, 0, 0.36 - 0.62 * hit); setB(r, B.foreL, -0.55 - 0.35 * hit);
      setB(r, B.armR, -2.15, 0, -0.36 + 0.62 * hit); setB(r, B.foreR, -0.55 - 0.35 * hit);
    },
  },
  {
    name: 'clapFast', frames: 16, beats: 1, loop: true, energy: 0.80, tags: ['clapfast', 'clap'], sex: 'any',
    fn: (p, r, root) => {
      const hit = Math.pow(Math.cos(p * TAU) * 0.5 + 0.5, 2.2);
      kneeBend(r, root, 0.15 * hit);
      setB(r, B.head, -0.14 + 0.08 * hit);
      setB(r, B.armL, -2.30, 0, 0.34 - 0.60 * hit); setB(r, B.foreL, -0.5 - 0.38 * hit);
      setB(r, B.armR, -2.30, 0, -0.34 + 0.60 * hit); setB(r, B.foreR, -0.5 - 0.38 * hit);
    },
  },
  {
    name: 'handsUp', frames: 24, beats: 2, loop: true, energy: 0.84, tags: ['handsup', 'armsup', 'raise'], sex: 'any',
    fn: (p, r, root) => {
      const beatCos = Math.cos(p * TAU * 2);
      const down = beatCos * 0.5 + 0.5;
      kneeBend(r, root, 0.20 * down);
      setB(r, B.spine1, -0.05 + 0.10 * down);
      setB(r, B.head, -0.14 + 0.10 * down);
      // Both arms high pumping up on the offbeat and down on the beat
      setB(r, B.armL, -2.35 - 0.42 * (1 - down), 0, 0.28); setB(r, B.foreL, -0.22 - 0.55 * down);
      setB(r, B.armR, -2.35 - 0.42 * (1 - down), 0, -0.28); setB(r, B.foreR, -0.22 - 0.55 * down);
    },
  },
  {
    name: 'crouch', frames: 24, beats: 2, loop: true, energy: 0.48, tags: ['crouch', 'squat', 'low'], sex: 'any',
    fn: (p, r, root) => {
      const pulse = Math.cos(p * TAU * 2) * 0.5 + 0.5;
      // Coiled low pre-drop crouch ready to explode!
      kneeBend(r, root, 0.72 + 0.08 * pulse);
      setB(r, B.spine, 0.32);
      setB(r, B.spine1, 0.22);
      setB(r, B.head, -0.45); // eyes locked UP on the DJ!
      setB(r, B.armL, -0.95, 0, 0.25); setB(r, B.foreL, -1.05);
      setB(r, B.armR, -0.95, 0, -0.25); setB(r, B.foreR, -1.05);
      setB(r, B.fingL, -1.0); setB(r, B.fingR, -1.0);
    },
  },
  {
    name: 'jump', frames: 24, beats: 1, loop: true, energy: 0.96, tags: ['jump', 'drop'], sex: 'any',
    fn: (p, r, root) => {
      // CRITICAL CONTRACT: landing / lowest squat EXACTLY on beat (p = 0), peak airtime at p = 0.5!
      // sin(p * PI) is 0 at p=0 (ground), +1 at p=0.5 (airborne peak), 0 at p=1!
      const air = Math.sin(p * Math.PI);
      const squat = Math.pow(1 - air, 2.2);
      const lift = Math.pow(air, 1.35);
      root[1] = 1.0 - squat * 0.24 + lift * 0.32;
      const th = -squat * 0.65 - lift * 0.22;
      const cf = squat * 1.25 + lift * 0.52;
      const ft = -squat * 0.58 + lift * 0.35;
      setB(r, B.thighL, th); setB(r, B.calfL, cf); setB(r, B.footL, ft);
      setB(r, B.thighR, th); setB(r, B.calfR, cf); setB(r, B.footR, ft);
      setB(r, B.spine1, 0.14 * squat - 0.08 * lift);
      setB(r, B.head, 0.10 * squat - 0.14 * lift);
      // Arms thrust skyward at peak of jump!
      setB(r, B.armL, -2.05 - 0.78 * lift, 0, 0.28 + 0.14 * lift); setB(r, B.foreL, -0.75 * squat - 0.15);
      setB(r, B.armR, -2.05 - 0.78 * lift, 0, -0.28 - 0.14 * lift); setB(r, B.foreR, -0.75 * squat - 0.15);
      setB(r, B.fingL, -1.1); setB(r, B.fingR, -1.1);
    },
  },
  {
    name: 'jumpWild', frames: 32, beats: 2, loop: true, energy: 1.0, tags: ['jumpwild', 'wild', 'rave', 'jump'], sex: 'any',
    fn: (p, r, root) => {
      const sub = (p * 2) % 1;
      const air = Math.sin(sub * Math.PI);
      const squat = Math.pow(1 - air, 2.0);
      const lift = Math.pow(air, 1.3);
      const alt = Math.sin(p * TAU);
      root[0] = alt * 0.06;
      root[1] = 1.0 - squat * 0.26 + lift * 0.38;
      const th = -squat * 0.72 - lift * 0.32;
      const cf = squat * 1.35 + lift * 0.72;
      setB(r, B.thighL, th, 0, 0.08 * lift); setB(r, B.calfL, cf); setB(r, B.footL, -squat * 0.6 + lift * 0.4);
      setB(r, B.thighR, th, 0, -0.08 * lift); setB(r, B.calfR, cf); setB(r, B.footR, -squat * 0.6 + lift * 0.4);
      setB(r, B.spine1, 0.18 * squat - 0.10 * lift, alt * 0.22, -alt * 0.12);
      setB(r, B.head, 0.22 * squat - 0.18 * lift);
      setB(r, B.armL, -2.2 - 0.75 * lift, 0, 0.40 + 0.18 * alt); setB(r, B.foreL, -0.5 * squat - 0.1);
      setB(r, B.armR, -2.2 - 0.75 * lift, 0, -0.40 + 0.18 * alt); setB(r, B.foreR, -0.5 * squat - 0.1);
    },
  },
  {
    name: 'headbang', frames: 24, beats: 1, loop: true, energy: 0.92, tags: ['headbang', 'heavy'], sex: 'any',
    fn: (p, r, root) => {
      const beatCos = Math.cos(p * TAU); // +1 on beat -> head snaps DOWN on the kick!
      const down = beatCos * 0.5 + 0.5;
      kneeBend(r, root, 0.28 * down);
      setB(r, B.spine, 0.12 + 0.24 * down);
      setB(r, B.spine2, 0.10 + 0.24 * down);
      setB(r, B.neck, 0.20 * beatCos);
      setB(r, B.head, 0.42 * beatCos);
      setB(r, B.armL, -1.1 - 0.7 * (1 - down), 0, 0.35); setB(r, B.foreL, -1.15);
      setB(r, B.armR, -1.1 - 0.7 * (1 - down), 0, -0.35); setB(r, B.foreR, -1.15);
      setB(r, B.fingL, -1.3); setB(r, B.fingR, -1.3);
    },
  },
  {
    name: 'fistPump', frames: 24, beats: 2, loop: true, energy: 0.84, tags: ['fistpump', 'pump', 'groovehard'], sex: 'any',
    fn: (p, r, root) => {
      const beatCos = Math.cos(p * TAU * 2);
      const down = beatCos * 0.5 + 0.5;
      const up = 1 - down;
      kneeBend(r, root, 0.22 * down);
      setB(r, B.spine1, 0.10 * down, -0.15, 0.08 * up);
      setB(r, B.head, 0.14 * beatCos);
      // Right fist pumps straight into the sky on every beat!
      setB(r, B.armR, -2.05 - 0.82 * up, 0, -0.18); setB(r, B.foreR, -0.95 * down - 0.12);
      setB(r, B.fingR, -1.4); setB(r, B.tipR, -1.4);
      setB(r, B.armL, -0.55, 0, 0.22); setB(r, B.foreL, -1.1);
    },
  },
  {
    name: 'phone', frames: 24, beats: 4, loop: true, energy: 0.24, tags: ['phone', 'film', 'filming'], sex: 'any',
    fn: (p, r, root) => {
      const sway = Math.sin(p * TAU);
      root[1] = 1.0 - Math.abs(sway) * 0.015;
      setB(r, B.head, -0.10, sway * 0.06);
      // Right arm held up & forward filming the DJ/stage steadily
      setB(r, B.armR, -1.65, 0.14, -0.12 + sway * 0.04);
      setB(r, B.foreR, -0.78);
      setB(r, B.handR, 0.25);
      setB(r, B.armL, -0.25, 0, 0.10); setB(r, B.foreL, -0.55);
    },
  },
  {
    name: 'phoneTorch', frames: 32, beats: 4, loop: true, energy: 0.30, tags: ['phonetorch', 'torch', 'phone'], sex: 'any',
    fn: (p, r, root) => {
      const sway = Math.sin(p * TAU);
      kneeBend(r, root, 0.06 * (Math.cos(p * TAU * 2) * 0.5 + 0.5), sway * 0.05);
      setB(r, B.spine1, -0.04, 0, -sway * 0.08);
      setB(r, B.head, -0.18);
      // Right arm held high overhead swaying gently with phone flashlight on!
      setB(r, B.armR, -2.55, 0, -0.18 + sway * 0.34);
      setB(r, B.foreR, -0.22);
      setB(r, B.armL, -0.35, 0, 0.16); setB(r, B.foreL, -0.75);
    },
  },
  {
    name: 'cheer', frames: 24, beats: 2, loop: true, energy: 0.88, tags: ['cheer', 'celebrate'], sex: 'any',
    fn: (p, r, root) => {
      const beatCos = Math.cos(p * TAU * 2);
      const up = 0.5 - 0.5 * beatCos;
      root[1] = 1.0 + up * 0.10;
      setB(r, B.spine1, -0.10);
      setB(r, B.head, -0.22);
      setB(r, B.armL, -2.55 - 0.25 * up, 0, 0.45 + 0.15 * up); setB(r, B.foreL, -0.2);
      setB(r, B.armR, -2.55 - 0.25 * up, 0, -0.45 - 0.15 * up); setB(r, B.foreR, -0.2);
    },
  },
  {
    name: 'wince', frames: 24, beats: 0, loop: true, energy: 0.22, tags: ['wince', 'confusion', 'clash'], sex: 'any',
    fn: (p, r, root) => {
      const shake = Math.sin(p * TAU * 2);
      kneeBend(r, root, 0.08);
      setB(r, B.spine1, 0.10, 0, shake * 0.08);
      setB(r, B.head, 0.12, shake * 0.32, shake * 0.12);
      // Hands up near ears in a wince!
      setB(r, B.armL, -1.65, 0, 0.55); setB(r, B.foreL, -1.95);
      setB(r, B.armR, -1.65, 0, -0.55); setB(r, B.foreR, -1.95);
    },
  },
  {
    name: 'handsOnHead', frames: 24, beats: 0, loop: true, energy: 0.68, tags: ['handsonhead', 'shock', 'backspin', 'fakeout'], sex: 'any',
    fn: (p, r, root) => {
      const sway = Math.sin(p * TAU);
      root[1] = 1.0 - 0.04;
      setB(r, B.spine1, -0.12, sway * 0.12);
      setB(r, B.head, -0.16, sway * 0.15);
      // Classic "ohhh no way!" hands gripping both sides of head
      setB(r, B.armL, -2.05, 0, 0.72); setB(r, B.foreL, -1.85);
      setB(r, B.armR, -2.05, 0, -0.72); setB(r, B.foreR, -1.85);
    },
  },
  {
    name: 'point', frames: 24, beats: 2, loop: true, energy: 0.68, tags: ['point', 'pointing', 'laugh'], sex: 'any',
    fn: (p, r, root) => {
      const bounce = Math.cos(p * TAU * 2) * 0.5 + 0.5;
      kneeBend(r, root, 0.10 * bounce);
      setB(r, B.spine1, -0.06, -0.14);
      setB(r, B.head, -0.12 + 0.08 * bounce);
      // Pointing right arm forward & up at the DJ while grinning/bouncing
      setB(r, B.armR, -1.75 - 0.15 * (1 - bounce), 0.10, -0.08);
      setB(r, B.foreR, -0.12);
      setB(r, B.armL, -0.55, 0, 0.25); setB(r, B.foreL, -1.05);
    },
  },
  {
    name: 'leanBarrier', frames: 24, beats: 2, loop: true, energy: 0.48, tags: ['leanbarrier', 'barrier', 'rail'], sex: 'any',
    fn: (p, r, root) => {
      const beatCos = Math.cos(p * TAU * 2);
      const down = beatCos * 0.5 + 0.5;
      kneeBend(r, root, 0.10 * down);
      root[2] = 0.06;
      setB(r, B.spine, 0.16 + 0.06 * down);
      setB(r, B.spine1, 0.10);
      setB(r, B.head, -0.22 + 0.14 * beatCos);
      // Forearms resting forward over the barrier rail!
      setB(r, B.armL, -0.92, -0.15, 0.14); setB(r, B.foreL, -0.75);
      setB(r, B.armR, -0.92, 0.15, -0.14); setB(r, B.foreR, -0.75);
    },
  },
  {
    name: 'hug', frames: 32, beats: 4, loop: true, energy: 0.30, tags: ['hug', 'embrace'], sex: 'any',
    fn: (p, r, root) => {
      const sway = Math.sin(p * TAU);
      kneeBend(r, root, 0.06 * (Math.cos(p * TAU * 2) * 0.5 + 0.5), sway * 0.07);
      setB(r, B.spine1, 0.04, 0.12, -sway * 0.12);
      setB(r, B.head, -0.04, 0.15, 0.14);
      // One arm draped around friend's shoulder, other swaying up
      setB(r, B.armL, -1.05, 0, 1.08); setB(r, B.foreL, -0.55);
      setB(r, B.armR, -1.45 - sway * 0.2, 0, -0.25); setB(r, B.foreR, -0.65);
    },
  },
  {
    name: 'shoulderRide', frames: 24, beats: 2, loop: true, energy: 0.94, tags: ['shoulderride', 'shoulders'], sex: 'any',
    fn: (p, r, root) => {
      const beatCos = Math.cos(p * TAU * 2);
      const up = 0.5 - 0.5 * beatCos;
      const sway = Math.sin(p * TAU);
      // Seated on carrier's shoulders: hips lowered to mount point, thighs forward & apart, calves down!
      root[1] = 0.22 + up * 0.04;
      setB(r, B.thighL, -1.35, 0.28, 0.25); setB(r, B.calfL, 1.32); setB(r, B.footL, 0.18);
      setB(r, B.thighR, -1.35, -0.28, -0.25); setB(r, B.calfR, 1.32); setB(r, B.footR, 0.18);
      setB(r, B.spine1, -0.05, sway * 0.14, -sway * 0.10);
      setB(r, B.head, -0.10 + 0.08 * beatCos);
      // Arms wide and triumphant high above the whole crowd!
      setB(r, B.armL, -2.5 - 0.25 * up, 0, 0.52 + sway * 0.22); setB(r, B.foreL, -0.18);
      setB(r, B.armR, -2.5 - 0.25 * up, 0, -0.52 + sway * 0.22); setB(r, B.foreR, -0.18);
    },
  },
  {
    name: 'reachUp', frames: 24, beats: 2, loop: true, energy: 0.80, tags: ['reachup', 'reach', 'confetti', 'co2'], sex: 'any',
    fn: (p, r, root) => {
      const alt = Math.sin(p * TAU);
      root[1] = 1.0 + 0.05;
      setB(r, B.spine1, -0.14);
      setB(r, B.head, -0.45); // looking straight up into CO2 / confetti!
      setB(r, B.armL, -2.85 + alt * 0.18, 0, 0.22); setB(r, B.foreL, -0.12);
      setB(r, B.armR, -2.85 - alt * 0.18, 0, -0.22); setB(r, B.foreR, -0.12);
    },
  },
  {
    name: 'stutterHop', frames: 16, beats: 1, loop: true, energy: 0.84, tags: ['stutterhop', 'hop', 'roll'], sex: 'any',
    fn: (p, r, root) => {
      const air = Math.sin(p * Math.PI);
      const squat = (1 - air) * (1 - air);
      root[1] = 1.0 - squat * 0.12 + air * 0.14;
      setB(r, B.thighL, -squat * 0.35); setB(r, B.calfL, squat * 0.70);
      setB(r, B.thighR, -squat * 0.35); setB(r, B.calfR, squat * 0.70);
      setB(r, B.armL, -1.75 - 0.35 * air, 0, 0.28); setB(r, B.foreL, -0.85);
      setB(r, B.armR, -1.75 - 0.35 * air, 0, -0.28); setB(r, B.foreR, -0.85);
    },
  },
  {
    name: 'float', frames: 32, beats: 4, loop: true, energy: 0.42, tags: ['float', 'basscut', 'light'], sex: 'any',
    fn: (p, r, root) => {
      const drift = Math.sin(p * TAU);
      root[0] = drift * 0.04;
      root[1] = 1.03 + Math.cos(p * TAU * 2) * 0.025;
      setB(r, B.spine1, -0.06, drift * 0.08, -drift * 0.08);
      setB(r, B.head, -0.16);
      // Arms floating weightlessly outward waiting for the bass to drop back in
      setB(r, B.armL, -1.42 + drift * 0.18, 0, 0.65); setB(r, B.foreL, -0.45);
      setB(r, B.armR, -1.42 - drift * 0.18, 0, -0.65); setB(r, B.foreR, -0.45);
    },
  },
  {
    name: 'tired', frames: 32, beats: 4, loop: true, energy: 0.12, tags: ['tired', 'rest'], sex: 'any',
    fn: (p, r, root) => {
      const breath = Math.sin(p * TAU);
      kneeBend(r, root, 0.10);
      setB(r, B.spine, 0.16 + breath * 0.03);
      setB(r, B.spine1, 0.12);
      setB(r, B.head, 0.10 + Math.cos(p * TAU * 2) * 0.06);
      // Hands resting on hips/knees catching breath
      setB(r, B.armL, -0.22, 0, 0.38); setB(r, B.foreL, -1.15);
      setB(r, B.armR, -0.22, 0, -0.38); setB(r, B.foreR, -1.15);
    },
  },
];

function buildClipsBin(): { clips: CrowdClip[]; data: Float32Array; totalFrames: number } {
  let totalFrames = 0;
  for (const def of CLIP_DEFS) totalFrames += def.frames;

  const data = new Float32Array(totalFrames * CROWD_ROW_FLOATS);
  const clips: CrowdClip[] = [];
  const rot = new Float32Array(CROWD_BONE_COUNT * 3);
  const root: [number, number, number] = [0, 1, 0];

  let cursor = 0;
  for (const def of CLIP_DEFS) {
    clips.push({
      name: def.name,
      firstFrame: cursor,
      frames: def.frames,
      beats: def.beats,
      loop: def.loop,
      energy: def.energy,
      tags: def.tags,
      sex: def.sex,
    });
    for (let f = 0; f < def.frames; f++) {
      rot.fill(0);
      root[0] = 0; root[1] = 1; root[2] = 0;
      const phase = def.loop ? f / def.frames : def.frames > 1 ? f / (def.frames - 1) : 0;
      def.fn(phase, rot, root);

      const rowBase = (cursor + f) * CROWD_ROW_FLOATS;
      for (let b = 0; b < CROWD_BONE_COUNT; b++) {
        eulerYXZ(rot[b * 3], rot[b * 3 + 1], rot[b * 3 + 2], data, rowBase + b * 4);
      }
      const rootBase = rowBase + CROWD_BONE_COUNT * 4;
      data[rootBase + 0] = root[0];
      data[rootBase + 1] = root[1];
      data[rootBase + 2] = root[2];
      data[rootBase + 3] = 0;
    }
    cursor += def.frames;
  }

  return { clips, data, totalFrames };
}

// ───────────────────────────── Pack Stand-in Package ─────────────────────────────

export function buildStandinCrowd(): LoadedCrowdData {
  const allVerts: RawVert[] = [];
  const allIndices: number[] = [];
  const avatars: CrowdAvatar[] = [];
  const colorMaps: THREE.Texture[] = [];
  const detailMaps: THREE.Texture[] = [];

  for (let a = 0; a < ARCHETYPES.length; a++) {
    const spec = ARCHETYPES[a];
    const rig = buildRig(spec);
    const lods: CrowdLod[] = [];

    for (let lod = 0; lod < 4; lod++) {
      const mb = buildAvatarLod(spec, rig, lod);
      const baseVert = allVerts.length;
      const firstIndex = allIndices.length;
      for (let i = 0; i < mb.verts.length; i++) allVerts.push(mb.verts[i]);
      for (let i = 0; i < mb.indices.length; i++) allIndices.push(baseVert + mb.indices[i]);
      lods.push({ firstIndex, indexCount: mb.indices.length });
    }

    const { colorMap, detailMap } = createAtlasTextures(spec, 1001 + a * 37);
    colorMaps.push(colorMap);
    detailMaps.push(detailMap);

    avatars.push({
      id: spec.id,
      sex: spec.sex,
      height: spec.height,
      hipHeight: rig.hipHeight,
      offsets: rig.offsets,
      inverseBind: rig.inverseBind,
      lods,
      colorMap: `standin-color-${a}`,
      detailMap: `standin-detail-${a}`,
    });
  }

  // Pack mesh.bin in the EXACT 28-byte stride + u32 index layout
  const vertexCount = allVerts.length;
  const indexCount = allIndices.length;
  const indexOffsetBytes = vertexCount * CROWD_VERTEX_STRIDE;
  const meshBuffer = new ArrayBuffer(indexOffsetBytes + indexCount * 4);
  const dv = new DataView(meshBuffer);

  for (let i = 0; i < vertexCount; i++) {
    const v = allVerts[i];
    const off = i * CROWD_VERTEX_STRIDE;
    dv.setFloat32(off + 0, v.x, true);
    dv.setFloat32(off + 4, v.y, true);
    dv.setFloat32(off + 8, v.z, true);

    const nl = Math.hypot(v.nx, v.ny, v.nz) || 1;
    dv.setInt8(off + 12, clamp(Math.round((v.nx / nl) * 127), -127, 127));
    dv.setInt8(off + 13, clamp(Math.round((v.ny / nl) * 127), -127, 127));
    dv.setInt8(off + 14, clamp(Math.round((v.nz / nl) * 127), -127, 127));
    dv.setInt8(off + 15, clamp(Math.round(v.ao * 127), 0, 127));

    dv.setUint16(off + 16, clamp(Math.round(clamp01(v.u) * 65535), 0, 65535), true);
    dv.setUint16(off + 18, clamp(Math.round(clamp01(v.v) * 65535), 0, 65535), true);

    dv.setUint8(off + 20, v.j0);
    dv.setUint8(off + 21, v.j1);
    dv.setUint8(off + 22, v.j2);
    dv.setUint8(off + 23, v.j3);

    const wSum = v.w0 + v.w1 + v.w2 + v.w3 || 1;
    let b0 = Math.round((v.w0 / wSum) * 255);
    let b1 = Math.round((v.w1 / wSum) * 255);
    let b2 = Math.round((v.w2 / wSum) * 255);
    let b3 = Math.max(0, 255 - b0 - b1 - b2);
    if (b0 + b1 + b2 > 255) {
      b0 = Math.max(0, 255 - b1 - b2);
      b3 = 0;
    }
    dv.setUint8(off + 24, b0);
    dv.setUint8(off + 25, b1);
    dv.setUint8(off + 26, b2);
    dv.setUint8(off + 27, b3);
  }

  const idxView = new Uint32Array(meshBuffer, indexOffsetBytes, indexCount);
  for (let i = 0; i < indexCount; i++) idxView[i] = allIndices[i];

  const { clips, data: clipsData, totalFrames } = buildClipsBin();

  const manifest: CrowdManifest = {
    version: 1,
    bones: [...CROWD_BONES],
    parents: [...CROWD_PARENTS],
    fps: 30,
    mesh: { file: 'mesh.bin', vertexCount, indexOffsetBytes, indexCount },
    clipFile: 'clips.bin',
    totalFrames,
    avatars,
    clips,
    credits: ['Procedural stand-in crowd generated in-memory'],
  };

  return { manifest, meshBuffer, clipsData, colorMaps, detailMaps, isStandin: true };
}
