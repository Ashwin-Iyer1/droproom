import type { ClockHint } from '../core/audio-types';

const MIN_PERIOD = 60 / 190;
const MAX_PERIOD = 60 / 75;
const wrap = (x: number) => x - Math.round(x);
/** what a rhythm can be mistaken for: every other kick, dotted kicks, kicks in threes ... */
const MISTAKES = [1/2, 2, 2/3, 3/2, 3/4, 4/3, 4/5, 5/4];

/** Keep phase in capture time. Display frames extrapolate from this anchor. */
export class MusicalClock {
  private period = 0;
  private anchor = 0;
  private beat = 0;
  private hint: ClockHint | null = null;
  private matches = 0;
  private lastKick = -100;
  private lastTime = 0;
  private lastSearch = -100;
  private regularUntil = -100;
  private fitSince = -100;
  /** the beat of the evening so far, and how much it is trusted (confirming kicks, 0..48) */
  private home = 0;
  private trust = 0;
  /** another idea of the beat, and by how much it has been better lately */
  private rival = 0;
  private lead = 0;
  /** searches in a row that heard the kicks somewhere else than the beat */
  private misfit = 0;
  beatConfidence = 0;
  downbeatConfidence = 0;

  // Sorted, fixed-size histories. Insertions happen on events only.
  private kicks = new Float64Array(32).fill(-100);
  private snares = new Float64Array(64).fill(-100);
  private hats = new Float64Array(96).fill(-100);
  private votes = new Float32Array(801);

  regular(t: number): boolean { return t < this.regularUntil; }
  get bpm(): number { return this.period ? 60 / this.period : 0; }
  get beatPeriod(): number { return this.period || 60 / 126; }
  sampleBeat(time: number): number {
    return this.period ? this.beat + (time - this.anchor) / this.period : 0;
  }

  setClockHint(h: ClockHint | null): void {
    if (!h || !(h.bpm >= 40 && h.bpm <= 240 && h.confidence > .05) ||
        !Number.isFinite(h.beat) || !Number.isFinite(h.time)) {
      this.hint = null;
      return;
    }
    const p = 60 / h.bpm;
    const predicted = this.sampleBeat(h.time);
    // A stream of noisy position readings must not overwrite a refined phase.
    // Integrate tempo changes continuously, snapping only on a seek/deck cut.
    if (!this.hint || Math.abs(h.beat - predicted) > Math.max(.38, .115 / p) ||
        Math.abs(this.hint.bpm - h.bpm) > 5) {
      this.beat = h.beat;
      this.matches = 0;
      this.kicks.fill(-100);
      this.regularUntil = -100;
    } else {
      this.beat = predicted;
    }
    this.anchor = h.time;
    this.hint = h;
    // when the hints end, this is still the best idea of the beat
    this.period = this.home = p;
    this.trust = 16;
    this.beatConfidence = Math.min(1, .8 * h.confidence + Math.min(this.matches, 3) * .065);
    this.downbeatConfidence = Math.min(1, .95 * h.confidence);
  }

  stepHop(time: number, silent: boolean): void {
    const dt = Math.max(0, time - this.lastTime);
    this.lastTime = time;
    if (this.hint) return;
    if (time - this.lastKick > 2) {
      this.beatConfidence *= Math.exp(-dt / (silent ? 2 : 40));
      this.downbeatConfidence = Math.min(this.downbeatConfidence, this.beatConfidence);
    }
    if (time > this.regularUntil && time - this.lastSearch > .45 &&
        time - this.lastKick < .4 && time - this.kicks[2] < 8) {
      this.lastSearch = time;
      this.search(time);
    }
  }

  percussion(t: number, snare: boolean): void {
    const events = snare ? this.snares : this.hats;
    events.copyWithin(1, 0, events.length - 1);
    events[0] = t;
  }

  onKick(t: number): void {
    const k = this.kicks;
    k.copyWithin(1, 0, k.length - 1);
    k[0] = this.lastKick = t;
    const b = this.sampleBeat(t);
    if (this.hint && Math.abs(t-k[3]-3*this.period)<.018 && Math.abs(t-k[1]-this.period)<.018) {
      this.regularUntil = t + 4.5*this.period;
    }
    const err = wrap(b);
    if (this.hint) {
      // A same-tempo cut may move phase without moving the bar number.
      const shifted = Math.abs(err * this.period) > .065 &&
        Math.abs(t - k[1] - this.period) < .016 && Math.abs(t - k[2] - 2*this.period) < .016;
      if (shifted) this.beat -= err;
      else if (Math.abs(err * this.period) < (this.matches >= 3 ? .065 : .106)) {
        this.beat -= err * (this.matches++ < 3 ? .65 : .26);
        this.beatConfidence = Math.min(1, this.hint.confidence + .05);
      }
      return;
    }

    // Four consecutive equally spaced kicks beat any harmonic of the hats.
    // Limit history at a discontinuity so the outgoing deck cannot drag the new one.
    const p = (t - k[3]) / 3;
    if (p >= MIN_PERIOD && p <= MAX_PERIOD &&
        Math.abs(t - k[1] - p) < .014 && Math.abs(k[1] - k[2] - p) < .014 &&
        Math.abs(k[2] - k[3] - p) < .014) {
      let n = 4;
      while (n < 24 && k[n] >= this.fitSince && Math.abs(k[n-1] - k[n] - p) < .017) n++;
      // Use the longest stretch that actually fits a straight grid. A single
      // jittery timestamp must not be interpreted as a pitch-fader movement.
      let fit = p, offset = 0;
      for (; n >= 4; n--) {
        let sum = 0, weighted = 0;
        for (let i = 0; i < n; i++) {
          sum += t - k[i];
          weighted += i * (t - k[i]);
        }
        const center = (n - 1) / 2;
        fit = (weighted - center * sum) * 12 / (n * (n*n - 1));
        offset = fit * center - sum / n;
        let residual = 0;
        for (let i = 0; i < n; i++) {
          residual = Math.max(residual, Math.abs(t + offset - i*fit - k[i]));
        }
        if (residual < .0055 || n === 4) break;
      }
      const q = this.home ? fit / this.home : 0;
      if (Math.abs(q - 1) < .02) {
        this.trust = Math.min(48, this.trust + 1);
        this.home += (fit - this.home) * Math.min(.5, n / 20);
        // four kicks alone are a bit unsure
        if (this.trust > 8 && n < 10) fit += (this.home - fit) * (1 - n / 10);
      } else if (this.trust > 8 && MISTAKES.some(m => Math.abs(q / m - 1) < .02)) {
        this.trust -= 3;
        return;
      } else {
        this.home = fit;
        this.trust = 1;
      }
      const cut = !this.period || Math.abs(this.period - fit) > .02 || Math.abs(err) > .18;
      this.period = fit;
      this.anchor = t + offset;
      // A consistent trend over two groups of four beats permits a faster
      // response. Extrapolate by two intervals while the pitch is moving.
      const recent = (t-k[4])/4;
      const drift = recent - (k[4]-k[8])/4;
      if (n < 10 && Math.abs(drift) > .004 && Math.abs(drift) < .016 && Math.abs(recent-fit) < .005) {
        this.fitSince = k[3];
        this.period = recent + drift*.5;
        this.anchor = t;
      }
      this.beat = cut ? Math.ceil((b - 3) / 4) * 4 + 3 : Math.round(b);
      this.regularUntil = t + 4.5 * p;
      this.beatConfidence = Math.min(.98, .64 + .035*n);
      if (cut) this.downbeatConfidence = .3;
    } else if (this.period && Math.abs(err) < .13) {
      this.beat -= err * .25;
    }
  }

  onImpact(t: number): void {
    if (this.hint || !this.period) return;
    const slot = Math.round(this.sampleBeat(t)) & 3;
    this.beat += (4 - slot) & 3;
    this.downbeatConfidence = .85;
    this.regularUntil = t + 4 * this.period;
  }

  // A repeated bar of syncopated drums may have no one-beat kick intervals.
  // Vote with like-instrument pairs at expected metric distances. Shorter
  // intervals constrain the octave, longer ones provide tempo resolution.
  private vote(events: Float64Array, since: number, beats: number, weight: number): void {
    for (let i = 0; i < events.length && events[i] >= since; i++) {
      for (let j = i+1; j < events.length && events[j] >= since; j++) {
        const ms = (events[i] - events[j]) * 1000 / beats;
        if (ms > 805) break;
        if (ms < 310) continue;
        const width = Math.max(3, 9 / beats);
        for (let m = Math.max(316, Math.ceil(ms-width)); m <= Math.min(800, ms+width); m++) {
          this.votes[m] += weight * (1 - Math.abs(m-ms)/width);
        }
      }
    }
  }

  /** repeated bar pairs of kicks tell the period with an accuracy below a millisecond */
  private refine(p: number, since: number): number {
    const k = this.kicks;
    let sum = 0, count = 0;
    for (let i = 0; i < k.length && k[i] >= since; i++) {
      for (let j = i+1; j < k.length && k[j] >= since; j++) {
        const gap = k[i] - k[j];
        const beats = Math.round(gap / (4*p))*4;
        if (beats && Math.abs(gap - beats*p) < .022) { sum += gap; count += beats; }
      }
    }
    return count ? sum/count : p;
  }

  /** how well kick accents and snare backbeats agree with a bar that begins at `origin` */
  private fits(origin: number, p: number, since: number): number {
    const k = this.kicks, s = this.snares;
    let quality = 0;
    for (let j = 0; j < k.length && k[j] >= since; j++) {
      const b = (k[j] - origin)/p;
      if (Math.abs(wrap(b)) < .065) quality += (Math.round(b)&3) === 0 ? 2 : 1;
    }
    for (let j = 0; j < s.length && s[j] >= since; j++) {
      const b = (s[j] - origin)/p;
      if (Math.abs(wrap(b)) < .065) quality += (Math.round(b)&1) ? .85 : .1;
    }
    return quality;
  }

  private kicksOn(beat: number, p: number, since: number): number {
    const k = this.kicks;
    let n = 0;
    for (let j = 0; j < k.length && k[j] >= since; j++) if (Math.abs(wrap((k[j] - beat)/p)) < .065) n++;
    return n;
  }

  /** the kick that explains the others best as the first beat of a bar */
  private downbeat(p: number, since: number): number {
    const k = this.kicks;
    let origin = k[0], most = -1;
    for (let i = 0; i < k.length && k[i] >= since; i++) {
      const quality = this.fits(k[i], p, since);
      if (quality > most) { most = quality; origin = k[i]; }
    }
    return origin;
  }

  private search(t: number): void {
    const since = t - 8;
    this.votes.fill(0);
    this.vote(this.kicks, since, 4, 3);
    this.vote(this.kicks, since, 1, 1);
    this.vote(this.snares, since, 2, 1.6);
    this.vote(this.snares, since, 4, .55);
    this.vote(this.hats, since, .5, 1.05);
    this.vote(this.hats, since, 1, .3);
    let best = 0, score = 0;
    for (let m = 316; m <= 800; m++) {
      const v = this.votes[m] * (1 - .00045*Math.abs(m-480));
      if (v > score) { score = v; best = m; }
    }
    if (score < 5) return;
    let p = best / 1000;
    if (this.home && this.period) {
      // a new idea has to be clearly better than the beat that has been right until now
      const h = this.home * 1000, same = Math.abs(best / h - 1) < .015;
      let known = 0, near = 0;
      for (let m = Math.max(316, Math.round(h * .985)); m <= Math.min(800, h * 1.015); m++) if (this.votes[m] > known) { known = this.votes[m]; near = m; }
      if (same) {
        this.trust = Math.min(48, this.trust + 1);
        this.lead = Math.max(0, this.lead - .5);
      } else {
        if (known < score * .6) this.trust -= 2;
        // the first idea may have been wrong: the one that is better most of the time wins
        if (Math.abs(p / this.rival - 1) > .015) { this.rival = p; this.lead = 0; }
        this.lead += Math.min(1, score / Math.max(1, known) - 1);
        if (this.lead > 5) this.trust = this.lead = 0;
      }
      if (this.trust > 8) {
        if (known < 5) return;
        this.home += (this.refine(near / 1000, since) - this.home) * .5;
        this.beat = this.sampleBeat(t);
        this.anchor = t;
        this.period = this.home;
        this.beatConfidence = Math.max(this.beatConfidence, Math.min(.9, .35 + known*.02));
        // hardly a kick is on the beat any more, but many agree on another place: a jump in the track, or a wrong start
        const other = this.downbeat(this.period, since), here = t + (Math.round(this.beat) - this.beat) * this.period;
        this.misfit = this.kicksOn(here, this.period, since) <= 1 && this.kicksOn(other, this.period, since) >= 6 ? this.misfit + 1 : 0;
        if (this.misfit < 4) return;
        this.misfit = 0;
        this.beat = Math.round(this.sampleBeat(other) / 4) * 4;
        this.anchor = other;
        this.downbeatConfidence = .35;
        return;
      }
      if (!same) this.trust = 0;
    }
    p = this.refine(p, since);
    const origin = this.downbeat(p, since);
    const prev = this.sampleBeat(origin);
    this.beat = Math.round(prev/4)*4;
    this.anchor = origin;
    this.period = this.home = p;
    this.beatConfidence = Math.min(.9, .35 + score*.02);
    this.downbeatConfidence = .35;
  }
}


