#!/usr/bin/env node
/**
 * Watches a real set without showing a window: starts the bridge, runs the app in a hidden browser and prints what the club would do.
 * Nothing is recorded and no track names are printed.
 *   node tools/live-log.mjs --seconds 60 [--bridge dist-bridge/DroproomBridge.exe] [--shots 10,30 --out tests/shots/live] [--size 1280x720] [--quality low]
 *   --trace file.json  also writes every position reading, the sound features of every frame and the beat grid (numbers only) for tools/replay.mjs
 */
import { openBrowser } from './browser.mjs';
import { createServer } from 'vite';
import { spawn } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';

const args = {};
for (let i = 2; i < process.argv.length; i += 2) args[process.argv[i].replace(/^--/, '')] = process.argv[i + 1];
const seconds = Number(args.seconds ?? 60), shots = args.shots ? String(args.shots).split(',').map(Number) : [];
const [width, height] = String(args.size ?? '1280x720').split('x').map(Number);
const out = resolve(args.out ?? 'tests/shots/live');
mkdirSync(dirname(out), { recursive: true });

const bridge = spawn(resolve(args.bridge ?? 'dist-bridge/DroproomBridge.exe'), ['--parent', String(process.pid)], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
bridge.stderr.on('data', (d) => process.stdout.write(`[bridge] ${d}`));
const ready = await new Promise((done, fail) => { let text = ''; bridge.stdout.on('data', (d) => { text += d; const n = text.indexOf('\n'); if (n > 0) done(JSON.parse(text.slice(0, n))); }); bridge.on('exit', (c) => fail(new Error(`bridge stopped (${c})`))); });
const socket = `ws://127.0.0.1:${ready.port}/?token=${encodeURIComponent(ready.token)}`;

const cacheDir = join(tmpdir(), `droproom-vite-${process.pid}`);
const server = await createServer({ root: resolve(import.meta.dirname, '..'), cacheDir, logLevel: 'error', server: { host: '127.0.0.1', port: 5200 + (process.pid % 2000), hmr: false, watch: null } });
await server.listen();
const browser = await openBrowser();
try {
  const page = await browser.newPage({ viewport: { width, height } });
  page.on('pageerror', (e) => console.log(`[page crash] ${e.stack ?? e}`));
  page.on('console', (m) => { if (m.type() === 'error') console.log(`[page] ${m.text().slice(0, 300)}`); });
  await page.addInitScript((q) => { localStorage.setItem('droproom.settings.v1', JSON.stringify({ quality: q, version: 2 })); }, args.quality ?? 'low');
  await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/index.html?live=1&bridge=${encodeURIComponent(socket)}`);
  await page.waitForFunction(() => window.__droproom && performance.getEntriesByName('first frame').length > 0, null, { timeout: 60000 });
  await page.evaluate(() => {
    const { brain } = window.__droproom, log = (window.__log = []), update = brain.update.bind(brain);
    let next = 0, section = '';
    const f = (v, d = 2) => (Number.isFinite(v) ? Number(v.toFixed(d)) : null);
    brain.update = (now, dt) => {
      const events = update(now, dt), s = brain.state;
      for (const e of events) if (e.type !== 'beat' && e.type !== 'bar') log.push(`${f(s.time, 1)}s  beat ${f(s.beat, 1)}  * ${e.type} ${f(e.strength)}${e.deck !== undefined ? ` deck ${e.deck + 1}` : ''}`);
      if (s.section !== section) { log.push(`${f(s.time, 1)}s  beat ${f(s.beat, 1)}  = ${s.section}`); section = s.section; }
      if (s.time >= next) {
        next = s.time + 2;
        const d = s.decks.map((k, i) => { const t = brain.decks[i]; return `${k.playing ? '>' : '|'}${f(k.positionSec, 1)}s r${f(t.rate)} a${f(k.audible)} g${f(t.gridBeat(), 2)}`; }).join('  ');
        log.push(`${f(s.time, 1)}s  beat ${f(s.beat)}  bpm ${f(s.bpm)} conf ${f(s.beatConfidence)} lvl ${f(s.level)} bass ${f(s.bass)} nrg ${f(s.energy)} hype ${f(s.hype)} dropIn ${f(s.dropIn, 1)} cut ${f(s.bassCut)} filt ${f(s.filter)} conf? ${f(s.confusion)}   ${d}`);
      }
      return events;
    };
  });
  if (args.trace) await page.evaluate(() => {
    const { brain } = window.__droproom, trace = (window.__trace = { reads: [], frames: [], tracks: [], onsets: [] });
    const r = (v, d = 4) => (typeof v === 'number' && Number.isFinite(v) ? Number(v.toFixed(d)) : null);
    brain.decks.forEach((deck, i) => {
      const apply = deck.apply.bind(deck), setTrack = deck.setTrack.bind(deck);
      const grid = (t) => trace.tracks.push({ at: r(performance.now() / 1000), deck: i, beats: t.beats, perBeat: t.perBeat, phrases: t.phrases, durationSec: t.durationSec, env: t.env });
      if (deck.track) grid(deck.track);
      deck.apply = (delta, time) => {
        const { title, artist, key, ...numbers } = delta;
        trace.reads.push({ at: r(performance.now() / 1000), t: r(time), i, ...numbers, ...(title !== undefined ? { newTitle: true } : {}) });
        apply(delta, time);
      };
      deck.setTrack = (t) => { grid(t); setTrack(t); };
    });
    trace.raw = brain.decks.map((d) => { const { title, artist, key, ...numbers } = d.raw; return numbers; });
    trace.mixer = { ...brain.mixer };
    const update = brain.update.bind(brain), drain = brain.audio.drainOnsets.bind(brain.audio);
    brain.audio.drainOnsets = () => { const list = drain(); for (const o of list) trace.onsets.push([r(o.time), o.type, r(o.strength, 2)]); return list; };
    let hint = null;
    const setClock = brain.audio.setClock.bind(brain.audio);
    brain.audio.setClock = (h) => { hint = h; setClock(h); };
    brain.update = (now, dt) => {
      hint = null;
      const events = update(now, dt), f = brain.audio.sample(now + brain.settings.syncOffset);
      trace.frames.push([r(now), r(dt), r(f.beat), r(f.bpm, 2), r(f.beatConfidence, 2), r(f.bassPresence, 2), r(f.kickPresence, 2), r(f.level, 2), f.silent ? 1 : 0, r(brain.clock.beat), brain.gestures.dominant,
        r(brain.decks[0].position), r(brain.decks[0].rate, 3), r(brain.decks[1].position), r(brain.decks[1].rate, 3), r(brain.mixer.crossfader, 3), r(f.scratch, 2), r(f.riser, 2), hint ? r(hint.beat) : null, r(f.kick, 2), r(f.repeat, 2), r(f.downbeatConfidence, 2), brain.mixer.fxOn === null ? null : brain.mixer.fxOn ? 1 : 0]);
      return events;
    };
  });
  const start = Date.now();
  while (Date.now() - start < seconds * 1000) {
    await page.waitForTimeout(500);
    for (const line of await page.evaluate(() => window.__log.splice(0))) console.log(line);
    const t = (Date.now() - start) / 1000;
    if (shots.length && t >= shots[0]) { const at = shots.shift(); await page.screenshot({ path: `${out}-${at}.png` }); console.log(`wrote ${out}-${at}.png`); }
  }
  if (args.trace) { writeFileSync(resolve(args.trace), JSON.stringify(await page.evaluate(() => window.__trace))); console.log(`wrote ${args.trace}`); }
} finally { await browser.close(); await server.close(); rmSync(cacheDir, { recursive: true, force: true }); bridge.stdin.end(); setTimeout(() => bridge.kill(), 1500).unref(); }
