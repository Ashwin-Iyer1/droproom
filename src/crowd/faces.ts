/**
 * FACES: gives every person smile, shout and closed-eye weights that fit the moment. Mouths move with the beat, eyes blink, and no two
 * people do it the same way. Runs after the bodies and only reads what they decided. Allocation free.
 */
import type { ShowState } from '../core/types';
import type { FaceInputs } from './director';
import type { PlacedPerson } from './placement';
import { clamp01, hash2 } from './rng';

/** from here on faces are a few pixels high and drawn without morphs worth computing */
const FAR = 24;
/** ready made random numbers: looking one up costs nothing and creates nothing */
const NOISE = Float32Array.from({ length: 4096 }, (_, k) => hash2(k, 271));
const SILENCE = 0, BREAKDOWN = 3, BUILDUP = 4, DROP = 5;
const CLASH = 1, FAKEOUT = 2, BACKSPIN = 3, WAVE = 4, SCRATCH = 5, CHEER = 7, TRACK = 9;

export class FaceDriver {
  private readonly people: readonly PlacedPerson[];
  private readonly body: FaceInputs;
  private readonly out: Float32Array;
  /** how easily this person smiles, sings, closes the eyes */
  private readonly smiler: Float32Array;
  private readonly singer: Float32Array;
  private readonly dreamer: Float32Array;
  private readonly nextBlink: Float64Array;
  private readonly blinkAt: Float64Array;
  private now = 0;
  /** 0.25..1, how much the evening makes people smile */
  private joy = 0;
  private energy = 0;
  private dropEnergy = 0;
  private buildup = 0;
  /** 0..1 over the last beats before the drop */
  private near = 0;
  /** how far the current syllable opens the mouth */
  private voice = 0;
  // targets of the person in work
  private smile = 0;
  private shout = 0;
  private closed = 0;

  constructor(people: readonly PlacedPerson[], body: FaceInputs, out: Float32Array) {
    this.people = people;
    this.body = body;
    this.out = out;
    const n = people.length;
    this.smiler = Float32Array.from(people, (p, i) => (p.role === 'security' ? 0 : clamp01(0.12 + hash2(i, 401) * 0.72 + (p.fanLevel - 0.5) * 0.35)));
    this.singer = Float32Array.from(people, (p, i) => (p.role === 'security' ? 0 : clamp01(hash2(i, 733) * 0.75 + (p.fanLevel - 0.4) * 0.45)));
    this.dreamer = Float32Array.from(people, (_p, i) => hash2(i, 877));
    this.nextBlink = new Float64Array(n);
    this.blinkAt = new Float64Array(n).fill(-10);
  }

  update(show: ShowState, dt: number): void {
    // after a jump back in time the old blink plan lies in the future
    if (show.time < this.now) {
      this.nextBlink.fill(0);
      this.blinkAt.fill(-10);
    }
    this.now = show.time;
    this.joy = 0.25 + 0.75 * clamp01(show.energy * 0.7 + show.hype * 0.5);
    this.energy = show.energy;
    this.dropEnergy = show.dropEnergy;
    this.buildup = show.buildup;
    this.near = clamp01(1 - show.dropIn / 7);
    const kSmile = 1 - Math.exp(-dt * 5);
    const kShout = 1 - Math.exp(-dt * 19);
    const kLids = 1 - Math.exp(-dt * 30);
    const out = this.out;
    const n = this.people.length;
    for (let i = 0; i < n; i++) {
      if (this.people[i].frontDist > FAR) continue;
      this.mood(i);
      this.react(i);
      this.blink(i);
      const o = i * 4;
      out[o] += (this.smile - out[o]) * kSmile;
      out[o + 1] += (this.shout - out[o + 1]) * kShout;
      out[o + 2] += (this.closed - out[o + 2]) * kLids;
    }
  }

  /** what the music does to the face */
  private mood(i: number): void {
    const b = this.body;
    const smiler = this.smiler[i];
    const singer = this.singer[i];
    const goal = b.goal[i];
    const sec = b.section[i];
    let smile = smiler * this.joy - 0.08;
    let shout = 0;
    let closed = 0;

    if (goal === 'security') {
      smile = -0.15;
    } else if (goal === 'talk') {
      this.talk(i);
      return;
    } else if (sec === SILENCE) {
      smile = smiler * 0.25 - 0.12;
    } else if (sec === BREAKDOWN) {
      smile = 0.1 + smiler * 0.5;
      // eyes closed for a few seconds, each at another moment
      const span = Math.sin(this.now * (0.5 + this.dreamer[i] * 0.4) + i * 2.3);
      if (this.dreamer[i] > 0.45 && span > 0.1 && goal !== 'phone' && goal !== 'phoneTorch') closed = 1;
      if (singer > 0.62) {
        this.sing(i, 1);
        shout = this.voice * 0.42;
      }
    } else if (sec === BUILDUP) {
      smile = 0.1 + smiler * (0.35 + 0.6 * this.buildup);
      const near = this.near;
      // "ooooh", growing with the tension
      if (singer > 0.4) shout = Math.max(this.buildup * 0.18, near * (0.25 + 0.5 * singer));
      if (b.frozen[i] === 1) shout = singer > 0.5 ? 0.6 : 0.12;
    } else if (sec === DROP) {
      const since = this.now - b.dropAt[i];
      smile = 0.2 + smiler * 0.75;
      if (since >= 0 && since < 0.7 + singer * 1.5 && singer > 0.22) shout = 0.72 + 0.28 * singer;
      else if (singer > 0.75 - this.dropEnergy * 0.4) {
        this.sing(i, 2);
        shout = this.voice * (0.45 + 0.5 * singer);
      }
      if (goal === 'headbang' || this.dreamer[i] > 0.88) closed = 0.85;
    } else if (singer > 0.82 - this.energy * 0.25) {
      this.sing(i, 1);
      shout = this.voice * this.energy * 0.8;
    } else if (this.dreamer[i] > 0.86) {
      closed = Math.sin(this.now * 0.6 + i) > 0.25 ? 1 : 0;
    }
    if (goal === 'cheer' && sec !== SILENCE) shout = Math.max(shout, 0.55 + 0.35 * Math.sin(b.clock[i] * 1.57 + i));
    if (b.sky[i] > 0.12) {
      smile = Math.max(smile, 0.45 + 0.4 * smiler);
      if (singer > 0.45) shout = Math.max(shout, 0.35);
      closed = 0;
    }
    this.smile = smile;
    this.shout = shout;
    this.closed = closed;
  }

  /** Syllables on a grid of `perBeat` per beat: some loud, some small, some left out, the mouth shuts between them */
  private sing(i: number, perBeat: number): void {
    const t = this.body.clock[i] * perBeat;
    const k = Math.floor(t);
    const u = t - k;
    // people of one group sing the same line
    const word = NOISE[(k * 8 + (this.people[i].friendGroup & 7)) & 4095];
    this.voice = word < 0.22 || u > 0.62 ? 0 : Math.sin((u / 0.62) * Math.PI) * (0.45 + 0.55 * word);
  }

  private talk(i: number): void {
    const q = this.people[i].partnerId;
    // friends take turns
    const turn = Math.floor(this.now / 2.7 + Math.min(i, q < 0 ? i : q) * 0.37) & 1;
    const speaks = q < 0 || (turn === 1) === (i < q);
    const smiler = this.smiler[i];
    this.closed = 0;
    if (speaks) {
      const t = this.now * (4.2 + this.dreamer[i] * 1.6);
      const k = Math.floor(t);
      this.shout = NOISE[(k * 37 + i) & 4095] * 0.5 * Math.sin((t - k) * Math.PI);
      this.smile = 0.1 + smiler * 0.35;
    } else {
      this.shout = 0;
      const laughs = NOISE[(Math.floor(this.now / 2.7) * 53 + i) & 4095] > 0.7;
      this.smile = laughs ? 0.8 : 0.15 + smiler * 0.4;
      if (laughs) this.shout = 0.12 + 0.08 * Math.sin(this.now * 24 + i);
    }
  }

  /** what the DJ does to the face: on top of the mood */
  private react(i: number): void {
    const r = this.body.react[i];
    if (r === 0) return;
    const smiler = this.smiler[i];
    if (r === CLASH) {
      this.smile = -0.35;
      this.shout = this.singer[i] > 0.7 ? 0.18 : 0;
      this.closed = this.dreamer[i] > 0.6 ? 0.55 : 0.1;
    } else if (r === SCRATCH || r === FAKEOUT || r === BACKSPIN) {
      // surprise first, then they laugh, with short bursts in the mouth
      const laugh = 0.32 + 0.2 * Math.sin(this.now * 27 + i * 1.7);
      this.smile = 0.6 + 0.4 * smiler;
      this.shout = this.singer[i] > 0.3 ? laugh * (r === SCRATCH ? 1 : 1.4) : 0.1;
      this.closed = smiler > 0.7 ? 0.35 : 0;
    } else if (r === WAVE || r === TRACK) {
      this.smile = 0.7 + 0.3 * smiler;
      this.closed = 0;
    } else if (r === CHEER) {
      this.smile = 0.5 + 0.4 * smiler;
      if (this.singer[i] > 0.3) this.shout = 0.5 + 0.4 * this.singer[i];
    }
  }

  private blink(i: number): void {
    if (this.now >= this.nextBlink[i]) {
      if (this.nextBlink[i] > 0) this.blinkAt[i] = this.now;
      this.nextBlink[i] = this.now + 1.8 + NOISE[(Math.floor(this.now * 10) * 29 + i) & 4095] * 4.2;
    }
    if (this.now - this.blinkAt[i] < 0.13 && this.body.frozen[i] === 0) this.closed = 1;
    // a big smile narrows the eyes a little
    else if (this.smile > 0.5) this.closed = Math.max(this.closed, (this.smile - 0.5) * 0.3);
  }
}
