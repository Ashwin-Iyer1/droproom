#!/usr/bin/env node
/**
 * DroproomBridge protocol validator and benchmark client (Node 24 built-in WebSocket).
 *
 * Usage:
 *   node tests/bridge/client.mjs [--seconds 10] [--bridge dist-bridge/DroproomBridge]     (.exe on Windows)
 *                                [--record out.drrec] [--replay in.drrec]
 *                                [--port <p> --token <t>]
 */

import { spawn, execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '../..');

const VALID_PHRASE_KINDS = new Set(['intro', 'up', 'down', 'chorus', 'verse', 'bridge', 'outro', 'unknown']);
const VALID_AUDIO_SOURCES = new Set(['rekordbox', 'linein', 'process', 'off']);
const VALID_AUDIO_STATES = new Set(['starting', 'ok', 'silent', 'error', 'off']);
const VALID_LIB_STATES = new Set(['indexing', 'ready', 'missing']);
const VALID_MOODS = new Set(['high', 'mid', 'low', null]);

function parseArgs(argv) {
  const opts = {
    seconds: 10,
    bridgePath: resolve(repoRoot, 'dist-bridge', process.platform === 'win32' ? 'DroproomBridge.exe' : 'DroproomBridge'),
    port: null,
    token: null,
    record: null,
    replay: null,
    checkSecurity: true,
    checkMultiClient: true,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--seconds' || a === '-s') opts.seconds = Number(argv[++i]);
    else if (a === '--bridge') opts.bridgePath = resolve(argv[++i]);
    else if (a === '--port') opts.port = Number(argv[++i]);
    else if (a === '--token') opts.token = argv[++i];
    else if (a === '--record') opts.record = resolve(argv[++i]);
    else if (a === '--replay') opts.replay = resolve(argv[++i]);
    else if (a === '--no-security') opts.checkSecurity = false;
    else if (a === '--no-multi') opts.checkMultiClient = false;
    else if (!a.startsWith('-') && !Number.isNaN(Number(a))) opts.seconds = Number(a);
    else throw new Error(`Unknown option: ${a}`);
  }
  if (!Number.isFinite(opts.seconds) || opts.seconds <= 0) throw new Error('Invalid --seconds');
  return opts;
}

function getProcessMetrics(pid) {
  try {
    if (process.platform !== 'win32') {
      // minutes:seconds and kilobytes
      const [time, kb] = execFileSync('ps', ['-o', 'cputime=,rss=', '-p', String(pid)], { encoding: 'utf8', timeout: 5000 }).trim().split(/\s+/);
      return { cpuMs: time.split(':').reduce((sum, part) => sum * 60 + Number(part), 0) * 1000, wsBytes: Number(kb) * 1024, privBytes: Number(kb) * 1024 };
    }
    const ps = `$p = Get-Process -Id ${pid} -ErrorAction Stop; "$($p.TotalProcessorTime.TotalMilliseconds),$($p.WorkingSet64),$($p.PrivateMemorySize64)"`;
    const out = execFileSync('pwsh', ['-NoProfile', '-Command', ps], { encoding: 'utf8', timeout: 5000 }).trim();
    const [cpuMs, ws, priv] = out.split(',').map(Number);
    if (Number.isFinite(cpuMs) && Number.isFinite(ws)) return { cpuMs, wsBytes: ws, privBytes: priv };
  } catch {}
  return null;
}

function expectRejection(url, label) {
  return new Promise((resolveDone, rejectDone) => {
    let settled = false;
    const ws = new WebSocket(url);
    const timer = setTimeout(() => {
      if (!settled) { settled = true; try { ws.close(); } catch {} rejectDone(new Error(`${label}: timed out`)); }
    }, 3000);
    ws.addEventListener('open', () => {
      if (!settled) {
        settled = true; clearTimeout(timer); ws.close();
        rejectDone(new Error(`${label}: unexpectedly accepted connection!`));
      }
    });
    ws.addEventListener('error', () => {
      if (!settled) { settled = true; clearTimeout(timer); resolveDone(true); }
    });
    ws.addEventListener('close', () => {
      if (!settled) { settled = true; clearTimeout(timer); resolveDone(true); }
    });
  });
}

function percentile(arr, p) {
  if (arr.length === 0) return 0;
  const sorted = [...arr].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor(p * (sorted.length - 1))));
  return sorted[idx];
}

function createValidator() {
  const errors = [];
  const counts = {};
  const trackSummaries = new Map();
  let lastStatus = null;
  let lastWindow = null;
  let helloCount = 0;

  // Audio stats
  let audioPackets = 0;
  let audioFrames = 0;
  let audioSilentPackets = 0;
  let audioDisconts = 0;
  let audioSeqGaps = 0;
  let lastSeq = null;
  let firstCaptureMs = null;
  let lastCaptureMs = null;
  let firstAudioWallMs = null;
  let lastAudioWallMs = null;
  let lastArrivalMs = null;
  let lastSampleRate = 48000;
  let audioPeak = 0;
  const arrivalDeltas = [];
  const captureDeltas = [];

  // RB update timing
  const rbTimes = [];

  function err(msg) {
    if (errors.length < 50) errors.push(msg);
  }
  function num(v, label, min = -Infinity, max = Infinity) {
    if (typeof v !== 'number' || !Number.isFinite(v) || v < min || v > max) {
      err(`${label} invalid number: ${JSON.stringify(v)}`);
    }
  }
  function optNum(v, label, min = -Infinity, max = Infinity) {
    if (v !== undefined) num(v, label, min, max);
  }
  function boolOrNull(v, label) {
    if (v !== null && typeof v !== 'boolean') err(`${label} expected boolean|null, got ${typeof v}`);
  }
  function strOrNull(v, label) {
    if (v !== null && typeof v !== 'string') err(`${label} expected string|null, got ${typeof v}`);
  }

  function validateDeckDelta(d, idx) {
    if (!d || typeof d !== 'object') { err(`rb.decks[${idx}] not object`); return; }
    if (d.loaded !== undefined && typeof d.loaded !== 'boolean') err(`deck${idx}.loaded not boolean`);
    if (d.title !== undefined && typeof d.title !== 'string') err(`deck${idx}.title not string`);
    if (d.artist !== undefined && typeof d.artist !== 'string') err(`deck${idx}.artist not string`);
    if (d.key !== undefined && typeof d.key !== 'string') err(`deck${idx}.key not string`);
    // 0 = an empty deck, or a track whose tempo has not been read yet
    if (d.bpm !== 0) optNum(d.bpm, `deck${idx}.bpm`, 1, 400);
    if (d.trackBpm !== 0) optNum(d.trackBpm, `deck${idx}.trackBpm`, 1, 400);
    optNum(d.elapsed, `deck${idx}.elapsed`, 0, 86400);
    optNum(d.remaining, `deck${idx}.remaining`, 0, 86400);
    if (d.playing !== undefined && typeof d.playing !== 'boolean') err(`deck${idx}.playing not boolean`);
    optNum(d.rate, `deck${idx}.rate`, -30, 30);
    optNum(d.hi, `deck${idx}.hi`, -1, 1);
    optNum(d.mid, `deck${idx}.mid`, -1, 1);
    optNum(d.low, `deck${idx}.low`, -1, 1);
    optNum(d.fader, `deck${idx}.fader`, 0, 1);
    optNum(d.cfx, `deck${idx}.cfx`, -1, 1);
    if (d.sync !== undefined && typeof d.sync !== 'boolean') err(`deck${idx}.sync not boolean`);
    if (d.pads !== undefined) {
      if (!Array.isArray(d.pads) || d.pads.length !== 8) err(`deck${idx}.pads must have length 8`);
      else d.pads.forEach((p, pi) => num(p, `deck${idx}.pads[${pi}]`, 0, 1));
    }
  }

  function validateJson(msg, wallMs) {
    if (!msg || typeof msg !== 'object' || typeof msg.type !== 'string') {
      err('message missing string type');
      return;
    }
    counts[msg.type] = (counts[msg.type] || 0) + 1;

    switch (msg.type) {
      case 'hello':
        helloCount++;
        if (msg.version !== 1) err(`hello.version=${msg.version}`);
        if (typeof msg.os !== 'string' || msg.os.length === 0) err('hello.os invalid');
        num(msg.time, 'hello.time', 0);
        break;

      case 'status': {
        num(msg.time, 'status.time', 0);
        const r = msg.rekordbox;
        if (!r || typeof r !== 'object') { err('status.rekordbox missing'); break; }
        if (typeof r.running !== 'boolean') err('status.rekordbox.running');
        strOrNull(r.version, 'status.rekordbox.version');
        if (r.pid !== null && (!Number.isInteger(r.pid) || r.pid <= 0)) err('status.rekordbox.pid');
        if (typeof r.readable !== 'boolean') err('status.rekordbox.readable');
        boolOrNull(r.mixerVisible, 'status.rekordbox.mixerVisible');
        boolOrNull(r.pcMasterOut, 'status.rekordbox.pcMasterOut');
        strOrNull(r.layout, 'status.rekordbox.layout');
        strOrNull(r.mode, 'status.rekordbox.mode');
        strOrNull(r.problem, 'status.rekordbox.problem');

        const a = msg.audio;
        if (!a || typeof a !== 'object') { err('status.audio missing'); break; }
        if (!VALID_AUDIO_SOURCES.has(a.source)) err(`status.audio.source=${a.source}`);
        if (!VALID_AUDIO_STATES.has(a.state)) err(`status.audio.state=${a.state}`);
        strOrNull(a.device, 'status.audio.device');
        num(a.sampleRate, 'status.audio.sampleRate', 8000, 384000);
        num(a.peak, 'status.audio.peak', 0, 1);
        strOrNull(a.error, 'status.audio.error');
        if (!Array.isArray(a.lineInputs)) err('status.audio.lineInputs not array');
        else {
          for (const d of a.lineInputs) {
            if (!d || typeof d.id !== 'string' || typeof d.name !== 'string') err('status.audio.lineInputs item invalid');
          }
        }

        const m = msg.midi;
        if (!m || typeof m !== 'object') { err('status.midi missing'); break; }
        if (typeof m.present !== 'boolean' || typeof m.open !== 'boolean' || typeof m.busy !== 'boolean') err('status.midi bools');
        strOrNull(m.device, 'status.midi.device');

        const l = msg.library;
        if (!l || typeof l !== 'object') { err('status.library missing'); break; }
        if (!VALID_LIB_STATES.has(l.state)) err(`status.library.state=${l.state}`);
        num(l.tracks, 'status.library.tracks', 0);
        num(l.withPhrases, 'status.library.withPhrases', 0);
        lastStatus = msg;
        break;
      }

      case 'rb':
        num(msg.time, 'rb.time', 0);
        if (msg.full !== undefined && typeof msg.full !== 'boolean') err('rb.full not boolean');
        if (!Array.isArray(msg.decks) || msg.decks.length !== 2) err('rb.decks must be 2-element tuple');
        else {
          validateDeckDelta(msg.decks[0], 0);
          validateDeckDelta(msg.decks[1], 1);
        }
        if (msg.mixer !== undefined) {
          if (!msg.mixer || typeof msg.mixer !== 'object') err('rb.mixer not object');
          else {
            optNum(msg.mixer.crossfader, 'rb.mixer.crossfader', -1, 1);
            optNum(msg.mixer.fxDepth, 'rb.mixer.fxDepth', 0, 1);
            if (msg.mixer.fxOn !== undefined && typeof msg.mixer.fxOn !== 'boolean') err('rb.mixer.fxOn');
            if (msg.mixer.fxName !== undefined && typeof msg.mixer.fxName !== 'string') err('rb.mixer.fxName');
            if (msg.mixer.cfxName !== undefined && typeof msg.mixer.cfxName !== 'string') err('rb.mixer.cfxName');
          }
        }
        rbTimes.push(wallMs);
        break;

      case 'track': {
        num(msg.time, 'track.time', 0);
        if (msg.deck !== 0 && msg.deck !== 1) err(`track.deck=${msg.deck}`);
        if (typeof msg.title !== 'string' || typeof msg.artist !== 'string') err('track title/artist');
        num(msg.confidence, 'track.confidence', 0, 1);
        num(msg.durationSec, 'track.durationSec', 0);
        if (!msg.beats || !Array.isArray(msg.beats.t) || !Array.isArray(msg.beats.n) || msg.beats.t.length !== msg.beats.n.length) {
          err('track.beats invalid');
        }
        if (!VALID_MOODS.has(msg.mood)) err(`track.mood=${msg.mood}`);
        if (!Array.isArray(msg.phrases)) err('track.phrases not array');
        else {
          for (const p of msg.phrases) {
            if (!VALID_PHRASE_KINDS.has(p.kind)) err(`track.phrase.kind=${p.kind}`);
            num(p.beat, 'phrase.beat', 0);
            num(p.endBeat, 'phrase.endBeat', 0);
            if (typeof p.label !== 'string') err('phrase.label');
          }
        }
        if (!Array.isArray(msg.cues)) err('track.cues not array');
        else {
          for (const c of msg.cues) {
            num(c.index, 'cue.index', 0);
            num(c.t, 'cue.t', 0);
            if (typeof c.hot !== 'boolean' || typeof c.loop !== 'boolean') err('cue bools');
            strOrNull(c.color, 'cue.color');
          }
        }
        if (!msg.wave || !Array.isArray(msg.wave.level) || !Array.isArray(msg.wave.low) ||
            msg.wave.level.length !== msg.wave.low.length || msg.wave.level.length > 600) {
          err('track.wave invalid');
        } else {
          for (let i = 0; i < msg.wave.level.length; i++) {
            num(msg.wave.level[i], 'wave.level', 0, 1);
            num(msg.wave.low[i], 'wave.low', 0, 1);
          }
        }
        if (!msg.perBeat || !Array.isArray(msg.perBeat.low) || !Array.isArray(msg.perBeat.level) || !Array.isArray(msg.perBeat.high)) {
          err('track.perBeat missing');
        } else {
          const n = msg.beats?.t?.length ?? 0;
          if (msg.perBeat.low.length !== n || msg.perBeat.level.length !== n || msg.perBeat.high.length !== n) {
            err(`track.perBeat length mismatch: got ${msg.perBeat.low.length}/${msg.perBeat.level.length}/${msg.perBeat.high.length}, beats=${n}`);
          } else {
            for (let i = 0; i < n; i++) {
              num(msg.perBeat.low[i], 'perBeat.low', 0, 1);
              num(msg.perBeat.level[i], 'perBeat.level', 0, 1);
              num(msg.perBeat.high[i], 'perBeat.high', 0, 1);
            }
          }
        }
        // Privacy: store only numeric counts, never track title or artist strings.
        trackSummaries.set(msg.deck, {
          confidence: msg.confidence,
          durationSec: msg.durationSec,
          beats: msg.beats?.t?.length ?? 0,
          mood: msg.mood,
          phrases: msg.phrases?.length ?? 0,
          cues: msg.cues?.length ?? 0,
          wavePts: msg.wave?.level?.length ?? 0,
          perBeat: msg.perBeat?.low?.length ?? 0,
        });
        break;
      }

      case 'window':
        num(msg.hwnd, 'window.hwnd');
        num(msg.x, 'window.x');
        num(msg.y, 'window.y');
        num(msg.w, 'window.w', 0);
        num(msg.h, 'window.h', 0);
        if (typeof msg.minimized !== 'boolean') err('window.minimized');
        lastWindow = msg;
        break;

      case 'midi':
        num(msg.time, 'midi.time', 0);
        if (!Array.isArray(msg.data) || msg.data.length === 0) err('midi.data');
        else msg.data.forEach((b, i) => num(b, `midi.data[${i}]`, 0, 255));
        break;

      case 'pong':
        num(msg.id, 'pong.id');
        num(msg.time, 'pong.time', 0);
        break;

      case 'log':
        if (!['info', 'warn', 'error'].includes(msg.level)) err(`log.level=${msg.level}`);
        if (typeof msg.msg !== 'string') err('log.msg');
        break;

      default:
        err(`Unknown message type: ${msg.type}`);
    }
  }

  function validateAudio(buf, wallMs) {
    const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    if (buf.byteLength < 24) { err(`audio frame too short: ${buf.byteLength}`); return; }
    const kind = view.getUint8(0);
    const channels = view.getUint8(1);
    const flags = view.getUint16(2, true);
    const sampleRate = view.getUint32(4, true);
    const seq = view.getUint32(8, true);
    const frameCount = view.getUint32(12, true);
    const captureMs = view.getFloat64(16, true);

    if (kind !== 1) err(`audio kind=${kind}`);
    if (channels !== 2) err(`audio channels=${channels}`);
    if (sampleRate < 8000 || sampleRate > 384000) err(`audio sampleRate=${sampleRate}`);
    const expectedBytes = 24 + frameCount * channels * 4;
    if (buf.byteLength !== expectedBytes) err(`audio bytes=${buf.byteLength} expected=${expectedBytes}`);
    if (!Number.isFinite(captureMs) || captureMs <= 0) err(`audio captureMs=${captureMs}`);

    const discont = (flags & 1) !== 0;
    const silent = (flags & 2) !== 0;

    if (lastSeq !== null) {
      const diff = (seq - lastSeq) >>> 0;
      if (diff !== 1) audioSeqGaps += Math.max(1, diff - 1);
    }
    lastSeq = seq;

    if (firstCaptureMs === null) {
      firstCaptureMs = captureMs;
      firstAudioWallMs = wallMs;
    } else {
      const capDelta = captureMs - lastCaptureMs;
      captureDeltas.push(capDelta);
      if (capDelta <= 0 && !discont) err(`non-monotonic captureTime: ${capDelta.toFixed(3)}ms`);
    }
    lastCaptureMs = captureMs;
    lastAudioWallMs = wallMs;

    if (lastArrivalMs !== null) {
      arrivalDeltas.push(wallMs - lastArrivalMs);
    }
    lastArrivalMs = wallMs;
    lastSampleRate = sampleRate;

    if (discont) audioDisconts++;
    if (silent) audioSilentPackets++;

    // Sample check for NaN/Inf and peak
    const floats = new Float32Array(buf.buffer, buf.byteOffset + 24, frameCount * channels);
    for (let i = 0; i < floats.length; i++) {
      const v = floats[i];
      if (!Number.isFinite(v)) { err(`audio sample NaN/Inf at seq ${seq}`); break; }
      const a = Math.abs(v);
      if (a > audioPeak) audioPeak = a;
    }

    audioPackets++;
    audioFrames += frameCount;
  }

  function summary() {
    const capSpanSec = (firstCaptureMs !== null && lastCaptureMs !== null && audioPackets > 1)
      ? ((lastCaptureMs - firstCaptureMs) + (audioFrames / audioPackets) * 1000.0 / lastSampleRate) / 1000.0
      : 0;
    const wallSpanSec = (firstAudioWallMs !== null && lastAudioWallMs !== null && audioPackets > 1)
      ? ((lastAudioWallMs - firstAudioWallMs) + (audioFrames / audioPackets) * 1000.0 / lastSampleRate) / 1000.0
      : 0;
    const effRateCap = capSpanSec > 0 ? audioFrames / capSpanSec : 0;
    const effRateWall = wallSpanSec > 0 ? audioFrames / wallSpanSec : 0;

    const avgArrival = arrivalDeltas.length ? arrivalDeltas.reduce((a, b) => a + b, 0) / arrivalDeltas.length : 0;
    const arrivalJitters = arrivalDeltas.map(d => Math.abs(d - avgArrival));
    const capExpected = audioPackets > 0 ? (audioFrames / audioPackets) * 1000.0 / lastSampleRate : 10;
    const capJitters = captureDeltas.map(d => Math.abs(d - capExpected));

    return {
      errors,
      counts,
      helloCount,
      lastStatus,
      lastWindow,
      trackSummaries: Object.fromEntries(trackSummaries),
      audio: {
        packets: audioPackets,
        frames: audioFrames,
        sampleRate: lastSampleRate,
        effRateCap,
        effRateWall,
        seqGaps: audioSeqGaps,
        discontinuities: audioDisconts,
        silentPackets: audioSilentPackets,
        peak: audioPeak,
        arrivalMeanMs: avgArrival,
        arrivalJitterP95Ms: percentile(arrivalJitters, 0.95),
        arrivalMaxMs: arrivalDeltas.length ? Math.max(...arrivalDeltas) : 0,
        captureDeltaMeanMs: captureDeltas.length ? captureDeltas.reduce((a, b) => a + b, 0) / captureDeltas.length : 0,
        captureJitterP95Ms: percentile(capJitters, 0.95),
        captureMaxGapMs: captureDeltas.length ? Math.max(...captureDeltas) : 0,
      },
      rbCount: rbTimes.length,
    };
  }

  return { validateJson, validateAudio, summary };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  let child = null;
  let extraStdoutLines = 0;
  let port = opts.port;
  let token = opts.token;
  let stderrLog = [];

  if (!port || !token) {
    if (!existsSync(opts.bridgePath)) {
      throw new Error(`Bridge executable not found at ${opts.bridgePath}. Run 'npm run build:bridge' first.`);
    }
    const bridgeArgs = ['--parent', String(process.pid)];
    if (opts.record) bridgeArgs.push('--record', opts.record);
    if (opts.replay) bridgeArgs.push('--replay', opts.replay);

    child = spawn(opts.bridgePath, bridgeArgs, {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', chunk => {
      for (const line of chunk.split(/\r?\n/)) {
        if (line.trim()) stderrLog.push(line);
      }
    });

    const ready = await new Promise((resolveReady, rejectReady) => {
      let buf = '';
      let gotReady = false;
      const timer = setTimeout(() => rejectReady(new Error('Timed out waiting for bridge ready JSON on stdout')), 10000);
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', chunk => {
        buf += chunk;
        let idx;
        while ((idx = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line) continue;
          if (!gotReady) {
            gotReady = true;
            clearTimeout(timer);
            try { resolveReady(JSON.parse(line)); }
            catch (e) { rejectReady(new Error(`Invalid ready JSON: ${line}`)); }
          } else {
            extraStdoutLines++;
          }
        }
      });
      child.on('exit', code => {
        if (!gotReady) {
          clearTimeout(timer);
          rejectReady(new Error(`Bridge exited early with code ${code}. stderr: ${stderrLog.join(' | ')}`));
        }
      });
    });

    if (ready.ready !== true || ready.version !== 1 || !Number.isInteger(ready.port) || typeof ready.token !== 'string' || ready.token.length < 32) {
      throw new Error(`Invalid ready object: ${JSON.stringify(ready)}`);
    }
    port = ready.port;
    token = ready.token;
  }

  try {
    // 1. Security checks: reject missing token, wrong token, wrong path.
    if (opts.checkSecurity) {
      await expectRejection(`ws://127.0.0.1:${port}/`, 'no token');
      await expectRejection(`ws://127.0.0.1:${port}/?token=deadbeef000000000000000000000000`, 'wrong token');
      await expectRejection(`ws://127.0.0.1:${port}/other?token=${token}`, 'wrong path');
    }

    const startMetrics = child ? getProcessMetrics(child.pid) : null;
    const wallStart = performance.now();

    const validator = createValidator();
    const pendingPings = new Map();
    const rtts = [];
    let pingId = 0;

    // 2. Connect primary client + optional secondary client to verify multi-client fanout.
    const ws = new WebSocket(`ws://127.0.0.1:${port}/?token=${token}`);
    ws.binaryType = 'arraybuffer';

    let secondWs = null;
    let secondClientMsgs = 0;
    if (opts.checkMultiClient) {
      secondWs = new WebSocket(`ws://127.0.0.1:${port}/?token=${token}`);
      secondWs.binaryType = 'arraybuffer';
      secondWs.addEventListener('message', () => { secondClientMsgs++; });
    }

    await new Promise((res, rej) => {
      const t = setTimeout(() => rej(new Error('WS connect timeout')), 5000);
      ws.addEventListener('open', () => { clearTimeout(t); res(); });
      ws.addEventListener('error', e => { clearTimeout(t); rej(new Error(`WS connect failed: ${e.message || 'error'}`)); });
    });

    ws.addEventListener('message', ev => {
      const now = performance.now();
      if (typeof ev.data === 'string') {
        let msg;
        try { msg = JSON.parse(ev.data); }
        catch { validator.validateJson(null, now); return; }
        if (msg.type === 'pong' && pendingPings.has(msg.id)) {
          rtts.push(now - pendingPings.get(msg.id));
          pendingPings.delete(msg.id);
        }
        validator.validateJson(msg, now);
      } else if (ev.data instanceof ArrayBuffer) {
        validator.validateAudio(new Uint8Array(ev.data), now);
      }
    });

    // Send periodic pings and one refresh mid-run.
    const pingTimer = setInterval(() => {
      if (ws.readyState === WebSocket.OPEN) {
        const id = ++pingId;
        pendingPings.set(id, performance.now());
        ws.send(JSON.stringify({ type: 'ping', id }));
      }
    }, 1000);

    const refreshTimer = setTimeout(() => {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'refresh' }));
    }, Math.min(2000, opts.seconds * 500));

    await new Promise(res => setTimeout(res, opts.seconds * 1000));

    clearInterval(pingTimer);
    clearTimeout(refreshTimer);

    const endMetrics = child ? getProcessMetrics(child.pid) : null;
    const elapsedSec = (performance.now() - wallStart) / 1000.0;

    ws.close();
    if (secondWs) secondWs.close();
    await new Promise(res => setTimeout(res, 150));

    const sum = validator.summary();
    if (extraStdoutLines > 0) sum.errors.push(`bridge printed ${extraStdoutLines} extra line(s) on stdout`);
    if (sum.helloCount < 2) sum.errors.push(`expected >=2 hello messages (connect + refresh), got ${sum.helloCount}`);
    if (opts.checkMultiClient && secondClientMsgs === 0) sum.errors.push('second concurrent client received 0 messages');

    console.log(`=== DroproomBridge Client Validation (${elapsedSec.toFixed(2)}s) ===`);
    console.log(`Security checks  : ${opts.checkSecurity ? 'PASS (no-token, bad-token, bad-path rejected)' : 'skipped'}`);
    console.log(`Multi-client     : ${opts.checkMultiClient ? `PASS (client2 msgs=${secondClientMsgs})` : 'skipped'}`);
    console.log(`Messages         : ${JSON.stringify(sum.counts)}`);
    if (sum.lastStatus) {
      const r = sum.lastStatus.rekordbox;
      const a = sum.lastStatus.audio;
      const m = sum.lastStatus.midi;
      const l = sum.lastStatus.library;
      console.log(`Status rekordbox : running=${r.running} ver=${r.version} pid=${r.pid} readable=${r.readable} mixerVisible=${r.mixerVisible} pcMasterOut=${r.pcMasterOut} layout=${r.layout} mode=${r.mode} problem=${r.problem}`);
      console.log(`Status audio     : source=${a.source} state=${a.state} device=${a.device} sr=${a.sampleRate} peak=${a.peak} lineInputs=${a.lineInputs.length} err=${a.error}`);
      console.log(`Status midi      : present=${m.present} open=${m.open} busy=${m.busy} device=${m.device}`);
      console.log(`Status library   : state=${l.state} tracks=${l.tracks} withPhrases=${l.withPhrases}`);
    }
    if (sum.lastWindow) {
      const w = sum.lastWindow;
      console.log(`Window           : hwnd=0x${w.hwnd.toString(16)} rect=(${w.x},${w.y} ${w.w}x${w.h}) minimized=${w.minimized}`);
    }
    for (const [deck, tr] of Object.entries(sum.trackSummaries)) {
      console.log(`Track deck ${Number(deck) + 1}     : conf=${tr.confidence} dur=${tr.durationSec}s beats=${tr.beats} mood=${tr.mood} phrases=${tr.phrases} cues=${tr.cues} wave=${tr.wavePts} perBeat=${tr.perBeat}`);
    }
    const au = sum.audio;
    const rateErrPct = au.sampleRate > 0 ? ((au.effRateWall - au.sampleRate) / au.sampleRate) * 100 : 0;
    console.log(`Audio continuity : pkts=${au.packets} frames=${au.frames} effRateWall=${au.effRateWall.toFixed(2)}Hz (${rateErrPct >= 0 ? '+' : ''}${rateErrPct.toFixed(4)}%) effRateCap=${au.effRateCap.toFixed(2)}Hz seqGaps=${au.seqGaps} discont=${au.discontinuities} silent=${au.silentPackets} peak=${au.peak.toFixed(4)}`);
    console.log(`Audio jitter     : arrivalMean=${au.arrivalMeanMs.toFixed(2)}ms arrivalJitterP95=${au.arrivalJitterP95Ms.toFixed(2)}ms arrivalMax=${au.arrivalMaxMs.toFixed(2)}ms | capDeltaMean=${au.captureDeltaMeanMs.toFixed(2)}ms capJitterP95=${au.captureJitterP95Ms.toFixed(3)}ms capMaxGap=${au.captureMaxGapMs.toFixed(2)}ms`);
    if (rtts.length) {
      const avgRtt = rtts.reduce((a, b) => a + b, 0) / rtts.length;
      console.log(`Ping RTT         : count=${rtts.length} mean=${avgRtt.toFixed(2)}ms p95=${percentile(rtts, 0.95).toFixed(2)}ms max=${Math.max(...rtts).toFixed(2)}ms`);
    }
    if (startMetrics && endMetrics) {
      const cpuPctOneCore = ((endMetrics.cpuMs - startMetrics.cpuMs) / (elapsedSec * 1000)) * 100;
      const startMb = startMetrics.wsBytes / (1024 * 1024);
      const endMb = endMetrics.wsBytes / (1024 * 1024);
      const privStartMb = startMetrics.privBytes / (1024 * 1024);
      const privEndMb = endMetrics.privBytes / (1024 * 1024);
      console.log(`Bridge resources : cpu=${cpuPctOneCore.toFixed(2)}% of 1 core | workingSet=${startMb.toFixed(1)}MB -> ${endMb.toFixed(1)}MB | private=${privStartMb.toFixed(1)}MB -> ${privEndMb.toFixed(1)}MB`);
    }
    if (stderrLog.length > 0) {
      console.log(`Bridge stderr    : ${stderrLog.slice(0, 10).join(' | ')}`);
    }

    if (sum.errors.length > 0) {
      console.error(`VALIDATION FAILED (${sum.errors.length} errors):`);
      for (const e of sum.errors) console.error('  -', e);
      process.exitCode = 1;
    } else {
      console.log('VALIDATION PASSED (0 protocol errors)');
    }
  } finally {
    if (child) {
      // Close stdin to verify clean stdin-EOF exit!
      const exitedCleanly = new Promise(resolveExit => {
        const killTimer = setTimeout(() => {
          try { child.kill(); } catch {}
          resolveExit({ clean: false, code: null });
        }, 4000);
        child.once('exit', code => {
          clearTimeout(killTimer);
          resolveExit({ clean: true, code });
        });
      });
      try { child.stdin.end(); } catch {}
      const exitRes = await exitedCleanly;
      console.log(`Bridge exit      : clean=${exitRes.clean} code=${exitRes.code}`);
      if (!exitRes.clean || exitRes.code !== 0) process.exitCode = 1;
    }
  }
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
