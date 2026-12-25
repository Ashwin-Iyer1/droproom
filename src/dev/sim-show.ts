/**
 * SIMULATED SET: a deterministic 128 BPM show used by the dev harness and screenshots. No audio needed.
 *
 *   beat    0- 32  groove       (  0.0 - 15.0 s)
 *   beat   32- 64  breakdown    ( 15.0 - 30.0 s)
 *   beat   64- 96  buildup      ( 30.0 - 45.0 s)   blackout in the last beat
 *   beat   96-160  drop         ( 45.0 - 75.0 s)
 *   beat  160-192  groove       ( 75.0 - 90.0 s)   deck 2 is mixed in, bass swap at beat 176
 */
import { createShowState } from '../core/show-state';
import { PALETTES, blendPalette, clonePalette } from '../core/palettes';
import type { Section, ShowEvent, ShowEventType, ShowState } from '../core/types';

export const SIM_BPM = 128;
export const SIM_LOOP_BEATS = 192;
const BPS = SIM_BPM / 60;

const clamp01 = (x: number) => Math.min(1, Math.max(0, x));
const smooth = (a: number, b: number, x: number) => { const t = clamp01((x - a) / (b - a)); return t * t * (3 - 2 * t); };
const noise = (i: number) => { const s = Math.sin(i * 127.1 + 311.7) * 43758.5453; return s - Math.floor(s); };

function sectionAt(b: number): { section: Section; start: number } {
  if (b < 32) return { section: 'groove', start: 0 };
  if (b < 64) return { section: 'breakdown', start: 32 };
  if (b < 96) return { section: 'buildup', start: 64 };
  if (b < 160) return { section: 'drop', start: 96 };
  return { section: 'groove', start: 160 };
}

export class SimShow {
  readonly state: ShowState = createShowState();
  private readonly events: ShowEvent[] = [];
  private paletteTarget = clonePalette(PALETTES[0]);

  constructor() { this.seek(0); }

  /** jump without emitting events */
  seek(time: number): void {
    this.state.time = time;
    this.state.dt = 1 / 60;
    this.compute(time);
    blendPalette(this.state.palette, this.paletteTarget, 1);
  }

  /** advance and return the one-shot events that happened */
  update(dt: number): readonly ShowEvent[] {
    const s = this.state;
    const b0 = s.time * BPS;
    s.time += dt; s.dt = dt;
    const b1 = s.time * BPS;
    this.events.length = 0;
    for (let i = Math.floor(b0) + 1; i <= Math.floor(b1); i++) this.onBeat(i);
    // mid-beat one-shots
    this.at(b0, b1, 95.0, 'preDrop', 1);
    this.at(b0, b1, 24.5, 'filterSweep', 0.6);
    this.at(b0, b1, 28.0, 'bassCut', 0.8);
    this.at(b0, b1, 32.0, 'bassReturn', 0.5);
    this.at(b0, b1, 126.5, 'scratch', 0.8, 0);
    this.at(b0, b1, 128.0, 'bassReturn', 0.8);
    this.at(b0, b1, 144.0, 'co2', 1);
    this.compute(s.time);
    blendPalette(s.palette, this.paletteTarget, 1 - Math.exp(-dt * 5));
    return this.events;
  }

  private emit(type: ShowEventType, beat: number, strength: number, deck?: 0 | 1): void {
    this.events.push({ type, time: beat / BPS, beat, strength, deck });
  }

  private at(b0: number, b1: number, when: number, type: ShowEventType, strength: number, deck?: 0 | 1): void {
    const k = Math.floor(b1 / SIM_LOOP_BEATS) * SIM_LOOP_BEATS + when;
    if (k > b0 && k <= b1) this.emit(type, k, strength, deck);
  }

  private onBeat(i: number): void {
    const b = ((i % SIM_LOOP_BEATS) + SIM_LOOP_BEATS) % SIM_LOOP_BEATS;
    this.emit('beat', i, 1);
    if (b % 4 === 0) this.emit('bar', i, 1);
    if (b % 32 === 0) this.emit('phrase', i, 1);
    if (b === 0) this.emit('transitionEnd', i, 1);
    if (b === 32) this.emit('breakdown', i, 1);
    if (b === 64) this.emit('buildup', i, 1);
    if (b === 96) { this.emit('drop', i, 1); this.emit('confetti', i, 1); this.emit('co2', i, 1); }
    if (b === 160) { this.emit('groove', i, 1); this.emit('transitionStart', i, 1, 1); }
    if (b === 176) this.emit('cut', i, 0.7, 1);
  }

  private compute(time: number): void {
    const s = this.state;
    const total = time * BPS;
    const loop = Math.floor(total / SIM_LOOP_BEATS);
    const b = total - loop * SIM_LOOP_BEATS;
    const { section, start } = sectionAt(b);
    const bi = Math.floor(b), p = b - bi;

    s.bpm = SIM_BPM; s.beat = total; s.beatPhase = p; s.barPhase = (b % 4) / 4; s.phrasePhase = (b % 32) / 32; s.phraseBeat = b % 32; s.beatConfidence = 1;
    s.section = section; s.sectionTime = (b - start) / BPS;

    const bd = section === 'breakdown', bu = section === 'buildup', dr = section === 'drop';
    s.bassCut = b >= 28 && b < 32 ? 1 : b >= 126.5 && b < 128 ? 1 : bu ? smooth(64, 92, b) : 0;
    const kickOn = (section === 'groove' || dr) && s.bassCut < 0.5;
    // the build-up roll doubles every 8 beats
    const rollDiv = bu ? (b < 80 ? 1 : b < 88 ? 2 : b < 92 ? 4 : 8) : 1;
    const rollPhase = (b * rollDiv) % 1;
    s.kick = kickOn ? Math.exp(-p * 7) : 0;
    s.snare = bu && b < 95 ? Math.exp(-rollPhase * 4) * (0.4 + 0.6 * smooth(64, 95, b)) : !bd && bi % 2 === 1 ? Math.exp(-p * 9) : 0;
    s.hat = bd ? 0.1 : Math.exp(-((p + 0.5) % 1) * 11) * 0.9;

    s.buildup = bu ? smooth(64, 95.5, b) : bd ? 0.12 * smooth(48, 64, b) : 0;
    s.dropIn = b < 96 && b >= 32 ? 96 - b : b < 32 ? 96 - b : Infinity;
    s.dropEnergy = dr ? Math.exp(-(b - 96) / 40) : 0;
    s.blackout = b >= 95 && b < 96 ? 1 : 0;

    s.level = s.blackout ? 0.12 : dr ? 0.88 : bu ? 0.45 + 0.4 * s.buildup : bd ? 0.42 : 0.7;
    s.bass = clamp01((kickOn ? 0.35 + 0.65 * s.kick : bd ? 0.18 : 0.08) * (1 - s.bassCut * 0.9) + (dr ? 0.18 * Math.abs(Math.sin(b * Math.PI)) : 0));
    s.mid = clamp01((bd ? 0.55 : bu ? 0.4 + 0.45 * s.buildup : 0.5) + 0.12 * Math.sin(b * 0.7));
    s.high = clamp01((bu ? 0.25 + 0.65 * s.buildup : dr ? 0.62 : bd ? 0.22 : 0.4) + 0.2 * s.hat);
    if (s.blackout) { s.bass = s.mid = s.high = 0.03; }

    const base: Record<Section, number> = { silence: 0, intro: 0.3, groove: 0.55, breakdown: 0.32, buildup: 0.5, drop: 0.95, outro: 0.35 };
    s.energy = clamp01(base[section] + (bu ? 0.35 * s.buildup : 0) + (dr ? -0.18 * (1 - s.dropEnergy) : 0));
    s.hype = clamp01(0.55 + 0.4 * s.dropEnergy);
    s.confusion = 0;
    s.scratch = b >= 126.5 && b < 128 ? 1 : 0;
    s.filter = b >= 20 && b < 28 ? 0.6 * Math.sin(((b - 20) / 8) * Math.PI) : bu ? 0.35 * s.buildup : 0;

    for (let i = 0; i < 64; i++) {
      const f = i / 63;
      const env = f < 0.2 ? s.bass * (1 - f * 1.4) : f < 0.6 ? s.mid * (0.85 - Math.abs(f - 0.4)) : s.high * (1.1 - f * 0.6);
      const wob = 0.65 + 0.35 * Math.sin(b * (2 + (i % 5)) + i * 1.7) * Math.cos(i * 0.6 + b * 0.5);
      s.spectrum[i] = clamp01(env * wob * (0.8 + 0.4 * noise(i + bi * 7)));
    }

    // decks: deck 1 plays, deck 2 is mixed in from beat 160 and swapped on the next loop
    const inMix = b >= 160;
    const x = inMix ? smooth(160, 184, b) : 0;
    const a = loop % 2 === 0 ? 0 : 1;
    const c = a === 0 ? 1 : 0;
    const da = s.decks[a], dc = s.decks[c];
    for (const [d, on, gain] of [[da, true, 1 - x], [dc, b >= 152, x]] as const) {
      d.loaded = true; d.playing = on; d.bpm = SIM_BPM; d.durationSec = 372; d.rate = on ? 1 : 0; d.audible = on ? gain : 0;
      d.positionSec = (total / BPS) % 372; d.synced = true; d.looping = false; d.jogTouched = false; d.trim = 0; d.hi = 0; d.mid = 0;
      d.jogAngle = on ? time * ((33.333 / 60) * Math.PI * 2) : 0;
      for (let i = 0; i < 8; i++) d.pads[i] = i < 4 + (d === da ? 2 : 0) ? 0.35 + 0.65 * (bi % 8 === i ? 1 : 0) : 0.05;
    }
    da.title = 'Night Signal'; da.artist = 'Sim Set'; da.key = '4A';
    dc.title = 'Second Sun'; dc.artist = 'Sim Set'; dc.key = '5A';
    if (s.scratch) { da.rate = Math.sin((b - 126.5) * 14) * 2.2; da.jogTouched = true; }
    da.low = -s.bassCut * (bu ? 0.6 : 1); dc.low = inMix && b < 176 ? -1 : 0;
    if (inMix && b >= 176) da.low = -1;
    da.filter = s.filter; dc.filter = 0;
    da.fader = 1; dc.fader = inMix ? smooth(160, 168, b) : 0;
    s.mixer.crossfader = (a === 0 ? -1 : 1) * (1 - 2 * x) * 0.5;
    s.mixer.blend = a === 0 ? x : 1 - x;
    s.mixer.fxDepth = bu ? s.buildup : 0.3; s.mixer.fxOn = bu && b > 88;

    const pi = (loop * 3 + (b < 32 ? 0 : b < 96 ? 1 : b < 160 ? 2 : 3)) % PALETTES.length;
    this.paletteTarget = PALETTES[pi];
  }
}
