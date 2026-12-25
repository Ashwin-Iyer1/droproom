/**
 * DROPROOM CROWD MODULE
 *
 * Default-exports a ModuleFactory wiring:
 *   loader (real assets or in-memory stand-in) -> placement -> ClipLibrary -> CrowdDirector
 *   -> PosePass (GPU MRT) -> CrowdRenderer (4-LOD instanced) -> CrowdProps (bone-attached) -> occupancy map.
 */
import * as THREE from 'three';
import type { ModuleFactory, ShowEvent, ShowModule, ShowState, StageContext } from '../core/types';
import { ClipLibrary } from './clips';
import { CrowdRenderer, bottomColour, topColour } from './crowd-renderer';
import { CrowdDirector } from './director';
import { loadCrowdAssets, type CrowdAssets } from './loader';
import { generatePlacement, rasterizeOccupancy } from './placement';
import { PersonData } from './person-data';
import { PosePass } from './pose-pass';
import { CrowdProps } from './props';

const OCC_W = 128;
const OCC_H = 160;

/** avatars that wear a uniform. They guard the pit and never dance in the crowd */
function staffAvatars(assets: CrowdAssets): number[] {
  return assets.manifest.avatars.flatMap((a, i) => (a.id.includes('staff') ? [i] : []));
}

export default function createCrowdModule(): ShowModule {
  let assets: CrowdAssets | null = null;
  let clips: ClipLibrary | null = null;
  let director: CrowdDirector | null = null;
  let posePass: PosePass | null = null;
  let crowdRenderer: CrowdRenderer | null = null;
  let persons: PersonData | null = null;
  let props: CrowdProps | null = null;
  let occTex: THREE.DataTexture | null = null;
  let occData: Uint8Array | null = null;
  let lastMoshOcc = -1;
  let builtCount = 0;

  const camForward = new THREE.Vector3();

  function teardownRuntime(ctx: StageContext | null): void {
    if (crowdRenderer) {
      ctx?.scene.remove(crowdRenderer.group);
      crowdRenderer.dispose();
      crowdRenderer = null;
    }
    if (props) {
      ctx?.scene.remove(props.group);
      props.dispose();
      props = null;
    }
    if (posePass) {
      posePass.dispose();
      posePass = null;
    }
    persons?.dispose();
    persons = null;
    director = null;
  }

  function buildCrowd(ctx: StageContext): void {
    if (!assets || !clips) return;
    teardownRuntime(ctx);

    const count = Math.max(10, Math.round(ctx.quality.crowdCount));
    builtCount = count;
    const { people } = generatePlacement(count, assets.manifest.avatars.length, staffAvatars(assets));

    const { avatars } = assets.manifest;
    const bodies = avatars.map((a, i) => ({ sex: a.sex, height: a.height, hipHeight: a.hipHeight, neckY: assets!.anchors[i].neck.y }));

    director = new CrowdDirector(people, clips, bodies);
    posePass = new PosePass(assets.manifest, assets.clipsData, director.out.poseParams);
    persons = new PersonData(people, (p) => avatars[p.avatarIndex].hipHeight * 1.02, topColour, bottomColour);
    crowdRenderer = new CrowdRenderer(assets, people, posePass, persons, ctx);
    props = new CrowdProps(assets, people, posePass, persons, ctx);

    ctx.scene.add(crowdRenderer.group);
    ctx.scene.add(props.group);

    // Rasterize and publish floor occupancy map for shared lighting crowd AO
    if (!occData) occData = new Uint8Array(OCC_W * OCC_H * 4);
    rasterizeOccupancy(people, null, null, OCC_W, OCC_H, occData);
    if (!occTex) {
      occTex = new THREE.DataTexture(occData, OCC_W, OCC_H, THREE.RGBAFormat);
      occTex.minFilter = THREE.LinearFilter;
      occTex.magFilter = THREE.LinearFilter;
      occTex.generateMipmaps = false;
    }
    occTex.needsUpdate = true;
    ctx.lighting.setOccupancy(occTex);
    lastMoshOcc = 0;
  }

  return {
    name: 'crowd',

    async init(ctx: StageContext): Promise<void> {
      assets = await loadCrowdAssets(ctx.assetBase, (f, l) => ctx.reportProgress(f * 0.75, l));
      clips = new ClipLibrary(assets.manifest.clips, assets.manifest.fps, assets.clipsData);
      ctx.reportProgress(0.85, 'crowd placement');
      buildCrowd(ctx);
      ctx.reportProgress(1, 'crowd ready');
    },

    onEvent(event: ShowEvent, show: ShowState): void {
      director?.onEvent(event, show);
    },

    update(show: ShowState, ctx: StageContext): void {
      if (!director || !posePass || !crowdRenderer || !persons || !props) return;

      // Feed live camera gaze to the director for front-row eye contact
      ctx.camera.getWorldDirection(camForward);
      director.setCameraView(
        ctx.camera.position.x, ctx.camera.position.y, ctx.camera.position.z,
        camForward.x, camForward.y, camForward.z,
      );

      // 1. CPU simulation (zero heap allocations)
      director.update(show);
      const sim = director.out;

      // 2. Refresh occupancy map dynamically when mosh pit opens/closes noticeably
      if (occTex && occData && Math.abs(sim.moshOpen - lastMoshOcc) > 0.08) {
        rasterizeOccupancy(director.people, sim.posX, sim.posZ, OCC_W, OCC_H, occData);
        occTex.needsUpdate = true;
        lastMoshOcc = sim.moshOpen;
      }

      // 3. GPU pose pass: bake all 26 skinning matrices per person into MRT textures
      posePass.render(ctx.renderer, show.time);
      persons.update(sim);

      // 4. Frustum cull + LOD bucketing + instance uploads
      crowdRenderer.update(sim, ctx.camera, show.dt || 1 / 60);

      // 5. Update bone-attached props (phones, torches, sticks, signs, flags, caps, sunglasses, drinks)
      props.update(sim, show, ctx.media.djName);
    },

    onQualityChanged(ctx: StageContext): void {
      const targetCount = Math.max(10, Math.round(ctx.quality.crowdCount));
      if (targetCount !== builtCount) {
        buildCrowd(ctx);
      } else {
        crowdRenderer?.applyQuality(ctx.quality);
      }
    },

    dispose(): void {
      teardownRuntime(null);
      if (occTex) {
        occTex.dispose();
        occTex = null;
      }
      if (assets) {
        for (const t of assets.colorMaps) t.dispose();
        for (const t of assets.detailMaps) t.dispose();
        assets = null;
      }
      clips = null;
    },
  };
}

export type CrowdFactory = ModuleFactory;
