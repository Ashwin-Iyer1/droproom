/**
 * SYSTEM SOUND: everything this computer plays, for places without the input helper (which hears rekordbox alone).
 * The desktop app may listen after the one question macOS asks. A browser lets the user pick what to share.
 */
import workletUrl from './deck-worklet.js?url';

export type SoundState = 'off' | 'asking' | 'ok' | 'denied' | 'unsupported';

/** gives the blocks of a sound track together with the time they were played. Chrome and Electron have it, TypeScript does not know it yet */
type SoundReader = new (init: { track: MediaStreamTrack; maxBufferSize: number }) => { readable: ReadableStream<AudioData> };

/**
 * WHEN DID A BLOCK BEGIN? The number of samples tells exactly how the blocks follow each other, their time stamps tell it in the long run. On a
 * busy computer single stamps are up to 10 ms late, and the ears would hear 127 beats a minute instead of 126. No stamp is ever too early, so
 * the earliest one of the last quarter of a second is right.
 */
export class SoundClock {
  /** where the next block should begin, seconds */
  private next = NaN;
  private least = Infinity;
  private heard = 0;

  begin(stamp: number, seconds: number): number {
    const late = stamp - this.next;
    if (!(Math.abs(late) < 0.1)) { this.next = stamp; this.least = Infinity; this.heard = 0; } // the first block, or a pause in the sound
    else if (late < 0) { this.next = stamp; this.least = 0; }
    else this.least = Math.min(this.least, late);
    this.heard += seconds;
    // every stamp was late: some sound was lost, or this sound card is slower than it says
    if (this.heard > 0.25) { if (this.least < Infinity) this.next += this.least; this.least = Infinity; this.heard = 0; }
    const begin = this.next;
    this.next += seconds;
    return begin;
  }
}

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
    const Reader = (globalThis as { MediaStreamTrackProcessor?: SoundReader }).MediaStreamTrackProcessor;
    if (Reader) this.read(new Reader({ track: stream.getAudioTracks()[0], maxBufferSize: 100 }).readable.getReader()).catch((error) => console.warn('[sound]', error));
    else await this.listenLate(stream);
  }

  /** every block knows when it was played, so the lights fall on the beat although the sound needs a moment to get here */
  private async read(reader: ReadableStreamDefaultReader<AudioData>): Promise<void> {
    const clock = new SoundClock();
    for (;;) {
      const { value: block, done } = await reader.read();
      if (done) return;
      const now = performance.now() / 1000, { numberOfFrames: length, numberOfChannels: channels, sampleRate: rate } = block;
      const raw = new Float32Array(length * channels), pcm = channels === 2 ? raw : new Float32Array(length * 2);
      block.copyTo(raw, { planeIndex: 0, format: 'f32' });
      if (channels !== 2) for (let i = 0; i < length; i++) { pcm[i * 2] = raw[i * channels]; pcm[i * 2 + 1] = raw[i * channels + Math.min(1, channels - 1)]; }
      const played = block.timestamp / 1e6;
      block.close();
      // a time that cannot be right comes from another clock: then the last sample was played just now
      this.take(pcm, rate, clock.begin(now - played >= 0 && now - played < 3 ? played : now - length / rate, length / rate));
    }
  }

  private take(pcm: Float32Array, rate: number, playedAt: number): void {
    let most = 0;
    for (let i = 0; i < pcm.length; i += 3) most = Math.max(most, Math.abs(pcm[i]));
    this.peak = Math.max(most, this.peak * 0.97 ** (pcm.length / 960));
    this.onAudio(pcm, rate, playedAt);
  }

  /** other browsers: the way through the audio thread takes about 40 ms, and nobody tells how long exactly */
  private async listenLate(stream: MediaStream): Promise<void> {
    const context = new AudioContext({ latencyHint: 'interactive', sampleRate: 48000 });
    this.context = context;
    await context.audioWorklet.addModule(workletUrl);
    const tap = new AudioWorkletNode(context, 'tap', { numberOfOutputs: 1, outputChannelCount: [2] });
    this.offset = Infinity;
    tap.port.onmessage = (e: MessageEvent<{ pcm: Float32Array; time: number }>) => {
      const { pcm, time } = e.data;
      // forget slowly, because the clocks of sound card and computer drift apart over the hours
      this.offset = Math.min(this.offset + 2e-6, performance.now() / 1000 - time);
      this.take(pcm, context.sampleRate, time + this.offset);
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
