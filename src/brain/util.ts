export const clamp = (x: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, x));
export const clamp01 = (x: number): number => Math.min(1, Math.max(0, x));
export const smoothstep = (a: number, b: number, x: number): number => { const t = clamp01((x - a) / (b - a)); return t * t * (3 - 2 * t); };
/** frame-rate independent approach: moves `from` towards `to`, reaching ~63 % after `tau` seconds */
export const approach = (from: number, to: number, dt: number, tau: number): number => (tau <= 0 ? to : to + (from - to) * Math.exp(-dt / tau));
/** wrap x into (-m/2, m/2] */
export const wrap = (x: number, m: number): number => x - m * Math.round(x / m);
export const mod = (x: number, m: number): number => ((x % m) + m) % m;

/** small deterministic random generator */
export function seeded(seed: number): () => number {
  let s = seed >>> 0 || 1;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
export function hashString(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
  return h >>> 0;
}
