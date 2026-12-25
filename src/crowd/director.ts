/**
 * ROOM DIRECTOR AND CROWD BEHAVIOUR
 *
 * Reads the show state and its events and gives every person a goal, a posture, a place to look and a face. Nothing in here allocates
 * during update(): all state lives in typed arrays, and the per-person steps only pass the person's index around.
 *
 * How a reaction travels: an event becomes a wave with a start time and a delay per metre. A person perceives it when the wave has
 * reached the own row plus a small personal delay, then changes what they do, on the spot for strong moments, on the next beat for calm ones.
 */
import type { Section, ShowEvent, ShowState } from '../core/types';
import { VENUE } from '../core/venue';
import { CLOCK, ClipLibrary, FRACTION, FRAME_A, FRAME_B, REAL, type ClipGoal } from './clips';
import { FaceDriver } from './faces';
import { MOSH_CENTER, type PlacedPerson } from './placement';
import { clamp, clamp01, hash2, lerp, smoothstep, valueNoise2D, wrapAngle } from './rng';

export const BODY_MASK_UPPER = 1;
export const BODY_MASK_RIGHT_ARM = 3;
export const BODY_MASK_LEFT_ARM = 4;

/** Floats per person for the pose pass, see POSE_FRAG for the layout */
export const POSE_STRIDE = 28;
export const POSE = {
  layer0: 0, layer1: 4, layer2: 8, overlay: 12,
  avatar: 16, crouch: 17, spinePitch: 18, spineRoll: 19,
  headYaw: 20, headPitch: 21, armRaise: 22, tremble: 23,
  lift: 24, beatPulse: 25, spineYaw: 26,
} as const;

/** The explosion on beat 1 crosses the 30 m floor in about 0.65 s: fast enough to feel like one hit, slow enough to see it run */
export const DROP_DELAY_PER_M = 0.022;

// what a wave can carry. The order of the first ones is also their priority when several arrive together
export const REACT = {
  none: 0, clash: 1, fakeout: 2, backspin: 3, wave: 4, scratch: 5, loopRoll: 6, cheer: 7, bassReturn: 8, track: 9,
} as const;
const W_PREDROP = 10;
const W_FILTER = 11;
const W_ACCENT = 12;
const W_SKY = 13;
const WAVE_TYPES = 14;
const MAX_WAVES = 24;

const SECTION_CODE: Record<Section, number> = { silence: 0, intro: 1, groove: 2, breakdown: 3, buildup: 4, drop: 5, outro: 6 };
const SILENCE = 0, INTRO = 1, GROOVE = 2, BREAKDOWN = 3, BUILDUP = 4, DROP = 5, OUTRO = 6;

const NEIGHBOURS = 4;
/** pelvis of a rider relative to the neck joint of the carrier, metres */
const SEAT_ABOVE_NECK = 0.07;
const SEAT_BEHIND = 0.1;

const LOOK_DJ = 0, LOOK_PARTNER = 1, LOOK_AROUND = 2, LOOK_UP = 3, LOOK_DOWN = 4;

/** The measures of an avatar the behaviour needs, metres */
export interface AvatarBody {
  sex: 'f' | 'm';
  height: number;
  hipHeight: number;
  neckY: number;
}

/** Everything the renderer, the props and the faces need, one entry per person */
export interface CrowdSimOutput {
  count: number;
  posX: Float32Array;
  posY: Float32Array;
  posZ: Float32Array;
  heading: Float32Array;
  /** POSE_STRIDE floats per person */
  poseParams: Float32Array<ArrayBuffer>;
  phoneActive: Float32Array;
  torchActive: Float32Array;
  signActive: Float32Array;
  sweatLevel: Float32Array;
  /** 4 floats per person: smile, shout, closed eyes, unused. Weights of the face morphs, a negative smile pulls the corners down */
  face: Float32Array;
  currentGoal: ClipGoal[];
  overlayGoal: (ClipGoal | null)[];
  moshOpen: number;
  shoulderActive: number;
}

/** What the faces need to know about the bodies. Shared arrays, never copied */
export interface FaceInputs {
  goal: readonly ClipGoal[];
  react: Uint8Array;
  section: Int8Array;
  sectionSince: Float64Array;
  dropAt: Float64Array;
  clock: Float64Array;
  frozen: Uint8Array;
  sky: Float32Array;
}

export class CrowdDirector {
  readonly people: readonly PlacedPerson[];
  readonly out: CrowdSimOutput;
  private readonly clips: ClipLibrary;
  private readonly sex: ('f' | 'm')[];
  private readonly bodies: readonly AvatarBody[];
  /** up to NEIGHBOURS people close by, -1 = none */
  private readonly neighbours: Int16Array;
  private readonly rootA = new Float32Array(3);
  private readonly rootB = new Float32Array(3);
  private readonly faces: FaceDriver;

  // three chained base layers (newest first), so that a move that is interrupted half way never pops
  private readonly clip0: Int16Array;
  private readonly clip1: Int16Array;
  private readonly clip2: Int16Array;
  private readonly speed0: Float32Array;
  private readonly speed1: Float32Array;
  private readonly speed2: Float32Array;
  private readonly shift0: Float64Array;
  private readonly shift1: Float64Array;
  private readonly shift2: Float64Array;
  private readonly blend0: Float32Array;
  private readonly blend1: Float32Array;
  private readonly rate0: Float32Array;
  private readonly rate1: Float32Array;
  // overlay on one arm or the upper body
  private readonly overClip: Int16Array;
  private readonly overNext: Int16Array;
  private readonly overMask: Uint8Array;
  private readonly overMaskNext: Uint8Array;
  private readonly overWeight: Float32Array;

  // perception
  private readonly clock: Float64Array;
  private readonly seenSection: Int8Array;
  private readonly seenAt: Float64Array;
  private readonly dropAt: Float64Array;
  private readonly react: Uint8Array;
  private readonly frozen: Uint8Array;
  private readonly wasFrozen: Uint8Array;
  private readonly context: Int32Array;
  private readonly stage: Uint8Array;
  private readonly slot: Uint16Array;
  private readonly nextDecide: Float64Array;
  private readonly popAt: Float64Array;
  private readonly sky: Float32Array;
  private readonly imp = new Float32Array(WAVE_TYPES);

  // smoothed posture
  private readonly crouch: Float32Array;
  private readonly spinePitch: Float32Array;
  private readonly spineRoll: Float32Array;
  private readonly spineYaw: Float32Array;
  private readonly headYaw: Float32Array;
  private readonly headPitch: Float32Array;
  private readonly armRaise: Float32Array;
  private readonly tremble: Float32Array;
  private readonly lift: Float32Array;
  private readonly turn: Float32Array;
  private readonly shoulderBlend: Float32Array;
  private readonly moshBlend: Float32Array;

  // where people look
  private readonly lookMode: Uint8Array;
  private readonly lookUntil: Float64Array;
  private readonly lookYaw: Float32Array;
  private readonly lookPitch: Float32Array;

  // what the plan wants from the props
  private readonly wantPhone: Float32Array;
  private readonly wantTorch: Float32Array;

  // fixed traits, 0..1, independent of each other
  private readonly trait: Float32Array;
  private readonly partner: Int32Array;
  /** standing height */
  private readonly tall: Float32Array;
  private readonly homeX: Float32Array;
  private readonly homeZ: Float32Array;
  private readonly homeHeading: Float32Array;
  private readonly wantTurn: Float32Array;
  // where the mosh pit pushes its people, and how far they turn towards it
  private readonly inMosh: Uint8Array;
  private readonly pushX: Float32Array;
  private readonly pushZ: Float32Array;
  private readonly pushTurn: Float32Array;

  // waves
  private readonly wType = new Uint8Array(MAX_WAVES);
  private readonly wOn = new Uint8Array(MAX_WAVES);
  private readonly wStart = new Float64Array(MAX_WAVES);
  private readonly wDur = new Float32Array(MAX_WAVES);
  private readonly wStrength = new Float32Array(MAX_WAVES);
  private readonly wDelay = new Float32Array(MAX_WAVES);
  private readonly wReach = new Float32Array(MAX_WAVES);
  private wNext = 0;
  private wavesOn = 0;

  // room
  private show!: ShowState;
  private now = -1;
  private dt = 1 / 60;
  private bps = 2;
  private section = SILENCE;
  private sectionAt = 0;
  private sectionCount = 0;
  private dropEventAt = -100;
  private darkSince = -1;
  private roomFrozen = false;
  private bassGone = false;
  private moshOpen = 0;
  private shoulderActive = 0;
  private confusion = 0;
  // damping factors of this frame
  private k3 = 0;
  private k5 = 0;
  private k8 = 0;
  private k20 = 0;
  private sweat = 0;
  /** beats of delay per second of personal timing offset */
  private lazy = 2;
  /** 0..1 over the last beats before the drop */
  private near = 0;
  private sweatRate = 0;

  // the plan of the person that is deciding right now
  private pGoal: ClipGoal = 'idle';
  private pBlend = 0.5;
  private pSpeed = 1;
  private pEnergy = 0.5;
  private pOver: ClipGoal | null = null;
  private pMask = BODY_MASK_RIGHT_ARM;
  private readonly roll = new Float32Array(4);

  private readonly sample = new Float64Array(5);

  private camX: number = VENUE.eye[0];
  private camY: number = VENUE.eye[1];
  private camZ: number = VENUE.eye[2];
  private camDirX = 0;
  private camDirY = -0.17;
  private camDirZ = -0.985;
  private camIsPov = true;

  constructor(
    people: readonly PlacedPerson[],
    clips: ClipLibrary,
    bodies: readonly AvatarBody[],
  ) {
    this.people = people;
    this.clips = clips;
    this.sex = people.map((p) => bodies[p.avatarIndex].sex);
    this.bodies = bodies;
    this.neighbours = findNeighbours(people);
    const n = people.length;
    const f32 = (): Float32Array => new Float32Array(n);
    const f64 = (): Float64Array => new Float64Array(n);

    this.out = {
      count: n,
      posX: f32(), posY: f32(), posZ: f32(), heading: f32(),
      poseParams: new Float32Array(n * POSE_STRIDE),
      phoneActive: f32(), torchActive: f32(), signActive: f32(), sweatLevel: f32(),
      face: new Float32Array(n * 4),
      currentGoal: new Array<ClipGoal>(n).fill('idle'),
      overlayGoal: new Array<ClipGoal | null>(n).fill(null),
      moshOpen: 0,
      shoulderActive: 0,
    };

    this.clip0 = new Int16Array(n); this.clip1 = new Int16Array(n); this.clip2 = new Int16Array(n);
    this.speed0 = f32().fill(1); this.speed1 = f32().fill(1); this.speed2 = f32().fill(1);
    this.shift0 = f64(); this.shift1 = f64(); this.shift2 = f64();
    this.blend0 = f32().fill(1); this.blend1 = f32().fill(1);
    this.rate0 = f32().fill(2); this.rate1 = f32().fill(2);
    this.overClip = new Int16Array(n).fill(-1); this.overNext = new Int16Array(n).fill(-1);
    this.overMask = new Uint8Array(n); this.overMaskNext = new Uint8Array(n);
    this.overWeight = f32();

    this.clock = f64();
    this.seenSection = new Int8Array(n);
    this.seenAt = f64();
    this.dropAt = f64().fill(-100);
    this.react = new Uint8Array(n);
    this.frozen = new Uint8Array(n);
    this.wasFrozen = new Uint8Array(n);
    this.context = new Int32Array(n).fill(-1);
    this.stage = new Uint8Array(n);
    this.slot = new Uint16Array(n);
    this.nextDecide = f64();
    this.popAt = f64().fill(-100);
    this.sky = f32();

    this.crouch = f32(); this.spinePitch = f32(); this.spineRoll = f32(); this.spineYaw = f32();
    this.headYaw = f32(); this.headPitch = f32(); this.armRaise = f32(); this.tremble = f32(); this.lift = f32();
    this.turn = f32(); this.shoulderBlend = f32(); this.moshBlend = f32();

    this.lookMode = new Uint8Array(n); this.lookUntil = f64(); this.lookYaw = f32(); this.lookPitch = f32();
    this.wantPhone = f32(); this.wantTorch = f32();

    this.trait = new Float32Array(n * 4);
    this.partner = new Int32Array(n);
    this.tall = f32(); this.homeX = f32(); this.homeZ = f32(); this.homeHeading = f32(); this.wantTurn = f32();
    this.inMosh = new Uint8Array(n); this.pushX = f32(); this.pushZ = f32(); this.pushTurn = f32();
    for (let i = 0; i < n; i++) {
      const p = people[i];
      for (let k = 0; k < 4; k++) this.trait[i * 4 + k] = hash2(i * 7 + k, 911 + k * 53);
      this.partner[i] = p.partnerId;
      this.tall[i] = bodies[p.avatarIndex].height * p.scale;
      this.homeX[i] = p.x;
      this.homeZ[i] = p.z;
      this.homeHeading[i] = p.heading;
      if (p.inMoshZone) {
        this.inMosh[i] = 1;
        this.pushX[i] = p.moshPushX;
        this.pushZ[i] = p.moshPushZ;
        this.pushTurn[i] = wrapAngle(Math.atan2(MOSH_CENTER.x - p.x - p.moshPushX, MOSH_CENTER.z - p.z - p.moshPushZ) - p.heading) * 0.4;
      }
      this.out.posX[i] = p.x;
      this.out.posY[i] = p.y;
      this.out.posZ[i] = p.z;
      this.out.heading[i] = p.heading;
    }

    this.faces = new FaceDriver(people, {
      goal: this.out.currentGoal, react: this.react, section: this.seenSection, sectionSince: this.seenAt,
      dropAt: this.dropAt, clock: this.clock, frozen: this.frozen, sky: this.sky,
    }, this.out.face);
  }

  setCameraView(px: number, py: number, pz: number, dx: number, dy: number, dz: number): void {
    this.camX = px;
    this.camY = py;
    this.camZ = pz;
    this.camDirX = dx;
    this.camDirY = dy;
    this.camDirZ = dz;
    this.camIsPov = pz > -2.0 && Math.abs(px) < 5.0 && py < 5.2;
  }

  // ───────────────────────────── Events ─────────────────────────────

  onEvent(event: ShowEvent, show: ShowState): void {
    const s = event.strength;
    const t = show.time;
    switch (event.type) {
      case 'drop':
        this.clearWaves(REACT.clash);
        this.startDrop(t);
        break;
      case 'preDrop': this.pushWave(W_PREDROP, t, 0.7, s, 0.006, 100); break;
      case 'fakeout':
        this.clearWaves(REACT.clash);
        this.pushWave(REACT.fakeout, t, 2.8, s, 0.028, 100);
        break;
      case 'bassReturn': this.pushWave(REACT.bassReturn, t, 1.9, s, 0.018, 100); break;
      case 'filterSweep': this.pushWave(W_FILTER, t, 3.0, s, 0.03, 100); break;
      case 'scratch': this.pushWave(REACT.scratch, t, 2.0, s, 0.028, 13); break;
      case 'backspin': this.pushWave(REACT.backspin, t, 2.3, s, 0.028, 100); break;
      case 'loopRoll': this.pushWave(REACT.loopRoll, t, 1.6, s, 0.022, 100); break;
      case 'hotcue':
      case 'fxHit': this.pushWave(W_ACCENT, t, 0.55, s, 0.016, 100); break;
      case 'cut':
      case 'transitionEnd':
        this.clearWaves(REACT.clash);
        this.pushWave(REACT.cheer, t, 2.6, s, 0.03, 100);
        break;
      case 'clash': this.pushWave(REACT.clash, t, 2.8, s, 0.028, 100); break;
      case 'trackLoaded': this.pushWave(REACT.track, t, 2.2, s, 0.032, 16); break;
      case 'wave': this.pushWave(REACT.wave, t, 3.2, s, 0.04, 12); break;
      case 'co2': this.pushWave(W_SKY, t, 3.2, s, 0.03, 100); break;
      case 'confetti': this.pushWave(W_SKY, t, 6.5, s, 0.032, 100); break;
      default: break;
    }
  }

  private clearWaves(type: number): void {
    for (let w = 0; w < MAX_WAVES; w++) if (this.wType[w] === type) this.wOn[w] = 0;
  }

  private pushWave(type: number, start: number, dur: number, strength: number, delay: number, reach: number): void {
    const w = this.wNext;
    this.wNext = (w + 1) % MAX_WAVES;
    this.wOn[w] = 1;
    this.wType[w] = type;
    this.wStart[w] = start;
    this.wDur[w] = dur;
    this.wStrength[w] = clamp01(strength || 1);
    this.wDelay[w] = delay;
    this.wReach[w] = reach;
  }

  /** every person gets the moment at which the explosion reaches them */
  private startDrop(time: number): void {
    this.dropEventAt = time;
    for (let i = 0; i < this.people.length; i++) {
      this.dropAt[i] = time + this.people[i].frontDist * DROP_DELAY_PER_M + this.trait[i * 4] * 0.045;
    }
  }

  // ───────────────────────────── Frame ─────────────────────────────

  update(show: ShowState): void {
    const seek = this.now < 0 || show.time < this.now - 0.05 || show.time - this.now > 1.5;
    const dt = clamp(show.dt || 1 / 60, 0.001, 0.1);
    this.show = show;
    this.now = show.time;
    this.dt = dt;
    this.bps = (show.bpm > 20 ? show.bpm : 122) / 60;
    this.k3 = 1 - Math.exp(-dt * 3);
    this.k5 = 1 - Math.exp(-dt * 5);
    this.k8 = 1 - Math.exp(-dt * 8.5);
    this.k20 = 1 - Math.exp(-dt * 20);

    this.sweatRate = 1 - Math.exp(-dt * 0.6);
    this.sweat = show.energy * 0.6 + show.hype * 0.3 + show.dropEnergy * 0.35;
    this.near = show.section === 'buildup' ? clamp01(1 - show.dropIn / 6.5) : 0;
    // right after the drop everybody is together, the lazy ones drift off again within a few bars
    this.lazy = this.bps * (1 - 0.8 * (show.section === 'drop' ? clamp01(show.dropEnergy * 1.3 - 0.35) : 0));
    this.updateRoom(seek);
    const n = this.people.length;
    if (seek) this.settleAfterSeek();

    for (let i = 0; i < n; i++) {
      this.perceive(i);
      this.advanceClock(i);
      this.maybeDecide(i);
      this.advanceBlends(i);
      this.move(i);
      this.look(i);
      this.posture(i);
      this.handleProps(i);
      this.write(i);
    }
    this.faces.update(show, dt);
  }

  private updateRoom(seek: boolean): void {
    const show = this.show;
    const code = SECTION_CODE[show.section];
    if (seek) {
      this.section = code;
      this.sectionAt = show.time - Math.max(0, show.sectionTime);
      this.dropEventAt = -100;
      this.wOn.fill(0);
    } else if (code !== this.section) {
      this.section = code;
      this.sectionAt = show.time;
      this.sectionCount++;
      // a drop without its event (manual mode, tests) still has to explode
      if (code === DROP && show.time - this.dropEventAt > 0.3) this.startDrop(show.time);
    }

    this.wavesOn = 0;
    for (let w = 0; w < MAX_WAVES; w++) {
      if (this.wOn[w] === 0) continue;
      if (show.time - this.wStart[w] > this.wDur[w] + 1.6) this.wOn[w] = 0;
      else this.wavesOn++;
    }

    const dark = show.blackout > 0.5 || show.manual.blackout;
    if (!dark) this.darkSince = -1;
    else if (this.darkSince < 0) this.darkSince = show.time;
    // nobody holds still for ever: after a few seconds in the dark the room comes back to life with its phones
    this.roomFrozen = dark && show.time - this.darkSince < 3;

    this.confusion = show.confusion;
    if (show.bassCut > 0.55) this.bassGone = true;
    else if (show.bassCut < 0.35) this.bassGone = false;

    const mosh = code === DROP && !dark ? smoothstep(0.26, 0.7, show.dropEnergy) : 0;
    const riders = code === DROP || (code === BUILDUP && show.buildup > 0.65) || (code === GROOVE && show.energy > 0.74) ? 1 : 0;
    if (seek) {
      this.moshOpen = mosh;
      this.shoulderActive = riders;
    } else {
      this.moshOpen += (mosh - this.moshOpen) * (1 - Math.exp(-this.dt * (mosh > this.moshOpen ? 2.2 : 0.7)));
      this.shoulderActive += (riders - this.shoulderActive) * (1 - Math.exp(-this.dt * 1.1));
    }
    this.out.moshOpen = this.moshOpen;
    this.out.shoulderActive = this.shoulderActive;
  }

  /** After a jump in time everybody is simply already doing what the moment asks for */
  private settleAfterSeek(): void {
    const n = this.people.length;
    for (let i = 0; i < n; i++) {
      this.seenSection[i] = this.section;
      this.seenAt[i] = this.sectionAt;
      this.dropAt[i] = -100;
      this.popAt[i] = -100;
      this.frozen[i] = 0;
      this.wasFrozen[i] = 0;
      this.context[i] = -1;
      this.clock[i] = this.show.beat - this.show.skipped;
      this.shoulderBlend[i] = this.shoulderActive;
      this.moshBlend[i] = this.moshOpen;
      this.lookUntil[i] = 0;
      this.slot[i] = 0;
      this.perceive(i);
      this.contextOf(i);
      this.decide(i);
      this.blend0[i] = 1;
      this.blend1[i] = 1;
      this.nextDecide[i] = this.clock[i] + 2 + this.trait[i * 4 + 1] * 12;
    }
  }

  // ───────────────────────────── Perception ─────────────────────────────

  private perceive(i: number): void {
    const p = this.people[i];
    const imp = this.imp;
    imp.fill(0);
    let react: number = REACT.none;
    const t0 = this.trait[i * 4];
    if (this.wavesOn > 0) {
      const personal = t0 * 0.16;
      for (let w = 0; w < MAX_WAVES; w++) {
        if (this.wOn[w] === 0 || p.frontDist > this.wReach[w]) continue;
        const age = this.now - this.wStart[w] - p.frontDist * this.wDelay[w] - personal;
        if (age < 0 || age > this.wDur[w]) continue;
        const type = this.wType[w];
        const env = (1 - age / this.wDur[w]) * this.wStrength[w];
        if (env > imp[type]) imp[type] = env;
        // a weak signal only moves the attentive ones
        if (type <= REACT.track && this.trait[i * 4 + 2] < 0.35 + 0.75 * this.wStrength[w] && (react === 0 || type < react)) react = type;
      }
    }
    if (this.confusion > 0.18 + 0.3 * t0) react = REACT.clash;
    else if (react === 0 && this.show.scratch > 0.35 && p.frontDist < 12.5) react = REACT.scratch;
    if (p.role === 'security') react = REACT.none;
    this.react[i] = react;
    this.sky[i] = imp[W_SKY];

    // the section arrives with a wave too: a calm one is noticed late and by everybody at another moment
    if (this.seenSection[i] !== this.section) {
      const since = this.now - this.sectionAt;
      const arrived = this.section === DROP
        ? this.now >= this.dropAt[i]
        : since > p.frontDist * 0.03 + t0 * (this.section === BUILDUP ? 0.5 : 1.3);
      if (arrived) {
        if (this.section === DROP) this.popAt[i] = this.now;
        this.seenSection[i] = this.section;
        this.seenAt[i] = this.now;
      }
    }

    // frozen: in the dark, and after it until the drop has reached the own row
    let frozen = false;
    if (p.role !== 'security') {
      if (this.roomFrozen) frozen = this.now - this.darkSince > p.frontDist * 0.004;
      else if (imp[W_PREDROP] > 0.3) frozen = this.section === BUILDUP;
      else if (this.section === DROP && this.now < this.dropAt[i]) frozen = this.frozen[i] === 1;
    }
    this.wasFrozen[i] = this.frozen[i];
    this.frozen[i] = frozen ? 1 : 0;
  }

  private advanceClock(i: number): void {
    const show = this.show;
    if (this.frozen[i] === 1) return;
    const p = this.people[i];
    const old = this.clock[i];
    if (show.beatConfidence < 0.3) {
      this.clock[i] = old + this.dt * 1.9 * (0.88 + this.trait[i * 4 + 3] * 0.24);
      return;
    }
    // a rider moves with the one below
    const offset = p.carrierId >= 0 ? this.people[p.carrierId].timingOffsetSec : p.timingOffsetSec;
    // nobody dances the beats that the counter only jumped over
    const target = show.beat - show.skipped - offset * this.lazy;
    if (this.wasFrozen[i] === 1) {
      // jump to the music, but let the layers that are fading out go on from where they stood
      const back = old - target;
      this.clock[i] = target;
      this.shift0[i] += back * this.speed0[i];
      this.shift1[i] += back * this.speed1[i];
      this.shift2[i] += back * this.speed2[i];
      return;
    }
    const moved = old + this.dt * this.bps;
    let err = (target - moved) % 8;
    if (err > 4) err -= 8;
    else if (err < -4) err += 8;
    this.clock[i] = moved + (Math.abs(err) < 0.04 ? err : err * this.k5);
  }

  // ───────────────────────────── Decisions ─────────────────────────────

  /** What a person knows about the moment, as one number. A new decision is needed when it changes. Also sets stage[i] */
  private contextOf(i: number): number {
    const p = this.people[i];
    const show = this.show;
    const sec = this.seenSection[i];
    const since = this.now - this.seenAt[i];
    const t1 = this.trait[i * 4 + 1];
    const t3 = this.trait[i * 4 + 3];
    let stage = 0;
    if (sec === BUILDUP && this.section === BUILDUP) {
      const row = show.buildup * 1.35 - p.frontDist * 0.014 + (p.energyTrait - 0.5) * 0.3 + (t1 - 0.5) * 0.16;
      stage = row > 0.72 ? 2 : row > 0.28 ? 1 : 0;
      if (show.dropIn < Infinity ? show.dropIn <= 6.4 - t3 * 1.9 : show.buildup > 0.84 + t3 * 0.08) stage = 3;
    } else if (sec === DROP) {
      const left = show.dropEnergy + (t1 - 0.5) * 0.16;
      stage = left > 0.52 || since < 2 ? 0 : left > 0.26 ? 1 : 2;
    } else if (sec === SILENCE) {
      stage = since < 0.9 + t1 * 1.4 ? 0 : since < 3.6 + t3 * 2.2 ? 1 : since < 13 + t3 * 6 ? 2 : 3;
    } else if (sec === BREAKDOWN) {
      // phone lights spread: the keen ones first, then more and more
      stage = p.hasPhone && since > 1 && p.phoneLover + t1 * 0.25 > 1.02 - (since > 11 ? 1 : since / 11) * 0.52 ? 1 : 0;
    }
    this.stage[i] = stage;
    const bass = this.bassGone && (sec === GROOVE || sec === DROP) ? 1 : 0;
    const dark = this.darkSince >= 0 && !this.roomFrozen ? 1 : 0;
    const riding = p.carrierId >= 0 && this.shoulderBlend[i] > 0.2 ? 1 : 0;
    const carrying = p.role === 'carrier' && this.shoulderActive > 0.3 ? 1 : 0;
    const sky = this.sky[i] > 0.12 && t3 < 0.6 ? 1 : 0;
    return this.react[i] | (sec << 4) | (stage << 7) | (bass << 9) | (dark << 10) | ((riding | carrying) << 11) | (sky << 12);
  }

  private maybeDecide(i: number): void {
    if (this.frozen[i] === 1) return;
    const ctx = this.contextOf(i);
    // the own clock also runs when no beat is known
    const beat = this.clock[i];
    const released = this.wasFrozen[i] === 1;
    if (ctx !== this.context[i] || released) {
      const sec = this.seenSection[i];
      const calm = !released && (ctx & 15) === 0 && (this.context[i] & 15) === 0 && sec !== DROP && sec !== BUILDUP;
      if (calm) {
        // calm changes wait for one of the next beats
        if (this.nextDecide[i] > beat + 2) this.nextDecide[i] = Math.floor(beat) + 1 + (this.trait[i * 4 + 2] < 0.5 ? 0 : 1);
        this.context[i] = ctx;
        return;
      }
      this.context[i] = ctx;
      this.decide(i);
    } else if (beat >= this.nextDecide[i] || this.nextDecide[i] > beat + 64) {
      // a move that has only just begun is finished first
      if (this.blend0[i] < 0.6) this.nextDecide[i] = beat + 1;
      else this.decide(i);
    }
  }

  private decide(i: number): void {
    const p = this.people[i];
    const slot = ++this.slot[i];
    const roll = this.roll;
    for (let k = 0; k < 4; k++) roll[k] = hash2(i * 5 + k, slot * 31 + this.sectionCount * 7 + 3);

    this.pBlend = 0.45 + roll[3] * 0.5;
    this.pSpeed = 1;
    this.pEnergy = clamp01(0.2 + this.show.energy * 0.55 + (p.energyTrait - 0.5) * 0.4 + (roll[1] - 0.5) * 0.3);
    this.pOver = null;
    this.pMask = BODY_MASK_RIGHT_ARM;
    this.wantPhone[i] = 0;
    this.wantTorch[i] = 0;

    if (p.role === 'security') {
      this.pGoal = 'security';
    } else if (p.carrierId >= 0 && this.shoulderBlend[i] > 0.2) {
      this.pGoal = 'shoulderRide';
      this.pBlend = 0.4;
    } else if (p.role === 'carrier' && this.shoulderActive > 0.3) {
      this.pGoal = 'carry';
    } else if (this.react[i] !== REACT.none) {
      this.planReaction(i);
    } else {
      this.planSection(i);
    }
    this.planHands(i);
    this.planTurn(i);

    const goal = this.pGoal;
    const calm = isCalm(goal);
    const clip = this.pickClip(i, goal, calm ? p.favoriteMove + slot : p.favoriteMove + (slot >> 1));
    if (clip !== this.clip0[i] || this.pSpeed !== this.speed0[i] || this.wasFrozen[i] === 1) {
      this.clip2[i] = this.clip1[i]; this.speed2[i] = this.speed1[i]; this.shift2[i] = this.shift1[i];
      this.clip1[i] = this.clip0[i]; this.speed1[i] = this.speed0[i]; this.shift1[i] = this.shift0[i];
      this.blend1[i] = this.blend0[i]; this.rate1[i] = this.rate0[i];
      this.clip0[i] = clip;
      this.speed0[i] = this.pSpeed;
      this.blend0[i] = 0;
      this.rate0[i] = 1 / clamp(this.pBlend, 0.1, 1);
      // calm people are anywhere in their loop, dancers start on another pair of beats, jumpers all leave the floor together
      const together = goal === 'jump' || goal === 'jumpWild' || goal === 'crouch' || goal === 'carry' || goal === 'shoulderRide';
      this.shift0[i] = calm ? roll[2] * 8 : (together ? 0 : Math.floor(roll[2] * 4) * 2) + (this.show.skipped % 8) * this.pSpeed; // a new move begins with the bar of the music
    }
    this.out.currentGoal[i] = goal;
    this.out.overlayGoal[i] = this.pOver;
    this.overNext[i] = this.pOver === null ? -1 : this.clips.pick(this.pOver, this.sex[i], p.favoriteMove);
    this.overMaskNext[i] = this.pMask;

    const sec = this.seenSection[i];
    const beats = sec === DROP || sec === BUILDUP ? 8 : sec === GROOVE ? 8 + Math.floor(roll[1] * 3) * 8 : 6 + Math.floor(roll[1] * 14);
    this.nextDecide[i] = Math.floor(this.clock[i]) + beats;
    if (this.react[i] !== REACT.none) this.nextDecide[i] = this.clock[i] + 8;
  }

  /** a clip that none of the direct neighbours is doing, as far as the library allows */
  private pickClip(i: number, goal: ClipGoal, variant: number): number {
    let clip = 0;
    for (let k = 0; k < 4; k++) {
      clip = this.clips.pick(goal, this.sex[i], variant + k, this.pEnergy);
      let taken = false;
      for (let q = 0; q < NEIGHBOURS; q++) {
        const other = this.neighbours[i * NEIGHBOURS + q];
        if (other >= 0 && this.clip0[other] === clip) taken = true;
      }
      if (!taken) break;
    }
    return clip;
  }

  private planReaction(i: number): void {
    const p = this.people[i];
    const r = this.roll[0];
    const t2 = this.trait[i * 4 + 2];
    this.pBlend = 0.2 + this.roll[3] * 0.18;
    switch (this.react[i]) {
      case REACT.clash:
        this.pGoal = r < 0.36 ? 'wince' : r < 0.68 ? 'shrug' : r < 0.86 ? 'idle' : 'talk';
        break;
      case REACT.fakeout:
        this.pGoal = r < 0.72 ? 'handsOnHead' : r < 0.86 ? 'point' : 'shrug';
        break;
      case REACT.backspin:
        this.pGoal = r < 0.62 ? 'handsOnHead' : r < 0.82 ? 'cheer' : 'point';
        break;
      case REACT.wave:
        this.pGoal = r < 0.7 ? 'wave' : r < 0.82 ? 'heart' : r < 0.92 ? 'cheer' : 'reachUp';
        this.pBlend = 0.3;
        break;
      case REACT.scratch:
        this.pGoal = r < 0.45 ? 'point' : r < 0.62 ? 'fistPump' : r < 0.8 ? 'cheer' : 'bounce';
        break;
      case REACT.loopRoll:
        this.pGoal = 'stutterHop';
        this.pSpeed = 2;
        this.pBlend = 0.16;
        break;
      case REACT.cheer:
        this.pGoal = r < 0.5 + p.fanLevel * 0.25 ? 'cheer' : r < 0.86 ? 'applause' : 'handsUp';
        break;
      case REACT.track:
        if (t2 < p.fanLevel * 0.32) this.pGoal = 'cheer';
        else this.planSection(i);
        break;
      default:
        // the bass is back: slam into it
        this.pGoal = r < 0.42 ? 'jump' : r < 0.62 ? 'fistPump' : r < 0.78 ? 'handsUp' : 'grooveHard';
        this.pBlend = 0.16;
        break;
    }
    if (p.role === 'tired' && this.react[i] !== REACT.clash) this.pGoal = r < 0.5 ? 'nod' : 'applause';
  }

  private planSection(i: number): void {
    const p = this.people[i];
    const sec = this.seenSection[i];
    const r = this.roll[0];
    const stage = this.stage[i];
    switch (sec) {
      case SILENCE:
        this.pBlend = 0.6 + this.roll[3] * 0.4;
        if (stage === 0) this.pGoal = r < 0.75 ? 'idle' : 'nod';
        else if (stage === 1) this.pGoal = r < 0.2 ? 'shrug' : r < 0.42 && p.partnerId >= 0 ? 'talk' : r < 0.55 && p.hasPhone ? 'phone' : 'idle';
        else if (stage === 2) this.pGoal = r < 0.2 + p.fanLevel * 0.32 ? 'clap' : r < 0.64 ? 'idle' : r < 0.76 ? 'shrug' : r < 0.9 ? 'talk' : 'phone';
        else this.pGoal = r < 0.14 ? 'clap' : r < 0.45 ? 'talk' : r < 0.6 ? 'phone' : r < 0.66 ? 'shrug' : 'idle';
        break;

      case BREAKDOWN:
        this.pBlend = 0.6 + this.roll[3] * 0.4;
        if (p.role === 'tired') this.pGoal = 'tired';
        else if (stage === 1) this.pGoal = r < 0.78 ? 'phoneTorch' : 'phone';
        else if (this.pairRoll(i) < 0.2) this.pGoal = 'hug';
        else if (p.role === 'backSocial') this.pGoal = r < 0.35 ? 'talk' : r < 0.6 && p.hasDrink ? 'drink' : r < 0.85 ? 'sway' : 'nod';
        else this.pGoal = r < 0.44 ? 'sway' : r < 0.6 + 0.12 * p.fanLevel ? 'armWave' : r < 0.8 ? 'nod' : r < 0.92 ? 'lookUp' : 'idle';
        break;

      case BUILDUP:
        this.planBuildup(i, r, stage);
        break;

      case DROP:
        this.planDrop(i, r, stage);
        break;

      default:
        this.planDance(i);
        break;
    }
  }

  private planBuildup(i: number, r: number, stage: number): void {
    const p = this.people[i];
    const barrier = p.role === 'barrier';
    this.pBlend = 0.3 + this.roll[3] * 0.25;
    if (p.role === 'tired' && stage < 3) {
      this.pGoal = stage === 0 ? 'nod' : 'clap';
    } else if (stage === 0) {
      this.pGoal = r < 0.3 ? 'bounce' : r < 0.5 ? 'nod' : r < 0.68 ? 'groove' : r < 0.84 ? 'clap' : 'sway';
    } else if (stage === 1) {
      this.pGoal = r < 0.42 ? 'clap' : r < 0.6 ? 'riseUp' : r < 0.8 ? 'bounce' : barrier ? 'barrierDrive' : 'fistPump';
    } else if (stage === 2) {
      if (r < 0.4) {
        this.pGoal = 'clapFast';
        this.pSpeed = 2;
      } else {
        this.pGoal = r < 0.62 ? 'riseUp' : r < 0.84 ? 'handsUp' : 'stutterHop';
        if (this.pGoal === 'stutterHop') this.pSpeed = 2;
      }
    } else if (this.goesDown(i)) {
      this.pGoal = 'crouch';
      this.pBlend = 0.4 + this.roll[3] * 0.3;
    } else {
      this.pGoal = r < 0.55 ? 'riseUp' : r < 0.8 ? 'handsUp' : 'clapFast';
      if (this.pGoal === 'clapFast') this.pSpeed = 2;
    }
  }

  /** Who crouches before the drop: whole patches of the floor, because one pulls the next one down. A few in each patch stay up */
  private goesDown(i: number): boolean {
    const p = this.people[i];
    if (p.carrierId >= 0 || p.role === 'carrier' || p.signIndex >= 0 || (p.zone !== 'floor' && p.zone !== 'barrier')) return false;
    const patch = valueNoise2D(p.x * 0.3 + this.sectionCount * 7.3, p.z * 0.3 + 40);
    return this.trait[i * 4 + 1] < (patch < 0.62 ? 0.93 : 0.12) - (p.zone === 'barrier' ? 0.3 : 0);
  }

  private planDrop(i: number, r: number, stage: number): void {
    const p = this.people[i];
    const fresh = this.now - this.dropAt[i] < 0.6;
    this.pBlend = fresh ? 0.11 : 0.26 + this.roll[3] * 0.2;
    if (this.bassGone) {
      this.pGoal = r < 0.5 ? 'float' : r < 0.75 ? 'nod' : 'handsUp';
      this.pBlend = 0.4;
    } else if (p.role === 'tired') {
      this.pGoal = stage === 0 ? 'bounce' : 'nod';
    } else if (p.zone !== 'floor' && p.zone !== 'barrier') {
      this.pGoal = stage === 0 ? (r < 0.3 ? 'jump' : r < 0.65 ? 'handsUp' : r < 0.85 ? 'fistPump' : 'cheer') : r < 0.45 ? 'balconyRail' : r < 0.75 ? 'bounce' : 'fistPump';
    } else if (stage === 0) {
      if (p.role === 'superfan') this.pGoal = r < 0.5 ? 'jumpWild' : r < 0.85 ? 'jump' : 'headbang';
      else if (p.role === 'barrier') this.pGoal = r < 0.42 ? 'jump' : r < 0.6 ? 'handsUp' : r < 0.78 ? 'barrierDrive' : r < 0.9 ? 'fistPump' : 'headbang';
      else this.pGoal = r < 0.62 ? 'jump' : r < 0.78 ? 'handsUp' : r < 0.9 ? 'headbang' : r < 0.95 ? 'jumpWild' : 'fistPump';
      // on beat 1 itself nearly everybody leaves the floor
      if (fresh && r > 0.62 && this.roll[1] < 0.6) this.pGoal = 'jump';
    } else if (stage === 1) {
      if (p.role === 'superfan') this.pGoal = r < 0.6 ? 'jumpWild' : 'fistPump';
      else this.pGoal = r < 0.24 ? 'jump' : r < 0.44 ? 'fistPump' : r < 0.58 ? 'handsUp' : r < 0.7 ? 'headbang' : r < 0.86 ? 'grooveHard' : 'twoStep';
    } else {
      this.planDance(i);
    }
  }

  /** The normal state of a club: from standing and talking up to hard dancing, by the mood of the room, the row and the person */
  private planDance(i: number): void {
    const p = this.people[i];
    const show = this.show;
    const sec = this.seenSection[i];
    const r = this.roll[0];
    const r1 = this.roll[1];
    const mood = show.energy * 0.72 + show.hype * 0.22 + (sec === DROP ? 0.1 : sec === GROOVE ? 0 : -0.2);
    const act = mood + (0.42 - p.depthNorm) * 0.26 + (p.energyTrait - 0.5) * 0.42 + (r1 - 0.5) * 0.24;

    if (this.bassGone) {
      this.pGoal = r < 0.34 ? 'float' : r < 0.6 ? 'nod' : r < 0.8 ? 'sway' : 'clap';
      this.pBlend = 0.4;
    } else if (p.role === 'tired') {
      this.pGoal = r < 0.7 ? 'tired' : 'nod';
    } else if (p.zone !== 'floor' && p.zone !== 'barrier' && r < 0.4) {
      this.pGoal = p.role === 'backSocial' ? (p.hasDrink ? 'drink' : 'talk') : 'balconyRail';
    } else if (p.partnerId >= 0 && this.pairRoll(i) < (p.role === 'backSocial' ? 0.62 : 0.42 - act * 0.4)) {
      this.pGoal = this.pairRoll(i) < 0.03 ? 'hug' : 'talk';
      this.pBlend = 0.6 + this.roll[3] * 0.4;
    } else if (p.role === 'backSocial') {
      this.pGoal = p.hasDrink && r < 0.4 ? 'drink' : r < 0.6 ? 'nod' : r < 0.8 ? 'sway' : 'bounce';
    } else if (p.role === 'superfan' && act > 0.66 && r < 0.45) {
      this.pGoal = 'jumpWild';
    } else if (p.role === 'barrier' && r1 < 0.42) {
      this.pGoal = act > 0.62 ? 'barrierDrive' : 'leanBarrier';
    } else if (p.hasPhone && p.phoneLover > 0.9 && r < 0.5) {
      this.pGoal = 'phone';
    } else if (act < 0.24) {
      this.pGoal = r < 0.6 ? 'idle' : r < 0.85 ? 'nod' : 'sway';
    } else if (act < 0.42) {
      this.pGoal = r < 0.18 ? 'idle' : r < 0.52 ? 'nod' : r < 0.74 ? 'sway' : 'bounce';
    } else if (act < 0.62) {
      this.pGoal = r < 0.4 ? 'bounce' : r < 0.64 ? 'groove' : r < 0.86 ? 'twoStep' : 'nod';
    } else if (act < 0.84) {
      this.pGoal = r < 0.3 ? 'bounce' : r < 0.55 ? 'twoStep' : r < 0.78 ? 'groove' : r < 0.94 ? 'grooveHard' : 'fistPump';
    } else {
      this.pGoal = r < 0.34 ? 'grooveHard' : r < 0.56 ? 'twoStep' : r < 0.78 ? 'fistPump' : r < 0.9 ? 'handsUp' : 'clap';
    }
  }

  /** Both people of a pair get the same number, so they talk or hug at the same time. Alone: 1 */
  private pairRoll(i: number): number {
    const q = this.partner[i];
    if (q < 0) return 1;
    return hash2(Math.min(i, q) * 3 + 1, Math.floor(this.now / 15) * 13 + this.sectionCount * 5);
  }

  /** Phones, signs and cups need an arm */
  private planHands(i: number): void {
    const p = this.people[i];
    const sec = this.seenSection[i];
    const goal = this.pGoal;
    if (goal === 'phone' || goal === 'phoneTorch') {
      if (!p.hasPhone) {
        this.pGoal = 'nod';
      } else {
        this.wantPhone[i] = 1;
        this.wantTorch[i] = goal === 'phoneTorch' ? 1 : 0;
      }
      return;
    }
    if (p.role === 'security' || goal === 'shoulderRide' || goal === 'carry' || goal === 'crouch' || this.react[i] === REACT.clash) return;
    if (p.signIndex >= 0) {
      if (sec !== SILENCE && !(sec === INTRO || sec === OUTRO) && goal !== 'talk') this.pOver = 'handsUp';
      return;
    }
    if (p.hasFlag) {
      if (sec === DROP || sec === GROOVE || sec === BUILDUP) this.pOver = 'handsUp';
      return;
    }
    const filmsDrop = sec === DROP && p.phoneLover > 0.86 && this.roll[2] < 0.55;
    const filmsSky = this.sky[i] > 0.12 && p.phoneLover > 0.62 && this.trait[i * 4 + 3] < 0.6;
    const longDark = this.darkSince >= 0 && !this.roomFrozen && p.phoneLover > 0.6;
    if (p.hasPhone && (filmsDrop || filmsSky || longDark)) {
      this.pGoal = goal === 'jump' || goal === 'jumpWild' || goal === 'handsUp' || goal === 'cheer' ? 'bounce' : goal;
      this.pOver = longDark ? 'phoneTorch' : 'phone';
      this.wantPhone[i] = 1;
      this.wantTorch[i] = longDark ? 1 : 0;
    } else if (this.sky[i] > 0.12 && this.trait[i * 4 + 3] < 0.4 && goal !== 'jump' && goal !== 'jumpWild') {
      this.pGoal = 'reachUp';
    } else if (p.hasDrink && sec !== DROP && sec !== BUILDUP && goal !== 'drink' && goal !== 'clap' && goal !== 'applause') {
      this.pOver = 'drink';
      this.pMask = BODY_MASK_LEFT_ARM;
    }
  }

  // ───────────────────────────── Motion ─────────────────────────────

  private advanceBlends(i: number): void {
    const dt = this.dt;
    if (this.blend0[i] < 1) this.blend0[i] = Math.min(1, this.blend0[i] + dt * this.rate0[i]);
    if (this.blend1[i] < 1) this.blend1[i] = Math.min(1, this.blend1[i] + dt * this.rate1[i]);

    // the arm goes back before it starts something else
    const next = this.overNext[i];
    const w = this.overWeight[i];
    if (next !== this.overClip[i]) {
      const faded = w - dt * 5;
      if (faded > 0) {
        this.overWeight[i] = faded;
      } else {
        this.overWeight[i] = 0;
        this.overClip[i] = next;
        this.overMask[i] = this.overMaskNext[i];
      }
    } else if (next >= 0 && w < 1) {
      this.overWeight[i] = Math.min(1, w + dt * 3.4);
    }
  }

  // The per-person steps below avoid helpers that take or return fractions: when the compiler does not inline such a call, every
  // number becomes an object, and 1,200 people make that visible as garbage

  private move(i: number): void {
    const out = this.out;
    this.turn[i] += (this.wantTurn[i] - this.turn[i]) * this.k3;
    out.posX[i] = this.homeX[i];
    out.posZ[i] = this.homeZ[i];
    out.heading[i] = this.homeHeading[i] + this.turn[i];
    if (this.inMosh[i] === 1) {
      this.moshBlend[i] += (this.moshOpen - this.moshBlend[i]) * this.k5;
      const m = this.moshBlend[i];
      out.posX[i] += this.pushX[i] * m;
      out.posZ[i] += this.pushZ[i] * m;
      out.heading[i] += this.pushTurn[i] * m;
    }
    if (this.people[i].carrierId >= 0) this.ride(i);
  }

  /** Friends who talk or hug turn towards each other */
  private planTurn(i: number): void {
    const p = this.people[i];
    const goal = this.pGoal;
    const q = p.partnerId;
    let turn = 0;
    if (q >= 0 && (goal === 'talk' || goal === 'hug')) {
      const other = this.people[q];
      turn = clamp(wrapAngle(Math.atan2(other.x - p.x, other.z - p.z) - p.heading), -1.25, 1.25) * (goal === 'talk' ? 0.62 : 0.35);
    } else if (goal === 'talk') {
      turn = (this.trait[i * 4] - 0.5) * 1.1;
    }
    this.wantTurn[i] = turn;
  }

  /**
   * The seat is behind the neck of the carrier and moves with the carrier's hips. The clip of the rider keeps the pelvis at standing
   * height, so its own root is taken out completely: thighs stay on the shoulders.
   */
  private ride(i: number): void {
    const p = this.people[i];
    const q = p.carrierId;
    const c = this.people[q];
    const out = this.out;
    this.shoulderBlend[i] += ((this.shoulderActive > 0.5 ? 1 : 0) - this.shoulderBlend[i]) * (1 - Math.exp(-this.dt * 2.2));
    const s = smoothstep(0, 1, this.shoulderBlend[i]);
    const heading = lerp(out.heading[i], c.heading, s);
    const under = this.bodies[c.avatarIndex];
    const hipC = under.hipHeight * c.scale;
    const hipR = this.bodies[p.avatarIndex].hipHeight * p.scale;
    this.clips.root(this.clip0[q], this.clock[q] * this.speed0[q] + this.shift0[q], this.rootA);
    this.clips.root(this.clip0[i], this.clock[i] * this.speed0[i] + this.shift0[i], this.rootB);
    const side = this.rootA[0] * hipC - this.rootB[0] * hipR;
    const ahead = this.rootA[2] * hipC - this.rootB[2] * hipR - SEAT_BEHIND;
    const seat = under.neckY * c.scale + SEAT_ABOVE_NECK + (this.rootA[1] - 1) * hipC;
    const sin = Math.sin(heading);
    const cos = Math.cos(heading);
    out.posX[i] = lerp(p.x, c.x + side * cos + ahead * sin, s);
    out.posZ[i] = lerp(p.z, c.z - side * sin + ahead * cos, s);
    out.posY[i] = lerp(p.y, c.y + seat - this.rootB[1] * hipR, s);
    out.heading[i] = heading;
  }

  /** Picks where a person looks for the next few seconds */
  private pickLook(i: number): void {
    const p = this.people[i];
    const sec = this.seenSection[i];
    const k = Math.floor(this.now * 3);
    const a = hash2(i, k);
    const b = hash2(k, i + 77);
    const front = clamp01(1 - p.frontDist / 12);
    let dj = 0.34, friend = 0.26, around = 0.16, up = 0.06;
    if (sec === SILENCE) { dj = 0.62; friend = 0.2; around = 0.14; up = 0; }
    else if (sec === GROOVE) { dj = 0.42; friend = 0.18; around = 0.1; up = 0.06; }
    else if (sec === BREAKDOWN) { dj = 0.26; friend = 0.12; around = 0.06; up = 0.36; }
    else if (sec === BUILDUP) { dj = 0.7; friend = 0.06; around = 0.03; up = 0.18; }
    else if (sec === DROP) { dj = 0.56; friend = 0.08; around = 0.04; up = 0.18; }
    dj += front * p.fanLevel * 0.2;

    const goal = this.out.currentGoal[i];
    let mode = a < dj ? LOOK_DJ : a < dj + friend ? LOOK_PARTNER : a < dj + friend + around ? LOOK_AROUND : a < dj + friend + around + up ? LOOK_UP : LOOK_DOWN;
    if (goal === 'talk' || goal === 'hug') mode = b < 0.75 ? LOOK_PARTNER : LOOK_AROUND;
    if (this.react[i] !== REACT.none) mode = this.react[i] === REACT.clash && b < 0.35 ? LOOK_PARTNER : LOOK_DJ;
    this.lookMode[i] = mode;
    this.lookUntil[i] = this.now + 1.3 + b * (sec === DROP || sec === BUILDUP ? 2.4 : 4.6);
    if (mode === LOOK_AROUND) {
      this.lookYaw[i] = (b - 0.5) * 1.7;
      this.lookPitch[i] = 0.05 - a * 0.1;
    } else if (mode === LOOK_UP) {
      this.lookYaw[i] = (b - 0.5) * 0.7;
      this.lookPitch[i] = -0.34 - b * 0.2;
    } else if (mode === LOOK_DOWN) {
      this.lookYaw[i] = (b - 0.5) * 0.3;
      this.lookPitch[i] = 0.12 + b * 0.16;
    }
  }

  private look(i: number): void {
    const p = this.people[i];
    if (p.role === 'security') {
      // scans the first rows, stops now and then
      const sweep = Math.sin(this.now * 0.37 + i * 1.9) + 0.4 * Math.sin(this.now * 0.83 + i);
      this.lookYaw[i] = sweep * 0.42;
      this.lookPitch[i] = -0.02;
    } else {
      if (this.now >= this.lookUntil[i] && this.frozen[i] === 0) this.pickLook(i);
      const mode = this.lookMode[i];
      const sky = this.sky[i];
      const q = this.partner[i];
      if (mode === LOOK_DJ || (mode === LOOK_PARTNER && q < 0)) this.lookAtDj(i);
      else if (mode === LOOK_PARTNER) {
        let yaw = Math.atan2(this.out.posX[q] - this.out.posX[i], this.out.posZ[q] - this.out.posZ[i]) - this.out.heading[i];
        if (yaw > Math.PI) yaw -= Math.PI * 2;
        else if (yaw < -Math.PI) yaw += Math.PI * 2;
        this.lookYaw[i] = yaw > 1.05 ? 1.05 : yaw < -1.05 ? -1.05 : yaw;
        this.lookPitch[i] = (this.tall[i] - this.tall[q]) * 0.7;
      }
      // most look up into the confetti, each to another height, some keep their eyes on the DJ
      const t1 = this.trait[i * 4 + 1];
      if (sky > 0.1 && t1 < 0.68) this.lookPitch[i] += (-0.22 - 0.5 * t1 - this.lookPitch[i]) * (sky > 0.625 ? 1 : sky * 1.6);
    }
    this.headYaw[i] += (this.lookYaw[i] * 0.78 - this.headYaw[i]) * this.k5;
    this.spineYaw[i] += (this.lookYaw[i] * 0.22 - this.spineYaw[i]) * this.k3;
    this.headPitch[i] += (this.lookPitch[i] - this.headPitch[i]) * this.k5;
  }

  /** In first person the camera is the DJ's head: whoever looks at the DJ near the middle of the picture meets the user's eyes */
  private lookAtDj(i: number): void {
    const eyeX = this.camIsPov ? this.camX : VENUE.eye[0];
    const eyeY = this.camIsPov ? this.camY : VENUE.eye[1];
    const eyeZ = this.camIsPov ? this.camZ : VENUE.eye[2];
    const dx = eyeX - this.out.posX[i];
    const dz = eyeZ - this.out.posZ[i];
    const dy = eyeY - (this.out.posY[i] + this.tall[i] * 0.93);
    const flat = Math.sqrt(dx * dx + dz * dz) + 0.01;
    let yaw = Math.atan2(dx, dz) - this.out.heading[i];
    if (yaw > Math.PI) yaw -= Math.PI * 2;
    else if (yaw < -Math.PI) yaw += Math.PI * 2;
    yaw = yaw > 1.05 ? 1.05 : yaw < -1.05 ? -1.05 : yaw;
    let pitch = -Math.atan2(dy, flat);
    pitch = pitch < -0.5 ? -0.5 : pitch > 0.45 ? 0.45 : pitch;
    // whoever is looked at straight holds the look, the others are a little less precise
    const facing = this.camIsPov ? -(dx * this.camDirX + dy * this.camDirY + dz * this.camDirZ) / Math.sqrt(flat * flat + dy * dy) : 0;
    const exact = facing > 0.94 && flat < 14 ? 1 : 0.86;
    this.lookYaw[i] = yaw * exact;
    this.lookPitch[i] = pitch * exact;
  }

  private posture(i: number): void {
    const p = this.people[i];
    if (p.role === 'security') return;
    const show = this.show;
    const imp = this.imp;
    const sec = this.seenSection[i];
    const goal = this.out.currentGoal[i];
    const t0 = this.trait[i * 4];
    const t1 = this.trait[i * 4 + 1];
    const near = this.near;

    // everybody stands a little differently
    let crouch = 0;
    let pitch = (t0 - 0.5) * 0.12;
    let roll = (t1 - 0.5) * 0.1;
    let arms = 0;
    let tremble = 0;
    let lift = 0;

    if (goal === 'crouch') {
      crouch = 0.45 + 0.4 * near * t0;
      pitch += 0.1;
      // eyes up from down there
      this.headPitch[i] -= 0.9 * this.dt;
    }
    if (sec === BUILDUP) {
      tremble = near * (0.35 + 0.65 * p.energyTrait);
      if (goal !== 'crouch') lift = near * 0.02;
    } else if (sec === DROP) {
      tremble = show.dropEnergy * 0.12 * p.energyTrait;
      pitch += show.kick * 0.05 * p.energyTrait;
    }

    if (this.bassGone && sec !== BUILDUP) {
      lift += 0.03;
      arms = 0.22 * p.energyTrait;
      pitch -= 0.05;
    }
    const back = imp[REACT.bassReturn];
    if (back > 0) {
      const age = (1 - back) * 1.9;
      crouch = Math.max(crouch, age < 0.17 ? 0.5 : 0);
      if (age >= 0.17 && this.now - this.popAt[i] > 1.9) this.popAt[i] = this.now;
      pitch += back * 0.1;
    }

    const f = show.filter;
    if (sec !== BUILDUP && (f > 0.05 || f < -0.05)) {
      arms = Math.max(arms, f * 0.4 * p.energyTrait);
      pitch -= f * 0.14;
      lift += f * 0.035;
      this.headPitch[i] -= f * 0.9 * this.dt;
    }
    if (this.react[i] === REACT.scratch) {
      // "oooh": back and to the side, together with the friends
      pitch -= 0.13;
      roll += (p.friendGroup % 2 === 0 ? 1 : -1) * 0.13;
    } else if (this.react[i] === REACT.fakeout || this.react[i] === REACT.backspin) {
      pitch -= 0.1;
    } else if (this.react[i] === REACT.clash) {
      pitch += 0.07;
      this.headYaw[i] += Math.sin(this.now * 6.5 + i) * 1.3 * this.dt;
    }
    const accent = imp[W_ACCENT];
    if (accent > 0) {
      crouch = Math.max(crouch, accent * 0.3);
      arms = Math.max(arms, accent * 0.35 * p.energyTrait);
      this.headPitch[i] += accent * 1.6 * this.dt;
    }
    if (this.sky[i] > 0.1) pitch -= 0.08 * this.sky[i];

    if (this.frozen[i] === 1) {
      // held breath: stay as you are and tremble
      crouch = this.crouch[i];
      pitch = this.spinePitch[i];
      roll = this.spineRoll[i];
      arms = this.armRaise[i];
      tremble = 0.32 + 0.4 * p.energyTrait;
    }

    const fast = sec === DROP && this.now - this.popAt[i] < 0.5 ? this.k20 : this.k8;
    this.crouch[i] += (crouch - this.crouch[i]) * fast;
    this.spinePitch[i] += (pitch - this.spinePitch[i]) * fast;
    this.spineRoll[i] += (roll - this.spineRoll[i]) * this.k5;
    this.armRaise[i] += (arms - this.armRaise[i]) * this.k8;
    this.tremble[i] += (tremble - this.tremble[i]) * this.k8;
    this.lift[i] += (lift - this.lift[i]) * this.k8;
  }

  private handleProps(i: number): void {
    const p = this.people[i];
    const out = this.out;
    out.phoneActive[i] += (this.wantPhone[i] - out.phoneActive[i]) * this.k5;
    out.torchActive[i] += (this.wantTorch[i] - out.torchActive[i]) * this.k5;
    if (p.signIndex >= 0) {
      const up = this.overNext[i] >= 0 && out.currentGoal[i] !== 'crouch' ? 1 : 0;
      out.signActive[i] += (up - out.signActive[i]) * this.k5;
    }
    const sweat = p.role === 'security' ? 0.08 : this.sweat * (0.4 + 0.6 * p.energyTrait);
    out.sweatLevel[i] += ((sweat > 1 ? 1 : sweat) - out.sweatLevel[i]) * this.sweatRate;
  }

  private write(i: number): void {
    const p = this.people[i];
    const pose = this.out.poseParams;
    const o = i * POSE_STRIDE;
    const t = this.clock[i];
    const s = this.sample;
    s[REAL] = this.now;
    const b0 = this.blend0[i];
    const b1 = this.blend1[i];
    const w0 = b0 * b0 * (3 - 2 * b0);
    const w1 = b1 * b1 * (3 - 2 * b1);

    s[CLOCK] = t * this.speed0[i] + this.shift0[i];
    this.clips.sample(this.clip0[i], s);
    pose[o] = s[FRAME_A]; pose[o + 1] = s[FRAME_B]; pose[o + 2] = s[FRACTION]; pose[o + 3] = w0;
    if (w0 < 1) {
      s[CLOCK] = t * this.speed1[i] + this.shift1[i];
      this.clips.sample(this.clip1[i], s);
      pose[o + 4] = s[FRAME_A]; pose[o + 5] = s[FRAME_B]; pose[o + 6] = s[FRACTION]; pose[o + 7] = w1;
      if (w1 < 1) {
        s[CLOCK] = t * this.speed2[i] + this.shift2[i];
        this.clips.sample(this.clip2[i], s);
        pose[o + 8] = s[FRAME_A]; pose[o + 9] = s[FRAME_B]; pose[o + 10] = s[FRACTION];
      }
    }
    const w2 = this.overWeight[i];
    if (w2 > 0) {
      s[CLOCK] = t;
      this.clips.sample(this.overClip[i], s);
      pose[o + 12] = s[FRAME_A]; pose[o + 13] = s[FRAME_B]; pose[o + 14] = s[FRACTION];
    }
    pose[o + 11] = w2 * w2 * (3 - 2 * w2);
    pose[o + 15] = this.overMask[i];

    pose[o + POSE.avatar] = p.avatarIndex;
    pose[o + POSE.crouch] = this.crouch[i];
    pose[o + POSE.spinePitch] = this.spinePitch[i];
    pose[o + POSE.spineRoll] = this.spineRoll[i];
    pose[o + POSE.headYaw] = this.headYaw[i];
    pose[o + POSE.headPitch] = this.headPitch[i];
    pose[o + POSE.armRaise] = this.armRaise[i];
    pose[o + POSE.tremble] = this.tremble[i];

    // the first leap on beat 1 comes on top of whatever the clip does
    let lift = this.lift[i];
    const age = this.now - this.popAt[i];
    if (age < 0.45 && p.carrierId < 0 && p.role !== 'carrier') {
      const u = age / 0.45;
      lift += (0.09 + 0.15 * p.energyTrait) * 4 * u * (1 - u);
    }
    pose[o + POSE.lift] = lift;
    pose[o + POSE.beatPulse] = p.role === 'security' ? 0 : this.show.kick * (0.3 + 0.6 * p.energyTrait);
    pose[o + POSE.spineYaw] = this.spineYaw[i];
  }
}

/** the closest people on the same level, for clips that should not repeat side by side */
function findNeighbours(people: readonly PlacedPerson[]): Int16Array {
  const out = new Int16Array(people.length * NEIGHBOURS).fill(-1);
  for (let i = 0; i < people.length; i++) {
    const p = people[i];
    const near = people
      .map((q, j) => ({ j, d: j === i || Math.abs(q.y - p.y) > 1 ? Infinity : (q.x - p.x) ** 2 + (q.z - p.z) ** 2 }))
      .filter((q) => q.d < 1.5 * 1.5)
      .sort((a, b) => a.d - b.d);
    for (let k = 0; k < Math.min(NEIGHBOURS, near.length); k++) out[i * NEIGHBOURS + k] = near[k].j;
  }
  return out;
}

function isCalm(goal: ClipGoal): boolean {
  switch (goal) {
    case 'idle': case 'tired': case 'talk': case 'drink': case 'shrug': case 'hug': case 'lookUp': case 'phone': case 'security':
    case 'balconyRail': case 'wave': case 'heart': case 'point': case 'wince': case 'handsOnHead': case 'applause': case 'cheer':
      return true;
    default:
      return false;
  }
}
