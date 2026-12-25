import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { decodeToF32, hasFfmpeg } from './decode';
import { blend, echoOut, toms, volumeRide } from './mixes';
import { DspCore, createAudioEngine } from '../../src/audio/index';
import type { AudioOnset, ClockHint } from '../../src/core/audio-types';
import type { Section } from '../../src/core/types';
import {
  makeBassKillFixture,
  makeFilterSweepRiserFixture,
  makeFourOnFloorFixture,
  makeGenreFixture,
  makeHardCutFixture,
  makeKickPatternFixture,
  makePitchRampFixture,
  makePureBasslineFixture,
  makePureVocalFixture,
  makeRoundKickFixture,
  makeScratchFixture,
  makeSilenceFixture,
  synthKickShot,
} from './synth-fixtures';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');

const VALID_SECTIONS: ReadonlySet<Section> = new Set([
  'silence',
  'intro',
  'groove',
  'breakdown',
  'buildup',
  'drop',
  'outro',
]);

interface TimelineSnap {
  time: number;
  silent: boolean;
  level: number;
  bass: number;
  mid: number;
  high: number;
  kick: number;
  bpm: number;
  beat: number;
  beatConfidence: number;
  bassPresence: number;
  kickPresence: number;
  riser: number;
  rollRate: number;
  brightness: number;
  scratch: number;
}

function median(arr: number[]): number {
  const s = [...arr].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 === 0 ? 0.5 * (s[m - 1] + s[m]) : s[m];
}

function mean(arr: number[]): number {
  return arr.reduce((a, b) => a + b, 0) / Math.max(1, arr.length);
}

function runFixture(
  pcm: Float32Array,
  sr: number,
  opts: { hint?: ClockHint | null; sampleEvery?: number } = {},
): { onsets: AudioOnset[]; timeline: TimelineSnap[]; msPerSec: number } {
  const engine = createAudioEngine();
  if (opts.hint) engine.setClock(opts.hint);

  const chunkFrames = Math.round(sr * 0.01); // ~10 ms chunks
  const totalFrames = pcm.length >> 1;
  const sampleEvery = opts.sampleEvery ?? 5;
  const onsets: AudioOnset[] = [];
  const timeline: TimelineSnap[] = [];

  const t0 = performance.now();
  let cIdx = 0;
  for (let frame = 0; frame < totalFrames; frame += chunkFrames, cIdx++) {
    const end = Math.min(totalFrames, frame + chunkFrames);
    engine.push(pcm.subarray(frame * 2, end * 2), sr, frame / sr);
    const drained = engine.drainOnsets();
    for (let i = 0; i < drained.length; i++) onsets.push(drained[i]);

    if (cIdx % sampleEvery === 0) {
      const now = end / sr;
      const f = engine.sample(now);
      timeline.push({
        time: now,
        silent: f.silent,
        level: f.level,
        bass: f.bass,
        mid: f.mid,
        high: f.high,
        kick: f.kick,
        bpm: f.bpm,
        beat: f.beat,
        beatConfidence: f.beatConfidence,
        bassPresence: f.bassPresence,
        kickPresence: f.kickPresence,
        riser: f.riser,
        rollRate: f.rollRate,
        brightness: f.brightness,
        scratch: f.scratch,
      });
    }
  }
  const msPerSec = (performance.now() - t0) / (totalFrames / sr);
  engine.dispose();
  return { onsets, timeline, msPerSec };
}

function kickF1(gt: number[], det: number[], tol = 0.045): number {
  const used = new Uint8Array(det.length);
  let tp = 0;
  for (const g of gt) {
    let best = -1;
    let bestErr = tol + 1;
    for (let j = 0; j < det.length; j++) {
      if (used[j]) continue;
      const e = Math.abs(det[j] - g);
      if (e <= tol && e < bestErr) {
        bestErr = e;
        best = j;
      }
    }
    if (best >= 0) {
      used[best] = 1;
      tp++;
    }
  }
  const prec = det.length > 0 ? tp / det.length : 1;
  const rec = gt.length > 0 ? tp / gt.length : 1;
  return prec + rec > 0 ? (2 * prec * rec) / (prec + rec) : 0;
}

function medianPhaseErrMs(timeline: TimelineSnap[], beatTimes: number[], bpm: number, afterSec = 8.0): number {
  const period = 60 / bpm;
  const errs: number[] = [];
  let sIdx = 0;
  for (const bt of beatTimes) {
    if (bt < afterSec) continue;
    while (sIdx + 1 < timeline.length && timeline[sIdx + 1].time <= bt) sIdx++;
    const s = timeline[sIdx];
    if (!s || s.bpm <= 0) continue;
    const estBeat = s.beat + (bt - s.time) * (s.bpm / 60);
    const frac = estBeat - Math.round(estBeat);
    errs.push(Math.abs(frac * period * 1000));
  }
  return median(errs);
}

describe('DspCore contract & low-latency behavior', () => {
  it('returns the same AudioFeatures object every sample(now) call and handles non-48kHz sample rates', () => {
    const core = new DspCore(44100);
    const fx = makeFourOnFloorFixture('sr441', 124, 12, 44100);
    const a = core.sample(0);
    const b = core.sample(0.1);
    expect(a).toBe(b);
    expect(a.spectrum.length).toBe(64);

    const chunk = 441;
    for (let f = 0; f + chunk <= (fx.pcm.length >> 1); f += chunk) {
      core.push(fx.pcm.subarray(f * 2, (f + chunk) * 2), 44100, f / 44100);
    }
    const end = core.sample(12.0);
    expect(end).toBe(a);
    expect(Math.abs(end.bpm - 124)).toBeLessThan(0.25);
    for (let i = 0; i < 64; i++) {
      expect(Number.isFinite(end.spectrum[i])).toBe(true);
      expect(end.spectrum[i]).toBeGreaterThanOrEqual(0);
      expect(end.spectrum[i]).toBeLessThanOrEqual(1);
    }
    core.dispose();
  });

  it('reacts to sudden kick impulses within 20 ms', () => {
    const sr = 48000;
    const core = new DspCore(sr);
    const pcm = new Float32Array(sr * 2 * 2); // 2 seconds stereo
    const kick = synthKickShot(sr);
    const hitFrame = sr; // t = 1.000 s
    for (let i = 0; i < kick.length; i++) {
      pcm[(hitFrame + i) * 2] = kick[i] * 0.9;
      pcm[(hitFrame + i) * 2 + 1] = kick[i] * 0.9;
    }

    let firstReactMs = Infinity;
    const stepFrames = 128; // 2.67 ms steps for precise latency check
    for (let f = 0; f + stepFrames <= sr * 2; f += stepFrames) {
      core.push(pcm.subarray(f * 2, (f + stepFrames) * 2), sr, f / sr);
      const tNow = (f + stepFrames) / sr;
      const feat = core.sample(tNow);
      if (tNow >= 1.0 && feat.kick > 0.7 && feat.level > 0.3 && feat.bass > 0.3 && firstReactMs === Infinity) {
        firstReactMs = (tNow - 1.0) * 1000;
      }
    }
    expect(firstReactMs).toBeLessThanOrEqual(20);
    core.dispose();
  });

  it('detects silence cleanly after ~0.4 s with zero false onsets', () => {
    const fx = makeSilenceFixture(3);
    const res = runFixture(fx.pcm, fx.sampleRate);
    expect(res.onsets.length).toBe(0);
    const afterHalfSec = res.timeline.filter((s) => s.time >= 0.5);
    expect(afterHalfSec.every((s) => s.silent)).toBe(true);
    expect(afterHalfSec.every((s) => s.level < 0.01)).toBe(true);
  });
});

describe.skipIf(!hasFfmpeg)('Demo track ground-truth & accuracy targets', () => {
  const demoOgg = path.join(ROOT, 'public', 'assets', 'demo', 'demo.ogg');
  const demoJsonPath = path.join(ROOT, 'public', 'assets', 'demo', 'demo.json');

  it('has valid demo.json metadata and meets all tempo, phase, kick F1, impact, riser, and CPU targets', { timeout: 15000 }, () => {
    expect(fs.existsSync(demoOgg)).toBe(true);
    expect(fs.existsSync(demoJsonPath)).toBe(true);

    const gt = JSON.parse(fs.readFileSync(demoJsonPath, 'utf8')) as {
      bpm: number;
      firstBeatTime: number;
      durationSec: number;
      lufsIntegrated: number;
      decodedCheck?: { peakDb: number; lufs: number };
      sections: Array<{ startBeat: number; endBeat: number; startTime: number; kind: Section }>;
      kicks: number[];
      drops: number[];
    };

    expect(gt.bpm).toBe(126);
    expect(gt.durationSec).toBeGreaterThan(200);
    expect(gt.durationSec).toBeLessThan(225);
    expect(gt.lufsIntegrated).toBeGreaterThan(-10.5);
    expect(gt.lufsIntegrated).toBeLessThan(-7.5);
    if (gt.decodedCheck) {
      expect(gt.decodedCheck.peakDb).toBeLessThanOrEqual(0.0);
    }
    expect(gt.drops.length).toBe(2);
    for (const s of gt.sections) {
      expect(VALID_SECTIONS.has(s.kind)).toBe(true);
    }

    const pcm = decodeToF32(demoOgg, 48000);
    expect(pcm.every(x => Math.abs(x) < 1)).toBe(true);
    const res = runFixture(pcm, 48000);

    // CPU target: 1 second of audio processed in under 40 ms
    expect(res.msPerSec).toBeLessThan(40);

    // Tempo error < 0.1 BPM after 8 s of steady kicks
    const steadyBpms = res.timeline.filter((s) => s.time >= 8.0 && s.time < 45.0 && s.bpm > 0).map((s) => s.bpm);
    expect(Math.abs(median(steadyBpms) - gt.bpm)).toBeLessThan(0.1);

    // Median phase error < 12 ms after 8 s
    const phaseMs = medianPhaseErrMs(res.timeline, gt.kicks, gt.bpm, 8.0);
    expect(phaseMs).toBeLessThan(12);

    // Kick F1 > 0.95
    const detKicks = res.onsets.filter((o) => o.type === 'kick').map((o) => o.time);
    expect(kickF1(gt.kicks, detKicks, 0.045)).toBeGreaterThan(0.95);

    // Both drops reported as impact within 80 ms, ZERO false impacts anywhere else
    const impacts = res.onsets.filter((o) => o.type === 'impact');
    expect(impacts.length).toBe(2);
    for (let i = 0; i < gt.drops.length; i++) {
      const latMs = (impacts[i].time - gt.drops[i]) * 1000;
      expect(latMs).toBeGreaterThanOrEqual(-15);
      expect(latMs).toBeLessThanOrEqual(80);
    }

    // Riser > 0.6 in last 4 bars of every build-up and < 0.3 in grooves
    const beatSec = 60 / gt.bpm;
    for (const bu of gt.sections.filter((s) => s.kind === 'buildup')) {
      const tStart = (bu.endBeat - 16) * beatSec;
      const tEnd = bu.endBeat * beatSec;
      const vals = res.timeline.filter((s) => s.time >= tStart && s.time < tEnd).map((s) => s.riser);
      expect(mean(vals)).toBeGreaterThan(0.6);
    }
    for (const gr of gt.sections.filter((s) => s.kind === 'groove')) {
      const tStart = gr.startBeat * beatSec + 1.0;
      const tEnd = gr.endBeat * beatSec - 0.5;
      const vals = res.timeline.filter((s) => s.time >= tStart && s.time < tEnd).map((s) => s.riser);
      expect(mean(vals)).toBeLessThan(0.3);
    }

    // Holds tempo steady across drumless breakdown (45.7s - 60.9s)
    const bdBpms = res.timeline.filter((s) => s.time >= 47 && s.time <= 60).map((s) => s.bpm);
    expect(Math.abs(median(bdBpms) - gt.bpm)).toBeLessThan(0.25);

    // Auto-gain: groove sits around 0.6-0.8, breakdown stays genuinely lower (no pumping!)
    const grLvl = mean(res.timeline.filter((s) => s.time >= 17 && s.time <= 44).map((s) => s.level));
    const bdLvl = mean(res.timeline.filter((s) => s.time >= 48 && s.time <= 59).map((s) => s.level));
    expect(grLvl).toBeGreaterThan(0.55);
    expect(grLvl).toBeLessThan(0.88);
    expect(bdLvl).toBeLessThan(grLvl - 0.08);
  });

  it('refines ClockHint that is off by +80 ms and -80 ms to < 0.1 BPM and < 12 ms phase error', () => {
    const gt = JSON.parse(fs.readFileSync(demoJsonPath, 'utf8')) as {
      bpm: number;
      firstBeatTime: number;
      kicks: number[];
    };
    // First 35 seconds (intro + groove 1) is plenty to test 8s+ convergence
    const fullPcm = decodeToF32(demoOgg, 48000);
    const pcm = fullPcm.subarray(0, 35 * 48000 * 2);
    const kicks = gt.kicks.filter((t) => t < 34);

    for (const errSec of [0.080, -0.080]) {
      const hint: ClockHint = {
        bpm: gt.bpm,
        beat: 0,
        time: gt.firstBeatTime - errSec,
        confidence: 0.95,
      };
      const res = runFixture(pcm, 48000, { hint });
      const bpms = res.timeline.filter((s) => s.time >= 8.0).map((s) => s.bpm);
      expect(Math.abs(median(bpms) - gt.bpm)).toBeLessThan(0.1);
      const phaseMs = medianPhaseErrMs(res.timeline, kicks, gt.bpm, 8.0);
      expect(phaseMs).toBeLessThan(12);
      expect(medianPhaseErrMs(res.timeline, kicks.filter(t => t < 6), gt.bpm, 4)).toBeLessThan(12);
    }
  });
});

describe('Synthetic patterns, edge cases & robustness', () => {
  it('tracks house 124 and techno 138 accurately with < 0.1 BPM and < 12 ms phase error', () => {
    for (const [name, bpm] of [
      ['house_124', 124],
      ['techno_138', 138],
    ] as const) {
      const fx = makeFourOnFloorFixture(name, bpm, 20);
      const res = runFixture(fx.pcm, fx.sampleRate);
      const bpms = res.timeline.filter((s) => s.time >= 8.0).map((s) => s.bpm);
      expect(Math.abs(median(bpms) - bpm)).toBeLessThan(0.1);
      expect(medianPhaseErrMs(res.timeline, fx.beatTimes!, bpm, 8.0)).toBeLessThan(12);
      expect(kickF1(fx.kickTimes!, res.onsets.filter((o) => o.type === 'kick').map((o) => o.time))).toBeGreaterThan(0.95);
      expect(res.onsets.filter((o) => o.type === 'impact').length).toBe(0);
    }
  });

  it('tracks hip-hop 90, half-time 140, DnB 174, and broken beat 125 without octave errors or false impacts', () => {
    for (const kind of ['hiphop90', 'halftime140', 'dnb174', 'broken125'] as const) {
      const fx = makeGenreFixture(kind, 24);
      const res = runFixture(fx.pcm, fx.sampleRate);
      const bpms = res.timeline.filter((s) => s.time >= 10.0 && s.bpm > 0).map((s) => s.bpm);
      const medBpm = median(bpms);
      expect(Math.abs(medBpm - fx.expectedBpm!)).toBeLessThan(.1);
      expect(medianPhaseErrMs(res.timeline, fx.beatTimes!, fx.expectedBpm!)).toBeLessThan(12);
      expect(kickF1(fx.kickTimes!, res.onsets.filter(o => o.type === 'kick').map(o => o.time))).toBeGreaterThan(.95);
      expect(res.onsets.filter((o) => o.type === 'impact').length).toBe(0);
    }
  });

  it('rejects pure vocals and pure smooth basslines as kick triggers', () => {
    const vocal = makePureVocalFixture(10);
    const vocalRes = runFixture(vocal.pcm, vocal.sampleRate);
    expect(vocalRes.onsets.filter((o) => o.type === 'kick').length).toBe(0);

    const chirp = makePureVocalFixture(10, 48000, true);
    const stress = runFixture(chirp.pcm, chirp.sampleRate);
    expect(stress.onsets.filter(o => o.type === 'kick' || o.type === 'impact')).toEqual([]);

    const bass = makePureBasslineFixture(10);
    const bassRes = runFixture(bass.pcm, bass.sampleRate);
    // Allow at most 1 startup transient at t=0, never rhythmic false kicks
    expect(bassRes.onsets.filter((o) => o.type === 'kick' && o.time > 0.4).length).toBe(0);
  });

  it('relocks within ~2 bars after a hard tempo cut (124 -> 138 BPM)', () => {
    const fx = makeHardCutFixture(124, 138, 12, 26);
    const res = runFixture(fx.pcm, fx.sampleRate);
    const pre = median(res.timeline.filter((s) => s.time >= 6 && s.time <= 11.5).map((s) => s.bpm));
    expect(Math.abs(pre - 124)).toBeLessThan(0.25);

    // 2 bars at 138 BPM = 3.48 s -> should be locked well within ~4.2 s of cut (by t = 16.2 s)
    const relockSnap = res.timeline.find((s) => s.time >= 12.2 && Math.abs(s.bpm - 138) < 2.0);
    expect(relockSnap).toBeDefined();
    expect(relockSnap!.time - 12.0).toBeLessThan(4.2);

    const post = median(res.timeline.filter((s) => s.time >= 19.0).map((s) => s.bpm));
    expect(Math.abs(post - 138)).toBeLessThan(0.25);
  });

  it('follows +-8% pitch fader ramps smoothly', () => {
    for (const targetBpm of [136.08, 115.92]) {
      const fx = makePitchRampFixture(126, targetBpm, 8, 8, 8);
      const res = runFixture(fx.pcm, fx.sampleRate);
      const finalBpm = median(res.timeline.filter((s) => s.time >= 19.0).map((s) => s.bpm));
      expect(Math.abs(finalBpm - targetBpm)).toBeLessThan(.1);
      const clock = new DspCore();
      const beats = fx.beatTimes!;
      let j = 0;
      const errors: number[] = [];
      for (let frame = 0; frame < fx.pcm.length / 2; frame += 480) {
        const t = frame/48000;
        while (j+2 < beats.length && beats[j+1] <= t) j++;
        const bpm = 60 / (beats[j+1]-beats[j]);
        const truth = j + (t-beats[j])*bpm/60;
        if (frame % 4800 === 0) clock.setClock({ time: t, beat: truth + .08*bpm/60, bpm, confidence: .9 });
        clock.push(fx.pcm.subarray(frame*2, frame*2+960), 48000, t);
        if (t >= 4) errors.push(Math.abs(clock.sample(t+.01).beat - truth - .01*bpm/60)*60000/bpm);
      }
      expect(Math.max(...errors)).toBeLessThan(12);
      expect(medianPhaseErrMs(res.timeline, fx.beatTimes!, targetBpm, 19)).toBeLessThan(12);
    }
  });

  it('detects 4-beat bass kill return and filter-sweep riser drop as impact within 80 ms', () => {
    const bk = makeBassKillFixture(126);
    const bkRes = runFixture(bk.pcm, bk.sampleRate);
    const bkImp = bkRes.onsets.filter((o) => o.type === 'impact');
    expect(bkImp.length).toBe(1);
    expect((bkImp[0].time - bk.dropTimes![0]) * 1000).toBeLessThanOrEqual(80);
    expect((bkImp[0].time - bk.dropTimes![0]) * 1000).toBeGreaterThanOrEqual(-15);

    const sw = makeFilterSweepRiserFixture(126);
    const swRes = runFixture(sw.pcm, sw.sampleRate);
    const swImp = swRes.onsets.filter((o) => o.type === 'impact');
    expect(swImp.length).toBe(1);
    expect((swImp[0].time - sw.dropTimes![0]) * 1000).toBeLessThanOrEqual(80);
    const buRiser = mean(
      swRes.timeline
        .filter((s) => s.time >= sw.buildupLast4Bars![0][0] + 1.5 && s.time < sw.buildupLast4Bars![0][1])
        .map((s) => s.riser),
    );
    const grRiser = mean(
      swRes.timeline
        .filter((s) => s.time >= sw.grooveWindows![0][0] && s.time < sw.grooveWindows![0][1])
        .map((s) => s.riser),
    );
    expect(buRiser).toBeGreaterThan(0.55);
    expect(grRiser).toBeLessThan(0.3);
  });

  it('auto-gains loud, very quiet (-30 dB), and clipped inputs consistently', () => {
    const loud = runFixture(makeFourOnFloorFixture('loud', 126, 16, 48000, { levelScale: 1.6 }).pcm, 48000);
    const quiet = runFixture(makeFourOnFloorFixture('quiet', 126, 16, 48000, { levelScale: 0.032 }).pcm, 48000);
    const clip = runFixture(makeFourOnFloorFixture('clip', 126, 16, 48000, { levelScale: 1.0, clipDrive: 4.0 }).pcm, 48000);

    const lvlLoud = mean(loud.timeline.filter((s) => s.time >= 4).map((s) => s.level));
    const lvlQuiet = mean(quiet.timeline.filter((s) => s.time >= 4).map((s) => s.level));
    const lvlClip = mean(clip.timeline.filter((s) => s.time >= 4).map((s) => s.level));

    expect(Math.abs(lvlLoud - lvlQuiet)).toBeLessThan(0.18);
    expect(lvlQuiet).toBeGreaterThan(0.5);
    expect(lvlLoud).toBeGreaterThan(0.55);
    expect(lvlClip).toBeGreaterThan(0.55);
    expect(Math.abs(median(clip.timeline.filter((s) => s.time >= 8).map((s) => s.bpm)) - 126)).toBeLessThan(0.3);
  });

  it('detects vinyl scratch gestures and stays quiet on normal grooves', () => {
    const sc = makeScratchFixture(6);
    const scRes = runFixture(sc.pcm, sc.sampleRate);
    const maxScratch = Math.max(...scRes.timeline.filter((s) => s.time >= 1.5 && s.time <= 4.5).map((s) => s.scratch));
    expect(maxScratch).toBeGreaterThan(0.35);

    const gr = makeFourOnFloorFixture('gr_no_scratch', 126, 12);
    const grRes = runFixture(gr.pcm, gr.sampleRate);
    const meanScratch = mean(grRes.timeline.filter((s) => s.time >= 2).map((s) => s.scratch));
    expect(meanScratch).toBeLessThan(0.12);
  });
});
describe('Transitions and effects', () => {
  it.each([['swap', () => blend()], ['offset', () => blend(.03)], ['echo', echoOut], ['gain', volumeRide]] as const)(
    'tracks a %s without doubling kicks or inventing impacts', (_, fixture) => {
      const fx = fixture();
      const { timeline, onsets } = runFixture(fx.pcm, fx.sampleRate);
      const kicks = onsets.filter(o => o.type === 'kick').map(o => o.time);
      expect(kickF1(fx.kickTimes!, kicks)).toBeGreaterThan(.95);
      expect(kicks.every((t, i) => i === 0 || t - kicks[i - 1] > .35)).toBe(true);
      expect(onsets.filter(o => o.type === 'impact')).toHaveLength(0);
      expect(medianPhaseErrMs(timeline, fx.beatTimes!, 126)).toBeLessThan(12);
      expect(Math.abs(median(timeline.filter(s => s.time > 8).map(s => s.bpm)) - 126)).toBeLessThan(.1);
    });

  it('recognizes an EQ return even without a kick at the instant of the swap', () => {
    const fx = makeBassKillFixture();
    const sr = fx.sampleRate;
    const drop = fx.dropTimes![0];
    const start = Math.round(drop*sr);
    for (let i = 0; i < sr*.36; i++) {
      const v = .33*Math.sin(2*Math.PI*55*i/sr);
      fx.pcm[2*(i+start)] = fx.pcm[2*(i+start)+1] = v;
    }
    const core = new DspCore();
    const arrivals = [];
    for (let i = 0; i < fx.pcm.length; i += 960) {
      core.push(fx.pcm.subarray(i, i+960), sr, i/(2*sr));
      for (const onset of core.drainOnsets()) {
        if (onset.type === 'impact') arrivals.push((i+960)/(2*sr) - drop);
      }
    }
    expect(arrivals).toHaveLength(1);
    expect(arrivals[0]).toBeGreaterThanOrEqual(0);
    expect(arrivals[0]).toBeLessThan(.08);
  });

  it('rejects pitched toms', () => {
    const fx = toms();
    expect(runFixture(fx.pcm, fx.sampleRate).onsets.filter(o => o.type === 'kick' || o.type === 'impact')).toEqual([]);
  });

  // found with real records: one of 24 had such a kick, and the crowd stood still for three minutes
  it('finds the beat of a round kick that has no click', () => {
    for (const bpm of [124, 128]) {
      const fx = makeRoundKickFixture(bpm, 20);
      const { onsets, timeline } = runFixture(fx.pcm, fx.sampleRate);
      const late = timeline.filter((s) => s.time > 9);
      expect(Math.max(...late.map((s) => Math.abs(s.bpm - bpm)))).toBeLessThan(0.5);
      expect(Math.min(...late.map((s) => s.beatConfidence))).toBeGreaterThan(0.5);
      expect(kickF1(fx.kickTimes!.filter((t) => t > 9), onsets.filter((o) => o.type === 'kick' && o.time > 9).map((o) => o.time))).toBeGreaterThan(0.85);
      expect(medianPhaseErrMs(timeline, fx.beatTimes!, bpm, 9)).toBeLessThan(20);
    }
  });

  it('hears nothing new in a record with clear kicks', () => {
    const fx = makeFourOnFloorFixture('clear', 126, 20);
    expect(kickF1(fx.kickTimes!, runFixture(fx.pcm, fx.sampleRate).onsets.filter((o) => o.type === 'kick').map((o) => o.time))).toBeGreaterThan(0.97);
  });

  it('keeps the beat while the kicks play something else for a moment', () => {
    for (const [bpm, step] of [[126, 0.75], [126, 0.5], [90, 0.5], [128, 1.5]]) {
      const fx = makeKickPatternFixture(bpm, step, 20, 4, 32);
      const { timeline } = runFixture(fx.pcm, fx.sampleRate);
      const wrong = timeline.filter((s) => s.time > 8 && Math.abs(s.bpm - bpm) > 1).length;
      expect(`${bpm}/${step}: ${wrong}`).toBe(`${bpm}/${step}: 0`);
      expect(medianPhaseErrMs(timeline, fx.beatTimes!, bpm, 26)).toBeLessThan(12);
    }
  });

  it('still follows another record whose tempo looks like such a mistake', () => {
    const fx = makeHardCutFixture(126, 168, 20, 34);
    const { timeline } = runFixture(fx.pcm, fx.sampleRate);
    expect(Math.max(...timeline.filter((s) => s.time > 8 && s.time < 19).map((s) => Math.abs(s.bpm - 126)))).toBeLessThan(0.5);
    expect(Math.max(...timeline.filter((s) => s.time > 28).map((s) => Math.abs(s.bpm - 168)))).toBeLessThan(0.5);
  });

  it('requires two missing beats, including at quiet gain', () => {
    for (const beats of [1, 2, 4]) {
      const fx = makeBassKillFixture(126, 48000, beats);
      for (let i = 0; i < fx.pcm.length; i++) fx.pcm[i] *= .032;
      const impacts = runFixture(fx.pcm, fx.sampleRate).onsets.filter(o => o.type === 'impact');
      expect(impacts).toHaveLength(fx.dropTimes!.length);
      if (beats > 1) {
        expect(impacts[0].time - fx.dropTimes![0]).toBeGreaterThanOrEqual(0);
        expect(impacts[0].time - fx.dropTimes![0]).toBeLessThan(.08);
      }
    }
  });

  it('handles the original resonant sweep and a one-beat blackout', () => {
    const fx = makeFilterSweepRiserFixture(126, 48000, true);
    const { timeline, onsets } = runFixture(fx.pcm, fx.sampleRate);
    const impacts = onsets.filter(o => o.type === 'impact');
    expect(impacts).toHaveLength(1);
    expect(Math.abs(impacts[0].time - fx.dropTimes![0])).toBeLessThan(.08);
    const [from, to] = fx.buildupLast4Bars![0];
    expect(mean(timeline.filter(s => s.time >= from && s.time < to).map(s => s.riser))).toBeGreaterThan(.6);
  });

  it('holds phase across repeated noisy hints, blackout and a deck cut', () => {
    const engine = new DspCore();
    const fx = makeHardCutFixture();
    const errors: number[] = [];
    for (let i = 0; i < fx.pcm.length; i += 960) {
      const t = i / 96000;
      const after = t >= 12.11;
      const bpm = after ? 138 : 124;
      const actual = after ? 96 + (t - 12.11)*bpm/60 : t*bpm/60;
      if (i % 9600 === 0) {
        engine.setClock({ time: t, beat: actual + .08 * Math.cos(t*9) * bpm/60, bpm, confidence: .95 });
      }
      const pcm = fx.pcm.subarray(i, i+960);
      if (t >= 6 && t < 11) pcm.fill(0);
      engine.push(pcm, 48000, t);
      const f = engine.sample(t+.01);
      if ((t > 4 && t < 12) || t > 16.11) {
        errors.push(Math.abs(f.beat - actual - .01*bpm/60)*60000/bpm);
      }
    }
    expect(Math.max(...errors)).toBeLessThan(12);
  });
});

it.skipIf(!hasFfmpeg)('verifies the decoded second deck against its own grid and both drops', { timeout: 15000 }, () => {
  const dir = path.join(ROOT, 'public', 'assets', 'demo');
  const gt = JSON.parse(fs.readFileSync(path.join(dir, 'demo2.json'), 'utf8')) as {
    audioFile: string; bpm: number; durationSec: number; kicks: number[]; drops: number[];
    sections: Array<{ kind: Section; startBeat: number; endBeat: number }>;
    decodedCheck: { lufs: number };
  };
  const first = JSON.parse(fs.readFileSync(path.join(dir, 'demo.json'), 'utf8'));
  expect(Math.abs(gt.decodedCheck.lufs - first.decodedCheck.lufs)).toBeLessThan(.2);
  expect(gt.bpm).toBe(128);
  expect(gt.sections[0].endBeat).toBe(32);
  expect(gt.sections.at(-1)!.startBeat).toBe(352);
  expect(gt.drops.length).toBe(2);
  const pcm = decodeToF32(path.join(dir, gt.audioFile));
  expect(pcm.length).toBe(180*96000);
  expect(pcm.every(x => Math.abs(x) < 1)).toBe(true);
  const { timeline, onsets, msPerSec } = runFixture(pcm, 48000);
  expect(msPerSec).toBeLessThan(40);
  expect(Math.abs(median(timeline.filter(s => s.time > 8).map(s => s.bpm)) - 128)).toBeLessThan(.1);
  expect(medianPhaseErrMs(timeline, gt.kicks, gt.bpm)).toBeLessThan(12);
  expect(kickF1(gt.kicks, onsets.filter(o => o.type === 'kick').map(o => o.time))).toBeGreaterThan(.95);
  const hits = onsets.filter(o => o.type === 'impact');
  expect(hits).toHaveLength(2);
  hits.forEach((hit, i) => expect(Math.abs(hit.time - gt.drops[i])).toBeLessThan(.08));
  for (const s of gt.sections) {
    const part = timeline.filter(x => x.time >= Math.max(s.startBeat, s.endBeat-16)*60/128 && x.time < s.endBeat*60/128);
    if (s.kind === 'buildup') expect(mean(part.map(x => x.riser))).toBeGreaterThan(.6);
    if (s.kind === 'groove') expect(mean(part.map(x => x.riser))).toBeLessThan(.3);
  }
});

