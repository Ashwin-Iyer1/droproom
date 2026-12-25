/**
 * DROPROOM FX MODULE
 *
 * Orchestrates all deterministic club special effects:
 *   - CO2 cryogenic jets (4 at the crowd barrier + 6 on the side balconies, lit by the live rig)
 *   - Confetti (~4,000 tumbling foil pieces lit by drDiffuse + drSpecular, reaching the camera)
 *   - Cold-spark fountains (along both side balconies, first 6 beats of a big drop)
 *   - Flame jets (`pyro` events)
 *   - Low-lying stage fog rolling over the deck and spilling toward the barrier
 *   - Atmospheric dust motes glowing inside live beams & pools
 *
 * Everything is driven analytically from `show.time` and event trigger timestamps so
 * seeks and screenshots repeat identically.
 */
import type { ModuleFactory, ShowEvent, ShowModule, ShowState, StageContext } from '../core/types';
import { clamp01 } from '../lights/math';
import { AtmosphereSystem } from './atmosphere';
import { CO2_TOTAL_DURATION, Co2System } from './co2';
import { ConfettiSystem } from './confetti';
import { PYRO_DURATION, SparksAndPyroSystem } from './sparks-pyro';

const createFxModule: ModuleFactory = (): ShowModule => {
  const co2 = new Co2System();
  const confetti = new ConfettiSystem();
  const sparksPyro = new SparksAndPyroSystem();
  const atmosphere = new AtmosphereSystem();

  let lastTime = -1;
  let co2Time = -100, co2Strength = 1;
  let confettiTime = -100;
  let pyroTime = -100, pyroStrength = 1;
  let accentTime = -100;
  let dropTime = -100, dropStrength = 0;

  const resetTriggers = (): void => { co2Time = confettiTime = pyroTime = accentTime = dropTime = -100; };

  return {
    name: 'fx',

    init(ctx: StageContext): void {
      ctx.reportProgress(0.15, 'CO2 jets');
      co2.init(ctx);
      ctx.reportProgress(0.45, 'confetti');
      confetti.init(ctx);
      ctx.reportProgress(0.75, 'sparks & pyro');
      sparksPyro.init(ctx);
      ctx.reportProgress(0.95, 'stage fog & motes');
      atmosphere.init(ctx);
      ctx.reportProgress(1.0, 'fx ready');
    },

    onEvent(event: ShowEvent): void {
      switch (event.type) {
        case 'co2': co2Time = event.time; co2Strength = Math.max(0.55, event.strength); break;
        case 'confetti': confettiTime = event.time; break;
        case 'pyro': pyroTime = event.time; pyroStrength = Math.max(0.65, event.strength); break;
        case 'drop': dropTime = event.time; dropStrength = event.strength; break;
        case 'fxHit': case 'hotcue': accentTime = event.time; break;
        default: break;
      }
    },

    update(show: ShowState, ctx: StageContext): void {
      if (lastTime >= 0 && (show.time < lastTime - 0.01 || show.time - lastTime > 0.5)) {
        resetTriggers();
        // jumped into a running drop: its effects started when it did
        if (show.section === 'drop') {
          dropTime = co2Time = confettiTime = show.time - show.sectionTime;
          dropStrength = co2Strength = 1;
        }
      }
      lastTime = show.time;

      const bps = (show.bpm > 10 ? show.bpm : 128) / 60;
      const co2Age = inRange(show.time - co2Time, CO2_TOTAL_DURATION);
      const pyroAge = inRange(show.time - pyroTime, PYRO_DURATION);

      // Cold sparks are a punctuation mark: 6 beats at a big drop, a short spit on an accent, never in a build-up
      let sparks = 0;
      const dropBeats = (show.time - dropTime) * bps;
      if (dropBeats >= 0 && dropBeats < 6 && dropStrength > 0.55) sparks = clamp01((6 - dropBeats) / 2) * dropStrength;
      const accentAge = show.time - accentTime;
      if (accentAge >= 0 && accentAge < 0.7 && (show.section === 'groove' || show.section === 'drop')) sparks = Math.max(sparks, 0.7 * (1 - accentAge / 0.7));
      if (show.section === 'buildup') sparks = 0;

      const blow = co2Age >= 0 ? (1 - co2Age / CO2_TOTAL_DURATION) * co2Strength : 0;
      co2.update(show, co2Age, co2Strength, ctx);
      confetti.update(show, show.time - confettiTime);
      sparksPyro.update(show, sparks, pyroAge, pyroStrength, ctx);
      atmosphere.update(show, clamp01(blow));
    },

    onQualityChanged(ctx: StageContext): void {
      confetti.onQualityChanged(ctx);
      sparksPyro.onQualityChanged(ctx);
      atmosphere.onQualityChanged(ctx);
    },

    dispose(): void {
      co2.dispose();
      confetti.dispose();
      sparksPyro.dispose();
      atmosphere.dispose();
    },
  };
};

/** the age of an effect, or -1 when it is not running */
function inRange(age: number, length: number): number {
  return age >= 0 && age <= length ? age : -1;
}

export default createFxModule;
