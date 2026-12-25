#!/usr/bin/env node
/** Where does frame time go in the real app?   node tools/frame-profile.mjs [--query "demo=1&beat=150"] [--seconds 12] [--size 1600x900] [--alloc 1] [--vsync 1] */
import { openBrowser } from './browser.mjs';
import { createServer } from 'vite';
import { rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';

const args = {};
for (let i = 2; i < process.argv.length; i += 2) args[process.argv[i].replace(/^--/, '')] = process.argv[i + 1];
const [width, height] = String(args.size ?? '1600x900').split('x').map(Number);
const cacheDir = join(tmpdir(), `droproom-vite-${process.pid}`);
const server = await createServer({ root: resolve(import.meta.dirname, '..'), cacheDir, logLevel: 'error', server: { host: '127.0.0.1', port: 5200 + (process.pid % 2000), hmr: false, watch: null } });
await server.listen();
const browser = await openBrowser('--enable-precise-memory-info', ...(args.vsync ? [] : ['--disable-frame-rate-limit', '--disable-gpu-vsync']));
try {
  const page = await browser.newPage({ viewport: { width, height } });
  await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/index.html?${args.query ?? 'demo=1&beat=150'}`);
  await page.waitForFunction(() => performance.getEntriesByName('first frame').length > 0, null, { timeout: 90000 });
  await page.evaluate(() => {
    const { stage, brain } = window.__droproom;
    const rec = (window.__rec = { frames: [], now: {} });
    const wrap = (obj, key, name) => { const f = obj[key]; obj[key] = function (...a) { const t = performance.now(); try { return f.apply(this, a); } finally { rec.now[name] = (rec.now[name] ?? 0) + performance.now() - t; } }; };
    wrap(brain, 'update', 'brain');
    for (const m of stage.modules) { wrap(m, 'update', m.name); if (m.onEvent) wrap(m, 'onEvent', `${m.name}.event`); }
    wrap(stage.lighting, 'commit', 'pool'); wrap(stage.pipeline, 'render', 'draw');
    let last = 0;
    const tick = (t) => { if (last) rec.frames.push({ dt: t - last, beat: brain.state.beat, heap: performance.memory?.usedJSHeapSize ?? 0, ...rec.now }); rec.now = {}; last = t; requestAnimationFrame(tick); };
    requestAnimationFrame(tick);
    const long = (window.__long = []);
    new PerformanceObserver((l) => { for (const e of l.getEntries()) long.push([Math.round(e.startTime), Math.round(e.duration)]); }).observe({ entryTypes: ['longtask'] });
  });
  // --alloc 1: which functions create garbage
  const cdp = args.alloc ? await page.context().newCDPSession(page) : null;
  if (cdp) await cdp.send('HeapProfiler.startSampling', { samplingInterval: 8192, includeObjectsCollectedByMajorGC: true, includeObjectsCollectedByMinorGC: true });
  await page.waitForTimeout(Number(args.seconds ?? 12) * 1000);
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
  const names = [...new Set(frames.flatMap((f) => Object.keys(f)))].filter((n) => n !== 'beat' && n !== 'heap');
  const q = (list, p) => { const s = list.slice().sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(s.length * p))]; };
  console.log(`${frames.length} frames at ${width}x${height}`);
  console.log('part'.padEnd(16), 'p50'.padStart(7), 'p95'.padStart(7), 'p99'.padStart(7), 'max'.padStart(7));
  for (const n of names) { const l = frames.map((f) => f[n] ?? 0); console.log(n.padEnd(16), ...[0.5, 0.95, 0.99, 1].map((p) => q(l, p).toFixed(2).padStart(7))); }
  const slow = frames.filter((f) => f.dt > 25);
  console.log(`${slow.length} frames over 25 ms; long tasks: ${long.length}, longest ${Math.max(0, ...long.map((l) => l[1]))} ms`);
  for (const f of slow.slice(0, 14)) console.log(JSON.stringify(Object.fromEntries(Object.entries(f).filter(([k, v]) => k !== 'heap' && v > 0.6).map(([k, v]) => [k, Number(v.toFixed(1))]))));
  let drops = 0; for (let i = 1; i < frames.length; i++) if (frames[i].heap < frames[i - 1].heap - 1e6) drops++;
  console.log(`garbage collections seen: ${drops}, heap ${(frames.at(-1).heap / 1e6).toFixed(0)} MB, new memory per frame ${(frames.reduce((n, f, i) => n + (i && f.heap > frames[i - 1].heap ? f.heap - frames[i - 1].heap : 0), 0) / frames.length / 1024).toFixed(0)} KB`);
} finally { await browser.close(); await server.close(); rmSync(cacheDir, { recursive: true, force: true }); }
