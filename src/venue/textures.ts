/**
 * Procedural PBR textures for the Droproom warehouse venue.
 * Generates albedo, height->Sobel normal, and roughness maps once at init time,
 * plus crisp emissive signage & console textures.
 */
import * as THREE from 'three';

export interface PbrSet {
  map: THREE.DataTexture;
  normalMap: THREE.DataTexture;
  roughnessMap: THREE.DataTexture;
}

export interface VenueTextures {
  brick: PbrSet;
  concrete: PbrSet;
  floor: PbrSet;
  steel: PbrSet;
  corrugated: PbrSet;
  grille: PbrSet;
  exitSign: THREE.CanvasTexture;
  fohScreen: THREE.CanvasTexture;
  hazardRamp: THREE.CanvasTexture;
  dispose(): void;
}

// Fast deterministic integer hash -> 0..1
function hash2(x: number, y: number, seed: number): number {
  let n = Math.imul(x, 374761393) + Math.imul(y, 668265263) + Math.imul(seed, 1442695041);
  n = Math.imul(n ^ (n >>> 13), 1274126177);
  return ((n ^ (n >>> 16)) >>> 0) / 4294967295;
}

/** Tileable value noise on a period P grid. */
function tileNoise(u: number, v: number, period: number, seed: number): number {
  const x = u * period, y = v * period;
  const x0 = Math.floor(x), y0 = Math.floor(y);
  const fx = x - x0, fy = y - y0;
  const sx = fx * fx * (3 - 2 * fx), sy = fy * fy * (3 - 2 * fy);
  const ix0 = ((x0 % period) + period) % period;
  const ix1 = (ix0 + 1) % period;
  const iy0 = ((y0 % period) + period) % period;
  const iy1 = (iy0 + 1) % period;
  const a = hash2(ix0, iy0, seed), b = hash2(ix1, iy0, seed);
  const c = hash2(ix0, iy1, seed), d = hash2(ix1, iy1, seed);
  return (a + (b - a) * sx) * (1 - sy) + (c + (d - c) * sx) * sy;
}

function tileFbm(u: number, v: number, basePeriod: number, octaves: number, seed: number): number {
  let sum = 0, amp = 0.5, norm = 0, p = basePeriod;
  for (let i = 0; i < octaves; i++) {
    sum += tileNoise(u, v, p, seed + i * 31) * amp;
    norm += amp;
    amp *= 0.5;
    p *= 2;
  }
  return sum / norm;
}

function makeDataTex(data: Uint8Array, size: number, srgb: boolean, anisotropy: number): THREE.DataTexture {
  const tex = new THREE.DataTexture(data, size, size, THREE.RGBAFormat);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.generateMipmaps = true;
  tex.anisotropy = anisotropy;
  tex.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  tex.needsUpdate = true;
  return tex;
}

/** Convert a tileable scalar heightfield (0..1) into a tangent-space Sobel normal DataTexture. */
function heightToNormal(height: Float32Array, size: number, strength: number, anisotropy: number): THREE.DataTexture {
  const out = new Uint8Array(size * size * 4);
  const mask = size - 1;
  for (let y = 0; y < size; y++) {
    const ym = (y - 1) & mask, yp = (y + 1) & mask;
    for (let x = 0; x < size; x++) {
      const xm = (x - 1) & mask, xp = (x + 1) & mask;
      const tl = height[ym * size + xm], tc = height[ym * size + x], tr = height[ym * size + xp];
      const ml = height[y * size + xm], mr = height[y * size + xp];
      const bl = height[yp * size + xm], bc = height[yp * size + x], br = height[yp * size + xp];
      const dx = (tr + 2 * mr + br - (tl + 2 * ml + bl)) * strength;
      const dy = (bl + 2 * bc + br - (tl + 2 * tc + tr)) * strength;
      let nx = -dx, ny = dy, nz = 1;
      const inv = 1 / Math.hypot(nx, ny, nz);
      nx *= inv; ny *= inv; nz *= inv;
      const o = (y * size + x) * 4;
      out[o] = Math.round((nx * 0.5 + 0.5) * 255);
      out[o + 1] = Math.round((ny * 0.5 + 0.5) * 255);
      out[o + 2] = Math.round((nz * 0.5 + 0.5) * 255);
      out[o + 3] = 255;
    }
  }
  return makeDataTex(out, size, false, anisotropy);
}

function clamp255(v: number): number {
  return v <= 0 ? 0 : v >= 255 ? 255 : Math.round(v);
}

/** 1. Weathered industrial dark warehouse brick (running bond, mortar depth, soot & damp streaks). */
function genBrick(size: number, aniso: number): PbrSet {
  const albedo = new Uint8Array(size * size * 4);
  const rough = new Uint8Array(size * size * 4);
  const height = new Float32Array(size * size);
  const rows = 16, cols = 8;

  for (let y = 0; y < size; y++) {
    const v = y / size;
    const rowF = v * rows;
    const row = Math.floor(rowF);
    const fy = rowF - row;
    const offset = (row & 1) * 0.5;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const colF = u * cols + offset;
      const col = Math.floor(colF) % cols;
      const fx = colF - Math.floor(colF);

      const nFine = tileFbm(u, v, 16, 3, 11);
      const nMacro = tileFbm(u, v, 4, 2, 29);
      const streak = tileNoise(u, v * 0.25, 16, 73);

      // Slight irregular mortar groove
      const mW = 0.055 + (nFine - 0.5) * 0.015;
      const mH = 0.11 + (nFine - 0.5) * 0.025;
      const edgeX = Math.min(fx, 1 - fx) / mW;
      const edgeY = Math.min(fy, 1 - fy) / mH;
      const brickMask = Math.min(1, Math.max(0, Math.min(edgeX, edgeY) * 1.4 - 0.18));

      const bid = hash2(col, row, 101);
      const bid2 = hash2(col, row, 211);
      const spall = nFine < 0.28 && bid > 0.65 ? (0.28 - nFine) * 1.5 : 0;

      // Dark weathered warehouse brick: muted charcoal-rust, burnt umber, soot stains
      const baseR = 54 + bid * 34 + (bid2 - 0.5) * 18;
      const baseG = 34 + bid * 18 + (bid2 - 0.5) * 10;
      const baseB = 30 + bid * 13 + (bid2 - 0.5) * 10;

      const grime = 0.65 + 0.35 * nMacro - 0.22 * Math.max(0, streak - 0.55);
      const mCol = 32 + nFine * 18;
      const r = (mCol * (1 - brickMask) + baseR * brickMask) * grime * (1 - spall * 0.35);
      const g = (mCol * (1 - brickMask) + baseG * brickMask) * grime * (1 - spall * 0.35);
      const b = (mCol * 1.04 * (1 - brickMask) + baseB * brickMask) * grime * (1 - spall * 0.35);

      const idx = y * size + x;
      height[idx] = Math.max(0, brickMask * (0.72 + 0.28 * nFine - spall * 0.5) + (1 - brickMask) * 0.15 * nFine);
      const rgh = (1 - brickMask) * 0.94 + brickMask * (0.58 + 0.26 * nFine - 0.16 * Math.max(0, streak - 0.5));
      const rv = clamp255(rgh * 255);
      const o = idx * 4;
      albedo[o] = clamp255(r); albedo[o + 1] = clamp255(g); albedo[o + 2] = clamp255(b); albedo[o + 3] = 255;
      rough[o] = rv; rough[o + 1] = rv; rough[o + 2] = rv; rough[o + 3] = 255;
    }
  }
  return {
    map: makeDataTex(albedo, size, true, aniso),
    normalMap: heightToNormal(height, size, 2.4, aniso),
    roughnessMap: makeDataTex(rough, size, false, aniso),
  };
}

/** 2. Board-marked architectural concrete (horizontal planks, woodgrain, tie-rod holes, damp stains). */
function genConcrete(size: number, aniso: number): PbrSet {
  const albedo = new Uint8Array(size * size * 4);
  const rough = new Uint8Array(size * size * 4);
  const height = new Float32Array(size * size);
  const planks = 8;

  for (let y = 0; y < size; y++) {
    const v = y / size;
    const pF = v * planks;
    const pIdx = Math.floor(pF);
    const pFrac = pF - pIdx;
    const plankTone = hash2(pIdx, 3, 401);
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const grain = tileFbm(u * 0.5, v * 4, 8, 2, 55);
      const pores = tileFbm(u, v, 16, 3, 88);
      const stain = tileFbm(u, v, 4, 2, 131);

      // Seam between formwork planks
      const seam = Math.min(pFrac, 1 - pFrac) < 0.03 ? 0.0 : 1.0;
      // Tie-rod cone holes (2x2 grid)
      const tx = ((u * 2) % 1) - 0.5;
      const ty = ((v * 2) % 1) - 0.5;
      const holeD = Math.hypot(tx, ty);
      const hole = holeD < 0.038 ? holeD / 0.038 : 1.0;

      const damp = Math.max(0, stain - 0.58) * 1.4;
      const lum = (56 + plankTone * 14 + (grain - 0.5) * 14 + (pores - 0.5) * 12) * (0.76 + 0.24 * seam) * (0.45 + 0.55 * hole) * (1 - damp * 0.32);
      const idx = y * size + x;
      height[idx] = Math.max(0, (0.55 + (grain - 0.5) * 0.22 + (pores - 0.5) * 0.2) * (0.65 + 0.35 * seam) * (0.2 + 0.8 * hole));

      const rgh = Math.min(0.95, Math.max(0.28, 0.72 + (pores - 0.5) * 0.22 - damp * 0.32));
      const rv = clamp255(rgh * 255);
      const o = idx * 4;
      albedo[o] = clamp255(lum * 1.01);
      albedo[o + 1] = clamp255(lum * 1.00);
      albedo[o + 2] = clamp255(lum * 1.04);
      albedo[o + 3] = 255;
      rough[o] = rv; rough[o + 1] = rv; rough[o + 2] = rv; rough[o + 3] = 255;
    }
  }
  return {
    map: makeDataTex(albedo, size, true, aniso),
    normalMap: heightToNormal(height, size, 1.8, aniso),
    roughnessMap: makeDataTex(rough, size, false, aniso),
  };
}

/** 3. Worn glossy club concrete floor: expansion joints, scuffed polish, wet drink-spill sheen patches. */
function genFloor(size: number, aniso: number): PbrSet {
  const albedo = new Uint8Array(size * size * 4);
  const rough = new Uint8Array(size * size * 4);
  const height = new Float32Array(size * size);

  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const macro = tileFbm(u, v, 4, 3, 307);
      const wetPatch = tileFbm(u, v, 3, 2, 509);
      const scuff = tileFbm(u, v, 16, 2, 613);
      const grit = tileNoise(u, v, 64, 719);

      // Concrete slab expansion joints (subtle hairline saw-cuts, not deep trenches)
      const jx = Math.min((u * 2) % 1, 1 - ((u * 2) % 1));
      const jy = Math.min((v * 2) % 1, 1 - ((v * 2) % 1));
      const joint = Math.min(jx, jy) < 0.0045 ? 0.35 : 1.0;

      // Wet / polished glossy pools on the dancefloor so lights & beams reflect dramatically
      const wet = Math.min(1, Math.max(0, (wetPatch - 0.52) * 3.4));
      const baseLum = (34 + macro * 20 + (scuff - 0.5) * 12 + (grit - 0.5) * 8) * (0.78 + 0.22 * joint);
      const wetDark = 1 - wet * 0.24;

      const idx = y * size + x;
      // Keep poured concrete floor flat & smooth in heightfield (fine micro-grain only, no plastic waves!)
      height[idx] = (0.55 + (scuff - 0.5) * 0.06 + (grit - 0.5) * 0.09) * (0.65 + 0.35 * joint);

      // Glossy sheen in wet/polished areas (0.18..0.30), satin-matte elsewhere (0.48..0.74)
      const rgh = (0.58 + (scuff - 0.5) * 0.20 + (1 - joint) * 0.22) * (1 - wet * 0.64);
      const rv = clamp255(Math.max(0.14, Math.min(0.92, rgh)) * 255);
      const o = idx * 4;
      albedo[o] = clamp255(baseLum * wetDark * 0.98);
      albedo[o + 1] = clamp255(baseLum * wetDark * 1.00);
      albedo[o + 2] = clamp255(baseLum * wetDark * 1.06);
      albedo[o + 3] = 255;
      rough[o] = rv; rough[o + 1] = rv; rough[o + 2] = rv; rough[o + 3] = 255;
    }
  }
  return {
    map: makeDataTex(albedo, size, true, aniso),
    normalMap: heightToNormal(height, size, 0.75, aniso),
    roughnessMap: makeDataTex(rough, size, false, aniso),
  };
}

/** 4. Dark painted structural steel with subtle brushed wear, patina, and rivet rows. */
function genSteel(size: number, aniso: number): PbrSet {
  const albedo = new Uint8Array(size * size * 4);
  const rough = new Uint8Array(size * size * 4);
  const height = new Float32Array(size * size);

  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const brush = tileFbm(u * 0.5, v * 3, 8, 3, 811);
      const patina = tileFbm(u, v, 6, 3, 919);

      // Rivet heads along two vertical lines near u = 0.14 and u = 0.86
      const ry = ((v * 8) % 1) - 0.5;
      const rx1 = u - 0.14, rx2 = u - 0.86;
      const d1 = Math.hypot(rx1, ry * 0.125);
      const d2 = Math.hypot(rx2, ry * 0.125);
      const dMin = Math.min(d1, d2);
      const rivet = dMin < 0.022 ? Math.sqrt(Math.max(0, 1 - (dMin / 0.022) ** 2)) : 0;

      const rust = Math.max(0, patina - 0.68) * 1.8;
      const lum = 46 + brush * 14 + rivet * 14;
      const idx = y * size + x;
      height[idx] = 0.50 + (brush - 0.5) * 0.04 + rivet * 0.22;
      const rgh = Math.min(0.86, Math.max(0.30, 0.44 + (patina - 0.5) * 0.22 + rust * 0.30 - rivet * 0.06));
      const rv = clamp255(rgh * 255);
      const o = idx * 4;
      albedo[o] = clamp255(lum * (1 + rust * 0.35));
      albedo[o + 1] = clamp255(lum * (1 + rust * 0.05));
      albedo[o + 2] = clamp255(lum * (1.06 - rust * 0.25));
      albedo[o + 3] = 255;
      rough[o] = rv; rough[o + 1] = rv; rough[o + 2] = rv; rough[o + 3] = 255;
    }
  }
  return {
    map: makeDataTex(albedo, size, true, aniso),
    normalMap: heightToNormal(height, size, 0.95, aniso),
    roughnessMap: makeDataTex(rough, size, false, aniso),
  };
}

/** 5. Corrugated industrial metal (dark acoustic roof decking & ductwork, low aliasing). */
function genCorrugated(size: number, aniso: number): PbrSet {
  const albedo = new Uint8Array(size * size * 4);
  const rough = new Uint8Array(size * size * 4);
  const height = new Float32Array(size * size);

  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      // Broader industrial trapezoid ribs (6 per tile instead of 12) so roof never shimmers or moires
      const wave = 0.5 + 0.5 * Math.sin(u * Math.PI * 2 * 6);
      const n = tileFbm(u, v, 8, 3, 1021);
      const lum = 22 + wave * 11 + (n - 0.5) * 8;
      const idx = y * size + x;
      height[idx] = 0.32 + wave * 0.38 + (n - 0.5) * 0.05;
      const rv = clamp255((0.68 + (1 - wave) * 0.14 + (n - 0.5) * 0.12) * 255);
      const o = idx * 4;
      albedo[o] = clamp255(lum * 0.98);
      albedo[o + 1] = clamp255(lum * 1.0);
      albedo[o + 2] = clamp255(lum * 1.05);
      albedo[o + 3] = 255;
      rough[o] = rv; rough[o + 1] = rv; rough[o + 2] = rv; rough[o + 3] = 255;
    }
  }
  return {
    map: makeDataTex(albedo, size, true, aniso),
    normalMap: heightToNormal(height, size, 1.05, aniso),
    roughnessMap: makeDataTex(rough, size, false, aniso),
  };
}

/** 6. Perforated acoustic speaker grille mesh. */
function genGrille(size: number, aniso: number): PbrSet {
  const albedo = new Uint8Array(size * size * 4);
  const rough = new Uint8Array(size * size * 4);
  const height = new Float32Array(size * size);
  const cells = 24;

  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const gy = v * cells;
      const row = Math.floor(gy);
      const gx = u * cells + (row & 1) * 0.5;
      const dx = (gx - Math.floor(gx)) - 0.5;
      const dy = (gy - row) - 0.5;
      const d = Math.hypot(dx, dy);
      const hole = d < 0.33 ? 0 : 1;
      const lum = hole ? 48 : 8;
      const idx = y * size + x;
      height[idx] = hole ? 0.85 : 0.1;
      const rv = clamp255((hole ? 0.42 : 0.92) * 255);
      const o = idx * 4;
      albedo[o] = lum; albedo[o + 1] = lum; albedo[o + 2] = lum + 2; albedo[o + 3] = 255;
      rough[o] = rv; rough[o + 1] = rv; rough[o + 2] = rv; rough[o + 3] = 255;
    }
  }
  return {
    map: makeDataTex(albedo, size, true, aniso),
    normalMap: heightToNormal(height, size, 1.8, aniso),
    roughnessMap: makeDataTex(rough, size, false, aniso),
  };
}

function makeExitSignTexture(): THREE.CanvasTexture {
  const c = document.createElement('canvas');
  c.width = 256; c.height = 128;
  const g = c.getContext('2d')!;
  g.fillStyle = '#041d0f';
  g.fillRect(0, 0, 256, 128);
  g.strokeStyle = '#3cff88';
  g.lineWidth = 6;
  g.strokeRect(8, 8, 240, 112);

  // Running person pictogram
  g.fillStyle = '#d4ffe6';
  g.beginPath(); g.arc(62, 38, 10, 0, Math.PI * 2); g.fill();
  g.strokeStyle = '#d4ffe6'; g.lineWidth = 8; g.lineCap = 'round';
  g.beginPath();
  g.moveTo(60, 50); g.lineTo(54, 76); g.lineTo(38, 96);
  g.moveTo(54, 76); g.lineTo(74, 92);
  g.moveTo(40, 62); g.lineTo(60, 54); g.lineTo(80, 66);
  g.stroke();

  g.fillStyle = '#e8fff2';
  g.font = 'bold 54px sans-serif';
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  g.fillText('EXIT', 166, 67);

  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

function makeFohScreenTexture(): THREE.CanvasTexture {
  const c = document.createElement('canvas');
  c.width = 512; c.height = 256;
  const g = c.getContext('2d')!;
  g.fillStyle = '#070b14';
  g.fillRect(0, 0, 512, 256);

  // Top telemetry bar
  g.fillStyle = '#122238';
  g.fillRect(0, 0, 512, 28);
  g.fillStyle = '#38d8ff';
  g.font = 'bold 14px monospace';
  g.fillText('DMX UNIVERSE 1-4   |   BPM 128.0   |   LIVE SHOW', 14, 19);

  // Fixture cue pads grid
  const colors = ['#00e0ff', '#ff2a7c', '#6a38ff', '#ff9b20', '#18ff92'];
  for (let r = 0; r < 4; r++) {
    for (let col = 0; col < 8; col++) {
      const active = ((r * 7 + col * 3) % 5) === 0;
      g.fillStyle = active ? colors[(r + col) % colors.length] : '#142033';
      g.fillRect(14 + col * 36, 40 + r * 30, 30, 22);
      g.strokeStyle = '#2a4566';
      g.strokeRect(14 + col * 36, 40 + r * 30, 30, 22);
    }
  }

  // Right-side EQ / audio fader meters
  for (let i = 0; i < 12; i++) {
    const h = 35 + ((i * 37) % 110);
    const x = 318 + i * 15;
    g.fillStyle = '#101a2a';
    g.fillRect(x, 42, 10, 128);
    const grad = g.createLinearGradient(0, 170, 0, 42);
    grad.addColorStop(0, '#10e87a');
    grad.addColorStop(0.65, '#ffe030');
    grad.addColorStop(1, '#ff2a55');
    g.fillStyle = grad;
    g.fillRect(x, 170 - h, 10, h);
  }

  // Bottom waveform
  g.strokeStyle = '#36d6ff';
  g.lineWidth = 2;
  g.beginPath();
  for (let x = 14; x < 498; x += 4) {
    const y = 216 + Math.sin(x * 0.08) * 18 * Math.sin(x * 0.023);
    if (x === 14) g.moveTo(x, y); else g.lineTo(x, y);
  }
  g.stroke();

  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

function makeHazardRampTexture(): THREE.CanvasTexture {
  const c = document.createElement('canvas');
  c.width = 256; c.height = 256;
  const g = c.getContext('2d')!;
  g.fillStyle = '#18181b';
  g.fillRect(0, 0, 256, 256);
  // Center yellow textured lid with diagonal black traction ribs
  g.fillStyle = '#b98916';
  g.fillRect(48, 0, 160, 256);
  g.fillStyle = '#1b1a18';
  for (let y = -256; y < 512; y += 32) {
    g.beginPath();
    g.moveTo(48, y); g.lineTo(208, y + 64);
    g.lineTo(208, y + 78); g.lineTo(48, y + 14);
    g.closePath(); g.fill();
  }
  const tex = new THREE.CanvasTexture(c);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

export function createVenueTextures(renderer: THREE.WebGLRenderer): VenueTextures {
  const aniso = Math.min(8, renderer.capabilities.getMaxAnisotropy());
  const brick = genBrick(512, aniso);
  const concrete = genConcrete(256, aniso);
  const floor = genFloor(512, aniso);
  const steel = genSteel(256, aniso);
  const corrugated = genCorrugated(256, aniso);
  const grille = genGrille(256, aniso);
  const exitSign = makeExitSignTexture();
  const fohScreen = makeFohScreenTexture();
  const hazardRamp = makeHazardRampTexture();

  return {
    brick, concrete, floor, steel, corrugated, grille, exitSign, fohScreen, hazardRamp,
    dispose() {
      for (const s of [brick, concrete, floor, steel, corrugated, grille]) {
        s.map.dispose(); s.normalMap.dispose(); s.roughnessMap.dispose();
      }
      exitSign.dispose(); fohScreen.dispose(); hazardRamp.dispose();
    },
  };
}
