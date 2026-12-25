import * as THREE from 'three';
import { VENUE } from '../core/venue';

export const TAU = Math.PI * 2;
export const DEG = Math.PI / 180;

export function clamp(x: number, lo: number, hi: number): number {
  return x < lo ? lo : x > hi ? hi : x;
}

export function clamp01(x: number): number {
  return x < 0 ? 0 : x > 1 ? 1 : x;
}

export function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

export function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = clamp01((x - edge0) / (edge1 - edge0));
  return t * t * (3 - 2 * t);
}

/**
 * A clock for movement that happens in snaps: every `step` beats it runs ahead within the first 45% of the step
 * and then holds, so a formation stands still between two hits. step 0 = the plain beat.
 */
export function snapPhase(beat: number, step: number): number {
  if (step <= 0) return beat;
  const n = beat / step;
  const k = Math.floor(n);
  return (k + smoothstep(0, 0.45, n - k)) * step;
}

/** Deterministic 0..1 hash from an integer or float seed */
export function hash11(p: number): number {
  const s = Math.sin(p * 127.1 + 311.7) * 43758.5453123;
  return s - Math.floor(s);
}

/** Deterministic 0..1 hash from two seeds */
export function hash21(a: number, b: number): number {
  const s = Math.sin(a * 127.1 + b * 311.7) * 43758.5453123;
  return s - Math.floor(s);
}

/** Shortest signed angle delta in [-PI, PI] */
export function wrapAngle(a: number): number {
  let r = (a + Math.PI) % TAU;
  if (r < 0) r += TAU;
  return r - Math.PI;
}

/** Move current angle toward target at most maxStep radians along shortest arc */
export function moveAngleToward(cur: number, target: number, maxStep: number): number {
  const diff = wrapAngle(target - cur);
  if (Math.abs(diff) <= maxStep) return target;
  return cur + Math.sign(diff) * maxStep;
}

/**
 * Deflects a unit laser direction away from the DJ camera eye so no laser beam
 * ever strikes the first-person camera position directly (club safety & visual clarity).
 */
export function enforceLaserEyeSafety(
  originX: number,
  originY: number,
  originZ: number,
  dir: THREE.Vector3,
  minClearance = 1.65,
): void {
  const ex = VENUE.eye[0] - originX;
  const ey = VENUE.eye[1] - originY;
  const ez = VENUE.eye[2] - originZ;
  const proj = ex * dir.x + ey * dir.y + ez * dir.z;
  if (proj <= 0.1) return; // eye is behind the projector

  const cx = ex - dir.x * proj;
  const cy = ey - dir.y * proj;
  const cz = ez - dir.z * proj;
  const distSq = cx * cx + cy * cy + cz * cz;
  if (distSq >= minClearance * minClearance) return;

  // Lift the ray cleanly above the DJ's head so overhead lasers clear the booth naturally.
  const targetY = VENUE.eye[1] + minClearance + 0.25;
  const neededDy = (targetY - originY) / proj;
  if (dir.y < neededDy) {
    dir.y = neededDy;
    dir.normalize();
  }
}

export interface RayHitResult {
  dist: number;
  x: number;
  y: number;
  z: number;
  nx: number;
  ny: number;
  nz: number;
  hit: boolean;
}

/**
 * Analytic intersection of a ray against the club interior envelope (walls, ceiling, floor,
 * stage deck and balconies) so laser beams terminate with pinpoint dots on real surfaces.
 */
export function intersectVenueEnvelope(
  ox: number,
  oy: number,
  oz: number,
  dx: number,
  dy: number,
  dz: number,
  maxDist: number,
  out: RayHitResult,
): RayHitResult {
  let bestT = maxDist;
  let nx = 0;
  let ny = 1;
  let nz = 0;
  let hit = false;

  const minX = -VENUE.roomHalfW + 0.12;
  const maxX = VENUE.roomHalfW - 0.12;
  const minY = 0.04;
  const maxY = VENUE.ceilingY - 0.12;
  const minZ = VENUE.roomBackZ + 0.15;
  const maxZ = VENUE.roomFrontZ - 0.15;

  // Left wall
  if (dx < -1e-5) {
    const t = (minX - ox) / dx;
    if (t > 0.2 && t < bestT) { bestT = t; nx = 1; ny = 0; nz = 0; hit = true; }
  } else if (dx > 1e-5) {
    const t = (maxX - ox) / dx;
    if (t > 0.2 && t < bestT) { bestT = t; nx = -1; ny = 0; nz = 0; hit = true; }
  }

  // Floor / Ceiling
  if (dy < -1e-5) {
    const t = (minY - oy) / dy;
    if (t > 0.2 && t < bestT) { bestT = t; nx = 0; ny = 1; nz = 0; hit = true; }
  } else if (dy > 1e-5) {
    const t = (maxY - oy) / dy;
    if (t > 0.2 && t < bestT) { bestT = t; nx = 0; ny = -1; nz = 0; hit = true; }
  }

  // Back wall / Front wall
  if (dz < -1e-5) {
    const t = (minZ - oz) / dz;
    if (t > 0.2 && t < bestT) { bestT = t; nx = 0; ny = 0; nz = 1; hit = true; }
  } else if (dz > 1e-5) {
    const t = (maxZ - oz) / dz;
    if (t > 0.2 && t < bestT) { bestT = t; nx = 0; ny = 0; nz = -1; hit = true; }
  }

  // Stage deck top plane (y = VENUE.stageY, |x| <= stageHalfW, z in [stageFrontZ, stageBackZ])
  if (dy < -1e-5 && oy > VENUE.stageY + 0.05) {
    const t = (VENUE.stageY + 0.02 - oy) / dy;
    if (t > 0.2 && t < bestT) {
      const hx = ox + dx * t;
      const hz = oz + dz * t;
      if (Math.abs(hx) <= VENUE.stageHalfW && hz >= VENUE.stageFrontZ && hz <= VENUE.stageBackZ) {
        bestT = t; nx = 0; ny = 1; nz = 0; hit = true;
      }
    }
  }

  // Back balcony deck (y = balconyY, z <= backBalcony.frontZ)
  if (dy < -1e-5 && oy > VENUE.balconyY + 0.05) {
    const t = (VENUE.balconyY + 0.02 - oy) / dy;
    if (t > 0.2 && t < bestT) {
      const hx = ox + dx * t;
      const hz = oz + dz * t;
      if (hz <= VENUE.backBalcony.frontZ && Math.abs(hx) <= 16.5) {
        bestT = t; nx = 0; ny = 1; nz = 0; hit = true;
      }
    }
  }

  out.dist = bestT;
  out.x = ox + dx * bestT;
  out.y = oy + dy * bestT;
  out.z = oz + dz * bestT;
  out.nx = nx;
  out.ny = ny;
  out.nz = nz;
  out.hit = hit;
  return out;
}

/** Reusable warm tungsten colour ramp for halogen blinders (low -> amber, high -> cream white) */
export function setTungstenColor(target: THREE.Color, heat: number): THREE.Color {
  const h = clamp01(heat);
  // Real halogen blackbody shift: deep orange glow at low filament heat -> incandescent cream at peak
  const r = 1.0;
  const g = lerp(0.16, 0.84, Math.pow(h, 0.72));
  const b = lerp(0.015, 0.54, Math.pow(h, 1.45));
  return target.setRGB(r, g, b);
}
