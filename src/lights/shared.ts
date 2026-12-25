import * as THREE from 'three';

/**
 * Lightweight frame-local light-field summary published by `lights` and optionally read by `fx`
 * (so dust motes glow inside upward floor beams & balcony beams, not only downward pools).
 * Zero allocations per frame; `fx` still works cleanly if `lights` is not loaded.
 */

export const MAX_SHARED_BEAMS = 48;

export interface SharedBeamField {
  frameTime: number;
  count: number;
  /** Packed [ox, oy, oz, cosHalfAngle] per beam */
  originCos: Float32Array;
  /** Packed [dx, dy, dz, range] per beam */
  dirRange: Float32Array;
  /** Packed [r, g, b, intensity] per beam */
  colorInt: Float32Array;
  /** Extra haze glow from FX (e.g. CO2 clouds) */
  laserEnergy: number;
  strobeLevel: number;
}

export const sharedBeamField: SharedBeamField = {
  frameTime: -1,
  count: 0,
  originCos: new Float32Array(MAX_SHARED_BEAMS * 4),
  dirRange: new Float32Array(MAX_SHARED_BEAMS * 4),
  colorInt: new Float32Array(MAX_SHARED_BEAMS * 4),
  laserEnergy: 0,
  strobeLevel: 0,
};

/** where the kinetic LED ring hangs right now, so lasers can start from it */
export const sharedRing = { matrix: new THREE.Matrix4() };

export function resetSharedBeamField(time: number): void {
  sharedBeamField.frameTime = time;
  sharedBeamField.count = 0;
  sharedBeamField.laserEnergy = 0;
  sharedBeamField.strobeLevel = 0;
}

export function pushSharedBeam(
  ox: number, oy: number, oz: number, cosHalfAngle: number,
  dx: number, dy: number, dz: number, range: number,
  r: number, g: number, b: number, intensity: number,
): void {
  const idx = sharedBeamField.count;
  if (idx >= MAX_SHARED_BEAMS || intensity <= 0.02) return;
  sharedBeamField.count = idx + 1;
  const o = idx * 4;
  sharedBeamField.originCos[o] = ox;
  sharedBeamField.originCos[o + 1] = oy;
  sharedBeamField.originCos[o + 2] = oz;
  sharedBeamField.originCos[o + 3] = cosHalfAngle;
  sharedBeamField.dirRange[o] = dx;
  sharedBeamField.dirRange[o + 1] = dy;
  sharedBeamField.dirRange[o + 2] = dz;
  sharedBeamField.dirRange[o + 3] = range;
  sharedBeamField.colorInt[o] = r;
  sharedBeamField.colorInt[o + 1] = g;
  sharedBeamField.colorInt[o + 2] = b;
  sharedBeamField.colorInt[o + 3] = intensity;
}
