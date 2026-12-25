import { makeFourOnFloorFixture, synthHatShot, synthKickShot, type SynthFixture } from './synth-fixtures';

const sr = 48000;
const period = 60 / 126;

/** Blend for 32 beats after 16 beats solo. Swap lows at the midpoint.
 * The offset case also leaves both kicks up for eight beats. Count the
 * combined transient once, against the deck carrying the bass. */
export function blend(offset = 0): SynthFixture {
  const dur = 64 * period;
  const a = makeFourOnFloorFixture('blend', 126, dur, sr);
  const b = makeFourOnFloorFixture('incoming', 126, dur, sr, { denseSynths: false });
  const kick = synthKickShot(sr, 55, .19, .26);
  const hat = synthHatShot(sr);
  const delay = Math.round(offset * sr);
  const pcm = a.pcm;
  const kickTimes = [];
  for (let n = 0; n < 64; n++) {
    const start = Math.round(n*period*sr);
    kickTimes.push(n*period + (n >= 32 ? offset : 0));
    for (let i = 0; i < kick.length; i++) {
      const j = 2*(start+i);
      b.pcm[j] += kick[i]*.32;
      b.pcm[j+1] += kick[i]*.32;
    }
    for (let i = 0; i < hat.length; i++) b.pcm[2*(start+i+4300)] += .22*hat[i];
  }
  for (let ch = 0; ch < 2; ch++) {
    let lowA = 0, lowB = 0;
    for (let i = ch; i < pcm.length; i += 2) {
      const beat = i/(2*sr*period);
      const x = pcm[i], y = b.pcm[i-2*delay] ?? 0;
      lowA += .033*(x-lowA);
      lowB += .033*(y-lowB);
      const out = Math.max(0, Math.min(1, (48-beat)/14));
      const incoming = Math.max(0, Math.min(1, (beat-16)/13));
      const cutA = beat >= (offset ? 36 : 32);
      const cutB = beat < (offset ? 28 : 32);
      pcm[i] = Math.tanh(out*(x-(cutA ? lowA : 0)) + incoming*(y-(cutB ? lowB : 0)));
    }
  }
  return { ...a, name: offset ? 'blend_30ms' : 'blend_swap', kickTimes, beatTimes: kickTimes };
}

export function echoOut(): SynthFixture {
  const fx = makeFourOnFloorFixture('echo_out', 126, 40*period, sr);
  const cut = 32 * period;
  const tap = Math.round(.75*period*sr);
  for (let ch = 0; ch < 2; ch++) {
    let lp = 0;
    for (let i = 2*Math.round(sr*cut)+ch; i < fx.pcm.length; i += 2) {
      lp += .30*(fx.pcm[i-2*tap]-lp);
      fx.pcm[i] = lp*.55;
    }
  }
  fx.kickTimes = fx.beatTimes = fx.kickTimes!.filter(t => t < cut);
  return fx;
}

export function volumeRide(): SynthFixture {
  const fx = makeFourOnFloorFixture('master_ride', 126, 48*period, sr);
  for (let i = 0; i < fx.pcm.length; i++) {
    const beat = i/(2*period*sr);
    const db = -18 * Math.min(1, Math.max(0, Math.min(beat-14, 25-beat)));
    fx.pcm[i] *= 10 ** (db / 20);
  }
  return fx;
}

export function toms(): SynthFixture {
  const pcm = new Float32Array(sr*12);
  for (let n = 0; n < 16; n++) {
    const start = Math.round(n*.35*sr);
    let phase = 0;
    for (let j = 0; j < sr*.32; j++) {
      const t = j/sr;
      phase += 2*Math.PI*(120+30*(n%3)+60*Math.exp(-t/.03))/sr;
      const body = Math.sin(phase) + .18*Math.sin(1.56*phase);
      const hit = .22*Math.sin(17.8*phase)*Math.exp(-t/.003);
      pcm[2*(start+j)] = pcm[2*(start+j)+1] = .6*(body*Math.exp(-t/.105)+hit);
    }
  }
  return { name: 'toms', sampleRate: sr, pcm, durationSec: 6, kickTimes: [], dropTimes: [] };
}


