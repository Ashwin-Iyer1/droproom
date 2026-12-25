#!/usr/bin/env node
/**
 * Evaluation & benchmark harness for the Droproom audio analysis engine.
 * Loads src/audio/dsp-core.ts and tests/audio/synth-fixtures.ts in memory via esbuild
 * (zero extra packages, zero stray artifacts) and prints a structured metrics table.
 *
 * Usage:
 *   node tools/audio/evaluate.mjs [--rekordbox-wav <path>] [--dump-demo-trace <jsonPath>]
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';

import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');

async function importTs(relPath) {
  const absPath = path.resolve(ROOT, relPath);
  const res = await esbuild.build({
    entryPoints: [absPath],
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node24',
    write: false,
  });
  const code = res.outputFiles[0].text;
  const b64 = Buffer.from(code, 'utf8').toString('base64');
  return import(`data:text/javascript;base64,${b64}`);
}

function decodeAudioToF32(filePath, sampleRate = 48000) {
  const raw = execFileSync(
    'ffmpeg',
    ['-v', 'error', '-i', filePath, '-f', 'f32le', '-ac', '2', '-ar', String(sampleRate), '-'],
    { maxBuffer: 512 * 1024 * 1024 },
  );
  // Copy into aligned ArrayBuffer for Float32Array
  const ab = new ArrayBuffer(raw.byteLength);
  new Uint8Array(ab).set(raw);
  return new Float32Array(ab);
}

function median(arr) {
  if (arr.length === 0) return NaN;
  const s = [...arr].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 === 0 ? 0.5 * (s[m - 1] + s[m]) : s[m];
}

function mean(arr) {
  if (arr.length === 0) return NaN;
  let sum = 0;
  for (let i = 0; i < arr.length; i++) sum += arr[i];
  return sum / arr.length;
}

/** Match detected onset timestamps against ground-truth timestamps within toleranceSec (greedy 1-to-1). */
function evaluateOnsets(gtTimes, detTimes, tolSec = 0.045) {
  const used = new Uint8Array(detTimes.length);
  let tp = 0;
  const errsMs = [];
  for (const gt of gtTimes) {
    let bestIdx = -1;
    let bestAbs = tolSec + 1;
    for (let j = 0; j < detTimes.length; j++) {
      if (used[j]) continue;
      const err = Math.abs(detTimes[j] - gt);
      if (err <= tolSec && err < bestAbs) {
        bestAbs = err;
        bestIdx = j;
      }
    }
    if (bestIdx >= 0) {
      used[bestIdx] = 1;
      tp++;
      errsMs.push((detTimes[bestIdx] - gt) * 1000);
    }
  }
  const fp = detTimes.length - tp;
  const fn = gtTimes.length - tp;
  const prec = tp + fp > 0 ? tp / (tp + fp) : 1;
  const rec = tp + fn > 0 ? tp / (tp + fn) : 1;
  const f1 = prec + rec > 0 ? (2 * prec * rec) / (prec + rec) : 0;
  return { tp, fp, fn, prec, rec, f1, medianErrMs: median(errsMs.map(Math.abs)) };
}

/** Run DspCore in realistic ~10 ms chunks (480 stereo frames at 48 kHz) and collect timeline + onsets. */
function runEngine(DspCore, pcm, sr, opts = {}) {
  const core = new DspCore(sr);
  const chunkFrames = Math.round(sr * 0.01); // 10 ms chunks
  const totalFrames = pcm.length >> 1;
  const onsets = [];
  const samples = [];
  const sampleEvery = opts.sampleEveryChunks ?? 5; // 50 ms timeline snapshots

  if (opts.clockHint) {
    core.setClock(opts.clockHint);
  }

  const t0 = performance.now();
  const startCPU = process.cpuUsage();
  let chunkIdx = 0;
  for (let frame = 0; frame < totalFrames; frame += chunkFrames, chunkIdx++) {
    const endFrame = Math.min(totalFrames, frame + chunkFrames);
    const slice = pcm.subarray(frame * 2, endFrame * 2);
    const capTime = frame / sr;
    core.push(slice, sr, capTime);

    const drained = core.drainOnsets();
    for (let i = 0; i < drained.length; i++) onsets.push(drained[i]);

    if (chunkIdx % sampleEvery === 0) {
      const now = endFrame / sr;
      const f = core.sample(now);
      samples.push({
        time: now,
        silent: f.silent,
        loudnessDb: f.loudnessDb,
        level: f.level,
        bass: f.bass,
        mid: f.mid,
        high: f.high,
        kick: f.kick,
        snare: f.snare,
        hat: f.hat,
        bpm: f.bpm,
        beat: f.beat,
        beatConfidence: f.beatConfidence,
        downbeatConfidence: f.downbeatConfidence,
        bassPresence: f.bassPresence,
        kickPresence: f.kickPresence,
        riser: f.riser,
        rollRate: f.rollRate,
        brightness: f.brightness,
        scratch: f.scratch,
      });
    }
  }
  const elapsedMs = performance.now() - t0;
  const durationSec = totalFrames / sr;
  const cpu = process.cpuUsage(startCPU);
  const msPerAudioSec = (cpu.user + cpu.system) / (durationSec * 1000);
  core.dispose();
  return { onsets, samples, elapsedMs, durationSec, msPerAudioSec };
}

/** Compute median phase error (ms) at true beat times (t >= afterSec) using extrapolated clock snapshots. */
function computePhaseErrorMs(samples, beatTimes, bpm, afterSec = 8.0) {
  if (!beatTimes || beatTimes.length === 0 || samples.length === 0) return NaN;
  const period = 60 / bpm;
  const errs = [];
  let sIdx = 0;
  for (const bt of beatTimes) {
    if (bt < afterSec) continue;
    while (sIdx + 1 < samples.length && samples[sIdx + 1].time <= bt) sIdx++;
    const s = samples[sIdx];
    if (!s || s.bpm <= 0) continue;
    const estBeat = s.beat + (bt - s.time) * (s.bpm / 60);
    const frac = estBeat - Math.round(estBeat); // in [-0.5, +0.5] beats
    errs.push(Math.abs(frac * period * 1000));
  }
  return median(errs);
}

function fmt(v, digits = 2) {
  return Number.isFinite(v) ? v.toFixed(digits) : '-';
}

async function main() {
  const args = process.argv.slice(2);
  let rekordboxWav = process.env.DROPROOM_REKORDBOX_WAV ?? null;
  let dumpDemoTrace = null;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--rekordbox-wav' && args[i + 1]) rekordboxWav = args[++i];
    if (args[i] === '--dump-demo-trace' && args[i + 1]) dumpDemoTrace = args[++i];
  }

  const [{ DspCore }, synth] = await Promise.all([
    importTs('src/audio/dsp-core.ts'),
    importTs('tests/audio/synth-fixtures.ts'),
  ]);

  const mix = await importTs('tests/audio/mixes.ts');
  const rows = [];
  const addRow = (name, r) => rows.push({ name, ...r });

  // ── 1. Demo track (no hint, +80 ms hint, -80 ms hint) ──
  for (const name of ['demo', 'demo2']) {
    if (args.includes('--synth')) break;
    const demoOgg = path.join(ROOT, 'public', 'assets', 'demo', name + '.ogg');
    const demoJsonPath = path.join(ROOT, 'public', 'assets', 'demo', name + '.json');
    const gt = JSON.parse(fs.readFileSync(demoJsonPath, 'utf8'));
    const pcm = decodeAudioToF32(demoOgg, 48000);
    const beatSec = 60 / gt.bpm;
    const hintModes = [
      { label: 'demo.ogg (no hint)', hint: null },
      { label: 'demo.ogg (hint +80ms)', hint: { bpm: gt.bpm, beat: 0, time: gt.firstBeatTime - 0.080, confidence: 0.95 } },
      { label: 'demo.ogg (hint -80ms)', hint: { bpm: gt.bpm, beat: 0, time: gt.firstBeatTime + 0.080, confidence: 0.95 } },
    ];

    for (const mode of hintModes) {
      if (mode.hint && args.includes('--fast')) continue;
      const res = runEngine(DspCore, pcm, 48000, { clockHint: mode.hint, sampleEveryChunks: 5 });
      const kickOnsets = res.onsets.filter((o) => o.type === 'kick').map((o) => o.time);
      const impacts = res.onsets.filter((o) => o.type === 'impact');
      const kickEval = evaluateOnsets(gt.kicks, kickOnsets, 0.045);

      // Tempo error after 8 s (during active kick passages)
      const bpmSamples = res.samples.filter((s) => s.time >= 8.0 && s.bpm > 0).map((s) => s.bpm);
      const medBpm = median(bpmSamples);
      const bpmErr = Math.abs(medBpm - gt.bpm);
      // Phase error after 8 s across steady intro/groove/drop/outro kicks
      const phaseErrMs = computePhaseErrorMs(res.samples, gt.kicks, gt.bpm, 8.0);

      // Impact latencies vs gt.drops
      const dropLats = gt.drops.map((dt) => {
        const hit = impacts.find((imp) => imp.time >= dt - 0.015 && imp.time <= dt + 0.08);
        return hit ? (hit.time - dt) * 1000 : NaN;
      });
      const falseImpacts = impacts.filter((imp) => !gt.drops.some((dt) => imp.time >= dt - 0.015 && imp.time <= dt + 0.08)).length;

      // Riser in last 4 bars of both buildups vs grooves
      const buildupSections = gt.sections.filter((s) => s.kind === 'buildup');
      const grooveSections = gt.sections.filter((s) => s.kind === 'groove');
      const buLast4Risers = [];
      for (const bu of buildupSections) {
        const tStart = (bu.endBeat - 16) * beatSec;
        const tEnd = bu.endBeat * beatSec;
        for (const s of res.samples) {
          if (s.time >= tStart && s.time < tEnd) buLast4Risers.push(s.riser);
        }
      }
      const grooveRisers = [];
      const grooveLevels = [];
      for (const gr of grooveSections) {
        const tStart = gr.startBeat * beatSec + 1.0;
        const tEnd = gr.endBeat * beatSec - 0.5;
        for (const s of res.samples) {
          if (s.time >= tStart && s.time < tEnd) {
            grooveRisers.push(s.riser);
            grooveLevels.push(s.level);
          }
        }
      }

      addRow(mode.label.replace('demo.',name+'.'), {
        bpm: `${fmt(medBpm, 2)} (err ${fmt(bpmErr, 3)})`,
        phaseMs: fmt(phaseErrMs, 1),
        kickF1: fmt(kickEval.f1, 3),
        impacts: `${dropLats.map((v) => (Number.isFinite(v) ? `${fmt(v, 0)}ms` : 'MISS')).join(', ')} (fp=${falseImpacts})`,
        riser: `bu=${fmt(mean(buLast4Risers), 2)} gr=${fmt(mean(grooveRisers), 2)}`,
        level: fmt(mean(grooveLevels), 2),
        cpuMsPerS: fmt(res.msPerAudioSec, 2),
      });

      if (mode.hint === null && dumpDemoTrace && name === 'demo') {
        fs.writeFileSync(dumpDemoTrace, JSON.stringify({ gt, onsets: res.onsets, samples: res.samples }), 'utf8');
      }
    }
  }
  // ── 2. Synthetic torture-test suite ──
  const fixtures = args.includes('--tracks') ? [] : [
    synth.makeFourOnFloorFixture('house_44100', 124, 12, 44100),
    synth.makeFourOnFloorFixture('house_124', 124, 20),
    synth.makeFourOnFloorFixture('techno_138', 138, 20),
    synth.makeGenreFixture('hiphop90', 24),
    synth.makeGenreFixture('halftime140', 24),
    synth.makeGenreFixture('dnb174', 24),
    synth.makeGenreFixture('broken125', 24),
    synth.makeHardCutFixture(124, 138, 12, 26),
    synth.makePitchRampFixture(126, 136.08, 8, 8, 8),
    synth.makePitchRampFixture(126, 115.92, 8, 8, 8),
    mix.blend(), mix.blend(.030), mix.echoOut(), mix.volumeRide(), mix.toms(),
    synth.makeBassKillFixture(126, 48000, 1),
    synth.makeBassKillFixture(126, 48000, 2),
    synth.makeBassKillFixture(126),
    synth.makeFilterSweepRiserFixture(126),
    synth.makeFourOnFloorFixture('crowd_loud_126', 126, 16, 48000, { levelScale: 1.6 }),
    synth.makeFourOnFloorFixture('very_quiet_126 (-30dB)', 126, 16, 48000, { levelScale: 0.032 }),
    synth.makeFourOnFloorFixture('clipping_126', 126, 16, 48000, { levelScale: 1.0, clipDrive: 4.0 }),
    synth.makePureVocalFixture(10),
    synth.makePureBasslineFixture(10),
    synth.makeScratchFixture(6),
    synth.makeSilenceFixture(3),
  ];

  for (const fx of fixtures) {
    const res = runEngine(DspCore, fx.pcm, fx.sampleRate, { sampleEveryChunks: 5 });
    const kickOnsets = res.onsets.filter((o) => o.type === 'kick').map((o) => o.time);
    const impacts = res.onsets.filter((o) => o.type === 'impact');

    let bpmStr = '-';
    let phaseStr = '-';
    if (fx.expectedBpm) {
      // For cuts & ramps, measure after lock window (last 6 s); for steady tracks, after 8 s
      const after = fx.name.startsWith('hard_cut') || fx.name.startsWith('pitch_ramp') ? fx.durationSec - 5.5 : 8.0;
      const bpms = res.samples.filter((s) => s.time >= after && s.bpm > 0).map((s) => s.bpm);
      const medBpm = median(bpms);
      const err = Math.abs(medBpm - fx.expectedBpm);
      bpmStr = `${fmt(medBpm, 2)} (err ${fmt(err, 2)})`;
      if (fx.beatTimes || fx.kickTimes) {
        phaseStr = fmt(computePhaseErrorMs(res.samples, fx.beatTimes ?? fx.kickTimes, fx.expectedBpm, after), 1);
      }
    }

    let kickStr = '-';
    if (fx.kickTimes && fx.kickTimes.length > 0) {
      kickStr = fmt(evaluateOnsets(fx.kickTimes, kickOnsets, 0.045).f1, 3);
    } else if (fx.kickTimes && fx.kickTimes.length === 0) {
      kickStr = `fp=${kickOnsets.length}`;
    }

    let impStr = `fp=${impacts.length}`;
    if (fx.dropTimes && fx.dropTimes.length > 0) {
      const lats = fx.dropTimes.map((dt) => {
        const hit = impacts.find((imp) => imp.time >= dt - 0.015 && imp.time <= dt + 0.08);
        return hit ? `${fmt((hit.time - dt) * 1000, 0)}ms` : 'MISS';
      });
      const fp = impacts.filter((imp) => !fx.dropTimes.some((dt) => imp.time >= dt - 0.015 && imp.time <= dt + 0.08)).length;
      impStr = `${lats.join(',')} (fp=${fp})`;
    }

    let extraRiser = '-';
    if (fx.buildupLast4Bars && fx.grooveWindows) {
      const bu = res.samples.filter((s) => s.time >= fx.buildupLast4Bars[0][0] && s.time < fx.buildupLast4Bars[0][1]).map((s) => s.riser);
      const gr = res.samples.filter((s) => s.time >= fx.grooveWindows[0][0] && s.time < fx.grooveWindows[0][1]).map((s) => s.riser);
      extraRiser = `bu=${fmt(mean(bu), 2)} gr=${fmt(mean(gr), 2)}`;
    } else if (fx.name === 'vinyl_scratch') {
      const sc = Math.max(...res.samples.filter((s) => s.time >= 1.5 && s.time <= 4.5).map((s) => s.scratch));
      extraRiser = `scratchMax=${fmt(sc, 2)}`;
    } else if (fx.name === 'silence') {
      const silFrac = res.samples.filter((s) => s.time >= 0.5 && s.silent).length / Math.max(1, res.samples.filter((s) => s.time >= 0.5).length);
      extraRiser = `silent=${fmt(silFrac * 100, 0)}%`;
    } else {
      const ris = mean(res.samples.filter((s) => s.time >= 4).map((s) => s.riser));
      extraRiser = `riser=${fmt(ris, 2)}`;
    }

    const activeLevels = res.samples.filter((s) => s.time >= 3 && !s.silent).map((s) => s.level);
    addRow(fx.name, {
      bpm: bpmStr,
      phaseMs: phaseStr,
      kickF1: kickStr,
      impacts: impStr,
      riser: extraRiser,
      level: activeLevels.length > 0 ? fmt(mean(activeLevels), 2) : '0.00',
      cpuMsPerS: fmt(res.msPerAudioSec, 2),
    });
  }

  // ── 3. Real rekordbox capture (if passed via CLI/env) ──
  if (rekordboxWav && fs.existsSync(rekordboxWav)) {
    const pcm = decodeAudioToF32(rekordboxWav, 48000);
    const res = runEngine(DspCore, pcm, 48000, { sampleEveryChunks: 5 });
    const silentFrac = res.samples.filter((s) => s.silent).length / Math.max(1, res.samples.length);
    const active = res.samples.filter((s) => !s.silent);
    const lateActive = active.filter(s => s.beatConfidence > .5 && s.bpm > 0);
    const impacts = res.onsets.filter((o) => o.type === 'impact');
    const kicks = res.onsets.filter((o) => o.type === 'kick');
    addRow('proc_rekordbox.wav', {
      bpm: fmt(median(lateActive.map((s) => s.bpm)), 2),
      phaseMs: `sil=${fmt(silentFrac * 100, 0)}%`,
      kickF1: `kicks=${kicks.length}`,
      impacts: `cnt=${impacts.length}`,
      riser: `max=${fmt(Math.max(0, ...active.map((s) => s.riser)), 2)}`,
      level: fmt(mean(lateActive.map((s) => s.level)), 2),
      cpuMsPerS: fmt(res.msPerAudioSec, 2),
    });
  }
  // Print clean markdown table
  const cols = [
    ['Fixture', 'name', 26],
    ['BPM (err)', 'bpm', 19],
    ['Phase(ms)', 'phaseMs', 12],
    ['Kick F1', 'kickF1', 10],
    ['Impacts', 'impacts', 24],
    ['Riser / Extra', 'riser', 20],
    ['Level', 'level', 6],
    ['CPU ms/s', 'cpuMsPerS', 8],
  ];
  const header = '| ' + cols.map(([h, , w]) => h.padEnd(w)).join(' | ') + ' |';
  const sep = '| ' + cols.map(([, , w]) => '-'.repeat(w)).join(' | ') + ' |';
  console.log(header);
  console.log(sep);
  for (const r of rows) {
    console.log('| ' + cols.map(([, k, w]) => String(r[k] ?? '-').padEnd(w)).join(' | ') + ' |');
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
