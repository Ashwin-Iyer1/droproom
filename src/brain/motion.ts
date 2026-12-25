/**
 * MOTION: where is the record right now, and is a hand on it?
 *
 * rekordbox shows the time in steps of 0.1 s and we read that label about 25 times per second. A reading can be late (rekordbox was busy
 * drawing, the PC was busy), but it can never be early. So every reading proves "the record is at least here", and at a steady speed the
 * reading that proves the most is the one that arrived with the least delay: the line through it is the true position. Late readings
 * simply prove less and change nothing.
 *
 * A reading that cannot belong to that line starts a doubt. The next readings settle it:
 *   - they return to the old line             -> it was only a late or torn reading
 *   - they fit a new line at the same speed   -> a jump (hot cue, beat jump, loop)
 *   - they fit no line at that speed          -> a hand is on the platter
 *   - the label stands still                  -> the deck was stopped
 */
export interface DeckJump {
  delta: number; from: number; to: number;
  /** the place where the record would have been when the first reading did not fit any more: the jump happened there or a moment earlier */
  seen: number;
  /** nobody has moved the record: rekordbox itself stood still for a moment */
  stall: boolean;
}
export type MotionMode = 'stopped' | 'running' | 'hand';

export interface Motion {
  readonly mode: MotionMode;
  /** 1 = normal speed, 0 = stopped, negative = backwards */
  readonly speed: number;
  /** seconds the record moved back and forth over during the last half second, only in 'hand' mode */
  readonly handRange: number;
  /** the last readings do not fit the picture, but it is not clear yet what happened */
  readonly unsure: boolean;
  /** the position is right to a few hundredths of a second */
  readonly certain: boolean;
  position(now: number): number;
  takeJumps(): readonly DeckJump[];
  reset(): void;
}

/** resolution of the label, seconds */
const STEP = 0.1;
/** how late a reading may be before it raises a doubt */
const LATE = 0.13;
/** the label is overdue by this much: the deck stands still */
const OVERDUE = 0.21;
/** the readings of this many seconds define the line */
const MEMORY = 1.25;
/** no hand moves a record this far between two readings */
const CLEAR_JUMP = 0.42;
/** without any reading for this long nothing is known any more */
const LOST = 1.2;
const EPS = 1e-6;
/** no two clocks run at exactly the same speed, and the tempo is shown with two decimals only: old knowledge fades, seconds per second */
const FADE = 0.0002;
/** a new tempo is read up to this long after it began, seconds */
const TEMPO_LATE = 0.7;

/** of three proofs the one in the middle: a single wrong time stamp proves nothing */
const middle = (v: readonly number[], careful: (...v: number[]) => number): number => (v.length < 3 ? careful(...v) : v[0] + v[1] + v[2] - Math.max(...v) - Math.min(...v));

/**
 * TWO LIMITS, for a display that is drawn only ten times a second, like that of rekordbox on a Mac. There a tenth of a second appears up to
 * a tenth too late, and for many seconds always equally late, so the furthest reading of the last moments is wrong by the same amount.
 * But every new label proves two things:
 *   - when it was read, the record was at least there
 *   - when the old one was read for the last time, the record was less than a tenth further than the new one says. Otherwise the next would have been drawn
 * The lateness wanders through the whole tenth within half a minute. Then the two limits meet, and the truth lies between them.
 * A limit that is proven wrong (the DJ has nudged the platter) gives way just as far as it must.
 */
class Limits {
  // both as a position at time 0 of a line with the current tempo
  private low = -Infinity;
  private high = Infinity;
  private at = 0;
  private readonly lows: number[] = [];
  private readonly highs: number[] = [];

  get known(): boolean { return this.high - this.low < 1; }
  get width(): number { return this.high - this.low; }
  position(time: number, tempo: number): number { return (this.low + this.high) / 2 + tempo * time; }

  clear(): void { this.low = -Infinity; this.high = Infinity; this.lows.length = this.highs.length = 0; }

  /** a new label was read at `time`, the one before it for the last time at `before` */
  prove(label: number, time: number, before: number, tempo: number): void {
    const fade = this.known ? FADE * Math.max(0, time - this.at) : 0;
    this.at = time;
    this.lows.push(label - tempo * time);
    this.highs.push(label + STEP - tempo * before);
    if (this.lows.length > 3) { this.lows.shift(); this.highs.shift(); }
    const least = middle(this.lows, Math.min), most = middle(this.highs, Math.max);
    this.low = Math.max(this.low - fade, least);
    this.high = Math.min(this.high + fade, most);
    if (this.low <= this.high) return;
    if (least > this.high - EPS) this.high = this.low; else this.low = this.high;
  }

  /** another tempo from now on: the line turns around the present moment. When exactly it began is not known */
  turn(time: number, before: number, after: number): void {
    const slack = Math.abs(after - before) * TEMPO_LATE;
    this.low += (before - after) * time - (after < before ? slack : 0);
    this.high += (before - after) * time + (after > before ? slack : 0);
    this.lows.length = this.highs.length = 0;
  }

  copy(from: Limits): void { this.low = from.low; this.high = from.high; this.at = from.at; }

  /** what was known before a jump of exactly this length is still true */
  carry(before: Limits, length: number): void {
    const low = before.low + length - 0.001, high = before.high + length + 0.001;
    if (!before.known || low > this.high + 0.01 || high < this.low - 0.01) return;
    this.low = Math.max(this.low, Math.min(low, this.high));
    this.high = Math.min(this.high, Math.max(high, this.low));
  }
}

export class LabelMotion implements Motion {
  mode: MotionMode = 'stopped';
  speed = 0;
  handRange = 0;
  /** the display is drawn only ten times a second */
  slow = false;
  private readonly limits = new Limits();
  private readonly earlier = new Limits();

  /** the last readings, oldest first */
  private readonly t: number[] = [];
  private readonly l: number[] = [];
  private tempo = 1;
  /** index of the first reading that does not fit, -1 = no doubt */
  private doubt = -1;
  /** the line everything ran on before the doubt or before the stop */
  private oldPosition = 0;
  private oldTime = -Infinity;
  private held = 0;
  private lastChange = -Infinity;
  private jumps: DeckJump[] = [];

  reset(): void {
    this.mode = 'stopped';
    this.speed = 0;
    this.handRange = 0;
    this.t.length = this.l.length = 0;
    this.doubt = -1;
    this.oldTime = this.lastChange = -Infinity;
    this.held = 0;
    this.jumps.length = 0;
    this.limits.clear();
    this.earlier.clear();
  }
  get unsure(): boolean { return this.doubt >= 0; }
  get certain(): boolean { return !this.slow || (this.mode === 'running' && this.limits.width < 0.03); }

  takeJumps(): readonly DeckJump[] { return this.jumps.length === 0 ? NONE : this.jumps.splice(0); }

  position(now: number): number {
    const n = this.t.length;
    if (n === 0) return 0;
    if (this.mode === 'stopped') return this.held;
    if (this.mode === 'hand') return this.l[n - 1] + STEP / 2 + this.speed * Math.max(0, Math.min(0.1, now - this.t[n - 1]));
    const at = Math.min(now, this.t[n - 1] + LOST);
    if (this.slow && this.limits.known) return this.limits.position(at, this.tempo);
    return this.doubt >= 0 ? this.oldPosition + this.tempo * (at - this.oldTime) : this.furthest(0, n, at);
  }

  /** one successful reading of the label. Call it for unchanged labels too: only they show that the deck stopped */
  read(label: number, time: number, tempo: number): void {
    const n = this.t.length;
    if (n > 0 && time <= this.t[n - 1]) return;
    if (n > 0 && time - this.t[n - 1] > LOST) this.pickUp(label, time);
    this.changeTempo(tempo);
    const previous = this.l.length > 0 ? this.l[this.l.length - 1] : label;
    const changed = Math.abs(label - previous) > EPS;
    this.t.push(time);
    this.l.push(label);
    if (changed) this.lastChange = time;
    if (this.t.length === 1) { this.held = label + STEP / 2; this.lastChange = time - 9; return; }
    this.trim(time);

    if (this.mode === 'running') this.running(label, time, previous, changed);
    else if (this.mode === 'stopped') this.stopped(label, time, previous, changed);
    else this.hand(label, time);
  }

  // ───────────── the three states ─────────────

  private running(label: number, time: number, previous: number, changed: boolean): void {
    const last = this.t.length - 1;
    if (this.doubt >= 0) { this.settle(label, time, previous); return; }
    const line = this.furthest(0, last, time), error = label - line;
    if (!changed) {
      if (-error > STEP + OVERDUE && time - this.t[Math.max(0, last - 3)] < 0.4) this.stop(line, time);
      return;
    }
    const fits = label > previous && error < 0.2 && error > -STEP - LATE;
    if (fits) {
      // creeping ahead: every step is small, together they are far too fast for a motor
      let old = last;
      while (old > 0 && this.t[old - 1] > time - 0.36) old--;
      if (old > 0 && this.t[0] < time - 0.45 && label - this.furthest(0, old, time) > 0.3) this.grab();
      else this.prove(last);
      return;
    }
    this.doubt = last;
    this.oldPosition = line;
    this.oldTime = time;
  }

  private stopped(label: number, time: number, previous: number, changed: boolean): void {
    const last = this.t.length - 1;
    if (this.doubt >= 0) { this.settle(label, time, previous); return; }
    if (!changed) { this.held = label + STEP / 2; return; }
    // rekordbox had only stopped drawing for a moment
    if (time - this.oldTime < 2) {
      const line = this.oldPosition + this.tempo * (time - this.oldTime);
      if (label - line < 0.06 && label - line > -STEP - LATE) { this.run(last, true); this.l[0] = Math.max(label, line - 0.02); return; }
    }
    const step = label - previous;
    if (step > 0 && step < STEP + this.tempo * (time - this.t[last - 1]) + 0.07) { this.run(last); return; }
    this.doubt = last;
    this.oldTime = -Infinity;
  }

  private hand(label: number, time: number): void {
    const n = this.t.length;
    if (time - this.lastChange > 0.3) { this.stop(NaN, time); return; }
    // released: the last readings fit the normal speed again
    let from = n - 1, steps = 0, back = false;
    while (from > 0 && this.t[from - 1] >= time - 0.34) {
      from--;
      const step = this.l[from + 1] - this.l[from];
      if (step > EPS) steps++; else if (step < -EPS) back = true;
    }
    if (!back && steps >= 2 && time - this.t[from] > 0.24 && this.spread(from, n, time) < STEP + 0.07) { this.run(from); return; }
    this.measureHand(label, time);
  }

  /** what did the readings since the doubt began turn out to be? */
  private settle(label: number, time: number, previous: number): void {
    const n = this.t.length, first = this.doubt;
    const wasRunning = this.mode === 'running';
    const old = wasRunning ? this.oldPosition + this.tempo * (time - this.oldTime) : NaN;
    if (wasRunning && label >= previous - EPS && label - old < 0.06 && label - old > -STEP - LATE) {
      this.t.splice(first, n - 1 - first);
      this.l.splice(first, n - 1 - first);
      this.doubt = -1;
      return;
    }
    let moves = 0, back = false;
    for (let i = first + 1; i < n; i++) { const d = this.l[i] - this.l[i - 1]; if (Math.abs(d) > EPS) moves++; if (d < -EPS) back = true; }
    const span = time - this.t[first];
    if (this.spread(first, n, time) > STEP + LATE - 0.02) {
      if (moves >= 1) this.grab();
      else if (time - this.lastChange > 0.26) this.stop(NaN, time);
      return;
    }
    const top = this.furthest(first, n, time);
    const clear = wasRunning && Math.abs(top - old) > CLEAR_JUMP;
    if (clear || (!back && moves >= 2 && span > 0.17) || (!wasRunning && !back && moves >= 1 && span > 0.08)) {
      const from = this.slow && wasRunning ? this.position(time) : old, seen = from - this.tempo * (time - this.oldTime);
      let gap = 0;
      for (let i = first; i > 0; i--) gap = Math.max(gap, this.t[i] - this.t[i - 1]);
      this.run(first);
      if (!wasRunning) return;
      const to = this.position(time), delta = to - from;
      this.jumps.push({ delta, from, to, seen, stall: delta < 0 && gap > 0.3 && -delta < gap + 0.15 });
    }
  }

  // ───────────── changes of state ─────────────

  private run(from: number, sameLine = false): void {
    if (!sameLine) {
      this.earlier.copy(this.limits);
      this.limits.clear();
      for (let i = Math.max(1, from); i < this.t.length; i++) if (Math.abs(this.l[i] - this.l[i - 1]) > EPS) this.prove(i);
    }
    this.t.splice(0, from);
    this.l.splice(0, from);
    this.mode = 'running';
    this.speed = this.tempo;
    this.doubt = -1;
    this.handRange = 0;
  }
  private stop(line: number, time: number): void {
    this.mode = 'stopped';
    this.speed = 0;
    this.doubt = -1;
    this.handRange = 0;
    this.held = this.l[this.l.length - 1] + STEP / 2;
    this.oldPosition = line;
    this.oldTime = Number.isNaN(line) ? -Infinity : time;
  }
  private grab(): void {
    this.mode = 'hand';
    this.doubt = -1;
    const n = this.t.length;
    this.measureHand(this.l[n - 1], this.t[n - 1]);
  }

  private measureHand(label: number, time: number): void {
    // straight line through the readings of the last fifth of a second
    let count = 0, st = 0, sl = 0, stt = 0, stl = 0, low = label, high = label;
    for (let i = this.t.length - 1; i >= 0 && this.t[i] >= time - 0.5; i--) {
      low = Math.min(low, this.l[i]); high = Math.max(high, this.l[i]);
      const t = this.t[i] - time;
      if (t < -0.2 && count >= 3) continue;
      if (t < -0.2 && count > 0 && t < -0.32) continue;
      count++; st += t; sl += this.l[i]; stt += t * t; stl += t * this.l[i];
    }
    const d = count * stt - st * st;
    const slope = count >= 2 && d > 1e-9 ? (count * stl - st * sl) / d : 0;
    this.speed = Math.abs(slope) < 0.12 ? 0 : Math.max(-20, Math.min(20, slope));
    this.handRange = high - low;
  }

  /** the readings stopped for a while and are back */
  private pickUp(label: number, time: number): void {
    const n = this.t.length, old = this.l[n - 1];
    const line = this.mode === 'running' ? this.position(this.t[n - 1]) + this.tempo * (time - this.t[n - 1]) : NaN;
    this.t.length = this.l.length = 0;
    this.doubt = -1;
    // the bridge does not repeat the label of a deck that stands still, so the old one was true until now
    if (this.mode === 'stopped') { this.t.push(time - 0.001); this.l.push(old); }
    else if (this.mode === 'running' && Math.abs(label + STEP / 2 - line) < 0.3) { this.t.push(time - 0.001); this.l.push(label); }
    else { this.mode = 'stopped'; this.speed = 0; this.oldTime = -Infinity; }
  }

  // ───────────── arithmetic ─────────────

  /** reading `i` shows a new label. The bridge does not repeat a label that stands still for long, so the time of the reading before may be made up */
  private prove(i: number): void { if (this.slow) this.limits.prove(this.l[i], this.t[i], Math.min(this.t[i - 1], this.t[i] - 0.016), this.tempo); }

  /** the last jump was exactly this long, like that of a loop */
  carry(length: number): void { if (this.slow) this.limits.carry(this.earlier, length); }

  private changeTempo(tempo: number): void {
    if (Math.abs(tempo - this.tempo) < 1e-5) return;
    if (this.limits.known && this.t.length > 0) this.limits.turn(this.t[this.t.length - 1], this.tempo, tempo);
    // keep the position: the line turns around the present moment
    if (this.mode === 'running' && this.doubt < 0 && this.t.length > 0) {
      const at = this.t[this.t.length - 1], here = this.furthest(0, this.t.length, at);
      this.t.length = this.l.length = 0;
      this.t.push(at);
      this.l.push(here);
    }
    this.tempo = tempo;
    if (this.mode === 'running') this.speed = tempo;
  }

  /** the furthest position at `at` that any of these readings proves */
  private furthest(from: number, to: number, at: number): number {
    let best = -Infinity;
    for (let i = from; i < to; i++) best = Math.max(best, this.l[i] + this.tempo * (at - this.t[i]));
    return best;
  }
  /** how badly these readings fit one line at normal speed. STEP is a perfect fit */
  private spread(from: number, to: number, at: number): number {
    let high = -Infinity, low = Infinity;
    for (let i = from; i < to; i++) { const p = this.l[i] + this.tempo * (at - this.t[i]); high = Math.max(high, p); low = Math.min(low, p); }
    return high - low;
  }

  private trim(time: number): void {
    let drop = 0;
    const keep = this.doubt >= 0 ? this.doubt : this.t.length - 1;
    while (drop < keep && this.t[drop] < time - MEMORY) drop++;
    if (drop === 0) return;
    this.t.splice(0, drop);
    this.l.splice(0, drop);
    if (this.doubt >= 0) this.doubt -= drop;
  }
}

const NONE: readonly DeckJump[] = [];

/** the built-in decks report position and speed exactly: nothing to guess */
export class ExactMotion implements Motion {
  mode: MotionMode = 'stopped';
  speed = 0;
  handRange = 0;
  readonly unsure = false;
  readonly certain = true;
  private at = -Infinity;
  private place = 0;
  private jumps: DeckJump[] = [];

  report(position: number, speed: number, playing: boolean, time: number): void {
    const expected = this.position(time);
    const delta = position - expected;
    if (playing && this.mode === 'running' && Math.abs(delta) > 0.1) this.jumps.push({ delta, from: expected, to: position, seen: expected, stall: false });
    this.mode = playing ? 'running' : Math.abs(speed) > 0.02 ? 'hand' : 'stopped';
    this.handRange = this.mode === 'hand' ? 1 : 0;
    this.speed = this.mode === 'stopped' ? 0 : speed;
    this.place = position;
    this.at = time;
  }
  position(now: number): number { return this.at === -Infinity ? 0 : this.place + this.speed * Math.max(-0.2, Math.min(0.5, now - this.at)); }
  takeJumps(): readonly DeckJump[] { return this.jumps.length === 0 ? NONE : this.jumps.splice(0); }
  reset(): void { this.mode = 'stopped'; this.speed = 0; this.handRange = 0; this.at = -Infinity; this.place = 0; this.jumps.length = 0; }
}
