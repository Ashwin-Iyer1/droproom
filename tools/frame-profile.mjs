#!/usr/bin/env node
/**
 * Where does frame time go in the real app?
 *   node tools/frame-profile.mjs [--query "demo=1&beat=150"] [--seconds 12 | --until 200 (a beat of the demo track)] [--size 1600x900 (real pixels)] [--scale 2 (of them per point)]
 *        [--quality low|medium|high|ultra] [--vsync 1 (like a screen, else as fast as it can)] [--alloc 1] [--brief 1 (one line)]
 * `gpu` is the time the graphics card works on one picture. Measure with nothing else running, and a laptop on battery and on mains.
 */
import { openBrowser } from './browser.mjs';
import { createServer } from 'vite';
import { rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';

const args = {};
for (let i = 2; i < process.argv.length; i += 2) args[process.argv[i].replace(/^--/, '')] = process.argv[i + 1];
const [width, height] = String(args.size ?? '1600x900').split('x').map(Number), scale = Number(args.scale ?? 1);
const cacheDir = join(tmpdir(), `droproom-vite-${process.pid}`);
const server = await createServer({ root: resolve(import.meta.dirname, '..'), cacheDir, logLevel: 'error', server: { host: '127.0.0.1', port: 5200 + (process.pid % 2000), hmr: false, watch: null } });
await server.listen();
const browser = await openBrowser('--enable-precise-memory-info', ...(args.vsync ? [] : ['--disable-frame-rate-limit', '--disable-gpu-vsync']));
try {
  const page = await browser.newPage({ viewport: { width: Math.round(width / scale), height: Math.round(height / scale) }, deviceScaleFactor: scale });
  if (args.quality) await page.addInitScript((quality) => { localStorage.setItem('droproom.settings.v1', JSON.stringify({ quality, version: 2 })); }, args.quality);
  await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/index.html?${args.query ?? 'demo=1&beat=150'}`);
  await page.waitForFunction(() => performance.getEntriesByName('first frame').length > 0, null, { timeout: 90000 });
  await page.evaluate(() => {
    const { stage, brain } = window.__droproom;
    const rec = (window.__rec = { frames: [], now: {} });
    const wrap = (obj, key, name) => { const f = obj[key]; obj[key] = function (...a) { const t = performance.now(); try { return f.apply(this, a); } finally { rec.now[name] = (rec.now[name] ?? 0) + performance.now() - t; } }; };
    wrap(brain, 'update', 'brain');
    for (const m of stage.modules) { wrap(m, 'update', m.name); if (m.onEvent) wrap(m, 'onEvent', `${m.name}.event`); }
    wrap(stage.lighting, 'commit', 'pool'); wrap(stage.pipeline, 'render', 'draw');
    // the answer of the graphics card comes a few pictures later
    const g = stage.renderer.getContext(), timer = g.getExtension('EXT_disjoint_timer_query_webgl2'), open = [], spare = [], render = stage.render;
    if (timer) stage.render = function (...a) {
      const q = spare.pop() ?? g.createQuery();
      g.beginQuery(timer.TIME_ELAPSED_EXT, q);
      render.apply(this, a);
      g.endQuery(timer.TIME_ELAPSED_EXT);
      open.push([q, rec.frames.length]);
      const bad = g.getParameter(timer.GPU_DISJOINT_EXT);
      while (open.length && g.getQueryParameter(open[0][0], g.QUERY_RESULT_AVAILABLE)) { const [done, frame] = open.shift(); if (!bad && rec.frames[frame]) rec.frames[frame].gpu = g.getQueryParameter(done, g.QUERY_RESULT) / 1e6; spare.push(done); }
    };
    let last = 0;
    const tick = (t) => { if (last) rec.frames.push({ dt: t - last, beat: brain.state.beat, track: brain.decks[0].gridBeat() ?? -1, section: brain.state.section, heap: performance.memory?.usedJSHeapSize ?? 0, ...rec.now }); rec.now = {}; last = t; requestAnimationFrame(tick); };
    requestAnimationFrame(tick);
    const long = (window.__long = []);
    new PerformanceObserver((l) => { for (const e of l.getEntries()) long.push([Math.round(e.startTime), Math.round(e.duration)]); }).observe({ entryTypes: ['longtask'] });
  });
  // --alloc 1: which functions create garbage
  const cdp = args.alloc ? await page.context().newCDPSession(page) : null;
  if (cdp) await cdp.send('HeapProfiler.startSampling', { samplingInterval: 8192, includeObjectsCollectedByMajorGC: true, includeObjectsCollectedByMinorGC: true });
  if (args.until) await page.waitForFunction((b) => (window.__droproom.brain.decks[0].gridBeat() ?? -1) >= b, Number(args.until), { timeout: 180000, polling: 250 });
  else await page.waitForTimeout(Number(args.seconds ?? 12) * 1000);
  if (cdp) {
    const { profile } = await cdp.send('HeapProfiler.stopSampling');
    const sums = new Map();
    const walk = (n) => { const f = n.callFrame, k = `${f.functionName || '(anonymous)'}  ${f.url.replace(/^.*?\/(src|node_modules|@fs)\//, '$1/').replace(/\?.*$/, '')}:${f.lineNumber + 1}`; sums.set(k, (sums.get(k) ?? 0) + n.selfSize); n.children.forEach(walk); };
    walk(profile.head);
    const total = [...sums.values()].reduce((a, b) => a + b, 0);
    const count = await page.evaluate(() => window.__rec.frames.length);
    console.log(`allocated ${(total / 1e6).toFixed(0)} MB in ${count} frames = ${(total / count / 1024).toFixed(0)} KB per frame; biggest:`);
    for (const [k, v] of [...sums].sort((a, b) => b[1] - a[1]).slice(0, 16)) console.log(`${(v / count / 1024).toFixed(1).padStart(8)} KB/frame  ${k.slice(0, 150)}`);
  }
  const { frames, long } = await page.evaluate(() => ({ frames: window.__rec.frames, long: window.__long }));
  const names = [...new Set(frames.flatMap((f) => Object.keys(f)))].filter((n) => !['beat', 'track', 'section', 'heap'].includes(n));
  const q = (list, p) => { const s = list.slice().sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(s.length * p))] ?? 0; };
  const drawn = await page.evaluate(() => { const { stage } = window.__droproom, q = stage.ctx.quality; return `${stage.pipeline.width}x${stage.pipeline.height}, ${q.msaa}x MSAA, ${q.crowdCount} people, ${q.preset}`; });
  const line = (name, list) => { const dt = list.map((f) => f.dt), gpu = list.filter((f) => f.gpu > 0).map((f) => f.gpu); return `${name.padEnd(10)} ${(1000 * dt.length / dt.reduce((a, b) => a + b, 0)).toFixed(1).padStart(6)} per second, frame ${q(dt, 0.5).toFixed(1).padStart(5)} / ${q(dt, 0.95).toFixed(1).padStart(5)} / ${q(dt, 0.99).toFixed(1).padStart(5)} ms, gpu ${q(gpu, 0.5).toFixed(1).padStart(5)} / ${q(gpu, 0.95).toFixed(1).padStart(5)} / ${q(gpu, 0.99).toFixed(1).padStart(5)} ms`; };
  console.log(`${frames.length} frames at ${width}x${height}, drawn at ${drawn}`);
  // half, 95 and 99 of 100 frames were at least this fast
  console.log(line('all', frames));
  for (const s of [...new Set(frames.map((f) => f.section))]) console.log(line(s, frames.filter((f) => f.section === s)));
  if (!args.brief) {
    console.log('part'.padEnd(16), 'p50'.padStart(7), 'p95'.padStart(7), 'p99'.padStart(7), 'max'.padStart(7));
    for (const n of names) { const l = frames.map((f) => f[n] ?? 0); console.log(n.padEnd(16), ...[0.5, 0.95, 0.99, 1].map((p) => q(l, p).toFixed(2).padStart(7))); }
    const slow = frames.filter((f) => f.dt > 25);
    console.log(`${slow.length} frames over 25 ms; long tasks: ${long.length}, longest ${Math.max(0, ...long.map((l) => l[1]))} ms`);
    for (const f of slow.slice(0, 14)) console.log(JSON.stringify(Object.fromEntries(Object.entries(f).filter(([k, v]) => k !== 'heap' && v > 0.6).map(([k, v]) => [k, Number(v.toFixed(1))]))));
    let drops = 0; for (let i = 1; i < frames.length; i++) if (frames[i].heap < frames[i - 1].heap - 1e6) drops++;
    console.log(`garbage collections seen: ${drops}, heap ${(frames.at(-1).heap / 1e6).toFixed(0)} MB, new memory per frame ${(frames.reduce((n, f, i) => n + (i && f.heap > frames[i - 1].heap ? f.heap - frames[i - 1].heap : 0), 0) / frames.length / 1024).toFixed(0)} KB`);
  }
} finally { await browser.close(); await server.close(); rmSync(cacheDir, { recursive: true, force: true }); }
