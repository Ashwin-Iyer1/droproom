/**
 * Builds the converted industrial warehouse shell:
 * - Concrete dado + weathered brick upper walls in framed structural bays
 * - Riveted steel H-columns, pitched saw-tooth roof trusses, purlins & corrugated deck
 * - Blacked-out factory skylights & upper factory windows
 * - Overhead HVAC ventilation ducts, conduit pipes & cable trays
 * - Side balconies and back balcony (exact VENUE coordinates) with railings, smoked glass panels & stairs
 */
import { VENUE } from '../core/venue';
import { GeoBuilder, flatColor, warehouseColor, type VertexColorFn } from './geo';

export interface ShellBuckets {
  brick: GeoBuilder;
  concrete: GeoBuilder;
  floor: GeoBuilder;
  steel: GeoBuilder;
  corrugated: GeoBuilder;
  darkGlass: GeoBuilder;
  archLed: GeoBuilder;
}

const STEEL_COLOR: VertexColorFn = (x, y, z, nx, ny, nz, out) => {
  warehouseColor(x, y, z, nx, ny, nz, out);
  out.multiplyScalar(0.92);
};

const FLOOR_COLOR: VertexColorFn = (x, y, z, _nx, _ny, _nz, out) => {
  // Darken outer edges near walls and under balconies; slight wear brightening along center dance path
  const edgeX = Math.max(0, (Math.abs(x) - 13) / 7);
  const backUnder = z < -34.5 ? Math.min(1, (-34.5 - z) / 5) : 0;
  const centerWear = Math.exp(-(x * x) / 140) * 0.14;
  const stain = 0.88 + 0.12 * Math.sin(x * 0.37 + z * 0.23) * Math.cos(x * 0.19 - z * 0.41);
  const v = (0.86 + centerWear) * (1 - 0.34 * edgeX) * (1 - 0.25 * backUnder) * stain;
  out.setRGB(v, v * 0.99, v * 1.02);
};

export function buildWarehouseShell(b: ShellBuckets): void {
  const W = VENUE.roomHalfW;       // 20
  const frontZ = VENUE.roomFrontZ; // 7.5
  const backZ = VENUE.roomBackZ;   // -42
  const ceilY = VENUE.ceilingY;    // 12.5
  const depth = frontZ - backZ;    // 49.5
  const midZ = (frontZ + backZ) * 0.5;
  const dadoH = 2.3;

  // ── 1. MAIN DANCEFLOOR (subdivided so vertex-color wear & edge AO interpolate smoothly) ──
  b.floor.addGridPlane(0, 0, midZ, W * 2, depth, 24, 30, 'y+', FLOOR_COLOR, 0.16);

  // ── 2. PERIMETER WALLS: Concrete dado (0..2.3m) + Recessed brick upper walls (2.3..ceilY) ──
  // Left wall (x = -W, facing +X) and Right wall (x = +W, facing -X)
  for (const side of [-1, 1] as const) {
    const x = side * W;
    const axis = side < 0 ? 'x+' : 'x-';
    // Lower board-marked concrete dado
    b.concrete.addGridPlane(x, dadoH * 0.5, midZ, depth, dadoH, 24, 4, axis, warehouseColor, 0.25);
    // Chamfered concrete dado cap ledge projecting slightly inward
    b.concrete.addBox(x - side * 0.12, dadoH + 0.06, midZ, 0.24, 0.14, depth, warehouseColor, 0, 0, 0, 0.35);
    // Upper brick wall
    const upperH = ceilY - dadoH + 0.8;
    b.brick.addGridPlane(x, dadoH + upperH * 0.5, midZ, depth, upperH, 28, 8, axis, warehouseColor, 0.32);

    // Horizontal steel tie-beam along side walls at balcony & eaves height
    b.steel.addBox(x - side * 0.18, ceilY - 0.35, midZ, 0.36, 0.48, depth, STEEL_COLOR, 0, 0, 0, 0.4);
    b.steel.addBox(x - side * 0.14, 7.1, midZ, 0.28, 0.22, depth, STEEL_COLOR, 0, 0, 0, 0.4);
  }

  // Back wall (z = backZ, facing +Z) & Front wall behind LED wall (z = frontZ, facing -Z)
  b.concrete.addGridPlane(0, dadoH * 0.5, backZ, W * 2, dadoH, 20, 4, 'z+', warehouseColor, 0.25);
  b.concrete.addBox(0, dadoH + 0.06, backZ + 0.12, W * 2, 0.14, 0.24, warehouseColor, 0, 0, 0, 0.35);
  b.brick.addGridPlane(0, dadoH + (ceilY - dadoH + 0.8) * 0.5, backZ, W * 2, ceilY - dadoH + 0.8, 22, 8, 'z+', warehouseColor, 0.32);

  b.concrete.addGridPlane(0, dadoH * 0.5, frontZ, W * 2, dadoH, 20, 4, 'z-', warehouseColor, 0.25);
  b.brick.addGridPlane(0, dadoH + (ceilY - dadoH + 0.8) * 0.5, frontZ, W * 2, ceilY - dadoH + 0.8, 22, 8, 'z-', warehouseColor, 0.32);

  // ── 3. STRUCTURAL BAYS: Riveted steel H-columns, concrete pilasters, upper factory windows ──
  const bayZs = [6.5, -0.5, -7.5, -14.5, -21.5, -28.5, -35.5, -41.6];
  for (let i = 0; i < bayZs.length; i++) {
    const bz = bayZs[i];
    for (const side of [-1, 1] as const) {
      const cx = side * (W - 0.34);
      // Heavy concrete base plinth
      b.concrete.addBox(cx, 1.15, bz, 0.72, 2.3, 0.72, warehouseColor, 0, 0, 0, 0.35);
      // Riveted steel H-column (web + two flanges)
      b.steel.addBox(cx, ceilY * 0.5, bz, 0.52, ceilY, 0.14, STEEL_COLOR, 0, 0, 0, 0.5);
      b.steel.addBox(cx, ceilY * 0.5, bz - 0.22, 0.58, ceilY, 0.08, STEEL_COLOR, 0, 0, 0, 0.5);
      b.steel.addBox(cx, ceilY * 0.5, bz + 0.22, 0.58, ceilY, 0.08, STEEL_COLOR, 0, 0, 0, 0.5);
      // Angled steel haunch gusset at top of column
      b.steel.addTube(cx - side * 0.2, ceilY - 2.0, bz, cx - side * 2.1, ceilY - 0.35, bz, 0.09, 6, STEEL_COLOR);
    }

    // Blocked-out industrial warehouse windows high on side walls between bays
    if (i < bayZs.length - 1) {
      const wz = (bz + bayZs[i + 1]) * 0.5;
      const winW = 4.6, winH = 3.2, winY = 9.0;
      for (const side of [-1, 1] as const) {
        const wx = side * (W - 0.14);
        // Dark reflective blacked-out window backing glass
        b.darkGlass.addBox(wx + side * 0.04, winY, wz, 0.06, winH, winW, flatColor(0.25, 0.28, 0.34));
        // Concrete structural lintel & sloped sill framing each factory window
        b.concrete.addBox(wx - side * 0.14, winY + winH * 0.5 + 0.18, wz, 0.34, 0.24, winW + 0.55, warehouseColor, 0, 0, 0, 0.35);
        b.concrete.addBox(wx - side * 0.16, winY - winH * 0.5 - 0.14, wz, 0.38, 0.18, winW + 0.55, warehouseColor, 0, 0, 0, 0.35);
        // Outer heavy steel frame
        b.steel.addBox(wx - side * 0.06, winY + winH * 0.5, wz, 0.26, 0.14, winW + 0.2, STEEL_COLOR);
        b.steel.addBox(wx - side * 0.06, winY - winH * 0.5, wz, 0.26, 0.14, winW + 0.2, STEEL_COLOR);
        b.steel.addBox(wx - side * 0.06, winY, wz - winW * 0.5, 0.26, winH, 0.14, STEEL_COLOR);
        b.steel.addBox(wx - side * 0.06, winY, wz + winW * 0.5, 0.26, winH, 0.14, STEEL_COLOR);
        // Steel industrial muntin grid (3 vertical x 2 horizontal)
        for (let m = -1; m <= 1; m++) {
          b.steel.addBox(wx - side * 0.02, winY, wz + m * (winW * 0.25), 0.1, winH, 0.055, STEEL_COLOR);
        }
        b.steel.addBox(wx - side * 0.02, winY, wz, 0.1, 0.06, winW, STEEL_COLOR);
        // Vertical industrial conduit risers running beside the window bay
        b.steel.addTube(wx - side * 0.12, dadoH, wz + winW * 0.5 + 0.32, wx - side * 0.12, ceilY - 0.5, wz + winW * 0.5 + 0.32, 0.036, 5, STEEL_COLOR);
      }
    }

    // ── 4. ROOF GIRDERS / SAW-TOOTH STEEL ROOF TRUSSES ──
    const bottomY = ceilY - 0.7;
    const peakY = ceilY + 0.9;
    // Bottom horizontal tension chord across full 40m width
    b.steel.addBox(0, bottomY, bz, W * 2 - 0.4, 0.26, 0.24, STEEL_COLOR, 0, 0, 0, 0.4);
    // Pitched top chords forming industrial portal truss
    const halfSpan = W - 0.4;
    const slopeAngle = Math.atan2(peakY - (bottomY + 0.5), halfSpan);
    const slopeLen = Math.hypot(halfSpan, peakY - (bottomY + 0.5));
    b.steel.addBox(-halfSpan * 0.5, (bottomY + 0.5 + peakY) * 0.5, bz, slopeLen, 0.24, 0.22, STEEL_COLOR, 0, 0, slopeAngle);
    b.steel.addBox(halfSpan * 0.5, (bottomY + 0.5 + peakY) * 0.5, bz, slopeLen, 0.24, 0.22, STEEL_COLOR, 0, 0, -slopeAngle);

    // Web struts & diagonals inside the roof truss
    const segs = 10;
    for (let s = 0; s < segs; s++) {
      const x0 = -halfSpan + (s / segs) * (halfSpan * 2);
      const x1 = -halfSpan + ((s + 1) / segs) * (halfSpan * 2);
      const top0 = peakY - (Math.abs(x0) / halfSpan) * (peakY - (bottomY + 0.5));
      const top1 = peakY - (Math.abs(x1) / halfSpan) * (peakY - (bottomY + 0.5));
      b.steel.addTube(x0, bottomY, bz, x0, top0, bz, 0.055, 5, STEEL_COLOR);
      if (s % 2 === 0) {
        b.steel.addTube(x0, bottomY, bz, x1, top1, bz, 0.048, 5, STEEL_COLOR);
      } else {
        b.steel.addTube(x0, top0, bz, x1, bottomY, bz, 0.048, 5, STEEL_COLOR);
      }
    }
  }

  // Back wall vertical steel columns flanking the back screen & bar
  for (const bx of [-14.5, -8.5, 8.5, 14.5]) {
    b.steel.addBox(bx, ceilY * 0.5, backZ + 0.28, 0.44, ceilY, 0.44, STEEL_COLOR, 0, 0, 0, 0.45);
  }

  // ── 5. CORRUGATED ROOF DECK, PURLINS & BLACKED-OUT SKYLIGHTS ──
  const roofSlopeAngle = Math.atan2(1.1, W);
  const roofPanelW = Math.hypot(W + 0.4, 1.1);
  b.corrugated.addBox(-W * 0.5, ceilY + 0.55, midZ, roofPanelW, 0.16, depth + 0.5, warehouseColor, 0, 0, roofSlopeAngle, 0.3);
  b.corrugated.addBox(W * 0.5, ceilY + 0.55, midZ, roofPanelW, 0.16, depth + 0.5, warehouseColor, 0, 0, -roofSlopeAngle, 0.3);

  // Longitudinal steel purlins under the roof deck
  for (const px of [-15, -10, -5, 0, 5, 10, 15]) {
    const py = ceilY + 0.9 - (Math.abs(px) / W) * 1.1 - 0.16;
    b.steel.addBox(px, py, midZ, 0.16, 0.22, depth, STEEL_COLOR, 0, 0, 0, 0.4);
  }

  // Blacked-out industrial skylight bays along the ridge (dark glass catching club light + steel mullions)
  for (let i = 1; i < bayZs.length - 1; i++) {
    const sz = (bayZs[i] + bayZs[i - 1]) * 0.5;
    for (const side of [-1, 1] as const) {
      const sx = side * 4.2;
      const sy = ceilY + 0.52;
      b.darkGlass.addBox(sx, sy, sz, 5.2, 0.08, 4.4, flatColor(0.18, 0.22, 0.3), 0, 0, -side * roofSlopeAngle);
      // Skylight perimeter frame
      b.steel.addBox(sx, sy - 0.08, sz - 2.2, 5.4, 0.16, 0.14, STEEL_COLOR, 0, 0, -side * roofSlopeAngle);
      b.steel.addBox(sx, sy - 0.08, sz + 2.2, 5.4, 0.16, 0.14, STEEL_COLOR, 0, 0, -side * roofSlopeAngle);
      b.steel.addBox(sx, sy - 0.08, sz, 5.4, 0.1, 0.08, STEEL_COLOR, 0, 0, -side * roofSlopeAngle);
    }
  }

  // ── 6. OVERHEAD HVAC DUCTS, PIPES & CABLE TRAYS ──
  for (const side of [-1, 1] as const) {
    // Main rectangular galvanized HVAC trunk along both sides
    const dx = side * 16.5;
    const dy = 10.9;
    b.corrugated.addBox(dx, dy, midZ, 1.35, 0.85, depth - 2, warehouseColor, 0, 0, 0, 0.45);
    // Duct flange joints & ceiling hanger straps every 5m
    for (let z = frontZ - 2; z >= backZ + 2; z -= 5) {
      b.steel.addBox(dx, dy, z, 1.48, 0.96, 0.1, STEEL_COLOR);
      b.steel.addTube(dx - 0.6, dy + 0.45, z, dx - 0.6, ceilY, z, 0.025, 4, STEEL_COLOR);
      b.steel.addTube(dx + 0.6, dy + 0.45, z, dx + 0.6, ceilY, z, 0.025, 4, STEEL_COLOR);
    }

    // Round spiral exhaust duct running inboard
    const rx = side * 13.8, ry = 11.25;
    b.corrugated.addTube(rx, ry, frontZ - 2, rx, ry, backZ + 2, 0.42, 10, warehouseColor);
    // Parallel industrial cable tray + conduit pipes along wall eaves
    const tx = side * 18.4, ty = 10.7;
    b.steel.addBox(tx, ty, midZ, 0.72, 0.06, depth - 2, STEEL_COLOR);
    b.steel.addBox(tx - 0.34, ty + 0.08, midZ, 0.05, 0.18, depth - 2, STEEL_COLOR);
    b.steel.addBox(tx + 0.34, ty + 0.08, midZ, 0.05, 0.18, depth - 2, STEEL_COLOR);
    // Two industrial sprinkler/conduit pipes
    b.steel.addTube(side * 11.4, 11.45, frontZ - 1, side * 11.4, 11.45, backZ + 1, 0.07, 6, STEEL_COLOR);
    b.steel.addTube(side * 11.0, 11.45, frontZ - 1, side * 11.0, 11.45, backZ + 1, 0.045, 6, STEEL_COLOR);
  }

  // ── 7. SIDE BALCONIES & BACK BALCONY (exact VENUE coordinates!) ──
  const balY = VENUE.balconyY; // 4.6
  const slabH = 0.42;
  const railH = 1.06;

  // Side balconies: innerX 16.2, outerX 19.6 (extend smoothly to wall x = 20), z = -7..-34 (connect to back balcony at -35.5)
  const sb = VENUE.sideBalcony;
  const sbFront = sb.frontZ;     // -7
  const sbBack = -35.5;          // joins cleanly with back balcony frontZ
  const sbLen = sbFront - sbBack;
  const sbMidZ = (sbFront + sbBack) * 0.5;
  const sbInner = sb.innerX;     // 16.2
  const sbWidth = W - sbInner;   // 3.8
  const sbMidX = sbInner + sbWidth * 0.5;

  for (const side of [-1, 1] as const) {
    // Structural concrete soffit + steel edge fascia I-beam
    b.concrete.addBox(side * sbMidX, balY - slabH * 0.5, sbMidZ, sbWidth, slabH, sbLen, warehouseColor, 0, 0, 0, 0.25);
    b.floor.addGridPlane(side * sbMidX, balY + 0.005, sbMidZ, sbWidth, sbLen, 3, 14, 'y+', FLOOR_COLOR, 0.2);

    // Steel fascia I-beam flange on inner balcony edge
    const edgeX = side * sbInner;
    b.steel.addBox(edgeX, balY - slabH * 0.5, sbMidZ, 0.18, slabH + 0.08, sbLen + 0.1, STEEL_COLOR);
    b.steel.addBox(edgeX - side * 0.06, balY + 0.02, sbMidZ, 0.26, 0.06, sbLen + 0.1, STEEL_COLOR);
    b.steel.addBox(edgeX - side * 0.06, balY - slabH - 0.02, sbMidZ, 0.26, 0.06, sbLen + 0.1, STEEL_COLOR);

    // Architectural LED edge strip tucked cleanly beneath the balcony fascia lip
    b.archLed.addBox(edgeX - side * 0.02, balY - slabH - 0.06, sbMidZ, 0.06, 0.055, sbLen - 0.6, flatColor(1, 1, 1));

    // Support columns + heavy diagonal steel knee braces down to the wall/floor
    for (let z = sbFront - 0.5; z >= sbBack + 0.5; z -= 6.8) {
      b.steel.addBox(side * (sbInner + 0.35), (balY - slabH) * 0.5, z, 0.28, balY - slabH, 0.28, STEEL_COLOR);
      b.steel.addTube(side * (W - 0.35), balY - 2.1, z, side * (sbInner + 0.35), balY - slabH, z, 0.09, 6, STEEL_COLOR);
    }

    // Real railing along inner edge: top handrail, mid rail, kickplate, stanchions, smoked glass infill
    const railX = side * (sbInner + 0.08);
    b.steel.addBox(railX, balY + railH, sbMidZ, 0.08, 0.06, sbLen, STEEL_COLOR);
    b.steel.addBox(railX, balY + 0.12, sbMidZ, 0.05, 0.14, sbLen, STEEL_COLOR);
    b.darkGlass.addBox(railX, balY + 0.58, sbMidZ, 0.03, 0.78, sbLen - 0.2, flatColor(0.32, 0.36, 0.42));
    for (let z = sbFront; z >= sbBack; z -= 1.8) {
      b.steel.addBox(railX, balY + railH * 0.5, z, 0.065, railH, 0.065, STEEL_COLOR);
    }

    // Front-end railing on side balcony (except stairwell opening)
    b.steel.addBox(side * (sbInner + 0.75), balY + railH, sbFront, 1.5, 0.06, 0.08, STEEL_COLOR);
    b.darkGlass.addBox(side * (sbInner + 0.75), balY + 0.58, sbFront, 1.4, 0.78, 0.03, flatColor(0.32, 0.36, 0.42));

    // Industrial steel staircase descending from side balcony front (z = -7, y = 4.6) to floor (z = +0.8, y = 0)
    // Placed in outer aisle (x = ±17.8..±19.5) completely outside stage (9.5) and crowd floor (15.5)
    const stairX = side * 18.5;
    const stairW = 1.6;
    const zTop = sbFront; // -7
    const zBot = 0.6;
    const steps = 20;
    const dz = (zBot - zTop) / steps;
    const dy = balY / steps;
    for (let s = 0; s < steps; s++) {
      const sz = zTop + (s + 0.5) * dz;
      const sy = balY - (s + 1) * dy;
      b.steel.addBox(stairX, sy, sz, stairW, 0.06, Math.abs(dz) * 1.1, STEEL_COLOR);
    }
    // Twin diagonal steel stringers + handrails
    for (const sxOff of [-stairW * 0.5, stairW * 0.5]) {
      const sx = stairX + sxOff;
      b.steel.addTube(sx, balY - 0.15, zTop, sx, -0.05, zBot, 0.08, 6, STEEL_COLOR);
      b.steel.addTube(sx, balY + railH, zTop, sx, railH, zBot, 0.035, 6, STEEL_COLOR);
      for (let p = 0; p <= 5; p++) {
        const f = p / 5;
        const py = balY * (1 - f);
        const pz = zTop + (zBot - zTop) * f;
        b.steel.addBox(sx, py + railH * 0.5, pz, 0.05, railH, 0.05, STEEL_COLOR);
      }
    }
  }

  // Back balcony: minX -16, maxX 16 (and corner landings out to ±20), frontZ -35.5, backZ -40.5..backZ(-42)
  const bb = VENUE.backBalcony;
  const bbFront = bb.frontZ;  // -35.5
  const bbDepth = bbFront - backZ; // 6.5
  const bbMidZ = (bbFront + backZ) * 0.5;
  b.concrete.addBox(0, balY - slabH * 0.5, bbMidZ, W * 2, slabH, bbDepth, warehouseColor, 0, 0, 0, 0.25);
  b.floor.addGridPlane(0, balY + 0.005, bbMidZ, W * 2, bbDepth, 16, 4, 'y+', FLOOR_COLOR, 0.2);

  // Back balcony front steel fascia beam + riveted stiffener ribs + under-lip LED strip
  const bbSpan = sbInner * 2; // 32.4m between side balconies
  b.steel.addBox(0, balY - slabH * 0.5, bbFront, bbSpan, slabH + 0.08, 0.22, STEEL_COLOR);
  b.steel.addBox(0, balY + 0.02, bbFront + 0.06, bbSpan, 0.06, 0.28, STEEL_COLOR);
  b.steel.addBox(0, balY - slabH - 0.02, bbFront + 0.06, bbSpan, 0.06, 0.28, STEEL_COLOR);
  for (let x = -15.0; x <= 15.01; x += 2.0) {
    b.steel.addBox(x, balY - slabH * 0.5, bbFront + 0.14, 0.07, slabH + 0.04, 0.1, STEEL_COLOR);
  }
  b.archLed.addBox(0, balY - slabH - 0.06, bbFront + 0.02, bbSpan - 0.6, 0.055, 0.06, flatColor(1, 1, 1));

  // Diagonal industrial steel X-bracing flanking the back screen on the upper back wall
  for (const side of [-1, 1] as const) {
    const x0 = side * 9.0, x1 = side * 14.2;
    const y0 = 6.0, y1 = 11.4;
    const zb = backZ + 0.34;
    b.steel.addTube(x0, y0, zb, x1, y1, zb, 0.06, 5, STEEL_COLOR);
    b.steel.addTube(x0, y1, zb, x1, y0, zb, 0.06, 5, STEEL_COLOR);
  }

  // Back balcony railing along z = -35.5 (x = -16.2..+16.2)
  b.steel.addBox(0, balY + railH, bbFront - 0.08, bbSpan, 0.06, 0.08, STEEL_COLOR);
  b.steel.addBox(0, balY + 0.12, bbFront - 0.08, bbSpan, 0.14, 0.05, STEEL_COLOR);
  b.darkGlass.addBox(0, balY + 0.58, bbFront - 0.08, bbSpan - 0.2, 0.78, 0.03, flatColor(0.32, 0.36, 0.42));
  for (let x = -16.2; x <= 16.21; x += 1.8) {
    b.steel.addBox(x, balY + railH * 0.5, bbFront - 0.08, 0.065, railH, 0.065, STEEL_COLOR);
  }

  // Back balcony support columns (spaced outside the central bar opening x = -11.5..+11.5 so bar view is wide open!)
  for (const cx of [-15.8, -11.8, 11.8, 15.8]) {
    b.concrete.addBox(cx, (balY - slabH) * 0.5, bbFront - 0.35, 0.52, balY - slabH, 0.52, warehouseColor, 0, 0, 0, 0.35);
    b.steel.addBox(cx, (balY - slabH) * 0.5, bbFront - 0.08, 0.56, balY - slabH, 0.08, STEEL_COLOR);
  }

  // Subtle vertical architectural cove strips recessed neatly on main concrete plinth columns
  for (const bz of [-7.5, -14.5, -21.5, -28.5, -35.5]) {
    for (const side of [-1, 1] as const) {
      b.archLed.addBox(side * (W - 0.72), 1.35, bz, 0.035, 1.5, 0.04, flatColor(0.85, 0.9, 1));
    }
  }
}
