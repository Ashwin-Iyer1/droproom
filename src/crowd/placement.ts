/**
 * Deterministic club crowd placement:
 *  - Dense barrier front row (~0.55 m spacing) leaning on the rail
 *  - Variable-density Poisson/blue-noise floor (0.55 m front -> 0.90 m back), natural clumps, gaps & friend groups
 *  - Loose organic path to the bar along the right/back side
 *  - 2-4 security staff on the step behind the barrier, watching the crowd
 *  - 3-5 shoulder riders in the middle with reserved non-overlapping ground spots
 *  - Side balconies and back balcony lined at the rails + loose second row
 *  - Zero overlapping bodies, zero grid patterns
 */
import { CAMERA_PRESETS, LIGHTMAP_AREA, VENUE } from '../core/venue';
import { SeededRng, clamp, clamp01, smoothstep, valueNoise2D } from './rng';

export type ZoneKind = 'pit' | 'barrier' | 'floor' | 'balconyL' | 'balconyR' | 'balconyBack';
export type AgentRole = 'security' | 'barrier' | 'normal' | 'superfan' | 'tired' | 'backSocial' | 'carrier' | 'rider';

export interface PlacedPerson {
  id: number;
  zone: ZoneKind;
  role: AgentRole;
  /** Base standing position (metres) */
  x: number;
  y: number;
  z: number;
  /** Base facing yaw in radians (0 = facing +Z toward DJ) */
  heading: number;
  /** Uniform scale around 1.0 (6-8% spread) */
  scale: number;
  /** Distance behind front barrier (metres), drives front-to-back wave delay */
  frontDist: number;
  /** Normalized depth 0 (front) .. 1 (back) */
  depthNorm: number;
  /** Friend group ID (-1 if solo/security) */
  friendGroup: number;
  /** Partner index for hugs / chats (-1 if none) */
  partnerId: number;
  /** Carrier index for shoulder riders (-1 if not a rider) */
  carrierId: number;
  /** Mosh pit membership & outward escape vector */
  inMoshZone: boolean;
  moshPushX: number;
  moshPushZ: number;
  /** Visual / avatar variety */
  avatarIndex: number;
  topColorIndex: number;
  bottomColorIndex: number;
  recolorStrength: number;
  skinTint: number;
  /** -0.6 (darker) .. 0.6 (lighter, warmer) */
  hairTint: number;
  /** Stable behaviour traits */
  energyTrait: number;
  /** Timing offset in seconds: most within +/-35ms, some lazy, a few off */
  timingOffsetSec: number;
  shyness: number;
  fanLevel: number;
  phoneLover: number;
  favoriteMove: number;
  /** Prop assignments */
  hasPhone: boolean;
  hasGlowstick: boolean;
  hasBracelet: boolean;
  hasSunglasses: boolean;
  hasCap: boolean;
  capBackwards: boolean;
  hasFlag: boolean;
  flagVariant: number;
  hasDrink: boolean;
  signIndex: number; // -1 = none, 0..7 = sign panel index
}

export interface PlacementResult {
  people: PlacedPerson[];
  moshCenter: { x: number; z: number; radius: number };
}

export const MOSH_CENTER = { x: 0, z: -13.8, radius: 4.1 } as const;
export const MIN_BODY_SPACING = 0.46;

/** the two signs that show the DJ's name when there is one. They go to people near the front */
export const NAME_SIGN_CARDBOARD = 3;
export const NAME_SIGN_LED = 7;

/**
 * The step on the pit side of the crowd barrier (built in src/venue/rigging-props.ts). Guards stand on it: the
 * subwoofers fill the rest of the pit, so there is no free floor between them and the barrier.
 */
export const GUARD_STEP = { y: 0.385, z: VENUE.barrierZ + 0.33 } as const;

/** The fenced lighting desk in the middle of the floor (src/venue/rigging-props.ts), with room for a body around it */
export function insideDesk(x: number, z: number): boolean {
  return Math.abs(x) < 2.1 && Math.abs(z + 24) < 1.45;
}

/** Small natural pocket around the `crowd` camera lens so no raised forearm or phone clips straight into the camera */
function insideCrowdCamera(x: number, z: number): boolean {
  const [cx, , cz] = CAMERA_PRESETS.crowd.pos;
  const dx = x - cx;
  const dz = z - cz;
  if (dx * dx + dz * dz < 1.15 * 1.15) return true;
  // Slightly wider pocket just in front of the lens along the sightline towards stage
  const fx = x - (cx - 0.22);
  const fz = z - (cz + 0.95);
  return fx * fx + fz * fz < 0.95 * 0.95;
}

/** Target floor spacing in metres: ~0.55 m at barrier, ~0.90 m at back */
export function targetFloorSpacing(x: number, z: number): number {
  const { frontZ, backZ } = VENUE.floor;
  const u = clamp01((frontZ - z) / (frontZ - backZ));
  const edgeBoost = smoothstep(10.5, 15.5, Math.abs(x)) * 0.14;
  return 0.54 + 0.36 * Math.pow(u, 0.85) + edgeBoost;
}

/** Smooth 0..1 mask for the loose organic path to the bar on the right/back side */
export function barPathMask(x: number, z: number): number {
  // Gently curving path running along x ~ 11..13 from z = -10 to -32, curving inward at the very back
  const pathCenterX = 11.8 + Math.sin(z * 0.22) * 1.4 - smoothstep(-27, -33.5, z) * 4.5;
  const distRight = Math.abs(x - pathCenterX);
  const inRightCorridor = smoothstep(-9.0, -13.5, z) * (1 - smoothstep(0.85, 2.1, distRight));
  // Small back walkway along z ~ -32.2
  const backCorridor = (1 - smoothstep(0.6, 1.8, Math.abs(z - (-32.4)))) * smoothstep(2.0, 9.0, x);
  return clamp01(Math.max(inRightCorridor, backCorridor));
}

class SpatialHash {
  private readonly cell = 1.0;
  private readonly buckets = new Map<number, number[]>();
  private readonly xs: number[] = [];
  private readonly zs: number[] = [];
  private readonly rs: number[] = [];
  private readonly ys: number[] = [];

  private key(cx: number, cz: number): number {
    return ((cx + 256) << 10) | (cz + 256);
  }

  add(x: number, y: number, z: number, radius: number): number {
    const id = this.xs.length;
    this.xs.push(x);
    this.ys.push(y);
    this.zs.push(z);
    this.rs.push(radius);
    const cx = Math.floor(x / this.cell);
    const cz = Math.floor(z / this.cell);
    const k = this.key(cx, cz);
    let list = this.buckets.get(k);
    if (!list) {
      list = [];
      this.buckets.set(k, list);
    }
    list.push(id);
    return id;
  }

  canPlace(x: number, y: number, z: number, radius: number): boolean {
    const cx = Math.floor(x / this.cell);
    const cz = Math.floor(z / this.cell);
    for (let dx = -1; dx <= 1; dx++) {
      for (let dz = -1; dz <= 1; dz++) {
        const list = this.buckets.get(this.key(cx + dx, cz + dz));
        if (!list) continue;
        for (let i = 0; i < list.length; i++) {
          const j = list[i];
          if (Math.abs(this.ys[j] - y) > 1.5) continue;
          const ddx = this.xs[j] - x;
          const ddz = this.zs[j] - z;
          const minD = Math.max(MIN_BODY_SPACING, Math.min(radius, this.rs[j]));
          if (ddx * ddx + ddz * ddz < minD * minD) return false;
        }
      }
    }
    return true;
  }
}

function headingToward(x: number, z: number, tx: number, tz: number): number {
  return Math.atan2(tx - x, tz - z);
}

function makeTimingOffset(rng: SeededRng): number {
  const roll = rng.next();
  if (roll < 0.82) {
    // Tightly on the beat within +/-35ms
    return clamp(rng.gaussian() * 0.015, -0.035, 0.035);
  }
  if (roll < 0.94) {
    // Lazy: slightly behind the beat
    return rng.range(0.04, 0.095);
  }
  // A few off-beat dancers
  return (rng.next() < 0.5 ? -1 : 1) * rng.range(0.09, 0.21);
}

export function generatePlacement(crowdCount: number, avatarCount: number, staff: readonly number[] = [], seed = 20261225): PlacementResult {
  const totalTarget = Math.max(10, Math.round(crowdCount));
  const rng = new SeededRng(seed);
  const hash = new SpatialHash();
  const people: PlacedPerson[] = [];
  // staff wear uniforms: they work in the pit and never stand in the crowd
  const guests: number[] = [];
  for (let a = 0; a < Math.max(1, avatarCount); a++) if (!staff.includes(a)) guests.push(a);
  const uniforms = staff.length > 0 ? staff : guests;

  const pushPerson = (
    zone: ZoneKind,
    role: AgentRole,
    x: number,
    y: number,
    z: number,
    heading: number,
    spacingRadius: number,
    friendGroup: number,
  ): PlacedPerson => {
    const id = people.length;
    hash.add(x, y, z, spacingRadius);

    const frontDist = zone === 'pit' ? 0 : Math.max(0, VENUE.barrierZ - z);
    const depthNorm = clamp01((VENUE.floor.frontZ - z) / (VENUE.floor.frontZ - VENUE.floor.backZ));
    // 6-8% scale spread around 1.0 (~0.94 .. 1.07)
    const scale = clamp(1.0 + rng.gaussian() * 0.032, 0.935, 1.075);

    // Front rows are naturally higher energy and bigger fans
    const frontBias = 1 - depthNorm;
    let energyTrait = clamp(0.32 + frontBias * 0.44 + rng.gaussian() * 0.16, 0.18, 1.0);
    let fanLevel = clamp(0.25 + frontBias * 0.52 + rng.gaussian() * 0.18, 0.05, 1.0);
    let shyness = clamp(0.45 - frontBias * 0.28 + rng.gaussian() * 0.22, 0.0, 0.95);
    const phoneLover = clamp01(rng.next() * 0.85 + (zone === 'floor' && depthNorm > 0.15 && depthNorm < 0.7 ? 0.15 : 0));

    if (role === 'security') {
      energyTrait = 0.05;
      fanLevel = 0.0;
      shyness = 1.0;
    } else if (role === 'barrier') {
      energyTrait = Math.max(energyTrait, 0.72);
      fanLevel = Math.max(fanLevel, 0.72);
      shyness *= 0.5;
    } else if (role === 'superfan') {
      energyTrait = rng.range(0.88, 1.0);
      fanLevel = rng.range(0.88, 1.0);
      shyness = rng.range(0.0, 0.15);
    } else if (role === 'tired') {
      energyTrait = rng.range(0.15, 0.30);
      shyness = rng.range(0.5, 0.85);
    } else if (role === 'backSocial') {
      energyTrait = rng.range(0.22, 0.45);
    }

    const mdx = x - MOSH_CENTER.x;
    const mdz = z - MOSH_CENTER.z;
    const mdist = Math.hypot(mdx, mdz);
    const inMoshZone = zone === 'floor' && role !== 'carrier' && role !== 'rider' && mdist < MOSH_CENTER.radius;
    let moshPushX = 0;
    let moshPushZ = 0;
    if (inMoshZone) {
      const ang = mdist > 0.05 ? Math.atan2(mdz, mdx) : rng.range(0, Math.PI * 2);
      const pushDist = (MOSH_CENTER.radius - mdist) * 0.88 + 0.55;
      moshPushX = Math.cos(ang) * pushDist;
      moshPushZ = Math.sin(ang) * pushDist;
    }

    const isBackArea = zone === 'balconyL' || zone === 'balconyR' || zone === 'balconyBack' || depthNorm > 0.62;
    const hasPhone = role !== 'security' && (phoneLover > 0.52 || rng.next() < 0.32);
    const hasGlowstick = role !== 'security' && role !== 'tired' && !isBackArea && rng.next() < 0.065;
    const hasBracelet = role !== 'security' && rng.next() < (frontBias > 0.4 ? 0.16 : 0.08);
    const hasSunglasses = role === 'security' ? rng.next() < 0.5 : rng.next() < 0.095;
    const hasCap = role !== 'security' && rng.next() < 0.11;
    const hasDrink = role !== 'security' && role !== 'barrier' && role !== 'rider' && isBackArea && rng.next() < 0.24;

    const p: PlacedPerson = {
      id,
      zone,
      role,
      x,
      y,
      z,
      heading,
      scale,
      frontDist,
      depthNorm,
      friendGroup,
      partnerId: -1,
      carrierId: -1,
      inMoshZone,
      moshPushX,
      moshPushZ,
      avatarIndex: role === 'security' ? uniforms[id % uniforms.length] : guests[Math.floor(rng.next() * guests.length)],
      topColorIndex: role === 'security' ? 0 : Math.floor(rng.next() * 32),
      bottomColorIndex: role === 'security' ? 0 : Math.floor(rng.next() * 16),
      recolorStrength: role === 'security' ? 1.0 : rng.next() < 0.14 ? 0.15 : rng.range(0.75, 1.0),
      skinTint: rng.range(-0.12, 0.12),
      hairTint: Math.sin(id * 12.9898) * 0.6,
      energyTrait,
      timingOffsetSec: role === 'security' ? 0 : makeTimingOffset(rng),
      shyness,
      fanLevel,
      phoneLover,
      favoriteMove: rng.int(0, 1024),
      hasPhone,
      hasGlowstick,
      hasBracelet,
      hasSunglasses,
      hasCap,
      capBackwards: rng.next() < 0.35,
      hasFlag: false,
      flagVariant: 0,
      hasDrink,
      signIndex: -1,
    };
    people.push(p);
    return p;
  };

  // 1. Security staff on the barrier step (2-4 depending on crowd count)
  const securityCount = totalTarget < 500 ? 2 : totalTarget < 900 ? 3 : 4;
  const secXs = securityCount === 2 ? [-4.2, 4.2] : securityCount === 3 ? [-6.0, 0.0, 6.0] : [-7.0, -2.4, 2.4, 7.0];
  for (let i = 0; i < securityCount && people.length < totalTarget; i++) {
    const sx = secXs[i] + rng.range(-0.25, 0.25);
    const sz = GUARD_STEP.z + rng.range(-0.01, 0.01);
    // Face the crowd (-Z = Math.PI) with slight inward scan angle
    const head = Math.PI + (sx > 0 ? 0.18 : -0.18) + rng.range(-0.12, 0.12);
    pushPerson('pit', 'security', sx, GUARD_STEP.y, sz, head, 0.7, -1);
  }

  // 2. Front row leaning on the barrier (~0.55 m apart across the front)
  const barrierTarget = Math.min(44, Math.max(12, Math.round(totalTarget * 0.042)));
  const barrierSpan = Math.min(13.2, 7.0 + barrierTarget * 0.16);
  let bx = -barrierSpan;
  let barrierPlaced = 0;
  let groupCounter = 1;
  while (bx <= barrierSpan && barrierPlaced < barrierTarget && people.length < totalTarget) {
    const jx = bx + rng.range(-0.04, 0.04);
    const jz = VENUE.barrierZ - rng.range(0.42, 0.56);
    if (hash.canPlace(jx, 0, jz, 0.52)) {
      const h = headingToward(jx, jz, 0, 0.6) + rng.range(-0.14, 0.14);
      const grp = Math.floor(barrierPlaced / 3) + 1;
      groupCounter = Math.max(groupCounter, grp + 1);
      pushPerson('barrier', 'barrier', jx, 0, jz, h, 0.52, grp);
      barrierPlaced++;
      if (barrierPlaced % 3 === 2) {
        const b = people[people.length - 1];
        const a = people[people.length - 2];
        a.partnerId = b.id;
        b.partnerId = a.id;
      }
    }
    const centerDensity = Math.abs(bx) < 8 ? rng.range(0.53, 0.60) : rng.range(0.60, 0.72);
    bx += centerDensity;
  }

  // 3. Balconies (~11% of crowd, distributed across left, right, and back rails + loose second row)
  const balconyTarget = Math.round(totalTarget * 0.115);
  const sideEach = Math.round(balconyTarget * 0.30);
  const backTarget = balconyTarget - sideEach * 2;
  const sb = VENUE.sideBalcony;
  const bb = VENUE.backBalcony;

  const populateSideBalcony = (sign: -1 | 1, count: number) => {
    const zone: ZoneKind = sign < 0 ? 'balconyL' : 'balconyR';
    const railX = sign * (sb.innerX + 0.52);
    let placed = 0;
    // Front row along the rail
    let z = sb.frontZ - 0.8;
    while (z >= sb.backZ + 0.8 && placed < Math.ceil(count * 0.72) && people.length < totalTarget) {
      const x = railX + sign * rng.range(-0.06, 0.14);
      const zz = z + rng.range(-0.12, 0.12);
      if (hash.canPlace(x, VENUE.balconyY, zz, 0.65)) {
        const h = headingToward(x, zz, 0, -2.0) + rng.range(-0.22, 0.22);
        pushPerson(zone, 'normal', x, VENUE.balconyY, zz, h, 0.65, groupCounter++);
        placed++;
      }
      z -= rng.range(0.66, 0.94);
    }
    // Loose second row behind the rail
    for (let tries = 0; tries < count * 12 && placed < count && people.length < totalTarget; tries++) {
      const x = sign * rng.range(sb.innerX + 1.25, sb.outerX - 0.55);
      const zz = rng.range(sb.backZ + 0.8, sb.frontZ - 1.0);
      if (hash.canPlace(x, VENUE.balconyY, zz, 0.82)) {
        const h = headingToward(x, zz, 0, -2.0) + rng.range(-0.35, 0.35);
        pushPerson(zone, 'backSocial', x, VENUE.balconyY, zz, h, 0.82, groupCounter++);
        placed++;
      }
    }
  };

  populateSideBalcony(-1, sideEach);
  populateSideBalcony(1, sideEach);

  // Back balcony along the front rail + second row
  {
    let placed = 0;
    let x = bb.minX + 0.8;
    while (x <= bb.maxX - 0.8 && placed < Math.ceil(backTarget * 0.68) && people.length < totalTarget) {
      const xx = x + rng.range(-0.12, 0.12);
      const zz = bb.frontZ - rng.range(0.45, 0.68);
      if (hash.canPlace(xx, VENUE.balconyY, zz, 0.68)) {
        const h = headingToward(xx, zz, 0, 0.6) + rng.range(-0.2, 0.2);
        pushPerson('balconyBack', 'normal', xx, VENUE.balconyY, zz, h, 0.68, groupCounter++);
        placed++;
      }
      x += rng.range(0.70, 0.98);
    }
    for (let tries = 0; tries < backTarget * 12 && placed < backTarget && people.length < totalTarget; tries++) {
      const xx = rng.range(bb.minX + 0.8, bb.maxX - 0.8);
      const zz = rng.range(bb.backZ + 0.6, bb.frontZ - 1.35);
      if (hash.canPlace(xx, VENUE.balconyY, zz, 0.88)) {
        const h = headingToward(xx, zz, 0, 0.6) + rng.range(-0.35, 0.35);
        pushPerson('balconyBack', 'backSocial', xx, VENUE.balconyY, zz, h, 0.88, groupCounter++);
        placed++;
      }
    }
  }

  // 4. Reserve 3-5 shoulder-rider pairs in the middle floor BEFORE filling the rest,
  //    so each rider has a clean non-overlapping ground spot beside their carrier.
  const riderPairs = totalTarget < 500 ? 3 : totalTarget < 900 ? 4 : 5;
  const riderSeeds: Array<[number, number]> = [
    [-3.2, -10.4],
    [3.8, -12.6],
    [-0.9, -15.8],
    [5.6, -17.2],
    [-5.8, -14.2],
  ];
  for (let r = 0; r < riderPairs && people.length + 2 <= totalTarget; r++) {
    const [rx, rz] = riderSeeds[r];
    const cx = rx + rng.range(-0.6, 0.6);
    const cz = rz + rng.range(-0.6, 0.6);
    const sx = cx + (r % 2 === 0 ? 0.60 : -0.60);
    const sz = cz + rng.range(-0.1, 0.1);
    if (hash.canPlace(cx, 0, cz, 0.58) && hash.canPlace(sx, 0, sz, 0.58)) {
      const grp = groupCounter++;
      const heading = headingToward(cx, cz, 0, 0.6);
      const carrier = pushPerson('floor', 'carrier', cx, 0, cz, heading, 0.58, grp);
      const rider = pushPerson('floor', 'rider', sx, 0, sz, heading + rng.range(-0.1, 0.1), 0.58, grp);
      rider.carrierId = carrier.id;
      carrier.partnerId = rider.id;
      rider.partnerId = carrier.id;
      rider.energyTrait = rng.range(0.88, 1.0);
      rider.fanLevel = rng.range(0.88, 1.0);
      rider.shyness = 0.05;
    }
  }

  // 5. Main dance floor: front-biased density with natural friend clumps, gaps, and loose bar path
  const fl = VENUE.floor;
  const floorRemaining = totalTarget - people.length;
  // Scale spacing gently if crowdCount is low/high so low quality looks looser while ultra fills deep
  const densityScale = clamp(Math.sqrt(1100 / Math.max(200, floorRemaining)), 0.88, 1.48);

  let attempts = 0;
  const maxAttempts = Math.max(40000, floorRemaining * 85);
  while (people.length < totalTarget && attempts < maxAttempts) {
    attempts++;
    // Bias Z strongly toward the front so front rows are always densely packed
    const uRaw = rng.next();
    const u = Math.pow(uRaw, 1.38);
    const z = fl.frontZ - 0.55 - u * (fl.frontZ - 0.55 - fl.backZ);
    // Keep outer crowd naturally tucked away from the bare side-balcony stairs while widening slightly toward the back
    const maxSpread = 10.6 + u * 2.8;
    const xRaw = (rng.next() + rng.next() - 1) * maxSpread;
    const x = clamp(xRaw, fl.minX + 1.5, fl.maxX - 1.5);

    // Loose organic path to the bar: reject almost all spawns in corridor
    if (insideDesk(x, z) || insideCrowdCamera(x, z)) continue;
    const barPath = barPathMask(x, z);
    if (barPath > 0.2 && rng.next() < barPath * 0.96) continue;

    // Natural clumps and gaps via smooth multi-scale value noise
    const clump = valueNoise2D(x * 0.24 + 13.7, z * 0.24 - 7.3) * 0.65 + valueNoise2D(x * 0.55 - 4.1, z * 0.55 + 9.2) * 0.35;
    if (u > 0.14 && clump < 0.27 && rng.next() < 0.78) continue;

    const spacing = Math.max(MIN_BODY_SPACING, targetFloorSpacing(x, z) * densityScale);
    if (!hash.canPlace(x, 0, z, spacing)) continue;

    // Pick role for this anchor
    const roleRoll = rng.next();
    let role: AgentRole = 'normal';
    if (u > 0.66 && roleRoll < 0.38) role = 'backSocial';
    else if (roleRoll < (z > -9 && Math.abs(x) < 6 ? 0.24 : u < 0.45 ? 0.07 : 0)) role = 'superfan';
    else if (u > 0.22 && roleRoll > 0.95) role = 'tired';

    const grp = groupCounter++;
    const baseHeading = headingToward(x, z, 0, 0.6) + rng.range(-0.28, 0.28);
    const anchor = pushPerson('floor', role, x, 0, z, baseHeading, spacing, grp);

    // Spawn 1-3 friends clustered nearby in the same friend group
    const groupSize = rng.next() < 0.32 ? 1 : rng.next() < 0.68 ? 2 : rng.next() < 0.88 ? 3 : 4;
    const members: PlacedPerson[] = [anchor];
    for (let f = 1; f < groupSize && people.length < totalTarget; f++) {
      for (let t = 0; t < 10; t++) {
        const ang = rng.range(0, Math.PI * 2);
        const dist = rng.range(Math.max(0.51, spacing * 0.9), spacing * 1.25);
        const fx = x + Math.cos(ang) * dist;
        const fz = z + Math.sin(ang) * dist;
        if (fx < fl.minX + 1.3 || fx > fl.maxX - 1.3 || fz > fl.frontZ - 0.45 || fz < fl.backZ + 0.5) continue;
        if (barPathMask(fx, fz) > 0.55 || insideDesk(fx, fz) || insideCrowdCamera(fx, fz)) continue;
        if (!hash.canPlace(fx, 0, fz, Math.max(MIN_BODY_SPACING, spacing * 0.88))) continue;
        // Back-row friends angle slightly toward each other; front-row friends face the DJ
        const toAnchor = headingToward(fx, fz, x, z);
        const toDj = headingToward(fx, fz, 0, 0.6);
        const socialBlend = role === 'backSocial' ? rng.range(0.25, 0.55) : rng.range(0.0, 0.14);
        const fHeading = toDj + Math.atan2(Math.sin(toAnchor - toDj), Math.cos(toAnchor - toDj)) * socialBlend + rng.range(-0.15, 0.15);
        const fRole: AgentRole = role === 'backSocial' ? 'backSocial' : rng.next() < 0.06 ? 'superfan' : 'normal';
        const friend = pushPerson('floor', fRole, fx, 0, fz, fHeading, Math.max(MIN_BODY_SPACING, spacing * 0.88), grp);
        members.push(friend);
        break;
      }
    }

    // Link friend pairs (for hugging, chatting, synced moves)
    if (members.length >= 2) {
      members[0].partnerId = members[1].id;
      members[1].partnerId = members[0].id;
      if (members.length >= 4) {
        members[2].partnerId = members[3].id;
        members[3].partnerId = members[2].id;
      }
    }
  }

  // Fallback fill if high crowdCount (e.g. 1800) needs tighter back packing to reach exact count
  let relaxTries = 0;
  while (people.length < totalTarget && relaxTries < 30000) {
    relaxTries++;
    const x = rng.range(fl.minX + 1.4, fl.maxX - 1.4);
    const z = rng.range(fl.backZ + 0.5, fl.frontZ - 0.55);
    if (insideDesk(x, z) || insideCrowdCamera(x, z) || (barPathMask(x, z) > 0.45 && relaxTries < 22000)) continue;
    if (!hash.canPlace(x, 0, z, MIN_BODY_SPACING)) continue;
    pushPerson('floor', 'normal', x, 0, z, headingToward(x, z, 0, 0.6) + rng.range(-0.25, 0.25), MIN_BODY_SPACING, groupCounter++);
  }

  // 6. Assign 8 hand-made cardboard & LED signs to well-placed mid-front / mid floor fans
  //    Enforce both 2D distance AND angular sightline separation from the DJ booth so no two signs stack on top of each other.
  const signCandidates = people.filter(
    (p) => p.zone === 'floor' && p.role !== 'tired' && p.role !== 'carrier' && p.z < -6.2 && p.z > -20.5 && Math.abs(p.x) < 9.5,
  );
  const chosenSigns: PlacedPerson[] = [];
  for (let s = 0; s < 8 && signCandidates.length > 0; s++) {
    let best: PlacedPerson | null = null;
    let bestScore = -1e9;
    for (const c of signCandidates) {
      if (c.signIndex >= 0) continue;
      let minD = 99;
      let minAng = 99;
      const cAng = Math.atan2(c.x, 0.6 - c.z);
      for (const prev of chosenSigns) {
        minD = Math.min(minD, Math.hypot(c.x - prev.x, c.z - prev.z));
        minAng = Math.min(minAng, Math.abs(cAng - Math.atan2(prev.x, 0.6 - prev.z)));
      }
      if (minD < 3.0 || minAng < 0.13) continue;
      const score = minD * 0.6 + c.fanLevel * 2.0 - Math.abs(c.x) * 0.3 + rng.next() * 0.8;
      if (score > bestScore) {
        bestScore = score;
        best = c;
      }
    }
    if (best) {
      best.signIndex = s;
      best.hasGlowstick = false;
      best.hasDrink = false;
      chosenSigns.push(best);
    }
  }

  // the closest two carry the name of the DJ
  const byRow = chosenSigns.slice().sort((a, b) => b.z - Math.abs(b.x) * 1.2 - (a.z - Math.abs(a.x) * 1.2));
  [NAME_SIGN_CARDBOARD, NAME_SIGN_LED].forEach((sign, k) => {
    const front = byRow[k];
    const holder = chosenSigns.find((p) => p.signIndex === sign);
    if (!front || !holder || front === holder) return;
    holder.signIndex = front.signIndex;
    front.signIndex = sign;
  });

  // people without a friend in arm's reach still talk to whoever stands next to them
  for (const p of people) {
    if (p.partnerId >= 0 || p.role === 'security' || p.role === 'barrier') continue;
    let best = 1.25 * 1.25;
    for (const q of people) {
      if (q === p || q.partnerId >= 0 || q.role === 'security' || q.role === 'barrier' || Math.abs(q.y - p.y) > 1) continue;
      const d = (q.x - p.x) ** 2 + (q.z - p.z) ** 2;
      if (d < best) {
        best = d;
        p.partnerId = q.id;
      }
    }
    if (p.partnerId >= 0) people[p.partnerId].partnerId = p.id;
  }

  // 7. Assign 5 flags in mid/back floor (and 1-2 to shoulder riders!)
  //    They fly high, so nobody with a flag stands between the DJ and the neon sign over the bar.
  const flagCandidates = people.filter(
    (p) =>
      Math.abs(Math.atan2(p.x - VENUE.eye[0], VENUE.eye[2] - p.z)) > 0.17 &&
      (p.role === 'rider' || (p.zone === 'floor' && p.z < -11.0 && p.z > -26.0 && Math.abs(p.x) < 11.5)) &&
      p.signIndex < 0 &&
      p.role !== 'carrier' &&
      p.role !== 'tired',
  );
  const chosenFlags: PlacedPerson[] = [];
  for (let f = 0; f < 5 && flagCandidates.length > 0; f++) {
    let best: PlacedPerson | null = null;
    let bestScore = -1e9;
    for (const c of flagCandidates) {
      if (c.hasFlag) continue;
      let minD = 99;
      for (const prev of chosenFlags) minD = Math.min(minD, Math.hypot(c.x - prev.x, c.z - prev.z));
      if (minD < 4.0) continue;
      const score = (c.role === 'rider' && chosenFlags.length < 2 ? 4.0 : 0) + minD * 0.5 + c.fanLevel + rng.next();
      if (score > bestScore) {
        bestScore = score;
        best = c;
      }
    }
    if (best) {
      best.hasFlag = true;
      best.flagVariant = f % 4;
      best.hasGlowstick = false;
      best.hasDrink = false;
      chosenFlags.push(best);
    }
  }

  // 8. Avoid identical avatarIndex + topColorIndex on immediate neighbours
  for (let i = 0; i < people.length; i++) {
    const a = people[i];
    if (a.role === 'security') continue;
    for (let j = Math.max(0, i - 25); j < i; j++) {
      const b = people[j];
      if (Math.abs(a.y - b.y) > 1.0) continue;
      const dx = a.x - b.x;
      const dz = a.z - b.z;
      if (dx * dx + dz * dz < 1.3 * 1.3) {
        if (a.avatarIndex === b.avatarIndex && guests.length > 1) {
          a.avatarIndex = guests[(guests.indexOf(a.avatarIndex) + 1 + (i % (guests.length - 1))) % guests.length];
        }
        if (a.topColorIndex === b.topColorIndex) {
          a.topColorIndex = (a.topColorIndex + 7) % 32;
        }
      }
    }
  }

  return {
    people,
    moshCenter: { ...MOSH_CENTER },
  };
}

/**
 * Rasterize floor crowd occupancy into an RGBA Uint8Array matching LIGHTMAP_AREA (v = 0 at minZ).
 * Used by ctx.lighting.setOccupancy() for floor & lower-body crowd AO.
 */
export function rasterizeOccupancy(
  people: readonly PlacedPerson[],
  posX: Float32Array | null,
  posZ: Float32Array | null,
  width: number,
  height: number,
  outRgba: Uint8Array,
): void {
  const area = LIGHTMAP_AREA;
  const invW = 1 / (area.maxX - area.minX);
  const invD = 1 / (area.maxZ - area.minZ);
  const accum = new Float32Array(width * height);
  const radiusM = 1.05;
  const rx = Math.ceil(radiusM * invW * width);
  const rz = Math.ceil(radiusM * invD * height);
  const invR2 = 1 / (radiusM * radiusM);

  for (let i = 0; i < people.length; i++) {
    const p = people[i];
    if (p.y > 1.0 || p.role === 'rider') continue; // only floor-level bodies shadow the floor
    const px = posX ? posX[i] : p.x;
    const pz = posZ ? posZ[i] : p.z;
    const u = (px - area.minX) * invW;
    const v = (pz - area.minZ) * invD;
    const cx = Math.floor(u * width);
    const cz = Math.floor(v * height);
    const x0 = Math.max(0, cx - rx);
    const x1 = Math.min(width - 1, cx + rx);
    const z0 = Math.max(0, cz - rz);
    const z1 = Math.min(height - 1, cz + rz);
    for (let iz = z0; iz <= z1; iz++) {
      const wz = area.minZ + ((iz + 0.5) / height) * (area.maxZ - area.minZ);
      const dz = wz - pz;
      const row = iz * width;
      for (let ix = x0; ix <= x1; ix++) {
        const wx = area.minX + ((ix + 0.5) / width) * (area.maxX - area.minX);
        const dx = wx - px;
        const d2 = (dx * dx + dz * dz) * invR2;
        if (d2 >= 1) continue;
        const w = (1 - d2) * (1 - d2);
        accum[row + ix] += w * 0.42;
      }
    }
  }

  for (let k = 0; k < width * height; k++) {
    const v = Math.min(255, Math.round((1 - Math.exp(-accum[k] * 1.45)) * 255));
    const o = k * 4;
    outRgba[o] = v;
    outRgba[o + 1] = v;
    outRgba[o + 2] = v;
    outRgba[o + 3] = 255;
  }
}
