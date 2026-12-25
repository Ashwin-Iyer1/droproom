/**
 * SYSTEM SOUND: everything this computer plays, for places without the input helper (which hears rekordbox alone).
 * The desktop app may listen after the one question macOS asks. A browser lets the user pick what to share.
 */
import workletUrl from './deck-worklet.js?url';

export type SoundState = 'off' | 'asking' | 'ok' | 'denied' | 'unsupported';

export class SystemSound {
  state: SoundState = 'off';
  /** loudest sample of the last second, 0..1 */
  peak = 0;
  private stream: MediaStream | null = null;
  private context: AudioContext | null = null;
  /** app seconds = context seconds + offset. The block that needed the least time to get here tells it best */
  private offset = Infinity;
  /** counts the starts and stops: an answer that comes after the DJ has left is not wanted any more */
  private turn = 0;

  constructor(private readonly onAudio: (pcm: Float32Array, sampleRate: number, capturedAt: number) => void) {}

  /** false in frames and browsers that do not allow it */
  static get possible(): boolean {
    const policy = (document as { featurePolicy?: { allowsFeature(name: string): boolean } }).featurePolicy;
    return typeof navigator.mediaDevices?.getDisplayMedia === 'function' && (policy?.allowsFeature('display-capture') ?? true);
  }

  /** call it directly from a click */
  async start(): Promise<void> {
    if (this.state === 'asking' || this.state === 'ok') return;
    if (!SystemSound.possible) { this.state = 'unsupported'; return; }
    this.state = 'asking';
    const turn = ++this.turn;
    // the crowd of this app must not hear itself, and music is not a phone call
    const audio = { restrictOwnAudio: true, suppressLocalAudioPlayback: false, echoCancellation: false, noiseSuppression: false, autoGainControl: false };
    const wish = { video: true, audio, systemAudio: 'include', surfaceSwitching: 'exclude', selfBrowserSurface: 'exclude' } as DisplayMediaStreamOptions;
    try {
      const stream = await navigator.mediaDevices.getDisplayMedia(wish);
      if (turn !== this.turn) { stream.getTracks().forEach((t) => t.stop()); return; }
      // a picture comes with every such stream, but only the sound is of interest
      stream.getVideoTracks().forEach((t) => { t.stop(); stream.removeTrack(t); });
      const [track] = stream.getAudioTracks();
      if (!track || track.readyState === 'ended') { stream.getTracks().forEach((t) => t.stop()); this.state = 'denied'; return; }
      track.onended = () => { if (this.stream === stream) { this.stop(); this.state = 'denied'; } };
      this.stream = stream;
      await this.listen(stream);
      if (this.stream === stream) this.state = 'ok';
    } catch (error) {
      if (turn !== this.turn) return;
      console.warn('[sound]', error);
      this.stop();
      this.state = 'denied';
    }
  }

  private async listen(stream: MediaStream): Promise<void> {
    const context = new AudioContext({ latencyHint: 'interactive', sampleRate: 48000 });
    this.context = context;
    await context.audioWorklet.addModule(workletUrl);
    const tap = new AudioWorkletNode(context, 'tap', { numberOfOutputs: 1, outputChannelCount: [2] });
    this.offset = Infinity;
    tap.port.onmessage = (e: MessageEvent<{ pcm: Float32Array; time: number }>) => {
      const { pcm, time } = e.data;
      // forget slowly, because the clocks of sound card and computer drift apart over the hours
      this.offset = Math.min(this.offset + 2e-6, performance.now() / 1000 - time);
      let most = 0;
      for (let i = 0; i < pcm.length; i += 3) most = Math.max(most, Math.abs(pcm[i]));
      this.peak = Math.max(most, this.peak * 0.97);
      this.onAudio(pcm, context.sampleRate, time + this.offset);
    };
    // the tap gives out silence, the connection only keeps it running
    context.createMediaStreamSource(stream).connect(tap).connect(context.destination);
    await context.resume();
  }

  stop(): void {
    this.turn++;
    this.stream?.getTracks().forEach((t) => { t.onended = null; t.stop(); });
    void this.context?.close();
    this.stream = this.context = null;
    this.peak = 0;
    this.state = 'off';
  }
}
