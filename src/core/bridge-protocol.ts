/**
 * BRIDGE PROTOCOL v1: DroproomBridge (C#) <-> the app, over ws://127.0.0.1:<port>/?token=<token>
 *
 * Start-up: the bridge prints exactly one JSON line on stdout:  {"ready":true,"version":1,"port":53211,"token":"<random>"}
 * Text frames are JSON (UTF-8). Binary frames are audio (see AUDIO FRAME). All times are bridge milliseconds from
 * the computer's steady clock (double). The app maps them to its own clock with ping/pong.
 *
 * AUDIO FRAME (little endian), about every 10 ms:
 *   0  u8   kind = 1
 *   1  u8   channels = 2
 *   2  u16  flags: bit 0 = discontinuity before this frame, bit 1 = silent
 *   4  u32  sampleRate
 *   8  u32  sequence
 *   12 u32  frameCount
 *   16 f64  capture time (ms) of the first frame
 *   24 f32  interleaved stereo samples, frameCount * 2
 */
export const BRIDGE_PROTOCOL_VERSION = 1;
export const AUDIO_HEADER_BYTES = 24;

export interface BridgeReady { ready: true; version: number; port: number; token: string }

// ───────────── bridge -> app ─────────────

export type AudioSourceKind = 'rekordbox' | 'linein' | 'process' | 'off';

export interface AudioDevice { id: string; name: string }

export interface HelloMsg { type: 'hello'; version: number; os: string; time: number }

/** sent on connect and whenever something in it changes */
export interface StatusMsg {
  type: 'status';
  time: number;
  rekordbox: {
    running: boolean;
    version: string | null;
    pid: number | null;
    /** the main window was found and its controls can be read */
    readable: boolean;
    /** the Mixer panel is hidden, so faders, EQ and crossfader cannot be read (the app asks the user to show it) */
    mixerVisible: boolean | null;
    /** PC MASTER OUT toggle. Must be on for the clean audio feed */
    pcMasterOut: boolean | null;
    layout: string | null;
    mode: string | null;
    /** what the user should do, plain English, or null */
    problem: string | null;
    /** Mac only: may the helper look at other windows? The user decides that in System Settings, Privacy & Security, Accessibility */
    allowed?: boolean;
  };
  audio: {
    source: AudioSourceKind;
    state: 'starting' | 'ok' | 'silent' | 'error' | 'off';
    device: string | null;
    sampleRate: number;
    /** peak over the last second, 0..1 */
    peak: number;
    error: string | null;
    lineInputs: AudioDevice[];
  };
  midi: {
    /** the FLX4 is plugged in */
    present: boolean;
    /** we hold the port (only when rekordbox is not running) */
    open: boolean;
    /** another program holds it */
    busy: boolean;
    device: string | null;
  };
  library: { state: 'indexing' | 'ready' | 'missing'; tracks: number; withPhrases: number };
}

/** Only fields that changed since the last message are present. `full` = snapshot. Values are already normalised. */
export interface RbDeckDelta {
  loaded?: boolean;
  title?: string;
  artist?: string;
  key?: string;
  /** current BPM as shown (tempo fader applied). 0 = none: the deck is empty, or a new track whose tempo has not been read yet */
  bpm?: number;
  /** original BPM of the track if shown */
  trackBpm?: number;
  /**
   * seconds, 0.1 s resolution. Unlike the other fields it is repeated with every reading until 1.5 s after the last change:
   * only readings that show the same time again prove that the deck stopped
   */
  elapsed?: number;
  /** how old the reading of `elapsed` was at `time`, milliseconds */
  elapsedAge?: number;
  remaining?: number;
  /** speed relative to real time: 1 = normal, 0 = stopped, negative = backwards. Only from the built-in decks, which know it exactly */
  rate?: number;
  /** the motor runs and no hand is on the platter. Only together with `rate` */
  playing?: boolean;
  hi?: number;     // -1..1, 0 = centre
  mid?: number;
  low?: number;
  fader?: number;  // 0..1
  cfx?: number;    // -1..1, 0 = off
  sync?: boolean;
  /** 8 pads, 0..1, only if known */
  pads?: number[];
}
export interface RbMsg {
  type: 'rb';
  time: number;
  full?: boolean;
  decks: [RbDeckDelta, RbDeckDelta];
  mixer?: { crossfader?: number /* -1..1 */; fxDepth?: number /* 0..1 */; fxOn?: boolean; fxName?: string; cfxName?: string };
}

export type PhraseKind = 'intro' | 'up' | 'down' | 'chorus' | 'verse' | 'bridge' | 'outro' | 'unknown';
/** analysis of the track that was just loaded, looked up in the rekordbox library */
export interface TrackMsg {
  type: 'track';
  time: number;
  deck: 0 | 1;
  title: string;
  artist: string;
  /** 0 = nothing found (all arrays empty), 1 = certain */
  confidence: number;
  durationSec: number;
  /** beat grid: time in seconds and position in the bar 1..4 */
  beats: { t: number[]; n: number[] };
  mood: 'high' | 'mid' | 'low' | null;
  /** beat = 1-based index into the grid */
  phrases: Array<{ beat: number; endBeat: number; kind: PhraseKind; label: string }>;
  /** `end` = where the loop ends, only with `loop` */
  cues: Array<{ index: number; t: number; hot: boolean; color: string | null; loop: boolean; end?: number | null }>;
  /** loudness overview, up to 600 points, 0..1. low = bass content */
  wave: { level: number[]; low: number[] };
  /**
   * One value per beat of the grid, 0..1, each divided by the track's own 90th percentile and clamped. From PWV7 in the .2EX file
   * (150 entries per second, 3 bytes: low, mid, high; the order was checked against the bass that is heard while a track plays), or
   * approximated from PWV5 / PWV3.
   *   low   = mean of `low` squared: like the engine's bassPresence, a lone kick counts little and a running bass line fully
   *   level = mean of 0.40 low + 0.35 mid + 0.25 high
   *   high  = mean of `high`
   */
  perBeat: { low: number[]; level: number[]; high: number[] };
  /** the waveform over time: `rate` values per second (75) from the start of the file, one byte each, base64. Missing without waveform data */
  env?: { rate: number; low: string; level: string };
}

/** raw MIDI from the FLX4, only while the bridge owns the port */
export interface MidiMsg { type: 'midi'; time: number; data: number[] }
export interface PongMsg { type: 'pong'; id: number; time: number }
export interface LogMsg { type: 'log'; level: 'info' | 'warn' | 'error'; msg: string }

/** Screen rectangle of the rekordbox main window, for the booth laptop. Physical pixels on Windows, points on a Mac */
export interface WindowMsg { type: 'window'; hwnd: number; x: number; y: number; w: number; h: number; minimized: boolean }

export type BridgeToApp = HelloMsg | StatusMsg | RbMsg | TrackMsg | MidiMsg | PongMsg | LogMsg | WindowMsg;

// ───────────── app -> bridge ─────────────

export type AppToBridge =
  | { type: 'ping'; id: number }
  | { type: 'audioSource'; source: AudioSourceKind; deviceId?: string; processName?: string }
  /** LED / SysEx output, ignored unless the bridge owns the port */
  | { type: 'midiOut'; data: number[] }
  /** allow direct MIDI when rekordbox is not running. Default true */
  | { type: 'midiEnable'; enabled: boolean }
  /** resend hello, status, a full rb snapshot, the window and both tracks */
  | { type: 'refresh' };
