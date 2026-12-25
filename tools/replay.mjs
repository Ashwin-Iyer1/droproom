#!/usr/bin/env node
/**
 * What would the show brain do with a recorded set today? Prints the same lines as tools/live-log.mjs.
 *   node tools/replay.mjs trace.json [--from 140 --to 200] [--every 2]
 *   --beats 1   instead: every beat of the audible track, what the analysis expected and what was heard
 *   --sound 1   as if rekordbox could not be read: what the sound alone makes of this set
 *   --mac 1     the trace comes from a Mac: its sound is not late, and its time display is drawn ten times a second
 */
import { createServer } from 'vite';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const [file, ...rest] = process.argv.slice(2), args = {};
for (let i = 0; i < rest.length; i += 2) args[rest[i].replace(/^--/, '')] = Number(rest[i + 1]);
const { from = 0, to = Infinity, every = 2 } = args;
const f = (v, d = 2) => (Number.isFinite(v) ? Number(v.toFixed(d)) : null);

const server = await createServer({ root: resolve(import.meta.dirname, '..'), configFile: false, logLevel: 'error', appType: 'custom', server: { middlewareMode: true, hmr: false, ws: false, watch: null }, optimizeDeps: { noDiscovery: true } });
try {
  const { replay } = await server.ssrLoadModule('/tests/brain/replay.ts');
  const trace = JSON.parse(readFileSync(resolve(file), 'utf8'));
  if (args.sound) args.beats = 0;
  let next = from, section = '', heard = [], beat = null, delay = null, loops = [false, false];
  replay(trace, ({ brain, frame, time }, events) => {
    const s = brain.state;
    if (time < from || time > to) { section = s.section; return; }
    if (args.beats) {
      const d = brain.decks[brain.gestures.dominant], g = d.gridBeat();
      if (g === null || !d.structure) return;
      heard.push([frame[5], frame[6], frame[7]]);
      const b = Math.floor(g);
      if (b === beat) return;
      const mean = (k) => heard.reduce((a, h) => a + h[k], 0) / heard.length, st = d.structure, seg = st.segments.find((x) => b >= x.start && b < x.end);
      if (beat !== null && beat >= 0 && beat < st.beats) console.log(`${f(time, 1)}s deck ${brain.gestures.dominant + 1} beat ${beat}  expected bass ${f(st.bass[beat])} level ${f(st.level[beat])}  heard bass ${f(mean(0))} kick ${f(mean(1))} level ${f(mean(2))}  ${seg?.section}${st.drops.some((x) => x.beat === beat) ? `  DROP ${f(st.drops.find((x) => x.beat === beat).strength)}` : ''}${st.phraseStarts.includes(beat) ? '  phrase' : ''}  low ${f(d.raw.low)} cfx ${f(d.raw.cfx)} aud ${f(brain.gestures.audible[brain.gestures.dominant])}`);
      heard = []; beat = b;
      return;
    }
    for (const e of events) if (e.type !== 'beat' && e.type !== 'bar') console.log(`${f(time, 1)}s  beat ${f(s.beat, 1)}  * ${e.type} ${f(e.strength)}${e.deck !== undefined ? ` deck ${e.deck + 1}` : ''}`);
    if (brain.soundDelay.seconds !== delay) { delay = brain.soundDelay.seconds; console.log(`${f(time, 1)}s  the sound is ${f(delay * 1000, 0)} ms late${brain.soundDelay.measured ? '' : ' (assumed)'}`); }
    s.decks.forEach((d, i) => { if (d.looping !== loops[i]) { loops[i] = d.looping; console.log(`${f(time, 1)}s  beat ${f(s.beat, 1)}  loop ${d.looping ? 'on' : 'off'} deck ${i + 1}`); } });
    if (s.section !== section) { console.log(`${f(time, 1)}s  beat ${f(s.beat, 1)}  = ${s.section}`); section = s.section; }
    if (time >= next) {
      next = time + every;
      const d = s.decks.map((k, i) => { const t = brain.decks[i]; return `${k.playing ? '>' : '|'}${f(k.positionSec, 1)}s r${f(t.rate)} a${f(k.audible)} g${f(t.gridBeat(), 2)}`; }).join('  ');
      console.log(`${f(time, 1)}s  beat ${f(s.beat)}  bpm ${f(s.bpm)} conf ${f(s.beatConfidence)} lvl ${f(s.level)} bass ${f(s.bass)} nrg ${f(s.energy)} hype ${f(s.hype)} dropIn ${f(s.dropIn, 1)} cut ${f(s.bassCut)} filt ${f(s.filter)} conf? ${f(s.confusion)}   ${d}`);
    }
  }, args.mac ? 0 : undefined, args.sound === 1, args.mac === 1);
} finally { await server.close(); }
