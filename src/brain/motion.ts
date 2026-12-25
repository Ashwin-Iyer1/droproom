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
export interface DeckJump { delta: number; from: number; to: number }
export type MotionMode = 'stopped' | 'running' | 'hand';

export interface Motion {
  readonly mode: MotionMode;
  /** 1 = normal speed, 0 = stopped, negative = backwards */
  readonly speed: number;
  /** seconds the record moved back and forth over during the last half second, only in 'hand' mode */
  readonly handRange: number;
  /** the last readings do not fit the picture, but it is not clear yet what happened */
  readonly unsure: boolean;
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

export class LabelMotion implements Motion {
  mode: MotionMode = 'stopped';
  speed = 0;
  handRange = 0;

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
  }
  get unsure(): boolean { return this.doubt >= 0; }

  takeJumps(): readonly DeckJump[] { return this.jumps.length === 0 ? NONE : this.jumps.splice(0); }

  position(now: number): number {
    const n = this.t.length;
    if (n === 0) return 0;
    if (this.mode === 'stopped') return this.held;
    if (this.mode === 'hand') return this.l[n - 1] + STEP / 2 + this.speed * Math.max(0, Math.min(0.1, now - this.t[n - 1]));
    const at = Math.min(now, this.t[n - 1] + LOST);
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
      if (label - line < 0.06 && label - line > -STEP - LATE) { this.run(last); this.l[0] = Math.max(label, line - 0.02); return; }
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
      if (wasRunning) this.jumps.push({ delta: top - old, from: old, to: top });
      this.run(first);
    }
  }

  // ───────────── changes of state ─────────────

  private run(from: number): void {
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

  private changeTempo(tempo: number): void {
    if (Math.abs(tempo - this.tempo) < 1e-5) return;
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
  private at = -Infinity;
  private place = 0;
  private jumps: DeckJump[] = [];

  report(position: number, speed: number, playing: boolean, time: number): void {
    const expected = this.position(time);
    const delta = position - expected;
    if (playing && this.mode === 'running' && Math.abs(delta) > 0.1) this.jumps.push({ delta, from: expected, to: position });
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
