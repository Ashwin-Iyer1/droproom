/**
 * SHOW BRAIN: the only place that decides what the club does. Everything the DJ plays and touches goes in,
 * one ShowState and a few ShowEvents per frame come out.
 */
import type { AudioEngine, AudioFeatures, AudioOnset } from '../core/audio-types';
import type { Gradient } from '../core/palettes';
import type { DeckIndex, ShowEvent, ShowEventType, ShowState } from '../core/types';
import { createShowState } from '../core/show-state';
import { ShowClock } from './clock';
import { DeckTracker } from './deck-tracker';
import { GestureDetector, type MixerInput } from './gestures';
import { Narrator, type Plan } from './narrator';
import { PaletteDirector } from './palettes';
import { SoundDelay } from './sound-delay';
import { approach, clamp, clamp01, mod, wrap } from './util';

export interface BrainSettings {
  /** moves all visuals in time: + = earlier, seconds */
  syncOffset: number;
}

const CONFETTI_PAUSE = 240;
const HINT_INTERVAL = 0.1;
/** the grid of a deck that is quieter than this says nothing about what the crowd hears */
const AUDIBLE_GRID = 0.1;
/** after a hand has left the platter, seconds until the place in the track counts again */
const SETTLED = 0.3;
/** a fader closed for longer than this ends the story of the track, shorter is a cut */
const CUT_BEATS = 8;
/** the counter reaches a multiple of 32 so shortly before a real phrase start: only the real one counts */
const PHRASE_SOON = 12;
/** the counter is lined up with the phrases of another record after it has led for so long, beats. A drop does it at once */
const NEW_LEAD = 4;

export class ShowBrain {
  readonly state: ShowState = createShowState();
  readonly decks: [DeckTracker, DeckTracker] = [new DeckTracker(), new DeckTracker()];
  readonly mixer: MixerInput = { crossfader: 0, fxDepth: 0, fxOn: null };
  /** the deck and mixer values above are live (rekordbox readable or the built-in decks) */
  decksKnown = false;
  /** the sound cannot arrive (PC MASTER OUT is off, the capture failed): then the track analysis alone drives the show */
  feedBroken = false;
  readonly settings: BrainSettings = { syncOffset: 0.02 };

  readonly clock = new ShowClock();
  readonly gestures = new GestureDetector();
  readonly narrator = new Narrator();
  readonly soundDelay = new SoundDelay();
  private readonly palettes = new PaletteDirector();

  private readonly events: ShowEvent[] = [];
  private readonly manualEvents: Array<{ type: ShowEventType; strength: number }> = [];
  private lastBeat = 0;
  private lastBar = -1;
  private lastPhrase = -1;
  private lastHint = -1;
  private hinted = false;
  private withoutGrid = 0;
  /** sound has arrived since the feed was last known to be broken: from now on silence means silence */
  private heardOnce = false;
  private lastPlanId = '';
  /** seconds since a hand was on the platter of the audible deck */
  private handsOff = Infinity;
  /** seconds the same deck has been heard alone, untouched and without effects */
  private clearFor = 0;
  private clearDeck: DeckIndex = 0;
  /** beats since the leading deck could last be heard */
  private unheard = Infinity;
  /** beats until the next phrase of the track begins */
  private phraseIn = Infinity;
  private lastConfetti = -Infinity;
  private pendingCo2 = Infinity;
  private sinceAudio = Infinity;
  private started = false;
  /** the music broke off in the middle of a track */
  private brokeOff = false;
  /** when the DJ left the booth, in the time of the show */
  private leftAt = -Infinity;

  constructor(private readonly audio: AudioEngine) {}

  /** keyboard, buttons, MIDI pads */
  trigger(type: ShowEventType, strength = 1): void { this.manualEvents.push({ type, strength }); }

  /** keep the lights between two colours, null = the colours follow the music */
  setColors(gradient: Gradient | null): void { this.palettes.setGradient(gradient); }

  /** the source of the deck values has changed or gone away */
  forgetDecks(): void { for (const d of this.decks) d.forget(); this.mixer.crossfader = this.mixer.fxDepth = 0; this.mixer.fxOn = null; }

  /** the DJ leaves the booth: the next set begins with a fresh beat, and nobody wonders why the music stops now */
  endSet(): void { this.clock.forget(); this.leftAt = this.state.time; this.brokeOff = false; }

  /** new track data from the bridge */
  setTrack(deck: DeckIndex, track: Parameters<DeckTracker['setTrack']>[0]): void { this.decks[deck].setTrack(track); }

  private readonly emit = (type: ShowEventType, strength: number, deck?: DeckIndex): void => {
    this.events.push({ type, time: this.state.time, beat: this.clock.beat, strength: clamp01(strength), deck });
  };

  /** one frame. `now` = performance.now() / 1000. The returned array is reused */
  update(now: number, dt: number): readonly ShowEvent[] {
    const s = this.state;
    s.dt = dt;
    s.time += dt;
    this.events.length = 0;

    const lead = this.settings.syncOffset;
    const features = this.audio.sample(now + lead);
    const onsets = this.audio.drainOnsets();
    this.sinceAudio = features.silent ? this.sinceAudio + dt : 0;
    if (this.feedBroken) this.heardOnce = false;
    else if (!features.silent) this.heardOnce = true;
    const g = this.gestures, n = this.narrator;
    // the display is ahead of the sound: from here on every position is what can be heard at this moment
    for (const d of this.decks) d.hands.update(dt);
    for (const d of this.decks) { if (d.exactly) d.update(now + lead); else d.update(now + lead - this.soundDelay.seconds, now); }

    // no sound has ever arrived although a deck is running with its fader up: trust rekordbox alone
    const loudDeck = this.decksKnown && Math.max(g.audible[0], g.audible[1]) > 0.3;
    const audioOk = !(loudDeck && this.sinceAudio > 1.5 && !this.heardOnce);

    const musicExpected = n.section === 'groove' || n.section === 'drop' || n.section === 'intro' || n.section === 'outro';
    g.update(this.decks, this.mixer, features, this.decksKnown, musicExpected, s.time, dt, this.clock.bpm, this.emit);

    const lead1 = this.decks[g.dominant];
    const heard = g.audible[0] + g.audible[1] > 0.02 ? g.audible[g.dominant] : 0;
    this.sendHint(now + lead, heard);
    // a record that is cut away for a moment goes on counting
    this.unheard = heard > 0 ? 0 : this.unheard + (dt * (this.clock.bpm || 120)) / 60;
    this.clock.update(audioOk ? features : NO_AUDIO, this.decksKnown && (heard > 0.1 || (heard === 0 && this.unheard < CUT_BEATS)) ? lead1 : null, dt);

    this.measureDelay(onsets, dt);

    const plan = this.unheard < CUT_BEATS ? this.plan(lead1) : null;
    // a record under a hand runs through half the track within a second: the story waits until it plays again. A very short loop only looks like a hand
    const grabbed = g.isScratching(g.dominant) || lead1.hands.holding || (lead1.motion.mode === 'hand' && !g.isLooping(g.dominant) && !lead1.loops.waiting);
    this.handsOff = plan && grabbed ? 0 : this.handsOff + dt;
    const hand = plan !== null && this.handsOff < SETTLED;
    n.update(plan, features, onsets, heard, this.decksKnown ? g.ownCut[g.dominant] : 0, audioOk, loudDeck, dt, this.clock.bpm, this.emit, hand);
    // the bass that comes back with a drop is the drop
    const back = n.section === 'drop' && n.sectionBeats < 4 ? this.events.findIndex((e) => e.type === 'bassReturn') : -1;
    if (back >= 0) this.events.splice(back, 1);
    this.followPhrases(hand ? null : plan, hand);
    this.beats();
    this.effects();
    for (const m of this.manualEvents.splice(0)) this.manual(m.type, m.strength);

    this.writeAudio(features, audioOk, heard > 0 ? plan : null);
    this.writeStory(dt);
    for (const e of this.events) this.palettes.onEvent(e);
    this.palettes.update(s.palette, (dt * (this.clock.bpm || 120)) / 60, dt);
    return this.events;
  }

  /** tell the audio engine what rekordbox knows about tempo and bar */
  private sendHint(now: number, heard: number): void {
    if (Math.abs(now - this.lastHint) < HINT_INTERVAL) return;
    const since = clamp(now - this.lastHint, 0, 1);
    this.lastHint = now;
    // while the leading record is cut away, the other one is what can be heard
    const { audible, dominant } = this.gestures, i = heard > 0 ? dominant : dominant === 0 ? 1 : 0, d = this.decks[i];
    const bar = this.decksKnown && audible[i] > AUDIBLE_GRID ? d.barBeat() : null;
    if (bar !== null && d.raw.bpm > 0) {
      this.withoutGrid = 0;
      if (!d.steady) return; // a hand on the platter: the engine keeps counting by itself
      this.hinted = true;
      this.audio.setClock({ bpm: d.raw.bpm, beat: bar, time: now, confidence: clamp01(0.5 + audible[i] * 0.5) });
      return;
    }
    // a track without analysis: the engine has to find the tempo itself
    this.withoutGrid += since;
    if (this.hinted && this.withoutGrid > 0.5) { this.hinted = false; this.audio.setClock(null); }
  }

  /** every kick of a deck that plays alone tells how far the sound is behind the display */
  private measureDelay(onsets: readonly AudioOnset[], dt: number): void {
    const g = this.gestures, i = g.dominant, d = this.decks[i];
    const clear = this.decksKnown && !d.exactly && d.waveform !== null && d.steady && d.motion.certain && !g.isLooping(i) && i === this.clearDeck
      && g.audible[i] > 0.2 && g.audible[1 - i] < 0.03 && g.bassCut < 0.3 && Math.abs(g.filter) < 0.15;
    this.clearDeck = i;
    this.clearFor = clear ? this.clearFor + dt : 0;
    if (this.clearFor < 1.5) return;
    for (const o of onsets) if (o.type === 'kick') this.soundDelay.hear(d.waveform!, d.motion.position(o.time), d.tempo);
  }

  private plan(deck: DeckTracker): Plan | null {
    if (!this.decksKnown || !deck.structure) return null;
    const grid = deck.gridBeat();
    if (grid === null) return null;
    // the grid knows which beat it is, the kick drum in the sound knows exactly when: together they put the drop on the beat
    const late = wrap(this.clock.beat - grid - deck.loops.extra, 1);
    const beat = deck.steady && this.clock.confidence > 0.5 && Math.abs(late) < 0.36 ? grid + late : grid;
    const id = `${this.gestures.dominant}:${deck.raw.title ?? ''}`;
    if (id !== this.lastPlanId) { this.lastPlanId = id; this.palettes.seedFrom(deck.raw.title ?? ''); }
    const { loops } = deck;
    return { structure: deck.structure, beat, told: loops.tell(beat), waits: loops.waiting, place: loops.place, id, looping: this.gestures.isLooping(this.gestures.dominant), turning: deck.playing };
  }

  private followPhrases(plan: Plan | null, hand: boolean): void {
    const dropped = this.events.some((e) => e.type === 'drop');
    this.phraseIn = Infinity;
    if (hand && !dropped) return;
    if (plan && (plan.waits || !plan.looping)) {
      const starts = plan.structure.phraseStarts, at = plan.told;
      let k = starts.length - 1;
      while (k > 0 && starts[k] > at + 0.05) k--;
      const since = Math.max(0, at - starts[k]);
      // a loop at the end of a phrase touches the next one each time. Only a record that has left the loop begins a new phrase
      if (dropped || (!plan.waits && this.gestures.lead.since > NEW_LEAD)) this.clock.alignPhrase(starts[k], Math.floor(since + 0.05), dropped);
      this.clock.phraseBeat = since;
      if (k + 1 < starts.length) this.phraseIn = starts[k + 1] - at;
    } else if (dropped) {
      this.clock.restartPhrase();
      this.clock.phraseBeat = 0;
    } else this.clock.phraseBeat = mod(this.clock.beat, 32);
  }

  private beats(): void {
    const b = this.clock.beat, whole = Math.floor(b), skipped = this.clock.takeSkipped();
    // beats that were skipped to line up with a phrase have not been played
    this.lastBeat += skipped;
    this.lastBar += skipped;
    if (!this.started) { this.lastBeat = b; this.started = true; return; }
    if (this.narrator.section !== 'silence') {
      if (whole > Math.floor(this.lastBeat)) this.emit('beat', 1);
      if (mod(whole, 4) === 0 && whole > this.lastBar) { this.lastBar = whole; this.emit('bar', 1); }
      if (mod(whole, 32) === 0 && whole > this.lastPhrase) { this.lastPhrase = whole; if (this.phraseIn > PHRASE_SOON) this.emit('phrase', 1); }
    }
    this.lastBeat = Math.max(b, this.lastBeat);
  }

  /** things the club's technicians would fire by themselves */
  private effects(): void {
    const s = this.state, n = this.narrator;
    const drop = this.events.find((e) => e.type === 'drop');
    if (drop) {
      if (drop.strength > 0.4) this.emit('co2', drop.strength);
      if (drop.strength > 0.55 && s.hype > 0.5 && s.time - this.lastConfetti > CONFETTI_PAUSE) { this.lastConfetti = s.time; this.emit('confetti', drop.strength); }
      else if (drop.strength > 0.8) this.emit('pyro', drop.strength);
      this.pendingCo2 = drop.strength > 0.65 ? 32 : Infinity;
    }
    if (n.section !== 'drop') this.pendingCo2 = Infinity;
    if (n.sectionBeats >= this.pendingCo2) { this.pendingCo2 = Infinity; this.emit('co2', 0.7); }
  }

  private manual(type: ShowEventType, strength: number): void {
    this.emit(type, strength);
    if (type === 'drop') { this.narrator.dropEnergy = Math.max(this.narrator.dropEnergy, strength); this.emit('co2', strength); }
  }

  private writeAudio(f: AudioFeatures, audioOk: boolean, plan: Plan | null): void {
    const s = this.state, c = this.clock;
    s.bpm = c.bpm; s.beat = c.beat; s.beatPhase = mod(c.beat, 1); s.barPhase = mod(c.beat, 4) / 4; s.phrasePhase = mod(c.beat, 32) / 32;
    s.beatConfidence = c.confidence; s.skipped = c.jumped; s.phraseBeat = c.phraseBeat;
    const locked = c.confidence > 0.5;
    if (audioOk) {
      s.level = f.level; s.bass = f.bass; s.mid = f.mid; s.high = f.high;
      // the predicted kick is exactly on time, the detected one is a little late: use whichever is higher
      const predicted = locked ? f.kickPresence * Math.exp(-s.beatPhase * 6.5) : 0;
      s.kick = clamp01(Math.max(f.kick * (locked ? 0.85 : 1), predicted));
      s.snare = f.snare; s.hat = f.hat;
      s.spectrum.set(f.spectrum);
      return;
    }
    // no audio feed: play the track's own analysis
    const k = plan ? clamp(Math.floor(plan.beat), 0, plan.structure.beats - 1) : -1;
    const bass = k >= 0 ? plan!.structure.bass[k] * (1 - this.gestures.bassCut) : 0;
    const level = k >= 0 ? plan!.structure.level[k] : 0;
    const p = s.beatPhase, beatInBar = Math.floor(mod(c.beat, 4));
    s.kick = bass > 0.5 ? Math.exp(-p * 6.5) : 0;
    s.snare = bass > 0.5 && beatInBar % 2 === 1 ? Math.exp(-p * 8) * 0.8 : 0;
    s.hat = level > 0.4 ? Math.exp(-mod(p + 0.5, 1) * 10) * 0.7 : 0;
    s.level = level * 0.8; s.bass = bass * (0.45 + 0.55 * s.kick); s.mid = level * 0.6; s.high = level * (0.35 + 0.3 * s.hat);
    for (let i = 0; i < 64; i++) {
      const x = i / 63;
      const env = x < 0.25 ? s.bass : x < 0.65 ? s.mid : s.high;
      s.spectrum[i] = clamp01(env * (0.7 + 0.3 * Math.sin(i * 1.7 + c.beat * (2 + (i % 5)))));
    }
  }

  private writeStory(dt: number): void {
    const s = this.state, n = this.narrator, g = this.gestures;
    // an evening that has not begun and a track that came to its end confuse nobody
    if (n.section === 'silence' && s.section !== 'silence') {
      this.brokeOff = s.section !== 'outro' && s.time - this.leftAt > 3;
      if (this.brokeOff) s.confusion = Math.max(s.confusion, 0.25);
    }
    s.section = n.section; s.sectionTime = n.sectionTime; s.buildup = n.buildup; s.dropIn = n.dropIn; s.dropWaits = n.dropWaits; s.dropEnergy = n.dropEnergy;
    s.blackout = Math.max(n.blackout, s.manual.blackout ? 1 : 0);
    s.filter = g.filter; s.bassCut = g.bassCut; s.scratch = g.scratch;

    // how is the night going?
    for (const e of this.events) {
      if (e.type === 'drop') s.hype += 0.05 + 0.12 * e.strength;
      else if (e.type === 'transitionEnd') s.hype += (e.strength - 0.4) * 0.12;
      else if (e.type === 'scratch' || e.type === 'bassReturn' || e.type === 'cut') s.hype += 0.02;
      else if (e.type === 'clash') s.hype -= 0.16;
      else if (e.type === 'fakeout') s.hype -= 0.03;
    }
    const drift = n.section === 'silence' ? -0.03 : (0.5 - s.hype) * 0.004;
    s.hype = clamp(s.hype + drift * dt, 0.05, 1);

    const died = this.brokeOff && n.section === 'silence' && n.sectionTime < 12 ? 0.6 : 0;
    s.confusion = Math.max(g.confusion, approach(s.confusion, died, dt, 0.8));

    const base = { silence: 0.02, intro: 0.32, groove: 0.5 + 0.18 * s.hype, breakdown: 0.3, buildup: 0.42 + 0.45 * n.buildup, drop: 0.8 + 0.2 * n.dropEnergy, outro: 0.36 }[n.section];
    const target = clamp01(base * (0.75 + 0.3 * s.level) - 0.14 * g.bassCut - 0.4 * g.confusion);
    s.energy = this.events.some((e) => e.type === 'drop') ? 1 : approach(s.energy, target, dt, target > s.energy ? 0.35 : 1.1);

    s.mixer.crossfader = this.mixer.crossfader; s.mixer.fxDepth = this.mixer.fxDepth; s.mixer.fxOn = this.mixer.fxOn ?? false; s.mixer.blend = g.lead.blend;
    const loop = g.audible[g.dominant] > 0.2 ? g.loopBeats(g.dominant, this.clock.bpm) : 0;
    // loops snap to the beat, and it takes a moment to notice that the record has jumped
    if (loop !== s.loop.beats) { s.loop.beats = loop; s.loop.start = loop > 0 ? Math.round(this.clock.beat / Math.min(1, loop)) * Math.min(1, loop) : 0; }
    for (const i of [0, 1] as const) {
      this.decks[i].write(s.decks[i], this.mixer.crossfader, i, dt, this.clock.beat);
      s.decks[i].looping = g.isLooping(i);
      s.decks[i].jogTouched = g.isScratching(i) || this.decks[i].hands.holding;
    }
  }
}

const NO_AUDIO: AudioFeatures = {
  time: 0, silent: true, loudnessDb: -90, level: 0, bass: 0, mid: 0, high: 0, kick: 0, snare: 0, hat: 0, spectrum: new Float32Array(64),
  bpm: 0, beat: 0, beatConfidence: 0, downbeatConfidence: 0, bassPresence: 0, kickPresence: 0, riser: 0, rollRate: 0, brightness: 0, scratch: 0, repeat: 0,
};
export type { AudioOnset };
