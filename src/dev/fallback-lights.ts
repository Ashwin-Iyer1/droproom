/**
 * Stand-in light show for the harness when the real `lights` module is not loaded, so that a crowd, venue or booth
 * developed on its own is lit roughly the way it will be in the finished club. No visible beams.
 */
import * as THREE from 'three';
import type { ShowModule } from '../core/types';
import { VENUE } from '../core/venue';

export default function createFallbackLights(): ShowModule {
  const origin = new THREE.Vector3(), direction = new THREE.Vector3();
  const spot = { origin, direction, color: new THREE.Color(), intensity: 1, halfAngle: 0.13, softness: 0.4, gobo: 0, goboRotation: 0 };
  return {
    name: 'fallback-lights',
    init() {},
    update(show, ctx) {
      const L = ctx.lighting, p = show.palette, on = 1 - show.blackout;
      const drop = show.section === 'drop', build = show.section === 'buildup', calm = show.section === 'breakdown';
      const k = show.kick;
      L.addWash('stage', p.a, on * (calm ? 0.30 : drop ? 0.55 + 0.9 * k : 0.35 + 0.45 * k));
      L.addWash('back', p.b, on * (calm ? 0.55 : drop ? 0.9 + 0.7 * k : 0.6));
      L.addWash('left', p.c, on * (0.18 + 0.25 * show.snare));
      L.addWash('right', p.a, on * (0.18 + 0.25 * show.snare));
      L.addWash('top', p.b, on * 0.10);
      const rate = ctx.quality.reduceFlashing ? 1 : 4;
      const gate = (show.beat * rate) % 1 < 0.35 ? 1 : 0;
      if (drop && show.dropEnergy > 0.8) L.addStrobe(p.c, gate * 0.9 * ctx.quality.strobeIntensity);
      if (build) L.addStrobe(p.c, gate * 0.6 * show.buildup * on * ctx.quality.strobeIntensity);
      let i = 0;
      for (const z of VENUE.trussZ) {
        for (let n = 0; n < 8; n++, i++) {
          const x = -12 + n * 3.43;
          const swing = Math.sin(show.beat * Math.PI * 0.25 + n * 0.7 + z) * 0.5;
          const tilt = Math.cos(show.beat * Math.PI * 0.125 + n * 0.45) * 0.45;
          origin.set(x, VENUE.trussY - 0.4, z);
          direction.set(swing, -1, tilt).normalize();
          spot.color.copy(i % 3 === 0 ? p.b : i % 3 === 1 ? p.a : p.c);
          spot.intensity = on * (calm ? 0.8 : 1.5 + 2 * k);
          spot.gobo = drop ? 1 : 0;
          spot.goboRotation = show.beat * 0.4;
          L.addPool(spot);
        }
      }
    },
  };
}
