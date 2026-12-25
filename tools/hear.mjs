#!/usr/bin/env node
/**
 * What does the crowd hear in a record? Plays sound files to the real ears and the real brain, as on a Mac: nothing from rekordbox.
 * Faster than listening, about a second for a track. Needs ffmpeg.
 *   node tools/hear.mjs track.mp3 another.wav [--bpm 126]
 *   --bpm   the true tempo: tells how often it was right
 */
import { createServer } from 'vite';
import { basename, resolve } from 'node:path';

const files = [];
let bpm = 0;
for (let i = 2; i < process.argv.length; i++) { if (process.argv[i] === '--bpm') bpm = Number(process.argv[++i]); else files.push(process.argv[i]); }
if (!files.length) { console.log('usage: node tools/hear.mjs <sound file> ... [--bpm 126]'); process.exit(1); }
const clock = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;

const server = await createServer({ root: resolve(import.meta.dirname, '..'), configFile: false, logLevel: 'error', appType: 'custom', server: { middlewareMode: true, hmr: false, ws: false, watch: null }, optimizeDeps: { noDiscovery: true } });
try {
  const [{ decodeToF32 }, { DspCore }, { ShowBrain }] = await Promise.all(['/tests/audio/decode.ts', '/src/audio/dsp-core.ts', '/src/brain/brain.ts'].map((m) => server.ssrLoadModule(m)));
  for (const file of files) {
    let pcm;
    try { pcm = decodeToF32(resolve(file)); } catch { console.log(`\n${basename(file)}  cannot be read as sound`); continue; }
    const core = new DspCore(), brain = new ShowBrain(core), rate = 48000, block = 480, end = pcm.length / 2;
    const drain = core.drainOnsets.bind(core), tempos = [], story = [], drops = [];
    let kicks = 0, sent = 0, next = 0, section = '';
    core.drainOnsets = () => { const onsets = drain(); kicks += onsets.filter((o) => o.type === 'kick').length; return onsets; };
    for (let now = 0; now * rate < end; now += 1 / 60) {
      // the sound is heard a little late, as in the app
      while (sent / rate + 0.02 < now && sent + block <= end) { core.push(pcm.subarray(sent * 2, (sent + block) * 2), rate, sent / rate); sent += block; }
      for (const e of brain.update(now, 1 / 60)) if (e.type === 'drop') drops.push(clock(now));
      const s = brain.state;
      if (s.section !== section) story.push(`${clock(now)} ${section = s.section}`);
      if (now >= next && s.level > 0.05) { next = now + 0.5; tempos.push({ now, bpm: s.beatConfidence >= 0.3 ? s.bpm : 0 }); }
    }
    const known = tempos.filter((t) => t.bpm > 0), middle = known.map((t) => t.bpm).sort((a, b) => a - b)[known.length >> 1] ?? 0, right = bpm || middle;
    const share = (list) => `${Math.round((100 * list.length) / Math.max(1, tempos.length))}%`;
    const changes = known.filter((t) => Math.abs(t.bpm / right - 1) > 0.01);
    console.log(`\n${basename(file)}  ${clock(end / rate)}`);
    console.log(`  tempo   ${middle.toFixed(1)} BPM, known from ${known.length ? clock(known[0].now) : 'never'}, ${bpm ? `right (${bpm})` : 'steady'} ${share(known.filter((t) => Math.abs(t.bpm / right - 1) <= 0.01))} of the time${changes.length ? `, else ${[...new Set(changes.map((t) => Math.round(t.bpm)))].slice(0, 6).join(', ')}` : ''}, unknown ${share(tempos.filter((t) => !t.bpm))}`);
    console.log(`  kicks   ${(kicks / Math.max(1, (end / rate) * right / 60)).toFixed(2)} per beat`);
    console.log(`  story   ${story.join(', ')}`);
    console.log(`  drops   ${drops.join(', ') || 'none'}`);
  }
} finally { await server.close(); }
