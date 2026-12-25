#!/usr/bin/env node
/**
 * Render the 90-second SimShow simulated set through the REAL Web Audio CrowdAudioEngine
 * using OfflineAudioContext in headless Chrome (playwright-core).
 *
 * Usage:
 *   node tools/crowdaudio/render_sim.mjs --out <output.wav> [--trace <trace.json>]
 */
import { chromium } from 'playwright-core';
import { createServer } from 'vite';
import { createWriteStream, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { testPort } from '../browser.mjs';

const args = {};
for (let i = 2; i < process.argv.length; i += 2) {
  args[process.argv[i].replace(/^--/, '')] = process.argv[i + 1];
}

const outWav = resolve(args.out ?? 'tools/crowdaudio/sim_render.wav');
const outTrace = args.trace ? resolve(args.trace) : null;
mkdirSync(dirname(outWav), { recursive: true });
if (outTrace) mkdirSync(dirname(outTrace), { recursive: true });

const root = resolve(import.meta.dirname, '..', '..');
const cacheDir = join(tmpdir(), `droproom-crowdaudio-vite-${process.pid}`);

const HTML_PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><link rel="icon" href="data:,"><title>CrowdAudio Offline Render</title></head>
<body>
<script type="module">
import { SimShow } from '/src/dev/sim-show.ts';
import { CrowdAudioEngine } from '/src/crowdaudio/index.ts';

window.__renderCrowdSim = async (durationSec = 92) => {
  const sr = 48000;
  const offline = new OfflineAudioContext(2, Math.round(sr * durationSec), sr);
  const engine = new CrowdAudioEngine('/assets/', {
    context: offline,
    seed: 20260401,
    allowOfflineScheduling: true,
  });

  await engine.start();

  const sim = new SimShow();
  const dt = 1 / 60;
  const eventLog = [];
  const totalFrames = Math.round(90 / dt);

  for (let frame = 0; frame < totalFrames; frame++) {
    const events = sim.update(dt);
    const now = sim.state.time;
    engine.setOfflineTime(now);
    for (const ev of events) {
      if (ev.type !== 'beat' && ev.type !== 'bar' && ev.type !== 'phrase') {
        eventLog.push({ type: ev.type, time: Number(ev.time.toFixed(4)), beat: Number(ev.beat.toFixed(3)), strength: ev.strength });
      }
      engine.onEvent(ev, sim.state);
    }
    engine.update(sim.state);
  }

  // Gentle fade-out after 90 s set end
  engine.setOfflineTime(90.05);
  engine.setVolume(0);

  const rendered = await offline.startRendering();
  const chL = rendered.getChannelData(0);
  const chR = rendered.getChannelData(1);
  const n = rendered.length;

  let peak = 0;
  let clipped = 0;
  for (let i = 0; i < n; i++) {
    const al = Math.abs(chL[i]);
    const ar = Math.abs(chR[i]);
    if (al > peak) peak = al;
    if (ar > peak) peak = ar;
    if (al >= 0.9999 || ar >= 0.9999) clipped++;
  }

  // Stream 16-bit interleaved PCM in 0.5M-sample chunks (~2 MB each)
  const chunkSamples = 250000;
  for (let offset = 0; offset < n; offset += chunkSamples) {
    const count = Math.min(chunkSamples, n - offset);
    const buf = new ArrayBuffer(count * 4);
    const view = new DataView(buf);
    for (let i = 0; i < count; i++) {
      const l = Math.max(-1, Math.min(1, chL[offset + i]));
      const r = Math.max(-1, Math.min(1, chR[offset + i]));
      view.setInt16(i * 4, Math.round(l * 32767), true);
      view.setInt16(i * 4 + 2, Math.round(r * 32767), true);
    }
    const bytes = new Uint8Array(buf);
    let bin = '';
    const step = 0x8000;
    for (let j = 0; j < bytes.length; j += step) {
      bin += String.fromCharCode(...bytes.subarray(j, j + step));
    }
    await window.__pushPcmChunk(btoa(bin));
  }

  engine.dispose();
  return {
    sampleRate: sr,
    channels: 2,
    samples: n,
    durationSec: n / sr,
    peak,
    peakDb: 20 * Math.log10(Math.max(peak, 1e-12)),
    clippedSamples: clipped,
    events: eventLog,
  };
};
</script>
</body></html>`;

const server = await createServer({
  root,
  cacheDir,
  logLevel: 'error',
  server: { host: '127.0.0.1', port: testPort, strictPort: false, hmr: false, watch: null },
  plugins: [
    {
      name: 'crowdaudio-offline-page',
      configureServer(srv) {
        srv.middlewares.use((req, res, next) => {
          if (req.url === '/__crowdaudio_offline.html') {
            res.statusCode = 200;
            res.setHeader('Content-Type', 'text/html; charset=utf-8');
            res.end(HTML_PAGE);
            return;
          }
          next();
        });
      },
    },
  ],
});

await server.listen();
const { port } = server.httpServer.address();

const browser = await chromium.launch({
  channel: 'chrome',
  headless: true,
  args: ['--autoplay-policy=no-user-gesture-required', '--mute-audio'],
});

const pcmChunks = [];
let failed = false;

try {
  const page = await browser.newPage();
  page.on('console', (m) => {
    if (m.type() === 'error' || m.type() === 'warning') {
      console.log(`[page ${m.type()}] ${m.text().slice(0, 1000)}`);
    }
  });
  page.on('pageerror', (e) => {
    failed = true;
    console.error('[page error]', e.stack ?? e);
  });

  await page.exposeFunction('__pushPcmChunk', (b64) => {
    pcmChunks.push(Buffer.from(b64, 'base64'));
  });

  await page.goto(`http://127.0.0.1:${port}/__crowdaudio_offline.html`);
  const summary = await page.evaluate(() => window.__renderCrowdSim(92));

  // Assemble standard 44-byte WAV header + streamed PCM chunks
  const dataBytes = pcmChunks.reduce((acc, b) => acc + b.length, 0);
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + dataBytes, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(2, 22); // stereo
  header.writeUInt32LE(summary.sampleRate, 24);
  header.writeUInt32LE(summary.sampleRate * 4, 28);
  header.writeUInt16LE(4, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(dataBytes, 40);

  await new Promise((resolveWrite, rejectWrite) => {
    const ws = createWriteStream(outWav);
    ws.on('error', rejectWrite);
    ws.on('finish', resolveWrite);
    ws.write(header);
    for (const c of pcmChunks) ws.write(c);
    ws.end();
  });

  if (outTrace) {
    writeFileSync(outTrace, JSON.stringify(summary, null, 2), 'utf-8');
  }

  console.log(
    `Rendered ${summary.durationSec.toFixed(2)}s -> ${outWav} | Peak=${summary.peakDb.toFixed(2)} dBFS | Clipped=${summary.clippedSamples} | Events=${summary.events.length}`,
  );
} finally {
  await browser.close();
  await server.close();
  rmSync(cacheDir, { recursive: true, force: true });
}

process.exit(failed ? 1 : 0);
