#!/usr/bin/env node
/**
 * How bright is the crowd, beat by beat, in the real app? Measures every frame of the demo set.
 *   node tools/light-levels.mjs [--from 318] [--beats 34] [--size 1280x720] [--area 0.1,0.42,0.9,0.68] [--calm 1 (reduced flashing)]
 *        [--colors "#ff7a00,#ff0014" (the DJ's own light colors)] [--quiet 1]
 * Prints one line per beat: the brightest and the darkest moment of each half beat (0..255, sRGB) in the part of the picture given by --area.
 * At the end: flashes per second as WCAG 2.3.1 counts them (relative luminance up and down by 0.1 or more), the worst of 12 picture tiles.
 */
import { openBrowser } from './browser.mjs';
import { createServer } from 'vite';
import { rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';

const args = {};
for (let i = 2; i < process.argv.length; i += 2) args[process.argv[i].replace(/^--/, '')] = process.argv[i + 1];
const from = Number(args.from ?? 318), beats = Number(args.beats ?? 34);
const [width, height] = String(args.size ?? '1280x720').split('x').map(Number);
const area = String(args.area ?? '0.1,0.42,0.9,0.68').split(',').map(Number);
const cacheDir = join(tmpdir(), `droproom-vite-${process.pid}`);
const server = await createServer({ root: resolve(import.meta.dirname, '..'), cacheDir, logLevel: 'error', server: { host: '127.0.0.1', port: 5200 + (process.pid % 2000), hmr: false, watch: null } });
await server.listen();
const browser = await openBrowser();
try {
  const page = await browser.newPage({ viewport: { width, height } });
  await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/index.html?demo=1&beat=${from}`);
  await page.waitForFunction(() => performance.getEntriesByName('first frame').length > 0, null, { timeout: 90000 });
  await page.evaluate(([area, calm, colors]) => {
    if (colors) window.__droproom.brain.setColors({ id: 'test', name: 'Test', from: colors[0], to: colors[1] });
    if (calm) { window.__droproom.stage.ctx.quality.reduceFlashing = true; window.__droproom.stage.qualityChanged(); }
    const { stage, brain } = window.__droproom, canvas = document.querySelector('#stage');
    const small = new OffscreenCanvas(96, 54), c = small.getContext('2d', { willReadFrequently: true });
    const out = (window.__levels = []);
    const linear = Array.from({ length: 256 }, (_, v) => { v /= 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; });
    const x = Math.round(area[0] * 96), y = Math.round(area[1] * 54), w = Math.round((area[2] - area[0]) * 96), h = Math.round((area[3] - area[1]) * 54);
    const render = stage.pipeline.render;
    stage.pipeline.render = function (...a) {
      render.apply(this, a);
      c.drawImage(canvas, 0, 0, 96, 54);
      const all = c.getImageData(0, 0, 96, 54).data;
      let sum = 0;
      for (let j = y; j < y + h; j++) for (let i = x; i < x + w; i++) { const k = (j * 96 + i) * 4; sum += 0.2126 * all[k] + 0.7152 * all[k + 1] + 0.0722 * all[k + 2]; }
      const tiles = new Array(12).fill(0);
      for (let j = 0; j < 54; j++) for (let i = 0; i < 96; i++) { const k = (j * 96 + i) * 4; tiles[Math.floor(j / 18) * 4 + Math.floor(i / 24)] += (0.2126 * linear[all[k]] + 0.7152 * linear[all[k + 1]] + 0.0722 * linear[all[k + 2]]) / 432; }
      out.push([brain.decks[0].gridBeat() ?? -1, sum / (w * h), brain.state.section, performance.now(), tiles]);
    };
  }, [area, Boolean(args.calm), args.colors ? args.colors.split(',') : null]);
  await page.waitForFunction((end) => (window.__droproom.brain.decks[0].gridBeat() ?? 0) > end, from + beats, { timeout: 60000 });
  const levels = await page.evaluate(() => window.__levels);
  const q = (l, p) => l.length ? [...l].sort((a, b) => a - b)[Math.min(l.length - 1, Math.floor(p * l.length))] : 0;
  for (let b = Math.ceil(from); b < from + beats; b++) {
    const half = [0, 0.5].map((o) => levels.filter((l) => l[0] >= b + o && l[0] < b + o + 0.5).map((l) => l[1]));
    const section = levels.find((l) => l[0] >= b)?.[2] ?? '';
    if (!args.quiet) console.log(`${String(b).padStart(4)} ${section.padEnd(9)} ${half.map((l) => `${q(l, 0.05).toFixed(0).padStart(3)}–${q(l, 0.95).toFixed(0).padStart(3)}`).join('   ')}  ${'#'.repeat(Math.round(q(half[0], 0.95) / 3))}`);
  }
  const drop = levels.filter((l) => l[2] === 'drop').map((l) => l[1]);
  // a flash = up and down again by at least 0.1, the darker side below 0.8
  let worst = 0, worstAt = 0;
  for (let tile = 0; tile < 12; tile++) {
    const flashes = [];
    let low = Infinity, high = -Infinity, rising = null;
    for (const l of levels) {
      const v = l[4][tile];
      low = Math.min(low, v); high = Math.max(high, v);
      if (rising !== true && v - low >= 0.1 && low < 0.8) { rising = true; high = v; flashes.push(l[3]); }
      else if (rising !== false && high - v >= 0.1) { rising = false; low = v; }
    }
    for (let i = 0; i < flashes.length; i++) { let n = 1; while (i + n < flashes.length && flashes[i + n] - flashes[i] < 1000) n++; if (n > worst) { worst = n; worstAt = levels.find((l) => l[3] >= flashes[i])[0]; } }
  }
  console.log(`${levels.length} frames, at most ${worst} flashes within one second${worst ? ` (from beat ${worstAt.toFixed(1)})` : ''}`);
  if (drop.length) console.log(`drop: median ${q(drop, 0.5).toFixed(0)}, bright quarter above ${q(drop, 0.75).toFixed(0)}, dark quarter below ${q(drop, 0.25).toFixed(0)}`);
} finally { await browser.close(); await server.close(); rmSync(cacheDir, { recursive: true, force: true }); }
