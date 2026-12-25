/**
 * LIGHTS MODULE: moving heads, lasers, strobes, blinders, LED ring and wall tubes.
 *
 * CueEngine decides what is on, the four systems draw it, this file turns it into light on the room. The rule behind the room
 * light: people are lit by beams, kicks and flashes that move, never by an even wash.
 */
import * as THREE from 'three';
import type { ModuleFactory, ShowEvent, ShowModule, ShowState, StageContext } from '../core/types';
import { CueEngine } from './cue';
import { MovingHeadRig } from './fixtures';
import { LaserSystem } from './lasers';
import { PixelsAndStrobes } from './pixels';
import { resetSharedBeamField } from './shared';

const WORK_LIGHT_COLOR = new THREE.Color(0.55, 0.46, 0.36);
const WHITE = new THREE.Color(1, 1, 1);

const createLightsModule: ModuleFactory = (): ShowModule => {
  const cueEngine = new CueEngine();
  const rig = new MovingHeadRig();
  const lasers = new LaserSystem();
  const pixels = new PixelsAndStrobes();
  const tint = new THREE.Color();
  const face = new THREE.Color();

  return {
    name: 'lights',

    init(ctx: StageContext): void {
      ctx.reportProgress(0.1, 'moving heads');
      rig.init(ctx);
      ctx.reportProgress(0.45, 'lasers');
      lasers.init(ctx);
      ctx.reportProgress(0.8, 'ring, tubes & strobes');
      pixels.init(ctx);
      ctx.reportProgress(1.0, 'lights ready');
    },

    onEvent(event: ShowEvent): void {
      cueEngine.onEvent(event);
    },

    update(show: ShowState, ctx: StageContext): void {
      resetSharedBeamField(show.time);

      const cue = cueEngine.update(show, ctx.quality);
      const L = ctx.lighting;

      L.hazeDensity = cue.hazeDensity;
      // The LED walls have already added their glow. The desk dims it with the rig, or no beat would ever be black
      L.washes.stage.multiplyScalar(cue.room);
      L.washes.back.multiplyScalar(cue.room);

      if (show.section === 'silence') {
        // Dim work light over the empty room + one lonely spotlight on the DJ booth (rendered by MovingHeadRig)
        L.addAmbient(WORK_LIGHT_COLOR, 0.045 * cue.master);
        L.addWash('stage', WORK_LIGHT_COLOR, 0.08 * cue.master);
        L.addHaze(WORK_LIGHT_COLOR, 0.0015 * cue.master);
      } else if (cue.master > 0.01) {
        const power = cue.wash * cue.master * cue.hesitation;
        tint.copy(cue.colA).lerp(cue.colB, 0.35);
        L.addAmbient(tint, (0.002 + 0.008 * cue.wash) * cue.master);

        // faces from the stage and edges from the balcony take turns, so the light jumps through the crowd on every beat
        const back = cue.dropBeats >= 0 && cue.contrastFlip === 1;
        // some white in the light for the faces: skin under pure blue or violet is nearly black
        L.addWash('stage', face.copy(cue.colA).lerp(WHITE, 0.3), power * (cue.dropBeats < 0 ? 0.7 : back ? 0.4 : 1) * (1 - cue.bassCut * 0.72));
        L.addWash('back', cue.colB, power * (cue.dropBeats < 0 ? 1.3 : back ? 1.6 : 0.5) * (1 - cue.bassCut * 0.35));
        L.addHaze(tint, (0.0012 + 0.004 * cue.wash) * cue.master);
      }

      rig.update(show, cue, ctx);
      // the ring moves here, lasers that start on it follow
      pixels.update(show, cue, ctx);
      lasers.update(show, cue, ctx);
    },

    onQualityChanged(ctx: StageContext): void {
      rig.onQualityChanged(ctx);
    },

    dispose(): void {
      rig.dispose();
      lasers.dispose();
      pixels.dispose();
    },
  };
};

export default createLightsModule;
