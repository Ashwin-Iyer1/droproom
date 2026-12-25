import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BridgeClient } from '../../src/input/bridge-client';

/** a helper that can stop answering */
class FakeSocket {
  static readonly OPEN = 1;
  static all: FakeSocket[] = [];
  static answers = true;
  static opens = true;
  readyState = 0;
  binaryType = '';
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  constructor(readonly url: string) {
    FakeSocket.all.push(this);
    setTimeout(() => { if (FakeSocket.opens) { this.readyState = 1; this.onopen?.(); } }, 5);
  }
  send(text: string): void {
    const m = JSON.parse(text) as { type: string; id: number };
    if (m.type === 'ping' && FakeSocket.answers) setTimeout(() => this.onmessage?.({ data: JSON.stringify({ type: 'pong', id: m.id, time: 1000 }) }), 2);
  }
  close(): void { this.readyState = 2; /* a stuck helper never confirms */ }
}

describe('bridge client', () => {
  const log: string[] = [];
  let client: BridgeClient;
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('WebSocket', FakeSocket);
    FakeSocket.all = []; FakeSocket.answers = FakeSocket.opens = true;
    log.length = 0;
    client = new BridgeClient(async () => 'ws://127.0.0.1:1/', { onAudio() {}, onRb() {}, onTrack() {}, onStatus() {}, onMidi() {}, onConnection: (c) => log.push(c ? 'on' : 'off'), onHang: () => log.push('hang') });
    client.start();
  });
  afterEach(() => { client.dispose(); vi.useRealTimers(); vi.unstubAllGlobals(); });

  it('stays connected while the helper answers', async () => {
    await vi.advanceTimersByTimeAsync(60_000);
    expect(log).toEqual(['on']);
    expect(FakeSocket.all).toHaveLength(1);
  });
  it('notices a stuck helper within 8 seconds, asks for a restart and connects again', async () => {
    await vi.advanceTimersByTimeAsync(5000);
    FakeSocket.answers = false;
    await vi.advanceTimersByTimeAsync(8000);
    expect(log.slice(0, 3)).toEqual(['on', 'hang', 'off']);
    FakeSocket.answers = true;
    await vi.advanceTimersByTimeAsync(3000);
    expect(log.at(-1)).toBe('on');
    expect(client.connected).toBe(true);
    const connections = FakeSocket.all.length;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(FakeSocket.all).toHaveLength(connections);
  });
  it('does not wait for ever when the connection never opens', async () => {
    client.dispose();
    FakeSocket.opens = false;
    client = new BridgeClient(async () => 'ws://127.0.0.1:1/', { onAudio() {}, onRb() {}, onTrack() {}, onStatus() {}, onMidi() {}, onConnection: (c) => log.push(c ? 'on' : 'off'), onHang: () => log.push('hang') });
    log.length = 0;
    client.start();
    await vi.advanceTimersByTimeAsync(4100);
    expect(log).toEqual(['hang']);
    FakeSocket.opens = true;
    await vi.advanceTimersByTimeAsync(2000);
    expect(log).toEqual(['hang', 'on']);
  });
});
