/**
 * Live & offline Web Audio CrowdAudio engine.
 * Implements src/core/crowd-audio-types.ts with zero work when muted, graceful recovery
 * from a suspended AudioContext, and safe output-device routing.
 */
import type { CrowdAudio } from '../core/crowd-audio-types';
import type { ShowEvent, ShowState } from '../core/types';
import { createClubRoomGraph, type ClubRoomGraph } from './room';
import { loadSampleBank, type BedId, type SampleBank } from './samples';
import { CrowdScheduler, type BedTargets, type ScheduledVoice } from './scheduler';

interface AudioContextWithSinkId extends AudioContext {
  setSinkId?: (sinkId: string) => Promise<void>;
}

interface BedChain {
  readonly source: AudioBufferSourceNode;
  readonly filter: BiquadFilterNode;
  readonly panner: StereoPannerNode;
  readonly gain: GainNode;
}

export interface CrowdAudioEngineOptions {
  /** Inject an existing BaseAudioContext (e.g. OfflineAudioContext for offline rendering/proof). */
  context?: BaseAudioContext;
  /** Custom fetch implementation (optional, useful in tests). */
  fetchImpl?: typeof fetch;
  /** Deterministic PRNG seed for reproducible scheduling. */
  seed?: number;
  /** Allow scheduling while context.state === 'suspended' (used only by OfflineAudioContext before startRendering). */
  allowOfflineScheduling?: boolean;
}

const BED_OFFSETS_SEC: Readonly<Record<BedId, number>> = {
  bed_calm: 0.0,
  bed_excited: 6.3,
  bed_confused: 3.7,
};

function isLiveAudioContext(ctx: BaseAudioContext): ctx is AudioContextWithSinkId {
  return typeof (ctx as AudioContext).resume === 'function' && typeof (ctx as AudioContext).close === 'function';
}

export class CrowdAudioEngine implements CrowdAudio {
  private readonly assetBase: string;
  private readonly options: CrowdAudioEngineOptions;
  private readonly scheduler: CrowdScheduler;

  private ctx: BaseAudioContext | null = null;
  private ownsContext = false;
  private graph: ClubRoomGraph | null = null;
  private bank: SampleBank | null = null;
  private beds: Partial<Record<BedId, BedChain>> = {};
  private readonly liveSources = new Set<AudioBufferSourceNode>();

  private started = false;
  private starting: Promise<void> | null = null;
  private disposed = false;
  private muted = false;
  private volume = 0.85;
  private pendingDeviceId: string | null = null;
  private lastResumeAttemptMs = -Infinity;
  /** Optional clock override used when driving an OfflineAudioContext frame-by-frame before startRendering(). */
  private offlineNowSec: number | null = null;

  constructor(assetBase: string, options: CrowdAudioEngineOptions = {}) {
    this.assetBase = assetBase;
    this.options = options;
    this.scheduler = new CrowdScheduler(options.seed);
  }

  /** Set the explicit timeline cursor when driving an OfflineAudioContext ahead of startRendering(). */
  setOfflineTime(sec: number | null): void {
    this.offlineNowSec = sec;
  }

  async start(): Promise<void> {
    if (this.disposed) return;
    if (this.started) return;
    if (this.starting) return this.starting;

    this.starting = this.initInternal();
    try {
      await this.starting;
    } finally {
      this.starting = null;
    }
  }

  private async initInternal(): Promise<void> {
    const AudioCtxCtor =
      typeof window !== 'undefined'
        ? (window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext)
        : undefined;

    if (this.options.context) {
      this.ctx = this.options.context;
      this.ownsContext = false;
    } else if (AudioCtxCtor) {
      this.ctx = new AudioCtxCtor({ sampleRate: 48000, latencyHint: 'interactive' });
      this.ownsContext = true;
    } else {
      return;
    }

    if (this.disposed) {
      this.cleanupContext();
      return;
    }

    if (isLiveAudioContext(this.ctx)) {
      if (this.pendingDeviceId !== null) {
        await this.applyOutputDevice(this.pendingDeviceId);
      }
      if (!this.muted && this.ctx.state === 'suspended') {
        await this.ctx.resume().catch(() => {});
      }
    }

    const graph = createClubRoomGraph(this.ctx);
    this.graph = graph;
    const now = this.getNow();
    graph.masterGain.gain.setValueAtTime(this.volume, now);
    graph.muteGain.gain.setValueAtTime(this.muted ? 0 : 1, now);

    const bank = await loadSampleBank(this.ctx, this.assetBase, this.options.fetchImpl);
    if (this.disposed) {
      graph.dispose();
      this.graph = null;
      this.cleanupContext();
      return;
    }
    this.bank = bank;
    this.startBedLoops();
    this.started = true;

    if (this.muted && isLiveAudioContext(this.ctx) && this.ctx.state === 'running') {
      this.ctx.suspend().catch(() => {});
    }
  }

  private startBedLoops(): void {
    if (!this.ctx || !this.graph || !this.bank) return;
    const ctx = this.ctx;
    const now = this.getNow();

    for (const id of ['bed_calm', 'bed_excited', 'bed_confused'] as const) {
      const buf = this.bank.get(id);
      if (!buf) continue;
      const source = ctx.createBufferSource();
      source.buffer = buf;
      source.loop = true;

      const filter = ctx.createBiquadFilter();
      filter.type = 'lowpass';
      filter.frequency.setValueAtTime(id === 'bed_excited' ? 8500 : 7000, now);
      filter.Q.setValueAtTime(0.65, now);

      const panner = ctx.createStereoPanner();
      panner.pan.setValueAtTime(0, now);

      const gain = ctx.createGain();
      gain.gain.setValueAtTime(0.0001, now);

      source.connect(filter);
      filter.connect(panner);
      panner.connect(gain);
      gain.connect(this.graph.bedBus);

      const offset = BED_OFFSETS_SEC[id] % Math.max(0.1, buf.duration);
      source.start(now, offset);

      this.beds[id] = { source, filter, panner, gain };
    }
  }

  private getNow(): number {
    if (this.offlineNowSec !== null) return this.offlineNowSec;
    return this.ctx ? this.ctx.currentTime : 0;
  }

  private isContextSchedulable(): boolean {
    if (!this.ctx || !this.graph || !this.bank || !this.started) return false;
    if (this.ctx.state === 'running') return true;
    if (this.options.allowOfflineScheduling && this.ctx.state === 'suspended') return true;
    // Live suspended AudioContext: gently nudge resume at most once per second, skip scheduling until running
    if (isLiveAudioContext(this.ctx) && this.ctx.state === 'suspended') {
      const perfNow = typeof performance !== 'undefined' ? performance.now() : Date.now();
      if (perfNow - this.lastResumeAttemptMs > 1000) {
        this.lastResumeAttemptMs = perfNow;
        this.ctx.resume().catch(() => {});
      }
    }
    return false;
  }

  update(show: ShowState): void {
    // Hard zero-work guarantee when muted or disposed
    if (this.muted || this.disposed) return;
    if (!this.isContextSchedulable()) return;

    try {
      const now = this.getNow();
      const { voices, bed } = this.scheduler.update(show, now);
      this.applyBedTargets(bed, now);
      for (let i = 0; i < voices.length; i++) {
        this.dispatchVoice(voices[i], now);
      }
    } catch {
      // Never throw into the main render frame loop
    }
  }

  onEvent(event: ShowEvent, show: ShowState): void {
    if (this.muted || this.disposed) return;
    if (!this.isContextSchedulable()) return;

    try {
      const now = this.getNow();
      const voices = this.scheduler.handleEvent(event, show, now);
      for (let i = 0; i < voices.length; i++) {
        this.dispatchVoice(voices[i], now);
      }
    } catch {
      // Never throw into the main render frame loop
    }
  }

  private applyBedTargets(bed: BedTargets, now: number): void {
    if (!this.graph) return;
    const tauSlow = 0.28;
    const tauDuck = bed.bedDuck < 0.3 ? 0.035 : 0.14;

    this.graph.bedDuckGain.gain.setTargetAtTime(bed.bedDuck, now, tauDuck);
    this.graph.oneshotDuckGain.gain.setTargetAtTime(bed.oneshotDuck, now, 0.12);
    this.applyBedChain(this.beds.bed_calm, bed.calmGain, bed.calmPan, bed.calmFilterHz, bed.calmRate, now, tauSlow);
    this.applyBedChain(this.beds.bed_excited, bed.excitedGain, bed.excitedPan, bed.excitedFilterHz, bed.excitedRate, now, tauSlow);
    this.applyBedChain(this.beds.bed_confused, bed.confusedGain, 0, 5800, 1.0, now, tauSlow);
  }

  private applyBedChain(
    chain: BedChain | undefined,
    gainVal: number,
    panVal: number,
    filterHz: number,
    rate: number,
    now: number,
    tau: number,
  ): void {
    if (!chain) return;
    chain.gain.gain.setTargetAtTime(gainVal, now, tau);
    chain.panner.pan.setTargetAtTime(panVal, now, 0.35);
    chain.filter.frequency.setTargetAtTime(filterHz, now, 0.35);
    chain.source.playbackRate.setTargetAtTime(rate, now, 0.5);
  }

  private dispatchVoice(voice: ScheduledVoice, now: number): void {
    if (!this.ctx || !this.graph || !this.bank) return;
    const buffer = this.bank.get(voice.sampleId);
    if (!buffer) return;

    const ctx = this.ctx;
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.playbackRate.setValueAtTime(voice.playbackRate, Math.max(now, voice.startTime));

    const gain = ctx.createGain();
    gain.gain.setValueAtTime(voice.gain, Math.max(now, voice.startTime));

    const panner = ctx.createStereoPanner();
    panner.pan.setValueAtTime(voice.pan, Math.max(now, voice.startTime));

    source.connect(gain);
    gain.connect(panner);
    panner.connect(this.graph.layers[voice.layer]);

    this.liveSources.add(source);
    source.onended = () => {
      this.liveSources.delete(source);
      try {
        source.disconnect();
        gain.disconnect();
        panner.disconnect();
      } catch {
        // Already disconnected
      }
    };

    source.start(Math.max(now, voice.startTime));
  }

  setVolume(volume: number): void {
    const v = Number.isFinite(volume) ? Math.min(1, Math.max(0, volume)) : 0;
    this.volume = v;
    if (this.graph && this.ctx && !this.disposed) {
      const now = this.getNow();
      this.graph.masterGain.gain.setTargetAtTime(v, now, 0.025);
    }
  }

  setMuted(muted: boolean): void {
    const next = Boolean(muted);
    if (this.muted === next) return;
    this.muted = next;
    if (!this.ctx || !this.graph || this.disposed) return;

    const now = this.getNow();
    if (next) {
      this.graph.muteGain.gain.setTargetAtTime(0, now, 0.015);
      // Suspend live AudioContext so the audio thread performs zero DSP while muted
      if (isLiveAudioContext(this.ctx) && this.ctx.state === 'running') {
        this.ctx.suspend().catch(() => {});
      }
    } else {
      this.graph.muteGain.gain.setValueAtTime(0, now);
      this.graph.muteGain.gain.setTargetAtTime(1, now, 0.02);
      if (isLiveAudioContext(this.ctx) && this.ctx.state === 'suspended') {
        this.ctx.resume().catch(() => {});
      }
    }
  }

  async setOutputDevice(deviceId: string): Promise<void> {
    this.pendingDeviceId = deviceId;
    if (!this.ctx || this.disposed) return;
    await this.applyOutputDevice(deviceId);
  }

  private async applyOutputDevice(deviceId: string): Promise<void> {
    if (!this.ctx || !isLiveAudioContext(this.ctx)) return;
    if (typeof this.ctx.setSinkId !== 'function') return;
    try {
      await this.ctx.setSinkId(deviceId);
    } catch {
      // Unsupported device or permission denied — fall back cleanly to default output
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.started = false;

    for (const id of ['bed_calm', 'bed_excited', 'bed_confused'] as const) {
      const chain = this.beds[id];
      if (!chain) continue;
      try {
        chain.source.stop();
        chain.source.disconnect();
        chain.filter.disconnect();
        chain.panner.disconnect();
        chain.gain.disconnect();
      } catch {
        // Ignore stop/disconnect errors during teardown
      }
    }
    this.beds = {};

    for (const src of this.liveSources) {
      try {
        src.stop();
        src.disconnect();
      } catch {
        // Ignore already-stopped sources
      }
    }
    this.liveSources.clear();

    if (this.graph) {
      this.graph.dispose();
      this.graph = null;
    }

    this.bank?.clear();
    this.bank = null;
    this.scheduler.reset();
    this.cleanupContext();
  }

  private cleanupContext(): void {
    if (this.ctx && this.ownsContext && isLiveAudioContext(this.ctx)) {
      this.ctx.close().catch(() => {});
    }
    this.ctx = null;
    this.ownsContext = false;
  }
}
