#!/usr/bin/env node
/**
 * Runs the real desktop app (Electron + bridge) for a moment, takes pictures and prints what it hears and sees.
 *   npm run build:web && npm run build:electron && npm run build:bridge      (once, or after changes)
 *   node tools/desktop-shot.mjs --query "live=1" --t 6,12 --out tests/shots/desk
 * --exe release/Droproom/Droproom.exe tests the packaged app instead (packaged with: node tools/release.mjs --fuses 0).
 * The window opens behind the other windows without taking the focus, so a running rekordbox is not disturbed.
 */
import { _electron } from 'playwright-core';
import electronPath from 'electron';
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

const args = {};
for (let i = 2; i < process.argv.length; i += 2) args[process.argv[i].replace(/^--/, '')] = process.argv[i + 1];
const times = String(args.t ?? '8').split(',').map(Number);
const out = resolve(args.out ?? 'tests/shots/desk');
mkdirSync(dirname(out), { recursive: true });

const app = await _electron.launch({ executablePath: args.exe ? resolve(args.exe) : electronPath, args: args.exe ? [] : [resolve(import.meta.dirname, '..')], env: { ...process.env, DROPROOM_TEST: args.query ?? 'test=1' } });
app.process().stderr.on('data', (d) => { const t = String(d); if (/bridge|error/i.test(t)) process.stdout.write(`[main] ${t}`); });
try {
  const page = await app.firstWindow();
  page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') console.log(`[page ${m.type()}] ${m.text().slice(0, 600)}`); });
  page.on('pageerror', (e) => console.log(`[page crash] ${e.stack ?? e}`));
  const start = Date.now();
  for (const t of times) {
    await new Promise((r) => setTimeout(r, Math.max(0, t * 1000 - (Date.now() - start))));
    const state = await page.evaluate(async () => {
      const b = window.__droproom?.brain;
      const frames = await new Promise((done) => { let n = 0; const t0 = performance.now(); const f = () => { n++; if (performance.now() - t0 > 1000) done(n); else requestAnimationFrame(f); }; requestAnimationFrame(f); });
      const g = document.createElement('canvas').getContext('webgl2');
      const e = g?.getExtension('WEBGL_debug_renderer_info');
      const checks = [...document.querySelectorAll('.check')].map((c) => c.textContent);
      if (!b) return { frames, checks };
      const { section, beat, bpm, dropIn, energy, level, bassCut, filter, decks } = b.state;
      return {
        fps: frames, gpu: e ? g.getParameter(e.UNMASKED_RENDERER_WEBGL) : null, decksKnown: b.decksKnown, laptop: !!window.__droproom.stage.ctx.media.laptop,
        section, beat: beat?.toFixed(2), bpm: bpm?.toFixed(2), dropIn, energy: energy?.toFixed(2), level: level?.toFixed(2), bassCut: bassCut?.toFixed(2), filter: filter?.toFixed(2),
        decks: decks.map((d) => ({ loaded: d.loaded, playing: d.playing, bpm: d.bpm, pos: d.positionSec?.toFixed(1), fader: d.fader, audible: d.audible?.toFixed(2), titleLength: d.title.length })), checks,
      };
    });
    const file = `${out}-t${t}.png`;
    await page.screenshot({ path: file, timeout: 15000 });
    console.log(`wrote ${file}`, JSON.stringify(state));
  }
} finally {
  await app.close();
}
