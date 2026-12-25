/**
 * VENUE LAYOUT. Metres, Y up, the DJ looks towards -Z. Shared by every module so things line up.
 * x < 0 is the DJ's left hand side.
 */
export const VENUE = {
  // stage
  stageY: 1.4,
  stageFrontZ: -2.2,
  stageBackZ: 5.6,
  stageHalfW: 9.5,
  // room shell
  roomHalfW: 20,
  roomFrontZ: 7.5,   // wall behind the LED wall
  roomBackZ: -42,
  ceilingY: 12.5,
  // DJ
  eye: [0, 1.4 + 1.7, 0.6] as const,
  eyePitchDeg: -10,
  eyeFovDeg: 64,
  boothTopY: 1.4 + 1.02,
  /** centre of the FLX4 on the booth */
  controller: [0, 1.4 + 1.1, -0.32] as const,
  // big LED wall behind the DJ, faces the crowd (-Z)
  ledWall: { x: 0, y: 1.4 + 0.5 + 3.4, z: 5.0, w: 15, h: 6.8 },
  // LED banner on the back wall, faces the DJ (+Z)
  backScreen: { x: 0, y: 8.6, z: -41.2, w: 16, h: 3.6 },
  // crowd floor
  barrierZ: -3.7,
  floor: { minX: -15.5, maxX: 15.5, frontZ: -4.3, backZ: -33.5 },
  // balconies (people on them too)
  balconyY: 4.6,
  sideBalcony: { innerX: 16.2, outerX: 19.6, frontZ: -7, backZ: -34 },
  backBalcony: { minX: -16, maxX: 16, frontZ: -35.5, backZ: -40.5 },
  // rigging
  trussY: 9.6,
  trussZ: [-5, -12, -19, -26] as const,
  trussHalfW: 14,
  ring: { x: 0, y: 8.8, z: -15.5, r: 5.6 },
  // line arrays
  arrays: { x: 11.2, topY: 9.8, z: -2.6 },
} as const;

/** area covered by the top-down light map (see render/lighting.ts) */
export const LIGHTMAP_AREA = { minX: -21, maxX: 21, minZ: -43, maxZ: 8 } as const;

export type CameraPresetName = 'pov' | 'crowd' | 'drone' | 'side' | 'balcony';
export const CAMERA_PRESETS: Record<CameraPresetName, { pos: [number, number, number]; look: [number, number, number]; fov: number }> = {
  pov: { pos: [0, 3.1, 0.6], look: [0, 3.1 - Math.tan((10 * Math.PI) / 180) * 10, -9.4], fov: 64 },
  crowd: { pos: [2.6, 1.95, -11.5], look: [0, 3.4, 4], fov: 62 },
  drone: { pos: [-11, 8.6, -27], look: [1, 2.2, -3], fov: 58 },
  side: { pos: [8.4, 3.5, 2.6], look: [-3, 1.9, -11], fov: 60 },
  balcony: { pos: [15.2, 6.4, -30], look: [-3, 1.6, -4], fov: 55 },
};
