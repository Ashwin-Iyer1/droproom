/**
 * Exact 3D Pioneer DDJ-FLX4 replica with real bevels, dimpled jog wheels, grooved platters,
 * instanced knobs and faders, HDR emissive LEDs, panel spill glow, and rear/front plugged cables.
 *
 * Total draw calls: ~12 (merged static meshes + instanced knobs, faders, LEDs, and spill decals).
 */
import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import type { ShowState, StageContext } from '../core/types';
import { DECK1_LAYOUT, FLX4, MIXER_LAYOUT, MM, REAR_PORTS, deckPosMM } from './flx4-layout';
import { createFlx4Textures, type Flx4TextureSet } from './flx4-textures';
import { patchBoothMaterial, type BoothLocalLightUniforms } from './lighting-ext';

/** Smoothed controller inputs driven every frame (<60 ms lag from 20 Hz bridge updates). */
export interface SmoothedController {
  jogAngle: [number, number];
  jogTouched: [number, number];
  tempo: [number, number]; // -1..1
  trim: [number, number];
  hi: [number, number];
  mid: [number, number];
  low: [number, number];
  filter: [number, number];
  fader: [number, number];
  audible: [number, number];
  pads: [Float32Array, Float32Array];
  crossfader: number;
  fxDepth: number;
  fxOn: number;
}

export interface Flx4Instance {
  group: THREE.Group;
  update(smooth: SmoothedController, show: ShowState): void;
  dispose(): void;
}

/** Ensures geometry is non-indexed and has position/normal/uv before merging. */
function prepGeo(g: THREE.BufferGeometry): THREE.BufferGeometry {
  const out = g.index ? g.toNonIndexed() : g.clone();
  if (!out.getAttribute('normal')) out.computeVertexNormals();
  if (!out.getAttribute('uv')) {
    const count = out.getAttribute('position').count;
    out.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(count * 2), 2));
  }
  // Delete extra attributes if any so mergeGeometries succeeds cleanly
  for (const key of Object.keys(out.attributes)) {
    if (key !== 'position' && key !== 'normal' && key !== 'uv' && key !== 'color') {
      out.deleteAttribute(key);
    }
  }
  return out;
}

function addColorAttr(g: THREE.BufferGeometry, r: number, gCol: number, b: number): THREE.BufferGeometry {
  const count = g.getAttribute('position').count;
  const arr = new Float32Array(count * 3);
  for (let i = 0; i < count; i++) {
    arr[i * 3] = r;
    arr[i * 3 + 1] = gCol;
    arr[i * 3 + 2] = b;
  }
  g.setAttribute('color', new THREE.BufferAttribute(arr, 3));
  return g;
}

function makeRoundedRectShape(w: number, h: number, r: number): THREE.Shape {
  const hw = w * 0.5;
  const hh = h * 0.5;
  const rr = Math.min(r, hw, hh);
  const s = new THREE.Shape();
  s.moveTo(-hw + rr, -hh);
  s.lineTo(hw - rr, -hh);
  s.quadraticCurveTo(hw, -hh, hw, -hh + rr);
  s.lineTo(hw, hh - rr);
  s.quadraticCurveTo(hw, hh, hw - rr, hh);
  s.lineTo(-hw + rr, hh);
  s.quadraticCurveTo(-hw, hh, -hw, hh - rr);
  s.lineTo(-hw, -hh + rr);
  s.quadraticCurveTo(-hw, -hh, -hw + rr, -hh);
  return s;
}

/** Projects planar top-down UVs in FLX4 faceplate space onto any geometry in local controller metres. */
function applyFaceplateUVs(g: THREE.BufferGeometry): THREE.BufferGeometry {
  const pos = g.getAttribute('position');
  const uv = new Float32Array(pos.count * 2);
  const wM = FLX4.width * MM;
  const dM = FLX4.depth * MM;
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i);
    const z = pos.getZ(i);
    uv[i * 2] = Math.min(1, Math.max(0, x / wM + 0.5));
    // flipY=true on CanvasTexture: canvas y=0 (rear -Z) -> v=1, canvas y=H (front +Z) -> v=0
    uv[i * 2 + 1] = Math.min(1, Math.max(0, 0.5 - z / dM));
  }
  g.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  return g;
}

/** Creates the dimpled conical outer skirt of a FLX4 jog wheel (36 crisp scalloped finger dimples). */
function buildDimpledJogRing(baseY: number): THREE.BufferGeometry {
  const radialSegs = 144; // 4 per dimple * 36 dimples
  const dimples = 36;
  const rings: Array<{ y: number; r: number; dimpleAmp: number }> = [
    { y: baseY, r: FLX4.jogOuterR * MM, dimpleAmp: 0.0 },
    { y: baseY + 3.0 * MM, r: (FLX4.jogOuterR - 0.6) * MM, dimpleAmp: 0.85 * MM },
    { y: baseY + 9.5 * MM, r: (FLX4.jogOuterR - 3.6) * MM, dimpleAmp: 1.55 * MM },
    { y: baseY + 15.2 * MM, r: (FLX4.jogOuterR - 6.8) * MM, dimpleAmp: 1.05 * MM },
    { y: baseY + 17.6 * MM, r: (FLX4.jogPlatterR + 1.0) * MM, dimpleAmp: 0.15 * MM },
    { y: baseY + 18.0 * MM, r: (FLX4.jogPlatterR - 0.2) * MM, dimpleAmp: 0.0 },
  ];

  const positions: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];

  for (let ri = 0; ri < rings.length; ri++) {
    const ring = rings[ri];
    for (let si = 0; si <= radialSegs; si++) {
      const u = si / radialSegs;
      const a = u * Math.PI * 2;
      const wave = Math.max(0, Math.cos(a * dimples));
      const r = ring.r - ring.dimpleAmp * Math.pow(wave, 1.35);
      positions.push(Math.cos(a) * r, ring.y, Math.sin(a) * r);
      uvs.push(u, ri / (rings.length - 1));
    }
  }

  const stride = radialSegs + 1;
  for (let ri = 0; ri < rings.length - 1; ri++) {
    for (let si = 0; si < radialSegs; si++) {
      const a = ri * stride + si;
      const b = a + 1;
      const c = a + stride;
      const d = c + 1;
      indices.push(a, c, b, b, c, d);
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geo.setIndex(indices);
  geo.computeVertexNormals();
  return geo;
}

/** Builds a realistic grooved rotary knob with crisp white indicator line via vertex colours. */
function buildKnobGeometry(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  // Tapered skirted rubberized base (unit radius = 1, height = 1; scaled per instance)
  const body = new THREE.CylinderGeometry(0.76, 1.0, 0.88, 24);
  body.translate(0, 0.44, 0);
  // Subtle vertical grip flutes
  const pos = body.getAttribute('position');
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i);
    const z = pos.getZ(i);
    const r = Math.hypot(x, z);
    if (r > 0.2) {
      const a = Math.atan2(z, x);
      const flute = 1.0 - 0.035 * Math.abs(Math.sin(a * 12));
      pos.setX(i, x * flute);
      pos.setZ(i, z * flute);
    }
  }
  body.computeVertexNormals();
  // Deep rich matte black rubberized knob body (linear RGB!)
  parts.push(addColorAttr(prepGeo(body), 0.024, 0.025, 0.028));

  // Beveled top cap
  const cap = new THREE.CylinderGeometry(0.68, 0.77, 0.12, 24);
  cap.translate(0, 0.94, 0);
  parts.push(addColorAttr(prepGeo(cap), 0.036, 0.038, 0.043));

  // Crisp bright white indicator stripe along top and front (-Z = 12 o'clock at rotation 0)
  const topLine = new THREE.BoxGeometry(0.14, 0.04, 0.62);
  topLine.translate(0, 1.005, -0.34);
  parts.push(addColorAttr(prepGeo(topLine), 0.96, 0.97, 0.99));

  const frontLine = new THREE.BoxGeometry(0.14, 0.72, 0.12);
  frontLine.rotateX(0.24);
  frontLine.translate(0, 0.54, -0.84);
  parts.push(addColorAttr(prepGeo(frontLine), 0.96, 0.97, 0.99));

  const merged = mergeGeometries(parts, false);
  for (const p of parts) p.dispose();
  return merged;
}

/** Builds a sculpted concave DJ fader cap with metal slide stem and crisp white centre hairline. */
function buildFaderCapGeometry(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  // Thin metallic potentiometer shaft descending into the recessed slot
  const stem = new THREE.BoxGeometry(0.16, 0.35, 0.16);
  stem.translate(0, -0.05, 0);
  parts.push(addColorAttr(prepGeo(stem), 0.38, 0.4, 0.44));

  // Main tapered lower body (deep dark charcoal linear RGB)
  const lower = new THREE.BoxGeometry(1.0, 0.65, 1.0);
  lower.translate(0, 0.35, 0);
  parts.push(addColorAttr(prepGeo(lower), 0.026, 0.028, 0.032));

  // Slightly raised front & back concave finger wings
  const wingFront = new THREE.BoxGeometry(0.96, 0.38, 0.28);
  wingFront.translate(0, 0.81, 0.34);
  parts.push(addColorAttr(prepGeo(wingFront), 0.04, 0.042, 0.048));

  const wingBack = new THREE.BoxGeometry(0.96, 0.38, 0.28);
  wingBack.translate(0, 0.81, -0.34);
  parts.push(addColorAttr(prepGeo(wingBack), 0.04, 0.042, 0.048));

  // Concave saddle center
  const saddle = new THREE.BoxGeometry(0.96, 0.18, 0.44);
  saddle.translate(0, 0.71, 0);
  parts.push(addColorAttr(prepGeo(saddle), 0.032, 0.034, 0.038));

  // Crisp white horizontal centre line across saddle
  const line = new THREE.BoxGeometry(0.98, 0.06, 0.12);
  line.translate(0, 0.81, 0);
  parts.push(addColorAttr(prepGeo(line), 0.96, 0.97, 1.0));

  const merged = mergeGeometries(parts, false);
  for (const p of parts) p.dispose();
  return merged;
}

/** Builds a 512x512 crisp icon/label atlas for raised button caps (PLAY, CUE, SYNC, pads modes, etc.). */
function createButtonLabelAtlas(anisotropy: number): THREE.CanvasTexture {
  const S = 512;
  const c = document.createElement('canvas');
  c.width = S;
  c.height = S;
  const ctx = c.getContext('2d')!;
  ctx.clearRect(0, 0, S, S);

  // 4x4 grid of 128x128 tiles (col 0..3, row 0..3 from top)
  const tile = (col: number, row: number, fn: (cx: number, cy: number) => void) => {
    ctx.save();
    fn(col * 128 + 64, row * 128 + 64);
    ctx.restore();
  };

  const txt = (str: string, cx: number, cy: number, size: number, color = '#e6eaf2') => {
    ctx.fillStyle = color;
    ctx.font = `700 ${size}px "Segoe UI", Arial, sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(str, cx, cy);
  };

  // (0,0) PLAY / PAUSE icon
  tile(0, 0, (cx, cy) => {
    ctx.fillStyle = '#e8edf5';
    ctx.beginPath();
    ctx.moveTo(cx - 34, cy - 18);
    ctx.lineTo(cx - 8, cy);
    ctx.lineTo(cx - 34, cy + 18);
    ctx.closePath();
    ctx.fill();
    // slash
    ctx.strokeStyle = '#d4dae4';
    ctx.lineWidth = 4;
    ctx.beginPath();
    ctx.moveTo(cx - 1, cy + 16);
    ctx.lineTo(cx + 8, cy - 16);
    ctx.stroke();
    // pause bars
    ctx.fillRect(cx + 15, cy - 15, 7, 30);
    ctx.fillRect(cx + 27, cy - 15, 7, 30);
  });
  // (1,0) CUE
  tile(1, 0, (cx, cy) => txt('CUE', cx, cy, 34));
  // (2,0) BEAT SYNC
  tile(2, 0, (cx, cy) => {
    txt('BEAT', cx, cy - 14, 24);
    txt('SYNC', cx, cy + 14, 24);
  });
  // (3,0) Channel CUE
  tile(3, 0, (cx, cy) => txt('CUE', cx, cy, 42));

  // Row 1: Pad modes
  tile(0, 1, (cx, cy) => txt('HOT CUE', cx, cy, 24));
  tile(1, 1, (cx, cy) => txt('PAD FX1', cx, cy, 24));
  tile(2, 1, (cx, cy) => txt('BEAT JUMP', cx, cy, 21));
  tile(3, 1, (cx, cy) => txt('SAMPLER', cx, cy, 24));

  // Row 2: Smart CFX, Smart Fader, Beat arrows, FX Select
  tile(0, 2, (cx, cy) => {
    txt('SMART', cx, cy - 14, 21);
    txt('CFX', cx, cy + 14, 23);
  });
  tile(1, 2, (cx, cy) => {
    txt('SMART', cx, cy - 14, 21);
    txt('FADER', cx, cy + 14, 21);
  });
  tile(2, 2, (cx, cy) => {
    ctx.fillStyle = '#dfe5ef';
    ctx.beginPath();
    ctx.moveTo(cx + 18, cy - 22);
    ctx.lineTo(cx - 22, cy);
    ctx.lineTo(cx + 18, cy + 22);
    ctx.closePath();
    ctx.fill();
  });
  tile(3, 2, (cx, cy) => {
    ctx.fillStyle = '#dfe5ef';
    ctx.beginPath();
    ctx.moveTo(cx - 18, cy - 22);
    ctx.lineTo(cx + 22, cy);
    ctx.lineTo(cx - 18, cy + 22);
    ctx.closePath();
    ctx.fill();
  });

  // Row 3: Down arrow (FX SELECT)
  tile(0, 3, (cx, cy) => {
    ctx.fillStyle = '#dfe5ef';
    ctx.beginPath();
    ctx.moveTo(cx - 22, cy - 14);
    ctx.lineTo(cx + 22, cy - 14);
    ctx.lineTo(cx, cy + 18);
    ctx.closePath();
    ctx.fill();
  });

  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = Math.min(8, anisotropy);
  tex.needsUpdate = true;
  return tex;
}

/** Creates a soft radial glow texture for subtle LED spill decals on the faceplate. */
function createGlowDecalTexture(): THREE.CanvasTexture {
  const S = 128;
  const c = document.createElement('canvas');
  c.width = S;
  c.height = S;
  const ctx = c.getContext('2d')!;
  const g = ctx.createRadialGradient(S / 2, S / 2, 2, S / 2, S / 2, S / 2);
  g.addColorStop(0.0, 'rgba(255,255,255,0.85)');
  g.addColorStop(0.32, 'rgba(255,255,255,0.34)');
  g.addColorStop(0.68, 'rgba(255,255,255,0.08)');
  g.addColorStop(1.0, 'rgba(255,255,255,0.0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, S, S);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  t.needsUpdate = true;
  return t;
}

/** Creates a thin square frame geometry (unit outer size 1x1, wall thickness t, height 1) for pad LED rims. */
function buildHollowSquareRim(wall = 0.085): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  const half = 0.5 - wall * 0.5;
  const hLen = 1.0;
  const vLen = 1.0 - wall * 2;
  const top = new THREE.BoxGeometry(hLen, 1, wall);
  top.translate(0, 0.5, -half);
  const bot = new THREE.BoxGeometry(hLen, 1, wall);
  bot.translate(0, 0.5, half);
  const left = new THREE.BoxGeometry(wall, 1, vLen);
  left.translate(-half, 0.5, 0);
  const right = new THREE.BoxGeometry(wall, 1, vLen);
  right.translate(half, 0.5, 0);
  parts.push(prepGeo(top), prepGeo(bot), prepGeo(left), prepGeo(right));
  const merged = mergeGeometries(parts, false);
  for (const p of parts) p.dispose();
  return merged;
}

export function createFlx4(
  ctx: StageContext,
  localUniforms: BoothLocalLightUniforms,
): Flx4Instance {
  const group = new THREE.Group();
  group.name = 'ddj-flx4';

  const anisotropy = ctx.renderer.capabilities.getMaxAnisotropy();
  const textures: Flx4TextureSet = createFlx4Textures(anisotropy);
  const btnAtlas = createButtonLabelAtlas(anisotropy);
  const glowTex = createGlowDecalTexture();

  const bodyH = FLX4.bodyH * MM;
  const mixTopY = (FLX4.bodyH + FLX4.mixerRaise) * MM;
  const deckTopY = bodyH;

  // ── 1. Main Beveled Chassis + Raised Centre Mixer Section (1 draw call) ──
  const bodyParts: THREE.BufferGeometry[] = [];
  {
    const baseShape = makeRoundedRectShape(
      (FLX4.width - 3.0) * MM,
      (FLX4.depth - 3.0) * MM,
      FLX4.cornerR * MM,
    );
    const extrude = new THREE.ExtrudeGeometry(baseShape, {
      depth: (FLX4.bodyH - 4.0) * MM,
      bevelEnabled: true,
      bevelThickness: 2.0 * MM,
      bevelSize: 1.5 * MM,
      bevelSegments: 3,
      curveSegments: 10,
    });
    // ExtrudeGeometry extrudes along +Z; rotate -PI/2 around X so shape sits in XZ and extrudes +Y
    extrude.rotateX(-Math.PI / 2);
    extrude.translate(0, 2.0 * MM, 0);
    applyFaceplateUVs(extrude);
    bodyParts.push(prepGeo(extrude));

    // Raised centre mixer deck (+2.2 mm with crisp beveled side shoulders)
    const mixShape = makeRoundedRectShape(
      (FLX4.mixerHalfW * 2 - 2.4) * MM,
      (FLX4.depth - 3.6) * MM,
      3.0 * MM,
    );
    const mixExt = new THREE.ExtrudeGeometry(mixShape, {
      depth: 0.6 * MM,
      bevelEnabled: true,
      bevelThickness: 1.4 * MM,
      bevelSize: 1.2 * MM,
      bevelSegments: 2,
      curveSegments: 6,
    });
    mixExt.rotateX(-Math.PI / 2);
    mixExt.translate(0, bodyH + 0.2 * MM, 0);
    applyFaceplateUVs(mixExt);
    bodyParts.push(prepGeo(mixExt));
  }
  const bodyGeo = mergeGeometries(bodyParts, false);
  for (const p of bodyParts) p.dispose();

  const bodyMat = patchBoothMaterial(
    ctx.lighting,
    new THREE.MeshStandardMaterial({
      map: textures.faceAlbedo,
      roughnessMap: textures.faceRoughness,
      bumpMap: textures.faceBump,
      bumpScale: 0.00045,
      roughness: 1.0,
      metalness: 0.14,
      envMapIntensity: 0.85,
    }),
    localUniforms,
    { haze: true, gain: 1.05 },
  );
  const bodyMesh = new THREE.Mesh(bodyGeo, bodyMat);
  group.add(bodyMesh);

  // ── 2. Glossy Bezels, Recessed Slots, Metallic Collars & Rear Sockets (1 draw call) ──
  const metalParts: THREE.BufferGeometry[] = [];
  const addCyl = (
    parts: THREE.BufferGeometry[],
    xMM: number,
    yM: number,
    zMM: number,
    rTopMM: number,
    rBotMM: number,
    hMM: number,
    segs: number,
    col: [number, number, number],
  ) => {
    const g = new THREE.CylinderGeometry(rTopMM * MM, rBotMM * MM, hMM * MM, segs);
    g.translate(xMM * MM, yM + (hMM * 0.5) * MM, zMM * MM);
    parts.push(addColorAttr(prepGeo(g), col[0], col[1], col[2]));
  };
  const addBox = (
    parts: THREE.BufferGeometry[],
    xMM: number,
    yM: number,
    zMM: number,
    wMM: number,
    hMM: number,
    dMM: number,
    col: [number, number, number],
  ) => {
    const g = new THREE.BoxGeometry(wMM * MM, hMM * MM, dMM * MM);
    g.translate(xMM * MM, yM + (hMM * 0.5) * MM, zMM * MM);
    parts.push(addColorAttr(prepGeo(g), col[0], col[1], col[2]));
  };

  const DARK_SLOT: [number, number, number] = [0.005, 0.005, 0.007];
  const GLOSS_BEZEL: [number, number, number] = [0.022, 0.024, 0.028];
  const SILVER_METAL: [number, number, number] = [0.58, 0.61, 0.66];
  const RED_COLLAR: [number, number, number] = [0.55, 0.04, 0.03];
  const WHITE_COLLAR: [number, number, number] = [0.68, 0.70, 0.74];

  // Four rubber feet under chassis
  for (const sx of [-212, 212]) {
    for (const sz of [-114, 114]) {
      addCyl(metalParts, sx, -2.5 * MM, sz, 9.0, 8.0, 2.5, 16, DARK_SLOT);
    }
  }

  // Deck bezels & slots
  for (const deck of [0, 1] as const) {
    const dx = deck === 0 ? 0 : FLX4.deckShiftX;
    // Jog recessed dark well rim
    const well = new THREE.TorusGeometry((FLX4.jogWellR - 1.2) * MM, 2.0 * MM, 10, 48);
    well.rotateX(Math.PI / 2);
    well.translate((DECK1_LAYOUT.jog.x + dx) * MM, deckTopY + 0.5 * MM, DECK1_LAYOUT.jog.z * MM);
    metalParts.push(addColorAttr(prepGeo(well), ...GLOSS_BEZEL));

    // Recessed glossy surrounds for PLAY, CUE, IN, OUT, SYNC
    addCyl(metalParts, DECK1_LAYOUT.play.x + dx, deckTopY, DECK1_LAYOUT.play.z, 13.0, 13.5, 1.4, 28, GLOSS_BEZEL);
    addCyl(metalParts, DECK1_LAYOUT.cue.x + dx, deckTopY, DECK1_LAYOUT.cue.z, 13.0, 13.5, 1.4, 28, GLOSS_BEZEL);
    addCyl(metalParts, DECK1_LAYOUT.loopIn.x + dx, deckTopY, DECK1_LAYOUT.loopIn.z, 7.6, 8.0, 1.3, 20, GLOSS_BEZEL);
    addCyl(metalParts, DECK1_LAYOUT.loopOut.x + dx, deckTopY, DECK1_LAYOUT.loopOut.z, 7.6, 8.0, 1.3, 20, GLOSS_BEZEL);
    addCyl(metalParts, DECK1_LAYOUT.beatSync.x + dx, deckTopY, DECK1_LAYOUT.beatSync.z, 6.8, 7.2, 1.3, 20, GLOSS_BEZEL);

    // Tempo recessed dark slot + metal track border
    addBox(metalParts, DECK1_LAYOUT.tempoX + dx, deckTopY, DECK1_LAYOUT.tempoZ, 4.4, 0.8, DECK1_LAYOUT.tempoSlotLen + 2, GLOSS_BEZEL);
    addBox(metalParts, DECK1_LAYOUT.tempoX + dx, deckTopY + 0.6 * MM, DECK1_LAYOUT.tempoZ, 2.4, 0.5, DECK1_LAYOUT.tempoSlotLen, DARK_SLOT);
  }

  // Mixer slots & glossy bezels
  for (const ch of [0, 1] as const) {
    const cx = MIXER_LAYOUT.chX[ch];
    addBox(metalParts, cx, mixTopY, MIXER_LAYOUT.chFaderZ, 4.6, 0.8, MIXER_LAYOUT.chFaderSlotLen + 2, GLOSS_BEZEL);
    addBox(metalParts, cx, mixTopY + 0.6 * MM, MIXER_LAYOUT.chFaderZ, 2.4, 0.5, MIXER_LAYOUT.chFaderSlotLen, DARK_SLOT);
    // Silver metallic base collar on CFX knobs (iconic FLX4 accent!)
    addCyl(metalParts, cx, mixTopY, MIXER_LAYOUT.cfxZ, 8.6, 9.0, 1.6, 24, SILVER_METAL);
  }
  // Crossfader slot
  addBox(metalParts, 0, mixTopY, MIXER_LAYOUT.crossfaderZ, MIXER_LAYOUT.crossfaderSlotLen + 2, 0.8, 4.6, GLOSS_BEZEL);
  addBox(metalParts, 0, mixTopY + 0.6 * MM, MIXER_LAYOUT.crossfaderZ, MIXER_LAYOUT.crossfaderSlotLen, 0.5, 2.4, DARK_SLOT);

  // FX ON/OFF, SMART CFX, SMART FADER bezels
  addCyl(metalParts, MIXER_LAYOUT.fxOnOff.x, mixTopY, MIXER_LAYOUT.fxOnOff.z, 8.2, 8.6, 1.5, 24, GLOSS_BEZEL);
  addCyl(metalParts, MIXER_LAYOUT.smartCfx.x, mixTopY, MIXER_LAYOUT.smartCfx.z, 6.8, 7.2, 1.3, 20, GLOSS_BEZEL);
  addCyl(metalParts, MIXER_LAYOUT.smartFader.x, mixTopY, MIXER_LAYOUT.smartFader.z, 6.8, 7.2, 1.3, 20, GLOSS_BEZEL);
  // Browse 360-degree rotary encoder (knurled metallic skirt + glossy dark concave cap, no pointer line!)
  addCyl(metalParts, MIXER_LAYOUT.browse.x, mixTopY, MIXER_LAYOUT.browse.z, 8.8, 9.4, 2.4, 28, SILVER_METAL);
  addCyl(metalParts, MIXER_LAYOUT.browse.x, mixTopY + 2.4 * MM, MIXER_LAYOUT.browse.z, 7.6, 8.2, 8.8, 28, GLOSS_BEZEL);
  addCyl(metalParts, MIXER_LAYOUT.browse.x, mixTopY + 11.2 * MM, MIXER_LAYOUT.browse.z, 6.6, 7.6, 1.4, 28, SILVER_METAL);
  addCyl(metalParts, MIXER_LAYOUT.browse.x, mixTopY + 12.2 * MM, MIXER_LAYOUT.browse.z, 5.6, 5.6, 0.7, 24, DARK_SLOT);
  // Beat FX channel selector switch housing + lever
  addBox(metalParts, MIXER_LAYOUT.fxChSwitch.x, mixTopY, MIXER_LAYOUT.fxChSwitch.z, 16.0, 1.5, 7.4, DARK_SLOT);
  addBox(metalParts, MIXER_LAYOUT.fxChSwitch.x + 2.5, mixTopY + 1.4 * MM, MIXER_LAYOUT.fxChSwitch.z, 4.5, 4.0, 5.2, GLOSS_BEZEL);

  // Rear panel sockets at z = -FLX4.depth / 2 (aligned with embedded-1.png)
  const rearZ = -FLX4.depth * 0.5;
  const portY = 18.0 * MM;
  // Kensington slot
  {
    const g = new THREE.BoxGeometry(3.2 * MM, 7.2 * MM, 2.0 * MM);
    g.translate(REAR_PORTS.kensingtonX * MM, portY, rearZ * MM);
    metalParts.push(addColorAttr(prepGeo(g), ...DARK_SLOT));
  }
  // MIC ATT small rear pot
  {
    const g = new THREE.CylinderGeometry(3.6 * MM, 3.8 * MM, 6.0 * MM, 14);
    g.rotateX(Math.PI / 2);
    g.translate(REAR_PORTS.micAttX * MM, portY, (rearZ - 2.5) * MM);
    metalParts.push(addColorAttr(prepGeo(g), ...GLOSS_BEZEL));
  }
  // MIC 1/4" TRS unbalanced jack (silver collar + black center)
  {
    const collar = new THREE.CylinderGeometry(6.2 * MM, 6.2 * MM, 3.5 * MM, 16);
    collar.rotateX(Math.PI / 2);
    collar.translate(REAR_PORTS.micJackX * MM, portY, (rearZ - 1.2) * MM);
    metalParts.push(addColorAttr(prepGeo(collar), ...SILVER_METAL));
    const hole = new THREE.CylinderGeometry(3.5 * MM, 3.5 * MM, 4.0 * MM, 12);
    hole.rotateX(Math.PI / 2);
    hole.translate(REAR_PORTS.micJackX * MM, portY, (rearZ - 1.5) * MM);
    metalParts.push(addColorAttr(prepGeo(hole), ...DARK_SLOT));
  }
  // MASTER OUT RCA L (white) & R (red) collars
  for (const [rx, col] of [
    [REAR_PORTS.rcaLeftX, WHITE_COLLAR],
    [REAR_PORTS.rcaRightX, RED_COLLAR],
  ] as const) {
    const outer = new THREE.CylinderGeometry(5.6 * MM, 5.6 * MM, 8.0 * MM, 16);
    outer.rotateX(Math.PI / 2);
    outer.translate(rx * MM, portY, (rearZ - 3.6) * MM);
    metalParts.push(addColorAttr(prepGeo(outer), ...col));
    const pin = new THREE.CylinderGeometry(3.6 * MM, 3.6 * MM, 9.0 * MM, 14);
    pin.rotateX(Math.PI / 2);
    pin.translate(rx * MM, portY, (rearZ - 4.0) * MM);
    metalParts.push(addColorAttr(prepGeo(pin), ...SILVER_METAL));
  }
  // MONO/STEREO switch
  {
    const g = new THREE.BoxGeometry(5.5 * MM, 4.5 * MM, 4.0 * MM);
    g.translate(REAR_PORTS.monoSwitchX * MM, portY, (rearZ - 1.2) * MM);
    metalParts.push(addColorAttr(prepGeo(g), ...GLOSS_BEZEL));
  }
  // USB-C Data + USB-C Power metal ports
  for (const ux of [REAR_PORTS.usbDataX, REAR_PORTS.usbPowerX]) {
    const g = new THREE.BoxGeometry(9.2 * MM, 3.6 * MM, 2.4 * MM);
    g.translate(ux * MM, portY, (rearZ - 0.5) * MM);
    metalParts.push(addColorAttr(prepGeo(g), ...SILVER_METAL));
  }
  // Front 3.5mm Headphone jack collar at z = +FLX4.depth / 2
  {
    const collar = new THREE.CylinderGeometry(3.8 * MM, 3.8 * MM, 2.2 * MM, 14);
    collar.rotateX(Math.PI / 2);
    collar.translate(REAR_PORTS.frontHeadphoneX * MM, 14.0 * MM, (FLX4.depth * 0.5 + 0.6) * MM);
    metalParts.push(addColorAttr(prepGeo(collar), ...SILVER_METAL));
  }

  const metalGeo = mergeGeometries(metalParts, false);
  for (const p of metalParts) p.dispose();
  const metalMat = patchBoothMaterial(
    ctx.lighting,
    new THREE.MeshStandardMaterial({
      vertexColors: true,
      roughness: 0.24,
      metalness: 0.72,
      envMapIntensity: 1.15,
    }),
    localUniforms,
    { haze: true, gain: 1.05 },
  );
  group.add(new THREE.Mesh(metalGeo, metalMat));

  // ── 3. Rubber Pads & Dark Tactile Button Caps (1 draw call) ──
  const padParts: THREE.BufferGeometry[] = [];
  const RUBBER: [number, number, number] = [0.015, 0.016, 0.019];
  const BUTTON_DARK: [number, number, number] = [0.024, 0.026, 0.03];
  const TRANSLUCENT_CAP: [number, number, number] = [0.56, 0.58, 0.62];

  for (const deck of [0, 1] as const) {
    const dx = deck === 0 ? 0 : FLX4.deckShiftX;
    // 8 performance pads per side
    for (const pxMM of DECK1_LAYOUT.padColsX) {
      for (const pzMM of DECK1_LAYOUT.padRowsZ) {
        addBox(padParts, pxMM + dx, deckTopY, pzMM, DECK1_LAYOUT.padSize, 3.4, DECK1_LAYOUT.padSize, RUBBER);
      }
      // 4 Pad mode buttons above pads
      addBox(padParts, pxMM + dx, deckTopY, DECK1_LAYOUT.padModeZ, 17.0, 2.6, 6.0, BUTTON_DARK);
    }
    // PLAY & CUE large circular buttons
    addCyl(padParts, DECK1_LAYOUT.play.x + dx, deckTopY, DECK1_LAYOUT.play.z, 10.2, 10.6, 3.8, 28, BUTTON_DARK);
    addCyl(padParts, DECK1_LAYOUT.cue.x + dx, deckTopY, DECK1_LAYOUT.cue.z, 10.2, 10.6, 3.8, 28, BUTTON_DARK);
    // SHIFT
    addBox(padParts, DECK1_LAYOUT.shift.x + dx, deckTopY, DECK1_LAYOUT.shift.z, 9.2, 2.6, 6.4, BUTTON_DARK);
    // Top Loop / Sync row
    addCyl(padParts, DECK1_LAYOUT.loopIn.x + dx, deckTopY, DECK1_LAYOUT.loopIn.z, 5.8, 6.1, 3.5, 20, TRANSLUCENT_CAP);
    addCyl(padParts, DECK1_LAYOUT.loopOut.x + dx, deckTopY, DECK1_LAYOUT.loopOut.z, 5.8, 6.1, 3.5, 20, TRANSLUCENT_CAP);
    addCyl(padParts, DECK1_LAYOUT.loop4Beat.x + dx, deckTopY, DECK1_LAYOUT.loop4Beat.z, 4.1, 4.4, 2.8, 16, BUTTON_DARK);
    addCyl(padParts, DECK1_LAYOUT.callLeft.x + dx, deckTopY, DECK1_LAYOUT.callLeft.z, 3.7, 4.0, 2.6, 16, BUTTON_DARK);
    addCyl(padParts, DECK1_LAYOUT.callRight.x + dx, deckTopY, DECK1_LAYOUT.callRight.z, 3.7, 4.0, 2.6, 16, BUTTON_DARK);
    addCyl(padParts, DECK1_LAYOUT.beatSync.x + dx, deckTopY, DECK1_LAYOUT.beatSync.z, 5.4, 5.7, 3.2, 20, BUTTON_DARK);
  }

  // Mixer buttons
  addBox(padParts, MIXER_LAYOUT.load[0].x, mixTopY, MIXER_LAYOUT.load[0].z, 14.0, 2.8, 6.6, BUTTON_DARK);
  addBox(padParts, MIXER_LAYOUT.load[1].x, mixTopY, MIXER_LAYOUT.load[1].z, 14.0, 2.8, 6.6, BUTTON_DARK);
  addBox(padParts, MIXER_LAYOUT.chX[0], mixTopY, MIXER_LAYOUT.chCueZ, 13.8, 3.0, 7.6, BUTTON_DARK);
  addBox(padParts, MIXER_LAYOUT.chX[1], mixTopY, MIXER_LAYOUT.chCueZ, 13.8, 3.0, 7.6, BUTTON_DARK);
  addBox(padParts, MIXER_LAYOUT.masterCue.x, mixTopY, MIXER_LAYOUT.masterCue.z, 13.8, 3.0, 7.6, BUTTON_DARK);
  addCyl(padParts, MIXER_LAYOUT.smartCfx.x, mixTopY, MIXER_LAYOUT.smartCfx.z, 5.6, 5.9, 3.2, 20, BUTTON_DARK);
  addCyl(padParts, MIXER_LAYOUT.smartFader.x, mixTopY, MIXER_LAYOUT.smartFader.z, 5.6, 5.9, 3.2, 20, BUTTON_DARK);
  addBox(padParts, MIXER_LAYOUT.fxSelect.x, mixTopY, MIXER_LAYOUT.fxSelect.z, 14.0, 2.8, 7.2, BUTTON_DARK);
  addBox(padParts, MIXER_LAYOUT.fxBeatLeft.x, mixTopY, MIXER_LAYOUT.fxBeatLeft.z, 10.0, 2.8, 6.8, BUTTON_DARK);
  addBox(padParts, MIXER_LAYOUT.fxBeatRight.x, mixTopY, MIXER_LAYOUT.fxBeatRight.z, 10.0, 2.8, 6.8, BUTTON_DARK);
  // Iconic large round translucent white-blue BEAT FX ON/OFF button
  addCyl(padParts, MIXER_LAYOUT.fxOnOff.x, mixTopY, MIXER_LAYOUT.fxOnOff.z, 6.3, 6.6, 4.0, 24, TRANSLUCENT_CAP);

  const padGeo = mergeGeometries(padParts, false);
  for (const p of padParts) p.dispose();
  const padMat = patchBoothMaterial(
    ctx.lighting,
    new THREE.MeshStandardMaterial({
      vertexColors: true,
      roughness: 0.72,
      metalness: 0.05,
      envMapIntensity: 0.55,
    }),
    localUniforms,
    { haze: true, gain: 1.05 },
  );
  group.add(new THREE.Mesh(padGeo, padMat));

  // ── 4. Crisp Printed Button-Cap Icons/Text Decals (1 draw call) ──
  const capDecalParts: THREE.BufferGeometry[] = [];
  const addCapDecal = (xMM: number, yM: number, zMM: number, wMM: number, dMM: number, col: number, row: number) => {
    const q = new THREE.PlaneGeometry(wMM * MM, dMM * MM);
    q.rotateX(-Math.PI / 2);
    q.translate(xMM * MM, yM + 0.15 * MM, zMM * MM);
    const uv = q.getAttribute('uv');
    const u0 = col * 0.25;
    const u1 = u0 + 0.25;
    const v1 = 1 - row * 0.25;
    const v0 = v1 - 0.25;
    // PlaneGeometry default UVs: (0,1), (1,1), (0,0), (1,0)
    uv.setXY(0, u0, v1);
    uv.setXY(1, u1, v1);
    uv.setXY(2, u0, v0);
    uv.setXY(3, u1, v0);
    capDecalParts.push(prepGeo(q));
  };

  for (const deck of [0, 1] as const) {
    const dx = deck === 0 ? 0 : FLX4.deckShiftX;
    addCapDecal(DECK1_LAYOUT.play.x + dx, deckTopY + 3.8 * MM, DECK1_LAYOUT.play.z, 14.0, 14.0, 0, 0);
    addCapDecal(DECK1_LAYOUT.cue.x + dx, deckTopY + 3.8 * MM, DECK1_LAYOUT.cue.z, 14.0, 14.0, 1, 0);
    addCapDecal(DECK1_LAYOUT.beatSync.x + dx, deckTopY + 3.2 * MM, DECK1_LAYOUT.beatSync.z, 9.0, 9.0, 2, 0);
    for (let i = 0; i < 4; i++) {
      addCapDecal(DECK1_LAYOUT.padColsX[i] + dx, deckTopY + 2.6 * MM, DECK1_LAYOUT.padModeZ, 15.5, 5.2, i, 1);
    }
  }
  addCapDecal(MIXER_LAYOUT.chX[0], mixTopY + 3.0 * MM, MIXER_LAYOUT.chCueZ, 11.5, 5.5, 3, 0);
  addCapDecal(MIXER_LAYOUT.chX[1], mixTopY + 3.0 * MM, MIXER_LAYOUT.chCueZ, 11.5, 5.5, 3, 0);
  addCapDecal(MIXER_LAYOUT.masterCue.x, mixTopY + 3.0 * MM, MIXER_LAYOUT.masterCue.z, 11.5, 5.5, 3, 0);
  addCapDecal(MIXER_LAYOUT.smartCfx.x, mixTopY + 3.2 * MM, MIXER_LAYOUT.smartCfx.z, 9.0, 9.0, 0, 2);
  addCapDecal(MIXER_LAYOUT.smartFader.x, mixTopY + 3.2 * MM, MIXER_LAYOUT.smartFader.z, 9.0, 9.0, 1, 2);
  addCapDecal(MIXER_LAYOUT.fxBeatLeft.x, mixTopY + 2.8 * MM, MIXER_LAYOUT.fxBeatLeft.z, 5.5, 5.0, 2, 2);
  addCapDecal(MIXER_LAYOUT.fxBeatRight.x, mixTopY + 2.8 * MM, MIXER_LAYOUT.fxBeatRight.z, 5.5, 5.0, 3, 2);
  addCapDecal(MIXER_LAYOUT.fxSelect.x, mixTopY + 2.8 * MM, MIXER_LAYOUT.fxSelect.z, 6.0, 5.0, 0, 3);

  const capDecalGeo = mergeGeometries(capDecalParts, false);
  for (const p of capDecalParts) p.dispose();
  const capDecalMat = patchBoothMaterial(
    ctx.lighting,
    new THREE.MeshStandardMaterial({
      map: btnAtlas,
      transparent: true,
      alphaTest: 0.12,
      roughness: 0.45,
      metalness: 0.05,
    }),
    localUniforms,
    { haze: true, gain: 1.05 },
  );
  group.add(new THREE.Mesh(capDecalGeo, capDecalMat));

  // ── 5. Two Rotating Jog Wheels (dimpled outer ring + grooved top platter, 2 draw calls) ──
  const jogOuterMat = patchBoothMaterial(
    ctx.lighting,
    new THREE.MeshStandardMaterial({
      color: 0x1a1c20,
      roughness: 0.52,
      metalness: 0.18,
      envMapIntensity: 0.9,
    }),
    localUniforms,
    { haze: true, gain: 1.1 },
  );
  const jogPlatterMat = patchBoothMaterial(
    ctx.lighting,
    new THREE.MeshStandardMaterial({
      map: textures.jogAlbedo,
      roughnessMap: textures.jogRoughness,
      bumpMap: textures.jogBump,
      bumpScale: 0.00095,
      roughness: 0.72,
      metalness: 0.74,
      envMapIntensity: 1.45,
    }),
    localUniforms,
    { haze: true, gain: 1.18 },
  );

  const jogDimpleGeo = buildDimpledJogRing(0);
  const jogPlatterGeo = new THREE.CylinderGeometry(
    (FLX4.jogPlatterR - 0.5) * MM,
    FLX4.jogPlatterR * MM,
    1.8 * MM,
    64,
  );
  // Map planar circular UVs cleanly onto the top cap of the platter cylinder
  {
    const pos = jogPlatterGeo.getAttribute('position');
    const uv = jogPlatterGeo.getAttribute('uv');
    const invD = 1 / (FLX4.jogPlatterR * 2 * MM);
    for (let i = 0; i < pos.count; i++) {
      const u = pos.getX(i) * invD + 0.5;
      const v = 0.5 - pos.getZ(i) * invD;
      uv.setXY(i, u, v);
    }
  }
  jogPlatterGeo.translate(0, 18.2 * MM, 0);

  const jogGroups: [THREE.Group, THREE.Group] = [new THREE.Group(), new THREE.Group()];
  for (const deck of [0, 1] as const) {
    const jp = deckPosMM(deck, DECK1_LAYOUT.jog);
    const jg = jogGroups[deck];
    jg.position.set(jp.x * MM, deckTopY + 0.4 * MM, jp.z * MM);
    jg.add(new THREE.Mesh(jogDimpleGeo, jogOuterMat));
    jg.add(new THREE.Mesh(jogPlatterGeo, jogPlatterMat));
    group.add(jg);
  }

  // ── 6. Instanced Rotary Knobs (all 16 knobs in 1 draw call!) ──
  interface KnobSpec {
    xMM: number;
    zMM: number;
    rMM: number;
    hMM: number;
    staticAngle?: number;
  }
  const knobSpecs: KnobSpec[] = [
    // 0..9: dynamic Channel 1 & 2 (TRIM, HI, MID, LOW, CFX)
    { xMM: MIXER_LAYOUT.chX[0], zMM: MIXER_LAYOUT.trimZ, rMM: 6.1, hMM: 14.2 },
    { xMM: MIXER_LAYOUT.chX[0], zMM: MIXER_LAYOUT.hiZ, rMM: 7.3, hMM: 16.8 },
    { xMM: MIXER_LAYOUT.chX[0], zMM: MIXER_LAYOUT.midZ, rMM: 7.3, hMM: 16.8 },
    { xMM: MIXER_LAYOUT.chX[0], zMM: MIXER_LAYOUT.lowZ, rMM: 7.3, hMM: 16.8 },
    { xMM: MIXER_LAYOUT.chX[0], zMM: MIXER_LAYOUT.cfxZ, rMM: 8.1, hMM: 17.8 },
    { xMM: MIXER_LAYOUT.chX[1], zMM: MIXER_LAYOUT.trimZ, rMM: 6.1, hMM: 14.2 },
    { xMM: MIXER_LAYOUT.chX[1], zMM: MIXER_LAYOUT.hiZ, rMM: 7.3, hMM: 16.8 },
    { xMM: MIXER_LAYOUT.chX[1], zMM: MIXER_LAYOUT.midZ, rMM: 7.3, hMM: 16.8 },
    { xMM: MIXER_LAYOUT.chX[1], zMM: MIXER_LAYOUT.lowZ, rMM: 7.3, hMM: 16.8 },
    { xMM: MIXER_LAYOUT.chX[1], zMM: MIXER_LAYOUT.cfxZ, rMM: 8.1, hMM: 17.8 },
    // 10: dynamic FX LEVEL/DEPTH
    { xMM: MIXER_LAYOUT.fxDepth.x, zMM: MIXER_LAYOUT.fxDepth.z, rMM: 7.5, hMM: 16.8 },
    // 11..14: static/preset knobs (MASTER, MIC, HP MIX, HP LEVEL; BROWSE is a 360° knurled encoder above)
    { xMM: MIXER_LAYOUT.masterLevel.x, zMM: MIXER_LAYOUT.masterLevel.z, rMM: 7.4, hMM: 16.8, staticAngle: 0.9 },
    { xMM: MIXER_LAYOUT.micLevel.x, zMM: MIXER_LAYOUT.micLevel.z, rMM: 6.4, hMM: 14.5, staticAngle: -2.1 },
    { xMM: MIXER_LAYOUT.hpMix.x, zMM: MIXER_LAYOUT.hpMix.z, rMM: 6.4, hMM: 14.5, staticAngle: -0.35 },
    { xMM: MIXER_LAYOUT.hpLevel.x, zMM: MIXER_LAYOUT.hpLevel.z, rMM: 6.4, hMM: 14.5, staticAngle: 0.65 },
  ];

  const knobGeo = buildKnobGeometry();
  const knobMat = patchBoothMaterial(
    ctx.lighting,
    new THREE.MeshStandardMaterial({
      vertexColors: true,
      roughness: 0.46,
      metalness: 0.1,
      envMapIntensity: 0.75,
    }),
    localUniforms,
    { haze: true, gain: 1.05 },
  );
  const knobInst = new THREE.InstancedMesh(knobGeo, knobMat, knobSpecs.length);
  knobInst.frustumCulled = false;
  group.add(knobInst);

  // ── 7. Instanced Fader Caps (2 tempo + 2 channel + 1 crossfader = 5 instances, 1 draw call!) ──
  const faderGeo = buildFaderCapGeometry();
  const faderMat = patchBoothMaterial(
    ctx.lighting,
    new THREE.MeshStandardMaterial({
      vertexColors: true,
      roughness: 0.36,
      metalness: 0.16,
      envMapIntensity: 0.85,
    }),
    localUniforms,
    { haze: true, gain: 1.05 },
  );
  const faderInst = new THREE.InstancedMesh(faderGeo, faderMat, 5);
  faderInst.frustumCulled = false;
  group.add(faderInst);

  // ── 8. Dynamic HDR Emissive LEDs (3 instanced meshes: pad rims, bars/buttons, circular rings) ──
  const ledMat = new THREE.MeshBasicMaterial({
    color: 0xffffff,
    toneMapped: false,
  });

  // 8a. 16 Performance Pad Perimeter Rims (1 draw call)
  const padRimGeo = buildHollowSquareRim(0.085);
  const padRimInst = new THREE.InstancedMesh(padRimGeo, ledMat, 16);
  padRimInst.frustumCulled = false;
  const dummy = new THREE.Object3D();
  const tmpCol = new THREE.Color();
  {
    let idx = 0;
    for (const deck of [0, 1] as const) {
      const dx = deck === 0 ? 0 : FLX4.deckShiftX;
      for (const pzMM of DECK1_LAYOUT.padRowsZ) {
        for (const pxMM of DECK1_LAYOUT.padColsX) {
          dummy.position.set((pxMM + dx) * MM, deckTopY + 0.1 * MM, pzMM * MM);
          dummy.rotation.set(0, 0, 0);
          dummy.scale.set(DECK1_LAYOUT.padRimSize * MM, 1.5 * MM, DECK1_LAYOUT.padRimSize * MM);
          dummy.updateMatrix();
          padRimInst.setMatrixAt(idx, dummy.matrix);
          padRimInst.setColorAt(idx, tmpCol.setRGB(0.1, 0.04, 0.01));
          idx++;
        }
      }
    }
    padRimInst.instanceMatrix.needsUpdate = true;
    if (padRimInst.instanceColor) padRimInst.instanceColor.needsUpdate = true;
  }
  group.add(padRimInst);

  // 8b. Rectangular LED bars: 10 Level Meter segments + 8 Pad Mode bars + 3 CUE borders + MIDI LED (22 instances, 1 draw call)
  const barLedGeo = new THREE.BoxGeometry(1, 1, 1);
  const BAR_LED_COUNT = 10 + 8 + 3 + 1;
  const barLedInst = new THREE.InstancedMesh(barLedGeo, ledMat, BAR_LED_COUNT);
  barLedInst.frustumCulled = false;
  {
    let i = 0;
    // 0..4: Ch 1 level meter (bottom -> top); 5..9: Ch 2 level meter
    for (const ch of [0, 1] as const) {
      for (let seg = 0; seg < 5; seg++) {
        dummy.position.set(MIXER_LAYOUT.meterX[ch] * MM, mixTopY + 0.45 * MM, MIXER_LAYOUT.meterSegsZ[seg] * MM);
        dummy.rotation.set(0, 0, 0);
        dummy.scale.set(2.0 * MM, 0.9 * MM, 5.8 * MM);
        dummy.updateMatrix();
        barLedInst.setMatrixAt(i++, dummy.matrix);
      }
    }
    // 10..17: 4 Pad mode top LED strips per deck (deck 0: 10..13, deck 1: 14..17)
    for (const deck of [0, 1] as const) {
      const dx = deck === 0 ? 0 : FLX4.deckShiftX;
      for (let m = 0; m < 4; m++) {
        dummy.position.set((DECK1_LAYOUT.padColsX[m] + dx) * MM, deckTopY + 2.5 * MM, (DECK1_LAYOUT.padModeZ - 2.6) * MM);
        dummy.rotation.set(0, 0, 0);
        dummy.scale.set(14.5 * MM, 0.7 * MM, 0.9 * MM);
        dummy.updateMatrix();
        barLedInst.setMatrixAt(i++, dummy.matrix);
      }
    }
    // 18..20: Ch1 CUE, Ch2 CUE, Master CUE glowing LED indicator bars
    for (const [cx, cz] of [
      [MIXER_LAYOUT.chX[0], MIXER_LAYOUT.chCueZ],
      [MIXER_LAYOUT.chX[1], MIXER_LAYOUT.chCueZ],
      [MIXER_LAYOUT.masterCue.x, MIXER_LAYOUT.masterCue.z],
    ] as const) {
      dummy.position.set(cx * MM, mixTopY + 2.9 * MM, (cz - 3.3) * MM);
      dummy.rotation.set(0, 0, 0);
      dummy.scale.set(11.5 * MM, 0.8 * MM, 1.0 * MM);
      dummy.updateMatrix();
      barLedInst.setMatrixAt(i++, dummy.matrix);
    }
    // 21: MIDI / status indicator dot
    dummy.position.set(MIXER_LAYOUT.midiLed.x * MM, mixTopY + 0.4 * MM, MIXER_LAYOUT.midiLed.z * MM);
    dummy.rotation.set(0, 0, 0);
    dummy.scale.set(2.2 * MM, 0.8 * MM, 2.2 * MM);
    dummy.updateMatrix();
    barLedInst.setMatrixAt(i++, dummy.matrix);

    barLedInst.instanceMatrix.needsUpdate = true;
    for (let k = 0; k < BAR_LED_COUNT; k++) barLedInst.setColorAt(k, tmpCol.setRGB(0.1, 0.1, 0.1));
    if (barLedInst.instanceColor) barLedInst.instanceColor.needsUpdate = true;
  }
  group.add(barLedInst);

  // 8c. Circular LED rings & backlit caps (PLAY x2, CUE x2, SYNC x2, IN x2, OUT x2, 4BEAT x2, FX ON/OFF, SMART CFX, SMART FADER, JOG LIT RING x2, JOG TOUCH RING x2 = 19 instances, 1 draw call)
  const ringLedGeo = new THREE.TorusGeometry(1.0, 0.06, 8, 40);
  ringLedGeo.rotateX(Math.PI / 2);
  const RING_COUNT = 19;
  const ringLedInst = new THREE.InstancedMesh(ringLedGeo, ledMat, RING_COUNT);
  ringLedInst.frustumCulled = false;
  const setRingTransform = (idx: number, xMM: number, yM: number, zMM: number, rMM: number, thickScale = 1.0) => {
    dummy.position.set(xMM * MM, yM, zMM * MM);
    dummy.rotation.set(0, 0, 0);
    dummy.scale.set(rMM * MM, rMM * MM * thickScale, rMM * MM);
    dummy.updateMatrix();
    ringLedInst.setMatrixAt(idx, dummy.matrix);
  };
  // Indices:
  // 0,1: PLAY ring (deck 0,1)
  // 2,3: CUE ring (deck 0,1)
  // 4,5: BEAT SYNC ring (deck 0,1)
  // 6,7: LOOP IN ring (deck 0,1)
  // 8,9: LOOP OUT ring (deck 0,1)
  // 10,11: 4 BEAT / EXIT ring (deck 0,1)
  // 12: BEAT FX ON/OFF
  // 13: SMART CFX
  // 14: SMART FADER
  // 15,16: Jog inner lit centre ring (deck 0,1)
  // 17,18: Jog outer touch highlight ring (deck 0,1)
  for (const deck of [0, 1] as const) {
    const dx = deck === 0 ? 0 : FLX4.deckShiftX;
    setRingTransform(0 + deck, DECK1_LAYOUT.play.x + dx, deckTopY + 1.5 * MM, DECK1_LAYOUT.play.z, 11.4, 0.7);
    setRingTransform(2 + deck, DECK1_LAYOUT.cue.x + dx, deckTopY + 1.5 * MM, DECK1_LAYOUT.cue.z, 11.4, 0.7);
    setRingTransform(4 + deck, DECK1_LAYOUT.beatSync.x + dx, deckTopY + 1.5 * MM, DECK1_LAYOUT.beatSync.z, 6.0, 0.8);
    setRingTransform(6 + deck, DECK1_LAYOUT.loopIn.x + dx, deckTopY + 3.4 * MM, DECK1_LAYOUT.loopIn.z, 5.2, 0.9);
    setRingTransform(8 + deck, DECK1_LAYOUT.loopOut.x + dx, deckTopY + 3.4 * MM, DECK1_LAYOUT.loopOut.z, 5.2, 0.9);
    setRingTransform(10 + deck, DECK1_LAYOUT.loop4Beat.x + dx, deckTopY + 2.8 * MM, DECK1_LAYOUT.loop4Beat.z, 4.1, 0.8);
    const jp = deckPosMM(deck, DECK1_LAYOUT.jog);
    setRingTransform(15 + deck, jp.x, deckTopY + 19.6 * MM, jp.z, 18.6, 0.25);
    setRingTransform(17 + deck, jp.x, deckTopY + 19.65 * MM, jp.z, 54.8, 0.12);
  }
  setRingTransform(12, MIXER_LAYOUT.fxOnOff.x, mixTopY + 4.1 * MM, MIXER_LAYOUT.fxOnOff.z, 5.6, 1.1);
  setRingTransform(13, MIXER_LAYOUT.smartCfx.x, mixTopY + 1.5 * MM, MIXER_LAYOUT.smartCfx.z, 6.1, 0.8);
  setRingTransform(14, MIXER_LAYOUT.smartFader.x, mixTopY + 1.5 * MM, MIXER_LAYOUT.smartFader.z, 6.1, 0.8);
  ringLedInst.instanceMatrix.needsUpdate = true;
  for (let k = 0; k < RING_COUNT; k++) ringLedInst.setColorAt(k, tmpCol.setRGB(0, 0, 0));
  if (ringLedInst.instanceColor) ringLedInst.instanceColor.needsUpdate = true;
  group.add(ringLedInst);

  // ── 9. Subtle Faceplate LED Spill Glow Decals (instanced soft additive quads, 1 draw call) ──
  // 22 spill quads: 16 pads + 2 PLAY + 2 CUE + FX ON/OFF + Level Meter glow
  const SPILL_COUNT = 22;
  const spillGeo = new THREE.PlaneGeometry(1, 1);
  spillGeo.rotateX(-Math.PI / 2);
  const spillMat = new THREE.MeshBasicMaterial({
    map: glowTex,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    toneMapped: false,
  });
  const spillInst = new THREE.InstancedMesh(spillGeo, spillMat, SPILL_COUNT);
  spillInst.frustumCulled = false;
  {
    let idx = 0;
    for (const deck of [0, 1] as const) {
      const dx = deck === 0 ? 0 : FLX4.deckShiftX;
      for (const pzMM of DECK1_LAYOUT.padRowsZ) {
        for (const pxMM of DECK1_LAYOUT.padColsX) {
          dummy.position.set((pxMM + dx) * MM, deckTopY + 0.35 * MM, pzMM * MM);
          dummy.rotation.set(0, 0, 0);
          dummy.scale.set(34 * MM, 1, 34 * MM);
          dummy.updateMatrix();
          spillInst.setMatrixAt(idx++, dummy.matrix);
        }
      }
    }
    // 16,17: PLAY spill; 18,19: CUE spill
    for (const deck of [0, 1] as const) {
      const dx = deck === 0 ? 0 : FLX4.deckShiftX;
      dummy.position.set((DECK1_LAYOUT.play.x + dx) * MM, deckTopY + 0.35 * MM, DECK1_LAYOUT.play.z * MM);
      dummy.scale.set(40 * MM, 1, 40 * MM);
      dummy.updateMatrix();
      spillInst.setMatrixAt(16 + deck, dummy.matrix);

      dummy.position.set((DECK1_LAYOUT.cue.x + dx) * MM, deckTopY + 0.35 * MM, DECK1_LAYOUT.cue.z * MM);
      dummy.scale.set(38 * MM, 1, 38 * MM);
      dummy.updateMatrix();
      spillInst.setMatrixAt(18 + deck, dummy.matrix);
    }
    // 20: BEAT FX ON/OFF spill
    dummy.position.set(MIXER_LAYOUT.fxOnOff.x * MM, mixTopY + 0.35 * MM, MIXER_LAYOUT.fxOnOff.z * MM);
    dummy.scale.set(42 * MM, 1, 42 * MM);
    dummy.updateMatrix();
    spillInst.setMatrixAt(20, dummy.matrix);
    // 21: Level meter centre panel spill
    dummy.position.set(0, mixTopY + 0.35 * MM, -47.0 * MM);
    dummy.scale.set(34 * MM, 1, 58 * MM);
    dummy.updateMatrix();
    spillInst.setMatrixAt(21, dummy.matrix);

    spillInst.instanceMatrix.needsUpdate = true;
    for (let k = 0; k < SPILL_COUNT; k++) spillInst.setColorAt(k, tmpCol.setRGB(0, 0, 0));
    if (spillInst.instanceColor) spillInst.instanceColor.needsUpdate = true;
  }
  group.add(spillInst);

  // ── 10. Plugged Rear & Front Cables (1 draw call) ──
  const cableParts: THREE.BufferGeometry[] = [];
  const addCable = (pts: THREE.Vector3[], radiusM: number, col: [number, number, number]) => {
    const curve = new THREE.CatmullRomCurve3(pts);
    const tube = new THREE.TubeGeometry(curve, 18, radiusM, 8, false);
    cableParts.push(addColorAttr(prepGeo(tube), ...col));
  };
  const CABLE_BLK: [number, number, number] = [0.016, 0.017, 0.02];
  const PLUG_GRY: [number, number, number] = [0.042, 0.045, 0.05];

  // RCA Master L (white) & R (red) plugged connectors (sleek black boots + thin colored rings!)
  for (const [rx, col] of [
    [REAR_PORTS.rcaLeftX, WHITE_COLLAR],
    [REAR_PORTS.rcaRightX, RED_COLLAR],
  ] as const) {
    const plug = new THREE.CylinderGeometry(5.0 * MM, 4.4 * MM, 18 * MM, 12);
    plug.rotateX(Math.PI / 2);
    plug.translate(rx * MM, portY, (rearZ - 12) * MM);
    cableParts.push(addColorAttr(prepGeo(plug), ...PLUG_GRY));
    const ring = new THREE.CylinderGeometry(5.3 * MM, 5.3 * MM, 3.8 * MM, 12);
    ring.rotateX(Math.PI / 2);
    ring.translate(rx * MM, portY, (rearZ - 8) * MM);
    cableParts.push(addColorAttr(prepGeo(ring), ...col));
    addCable(
      [
        new THREE.Vector3(rx * MM, portY, (rearZ - 24) * MM),
        new THREE.Vector3((rx - 4) * MM, portY - 4 * MM, (rearZ - 65) * MM),
        new THREE.Vector3((rx - 18) * MM, -32 * MM, (rearZ - 115) * MM),
        new THREE.Vector3((rx - 30) * MM, -42 * MM, (rearZ - 165) * MM),
      ],
      2.6 * MM,
      CABLE_BLK,
    );
  }
  // USB-C Data cable curving over to the laptop on the DJ's left
  {
    const plug = new THREE.BoxGeometry(11 * MM, 6 * MM, 18 * MM);
    plug.translate(REAR_PORTS.usbDataX * MM, portY, (rearZ - 10) * MM);
    cableParts.push(addColorAttr(prepGeo(plug), ...PLUG_GRY));
    addCable(
      [
        new THREE.Vector3(REAR_PORTS.usbDataX * MM, portY, (rearZ - 18) * MM),
        new THREE.Vector3((REAR_PORTS.usbDataX - 25) * MM, 6 * MM, (rearZ - 75) * MM),
        new THREE.Vector3(-120 * MM, -38 * MM, (rearZ - 110) * MM),
        new THREE.Vector3(-330 * MM, -38 * MM, (rearZ - 85) * MM),
        new THREE.Vector3(-420 * MM, 40 * MM, -45 * MM),
      ],
      2.3 * MM,
      CABLE_BLK,
    );
  }
  // USB-C Power cable dropping into rear desk grommet
  {
    const plug = new THREE.BoxGeometry(11 * MM, 6 * MM, 18 * MM);
    plug.translate(REAR_PORTS.usbPowerX * MM, portY, (rearZ - 10) * MM);
    cableParts.push(addColorAttr(prepGeo(plug), ...PLUG_GRY));
    addCable(
      [
        new THREE.Vector3(REAR_PORTS.usbPowerX * MM, portY, (rearZ - 18) * MM),
        new THREE.Vector3((REAR_PORTS.usbPowerX + 18) * MM, 2 * MM, (rearZ - 75) * MM),
        new THREE.Vector3((REAR_PORTS.usbPowerX + 35) * MM, -42 * MM, (rearZ - 140) * MM),
      ],
      2.2 * MM,
      CABLE_BLK,
    );
  }
  // Front 3.5mm headphone plug + coiled-looking cable looping along the right front edge toward the headphones
  {
    const fz = FLX4.depth * 0.5;
    const plug = new THREE.CylinderGeometry(4.2 * MM, 3.6 * MM, 18 * MM, 10);
    plug.rotateX(Math.PI / 2);
    plug.translate(REAR_PORTS.frontHeadphoneX * MM, 14 * MM, (fz + 10) * MM);
    cableParts.push(addColorAttr(prepGeo(plug), ...PLUG_GRY));
    addCable(
      [
        new THREE.Vector3(REAR_PORTS.frontHeadphoneX * MM, 14 * MM, (fz + 18) * MM),
        new THREE.Vector3(-15 * MM, -24 * MM, (fz + 52) * MM),
        new THREE.Vector3(120 * MM, -38 * MM, (fz + 58) * MM),
        new THREE.Vector3(280 * MM, -38 * MM, (fz + 38) * MM),
        new THREE.Vector3(385 * MM, -34 * MM, 65 * MM),
      ],
      2.1 * MM,
      CABLE_BLK,
    );
  }

  const cableGeo = mergeGeometries(cableParts, false);
  for (const p of cableParts) p.dispose();
  const cableMat = patchBoothMaterial(
    ctx.lighting,
    new THREE.MeshStandardMaterial({
      vertexColors: true,
      roughness: 0.62,
      metalness: 0.08,
    }),
    localUniforms,
    { haze: true, gain: 1.05 },
  );
  group.add(new THREE.Mesh(cableGeo, cableMat));

  // Pre-allocate update temporaries (zero per-frame allocations!)
  const knobAngleMax = (135 * Math.PI) / 180;
  const setKnob = (idx: number, val: number) => {
    const sp = knobSpecs[idx];
    dummy.position.set(sp.xMM * MM, mixTopY + 0.4 * MM, sp.zMM * MM);
    // Positive clockwise around -Y when looking down (+Y up -> negative Y rotation = clockwise!)
    dummy.rotation.set(0, -val * knobAngleMax, 0);
    dummy.scale.set(sp.rMM * MM, sp.hMM * MM, sp.rMM * MM);
    dummy.updateMatrix();
    knobInst.setMatrixAt(idx, dummy.matrix);
  };

  // Initialise static knobs once
  for (let i = 11; i < knobSpecs.length; i++) {
    const sp = knobSpecs[i];
    dummy.position.set(sp.xMM * MM, mixTopY + 0.4 * MM, sp.zMM * MM);
    dummy.rotation.set(0, -(sp.staticAngle ?? 0), 0);
    dummy.scale.set(sp.rMM * MM, sp.hMM * MM, sp.rMM * MM);
    dummy.updateMatrix();
    knobInst.setMatrixAt(i, dummy.matrix);
  }

  const updateFader = (idx: number, xMM: number, yM: number, zMM: number, wMM: number, hMM: number, dMM: number, rotY = 0) => {
    dummy.position.set(xMM * MM, yM, zMM * MM);
    dummy.rotation.set(0, rotY, 0);
    dummy.scale.set(wMM * MM, hMM * MM, dMM * MM);
    dummy.updateMatrix();
    faderInst.setMatrixAt(idx, dummy.matrix);
  };

  // Pad LED base colours (authentic vibrant FLX4 hot-cue palette per pad slot)
  const PAD_HUES: ReadonlyArray<[number, number, number]> = [
    [1.0, 0.28, 0.04], // orange
    [1.0, 0.56, 0.04], // amber
    [0.08, 0.85, 0.32], // emerald
    [0.1, 0.58, 1.0], // cyan-blue
    [0.95, 0.12, 0.22], // crimson
    [0.72, 0.16, 1.0], // violet
    [1.0, 0.72, 0.06], // gold
    [0.06, 0.88, 0.85], // teal
  ];

  const update = (smooth: SmoothedController, show: ShowState): void => {
    // 1. Jog wheel rotation
    jogGroups[0].rotation.y = -smooth.jogAngle[0];
    jogGroups[1].rotation.y = -smooth.jogAngle[1];

    // 2. Knobs (Channel 1 & 2 TRIM, HI, MID, LOW, CFX + FX DEPTH)
    setKnob(0, smooth.trim[0]);
    setKnob(1, smooth.hi[0]);
    setKnob(2, smooth.mid[0]);
    setKnob(3, smooth.low[0]);
    setKnob(4, smooth.filter[0]);
    setKnob(5, smooth.trim[1]);
    setKnob(6, smooth.hi[1]);
    setKnob(7, smooth.mid[1]);
    setKnob(8, smooth.low[1]);
    setKnob(9, smooth.filter[1]);
    setKnob(10, smooth.fxDepth * 2 - 1);
    knobInst.instanceMatrix.needsUpdate = true;

    // 3. Faders (0,1: tempo; 2,3: channel; 4: crossfader)
    for (const deck of [0, 1] as const) {
      const dx = deck === 0 ? 0 : FLX4.deckShiftX;
      const tempoZ = DECK1_LAYOUT.tempoZ + smooth.tempo[deck] * DECK1_LAYOUT.tempoTravel;
      updateFader(deck, DECK1_LAYOUT.tempoX + dx, deckTopY + 1.0 * MM, tempoZ, 16.5, 11.5, 10.5);

      const chZ = MIXER_LAYOUT.chFaderZ + (1 - smooth.fader[deck] * 2) * MIXER_LAYOUT.chFaderTravel;
      updateFader(2 + deck, MIXER_LAYOUT.chX[deck], mixTopY + 1.0 * MM, chZ, 19.5, 13.5, 11.2);
    }
    const xfX = smooth.crossfader * MIXER_LAYOUT.crossfaderTravel;
    updateFader(4, xfX, mixTopY + 1.0 * MM, MIXER_LAYOUT.crossfaderZ, 19.5, 13.5, 11.0, Math.PI / 2);
    faderInst.instanceMatrix.needsUpdate = true;

    // 4. Performance Pad Rims + Panel Spill (16 pads)
    const blinkSlow = Math.sin(show.time * Math.PI * 3.2) > 0 ? 1 : 0.08;
    const blackoutDim = 1 - show.blackout * 0.45; // Controller hardware stays dimly lit even in club blackout!

    for (const deck of [0, 1] as const) {
      const pads = smooth.pads[deck];
      for (let i = 0; i < 8; i++) {
        const idx = deck * 8 + i;
        const b = Math.max(0.06, pads[i]) * blackoutDim;
        const [r, g, bl] = PAD_HUES[i];
        const hdr = 0.25 + b * 3.6;
        tmpCol.setRGB(r * hdr, g * hdr, bl * hdr);
        padRimInst.setColorAt(idx, tmpCol);
        // Subtle panel spill proportional to brightness
        const sp = b * 0.16;
        tmpCol.setRGB(r * sp, g * sp, bl * sp);
        spillInst.setColorAt(idx, tmpCol);
      }
    }
    if (padRimInst.instanceColor) padRimInst.instanceColor.needsUpdate = true;

    // 5. Level Meters (2 channels x 5 segments) + Mode / CUE / MIDI bars
    let totalMeterGlow = 0;
    for (const ch of [0, 1] as const) {
      const deck = show.decks[ch];
      const baseLevel = deck.playing
        ? Math.min(1.0, (0.28 + 0.72 * show.level + 0.25 * show.kick) * Math.max(0.22, smooth.audible[ch]))
        : 0;
      totalMeterGlow += baseLevel;
      for (let seg = 0; seg < 5; seg++) {
        const threshold = (seg + 0.45) / 5.0;
        const lit = Math.min(1, Math.max(0, (baseLevel - (threshold - 0.14)) / 0.18));
        if (seg < 3) {
          // Crisp warm-emerald/white VU segments
          tmpCol.setRGB((0.12 + 0.35 * lit) * (0.1 + 3.2 * lit), (0.2 + 0.85 * lit) * (0.1 + 3.2 * lit), (0.08 + 0.22 * lit) * (0.1 + 3.2 * lit));
        } else if (seg === 3) {
          // Amber warning segment
          tmpCol.setRGB(0.06 + 3.6 * lit, 0.03 + 1.8 * lit, 0.01 + 0.12 * lit);
        } else {
          // Red peak clip segment
          tmpCol.setRGB(0.08 + 4.4 * lit, 0.01 + 0.24 * lit, 0.01 + 0.14 * lit);
        }
        barLedInst.setColorAt(ch * 5 + seg, tmpCol);
      }
    }
    // Pad mode LEDs: HOT CUE lit vivid red/orange, others dim standby
    for (const deck of [0, 1] as const) {
      for (let m = 0; m < 4; m++) {
        const active = m === 0 ? 1.0 : 0.12;
        tmpCol.setRGB(2.6 * active, 0.35 * active, 0.12 * active);
        barLedInst.setColorAt(10 + deck * 4 + m, tmpCol);
      }
    }
    // Channel 1 CUE, Channel 2 CUE, Master CUE
    const ch1Cue = show.decks[0].playing && smooth.audible[0] < 0.4 ? 1.0 : 0.18;
    const ch2Cue = show.decks[1].loaded && smooth.audible[1] < 0.5 ? 1.0 : 0.18;
    barLedInst.setColorAt(18, tmpCol.setRGB(2.8 * ch1Cue, 0.95 * ch1Cue, 0.1 * ch1Cue));
    barLedInst.setColorAt(19, tmpCol.setRGB(2.8 * ch2Cue, 0.95 * ch2Cue, 0.1 * ch2Cue));
    barLedInst.setColorAt(20, tmpCol.setRGB(2.6, 0.85, 0.1));
    // MIDI LED subtle blue-white heartbeat on beat
    const midiPulse = 0.35 + 1.6 * Math.exp(-show.beatPhase * 8);
    barLedInst.setColorAt(21, tmpCol.setRGB(0.35 * midiPulse, 0.72 * midiPulse, 1.3 * midiPulse));
    if (barLedInst.instanceColor) barLedInst.instanceColor.needsUpdate = true;

    // 6. Circular Ring LEDs (PLAY, CUE, SYNC, LOOP, FX ON/OFF, SMART, JOG RINGS)
    for (const deck of [0, 1] as const) {
      const d = show.decks[deck];
      // PLAY: solid green when playing, blinking green when loaded & stopped!
      const playOn = d.playing ? 1.0 : d.loaded ? blinkSlow : 0.04;
      ringLedInst.setColorAt(0 + deck, tmpCol.setRGB(0.18 * playOn, 3.8 * playOn, 0.65 * playOn));
      spillInst.setColorAt(16 + deck, tmpCol.setRGB(0.02 * playOn, 0.18 * playOn, 0.04 * playOn));

      // CUE: solid amber-orange when playing/loaded
      const cueOn = d.loaded ? (d.playing ? 0.55 : 1.0) : 0.05;
      ringLedInst.setColorAt(2 + deck, tmpCol.setRGB(3.6 * cueOn, 1.25 * cueOn, 0.08 * cueOn));
      spillInst.setColorAt(18 + deck, tmpCol.setRGB(0.16 * cueOn, 0.06 * cueOn, 0.01 * cueOn));

      // BEAT SYNC: warm white/amber when synced
      const syncOn = d.synced ? 1.0 : 0.08;
      ringLedInst.setColorAt(4 + deck, tmpCol.setRGB(2.6 * syncOn, 1.35 * syncOn, 0.35 * syncOn));

      // LOOP IN / OUT / 4 BEAT
      const loopGlow = d.looping ? 1.0 : 0.16;
      ringLedInst.setColorAt(6 + deck, tmpCol.setRGB(3.1 * loopGlow, 1.45 * loopGlow, 0.18 * loopGlow));
      ringLedInst.setColorAt(8 + deck, tmpCol.setRGB(3.1 * loopGlow, 1.45 * loopGlow, 0.18 * loopGlow));
      ringLedInst.setColorAt(10 + deck, tmpCol.setRGB(2.8 * (d.looping ? 1.0 : 0.08), 0.7 * (d.looping ? 1.0 : 0.08), 0.1));

      // Jog inner lit centre ring: subtle satin-white LED ring at rest, brightens vividly on touch!
      const touch = smooth.jogTouched[deck];
      const jogBase = d.playing ? 0.42 : d.loaded ? 0.16 : 0.04;
      const jBright = jogBase + touch * 2.4;
      ringLedInst.setColorAt(
        15 + deck,
        tmpCol.setRGB(
          (0.75 + 0.25 * show.palette.a.r) * jBright,
          (0.82 + 0.18 * show.palette.a.g) * jBright,
          (0.96 + 0.04 * show.palette.a.b) * jBright,
        ),
      );
      // Outer subtle platter touch highlight ring (only illuminates when jogTouched > 0!)
      ringLedInst.setColorAt(17 + deck, tmpCol.setRGB(0.9 * touch * 2.4, 1.4 * touch * 2.4, 2.2 * touch * 2.4));
    }

    // BEAT FX ON/OFF: iconic pulsing cyan-blue when fxOn, soft standby white-blue when off
    const fxBlink = smooth.fxOn > 0.5 ? (0.45 + 0.55 * (Math.sin(show.beat * Math.PI * 2) * 0.5 + 0.5)) * 3.8 : 0.22;
    ringLedInst.setColorAt(12, tmpCol.setRGB(0.28 * fxBlink, 1.15 * fxBlink, 2.4 * fxBlink));
    spillInst.setColorAt(20, tmpCol.setRGB(0.03 * fxBlink * 0.25, 0.12 * fxBlink * 0.25, 0.22 * fxBlink * 0.25));

    // SMART CFX & SMART FADER subtle standby LEDs
    const cfxLit = Math.abs(smooth.filter[0]) + Math.abs(smooth.filter[1]) > 0.1 ? 1.2 : 0.15;
    ringLedInst.setColorAt(13, tmpCol.setRGB(1.8 * cfxLit, 1.9 * cfxLit, 2.2 * cfxLit));
    ringLedInst.setColorAt(14, tmpCol.setRGB(0.22, 0.25, 0.3));
    if (ringLedInst.instanceColor) ringLedInst.instanceColor.needsUpdate = true;

    // Level meter spill glow
    const mg = Math.min(1, totalMeterGlow * 0.5) * 0.14;
    spillInst.setColorAt(21, tmpCol.setRGB(0.45 * mg, 0.9 * mg, 0.28 * mg));
    if (spillInst.instanceColor) spillInst.instanceColor.needsUpdate = true;
  };

  return {
    group,
    update,
    dispose() {
      textures.dispose();
      btnAtlas.dispose();
      glowTex.dispose();
      bodyGeo.dispose();
      bodyMat.dispose();
      metalGeo.dispose();
      metalMat.dispose();
      padGeo.dispose();
      padMat.dispose();
      capDecalGeo.dispose();
      capDecalMat.dispose();
      jogDimpleGeo.dispose();
      jogPlatterGeo.dispose();
      jogOuterMat.dispose();
      jogPlatterMat.dispose();
      knobGeo.dispose();
      knobMat.dispose();
      faderGeo.dispose();
      faderMat.dispose();
      padRimGeo.dispose();
      barLedGeo.dispose();
      ringLedGeo.dispose();
      ledMat.dispose();
      spillGeo.dispose();
      spillMat.dispose();
      cableGeo.dispose();
      cableMat.dispose();
    },
  };
}
