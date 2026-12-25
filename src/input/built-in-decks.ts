/**
 * BUILT-IN DECKS: two simple decks and a mixer that play the demo tracks when rekordbox is not running.
 * A small auto DJ performs with them. As soon as the FLX4 is touched, the real controller takes over: play, cue, sync, faders, EQ, filter,
 * crossfader, tempo, LOAD, loops, pads (hot cues, beat jumps, beat loops), Beat FX (an echo) and scratching all work. The auto DJ returns when
 * the music has stopped.
 *
 * Everything is reported in the same form as rekordbox would, so the rest of the app cannot tell the difference.
 */
import { pastCrossfader } from '../core/crossfader';
import workletUrl from './deck-worklet.js?url';
import type { RbDeckDelta, TrackMsg } from '../core/bridge-protocol';
import type { DeckIndex, Section } from '../core/types';
import { Flx4Panel, positionsIn, type Flx4Control } from './flx4';
import { approach, clamp, clamp01 } from '../brain/util';

export interface BuiltInHandlers {
  onAudio(pcm: Float32Array, sampleRate: number, heardAt: number): void;
  onDeck(deck: DeckIndex, delta: RbDeckDelta, time: number): void;
  onTrack(track: TrackMsg): void;
  onMixer(crossfader: number, fxDepth: number): void;
}

interface DemoSection { startBeat: number; endBeat: number; kind: Section }
interface DemoInfo { title: string; artist?: string; key?: string; audioFile: string; durationSec: number; bpm: number; firstBeatTime: number; totalBeats: number; sections: DemoSection[] }
interface DemoTrack { info: DemoInfo; left: Float32Array; right: Float32Array; sampleRate: number; msg: Omit<TrackMsg, 'deck' | 'time'> }

const PHRASE: Record<Section, TrackMsg['phrases'][number]['kind']> = { silence: 'unknown', intro: 'intro', groove: 'up', breakdown: 'down', buildup: 'up', drop: 'chorus', outro: 'outro' };
/** platter ticks per revolution of the FLX4 */
const TICKS_PER_TURN = 720;
const TURNS_PER_SECOND = 33.333 / 60;
/** what the pads do in the modes BEAT JUMP and BEAT LOOP, beats. In every other mode they are hot cues on the sections of the track */
const JUMP_PADS = [-1, 1, -2, 2, -4, 4, -8, 8];
const LOOP_PADS = [0.25, 0.5, 1, 2, 4, 8, 16, 32];
const BEAT_JUMP = 2, BEAT_LOOP = 6;
/** silence before the auto DJ starts a new set */
const HANDOVER_SECONDS = 30;

class Deck {
  readonly source: AudioWorkletNode;
  readonly low: BiquadFilterNode;
  readonly mid: BiquadFilterNode;
  readonly high: BiquadFilterNode;
  readonly lowPass: BiquadFilterNode;
  readonly highPass: BiquadFilterNode;
  readonly gain: GainNode;
  track: DemoTrack | null = null;
  playing = false;
  position = 0;
  positionAt = 0;
  tempo = 1;
  hi = 0; md = 0; lo = 0; cfx = 0; fader = 1;
  touched = false;
  ticks = 0;
  handSpeed = 0;
  /** where the track would be without the scratch (slip mode of the auto DJ) */
  slip: { position: number; at: number } | null = null;
  /** length of the running loop, 0 = none */
  loopBeats = 0;
  /** beat of the last LOOP IN */
  loopIn: number | null = null;

  constructor(private readonly ctx: AudioContext, output: AudioNode) {
    this.source = new AudioWorkletNode(ctx, 'deck', { numberOfInputs: 0, outputChannelCount: [2] });
    const filter = (type: BiquadFilterType, frequency: number, q = 0.7) => { const f = ctx.createBiquadFilter(); f.type = type; f.frequency.value = frequency; f.Q.value = q; return f; };
    this.low = filter('lowshelf', 210); this.mid = filter('peaking', 1000, 0.6); this.high = filter('highshelf', 3500);
    this.lowPass = filter('lowpass', 20000, 1.2); this.highPass = filter('highpass', 10, 1.2);
    this.gain = ctx.createGain();
    this.source.connect(this.low).connect(this.mid).connect(this.high).connect(this.lowPass).connect(this.highPass).connect(this.gain).connect(output);
  }

  load(track: DemoTrack): void {
    this.track = track;
    this.position = 0; this.positionAt = this.ctx.currentTime; this.playing = false; this.tempo = 1; this.slip = this.loopIn = null; this.loopBeats = 0;
    // the worklet gets its own copy, the originals stay usable for the other deck
    this.source.port.postMessage({ type: 'load', left: track.left.slice(), right: track.right.slice() });
  }
  private get ratio(): number { return this.track ? this.track.sampleRate / this.ctx.sampleRate : 1; }
  seek(seconds: number): void {
    if (!this.track) return;
    this.position = seconds; this.positionAt = this.ctx.currentTime;
    this.source.port.postMessage({ type: 'seek', position: seconds * this.track.sampleRate });
  }
  loop(fromBeat: number, beats: number): void {
    const r = this.track?.sampleRate ?? 48000;
    this.loopBeats = beats;
    this.source.port.postMessage({ type: 'loop', loop: { start: this.beatTime(fromBeat) * r, end: this.beatTime(fromBeat + beats) * r } });
  }
  endLoop(): void { this.loopBeats = 0; this.loopIn = null; this.source.port.postMessage({ type: 'loop', loop: null }); }
  /** go to a beat without leaving the time: whoever presses a little early or late still lands on the beat */
  jumpTo(beat: number): void { const b = this.beat(); this.endLoop(); this.seek(this.beatTime(beat + (this.playing ? b - Math.round(b) : 0))); }
  get speed(): number { return this.touched ? this.handSpeed : this.playing ? this.tempo : 0; }
  now(): number { return this.position + this.speed * (this.ctx.currentTime - this.positionAt); }
  beat(): number { return this.track ? ((this.now() - this.track.info.firstBeatTime) * this.track.info.bpm) / 60 : 0; }
  beatTime(beat: number): number { return this.track ? this.track.info.firstBeatTime + (beat * 60) / this.track.info.bpm : 0; }

  /** push all knob positions to the audio nodes */
  apply(crossGain: number): void {
    const t = this.ctx.currentTime, tau = 0.012;
    const db = (v: number) => (v >= 0 ? v * 6 : v * 38);
    this.low.gain.setTargetAtTime(db(this.lo), t, tau);
    this.mid.gain.setTargetAtTime(db(this.md) * 0.7, t, tau);
    this.high.gain.setTargetAtTime(db(this.hi) * 0.8, t, tau);
    const x = this.cfx;
    this.lowPass.frequency.setTargetAtTime(x < -0.04 ? 20000 * Math.pow(140 / 20000, clamp01(-x)) : 20000, t, tau);
    this.highPass.frequency.setTargetAtTime(x > 0.04 ? 20 * Math.pow(4200 / 20, clamp01(x)) : 10, t, tau);
    this.gain.gain.setTargetAtTime(Math.pow(this.fader, 1.6) * crossGain, t, 0.008);
    this.source.port.postMessage({ type: 'speed', speed: this.speed * this.ratio, glide: this.touched ? 0.012 : 0.004 });
  }
}

/** quick look at the real samples: bass and loudness for every beat, like rekordbox's analysis */
function measure(left: Float32Array, right: Float32Array, rate: number, info: DemoInfo): { low: number[]; level: number[] } {
  const low: number[] = [], level: number[] = [];
  const beat = (60 / info.bpm) * rate, k = 1 - Math.exp((-2 * Math.PI * 130) / rate);
  let lp = 0, i = Math.max(0, Math.round(info.firstBeatTime * rate));
  for (let b = 0; b < info.totalBeats; b++) {
    const end = Math.min(left.length, Math.round(info.firstBeatTime * rate + (b + 1) * beat));
    let sl = 0, sa = 0, n = 0;
    for (; i < end; i++, n++) { const m = (left[i] + right[i]) * 0.5; lp += (m - lp) * k; sl += lp * lp; sa += m * m; }
    low.push(Math.sqrt(sl / Math.max(1, n))); level.push(Math.sqrt(sa / Math.max(1, n)));
  }
  const norm = (v: number[]) => { const s = [...v].sort((a, b) => a - b); const p = s[Math.floor(s.length * 0.9)] || 1; return v.map((x) => clamp01(x / p)); };
  return { low: norm(low), level: norm(level) };
}

export class BuiltInDecks {
  readonly ready: Promise<void>;
  running = false;
  crossfader = 0;
  fxDepth = 0;
  private ctx: AudioContext | null = null;
  private master!: GainNode;
  private volumeNode!: GainNode;
  private decks: [Deck, Deck] | null = null;
  private tracks: DemoTrack[] = [];
  private nextTrack = 0;
  /** false from the first touch of the FLX4 until the music has been off for a while */
  private autoDj = true;
  private lastActive = 0;
  private readonly panel = new Flx4Panel();
  /** controls that do not count until the DJ moves them */
  private readonly waiting = new Set<string>();
  private fxOn = false;
  private echo: { delay: DelayNode; wet: GainNode } | null = null;
  private reportTimer: ReturnType<typeof setInterval> | null = null;
  private autoDone = new Set<string>();
  private readyResolve!: () => void;
  private volume = 0.8;

  constructor(private readonly assetBase: string, private readonly handlers: BuiltInHandlers) {
    this.ready = new Promise((r) => { this.readyResolve = r; });
  }

  /** call after a click, browsers do not allow sound before that */
  async start(volume: number, atBeat = 0): Promise<void> {
    this.volume = volume;
    if (!this.ctx) await this.build();
    await this.ctx!.resume();
    this.running = true;
    this.autoDj = true;
    this.master.gain.setTargetAtTime(1, this.ctx!.currentTime, 0.05);
    this.begin(0);
    if (atBeat > 0) this.decks![0].seek(this.decks![0].beatTime(atBeat));
    this.reportTimer ??= setInterval(() => this.report(), 33);
  }

  private async build(): Promise<void> {
    const ctx = new AudioContext({ latencyHint: 'interactive', sampleRate: 48000 });
    this.ctx = ctx;
    await ctx.audioWorklet.addModule(workletUrl);
    this.master = ctx.createGain();
    this.volumeNode = ctx.createGain();
    this.volumeNode.gain.value = this.volume;
    const tap = new AudioWorkletNode(ctx, 'tap', { numberOfOutputs: 1, outputChannelCount: [2] });
    tap.port.onmessage = (e: MessageEvent<{ pcm: Float32Array; time: number }>) => { if (this.running) this.handlers.onAudio(e.data.pcm, ctx.sampleRate, this.heardAt(e.data.time)); };
    this.master.connect(tap).connect(ctx.destination); // the tap outputs silence, the connection keeps it alive
    this.master.connect(this.volumeNode).connect(ctx.destination);
    // Beat FX: an echo of half a beat
    const input = ctx.createGain(), delay = ctx.createDelay(2), feedback = ctx.createGain(), wet = ctx.createGain();
    feedback.gain.value = 0.5; wet.gain.value = 0;
    input.connect(this.master);
    input.connect(wet).connect(delay).connect(this.master);
    delay.connect(feedback).connect(delay);
    this.echo = { delay, wet };
    this.decks = [new Deck(ctx, input), new Deck(ctx, input)];
    this.decks.forEach((d) => { d.source.port.onmessage = (e: MessageEvent<{ position: number; time: number }>) => { if (d.track) { d.position = e.data.position / d.track.sampleRate; d.positionAt = e.data.time; } }; });
    this.tracks = await this.loadTracks(ctx);
    this.readyResolve();
  }

  private async loadTracks(ctx: AudioContext): Promise<DemoTrack[]> {
    const out: DemoTrack[] = [];
    for (const name of ['demo.json', 'demo2.json']) {
      const res = await fetch(`${this.assetBase}demo/${name}`).catch(() => null);
      if (!res?.ok || !(res.headers.get('content-type') ?? 'json').includes('json')) continue;
      const info = (await res.json()) as DemoInfo;
      const audio = await ctx.decodeAudioData(await (await fetch(`${this.assetBase}demo/${info.audioFile}`)).arrayBuffer());
      const left = audio.getChannelData(0), right = audio.numberOfChannels > 1 ? audio.getChannelData(1) : left;
      const { low, level } = measure(left, right, audio.sampleRate, info);
      const beats = Array.from({ length: info.totalBeats }, (_, i) => i);
      out.push({
        info, left, right, sampleRate: audio.sampleRate,
        msg: {
          type: 'track', title: info.title, artist: info.artist ?? 'Droproom', confidence: 1, durationSec: audio.duration, mood: 'high', cues: [],
          beats: { t: beats.map((b) => info.firstBeatTime + (b * 60) / info.bpm), n: beats.map((b) => (b % 4) + 1) },
          phrases: info.sections.map((s) => ({ beat: s.startBeat + 1, endBeat: s.endBeat + 1, kind: PHRASE[s.kind], label: s.kind })),
          wave: { level: [], low: [] }, perBeat: { low, level, high: level },
        },
      });
    }
    if (!out.length) throw new Error('The demo track is missing from the installation.');
    return out;
  }

  private heardAt(contextTime: number): number {
    const ctx = this.ctx!;
    const s = ctx.getOutputTimestamp();
    if (s.contextTime !== undefined && s.performanceTime !== undefined && s.performanceTime > 0) return s.performanceTime / 1000 + (contextTime - s.contextTime);
    return performance.now() / 1000 + (contextTime - ctx.currentTime) + (ctx.outputLatency || 0.02);
  }

  private load(i: DeckIndex): void {
    const track = this.tracks[this.nextTrack++ % this.tracks.length];
    this.decks![i].load(track);
    const now = performance.now() / 1000;
    this.handlers.onDeck(i, { loaded: true, title: track.info.title, artist: track.info.artist ?? 'Droproom', key: track.info.key ?? '', bpm: track.info.bpm, trackBpm: track.info.bpm, elapsed: 0, playing: false, rate: 0 }, now);
    this.handlers.onTrack({ ...track.msg, deck: i, time: 0 });
  }

  /** deck i starts the show */
  private begin(i: DeckIndex): void {
    const [a, b] = this.decks!;
    for (const d of [a, b]) { d.hi = d.md = d.lo = d.cfx = 0; d.fader = 0; d.playing = false; d.touched = false; d.endLoop(); }
    this.crossfader = 0;
    this.fxOn = false;
    this.autoDone.clear();
    this.load(i);
    const d = this.decks![i];
    d.fader = 1; d.playing = true;
    this.applyAll();
  }

  private applyAll(): void {
    const [a, b] = this.decks!;
    a.apply(pastCrossfader(this.crossfader, 0));
    b.apply(pastCrossfader(this.crossfader, 1));
    if (!this.echo || !this.ctx) return;
    const leader = a.playing && a.fader >= b.fader ? a : b, bpm = (leader.track?.info.bpm ?? 120) * leader.tempo;
    this.echo.delay.delayTime.setTargetAtTime(30 / bpm, this.ctx.currentTime, 0.05);
    this.echo.wet.gain.setTargetAtTime(this.fxOn ? this.fxDepth * 0.8 : 0, this.ctx.currentTime, 0.02);
  }

  setVolume(v: number): void { this.volume = v; if (this.ctx) this.volumeNode.gain.setTargetAtTime(v, this.ctx.currentTime, 0.03); }

  stop(): void {
    this.running = false;
    if (this.reportTimer) clearInterval(this.reportTimer);
    this.reportTimer = null;
    if (!this.decks || !this.ctx) return;
    this.master.gain.setTargetAtTime(0, this.ctx.currentTime, 0.05);
    for (const d of this.decks) d.playing = false;
    this.applyAll();
    setTimeout(() => { if (!this.running) void this.ctx?.suspend(); }, 400);
  }

  /** the same numbers rekordbox would show */
  private report(): void {
    if (!this.running || !this.decks || !this.ctx) return;
    const heard = this.heardAt(this.ctx.currentTime);
    this.decks.forEach((d, i) => {
      if (!d.track) return;
      this.handlers.onDeck(i as DeckIndex, {
        elapsed: Math.max(0, d.now()) - 0.05, playing: d.playing && !d.touched, rate: d.speed, hi: d.hi, mid: d.md, low: d.lo, cfx: d.cfx, fader: d.fader, bpm: d.track.info.bpm * d.tempo, trackBpm: d.track.info.bpm, sync: true,
      }, heard);
    });
    this.handlers.onMixer(this.crossfader, this.fxOn || this.autoDj ? this.fxDepth : 0);
  }

  // ───────────── the auto DJ ─────────────

  /** once per frame */
  update(now: number, dt: number): void {
    if (!this.running || !this.decks) return;
    for (const d of this.decks) {
      if (!d.touched || d.slip) continue;
      // platter under the user's hand: ticks since the last frame become speed
      const speed = d.ticks / TICKS_PER_TURN / Math.max(dt, 1 / 240) / TURNS_PER_SECOND;
      d.ticks = 0;
      d.handSpeed = approach(d.handSpeed, clamp(speed, -8, 8), dt, 0.018);
    }
    if (this.autoDj) this.perform(now, dt);
    this.wrapUp(now);
    this.applyAll();
  }

  private once(key: string, run: () => void): void { if (!this.autoDone.has(key)) { this.autoDone.add(key); run(); } }

  private perform(now: number, dt: number): void {
    const decks = this.decks!;
    const i: DeckIndex = decks[0].playing && (!decks[1].playing || decks[0].beat() > decks[1].beat()) ? 0 : 1;
    const d = decks[i], other = decks[i === 0 ? 1 : 0];
    if (!d.playing || !d.track) return;
    const b = d.beat();
    const find = (kind: Section, n: number) => d.track!.info.sections.filter((s) => s.kind === kind)[n];
    const glide = (key: 'lo' | 'cfx' | 'hi' | 'fader', to: number, tau: number, deck = d) => { deck[key] = approach(deck[key], to, dt, tau); };

    const groove = find('groove', 0), build1 = find('buildup', 0), build2 = find('buildup', 1), drop1 = find('drop', 0), outro = find('outro', 0);
    let low = 0, filter = 0;
    if (groove) {
      const r = b - groove.startBeat;
      if (r >= 24 && r < 32) filter = -0.62 * Math.sin(((r - 24) / 8) * Math.PI);
      if (r >= 48 && r < 56) low = -1;
    }
    if (build1 && b >= build1.startBeat + 16 && b < build1.endBeat - 0.1) filter = 0.5 * ((b - build1.startBeat - 16) / 16);
    if (drop1) {
      const r = b - drop1.startBeat;
      if (r >= 40 && r < 44) low = Math.floor(r * 2) % 2 === 0 ? -1 : 0; // chopping the bass
      this.scratch(d, r, 30.5, 32, now);
    }
    if (build2) {
      const r = b - build2.startBeat;
      if (r >= 16 && r < 31.9) filter = 0.55 * ((r - 16) / 16);
    }
    d.lo = Math.abs(low - d.lo) > 0.01 ? approach(d.lo, low, dt, 0.02) : low;
    glide('cfx', filter, filter === 0 ? 0.03 : 0.08);
    this.fxDepth = clamp01(Math.abs(filter) * 1.4);

    // blend into the next track over the outro, swap the bass in the middle
    if (outro && b >= outro.startBeat - 0.05) {
      const r = b - outro.startBeat, key = `${this.nextTrack}`;
      this.once(`load${key}`, () => {
        const deck: DeckIndex = i === 0 ? 1 : 0;
        this.load(deck);
        other.tempo = (d.track!.info.bpm * d.tempo) / other.track!.info.bpm;
        other.fader = 0; other.lo = -1; other.cfx = 0;
        other.seek(other.beatTime(Math.max(0, r)));
        other.playing = true;
        this.autoDone = new Set([`load${this.nextTrack}`]);
      });
      if (other.playing) {
        other.fader = clamp01(r / 12);
        d.lo = r < 16 ? 0 : -1; other.lo = r < 16 ? -1 : 0;
        d.fader = clamp01(1 - (r - 18) / 12);
        other.tempo = approach(other.tempo, 1, r > 28 ? dt : 0, 8);
        if (r > 31) { d.playing = false; d.fader = 0; }
      }
    }
  }

  /** a short baby scratch between two beats, afterwards the track continues as if nothing had happened */
  private scratch(d: Deck, r: number, from: number, to: number, now: number): void {
    if (r >= from && r < to && !d.slip) this.once(`scratch${from}:${this.nextTrack}`, () => { d.slip = { position: d.now(), at: now }; d.touched = true; });
    if (!d.slip) return;
    const real = this.unscratched(d, now);
    const beat = ((real - d.track!.info.firstBeatTime) * d.track!.info.bpm) / 60;
    const phase = beat % 0.5;
    d.handSpeed = Math.sin(phase * Math.PI * 4) * 2.3;
    const start = d.beatTime(this.sectionStart(d) + to);
    if (real >= start - 0.012) this.release(d, now);
  }
  private unscratched(d: Deck, now: number): number { return d.slip!.position + (now - d.slip!.at) * d.tempo; }
  private release(d: Deck, now: number): void { d.touched = false; d.seek(this.unscratched(d, now) + 0.004); d.slip = null; }
  private sectionStart(d: Deck): number { return d.track!.info.sections.find((s) => s.kind === 'drop')?.startBeat ?? 0; }

  private wrapUp(now: number): void {
    const decks = this.decks!;
    for (const d of decks) if (d.track && d.playing && d.now() > d.track.info.durationSec - 0.05) d.playing = false;
    if (decks.some((d) => d.playing || d.touched)) { this.lastActive = now; return; }
    if (!this.autoDj && now - this.lastActive < HANDOVER_SECONDS) return;
    this.autoDj = true;
    this.begin(0);
  }

  // ───────────── the real FLX4 ─────────────

  control(c: Flx4Control, now: number): void {
    if (!this.running || !this.decks) return;
    const values = positionsIn(c);
    if (values.length > 0) {
      const moved = this.panel.moved(values);
      if (moved.length > 0) this.touch(now);
      for (const name of moved) this.waiting.delete(name);
      if (!this.autoDj) for (const [name, value] of values) if (!this.waiting.has(name)) this.set(name, value);
      return;
    }
    // letting go is not a touch, but the platter has to know about it
    if ('down' in c && c.down) this.touch(now);
    if (c.kind === 'fx') { if (c.down) this.fxOn = !this.fxOn; return; }
    if (c.kind === 'deck' || c.kind === 'mixer') return;
    const d = this.decks[c.deck];
    if (!d.track) this.load(c.deck);
    switch (c.kind) {
      case 'jogTouch': d.slip = null; d.touched = c.down; d.ticks = 0; d.handSpeed = c.down ? d.speed : 0; break;
      case 'jog':
        if (c.ticks !== 0) this.touch(now);
        if (d.touched) d.ticks += c.ticks;
        else if (d.playing) d.seek(d.now() + c.ticks * 0.0004); // nudge
        break;
      case 'button':
        if (!c.down) break;
        if (c.name === 'play') d.playing = !d.playing;
        else if (c.name === 'cue') { d.playing = false; d.endLoop(); d.seek(d.track!.info.firstBeatTime); }
        else if (c.name === 'sync') this.sync(c.deck);
        else if (c.name === 'beatLoop') { if (d.loopBeats > 0) d.endLoop(); else d.loop(Math.round(d.beat()), 4); }
        else if (c.name === 'loopIn') { if (d.loopBeats === 0) d.loopIn = Math.round(d.beat()); }
        else if (c.name === 'loopOut') { if (d.loopIn !== null && d.loopBeats === 0) d.loop(d.loopIn, Math.max(1, Math.round(d.beat()) - d.loopIn)); }
        else if (c.name === 'load' && !d.playing) this.load(c.deck); // like a real deck: never over a running track
        break;
      case 'pad':
        if (!c.down || !d.track) break;
        if (c.bank === BEAT_JUMP) d.jumpTo(Math.max(0, Math.round(d.beat()) + JUMP_PADS[c.pad]));
        else if (c.bank === BEAT_LOOP) { if (d.loopBeats === LOOP_PADS[c.pad]) d.endLoop(); else d.loop(Math.round(d.beat()), LOOP_PADS[c.pad]); }
        else {
          const s = d.track.info.sections[c.pad];
          if (s) { d.jumpTo(s.startBeat); d.playing = true; }
        }
        break;
      default: break;
    }
  }

  /** the DJ takes over from the auto DJ: from now on the decks stand where the real knobs stand */
  private touch(now: number): void {
    this.lastActive = now;
    if (!this.autoDj) return;
    this.autoDj = false;
    for (const d of this.decks!) if (d.slip) this.release(d, now);
    this.waiting.clear();
    const [a, b] = this.decks!, crossfader = this.crossfader;
    const loud = (d: Deck, side: 0 | 1) => (d.playing ? d.fader * pastCrossfader(this.crossfader, side) : 0);
    const room = () => Math.max(loud(a, 0), loud(b, 1));
    const before = [a.fader, b.fader], wasLoud = room() > 0.3;
    for (const [name, value] of this.panel.positions) if (!name.endsWith('tempo')) this.set(name, value);
    // the music must not stop or change its speed only because a fader happens to stand there. These count once they are moved
    for (const name of ['0.tempo', '1.tempo']) this.waiting.add(name);
    if (wasLoud && room() < 0.3) {
      [a.fader, b.fader] = before;
      this.crossfader = crossfader;
      for (const name of ['0.fader', '1.fader', 'crossfader']) this.waiting.add(name);
    }
  }

  private set(name: string, v: number): void {
    if (name === 'crossfader') { this.crossfader = v; return; }
    if (name === 'fxDepth') { this.fxDepth = v; return; }
    const d = this.decks![name.startsWith('1') ? 1 : 0];
    switch (name.slice(2)) {
      case 'hi': d.hi = v; break;
      case 'mid': d.md = v; break;
      case 'low': d.lo = v; break;
      case 'cfx': d.cfx = v; break;
      case 'fader': d.fader = v; break;
      case 'tempo': d.tempo = 1 + v * 0.06; break;
      default: break;
    }
  }

  private sync(i: DeckIndex): void {
    const d = this.decks![i], o = this.decks![i === 0 ? 1 : 0];
    if (!d.track || !o.track || !o.playing) return;
    d.tempo = (o.track.info.bpm * o.tempo) / d.track.info.bpm;
    const off = (o.beat() % 1) - (d.beat() % 1);
    d.seek(d.beatTime(d.beat() + off));
  }

  dispose(): void { this.stop(); void this.ctx?.close(); }
}
