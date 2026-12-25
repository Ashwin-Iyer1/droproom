/**
 * Club acoustic space: synthesized venue impulse response, near/mid/far spatial layers,
 * music-aware ducking, gentle bus compression, and brickwall safety limiting.
 */
import { VENUE } from '../core/venue';

export type DistanceLayer = 'near' | 'mid' | 'far';

/** Simple deterministic Mulberry32 PRNG for repeatable impulse generation. */
function makeRng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Synthesize a short stereo club room impulse response matched to VENUE dimensions
 * (40 m wide x 49.5 m long x 12.5 m tall, crowd-damped high frequencies, ~1.05 s RT60).
 */
export function buildClubImpulseResponse(ctx: BaseAudioContext): AudioBuffer {
  const sr = ctx.sampleRate;
  const durationSec = 1.15;
  const length = Math.max(1, Math.round(sr * durationSec));
  const buffer = ctx.createBuffer(2, length, sr);
  const L = buffer.getChannelData(0);
  const R = buffer.getChannelData(1);

  const speedOfSound = 343;
  const width = VENUE.roomHalfW * 2;               // 40 m
  const depth = VENUE.roomFrontZ - VENUE.roomBackZ; // 49.5 m
  const height = VENUE.ceilingY;                    // 12.5 m

  // Early reflections from ceiling, side walls, balcony undersides, back wall, and corners
  const reflections: ReadonlyArray<{ distM: number; gain: number; pan: number }> = [
    { distM: (height - VENUE.eye[1]) * 1.8, gain: 0.48, pan: 0.0 },        // ceiling bounce
    { distM: width * 0.48, gain: 0.42, pan: -0.78 },                        // left side wall
    { distM: width * 0.51, gain: 0.42, pan: 0.78 },                         // right side wall
    { distM: width * 0.64, gain: 0.32, pan: -0.52 },                        // left balcony fascia
    { distM: width * 0.67, gain: 0.31, pan: 0.55 },                         // right balcony fascia
    { distM: depth * 0.45, gain: 0.28, pan: -0.22 },                        // mid-room floor/truss
    { distM: depth * 0.52, gain: 0.27, pan: 0.26 },
    { distM: depth * 0.78, gain: 0.22, pan: -0.35 },                        // back balcony overhang
    { distM: depth * 0.84, gain: 0.21, pan: 0.32 },
    { distM: depth * 0.96, gain: 0.17, pan: 0.08 },                         // rear wall slap (diffused)
  ];

  const rngL = makeRng(0x51a7c10b);
  const rngR = makeRng(0x9e3779b9);

  // Stamp short smeared bursts for early reflections (avoids metallic comb clicks)
  for (const ref of reflections) {
    const center = Math.round((ref.distM / speedOfSound) * sr);
    const spread = Math.round(0.004 * sr);
    const angle = (ref.pan + 1) * 0.25 * Math.PI;
    const gL = ref.gain * Math.cos(angle);
    const gR = ref.gain * Math.sin(angle);
    for (let k = -spread; k <= spread; k++) {
      const idx = center + k;
      if (idx < 0 || idx >= length) continue;
      const win = Math.cos((k / (spread + 1)) * Math.PI * 0.5);
      L[idx] += (rngL() * 2 - 1) * gL * win * 0.35;
      R[idx] += (rngR() * 2 - 1) * gR * win * 0.35;
    }
  }

  // Diffuse room tail: 2-band decay (crowd absorbs highs faster than mids)
  const preDelaySamples = Math.round(0.016 * sr);
  const tauMid = 1.05 / 6.91;  // -60 dB at ~1.05 s
  const tauHigh = 0.52 / 6.91; // -60 dB at ~0.52 s (bodies & air damping)
  const lpAlpha = Math.exp((-2 * Math.PI * 2600) / sr);
  const hpAlpha = Math.exp((-2 * Math.PI * 165) / sr);

  let lpL = 0;
  let lpR = 0;
  let hpStateL = 0;
  let hpStateR = 0;
  let prevRawL = 0;
  let prevRawR = 0;

  for (let i = preDelaySamples; i < length; i++) {
    const t = (i - preDelaySamples) / sr;
    // Smooth onset ramp over first 35 ms so reverb blooms organically behind transients
    const bloom = t < 0.035 ? t / 0.035 : 1;
    const envMid = bloom * Math.exp(-t / tauMid);
    const envHigh = bloom * Math.exp(-t / tauHigh);

    const nL = rngL() * 2 - 1;
    const nR = rngR() * 2 - 1;

    lpL = lpAlpha * lpL + (1 - lpAlpha) * nL;
    lpR = lpAlpha * lpR + (1 - lpAlpha) * nR;
    const hiL = nL - lpL;
    const hiR = nR - lpR;

    const tailL = (lpL * envMid * 0.85 + hiL * envHigh * 0.35) * 0.24;
    const tailR = (lpR * envMid * 0.85 + hiR * envHigh * 0.35) * 0.24;

    // 1-pole high-pass (~165 Hz) keeps the club reverb tight and out of the DJ's kick
    const rawL = L[i] + tailL;
    const rawR = R[i] + tailR;
    hpStateL = hpAlpha * (hpStateL + rawL - prevRawL);
    hpStateR = hpAlpha * (hpStateR + rawR - prevRawR);
    prevRawL = rawL;
    prevRawR = rawR;

    L[i] = hpStateL;
    R[i] = hpStateR;
  }

  // Normalize impulse to true unity convolution energy (sqrt(sum(h^2)) = 1 per channel)
  let sumSq = 0;
  for (let i = 0; i < length; i++) sumSq += L[i] * L[i] + R[i] * R[i];
  const channelEnergy = Math.sqrt(sumSq * 0.5 + 1e-12);
  const scale = 1.0 / channelEnergy;
  for (let i = 0; i < length; i++) {
    L[i] *= scale;
    R[i] *= scale;
  }

  return buffer;
}

/** Soft-knee safety waveshaper curve: linear up to 0.82, asymptotically capped at 0.94 (-0.54 dBFS). */
function buildSafetyLimiterCurve(samples = 2048): Float32Array<ArrayBuffer> {
  const curve = new Float32Array(new ArrayBuffer(samples * 4));
  const knee = 0.82;
  const ceiling = 0.94;
  const span = ceiling - knee;
  for (let i = 0; i < samples; i++) {
    const x = (i / (samples - 1)) * 2 - 1;
    const ax = Math.abs(x);
    if (ax <= knee) {
      curve[i] = x;
    } else {
      const y = knee + span * Math.tanh((ax - knee) / span);
      curve[i] = x < 0 ? -y : y;
    }
  }
  return curve;
}

export interface LayerInputs {
  readonly near: GainNode;
  readonly mid: GainNode;
  readonly far: GainNode;
}

export interface ClubRoomGraph {
  readonly layers: LayerInputs;
  readonly bedBus: GainNode;
  readonly bedDuckGain: GainNode;
  readonly oneshotDuckGain: GainNode;
  readonly masterGain: GainNode;
  readonly muteGain: GainNode;
  dispose(): void;
}

/**
 * Wire the full club crowd audio graph into `ctx.destination`:
 *   [near / mid / far] -> dry + reverb sends -> oneshotDuckGain \
 *   [bedBus] -> bedDuckGain -> dry + subtle reverb               +-> HPF -> presence EQ -> busComp -> limiter -> safetyClip -> masterGain -> muteGain -> destination
 */
export function createClubRoomGraph(ctx: BaseAudioContext): ClubRoomGraph {
  const nodes: AudioNode[] = [];
  const track = <T extends AudioNode>(n: T): T => {
    nodes.push(n);
    return n;
  };

  // Shared master chain
  const mixBus = track(ctx.createGain());
  mixBus.gain.value = 1.0;

  const masterHpf = track(ctx.createBiquadFilter());
  masterHpf.type = 'highpass';
  masterHpf.frequency.value = 115;
  masterHpf.Q.value = 0.707;

  // Gentle presence carve (-1.5 dB at 2.8 kHz) keeps multi-hour sets comfortable without dulling claps
  const fatigueCarve = track(ctx.createBiquadFilter());
  fatigueCarve.type = 'peaking';
  fatigueCarve.frequency.value = 2800;
  fatigueCarve.Q.value = 1.1;
  fatigueCarve.gain.value = -1.5;

  const warmthShelf = track(ctx.createBiquadFilter());
  warmthShelf.type = 'peaking';
  warmthShelf.frequency.value = 420;
  warmthShelf.Q.value = 0.8;
  warmthShelf.gain.value = 0.8;

  // Gentle bus glue compressor (leaves quiet breakdown uncompressed for wide club contrast)
  const busComp = track(ctx.createDynamicsCompressor());
  busComp.threshold.value = -13;
  busComp.knee.value = 14;
  busComp.ratio.value = 2.6;
  busComp.attack.value = 0.015;
  busComp.release.value = 0.18;

  // Fast brickwall limiter
  const limiter = track(ctx.createDynamicsCompressor());
  limiter.threshold.value = -3.0;
  limiter.knee.value = 2.0;
  limiter.ratio.value = 20;
  limiter.attack.value = 0.001;
  limiter.release.value = 0.06;

  // Zero-overshoot soft ceiling (-0.54 dBFS max)
  const safetyClip = track(ctx.createWaveShaper());
  safetyClip.curve = buildSafetyLimiterCurve();
  safetyClip.oversample = '2x';

  const masterGain = track(ctx.createGain());
  masterGain.gain.value = 0.85;

  const muteGain = track(ctx.createGain());
  muteGain.gain.value = 1.0;

  mixBus.connect(masterHpf);
  masterHpf.connect(fatigueCarve);
  fatigueCarve.connect(warmthShelf);
  warmthShelf.connect(busComp);
  busComp.connect(limiter);
  limiter.connect(safetyClip);
  safetyClip.connect(masterGain);
  masterGain.connect(muteGain);
  muteGain.connect(ctx.destination);

  // Convolution reverb return
  const reverbSend = track(ctx.createGain());
  reverbSend.gain.value = 1.0;

  const convolver = track(ctx.createConvolver());
  convolver.normalize = false;
  convolver.buffer = buildClubImpulseResponse(ctx);

  const wetHpf = track(ctx.createBiquadFilter());
  wetHpf.type = 'highpass';
  wetHpf.frequency.value = 185;
  wetHpf.Q.value = 0.707;

  const wetLpf = track(ctx.createBiquadFilter());
  wetLpf.type = 'lowpass';
  wetLpf.frequency.value = 5400;
  wetLpf.Q.value = 0.707;

  const wetReturn = track(ctx.createGain());
  wetReturn.gain.value = 0.38;

  reverbSend.connect(convolver);
  convolver.connect(wetHpf);
  wetHpf.connect(wetLpf);
  wetLpf.connect(wetReturn);
  wetReturn.connect(mixBus);

  // One-shot ducking bus (gentle trim so cheers sit cleanly on top of loud music)
  const oneshotDuckGain = track(ctx.createGain());
  oneshotDuckGain.gain.value = 1.0;
  oneshotDuckGain.connect(mixBus);

  // Helper to wire one spatial depth layer
  const makeLayer = (dry: number, wet: number, lpHz: number | null): GainNode => {
    const input = track(ctx.createGain());
    input.gain.value = 1.0;

    let tap: AudioNode = input;
    if (lpHz !== null) {
      const lp = track(ctx.createBiquadFilter());
      lp.type = 'lowpass';
      lp.frequency.value = lpHz;
      lp.Q.value = 0.65;
      input.connect(lp);
      tap = lp;
    }

    const dryGain = track(ctx.createGain());
    dryGain.gain.value = dry;
    tap.connect(dryGain);
    dryGain.connect(oneshotDuckGain);

    const wetGain = track(ctx.createGain());
    wetGain.gain.value = wet;
    tap.connect(wetGain);
    wetGain.connect(reverbSend);

    return input;
  };

  const layers: LayerInputs = {
    near: makeLayer(1.0, 0.22, null),
    mid: makeLayer(0.88, 0.48, 9800),
    far: makeLayer(0.58, 0.80, 5800),
  };

  // Room bed bus: routed through bedDuckGain into mixBus + light room glue
  const bedBus = track(ctx.createGain());
  bedBus.gain.value = 1.0;

  const bedDuckGain = track(ctx.createGain());
  bedDuckGain.gain.value = 1.0;

  const bedDry = track(ctx.createGain());
  bedDry.gain.value = 0.92;

  const bedWet = track(ctx.createGain());
  bedWet.gain.value = 0.22;

  bedBus.connect(bedDuckGain);
  bedDuckGain.connect(bedDry);
  bedDry.connect(mixBus);
  bedDuckGain.connect(bedWet);
  bedWet.connect(reverbSend);

  return {
    layers,
    bedBus,
    bedDuckGain,
    oneshotDuckGain,
    masterGain,
    muteGain,
    dispose() {
      for (const n of nodes) {
        try {
          n.disconnect();
        } catch {
          // Ignore already-disconnected nodes
        }
      }
    },
  };
}
