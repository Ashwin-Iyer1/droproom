/**
 * DROPROOM BOOTH MODULE
 *
 * Places the custom DJ booth desk, exact 1:1 working Pioneer DDJ-FLX4 replica, live/fallback
 * laptop on a low stand, booth monitor speakers with bass-driven woofers, gooseneck tungsten lamp,
 * crowd-facing beat LED pattern, and lived-in DJ props.
 */
import * as THREE from 'three';
import type { ModuleFactory, ShowModule, ShowState, StageContext } from '../core/types';
import { VENUE } from '../core/venue';
import { createDeskAndProps, type DeskPropsInstance } from './desk-props';
import { FLX4, MM } from './flx4-layout';
import { createFlx4, type Flx4Instance, type SmoothedController } from './flx4-model';
import { createLaptop, type LaptopInstance } from './laptop';
import { createBoothLocalUniforms, type BoothLocalLightUniforms } from './lighting-ext';

const createBoothModule: ModuleFactory = (): ShowModule => {
  const root = new THREE.Group();
  root.name = 'booth-root';

  let localUniforms: BoothLocalLightUniforms | null = null;
  let flx4: Flx4Instance | null = null;
  let laptop: LaptopInstance | null = null;
  let deskProps: DeskPropsInstance | null = null;
  let initialized = false;

  // Smoothed controller state (tau ~ 24 ms keeps visual lag well under 60 ms while smoothing 20 Hz updates)
  const smooth: SmoothedController = {
    jogAngle: [0, 0],
    jogTouched: [0, 0],
    tempo: [0, 0],
    trim: [0, 0],
    hi: [0, 0],
    mid: [0, 0],
    low: [0, 0],
    filter: [0, 0],
    fader: [1, 0],
    audible: [1, 0],
    pads: [new Float32Array(8), new Float32Array(8)],
    crossfader: 0,
    fxDepth: 0,
    fxOn: 0,
  };

  const snapToShow = (show: ShowState): void => {
    for (let i = 0; i < 2; i++) {
      const d = show.decks[i];
      smooth.jogAngle[i] = d.jogAngle;
      smooth.jogTouched[i] = d.jogTouched ? 1 : 0;
      smooth.tempo[i] = d.bpm > 0 ? Math.max(-1, Math.min(1, (d.bpm - 128) / 10)) : 0;
      smooth.trim[i] = d.trim;
      smooth.hi[i] = d.hi;
      smooth.mid[i] = d.mid;
      smooth.low[i] = d.low;
      smooth.filter[i] = d.filter;
      smooth.fader[i] = d.fader;
      smooth.audible[i] = d.audible;
      for (let p = 0; p < 8; p++) smooth.pads[i][p] = d.pads[p] ?? 0;
    }
    smooth.crossfader = show.mixer.crossfader;
    smooth.fxDepth = show.mixer.fxDepth;
    smooth.fxOn = show.mixer.fxOn ? 1 : 0;
  };

  return {
    name: 'booth',

    init(ctx: StageContext): void {
      ctx.reportProgress(0.1, 'booth lighting');
      localUniforms = createBoothLocalUniforms();

      ctx.reportProgress(0.35, 'booth desk & props');
      deskProps = createDeskAndProps(ctx, localUniforms);
      root.add(deskProps.group);

      ctx.reportProgress(0.65, 'controller');
      flx4 = createFlx4(ctx, localUniforms);
      // Position FLX4 so its faceplate sits right at VENUE.controller[1] on top of the isolation riser
      flx4.group.position.set(
        VENUE.controller[0],
        VENUE.controller[1] - FLX4.bodyH * MM,
        VENUE.controller[2],
      );
      root.add(flx4.group);

      ctx.reportProgress(0.88, 'booth laptop');
      laptop = createLaptop(ctx, localUniforms);
      root.add(laptop.group);

      ctx.scene.add(root);
      ctx.reportProgress(1.0, 'booth ready');
    },

    update(show: ShowState, ctx: StageContext): void {
      if (!flx4 || !laptop || !deskProps || !localUniforms) return;

      if (!initialized) {
        snapToShow(show);
        initialized = true;
      } else {
        // Exponential smoothing with ~24 ms time constant: smooths 20 Hz updates cleanly with <45 ms lag
        const dt = Math.min(0.08, Math.max(0.0001, show.dt));
        const k = 1 - Math.exp(-dt / 0.024);
        const kFast = 1 - Math.exp(-dt / 0.016); // tighter tracking for jog rotation & fader cuts

        for (let i = 0; i < 2; i++) {
          const d = show.decks[i];
          smooth.jogAngle[i] += (d.jogAngle - smooth.jogAngle[i]) * kFast;
          smooth.jogTouched[i] += ((d.jogTouched ? 1 : 0) - smooth.jogTouched[i]) * kFast;
          const targetTempo = d.bpm > 0 ? Math.max(-1, Math.min(1, (d.bpm - 128) / 10)) : 0;
          smooth.tempo[i] += (targetTempo - smooth.tempo[i]) * k;
          smooth.trim[i] += (d.trim - smooth.trim[i]) * k;
          smooth.hi[i] += (d.hi - smooth.hi[i]) * k;
          smooth.mid[i] += (d.mid - smooth.mid[i]) * k;
          smooth.low[i] += (d.low - smooth.low[i]) * k;
          smooth.filter[i] += (d.filter - smooth.filter[i]) * k;
          smooth.fader[i] += (d.fader - smooth.fader[i]) * kFast;
          smooth.audible[i] += (d.audible - smooth.audible[i]) * kFast;
          for (let p = 0; p < 8; p++) {
            const target = d.pads[p] ?? 0;
            smooth.pads[i][p] += (target - smooth.pads[i][p]) * k;
          }
        }
        smooth.crossfader += (show.mixer.crossfader - smooth.crossfader) * kFast;
        smooth.fxDepth += (show.mixer.fxDepth - smooth.fxDepth) * k;
        smooth.fxOn += ((show.mixer.fxOn ? 1 : 0) - smooth.fxOn) * kFast;
      }

      flx4.update(smooth, show);
      laptop.update(show, ctx, localUniforms);
      deskProps.update(show, ctx, localUniforms);
    },

    dispose(): void {
      root.removeFromParent();
      flx4?.dispose();
      laptop?.dispose();
      deskProps?.dispose();
      flx4 = null;
      laptop = null;
      deskProps = null;
      localUniforms = null;
      initialized = false;
    },
  };
};

export default createBoothModule;
