#!/usr/bin/env node
/**
 * What comes out of the speakers? Measures every AudioContext of the real app (music of the demo decks, crowd) while the demo set plays.
 *   node tools/sound-levels.mjs [--from 150] [--beats 40] [--every 2]
 * dB full scale, per `--every` beats: loudness (rms) and highest peak. A peak above 0 dB would be distorted.
 */
import { openBrowser } from './browser.mjs';
import { createServer } from 'vite';
import { rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';

const args = {};
for (let i = 2; i < process.argv.length; i += 2) args[process.argv[i].replace(/^--/, '')] = process.argv[i + 1];
const from = Number(args.from ?? 150), beats = Number(args.beats ?? 40), every = Number(args.every ?? 2);
const cacheDir = join(tmpdir(), `droproom-vite-${process.pid}`);
const server = await createServer({ root: resolve(import.meta.dirname, '..'), cacheDir, logLevel: 'error', server: { host: '127.0.0.1', port: 5200 + (process.pid % 2000), hmr: false, watch: null } });
await server.listen();
const browser = await openBrowser();
try {
  const page = await browser.newPage({ viewport: { width: 960, height: 540 } });
  page.on('pageerror', (e) => console.log(`[page crash] ${e.stack ?? e}`));
  await page.addInitScript(() => {
    const taps = (window.__taps = new Map());
    const connect = AudioNode.prototype.connect;
    AudioNode.prototype.connect = function (to, ...rest) {
      if (to === this.context.destination && !(this instanceof AnalyserNode)) {
        let tap = taps.get(this.context);
        if (!tap) { const node = this.context.createAnalyser(); node.fftSize = 32768; tap = { node, data: new Float32Array(32768) }; taps.set(this.context, tap); }
        connect.call(this, tap.node);
      }
      return connect.call(this, to, ...rest);
    };
  });
  await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/index.html?demo=1&beat=${from}`);
  await page.waitForFunction(() => (window.__droproom?.brain.decks[0].gridBeat() ?? -1) > 0, null, { timeout: 60000 });
  await page.evaluate((every) => {
    const out = (window.__sound = []);
    let next = 0;
    const events = [];
    const m = window.__droproom.stage.modules[0], f = m.onEvent;
    m.onEvent = function (e, ...r) { if (e.type !== 'beat' && e.type !== 'bar') events.push(e.type); return f?.call(this, e, ...r); };
    const look = () => {
      const { brain } = window.__droproom, b = Math.max(...brain.decks.map((d) => (d.playing ? d.gridBeat() ?? 0 : 0)));
      const beat = brain.state.beat;
      if (beat >= next) {
        next = Math.floor(beat / every) * every + every;
        out.push({ b, section: brain.state.section, events: events.splice(0).join(' '), decks: brain.decks.map((d) => (d.playing ? `${(d.gridBeat() ?? 0).toFixed(0)}@${d.raw.fader.toFixed(2)}` : '-')).join(' '), levels: [...window.__taps.values()].map(({ node, data }) => {
          node.getFloatTimeDomainData(data);
          let sum = 0, peak = 0;
          for (const v of data) { sum += v * v; peak = Math.max(peak, Math.abs(v)); }
          return [10 * Math.log10(sum / data.length + 1e-12), 20 * Math.log10(peak + 1e-9)];
        }) });
      }
      requestAnimationFrame(look);
    };
    look();
  }, every);
  await page.waitForTimeout((beats * 60000) / 126);
  const rows = await page.evaluate(() => window.__sound);
  console.log('beat   section     decks              ' + 'rms / peak of every output (dB)');
  for (const r of rows) console.log(`${r.b.toFixed(1).padStart(6)} ${r.section.padEnd(10)} ${r.decks.padEnd(18)} ${r.levels.map(([a, b]) => `${a.toFixed(0).padStart(4)} /${b.toFixed(1).padStart(6)}`).join('   ')}   ${r.events}`);
} finally { await browser.close(); await server.close(); rmSync(cacheDir, { recursive: true, force: true }); }
