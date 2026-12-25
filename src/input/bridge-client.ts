/**
 * BRIDGE CLIENT: talks to DroproomBridge.exe, reconnects by itself and converts bridge time into app time.
 */
import {
  AUDIO_HEADER_BYTES, type AppToBridge, type BridgeToApp, type MidiMsg, type RbMsg, type StatusMsg, type TrackMsg, type WindowMsg,
} from '../core/bridge-protocol';

export interface BridgeHandlers {
  onAudio(pcm: Float32Array, sampleRate: number, captureTime: number): void;
  onRb(msg: RbMsg, time: number): void;
  onTrack(msg: TrackMsg): void;
  onStatus(msg: StatusMsg): void;
  onMidi(msg: MidiMsg, time: number): void;
  onWindow?(msg: WindowMsg): void;
  onConnection(connected: boolean): void;
  /** the helper is there but does not answer any more. Only its owner can restart it */
  onHang?(): void;
}

const PING_INTERVAL = 2000;
/** so many questions without an answer mean the helper is stuck */
const PATIENCE = 3;
const OPEN_TIMEOUT = 4000;

export class BridgeClient {
  connected = false;
  status: StatusMsg | null = null;
  private socket: WebSocket | null = null;
  private closed = false;
  private retry = 250;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private pingId = 0;
  private readonly pings = new Map<number, number>();
  /** app seconds = bridge milliseconds / 1000 + offset. The smallest round trip wins */
  private offset: number | null = null;
  private bestTrip = Infinity;

  /** `resolveUrl` is asked again before every attempt because the port changes when the bridge restarts */
  constructor(private readonly resolveUrl: () => Promise<string | null>, private readonly handlers: BridgeHandlers) {}

  start(): void { void this.connect(); }

  private async connect(): Promise<void> {
    if (this.closed) return;
    const url = await this.resolveUrl().catch(() => null);
    if (this.closed) return;
    if (!url) { this.again(); return; }
    const socket = new WebSocket(url);
    socket.binaryType = 'arraybuffer';
    this.socket = socket;
    const opening = setTimeout(() => this.giveUp(socket), OPEN_TIMEOUT);
    socket.onopen = () => {
      clearTimeout(opening);
      this.connected = true;
      this.retry = 250;
      this.offset = null;
      this.bestTrip = Infinity;
      this.handlers.onConnection(true);
      this.ping();
      this.pingTimer = setInterval(() => this.ping(), PING_INTERVAL);
    };
    socket.onmessage = (e: MessageEvent) => {
      if (typeof e.data === 'string') this.receive(JSON.parse(e.data) as BridgeToApp);
      else this.receiveAudio(e.data as ArrayBuffer);
    };
    socket.onclose = () => { clearTimeout(opening); this.lost(); };
  }

  private lost(): void {
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.pingTimer = null;
    this.pings.clear();
    if (this.connected) { this.connected = false; this.status = null; this.handlers.onConnection(false); }
    this.again();
  }
  /** a stuck helper would never finish the polite goodbye, so nobody waits for it */
  private giveUp(socket: WebSocket): void {
    socket.onopen = socket.onmessage = socket.onclose = null;
    socket.close();
    if (this.closed) return;
    this.handlers.onHang?.();
    this.lost();
  }

  private again(): void {
    if (this.closed) return;
    setTimeout(() => void this.connect(), this.retry);
    this.retry = Math.min(4000, this.retry * 1.6);
  }

  private ping(): void {
    if (this.pings.size >= PATIENCE && this.socket) { this.giveUp(this.socket); return; }
    const id = ++this.pingId;
    this.pings.set(id, performance.now());
    this.send({ type: 'ping', id });
  }

  private toAppTime(bridgeMs: number): number {
    // until the first pong assume the message was sent just now
    if (this.offset === null) return performance.now() / 1000;
    return bridgeMs / 1000 + this.offset;
  }

  private receive(msg: BridgeToApp): void {
    switch (msg.type) {
      case 'pong': {
        const sent = this.pings.get(msg.id);
        if (sent === undefined) break;
        this.pings.delete(msg.id);
        const now = performance.now(), trip = now - sent;
        this.bestTrip *= 1.02; // allow slow re-synchronisation: clocks drift over hours
        if (trip <= this.bestTrip) { this.bestTrip = trip; this.offset = (now - trip / 2 - msg.time) / 1000; }
        break;
      }
      case 'rb': this.handlers.onRb(msg, this.toAppTime(msg.time)); break;
      case 'track': this.handlers.onTrack(msg); break;
      case 'status': this.status = msg; this.handlers.onStatus(msg); break;
      case 'midi': this.handlers.onMidi(msg, this.toAppTime(msg.time)); break;
      case 'window': this.handlers.onWindow?.(msg); break;
      case 'log': if (msg.level !== 'info') console.warn(`[bridge] ${msg.msg}`); break;
      case 'hello': break;
    }
  }

  private receiveAudio(buffer: ArrayBuffer): void {
    if (buffer.byteLength <= AUDIO_HEADER_BYTES) return;
    const head = new DataView(buffer, 0, AUDIO_HEADER_BYTES);
    if (head.getUint8(0) !== 1) return;
    const sampleRate = head.getUint32(4, true), frames = head.getUint32(12, true), time = head.getFloat64(16, true);
    const samples = Math.min(frames * 2, (buffer.byteLength - AUDIO_HEADER_BYTES) >> 2);
    this.handlers.onAudio(new Float32Array(buffer, AUDIO_HEADER_BYTES, samples), sampleRate, this.toAppTime(time));
  }

  send(msg: AppToBridge): void {
    if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify(msg));
  }

  dispose(): void {
    this.closed = true;
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.socket?.close();
  }
}
