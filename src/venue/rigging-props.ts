/**
 * Builds all club rigging, sound system, stage architecture, crowd barrier, FOH island,
 * back bar (bottles, glowing shelves, taps, pendant lamps), 3D DROPROOM neon sign,
 * emergency exit signs, wall sconces, and mirror ball.
 */
import * as THREE from 'three';
import { VENUE } from '../core/venue';
import { DR_LIGHTING_PARS, MIRROR_BALL } from '../render/lighting';
import { GeoBuilder, flatColor, warehouseColor, type VertexColorFn } from './geo';

export interface RiggingBuckets {
  concrete: GeoBuilder;
  floor: GeoBuilder;
  steel: GeoBuilder;
  trussMetal: GeoBuilder;
  speakerCab: GeoBuilder;
  grille: GeoBuilder;
  subCone: GeoBuilder;
  archLed: GeoBuilder;
  warmGlow: GeoBuilder;
  neonTube: GeoBuilder;
  brass: GeoBuilder;
  hazardRamp: GeoBuilder;
  darkGlass: GeoBuilder;
}

const DARK_METAL: VertexColorFn = (x, y, z, nx, ny, nz, out) => {
  warehouseColor(x, y, z, nx, ny, nz, out);
  out.multiplyScalar(0.85);
};

const TRUSS_COLOR: VertexColorFn = (_x, _y, _z, _nx, _ny, _nz, out) => {
  out.setRGB(0.68, 0.7, 0.74);
};

const CAB_COLOR: VertexColorFn = (_x, _y, _z, _nx, _ny, _nz, out) => {
  out.setRGB(0.24, 0.24, 0.27);
};

/** Add a true 4-chord box truss with diagonal web lacing along X. */
function addBoxTrussX(b: GeoBuilder, x0: number, x1: number, y: number, z: number, size: number): void {
  const hs = size * 0.5;
  const rChord = 0.028, rWeb = 0.014;
  // 4 longitudinal chords
  for (const dy of [-hs, hs]) {
    for (const dz of [-hs, hs]) {
      b.addTube(x0, y + dy, z + dz, x1, y + dy, z + dz, rChord, 5, TRUSS_COLOR);
    }
  }
  // End frames + diagonal lacing bays
  const len = x1 - x0;
  const bays = Math.max(4, Math.round(len / (size * 1.15)));
  const step = len / bays;
  for (let i = 0; i <= bays; i++) {
    const x = x0 + i * step;
    if (i === 0 || i === bays || i % 4 === 0) {
      b.addTube(x, y - hs, z - hs, x, y + hs, z - hs, rWeb, 4, TRUSS_COLOR);
      b.addTube(x, y - hs, z + hs, x, y + hs, z + hs, rWeb, 4, TRUSS_COLOR);
      b.addTube(x, y - hs, z - hs, x, y - hs, z + hs, rWeb, 4, TRUSS_COLOR);
      b.addTube(x, y + hs, z - hs, x, y + hs, z + hs, rWeb, 4, TRUSS_COLOR);
    }
    if (i < bays) {
      const xn = x + step;
      const flip = (i & 1) === 0 ? 1 : -1;
      // Front & back faces
      b.addTube(x, y - hs * flip, z + hs, xn, y + hs * flip, z + hs, rWeb, 4, TRUSS_COLOR);
      b.addTube(x, y + hs * flip, z - hs, xn, y - hs * flip, z - hs, rWeb, 4, TRUSS_COLOR);
      // Top & bottom faces
      b.addTube(x, y + hs, z - hs * flip, xn, y + hs, z + hs * flip, rWeb, 4, TRUSS_COLOR);
      b.addTube(x, y - hs, z + hs * flip, xn, y - hs, z - hs * flip, rWeb, 4, TRUSS_COLOR);
    }
  }
}

/** Add a catenary cable loom hanging between two 3D points. */
function addCatenary(b: GeoBuilder, ax: number, ay: number, az: number, bx: number, by: number, bz: number, sag: number, radius: number, segs = 7): void {
  let px = ax, py = ay, pz = az;
  for (let i = 1; i <= segs; i++) {
    const t = i / segs;
    const x = ax + (bx - ax) * t;
    const z = az + (bz - az) * t;
    const y = ay + (by - ay) * t - 4 * sag * t * (1 - t);
    b.addTube(px, py, pz, x, y, z, radius, 4, DARK_METAL);
    px = x; py = y; pz = z;
  }
}

/** 3D stroke paths for the original "DROPROOM" neon tube sign (normalized x in 0..1, y in 0..1 per glyph). */
const NEON_STROKES: Record<string, Array<Array<[number, number]>>> = {
  D: [
    [[0.08, 0.04], [0.08, 0.96], [0.56, 0.96], [0.84, 0.78], [0.92, 0.5], [0.84, 0.22], [0.56, 0.04], [0.08, 0.04]],
  ],
  R: [
    [[0.08, 0.04], [0.08, 0.96], [0.62, 0.96], [0.86, 0.82], [0.86, 0.58], [0.62, 0.48], [0.12, 0.48]],
    [[0.52, 0.48], [0.9, 0.04]],
  ],
  O: [
    [[0.22, 0.96], [0.78, 0.96], [0.92, 0.76], [0.92, 0.24], [0.78, 0.04], [0.22, 0.04], [0.08, 0.24], [0.08, 0.76], [0.22, 0.96]],
  ],
  P: [
    [[0.08, 0.04], [0.08, 0.96], [0.66, 0.96], [0.9, 0.80], [0.9, 0.58], [0.66, 0.44], [0.12, 0.44]],
  ],
  M: [
    [[0.06, 0.04], [0.06, 0.96], [0.5, 0.36], [0.94, 0.96], [0.94, 0.04]],
  ],
};

function buildDroproomNeonSign(b: RiggingBuckets): void {
  const word = 'DROPROOM';
  const letterW = 0.66;
  const gap = 0.18;
  const letterH = 0.78;
  const totalW = word.length * letterW + (word.length - 1) * gap;
  const cx = 0;
  const cy = 3.55;
  const cz = -35.85; // Mounted prominently under back balcony fascia, facing the DJ (+Z)

  // Industrial dark steel cage frame behind the neon tubes + ceiling hanger rods
  const frameW = totalW + 0.75;
  const frameH = letterH + 0.36;
  b.steel.addBox(cx, cy + frameH * 0.5, cz - 0.08, frameW, 0.06, 0.06, DARK_METAL);
  b.steel.addBox(cx, cy - frameH * 0.5, cz - 0.08, frameW, 0.06, 0.06, DARK_METAL);
  b.steel.addBox(cx - frameW * 0.5, cy, cz - 0.08, 0.06, frameH, 0.06, DARK_METAL);
  b.steel.addBox(cx + frameW * 0.5, cy, cz - 0.08, 0.06, frameH, 0.06, DARK_METAL);
  // Horizontal backing rails & hanger rods to balcony soffit (y = 4.18)
  b.steel.addBox(cx, cy + 0.16, cz - 0.1, frameW - 0.1, 0.03, 0.03, DARK_METAL);
  b.steel.addBox(cx, cy - 0.16, cz - 0.1, frameW - 0.1, 0.03, 0.03, DARK_METAL);
  for (const hx of [-frameW * 0.42, 0, frameW * 0.42]) {
    b.steel.addTube(cx + hx, cy + frameH * 0.5, cz - 0.08, cx + hx, VENUE.balconyY - 0.42, cz - 0.08, 0.02, 4, DARK_METAL);
  }
  // Subtle dark acrylic backing plate behind neon so letters pop with high contrast from 36m away
  b.speakerCab.addBox(cx, cy, cz - 0.13, frameW - 0.08, frameH - 0.08, 0.03, flatColor(0.05, 0.05, 0.07));

  // Neon glass tubes + seamless bent corner joints + standoff pins
  const startX = cx - totalW * 0.5;
  const startY = cy - letterH * 0.5;
  const tubeR = 0.034;
  const cornerGeo = new THREE.SphereGeometry(tubeR * 1.03, 7, 5);
  const cornerMat = new THREE.Matrix4();
  for (let i = 0; i < word.length; i++) {
    const ch = word[i];
    const strokes = NEON_STROKES[ch];
    if (!strokes) continue;
    const ox = startX + i * (letterW + gap);
    for (const poly of strokes) {
      for (let p = 0; p < poly.length; p++) {
        const [px, py] = poly[p];
        const wx = ox + px * letterW, wy = startY + py * letterH;
        // Seamless bent-glass corner joint sphere at every vertex
        cornerMat.makeTranslation(wx, wy, cz);
        b.neonTube.addGeometry(cornerGeo, cornerMat, flatColor(1, 1, 1));
        if (p < poly.length - 1) {
          const [bx, by] = poly[p + 1];
          b.neonTube.addTube(
            wx, wy, cz,
            ox + bx * letterW, startY + by * letterH, cz,
            tubeR, 6, flatColor(1, 1, 1),
          );
        }
      }
      // Two insulator standoffs per letter
      const [sx, sy] = poly[0];
      b.steel.addTube(ox + sx * letterW, startY + sy * letterH, cz - 0.09, ox + sx * letterW, startY + sy * letterH, cz - 0.01, 0.012, 4, DARK_METAL);
    }
  }
  cornerGeo.dispose();
  // Neon underline bar & side accent brackets
  b.neonTube.addTube(cx - totalW * 0.5, cy - letterH * 0.5 - 0.11, cz, cx + totalW * 0.5, cy - letterH * 0.5 - 0.11, cz, 0.02, 5, flatColor(0.85, 0.9, 1));
}

export function buildRiggingAndProps(b: RiggingBuckets): void {
  const ceilY = VENUE.ceilingY;

  // ── 1. FOUR BOX TRUSSES WITH CHAIN MOTORS, SAFETY WIRES & CABLE LOOMS ──
  for (const tz of VENUE.trussZ) {
    addBoxTrussX(b.trussMetal, -VENUE.trussHalfW, VENUE.trussHalfW, VENUE.trussY, tz, 0.46);
    // 4 chain hoists + chain bags + safety wires per truss
    for (const hx of [-12.2, -4.4, 4.4, 12.2]) {
      // Chain motor housing at top of truss
      b.steel.addBox(hx, VENUE.trussY + 0.45, tz, 0.28, 0.36, 0.24, DARK_METAL);
      // Black cloth chain bag hanging beside motor
      b.speakerCab.addBox(hx + 0.18, VENUE.trussY + 0.18, tz, 0.14, 0.34, 0.14, CAB_COLOR);
      // Vertical hoist chain up to roof girder
      b.steel.addTube(hx, VENUE.trussY + 0.62, tz, hx, ceilY + 0.2, tz, 0.02, 4, DARK_METAL);
      // Angled bridle steel safety wire
      b.steel.addTube(hx, VENUE.trussY + 0.24, tz, hx + (hx < 0 ? -0.9 : 0.9), ceilY + 0.1, tz, 0.011, 4, DARK_METAL);
    }
    // Draped catenary cable looms from side cable trays to truss ends
    for (const side of [-1, 1] as const) {
      addCatenary(b.speakerCab, side * 18.2, 10.65, tz, side * (VENUE.trussHalfW - 0.5), VENUE.trussY + 0.18, tz, 0.72, 0.042, 7);
    }
  }

  // ── 2. STRUCTURAL SUPPORT FRAME FOR THE LED RING (leaves VENUE.ring LEDs to src/lights) ──
  const ring = VENUE.ring;
  const ringFrameY = ring.y + 0.26; // sits cleanly right above the LED ring plane so zero z-fighting with src/lights
  const ringSegs = 32;
  for (let i = 0; i < ringSegs; i++) {
    const a0 = (i / ringSegs) * Math.PI * 2;
    const a1 = ((i + 1) / ringSegs) * Math.PI * 2;
    const c0 = Math.cos(a0), s0 = Math.sin(a0);
    const c1 = Math.cos(a1), s1 = Math.sin(a1);
    const rOut = ring.r + 0.18;
    const rIn = ring.r - 0.18;
    // Upper outer & inner steel ring chords
    b.trussMetal.addTube(ring.x + c0 * rOut, ringFrameY + 0.14, ring.z + s0 * rOut, ring.x + c1 * rOut, ringFrameY + 0.14, ring.z + s1 * rOut, 0.032, 5, TRUSS_COLOR);
    b.trussMetal.addTube(ring.x + c0 * rIn, ringFrameY + 0.14, ring.z + s0 * rIn, ring.x + c1 * rIn, ringFrameY + 0.14, ring.z + s1 * rIn, 0.032, 5, TRUSS_COLOR);
    b.trussMetal.addTube(ring.x + c0 * rOut, ringFrameY - 0.08, ring.z + s0 * rOut, ring.x + c1 * rOut, ringFrameY - 0.08, ring.z + s1 * rOut, 0.026, 5, TRUSS_COLOR);
    // Radial cross-braces
    if (i % 2 === 0) {
      b.trussMetal.addTube(ring.x + c0 * rIn, ringFrameY + 0.14, ring.z + s0 * rIn, ring.x + c0 * rOut, ringFrameY + 0.14, ring.z + s0 * rOut, 0.022, 4, TRUSS_COLOR);
      b.trussMetal.addTube(ring.x + c0 * rOut, ringFrameY - 0.08, ring.z + s0 * rOut, ring.x + c0 * rIn, ringFrameY + 0.14, ring.z + s0 * rIn, 0.018, 4, TRUSS_COLOR);
    }
  }
  // 6 suspension cables + mini chain motors holding the LED ring frame from roof girders
  for (let i = 0; i < 6; i++) {
    const a = (i / 6) * Math.PI * 2 + Math.PI / 6;
    const hx = ring.x + Math.cos(a) * ring.r;
    const hz = ring.z + Math.sin(a) * ring.r;
    b.steel.addBox(hx, ringFrameY + 0.34, hz, 0.22, 0.28, 0.2, DARK_METAL);
    b.steel.addTube(hx, ringFrameY + 0.48, hz, hx, ceilY + 0.4, hz, 0.018, 4, DARK_METAL);
  }
  // Mirror ball ceiling mount rod at center of LED ring
  b.steel.addBox(ring.x, ceilY - 0.25, ring.z, 0.42, 0.32, 0.42, DARK_METAL);
  b.steel.addTube(ring.x, ceilY - 0.4, ring.z, ring.x, 8.45, ring.z, 0.028, 6, DARK_METAL);

  // ── 3. LINE-ARRAY SPEAKER HANGS AT VENUE.arrays ──
  const arr = VENUE.arrays; // x: 11.2, topY: 9.8, z: -2.6
  for (const side of [-1, 1] as const) {
    const ax = side * arr.x;
    const yaw = -side * 0.16; // Aim gently inward toward dancefloor center
    const cy = Math.cos(yaw), sy = Math.sin(yaw);

    // Steel fly bumper frame + dual hoist chains up to ceiling
    b.steel.addBox(ax, arr.topY, arr.z, 1.5, 0.18, 1.15, DARK_METAL, 0, yaw, 0);
    b.steel.addTube(ax, arr.topY + 0.1, arr.z - 0.35, ax, ceilY, arr.z - 0.35, 0.022, 4, DARK_METAL);
    b.steel.addTube(ax, arr.topY + 0.1, arr.z + 0.35, ax, ceilY, arr.z + 0.35, 0.022, 4, DARK_METAL);

    // 10 articulated line-array cabinets in an authentic J-curve hang
    let curY = arr.topY - 0.34;
    let curZ = arr.z;
    for (let k = 0; k < 10; k++) {
      // Progressive downward splay angle for classic J-curve coverage
      const pitch = 0.03 + k * k * 0.0055;
      const cabW = 1.38, cabH = 0.34, cabD = 0.72;
      b.speakerCab.addBox(ax, curY, curZ, cabW, cabH, cabD, CAB_COLOR, pitch, yaw, 0);
      // Front perforated speaker grille facing crowd (-Z local)
      const gOffZ = -cabD * 0.5 - 0.015;
      const gx = ax + gOffZ * sy;
      const gz = curZ + gOffZ * cy;
      b.grille.addBox(gx, curY, gz, cabW * 0.92, cabH * 0.82, 0.03, flatColor(0.65, 0.65, 0.7), pitch, yaw, 0, 1.5);
      // Side steel rigging link plates
      for (const sOff of [-cabW * 0.51, cabW * 0.51]) {
        b.steel.addBox(ax + sOff * cy, curY, curZ - sOff * sy, 0.04, cabH * 0.95, 0.16, TRUSS_COLOR, pitch, yaw, 0);
      }
      curY -= 0.37 * Math.cos(pitch);
      curZ += 0.37 * Math.sin(pitch) * 0.65;
    }
  }

  // ── 4. STAGE DECK, EDGE TRIM, LED STRIP, STAGE STAIRS, MONITORS & FLIGHT CASES ──
  const sY = VENUE.stageY;        // 1.4
  const sFront = VENUE.stageFrontZ; // -2.2
  const sBack = VENUE.stageBackZ;   // 5.6
  const sHW = VENUE.stageHalfW;     // 9.5
  const sDepth = sBack - sFront;    // 7.8
  const sMidZ = (sFront + sBack) * 0.5;

  // Main stage structure & dark matte phenolic anti-slip stage deck (distinct from glossy concrete floor!)
  b.concrete.addBox(0, (sY - 0.12) * 0.5, sMidZ, sHW * 2 - 0.08, sY - 0.12, sDepth - 0.08, warehouseColor, 0, 0, 0, 0.3);
  b.speakerCab.addGridPlane(0, sY + 0.004, sMidZ, sHW * 2, sDepth, 10, 6, 'y+', flatColor(0.24, 0.24, 0.28), 0.45);
  // Subtle stage deck 2m x 2m steel seam inlays
  for (let dx = -8; dx <= 8; dx += 2) {
    b.steel.addBox(dx, sY + 0.006, sMidZ, 0.018, 0.004, sDepth - 0.1, DARK_METAL);
  }
  for (let dz = -2; dz <= 4; dz += 2) {
    b.steel.addBox(0, sY + 0.006, dz, sHW * 2 - 0.1, 0.004, 0.018, DARK_METAL);
  }
  // Brushed steel stage edge nosing around front & sides
  b.steel.addBox(0, sY - 0.04, sFront - 0.02, sHW * 2 + 0.1, 0.1, 0.08, TRUSS_COLOR);
  b.steel.addBox(-sHW - 0.02, sY - 0.04, sMidZ, 0.08, 0.1, sDepth + 0.08, TRUSS_COLOR);
  b.steel.addBox(sHW + 0.02, sY - 0.04, sMidZ, 0.08, 0.1, sDepth + 0.08, TRUSS_COLOR);
  // Architectural LED strip recessed right under stage front nosing
  b.archLed.addBox(0, sY - 0.11, sFront - 0.045, sHW * 2 - 0.4, 0.045, 0.03, flatColor(1, 1, 1));

  // Stage flank access stairs (x = ±9.5..±10.9, z = 1.6..3.4)
  for (const side of [-1, 1] as const) {
    for (let st = 0; st < 6; st++) {
      const sy = ((st + 1) / 6) * sY;
      const sx = side * (sHW + 1.5 - st * 0.26);
      b.steel.addBox(sx, sy - 0.03, 2.5, 0.28, 0.06, 1.5, DARK_METAL);
    }
    b.steel.addTube(side * (sHW + 1.65), 0.95, 1.75, side * (sHW + 0.05), sY + 0.95, 1.75, 0.028, 5, DARK_METAL);
    b.steel.addTube(side * (sHW + 1.65), 0.95, 3.25, side * (sHW + 0.05), sY + 0.95, 3.25, 0.028, 5, DARK_METAL);
  }

  // Subwoofer stacks along stage front (y = 0..1.26, below stageY=1.4 so sightline is crystal clear!)
  // 8 heavy dual-18" folded-horn subs across stage front, with animated pumping cones in b.subCone!
  const subXs = [-8.1, -6.1, -4.1, -2.1, 2.1, 4.1, 6.1, 8.1];
  for (const sx of subXs) {
    const sz = sFront - 0.56;
    b.speakerCab.addBox(sx, 0.62, sz, 1.68, 1.24, 1.02, CAB_COLOR);
    // Matte dark protective top rubber strips & base skid (no shiny bright steel slabs!)
    b.speakerCab.addBox(sx, 1.25, sz, 1.66, 0.025, 1.0, flatColor(0.14, 0.14, 0.16));
    b.steel.addBox(sx, 0.04, sz, 1.7, 0.08, 1.04, DARK_METAL);
    // Front protective grille frame + recessed bass-reflex port
    b.grille.addBox(sx, 0.62, sz - 0.515, 1.56, 1.1, 0.02, flatColor(0.45, 0.45, 0.5), 0, 0, 0, 1.8);
    // Animated dual-18" subwoofer cones + excursion grille rings (pumped on kick in update!)
    for (const dx of [-0.41, 0.41]) {
      b.subCone.addBox(sx + dx, 0.62, sz - 0.53, 0.66, 0.66, 0.04, flatColor(0.42, 0.44, 0.50), 0, 0, 0, 1.4);
      // Inner dust cap highlight ring so kick excursion catches specular light visibly
      b.subCone.addBox(sx + dx, 0.62, sz - 0.555, 0.24, 0.24, 0.025, flatColor(0.75, 0.76, 0.82), 0, 0, 0, 1.4);
    }
  }
  // Center front-fill mini subs under the booth gap (x = -0.6, +0.6)
  for (const sx of [-0.68, 0.68]) {
    const sz = sFront - 0.45;
    b.speakerCab.addBox(sx, 0.42, sz, 1.15, 0.84, 0.82, CAB_COLOR);
    b.grille.addBox(sx, 0.42, sz - 0.415, 1.04, 0.72, 0.02, flatColor(0.55, 0.55, 0.6), 0, 0, 0, 1.8);
    b.subCone.addBox(sx, 0.42, sz - 0.43, 0.58, 0.58, 0.035, flatColor(0.55, 0.56, 0.62), 0, 0, 0, 1.4);
  }

  // DJ Stage Floor Wedge Monitors (positioned clear of center booth |x| < 2.2!)
  for (const side of [-1, 1] as const) {
    for (const [mx, mz, yaw] of [[side * 2.85, -0.55, -side * 0.48], [side * 3.85, -0.15, -side * 0.62]] as const) {
      b.speakerCab.addBox(mx, sY + 0.22, mz, 0.78, 0.44, 0.52, CAB_COLOR, -0.52, yaw, 0);
      b.grille.addBox(mx - side * 0.04, sY + 0.34, mz + 0.12, 0.7, 0.38, 0.025, flatColor(0.6, 0.6, 0.65), -0.52, yaw, 0, 1.8);
    }
    // Side-fill speaker stacks tucked near LED wall wings (keeps side camera [8.4, 3.5, 2.6] completely clear!)
    b.speakerCab.addBox(side * 6.8, sY + 0.48, 3.5, 0.95, 0.96, 0.82, CAB_COLOR, 0, -side * 0.45, 0);
    b.speakerCab.addBox(side * 6.8, sY + 1.38, 3.5, 0.82, 0.82, 0.68, CAB_COLOR, 0, -side * 0.45, 0);
    b.grille.addBox(side * 6.62, sY + 1.38, 3.16, 0.74, 0.72, 0.03, flatColor(0.6, 0.6, 0.65), 0, -side * 0.45, 0, 1.8);
  }

  // Touring Flight Cases stacked at backstage flanks & under-wings (low near side cam so view stays sweeping)
  const cases: Array<[number, number, number, number, number, number, number]> = [
    [-8.1, sY + 0.45, 2.2, 1.35, 0.9, 0.75, 0.14],
    [-8.2, sY + 1.18, 2.2, 1.1, 0.55, 0.62, -0.06],
    [-8.0, sY + 0.4, 3.8, 1.2, 0.8, 0.8, -0.1],
    [8.2, sY + 0.42, 4.1, 1.3, 0.84, 0.78, -0.18],
    [8.2, sY + 1.05, 4.1, 0.95, 0.46, 0.65, 0.08],
    [-12.8, 0.46, 3.2, 1.5, 0.92, 0.85, 0.22],
    [13.0, 0.46, 3.1, 1.45, 0.92, 0.85, -0.15],
  ];
  for (const [cx, cy, cz, sx, sy, sz, ry] of cases) {
    b.speakerCab.addBox(cx, cy, cz, sx, sy, sz, CAB_COLOR, 0, ry, 0);
    // Silver aluminum extrusion trim strips along top & bottom edges
    b.trussMetal.addBox(cx, cy + sy * 0.5, cz, sx + 0.03, 0.045, sz + 0.03, TRUSS_COLOR, 0, ry, 0);
    b.trussMetal.addBox(cx, cy - sy * 0.5, cz, sx + 0.03, 0.045, sz + 0.03, TRUSS_COLOR, 0, ry, 0);
    b.trussMetal.addBox(cx, cy, cz, sx + 0.035, 0.04, sz + 0.035, TRUSS_COLOR, 0, ry, 0);
  }

  // ── 5. CROWD BARRIER (MOJO BARRICADE) AT VENUE.barrierZ (-3.7m) ──
  const barZ = VENUE.barrierZ;
  const barSpan = 29.0; // x = -14.5..+14.5
  const panelCount = 24;
  const panelW = barSpan / panelCount;
  // Base treadplate deck extending into pit & crowd side
  b.steel.addBox(0, 0.025, barZ + 0.25, barSpan, 0.05, 1.05, DARK_METAL);
  // Curved top safety rail (y = 1.18)
  b.trussMetal.addTube(-barSpan * 0.5, 1.18, barZ, barSpan * 0.5, 1.18, barZ, 0.055, 8, TRUSS_COLOR);
  // Main perforated barricade front wall (clean dark matte aluminum/mesh, no stretched shiny bumps)
  b.grille.addBox(0, 0.62, barZ + 0.04, barSpan, 1.12, 0.06, flatColor(0.32, 0.34, 0.38), 0.08, 0, 0, 1.4);
  // Security step rail on the pit side (+Z) + diagonal bracing struts per panel
  b.steel.addBox(0, 0.36, barZ + 0.42, barSpan, 0.05, 0.22, DARK_METAL);
  for (let i = 0; i <= panelCount; i++) {
    const px = -barSpan * 0.5 + i * panelW;
    b.steel.addBox(px, 0.6, barZ + 0.06, 0.05, 1.15, 0.1, DARK_METAL);
    b.steel.addTube(px, 1.05, barZ + 0.08, px, 0.05, barZ + 0.72, 0.025, 5, DARK_METAL);
  }

  // ── 6. CABLE RAMPS & TAPED CABLES FROM STAGE TO FOH ──
  // Heavy yellow/black cable protector ramp running cleanly from stage front (-2.2) to FOH (-23.2) along x = 0.2
  const rampStartZ = -2.2, rampEndZ = -23.0;
  const rampLen = Math.abs(rampEndZ - rampStartZ);
  b.hazardRamp.addBox(0.0, 0.032, (rampStartZ + rampEndZ) * 0.5, 0.48, 0.064, rampLen, flatColor(0.95, 0.95, 0.95), 0, 0, 0, 1.1);
  // Sloped rubber side aprons of the cable ramp
  b.speakerCab.addBox(-0.29, 0.018, (rampStartZ + rampEndZ) * 0.5, 0.12, 0.036, rampLen, CAB_COLOR, 0, 0, 0.35);
  b.speakerCab.addBox(0.29, 0.018, (rampStartZ + rampEndZ) * 0.5, 0.12, 0.036, rampLen, CAB_COLOR, 0, 0, -0.35);
  // Gaffer-taped power & XLR snakes running across the pit floor & side aisles
  for (const [ax, az, bx, bz] of [
    [-8.5, -2.6, -15.8, -6.5],
    [8.5, -2.6, 15.8, -6.5],
    [-4.2, -2.9, 4.2, -2.9],
    [-2.4, -2.4, -0.3, -3.5],
    [2.4, -2.4, 0.3, -3.5],
  ] as const) {
    b.speakerCab.addTube(ax, 0.02, az, bx, 0.02, bz, 0.032, 5, flatColor(0.18, 0.18, 0.2));
  }

  // ── 7. FRONT-OF-HOUSE (FOH) DESK ISLAND AT z = -24 ──
  const fohZ = -24.0;
  const fohW = 3.4, fohD = 2.0, fohRoofY = 2.68;
  // Raised dark stage-deck platform
  b.concrete.addBox(0, 0.09, fohZ, fohW + 0.2, 0.18, fohD + 0.2, warehouseColor);
  // Perimeter crowd guard railing around FOH island
  for (const side of [-1, 1] as const) {
    b.steel.addBox(side * (fohW * 0.5), 0.65, fohZ, 0.06, 1.1, fohD, DARK_METAL);
  }
  b.steel.addBox(0, 0.65, fohZ + fohD * 0.5, fohW, 1.1, 0.06, DARK_METAL);
  b.steel.addBox(0, 0.65, fohZ - fohD * 0.5, fohW, 1.1, 0.06, DARK_METAL);

  // 4 corner truss posts + slim mini roof canopy (y = 2.68, stays well below DJ sightlines to back bar/neon!)
  for (const sx of [-1, 1] as const) {
    for (const sz of [-1, 1] as const) {
      b.trussMetal.addTube(sx * (fohW * 0.48), 0.18, fohZ + sz * (fohD * 0.46), sx * (fohW * 0.48), fohRoofY, fohZ + sz * (fohD * 0.46), 0.042, 6, TRUSS_COLOR);
    }
  }
  b.trussMetal.addBox(0, fohRoofY, fohZ, fohW + 0.3, 0.16, fohD + 0.3, TRUSS_COLOR);
  b.speakerCab.addBox(0, fohRoofY + 0.1, fohZ, fohW + 0.36, 0.05, fohD + 0.36, CAB_COLOR);

  // Lighting + audio FOH console desk inside enclosure
  b.speakerCab.addBox(0, 0.62, fohZ + 0.25, 2.4, 0.88, 0.78, CAB_COLOR);
  b.steel.addBox(0, 1.09, fohZ + 0.25, 2.48, 0.06, 0.84, DARK_METAL);
  // Glowing console fader strip
  b.archLed.addBox(0, 1.135, fohZ + 0.05, 1.9, 0.02, 0.08, flatColor(0.7, 0.85, 1));
  // Subtle warm under-canopy task light bar
  b.warmGlow.addBox(0, fohRoofY - 0.1, fohZ + 0.2, 1.2, 0.04, 0.06, flatColor(0.8, 0.6, 0.35));

  // ── 8. BACK BAR UNDER BACK BALCONY (z = -38.4..-41.8, x = -11..+11) ──
  const barFrontZ = -38.4;
  const barBackZ = -41.55;
  const barW = 21.0;

  // Main bar counter masonry + dark concrete/stone overhang top + brass foot rail + warm toe-kick glow
  b.concrete.addBox(0, 0.54, barFrontZ, barW, 1.08, 0.78, warehouseColor, 0, 0, 0, 0.35);
  b.speakerCab.addBox(0, 1.11, barFrontZ + 0.08, barW + 0.24, 0.08, 0.98, flatColor(0.28, 0.25, 0.24));
  // Bar return ends
  for (const side of [-1, 1] as const) {
    b.concrete.addBox(side * (barW * 0.5 - 0.35), 0.54, (barFrontZ + barBackZ) * 0.5, 0.7, 1.08, Math.abs(barBackZ - barFrontZ), warehouseColor);
  }
  b.brass.addTube(-barW * 0.48, 0.22, barFrontZ + 0.54, barW * 0.48, 0.22, barFrontZ + 0.54, 0.026, 6, flatColor(0.95, 0.8, 0.48));
  b.warmGlow.addBox(0, 0.08, barFrontZ + 0.41, barW - 0.4, 0.06, 0.04, flatColor(1, 0.65, 0.28));
  // Warm under-bar counter lip LED
  b.warmGlow.addBox(0, 1.04, barFrontZ + 0.43, barW - 0.3, 0.04, 0.03, flatColor(1, 0.68, 0.3));

  // Beer & cocktail tap towers along the bar counter (chrome/brass T-towers)
  for (const tx of [-6.8, -2.4, 2.4, 6.8]) {
    b.brass.addTube(tx, 1.15, barFrontZ + 0.05, tx, 1.62, barFrontZ + 0.05, 0.045, 8, flatColor(0.95, 0.82, 0.52));
    b.brass.addBox(tx, 1.62, barFrontZ + 0.05, 0.56, 0.09, 0.1, flatColor(0.95, 0.82, 0.52));
    for (let tap = -1; tap <= 1; tap++) {
      b.steel.addTube(tx + tap * 0.18, 1.62, barFrontZ + 0.08, tx + tap * 0.18, 1.80, barFrontZ + 0.12, 0.014, 5, DARK_METAL);
    }
  }

  // Glowing back-bar shelving unit (rich moody amber backlit strips so bottles read in crisp silhouette!)
  const shelfW = 19.4;
  b.speakerCab.addBox(0, 0.52, barBackZ, shelfW, 1.04, 0.62, CAB_COLOR);
  // Dark wood/slate back wall behind bar shelves for high contrast against amber uplighting
  b.speakerCab.addBox(0, 2.45, barBackZ - 0.24, shelfW + 0.4, 2.95, 0.08, flatColor(0.10, 0.08, 0.08));
  const shelfYs = [1.22, 1.88, 2.54, 3.20];
  for (const sy of shelfYs) {
    // Dark metal shelf frame
    b.steel.addBox(0, sy, barBackZ, shelfW, 0.065, 0.52, DARK_METAL);
    // Warm amber uplight trough along the back of each shelf (gives atmospheric gradient instead of flat yellow wall!)
    b.warmGlow.addBox(0, sy + 0.16, barBackZ - 0.18, shelfW - 0.6, 0.20, 0.03, flatColor(0.82, 0.34, 0.07));
    // Thin warm LED lip lighting the bottle bases
    b.warmGlow.addBox(0, sy + 0.038, barBackZ + 0.06, shelfW - 0.5, 0.022, 0.09, flatColor(0.95, 0.48, 0.12));
  }
  // Vertical shelf dividers & dark crown fascia
  for (let dx = -9.6; dx <= 9.61; dx += 3.2) {
    b.steel.addBox(dx, 2.38, barBackZ, 0.12, 2.75, 0.56, DARK_METAL);
  }
  b.steel.addBox(0, 3.82, barBackZ, shelfW + 0.3, 0.18, 0.58, DARK_METAL);

  // 7 Industrial spun-metal pendant lamps + hanging wrought-iron overhead glassware rack
  for (let i = -3; i <= 3; i++) {
    const px = i * 2.85;
    const py = 3.28;
    // Cord from balcony underside (4.18) down to shade
    b.steel.addTube(px, VENUE.balconyY - 0.42, barFrontZ + 0.1, px, py + 0.16, barFrontZ + 0.1, 0.012, 4, DARK_METAL);
    // Dome metal shade
    b.steel.addTube(px, py + 0.18, barFrontZ + 0.1, px, py - 0.04, barFrontZ + 0.1, 0.07, 10, DARK_METAL, 0.24);
    // Warm glowing Edison filament bulb underneath shade
    b.warmGlow.addBox(px, py - 0.07, barFrontZ + 0.1, 0.11, 0.13, 0.11, flatColor(1.0, 0.74, 0.38));
  }
  // Bar stools silhouetted along the front of the bar counter (z = -37.55, well behind floor crowd backZ = -33.5)
  for (let i = -5; i <= 5; i++) {
    if (Math.abs(i) === 1) continue; // slight natural irregular spacing
    const sx = i * 1.75 + Math.sin(i * 4.3) * 0.12;
    const sz = barFrontZ + 0.92;
    b.steel.addTube(sx, 0.0, sz, sx, 0.72, sz, 0.028, 6, DARK_METAL);
    b.steel.addBox(sx, 0.02, sz, 0.38, 0.04, 0.38, DARK_METAL);
    b.brass.addTube(sx - 0.15, 0.24, sz, sx + 0.15, 0.24, sz, 0.012, 5, flatColor(0.9, 0.75, 0.42));
    b.speakerCab.addBox(sx, 0.76, sz, 0.36, 0.08, 0.36, flatColor(0.24, 0.14, 0.10));
  }

  // ── 9. ORIGINAL 3D "DROPROOM" NEON SIGN ──
  buildDroproomNeonSign(b);

  // ── 10. INDUSTRIAL WARM CAGED WALL SCONCES UNDER SIDE BALCONIES & STAIRS ──
  for (const side of [-1, 1] as const) {
    for (const sz of [-4, -11, -18, -25, -32, -38]) {
      const wx = side * (VENUE.roomHalfW - 0.18);
      const wy = 3.05;
      b.steel.addBox(wx, wy, sz, 0.14, 0.36, 0.2, DARK_METAL);
      b.warmGlow.addBox(wx - side * 0.06, wy, sz, 0.08, 0.24, 0.13, flatColor(1.0, 0.62, 0.22));
    }
  }
}

/** Build instanced glass liquor bottles for the 4 back-bar tiers (1 single draw call!). */
export function buildBarBottles(lighting: import('../render/lighting').StageLighting): THREE.InstancedMesh {
  // Lathe bottle silhouette: base -> body -> shoulder -> neck -> cap
  const pts = [
    new THREE.Vector2(0.0, 0.0),
    new THREE.Vector2(0.062, 0.0),
    new THREE.Vector2(0.062, 0.24),
    new THREE.Vector2(0.030, 0.32),
    new THREE.Vector2(0.022, 0.43),
    new THREE.Vector2(0.026, 0.46),
    new THREE.Vector2(0.0, 0.46),
  ];
  const geo = new THREE.LatheGeometry(pts, 8);
  const mat = lighting.patch(
    new THREE.MeshStandardMaterial({
      color: 0xffffff,
      roughness: 0.12,
      metalness: 0.18,
      emissive: new THREE.Color(0.08, 0.03, 0.01),
      emissiveIntensity: 0.3,
    }),
    { haze: true, gain: 0.9 },
  );

  const shelfYs = [1.25, 1.91, 2.57, 3.23];
  const barBackZ = -41.52;
  const count = 160;
  const mesh = new THREE.InstancedMesh(geo, mat, count);
  const dummy = new THREE.Object3D();
  const col = new THREE.Color();
  const palette = [
    new THREE.Color(0.55, 0.26, 0.06), // amber whiskey
    new THREE.Color(0.12, 0.42, 0.16), // emerald gin/chartreuse
    new THREE.Color(0.68, 0.72, 0.78), // clear vodka/tequila
    new THREE.Color(0.48, 0.08, 0.12), // dark ruby aperitif
    new THREE.Color(0.14, 0.24, 0.52), // cobalt bottle
  ];

  let idx = 0;
  for (let row = 0; row < shelfYs.length; row++) {
    const perRow = count / shelfYs.length;
    for (let i = 0; i < perRow; i++) {
      const h1 = Math.abs(Math.sin((idx + 1) * 127.1 + row * 31.7) * 43758.5453) % 1;
      const h2 = Math.abs(Math.sin((idx + 1) * 269.5 + row * 17.3) * 43758.5453) % 1;
      const x = -9.1 + (i / (perRow - 1)) * 18.2 + (h1 - 0.5) * 0.14;
      // Skip right on vertical divider posts
      const z = barBackZ + (h2 - 0.5) * 0.16;
      const scaleY = 0.78 + h1 * 0.52;
      const scaleXZ = 0.8 + h2 * 0.42;
      dummy.position.set(x, shelfYs[row], z);
      dummy.scale.set(scaleXZ, scaleY, scaleXZ);
      dummy.rotation.y = h1 * Math.PI * 2;
      dummy.updateMatrix();
      mesh.setMatrixAt(idx, dummy.matrix);
      col.copy(palette[idx % palette.length]);
      mesh.setColorAt(idx, col);
      idx++;
    }
  }
  mesh.instanceMatrix.needsUpdate = true;
  if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
  return mesh;
}

/** Build the faceted disco mirror ball at the center of the LED ring. */
export function buildMirrorBall(lighting: import('../render/lighting').StageLighting): THREE.Mesh<THREE.BufferGeometry, THREE.ShaderMaterial> {
  // square mirror tiles on latitude rows, each one flat, with dark grout between them
  const RADIUS = 0.6, ROWS = 26;
  const position: number[] = [], normal: number[] = [], seed: number[] = [];
  const quad = (corners: THREE.Vector3[], n: THREE.Vector3, id: number) => {
    for (const k of [0, 1, 2, 0, 2, 3]) { position.push(...corners[k].toArray()); normal.push(n.x, n.y, n.z); seed.push(id); }
  };
  const at = (lat: number, lon: number, r: number) => new THREE.Vector3(Math.cos(lat) * Math.sin(lon) * r, Math.sin(lat) * r, Math.cos(lat) * Math.cos(lon) * r);
  const rowAngle = Math.PI / ROWS;
  for (let row = 0; row < ROWS; row++) {
    const lat = -Math.PI / 2 + (row + 0.5) * rowAngle;
    const count = Math.max(4, Math.round((Math.cos(lat) * 2 * Math.PI) / rowAngle));
    const dLat = rowAngle * 0.455, dLon = (Math.PI / count) * 0.91;
    for (let k = 0; k < count; k++) {
      const lon = ((k + (row % 2) * 0.5) / count) * Math.PI * 2;
      const id = Math.abs(Math.sin(row * 127.1 + k * 311.7) * 43758.5453) % 1;
      // hand-glued tiles are never perfectly aligned
      const n = at(lat + (id - 0.5) * 0.035, lon + (((id * 7.3) % 1) - 0.5) * 0.035, 1);
      quad([at(lat - dLat, lon - dLon, RADIUS), at(lat - dLat, lon + dLon, RADIUS), at(lat + dLat, lon + dLon, RADIUS), at(lat + dLat, lon - dLon, RADIUS)], n, id);
    }
  }
  const core = new THREE.IcosahedronGeometry(RADIUS * 0.985, 4);
  const p = core.getAttribute('position'), n = core.getAttribute('normal');
  for (let i = 0; i < p.count; i++) { position.push(p.getX(i), p.getY(i), p.getZ(i)); normal.push(n.getX(i), n.getY(i), n.getZ(i)); seed.push(-1); }
  core.dispose();
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(position, 3));
  geo.setAttribute('normal', new THREE.Float32BufferAttribute(normal, 3));
  geo.setAttribute('seed', new THREE.Float32BufferAttribute(seed, 1));

  const mat = new THREE.ShaderMaterial({
    uniforms: { ...lighting.uniforms, uGlow: { value: new THREE.Color() }, uTwinkle: { value: 0 } },
    vertexShader: /* glsl */ `
      attribute float seed;
      varying vec3 vWorld;
      varying vec3 vN;
      varying float vSeed;
      void main() {
        vec4 w = modelMatrix * vec4(position, 1.0);
        vWorld = w.xyz;
        vN = normalize(mat3(modelMatrix) * normal);
        vSeed = seed;
        gl_Position = projectionMatrix * viewMatrix * w;
      }`,
    fragmentShader: /* glsl */ `
      ${DR_LIGHTING_PARS}
      uniform vec3 uGlow;
      uniform float uTwinkle;
      varying vec3 vWorld;
      varying vec3 vN;
      varying float vSeed;
      float lamp(vec3 r, vec3 dir, float size) { return smoothstep(size, 1.0, dot(r, normalize(dir))); }
      void main() {
        vec3 c = vec3(0.004);
        if (vSeed > -0.5) {
          vec3 v = normalize(cameraPosition - vWorld);
          vec3 r = reflect(-v, vN);
          // what a mirror sees in a club: a dark room, the crowd glow below and a few bright lamps
          c = uDrEnvTint * (0.05 + 0.10 * smoothstep(0.2, -0.9, r.y)) + vec3(0.006, 0.007, 0.010);
          c += uDrWash[0] * lamp(r, vec3(0.0, 0.25, 1.0), 0.86) * 1.6;
          c += uDrWash[1] * lamp(r, vec3(0.1, 0.05, -1.0), 0.90) * 2.2;
          c += uDrWash[2] * lamp(r, vec3(-1.0, -0.1, 0.15), 0.90) * 2.2;
          c += uDrWash[3] * lamp(r, vec3(1.0, -0.1, 0.15), 0.90) * 2.2;
          c += uDrWash[4] * lamp(r, vec3(0.2, 1.0, 0.1), 0.92) * 2.0;
          c += uDrStrobe * lamp(r, vec3(0.3, 0.4, 0.8), 0.80) * 2.0;
          // the two spots that aim at the ball
          c += uGlow * (lamp(r, vec3(-0.75, 0.12, 0.66), 0.965) + lamp(r, vec3(0.75, 0.12, 0.66), 0.965)) * 14.0;
          // single tiles flash as the ball turns
          float flash = fract(vSeed * 37.0 + uTwinkle * (0.6 + vSeed));
          c += uGlow * smoothstep(0.045, 0.0, abs(flash - 0.5)) * 7.0;
          c *= 0.75 + 0.25 * fract(vSeed * 91.0);
        }
        gl_FragColor = vec4(drApplyHaze(c, vWorld), 1.0);
      }`,
  });
  const ball = new THREE.Mesh(geo, mat);
  ball.position.copy(MIRROR_BALL);
  return ball;
}
