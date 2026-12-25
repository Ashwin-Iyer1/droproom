import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { readFileSync } from 'node:fs';
import { CROWD_BONE_COUNT, CROWD_ROW_FLOATS, CROWD_VERTEX_STRIDE, type CrowdClip, type CrowdClipIndex } from '../../src/core/crowd-format';
import { createShowState } from '../../src/core/show-state';
import { VENUE } from '../../src/core/venue';
import { CLOCK, ClipLibrary, FRACTION, FRAME_A, FRAME_B } from '../../src/crowd/clips';
import { CrowdDirector, POSE, POSE_STRIDE } from '../../src/crowd/director';
import { bindPositionFromInverseBind, computeAvatarAnchors } from '../../src/crowd/loader';
import { GUARD_STEP, MIN_BODY_SPACING, barPathMask, generatePlacement, insideDesk, rasterizeOccupancy } from '../../src/crowd/placement';
import { signTexts } from '../../src/crowd/props';
import { buildStandinCrowd } from '../../src/crowd/standin';

describe('crowd placement', () => {
  it.each([350, 700, 1200, 1800])('places %i people with zero overlapping bodies', (count) => {
    const { people } = generatePlacement(count, 8);
    expect(people.length).toBe(count);

    // Check pairwise spacing on same elevation
    let minPairDist = Infinity;
    for (let i = 0; i < people.length; i++) {
      const a = people[i];
      for (let j = i + 1; j < people.length; j++) {
        const b = people[j];
        if (Math.abs(a.y - b.y) > 1.5) continue;
        const d = Math.hypot(a.x - b.x, a.z - b.z);
        if (d < minPairDist) minPairDist = d;
      }
    }
    expect(minPairDist).toBeGreaterThanOrEqual(MIN_BODY_SPACING - 1e-4);
  });

  it('populates pit security, front barrier, balconies, shoulder riders, signs, and bar path', () => {
    const { people } = generatePlacement(1200, 8);

    const security = people.filter((p) => p.role === 'security');
    expect(security.length).toBeGreaterThanOrEqual(2);
    expect(security.length).toBeLessThanOrEqual(4);
    for (const s of security) {
      expect(s.z).toBeLessThan(VENUE.stageFrontZ);
      expect(s.z).toBeGreaterThan(VENUE.barrierZ);
    }

    const barrier = people.filter((p) => p.role === 'barrier');
    expect(barrier.length).toBeGreaterThanOrEqual(20);
    for (const b of barrier) {
      expect(b.z).toBeLessThan(VENUE.barrierZ);
      expect(b.z).toBeGreaterThan(VENUE.barrierZ - 0.8);
    }

    const balcL = people.filter((p) => p.zone === 'balconyL');
    const balcR = people.filter((p) => p.zone === 'balconyR');
    const balcB = people.filter((p) => p.zone === 'balconyBack');
    expect(balcL.length).toBeGreaterThan(15);
    expect(balcR.length).toBeGreaterThan(15);
    expect(balcB.length).toBeGreaterThan(20);
    for (const b of [...balcL, ...balcR, ...balcB]) {
      expect(b.y).toBeCloseTo(VENUE.balconyY, 3);
    }

    const riders = people.filter((p) => p.role === 'rider');
    expect(riders.length).toBeGreaterThanOrEqual(3);
    expect(riders.length).toBeLessThanOrEqual(5);
    for (const r of riders) {
      expect(r.carrierId).toBeGreaterThanOrEqual(0);
      expect(people[r.carrierId].role).toBe('carrier');
    }

    const signs = people.filter((p) => p.signIndex >= 0);
    expect(signs.length).toBeGreaterThanOrEqual(6);
    expect(signs.length).toBeLessThanOrEqual(10);

    const flags = people.filter((p) => p.hasFlag);
    expect(flags.length).toBeGreaterThanOrEqual(3);

    // Front density should be tighter than back density
    const frontFloor = people.filter((p) => p.zone === 'floor' && p.z > -9.5);
    const backFloor = people.filter((p) => p.zone === 'floor' && p.z < -26.5);
    const avgNearest = (list: typeof people) => {
      let sum = 0;
      for (const a of list) {
        let best = Infinity;
        for (const b of people) {
          if (a.id === b.id || Math.abs(a.y - b.y) > 1) continue;
          const d = Math.hypot(a.x - b.x, a.z - b.z);
          if (d < best) best = d;
        }
        sum += best;
      }
      return sum / Math.max(1, list.length);
    };
    expect(avgNearest(frontFloor)).toBeLessThan(avgNearest(backFloor));

    // Loose bar path should be noticeably sparser than center dance floor
    const inBarPath = people.filter((p) => p.zone === 'floor' && barPathMask(p.x, p.z) > 0.65);
    expect(inBarPath.length).toBeLessThan(35);

    // Scale spread should span ~6-8%
    const scales = people.map((p) => p.scale);
    const spread = Math.max(...scales) - Math.min(...scales);
    expect(spread).toBeGreaterThan(0.06);
    expect(spread).toBeLessThan(0.20);

    // Occupancy rasterization produces strong density in center floor and 0 on stage
    const occ = new Uint8Array(64 * 80 * 4);
    rasterizeOccupancy(people, null, null, 64, 80, occ);
    const sampleOcc = (wx: number, wz: number) => {
      const u = (wx - (-21)) / 42;
      const v = (wz - (-43)) / 51;
      const ix = Math.floor(u * 64);
      const iz = Math.floor(v * 80);
      return occ[(iz * 64 + ix) * 4];
    };
    expect(sampleOcc(0, -7)).toBeGreaterThan(100);
    expect(sampleOcc(0, 3)).toBe(0);
  });
});

describe('standin binary format and clip beat phase', () => {
  it('builds valid CrowdManifest v1 mesh and clips with beat-locked landing on frame 0', () => {
    const standin = buildStandinCrowd();
    expect(standin.manifest.version).toBe(1);
    expect(standin.manifest.bones.length).toBe(CROWD_BONE_COUNT);
    expect(standin.manifest.avatars.length).toBeGreaterThanOrEqual(6);

    // Validate vertex weights and bone indices in mesh.bin
    const dv = new DataView(standin.meshBuffer);
    const vc = standin.manifest.mesh.vertexCount;
    for (let i = 0; i < vc; i += 17) {
      const off = i * CROWD_VERTEX_STRIDE;
      const j0 = dv.getUint8(off + 20);
      const j1 = dv.getUint8(off + 21);
      const j2 = dv.getUint8(off + 22);
      const j3 = dv.getUint8(off + 23);
      expect(j0).toBeLessThan(CROWD_BONE_COUNT);
      expect(j1).toBeLessThan(CROWD_BONE_COUNT);
      expect(j2).toBeLessThan(CROWD_BONE_COUNT);
      expect(j3).toBeLessThan(CROWD_BONE_COUNT);
      const wSum = dv.getUint8(off + 24) + dv.getUint8(off + 25) + dv.getUint8(off + 26) + dv.getUint8(off + 27);
      expect(wSum).toBe(255);
    }

    // Verify beat phase contract: jump and bounce lowest pelvis Y is ON frame 0 (the beat)
    for (const tag of ['jump', 'bounce'] as const) {
      const clip = standin.manifest.clips.find((c) => c.tags.includes(tag));
      expect(clip).toBeDefined();
      expect(clip!.beats).toBeGreaterThan(0);
      const rootYAt = (f: number) => standin.clipsData[(clip!.firstFrame + f) * CROWD_ROW_FLOATS + CROWD_BONE_COUNT * 4 + 1];
      const yBeat0 = rootYAt(0);
      const yMid = rootYAt(Math.floor(clip!.frames / (clip!.beats * 2)));
      expect(yBeat0).toBeLessThan(yMid);
    }
  });

  it('picks clips by tag even with a sparse manifest missing most tags, and wraps loops cleanly', () => {
    const sparse: CrowdClip[] = [
      { name: 'c0', firstFrame: 0, frames: 20, beats: 2, loop: true, energy: 0.1, tags: ['idle'], sex: 'any' },
      { name: 'c1', firstFrame: 20, frames: 20, beats: 2, loop: true, energy: 0.5, tags: ['bounce'], sex: 'any' },
      { name: 'c2', firstFrame: 40, frames: 20, beats: 1, loop: true, energy: 0.95, tags: ['jump', 'handsUp'], sex: 'any' },
    ];
    const lib = new ClipLibrary(sparse, 30);
    // Missing tags ('crouch', 'wince', 'point', 'shoulderRide') must still resolve cleanly
    expect(lib.pick('jump', 'f', 0)).toBe(2);
    expect(lib.pick('idle', 'm', 0)).toBe(0);
    expect(lib.pick('crouch', 'f', 0)).toBeGreaterThanOrEqual(0);
    expect(lib.pick('wince', 'm', 0)).toBeGreaterThanOrEqual(0);
    expect(lib.pick('shoulderRide', 'f', 0)).toBe(2);

    // just before the end of the loop the second row is frame 0 again
    const io = new Float64Array(5);
    io[CLOCK] = 0.98;
    lib.sample(2, io);
    expect(io[FRAME_A]).toBe(59);
    expect(io[FRAME_B]).toBe(40);
    expect(io[FRACTION]).toBeGreaterThan(0.5);
    // every beat starts at frame 0
    io[CLOCK] = 7;
    lib.sample(2, io);
    expect(io[FRAME_A]).toBe(40);
    expect(io[FRACTION]).toBe(0);
  });

  it('recovers exact bind-pose bone positions even for rotated inverseBind matrices', () => {
    // Simulate a rotated Rocketbox bone at model position (0.25, 1.32, 0.04)
    const rot = new THREE.Matrix4().makeRotationFromEuler(new THREE.Euler(0.7, -1.1, 0.4));
    const bind = new THREE.Matrix4().makeTranslation(0.25, 1.32, 0.04).multiply(rot);
    const inv = bind.clone().invert();
    const e = inv.elements; // column-major -> pack row-major 3x4
    const rowMajor = [
      e[0], e[4], e[8], e[12],
      e[1], e[5], e[9], e[13],
      e[2], e[6], e[10], e[14],
    ];
    const recovered = bindPositionFromInverseBind(rowMajor, 0, new THREE.Vector3());
    expect(recovered.x).toBeCloseTo(0.25, 4);
    expect(recovered.y).toBeCloseTo(1.32, 4);
    expect(recovered.z).toBeCloseTo(0.04, 4);
  });
});


type Show = ReturnType<typeof createShowState>;

function makeDirector(count: number, real = false) {
  const standin = buildStandinCrowd();
  const avatars = standin.manifest.avatars;
  const { people } = generatePlacement(count, avatars.length);
  let clips = new ClipLibrary(standin.manifest.clips, standin.manifest.fps, standin.clipsData);
  if (real) {
    const index = JSON.parse(readFileSync('public/assets/crowd/clips.json', 'utf8')) as CrowdClipIndex;
    const raw = readFileSync(`public/assets/crowd/${index.file}`);
    clips = new ClipLibrary(index.clips, index.fps, new Float32Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength)));
  }
  const bodies = avatars.map((a) => ({ sex: a.sex, height: a.height, hipHeight: a.hipHeight, neckY: computeAvatarAnchors(a).neck.y }));
  return { dir: new CrowdDirector(people, clips, bodies), people, clips, bodies };
}

function step(dir: CrowdDirector, show: Show, seconds: number, dt = 1 / 60): void {
  for (let k = Math.round(seconds / dt); k > 0; k--) {
    show.time += dt;
    show.dt = dt;
    show.beat += (dt * show.bpm) / 60;
    show.beatPhase = show.beat % 1;
    show.sectionTime += dt;
    if (show.section === 'buildup' && show.dropIn < Infinity) show.dropIn = Math.max(0, show.dropIn - (dt * show.bpm) / 60);
    dir.update(show);
  }
}

function newShow(section: Show['section'], energy: number): Show {
  const show = createShowState();
  Object.assign(show, { bpm: 128, beatConfidence: 1, section, energy, hype: 0.5, dropIn: Infinity, time: 10, beat: 16 });
  return show;
}

/** a build-up that ends in a blackout. Leaves the show one frame before the drop */
function toBlackout(dir: CrowdDirector, show: Show): void {
  Object.assign(show, { section: 'buildup', sectionTime: 0, buildup: 0.3, dropIn: 12 });
  step(dir, show, 1);
  show.buildup = 0.95;
  step(dir, show, ((show.dropIn - 1) * 60) / 128);
  show.blackout = 1;
  dir.onEvent({ type: 'preDrop', time: show.time, beat: show.beat, strength: 1 }, show);
  step(dir, show, 0.45);
}

function drop(dir: CrowdDirector, show: Show): void {
  Object.assign(show, { section: 'drop', sectionTime: 0, blackout: 0, buildup: 0, dropIn: Infinity, dropEnergy: 1, energy: 0.95 });
  dir.onEvent({ type: 'drop', time: show.time, beat: show.beat, strength: 1 }, show);
}

const count = <T>(list: ArrayLike<T>, test: (v: T, i: number) => boolean): number => Array.from(list).filter(test).length;

describe('clip choice', () => {
  const tagsOf = (clips: ClipLibrary, i: number) => clips.clips[i].tags.map((t) => t.toLowerCase());

  it('never gives security, barrier or carriers the arms of somebody else', () => {
    const { clips } = makeDirector(60, true);
    for (const sex of ['f', 'm'] as const) {
      for (let v = 0; v < 12; v++) {
        expect(tagsOf(clips, clips.pick('security', sex, v))).toContain('security');
        expect(tagsOf(clips, clips.pick('leanBarrier', sex, v))).toContain('barrier');
        expect(tagsOf(clips, clips.pick('balconyRail', sex, v))).toContain('balcony');
        expect(tagsOf(clips, clips.pick('jumpWild', sex, v))).toContain('superfan');
        expect(tagsOf(clips, clips.pick('groove', sex, v))).not.toContain('superfan');
        expect(['any', sex]).toContain(clips.clips[clips.pick('clap', sex, v)].sex);
      }
    }
  });

  it('follows the energy of the room', () => {
    const { clips } = makeDirector(60, true);
    const mean = (energy: number) => {
      let sum = 0;
      for (let v = 0; v < 8; v++) sum += clips.clips[clips.pick('twoStep', 'f', v, energy)].energy;
      return sum / 8;
    };
    expect(mean(0.9)).toBeGreaterThan(mean(0.45) + 0.1);
  });

  it('keeps neighbours on different clips', () => {
    const { dir, people } = makeDirector(700, true);
    const show = newShow('groove', 0.6);
    step(dir, show, 12);
    const pose = dir.out.poseParams;
    let same = 0;
    let pairs = 0;
    for (const p of people) {
      if (p.zone !== 'floor') continue;
      const q = people.find((o) => o !== p && o.zone === 'floor' && Math.hypot(o.x - p.x, o.z - p.z) < 0.8);
      if (!q) continue;
      pairs++;
      if (Math.floor(pose[p.id * POSE_STRIDE] / 128) === Math.floor(pose[q.id * POSE_STRIDE] / 128)) same++;
    }
    expect(pairs).toBeGreaterThan(50);
    expect(same / pairs).toBeLessThan(0.08);
  });
});

describe('everybody stands on something', () => {
  it.each([['groove', 0.5], ['drop', 0.95]] as const)('in the %s', (section, energy) => {
    for (const size of [350, 1200]) {
      const { dir, people, clips, bodies } = makeDirector(size, true);
      const show = newShow(section, energy);
      show.dropEnergy = section === 'drop' ? 1 : 0;
      step(dir, show, 4);
      const { posX, posY, posZ } = dir.out;
      const seat = new Float32Array(3);
      for (const p of people) {
        const x = posX[p.id], y = posY[p.id], z = posZ[p.id];
        if (p.carrierId >= 0 && section === 'drop') {
          const c = people[p.carrierId];
          clips.root(clips.pick('shoulderRide', bodies[p.avatarIndex].sex, 0), 0, seat);
          const pelvis = y + 0.92 * bodies[p.avatarIndex].hipHeight * p.scale;
          const neck = bodies[c.avatarIndex].neckY * c.scale;
          // the seat is right behind and a hand above the neck of the carrier
          expect(Math.hypot(x - posX[c.id], z - posZ[c.id])).toBeLessThan(0.3);
          expect(pelvis - neck).toBeGreaterThan(-0.08);
          expect(pelvis - neck).toBeLessThan(0.2);
          continue;
        }
        if (p.role === 'security') {
          expect(y).toBeCloseTo(GUARD_STEP.y, 4);
          expect(Math.abs(z - GUARD_STEP.z)).toBeLessThan(0.06);
          continue;
        }
        if (y === 0) {
          expect(Math.abs(x)).toBeLessThan(VENUE.floor.maxX + 0.5);
          expect(z).toBeLessThan(VENUE.stageFrontZ);
          expect(z).toBeGreaterThan(VENUE.floor.backZ - 0.5);
          expect(insideDesk(x, z), `person ${p.id} stands in the lighting desk`).toBe(false);
          continue;
        }
        expect(y).toBeCloseTo(VENUE.balconyY, 4);
        const side = VENUE.sideBalcony;
        const back = VENUE.backBalcony;
        const onSide = Math.abs(x) > side.innerX + 0.2 && Math.abs(x) < side.outerX && z < side.frontZ && z > side.backZ;
        const onBack = x > back.minX && x < back.maxX && z < back.frontZ - 0.2 && z > back.backZ;
        expect(onSide || onBack, `person ${p.id} at ${x} ${y} ${z}`).toBe(true);
      }
    }
  });
});

describe('the drop', () => {
  it('crouches, holds its breath and explodes from the front to the back', () => {
    const { dir, people } = makeDirector(1200, true);
    const show = newShow('breakdown', 0.35);
    step(dir, show, 3);
    toBlackout(dir, show);

    const floor = people.filter((p) => p.zone === 'floor' && p.carrierId < 0 && p.role !== 'carrier');
    const goals = dir.out.currentGoal;
    const low = floor.filter((p) => goals[p.id] === 'crouch').length / floor.length;
    expect(low).toBeGreaterThan(0.5);
    expect(low).toBeLessThan(0.85);

    // frozen: no frame of any clip moves
    const before = dir.out.poseParams.slice();
    step(dir, show, 0.1);
    for (const p of floor) expect(dir.out.poseParams[p.id * POSE_STRIDE + 2]).toBe(before[p.id * POSE_STRIDE + 2]);

    drop(dir, show);
    const leftAt = new Map<number, number>();
    const start = show.time;
    for (let k = 0; k < 90; k++) {
      step(dir, show, 1 / 60);
      for (const p of floor) if (!leftAt.has(p.id) && goals[p.id] !== 'crouch' && dir.out.poseParams[p.id * POSE_STRIDE + POSE.lift] > 0.02) leftAt.set(p.id, show.time - start);
    }
    const mean = (from: number, to: number) => {
      const t = floor.filter((p) => p.frontDist >= from && p.frontDist < to).map((p) => leftAt.get(p.id) ?? 9);
      return t.reduce((a, b) => a + b, 0) / t.length;
    };
    expect(leftAt.size / floor.length).toBeGreaterThan(0.95);
    expect(mean(0, 3)).toBeLessThan(0.15);
    expect(mean(10, 14)).toBeGreaterThan(mean(0, 3) + 0.12);
    expect(mean(22, 30)).toBeGreaterThan(mean(10, 14) + 0.15);
    expect(mean(22, 30)).toBeLessThan(0.8);
    expect(count(goals, (g) => g === 'jump' || g === 'jumpWild')).toBeGreaterThan(550);

    step(dir, show, 2);
    expect(dir.out.moshOpen).toBeGreaterThan(0.5);
    // it settles into mixed dancing
    show.dropEnergy = 0.15;
    show.energy = 0.7;
    step(dir, show, 8);
    expect(count(goals, (g) => g === 'jump' || g === 'jumpWild')).toBeLessThan(180);
    expect(new Set(goals).size).toBeGreaterThan(10);
  });

  it('lets go of the breath when the lights come back without a drop', () => {
    const { dir } = makeDirector(200, true);
    const show = newShow('groove', 0.6);
    step(dir, show, 2);
    show.blackout = 1;
    step(dir, show, 0.6);
    const a = dir.out.poseParams[20 * POSE_STRIDE + 2];
    step(dir, show, 0.1);
    expect(dir.out.poseParams[20 * POSE_STRIDE + 2]).toBe(a);
    show.blackout = 0;
    step(dir, show, 0.2);
    expect(dir.out.poseParams[20 * POSE_STRIDE + 2]).not.toBe(a);
  });

  it('never lets a layer pop when a move is interrupted', () => {
    // the weight of a layer that has just been pushed down must be the weight it had
    const { dir, people } = makeDirector(400, true);
    const show = newShow('breakdown', 0.3);
    step(dir, show, 3);
    toBlackout(dir, show);
    drop(dir, show);
    const pose = dir.out.poseParams;
    let last = pose.slice();
    for (let k = 0; k < 200; k++) {
      step(dir, show, 1 / 60);
      for (const p of people) {
        const o = p.id * POSE_STRIDE;
        const pushed = pose[o + 3] < last[o + 3] - 0.3;
        if (pushed) expect(Math.abs(pose[o + 7] - last[o + 3])).toBeLessThan(0.12);
        expect(Math.abs(pose[o + POSE.crouch] - last[o + POSE.crouch])).toBeLessThan(0.45);
      }
      last = pose.slice();
    }
  });
});

describe('when the beat counter jumps to another place in the track', () => {
  interface Inside { clock: Float64Array; speed0: Float32Array; shift0: Float64Array }
  it('nobody runs through the beats that were not played', () => {
    for (const section of ['groove', 'buildup', 'drop'] as const) for (const skipped of [2, 13, 28]) {
      const { dir, people } = makeDirector(300, true), { clock } = dir as unknown as Inside;
      const show = newShow(section, 0.7);
      step(dir, show, 2);
      show.beat += skipped;
      show.skipped += skipped;
      for (let k = 0; k < 60; k++) {
        const before = clock.slice();
        step(dir, show, 1 / 60);
        for (const p of people) {
          const speed = (clock[p.id] - before[p.id]) * 60 / (show.bpm / 60);
          expect(speed, `person ${p.id}, ${skipped} beats, ${section}`).toBeLessThan(1.4);
          expect(speed, `person ${p.id}, ${skipped} beats, ${section}`).toBeGreaterThan(0.6);
        }
      }
    }
  });
  it('the next jump is on the beat all the same', () => {
    const { dir, people } = makeDirector(300, true), { clock, speed0, shift0 } = dir as unknown as Inside;
    const show = newShow('breakdown', 0.4);
    step(dir, show, 2);
    show.beat += 13;
    show.skipped += 13;
    step(dir, show, 1);
    drop(dir, show);
    step(dir, show, 1.5);
    const jumpers = people.filter((p) => dir.out.currentGoal[p.id] === 'jumpWild' || dir.out.currentGoal[p.id] === 'jump');
    expect(jumpers.length).toBeGreaterThan(80);
    for (const { id } of jumpers) {
      const off = (clock[id] * speed0[id] + shift0[id] - show.beat * speed0[id]) % 1;
      expect(Math.min(Math.abs(off), 1 - Math.abs(off)), `person ${id}`).toBeLessThan(0.2);
    }
  });
});

describe('calm music and calm people', () => {
  it('keeps the arms down in an intro and lets friends talk', () => {
    const { dir, people } = makeDirector(1200, true);
    const show = newShow('intro', 0.3);
    step(dir, show, 10);
    const goals = dir.out.currentGoal;
    const arms = ['handsUp', 'riseUp', 'reachUp', 'fistPump', 'jump', 'jumpWild', 'cheer', 'armWave'];
    expect(count(goals, (g) => arms.includes(g))).toBeLessThan(60);
    expect(count(goals, (g) => g === 'talk')).toBeGreaterThan(100);
    const front = people.filter((p) => p.role === 'barrier').map((p) => goals[p.id]);
    expect(new Set(front).size).toBeGreaterThanOrEqual(5);
    // attention is uneven: heads point in many directions
    const yaw = people.filter((p) => p.role === 'barrier').map((p) => dir.out.heading[p.id] + dir.out.poseParams[p.id * POSE_STRIDE + POSE.headYaw]);
    expect(Math.max(...yaw) - Math.min(...yaw)).toBeGreaterThan(0.8);
  });

  it('spreads phone lights through a breakdown', () => {
    const { dir } = makeDirector(1200, true);
    const show = newShow('breakdown', 0.32);
    step(dir, show, 2.5);
    const early = count(dir.out.torchActive, (v) => v > 0.4);
    step(dir, show, 11);
    const late = count(dir.out.torchActive, (v) => v > 0.4);
    expect(late).toBeGreaterThan(early * 1.5);
    expect(late).toBeGreaterThan(150);
    expect(late).toBeLessThan(650);
  });

  it('gets impatient in silence', () => {
    const { dir } = makeDirector(600, true);
    const show = newShow('groove', 0.6);
    step(dir, show, 3);
    Object.assign(show, { section: 'silence', energy: 0, bpm: 0, beatConfidence: 0 });
    step(dir, show, 2.6);
    expect(count(dir.out.currentGoal, (g) => g === 'clap')).toBeLessThan(25);
    step(dir, show, 6);
    expect(count(dir.out.currentGoal, (g) => g === 'clap')).toBeGreaterThan(60);
    expect(count(dir.out.currentGoal, (g) => g === 'shrug')).toBeGreaterThan(20);
  });
});

describe('answers to the DJ', () => {
  function reactTo(type: Parameters<CrowdDirector['onEvent']>[0]['type'], wait = 0.7) {
    const made = makeDirector(900, true);
    const show = newShow('groove', 0.6);
    step(made.dir, show, 3);
    made.dir.onEvent({ type, time: show.time, beat: show.beat, strength: 1 }, show);
    step(made.dir, show, wait);
    return { ...made, show, goals: made.dir.out.currentGoal };
  }
  const front = (people: readonly { frontDist: number; role: string }[], m: number) => people.map((p, i) => (p.frontDist < m && p.role !== 'security' ? i : -1)).filter((i) => i >= 0);

  it('waves back in the front rows only', () => {
    const { goals, people } = reactTo('wave');
    const near = front(people, 8);
    expect(near.filter((i) => goals[i] === 'wave').length / near.length).toBeGreaterThan(0.4);
    expect(people.filter((p) => p.frontDist > 14 && goals[p.id] === 'wave').length).toBe(0);
  });

  it('points and laughs at a scratch, grabs its head at a backspin and a fakeout, hops in a loop roll, cheers after a cut', () => {
    const scratch = reactTo('scratch');
    const near = front(scratch.people, 10);
    expect(near.filter((i) => scratch.goals[i] === 'point').length / near.length).toBeGreaterThan(0.25);
    expect(count(reactTo('backspin').goals, (g) => g === 'handsOnHead')).toBeGreaterThan(300);
    expect(count(reactTo('fakeout', 1.1).goals, (g) => g === 'handsOnHead')).toBeGreaterThan(400);
    expect(count(reactTo('loopRoll').goals, (g) => g === 'stutterHop')).toBeGreaterThan(400);
    expect(count(reactTo('cut', 1.2).goals, (g) => g === 'cheer' || g === 'applause')).toBeGreaterThan(500);
    expect(count(reactTo('trackLoaded').goals, (g) => g === 'cheer')).toBeLessThan(120);
    expect(count(reactTo('bassReturn').goals, (g) => g === 'jump')).toBeGreaterThan(200);
  });

  it('winces when two decks clash and looks up at confetti', () => {
    const clash = reactTo('clash', 1.2);
    expect(count(clash.goals, (g) => g === 'wince' || g === 'shrug')).toBeGreaterThan(400);
    const sky = reactTo('confetti', 1.2);
    const near = front(sky.people, 12);
    const pitch = near.map((i) => sky.dir.out.poseParams[i * POSE_STRIDE + POSE.headPitch]);
    expect(pitch.reduce((a, b) => a + b, 0) / near.length).toBeLessThan(-0.18);
  });

  it('meets the eyes of the DJ', () => {
    const { dir, people, show } = reactTo('wave', 1.5);
    const p = people.find((q) => q.role === 'barrier' && q.x > 2)!;
    const to = new THREE.Vector3(p.x, 1.6, p.z).sub(new THREE.Vector3(...VENUE.eye)).normalize();
    dir.setCameraView(...VENUE.eye, to.x, to.y, to.z);
    step(dir, show, 0.6);
    const o = p.id * POSE_STRIDE;
    const yaw = dir.out.heading[p.id] + dir.out.poseParams[o + POSE.headYaw] + dir.out.poseParams[o + POSE.spineYaw];
    const wanted = Math.atan2(VENUE.eye[0] - p.x, VENUE.eye[2] - p.z);
    expect(Math.abs(yaw - wanted)).toBeLessThan(0.3);
    expect(dir.out.poseParams[o + POSE.headPitch]).toBeLessThan(-0.1);
  });
});

describe('faces', () => {
  const near = (people: readonly { frontDist: number; role: string }[]) => people.map((p, i) => (p.frontDist < 15 && p.role !== 'security' ? i : -1)).filter((i) => i >= 0);

  it('shouts on the drop, opens and closes the mouth with the beat and blinks', () => {
    const { dir, people } = makeDirector(700, true);
    const show = newShow('breakdown', 0.3);
    step(dir, show, 6);
    const face = dir.out.face;
    const ids = near(people);
    const closed = ids.filter((i) => face[i * 4 + 2] > 0.8).length;
    expect(closed).toBeGreaterThan(ids.length * 0.08);
    expect(closed).toBeLessThan(ids.length * 0.6);

    toBlackout(dir, show);
    drop(dir, show);
    step(dir, show, 0.6);
    expect(ids.filter((i) => face[i * 4 + 1] > 0.6).length / ids.length).toBeGreaterThan(0.45);

    step(dir, show, 4);
    const lo = new Float32Array(people.length).fill(9);
    const hi = new Float32Array(people.length);
    let blinks = 0;
    let shut = false;
    const one = ids.find((i) => dir.out.currentGoal[i] === 'jump')!;
    for (let k = 0; k < 480; k++) {
      step(dir, show, 1 / 60);
      for (const i of ids) {
        lo[i] = Math.min(lo[i], face[i * 4 + 1]);
        hi[i] = Math.max(hi[i], face[i * 4 + 1]);
      }
      const now = face[one * 4 + 2] > 0.7;
      if (now && !shut) blinks++;
      shut = now;
    }
    expect(ids.filter((i) => hi[i] - lo[i] > 0.35).length / ids.length).toBeGreaterThan(0.3);
    expect(blinks).toBeGreaterThan(0);
    expect(Array.from(face).every(Number.isFinite)).toBe(true);
  });

  it('smiles in a groove, each a little differently, and stops smiling in a clash', () => {
    const { dir, people } = makeDirector(500, true);
    const show = newShow('groove', 0.65);
    step(dir, show, 4);
    const ids = near(people);
    const mean = () => ids.reduce((s, i) => s + dir.out.face[i * 4], 0) / ids.length;
    const happy = mean();
    expect(happy).toBeGreaterThan(0.2);
    expect(Math.max(...ids.map((i) => dir.out.face[i * 4])) - Math.min(...ids.map((i) => dir.out.face[i * 4]))).toBeGreaterThan(0.4);
    show.confusion = 0.9;
    step(dir, show, 1.5);
    expect(mean()).toBeLessThan(0);
  });
});

describe('signs', () => {
  it('carries the name of the DJ when there is one', () => {
    expect(signTexts(3, 'nova')).toEqual(['WE \u2665', 'NOVA']);
    expect(signTexts(7, ' nova ')).toEqual(['NOVA!!', '']);
    expect(signTexts(7, '')).toEqual(['BEST NIGHT', 'EVER!!']);
    expect(signTexts(0, 'nova')[0]).toBe('DROP IT!');
  });
});
