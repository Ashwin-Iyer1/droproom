#!/usr/bin/env node
/**
 * Screenshots and GPU timings of the dev harness, on the real GPU, with one browser launch.
 *
 *   node tools/shot.mjs --mods lights --t 20,40,45.2,60 --cam pov --out tests/shots/lights
 *   node tools/shot.mjs --mods crowd,lights --t 48 --cam pov,crowd --size 1920x1080 --bench 120 --out tests/shots/mix
 *
 * --size WxH (default 1600x900)   --guide 1 (grey stand-ins)   --query "count=600&q=low" (extra harness params)
 * --app "demo=1" opens the real app (index.html) instead of the harness and takes pictures after --t seconds each.
 *   With --beats 158,160.2,168 it waits for those beats of the demo track instead ("demo=1&beat=150" starts it at beat 150),
 *   --eval "js expression" runs in the page before each picture and prints the result (window.__droproom = {brain, stage}),
 *   --keys "Digit2" presses keys first, and the frame times between two pictures are printed.
 * Writes <out>-<cam>-t<t>.png and prints console errors, module faults and timings. Exit code 1 if a module failed.
 */
import { openBrowser } from './browser.mjs';
import { createServer } from 'vite';
import { mkdirSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';

const args = {};
for (let i = 2; i < process.argv.length; i += 2) args[process.argv[i].replace(/^--/, '')] = process.argv[i + 1];
const times = String(args.t ?? '48').split(',').map(Number);
const cams = String(args.cam ?? 'pov').split(',');
const [w, h] = String(args.size ?? '1600x900').split('x').map(Number);
const out = resolve(args.out ?? 'tests/shots/shot');
mkdirSync(dirname(out), { recursive: true });

const root = resolve(import.meta.dirname, '..');
const cacheDir = join(tmpdir(), `droproom-vite-${process.pid}`);
const started = Date.now();
const server = await createServer({ root, cacheDir, logLevel: 'error', server: { host: '127.0.0.1', port: 5200 + (process.pid % 2000), strictPort: false, hmr: false, watch: null } });
await server.listen();
const { port } = server.httpServer.address();

const browser = await openBrowser('--enable-gpu', '--disable-frame-rate-limit', '--disable-gpu-vsync', '--hide-scrollbars');
let failed = false;
try {
  const page = await browser.newPage({ viewport: { width: w, height: h }, deviceScaleFactor: 1 });
  page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') console.log(`[page ${m.type()}] ${m.text().slice(0, 1500)}`); });
  page.on('pageerror', (e) => { failed = true; console.log(`[page crash] ${e.stack ?? e}`); });
  if (args.app !== undefined) {
    await page.goto(`http://127.0.0.1:${port}/index.html?${args.app}`);
    const beats = args.beats ? String(args.beats).split(',').map(Number) : null;
    await page.waitForFunction(() => performance.getEntriesByName('first frame').length > 0, null, { timeout: 90000 });
    console.log('start-up ms', await page.evaluate(() => performance.getEntriesByType('measure').map((m) => `${m.name} ${Math.round(m.duration)}`).join(', ')));
    await page.evaluate(() => {
      const f = (window.__frames = { list: [], last: 0 });
      const tick = (t) => { if (f.last) f.list.push(t - f.last); f.last = t; requestAnimationFrame(tick); };
      requestAnimationFrame(tick);
    });
    let waited = 0;
    for (const t of beats ?? times) {
      if (beats) await page.waitForFunction((b) => (window.__droproom?.brain.decks[0].gridBeat() ?? -1) >= b, t, { timeout: 90000, polling: 'raf' });
      else await page.waitForTimeout(Math.max(0, t - waited) * 1000);
      waited = t;
      if (args.keys && t === (beats ?? times)[0]) for (const k of String(args.keys).split(',')) await page.keyboard.press(k);
      if (args.eval) { console.log('eval', JSON.stringify(await page.evaluate(args.eval))); await page.waitForTimeout(120); }
      const file = `${out}-${beats ? 'b' : 't'}${t}.png`;
      const s = await page.evaluate(() => {
        const list = window.__frames.list.splice(0).sort((a, b) => a - b);
        const ms = (q) => (list.length ? Number(list[Math.min(list.length - 1, Math.floor(list.length * q))].toFixed(1)) : null);
        const b = window.__droproom?.brain;
        const r = (v) => (typeof v === 'number' ? Number(v.toFixed(2)) : v);
        const { section, beat, bpm, dropIn, energy, hype, level, bassCut } = b?.state ?? {};
        return { section, beat: r(beat), trackBeat: r(b?.decks[0].gridBeat()), bpm: r(bpm), dropIn: r(dropIn), energy: r(energy), hype: r(hype), level: r(level), bassCut: r(bassCut), frames: list.length, median: ms(0.5), p95: ms(0.95), worst: ms(1) };
      });
      await page.screenshot({ path: file });
      await page.evaluate(() => { window.__frames.list.length = 0; window.__frames.last = 0; });
      console.log(`wrote ${file}`, JSON.stringify(s));
    }
    await browser.close(); await server.close(); rmSync(cacheDir, { recursive: true, force: true });
    process.exit(failed ? 1 : 0);
  }
  const params = new URLSearchParams(args.query ?? '');
  params.set('freeze', '1'); params.set('t', String(times[0])); params.set('cam', cams[0]);
  if (args.mods) params.set('mods', args.mods);
  if (args.guide) params.set('guide', args.guide);
  await page.goto(`http://127.0.0.1:${port}/dev.html?${params}`);
  await page.waitForFunction('window.__shotReady === true', null, { timeout: Number(args.timeout ?? 120000) });
  console.log(`loaded in ${((Date.now() - started) / 1000).toFixed(1)}s on ${await page.evaluate(() => { const g = document.createElement('canvas').getContext('webgl2'); const e = g?.getExtension('WEBGL_debug_renderer_info'); return e ? g.getParameter(e.UNMASKED_RENDERER_WEBGL) : 'unknown GPU'; })}`);
  for (const cam of cams) for (const t of times) {
    await page.evaluate(([tt, c]) => window.__seek(tt, c), [t, cam]);
    const file = `${out}-${cam}-t${t}.png`;
    await page.screenshot({ path: file });
    console.log(`wrote ${file}`);
  }
  if (args.bench) console.log('bench', JSON.stringify(await page.evaluate((n) => window.__bench(n), Number(args.bench))));
  const faults = await page.evaluate(() => window.__faults ?? []);
  if (faults.length) { failed = true; console.log('FAULTS\n' + faults.join('\n')); }
} finally {
  await browser.close();
  await server.close();
  rmSync(cacheDir, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
