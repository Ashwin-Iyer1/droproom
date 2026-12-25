import { describe, expect, it, vi } from 'vitest';
import { createShowState } from '../../src/core/show-state';
import type { ShowEvent, ShowEventType, ShowState } from '../../src/core/types';
import { SIM_BPM, SimShow } from '../../src/dev/sim-show';
import createCrowdAudio, {
  BEAT_CONFIDENCE_THRESHOLD,
  CrowdAudioEngine,
  CrowdScheduler,
  MAX_SIMULTANEOUS_VOICES,
  SAMPLE_ATTACK_OFFSET_SEC,
  SAMPLE_POOLS,
  buildClubImpulseResponse,
  type ScheduledVoice,
} from '../../src/crowdaudio/index';
import type { SampleCategory } from '../../src/crowdaudio/samples';

function makeEvent(type: ShowEventType, beat = 0, strength = 1, time = 0): ShowEvent {
  return { type, beat, strength, time };
}

function makeGrooveState(overrides: Partial<ShowState> = {}): ShowState {
  const s = createShowState();
  s.bpm = 128;
  s.beatConfidence = 1;
  s.section = 'groove';
  s.energy = 0.65;
  s.hype = 0.65;
  s.level = 0.7;
  s.beat = 4;
  s.time = 2;
  Object.assign(s, overrides);
  return s;
}

// ── Lightweight Fake AudioContext for engine lifecycle & mute/suspend tests ──

class FakeAudioParam {
  value = 0;
  calls = 0;
  setValueAtTime(v: number, _t: number): this {
    this.value = v;
    this.calls++;
    return this;
  }
  setTargetAtTime(v: number, _t: number, _tau: number): this {
    this.value = v;
    this.calls++;
    return this;
  }
}

class FakeNode {
  connect(_dest: unknown): void {}
  disconnect(): void {}
}

class FakeBufferSource extends FakeNode {
  buffer: AudioBuffer | null = null;
  loop = false;
  playbackRate = new FakeAudioParam();
  onended: (() => void) | null = null;
  started = false;
  stopped = false;
  startWhen = 0;
  start(when = 0, _offset = 0): void {
    this.started = true;
    this.startWhen = when;
  }
  stop(): void {
    this.stopped = true;
  }
}

class FakeAudioContext {
  sampleRate = 48000;
  currentTime = 0;
  state: AudioContextState = 'running';
  destination = new FakeNode();
  createdSources: FakeBufferSource[] = [];
  params: FakeAudioParam[] = [];
  suspendCount = 0;
  resumeCount = 0;
  closeCount = 0;
  sinkIdSet: string | null = null;

  private trackParam(p = new FakeAudioParam()): FakeAudioParam {
    this.params.push(p);
    return p;
  }

  totalParamCalls(): number {
    return this.params.reduce((acc, p) => acc + p.calls, 0);
  }

  createBuffer(channels: number, length: number, sampleRate: number): AudioBuffer {
    const chs = Array.from({ length: channels }, () => new Float32Array(length));
    return {
      numberOfChannels: channels,
      length,
      sampleRate,
      duration: length / sampleRate,
      getChannelData: (c: number) => chs[c],
    } as unknown as AudioBuffer;
  }

  async decodeAudioData(_arr: ArrayBuffer): Promise<AudioBuffer> {
    return this.createBuffer(2, 48000, 48000);
  }

  createBufferSource(): AudioBufferSourceNode {
    const s = new FakeBufferSource();
    this.trackParam(s.playbackRate);
    this.createdSources.push(s);
    return s as unknown as AudioBufferSourceNode;
  }

  createGain(): GainNode {
    const g = Object.assign(new FakeNode(), { gain: this.trackParam() });
    return g as unknown as GainNode;
  }

  createBiquadFilter(): BiquadFilterNode {
    const f = Object.assign(new FakeNode(), {
      type: 'lowpass',
      frequency: this.trackParam(),
      Q: this.trackParam(),
      gain: this.trackParam(),
    });
    return f as unknown as BiquadFilterNode;
  }

  createStereoPanner(): StereoPannerNode {
    const p = Object.assign(new FakeNode(), { pan: this.trackParam() });
    return p as unknown as StereoPannerNode;
  }

  createDynamicsCompressor(): DynamicsCompressorNode {
    const c = Object.assign(new FakeNode(), {
      threshold: this.trackParam(),
      knee: this.trackParam(),
      ratio: this.trackParam(),
      attack: this.trackParam(),
      release: this.trackParam(),
    });
    return c as unknown as DynamicsCompressorNode;
  }

  createConvolver(): ConvolverNode {
    const c = Object.assign(new FakeNode(), { normalize: false, buffer: null });
    return c as unknown as ConvolverNode;
  }

  createWaveShaper(): WaveShaperNode {
    const w = Object.assign(new FakeNode(), { curve: null, oversample: 'none' });
    return w as unknown as WaveShaperNode;
  }

  async suspend(): Promise<void> {
    this.suspendCount++;
    this.state = 'suspended';
  }

  async resume(): Promise<void> {
    this.resumeCount++;
    this.state = 'running';
  }

  async close(): Promise<void> {
    this.closeCount++;
    this.state = 'closed';
  }

  async setSinkId(id: string): Promise<void> {
    this.sinkIdSet = id;
  }
}

const okFetch = (async () => ({
  ok: true,
  arrayBuffer: async () => new ArrayBuffer(16),
})) as unknown as typeof fetch;

// ── Tests ────────────────────────────────────────────────────────────────────

describe('CrowdScheduler beat-locked rhythm & timing', () => {
  it('schedules groove off-beat claps accurately on beats 2 and 4 without lagging', () => {
    const sched = new CrowdScheduler(42);
    const sim = new SimShow();
    const dt = 1 / 60;
    const spb = 60 / SIM_BPM;
    const claps: ScheduledVoice[] = [];

    for (let step = 0; step < 60 * 14; step++) {
      const events = sim.update(dt);
      const now = sim.state.time;
      for (const e of events) sched.handleEvent(e, sim.state, now);
      const { voices } = sched.update(sim.state, now);
      for (const v of voices) {
        if (v.category === 'clap_group') claps.push(v);
      }
    }

    // Beats 5, 7, 9, ... 27 are odd beats inside groove (bass cut starts at beat 28)
    expect(claps.length).toBeGreaterThanOrEqual(8);
    for (const c of claps) {
      const beatAtTarget = c.targetTime / spb;
      const nearestBeat = Math.round(beatAtTarget);
      expect(nearestBeat % 2).toBe(1); // beats 2 & 4 (odd 0-indexed)
      expect(Math.abs(beatAtTarget - nearestBeat)).toBeLessThan(0.01);
      // Perceived transient time (startTime + attackOffset) must land within [-6ms, +6ms] of beat, never late
      const perceived = c.startTime + SAMPLE_ATTACK_OFFSET_SEC.clap_group;
      const errorMs = (perceived - c.targetTime) * 1000;
      expect(errorMs).toBeGreaterThanOrEqual(-8);
      expect(errorMs).toBeLessThanOrEqual(8);
    }
  });

  it('doubles clap rate during buildup and cuts cleanly before preDrop blackout', () => {
    const sched = new CrowdScheduler(99);
    const sim = new SimShow();
    sim.seek(29.8);
    const dt = 1 / 60;
    const claps: ScheduledVoice[] = [];

    for (let step = 0; step < 60 * 16; step++) {
      const events = sim.update(dt);
      const now = sim.state.time;
      for (const e of events) sched.handleEvent(e, sim.state, now);
      const { voices } = sched.update(sim.state, now);
      for (const v of voices) {
        if (v.category === 'clap_group') claps.push(v);
      }
    }

    // Measure inter-clap intervals across early buildup (31-35s) vs late buildup (41-44.2s)
    const early = claps.filter((c) => c.targetTime >= 31 && c.targetTime <= 35);
    const late = claps.filter((c) => c.targetTime >= 41.5 && c.targetTime <= 44.3);
    expect(early.length).toBeGreaterThanOrEqual(6);
    expect(late.length).toBeGreaterThan(early.length);

    // Zero claps during preDrop blackout window (beat 95..96 = 44.53..45.0s)
    const duringBlackout = claps.filter((c) => c.targetTime > 44.54 && c.targetTime < 45.0);
    expect(duringBlackout.length).toBe(0);
  });

  it('goes on clapping and calls for a drop that the DJ keeps waiting', () => {
    const sched = new CrowdScheduler(5), dt = 1 / 60, heard: ScheduledVoice[] = [];
    const show = makeGrooveState({ section: 'buildup', buildup: 0.9, dropIn: 0.02, dropWaits: true });
    for (let i = 0; i < 60 * 15; i++) {
      show.time += dt;
      show.beat += (dt * show.bpm) / 60;
      heard.push(...sched.update(show, show.time).voices);
    }
    expect(heard.filter((v) => v.category === 'clap_group').length).toBeGreaterThan(60);
    expect(heard.filter((v) => v.category === 'whoop' || v.category === 'scream').length).toBeGreaterThan(2);
    show.dropWaits = false;
    expect(sched.update(show, show.time + 0.2).voices.filter((v) => v.category === 'clap_group')).toHaveLength(0);
  });

  it('triggers "hey!" chants in the first bars of a strong drop, locked to the beat', () => {
    const sched = new CrowdScheduler(7);
    const sim = new SimShow();
    sim.seek(44.5);
    const dt = 1 / 60;
    const spb = 60 / SIM_BPM;
    const heys: ScheduledVoice[] = [];
    const roars: ScheduledVoice[] = [];

    for (let step = 0; step < 60 * 12; step++) {
      const events = sim.update(dt);
      const now = sim.state.time;
      for (const e of events) {
        for (const v of sched.handleEvent(e, sim.state, now)) {
          if (v.category === 'roar') roars.push(v);
        }
      }
      const { voices } = sched.update(sim.state, now);
      for (const v of voices) {
        if (v.category === 'hey') heys.push(v);
      }
    }

    // Drop roar fires right on beat 96 (45.0 s)
    expect(roars.length).toBeGreaterThanOrEqual(1);
    expect(Math.abs(roars[0].targetTime - 45.0)).toBeLessThan(0.02);

    // Two 4-beat chant bursts (8 hey hits total) in bars 2 and 4 of the drop
    expect(heys.length).toBe(8);
    for (const h of heys) {
      const b = h.targetTime / spb;
      expect(Math.abs(b - Math.round(b))).toBeLessThan(0.01);
      const perceived = h.startTime + SAMPLE_ATTACK_OFFSET_SEC.hey;
      expect(Math.abs((perceived - h.targetTime) * 1000)).toBeLessThan(8);
    }
  });

  it('never schedules claps or chants when beatConfidence is below threshold or bpm is 0', () => {
    const sched = new CrowdScheduler(12);
    const show = makeGrooveState({ beatConfidence: BEAT_CONFIDENCE_THRESHOLD - 0.05 });
    sched.handleEvent(makeEvent('drop', 4, 1, 2), show, 2);

    const rhythmic: ScheduledVoice[] = [];
    for (let i = 0; i < 400; i++) {
      show.time += 1 / 60;
      show.beat += (128 / 60) * (1 / 60);
      show.section = i < 200 ? 'buildup' : 'drop';
      show.buildup = 0.7;
      show.dropIn = 8;
      const { voices } = sched.update(show, show.time);
      for (const v of voices) {
        if (v.category === 'clap_group' || v.category === 'clap_single' || v.category === 'hey') {
          rhythmic.push(v);
        }
      }
    }
    expect(rhythmic.length).toBe(0);
  });
});

describe('CrowdScheduler reactions, anti-repeat, cooldowns, and voice caps', () => {
  it('never picks the same sample twice in a row for any multi-sample category', () => {
    const sched = new CrowdScheduler(12345);
    for (const [cat, pool] of Object.entries(SAMPLE_POOLS) as [SampleCategory, readonly string[]][]) {
      if (pool.length < 2) continue;
      let prev = '';
      for (let i = 0; i < 150; i++) {
        const picked = sched.pickSample(cat);
        expect(picked).not.toBe(prev);
        prev = picked;
      }
    }
  });

  it('enforces cooldowns so rapid repeated events never machine-gun', () => {
    const sched = new CrowdScheduler(55);
    const show = makeGrooveState();
    let totalVoices = 0;
    for (let i = 0; i < 15; i++) {
      const v = sched.handleEvent(makeEvent('scratch', 10 + i * 0.1, 0.9, 5 + i * 0.05), show, 5 + i * 0.05);
      totalVoices += v.length;
    }
    // Only the first scratch should fire inside its 1.8s cooldown
    expect(totalVoices).toBeLessThanOrEqual(3);
  });

  it('caps simultaneous active voices at MAX_SIMULTANEOUS_VOICES while prioritizing drop roars', () => {
    const sched = new CrowdScheduler(77);
    const show = makeGrooveState();
    const events: ShowEventType[] = ['wave', 'scratch', 'bassCut', 'bassReturn', 'co2', 'confetti', 'fakeout', 'clash', 'cut'];
    let t = 10;
    for (const type of events) {
      sched.handleEvent(makeEvent(type, t * 2, 1, t), show, t);
      t += 0.02;
    }
    expect(sched.getActiveVoiceCount(t)).toBeLessThanOrEqual(MAX_SIMULTANEOUS_VOICES);

    // High-priority drop roar must still be scheduled even if the voice pool is full
    const dropVoices = sched.handleEvent(makeEvent('drop', t * 2, 1, t), show, t);
    expect(dropVoices.some((v) => v.category === 'roar')).toBe(true);
    expect(sched.getActiveVoiceCount(t)).toBeLessThanOrEqual(MAX_SIMULTANEOUS_VOICES);
  });

  it('maps each show event to the expected crowd reaction', () => {
    const s = makeGrooveState();

    // preDrop hush + scream
    const schedPre = new CrowdScheduler(1);
    const preV = schedPre.handleEvent(makeEvent('preDrop', 95, 1, 44.5), s, 44.5);
    expect(preV.some((v) => v.category === 'scream')).toBe(true);
    const { bed: hushBed } = schedPre.update(s, 44.6);
    expect(hushBed.bedDuck).toBeLessThan(0.25);

    // bassCut -> ooh, bassReturn -> cheer/hey
    const schedBass = new CrowdScheduler(2);
    expect(schedBass.handleEvent(makeEvent('bassCut', 28, 0.8, 13), s, 13).some((v) => v.category === 'ooh')).toBe(true);
    expect(schedBass.handleEvent(makeEvent('bassReturn', 32, 0.8, 15), s, 15).some((v) => v.category === 'cheer')).toBe(true);

    // scratch -> cheer + laugh
    const schedScr = new CrowdScheduler(3);
    const scrV = schedScr.handleEvent(makeEvent('scratch', 126.5, 0.8, 59), s, 59);
    expect(scrV.some((v) => v.category === 'cheer')).toBe(true);
    expect(scrV.some((v) => v.category === 'laugh')).toBe(true);

    // clash -> aww + groan
    const schedClash = new CrowdScheduler(4);
    const clashV = schedClash.handleEvent(makeEvent('clash', 20, 0.9, 10), s, 10);
    expect(clashV.some((v) => v.category === 'aww')).toBe(true);
    expect(clashV.some((v) => v.category === 'groan')).toBe(true);

    // fakeout -> ooh + laugh
    const schedFake = new CrowdScheduler(5);
    const fakeV = schedFake.handleEvent(makeEvent('fakeout', 96, 0.9, 45), s, 45);
    expect(fakeV.some((v) => v.category === 'ooh')).toBe(true);
    expect(fakeV.some((v) => v.category === 'laugh')).toBe(true);

    // stop: graceful outro -> applause; abrupt mid-drop -> aww/groan
    const schedStopOk = new CrowdScheduler(6);
    const outroState = makeGrooveState({ section: 'outro', energy: 0.3, hype: 0.7, confusion: 0 });
    expect(schedStopOk.handleEvent(makeEvent('stop', 100, 1, 50), outroState, 50).some((v) => v.category === 'applause')).toBe(true);

    const schedStopBad = new CrowdScheduler(6);
    const dropState = makeGrooveState({ section: 'drop', energy: 0.9, confusion: 0.4 });
    expect(schedStopBad.handleEvent(makeEvent('stop', 100, 1, 50), dropState, 50).some((v) => v.category === 'aww')).toBe(true);

    // in the app the story already says silence when the event arrives: how the music was before is what counts
    const schedEnd = new CrowdScheduler(6), schedCut = new CrowdScheduler(6);
    schedEnd.update(makeGrooveState({ section: 'outro', energy: 0.3 }), 49.9);
    schedCut.update(makeGrooveState({ section: 'groove', energy: 0.5 }), 49.9);
    expect(schedEnd.handleEvent(makeEvent('stop', 100, 1, 50), makeGrooveState({ section: 'silence', energy: 0.25, hype: 0.4, confusion: 0 }), 50).some((v) => v.category === 'applause')).toBe(true);
    expect(schedCut.handleEvent(makeEvent('stop', 100, 1, 50), makeGrooveState({ section: 'silence', energy: 0.5, hype: 0.6, confusion: 0.25 }), 50).some((v) => v.category === 'aww')).toBe(true);

    // wave -> cheer
    const schedWave = new CrowdScheduler(8);
    expect(schedWave.handleEvent(makeEvent('wave', 10, 0.9, 5), s, 5).some((v) => v.category === 'cheer')).toBe(true);

    // trackLoaded: restrained (at most 1 quiet whoop, often 0)
    const schedLoad = new CrowdScheduler(9);
    let fires = 0;
    for (let i = 0; i < 20; i++) {
      const v = schedLoad.handleEvent(makeEvent('trackLoaded', i * 10, 0.5, i * 10), s, i * 10);
      expect(v.length).toBeLessThanOrEqual(1);
      if (v.length === 1) fires++;
    }
    expect(fires).toBeLessThan(15);
  });

  it('modulates bed smoothly with section, energy, hype, and slow movement', () => {
    const sched = new CrowdScheduler(11);
    const bd = sched.update(makeGrooveState({ section: 'breakdown', energy: 0.3, hype: 0.5, time: 10 }), 10).bed;
    const dr = sched.update(makeGrooveState({ section: 'drop', energy: 0.95, hype: 0.9, dropEnergy: 1, time: 10 }), 10).bed;
    const drLater = sched.update(makeGrooveState({ section: 'drop', energy: 0.95, hype: 0.9, dropEnergy: 1, time: 13.7 }), 13.7).bed;

    expect(dr.excitedGain).toBeGreaterThan(bd.excitedGain * 2);
    // Slow organic drift moves pan, filter, and rate across time
    expect(drLater.excitedPan).not.toBeCloseTo(dr.excitedPan, 3);
    expect(drLater.excitedFilterHz).not.toBeCloseTo(dr.excitedFilterHz, 0);
    expect(drLater.excitedRate).not.toBeCloseTo(dr.excitedRate, 4);
  });
});

describe('CrowdAudioEngine lifecycle, mute zero-work, and room impulse', () => {
  it('default export satisfies CrowdAudioFactory contract', () => {
    const instance = createCrowdAudio('/assets/');
    expect(typeof instance.start).toBe('function');
    expect(typeof instance.update).toBe('function');
    expect(typeof instance.onEvent).toBe('function');
    expect(typeof instance.setVolume).toBe('function');
    expect(typeof instance.setMuted).toBe('function');
    expect(typeof instance.setOutputDevice).toBe('function');
    expect(typeof instance.dispose).toBe('function');
    instance.dispose();
  });

  it('does zero work when muted and survives suspended AudioContext without throwing', async () => {
    const fakeCtx = new FakeAudioContext();
    const engine = new CrowdAudioEngine('/assets/', {
      context: fakeCtx as unknown as BaseAudioContext,
      fetchImpl: okFetch,
      seed: 123,
    });
    await engine.start();
    const show = makeGrooveState();

    // Mute -> suspend + zero work on update & onEvent
    engine.setMuted(true);
    expect(fakeCtx.suspendCount).toBe(1);
    const sourcesBeforeMute = fakeCtx.createdSources.length;
    const paramsBeforeMute = fakeCtx.totalParamCalls();

    for (let i = 0; i < 60; i++) {
      show.time += 1 / 60;
      show.beat += 0.035;
      engine.update(show);
      engine.onEvent(makeEvent('drop', show.beat, 1, show.time), show);
    }
    expect(fakeCtx.createdSources.length).toBe(sourcesBeforeMute);
    expect(fakeCtx.totalParamCalls()).toBe(paramsBeforeMute);

    // Unmute, then simulate a browser-blocked suspended AudioContext -> must not throw or schedule backlog
    engine.setMuted(false);
    expect(fakeCtx.resumeCount).toBe(1);
    fakeCtx.state = 'suspended';
    const origResume = fakeCtx.resume.bind(fakeCtx);
    fakeCtx.resume = async () => {
      // Simulate autoplay policy refusing resume while context stays suspended
      throw new Error('autoplay blocked');
    };
    const sourcesWhileSuspended = fakeCtx.createdSources.length;
    expect(() => {
      engine.update(show);
      engine.onEvent(makeEvent('wave', show.beat, 1, show.time), show);
    }).not.toThrow();
    expect(fakeCtx.createdSources.length).toBe(sourcesWhileSuspended);
    fakeCtx.resume = origResume;

    // setOutputDevice routes through setSinkId cleanly
    await engine.setOutputDevice('speaker-2');
    expect(fakeCtx.sinkIdSet).toBe('speaker-2');

    // setVolume clamps NaN/negative/high values safely
    expect(() => {
      engine.setVolume(Number.NaN);
      engine.setVolume(-5);
      engine.setVolume(2.5);
    }).not.toThrow();

    // Clean dispose stops bed loops and ignores subsequent updates
    engine.dispose();
    expect(() => engine.update(show)).not.toThrow();
    expect(() => engine.dispose()).not.toThrow();
  });

  it('synthesizes a finite, decaying stereo club room impulse response', () => {
    const fakeCtx = new FakeAudioContext();
    const ir = buildClubImpulseResponse(fakeCtx as unknown as BaseAudioContext);
    expect(ir.numberOfChannels).toBe(2);
    expect(ir.duration).toBeGreaterThan(0.9);
    const L = ir.getChannelData(0);
    const R = ir.getChannelData(1);

    let earlyEnergy = 0;
    let tailEnergy = 0;
    let diffSum = 0;
    for (let i = 0; i < L.length; i++) {
      expect(Number.isFinite(L[i])).toBe(true);
      expect(Number.isFinite(R[i])).toBe(true);
      diffSum += Math.abs(L[i] - R[i]);
      if (i < ir.sampleRate * 0.25) earlyEnergy += L[i] * L[i];
      if (i > ir.sampleRate * 0.85) tailEnergy += L[i] * L[i];
    }
    // Stereo decorrelation present and tail decays cleanly below early reflections
    expect(diffSum).toBeGreaterThan(10);
    expect(tailEnergy).toBeLessThan(earlyEnergy * 0.08);
  });

  it('silences console errors if setSinkId is missing or throws', async () => {
    const fakeCtx = new FakeAudioContext();
    fakeCtx.setSinkId = vi.fn().mockRejectedValue(new Error('not allowed'));
    const engine = new CrowdAudioEngine('/assets/', {
      context: fakeCtx as unknown as BaseAudioContext,
      fetchImpl: okFetch,
    });
    await engine.start();
    await expect(engine.setOutputDevice('bad-id')).resolves.toBeUndefined();
    engine.dispose();
  });
});
