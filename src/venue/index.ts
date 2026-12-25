/**
 * VENUE MODULE: Converted industrial warehouse club (~40 x 50 m).
 * Owns shell, balconies, back bar, DROPROOM neon, rigging, line arrays,
 * pumping subwoofers, mirror ball, FOH island, crowd barrier, floor & architectural LEDs.
 */
import * as THREE from 'three';
import type { ModuleFactory, ShowModule, ShowState, StageContext } from '../core/types';
import { VENUE } from '../core/venue';
import { GeoBuilder, flatColor } from './geo';
import { createVenueTextures, type VenueTextures } from './textures';
import { buildWarehouseShell } from './shell';
import { buildBarBottles, buildMirrorBall, buildRiggingAndProps } from './rigging-props';

/** Build merged quad geometry for the 4 green emergency EXIT signs. */
function buildExitSignsGeometry(): THREE.BufferGeometry {
  const b = new GeoBuilder(1);
  // [x, y, z, width, height, normalAxis]
  const signs: Array<[number, number, number, 'x+' | 'x-' | 'z+']> = [
    [-VENUE.roomHalfW + 0.22, 3.15, -36.8, 'x+'],
    [VENUE.roomHalfW - 0.22, 3.15, -36.8, 'x-'],
    [-VENUE.roomHalfW + 0.22, 3.15, -2.5, 'x+'],
    [VENUE.roomHalfW - 0.22, 3.15, -2.5, 'x-'],
    [-14.0, 3.3, VENUE.roomBackZ + 0.25, 'z+'],
    [14.0, 3.3, VENUE.roomBackZ + 0.25, 'z+'],
  ];
  const pos: number[] = [], norm: number[] = [], uv: number[] = [], idx: number[] = [];
  let vc = 0;
  for (const [cx, cy, cz, axis] of signs) {
    const hw = 0.34, hh = 0.17;
    const base = vc;
    let corners: [number, number, number][];
    let nx = 0, ny = 0, nz = 0;
    if (axis === 'x+') {
      nx = 1;
      corners = [[cx, cy - hh, cz + hw], [cx, cy - hh, cz - hw], [cx, cy + hh, cz - hw], [cx, cy + hh, cz + hw]];
    } else if (axis === 'x-') {
      nx = -1;
      corners = [[cx, cy - hh, cz - hw], [cx, cy - hh, cz + hw], [cx, cy + hh, cz + hw], [cx, cy + hh, cz - hw]];
    } else {
      nz = 1;
      corners = [[cx - hw, cy - hh, cz], [cx + hw, cy - hh, cz], [cx + hw, cy + hh, cz], [cx - hw, cy + hh, cz]];
    }
    const uvs: [number, number][] = [[0, 0], [1, 0], [1, 1], [0, 1]];
    for (let i = 0; i < 4; i++) {
      pos.push(...corners[i]);
      norm.push(nx, ny, nz);
      uv.push(...uvs[i]);
      vc++;
    }
    idx.push(base, base + 1, base + 2, base, base + 2, base + 3);
  }
  void b;
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute('normal', new THREE.Float32BufferAttribute(norm, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  geo.setIndex(idx);
  geo.computeBoundingSphere();
  return geo;
}

/** Build merged geometry for the 3 glowing tilted console screens inside the FOH desk island. */
function buildFohScreensGeometry(): THREE.BufferGeometry {
  const fohZ = -24.0;
  const pos: number[] = [], norm: number[] = [], uv: number[] = [], idx: number[] = [];
  let vc = 0;
  const specs: Array<[number, number, number, number, number]> = [
    [-0.72, 1.32, fohZ + 0.42, 0.56, 0.30],
    [0.0, 1.35, fohZ + 0.45, 0.68, 0.34],
    [0.72, 1.32, fohZ + 0.42, 0.56, 0.30],
  ];
  const tilt = -0.32; // tilted slightly upward so DJ & drone see the glowing screens
  const ct = Math.cos(tilt), st = Math.sin(tilt);
  for (const [cx, cy, cz, w, h] of specs) {
    const hw = w * 0.5, hh = h * 0.5;
    const base = vc;
    const local: [number, number, number][] = [
      [-hw, -hh, 0], [hw, -hh, 0], [hw, hh, 0], [-hw, hh, 0],
    ];
    const uvs: [number, number][] = [[0, 0], [1, 0], [1, 1], [0, 1]];
    for (let i = 0; i < 4; i++) {
      const [lx, ly, lz] = local[i];
      const ry = ly * ct - lz * st;
      const rz = ly * st + lz * ct;
      pos.push(cx + lx, cy + ry, cz + rz);
      norm.push(0, -st, ct);
      uv.push(...uvs[i]);
      vc++;
    }
    idx.push(base, base + 1, base + 2, base, base + 2, base + 3);
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute('normal', new THREE.Float32BufferAttribute(norm, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  geo.setIndex(idx);
  geo.computeBoundingSphere();
  return geo;
}

const createVenueModule: ModuleFactory = (): ShowModule => {
  const root = new THREE.Group();
  root.name = 'venue';

  let textures: VenueTextures | null = null;
  const disposables: Array<{ dispose(): void }> = [];

  // Animated handles (updated with zero allocations in update())
  let subConeMesh: THREE.Mesh | null = null;
  let mirrorBall: ReturnType<typeof buildMirrorBall> | null = null;
  let ballShow = 0;
  let archLedMat: THREE.MeshStandardMaterial | null = null;
  let warmGlowMat: THREE.MeshStandardMaterial | null = null;
  let neonMat: THREE.MeshStandardMaterial | null = null;

  // Scratch objects reused every frame
  const tmpColor = new THREE.Color();
  const warmAmber = new THREE.Color(1.0, 0.42, 0.11);
  const neonBase = new THREE.Color(1.0, 0.12, 0.36);
  const silverBlue = new THREE.Color(0.78, 0.88, 1.0);
  const white = new THREE.Color(0.9, 0.9, 0.9);
  const poolOrigin = new THREE.Vector3();
  const poolDir = new THREE.Vector3();
  const poolColor = new THREE.Color();
  const poolSpot = {
    origin: poolOrigin,
    direction: poolDir,
    color: poolColor,
    intensity: 0,
    halfAngle: 0.42,
    softness: 0.3,
    gobo: 1, // dots gobo!
    goboRotation: 0,
  };

  return {
    name: 'venue',

    init(ctx: StageContext) {
      ctx.reportProgress(0.1, 'venue textures');
      textures = createVenueTextures(ctx.renderer);
      const T = textures;

      ctx.reportProgress(0.45, 'venue architecture');
      const buckets = {
        brick: new GeoBuilder(0.32),
        concrete: new GeoBuilder(0.26),
        floor: new GeoBuilder(0.16),
        steel: new GeoBuilder(0.45),
        corrugated: new GeoBuilder(0.35),
        darkGlass: new GeoBuilder(0.5),
        trussMetal: new GeoBuilder(0.6),
        speakerCab: new GeoBuilder(0.5),
        grille: new GeoBuilder(1.5),
        subCone: new GeoBuilder(1.4),
        archLed: new GeoBuilder(0.5),
        warmGlow: new GeoBuilder(0.5),
        neonTube: new GeoBuilder(1.0),
        brass: new GeoBuilder(0.8),
        hazardRamp: new GeoBuilder(1.1),
      };

      buildWarehouseShell(buckets);
      buildRiggingAndProps(buckets);

      // Backing boxes for the 6 green EXIT signs
      for (const [cx, cy, cz, sx, sz] of [
        [-VENUE.roomHalfW + 0.14, 3.15, -36.8, 0.14, 0.72],
        [VENUE.roomHalfW - 0.14, 3.15, -36.8, 0.14, 0.72],
        [-VENUE.roomHalfW + 0.14, 3.15, -2.5, 0.14, 0.72],
        [VENUE.roomHalfW - 0.14, 3.15, -2.5, 0.14, 0.72],
        [-14.0, 3.3, VENUE.roomBackZ + 0.16, 0.72, 0.14],
        [14.0, 3.3, VENUE.roomBackZ + 0.16, 0.72, 0.14],
      ] as const) {
        buckets.steel.addBox(cx, cy, cz, sx, 0.38, sz, flatColor(0.2, 0.22, 0.24));
      }

      ctx.reportProgress(0.8, 'venue materials');
      const L = ctx.lighting;

      const addMerged = (
        name: string,
        builder: GeoBuilder,
        mat: THREE.MeshStandardMaterial,
        patchOpts?: { crowdAO?: boolean; haze?: boolean; gain?: number },
      ): THREE.Mesh => {
        L.patch(mat, patchOpts);
        const geo = builder.build();
        const mesh = new THREE.Mesh(geo, mat);
        mesh.name = name;
        root.add(mesh);
        disposables.push(geo, mat);
        return mesh;
      };

      addMerged('venue-brick', buckets.brick, new THREE.MeshStandardMaterial({
        map: T.brick.map, normalMap: T.brick.normalMap, normalScale: new THREE.Vector2(1.25, 1.25),
        roughnessMap: T.brick.roughnessMap, roughness: 0.92, metalness: 0.04, vertexColors: true,
      }), { gain: 1.05 });

      addMerged('venue-concrete', buckets.concrete, new THREE.MeshStandardMaterial({
        map: T.concrete.map, normalMap: T.concrete.normalMap, normalScale: new THREE.Vector2(1.1, 1.1),
        roughnessMap: T.concrete.roughnessMap, roughness: 0.85, metalness: 0.05, vertexColors: true,
      }), { gain: 1.05 });

      // Dancefloor uses crowdAO: true so crowd contact shadow darkens underneath people while pools shine brightly!
      addMerged('venue-floor', buckets.floor, new THREE.MeshStandardMaterial({
        map: T.floor.map, normalMap: T.floor.normalMap, normalScale: new THREE.Vector2(0.38, 0.38),
        roughnessMap: T.floor.roughnessMap, roughness: 0.88, metalness: 0.10, vertexColors: true,
      }), { crowdAO: true, gain: 1.25 });

      addMerged('venue-steel', buckets.steel, new THREE.MeshStandardMaterial({
        map: T.steel.map, normalMap: T.steel.normalMap, normalScale: new THREE.Vector2(0.55, 0.55),
        roughnessMap: T.steel.roughnessMap, roughness: 0.58, metalness: 0.72, vertexColors: true,
      }), { gain: 1.05 });

      addMerged('venue-corrugated', buckets.corrugated, new THREE.MeshStandardMaterial({
        map: T.corrugated.map, normalMap: T.corrugated.normalMap, normalScale: new THREE.Vector2(0.65, 0.65),
        roughnessMap: T.corrugated.roughnessMap, roughness: 0.82, metalness: 0.32, vertexColors: true,
      }), { gain: 0.78 });

      addMerged('venue-truss', buckets.trussMetal, new THREE.MeshStandardMaterial({
        map: T.steel.map, normalMap: T.steel.normalMap, roughnessMap: T.steel.roughnessMap,
        roughness: 0.36, metalness: 0.88, vertexColors: true,
      }), { gain: 1.2 });

      addMerged('venue-speakers', buckets.speakerCab, new THREE.MeshStandardMaterial({
        map: T.concrete.map, roughness: 0.72, metalness: 0.15, vertexColors: true,
      }), { gain: 0.95 });

      addMerged('venue-grille', buckets.grille, new THREE.MeshStandardMaterial({
        map: T.grille.map, normalMap: T.grille.normalMap, roughnessMap: T.grille.roughnessMap,
        roughness: 0.58, metalness: 0.65, vertexColors: true,
      }), { gain: 1.05 });

      // Animated subwoofer cones/excursion grilles
      subConeMesh = addMerged('venue-sub-cones', buckets.subCone, new THREE.MeshStandardMaterial({
        map: T.grille.map, normalMap: T.grille.normalMap, roughness: 0.42, metalness: 0.52, vertexColors: true,
      }), { gain: 1.15 });

      addMerged('venue-brass', buckets.brass, new THREE.MeshStandardMaterial({
        roughness: 0.26, metalness: 0.92, vertexColors: true,
      }), { gain: 1.25 });

      addMerged('venue-dark-glass', buckets.darkGlass, new THREE.MeshStandardMaterial({
        color: 0x10141c, roughness: 0.08, metalness: 0.25, transparent: true, opacity: 0.72, vertexColors: true,
      }), { gain: 1.3 });

      addMerged('venue-hazard-ramp', buckets.hazardRamp, new THREE.MeshStandardMaterial({
        map: T.hazardRamp, roughness: 0.65, metalness: 0.08, vertexColors: true,
      }), { crowdAO: true, gain: 1.1 });

      // Architectural LED edge strips (balconies, stage lip, column coves)
      archLedMat = new THREE.MeshStandardMaterial({
        color: 0x111116, roughness: 0.25, metalness: 0.1,
        emissive: new THREE.Color(0.3, 0.5, 1.0), emissiveIntensity: 1.6, vertexColors: true,
      });
      addMerged('venue-arch-led', buckets.archLed, archLedMat, { gain: 0.4 });

      // Warm amber practical glow (back-bar backlit shelves, Edison pendant bulbs, wall sconces, toe-kick)
      warmGlowMat = new THREE.MeshStandardMaterial({
        color: 0x261204, roughness: 0.3, metalness: 0.05,
        emissive: new THREE.Color(1.0, 0.42, 0.09), emissiveIntensity: 2.0, vertexColors: true,
      });
      addMerged('venue-warm-practicals', buckets.warmGlow, warmGlowMat, { gain: 0.3 });

      // Original 3D "DROPROOM" neon tube sign
      neonMat = new THREE.MeshStandardMaterial({
        color: 0x2a0812, roughness: 0.15, metalness: 0.05,
        emissive: new THREE.Color(1.0, 0.16, 0.42), emissiveIntensity: 4.5, vertexColors: true,
      });
      addMerged('venue-droproom-neon', buckets.neonTube, neonMat, { gain: 0.2 });

      // Green emergency EXIT signs
      const exitGeo = buildExitSignsGeometry();
      const exitMat = L.patch(new THREE.MeshStandardMaterial({
        map: T.exitSign, emissiveMap: T.exitSign,
        emissive: new THREE.Color(0.25, 1.0, 0.48), emissiveIntensity: 2.8,
        roughness: 0.35, metalness: 0.05,
      }), { gain: 0.3 });
      const exitMesh = new THREE.Mesh(exitGeo, exitMat);
      exitMesh.name = 'venue-exit-signs';
      root.add(exitMesh);
      disposables.push(exitGeo, exitMat);

      // FOH glowing console screens
      const fohGeo = buildFohScreensGeometry();
      const fohMat = L.patch(new THREE.MeshStandardMaterial({
        map: T.fohScreen, emissiveMap: T.fohScreen,
        emissive: new THREE.Color(0.85, 0.95, 1.0), emissiveIntensity: 1.9,
        roughness: 0.15, metalness: 0.1,
      }), { gain: 0.4 });
      const fohMesh = new THREE.Mesh(fohGeo, fohMat);
      fohMesh.name = 'venue-foh-screens';
      root.add(fohMesh);
      disposables.push(fohGeo, fohMat);

      // Instanced back-bar bottles (160 bottles, 1 draw call)
      const bottles = buildBarBottles(L);
      bottles.name = 'venue-bar-bottles';
      root.add(bottles);
      disposables.push(bottles.geometry, bottles.material as THREE.Material);

      // Faceted rotating mirror ball above center floor
      mirrorBall = buildMirrorBall(L);
      mirrorBall.name = 'venue-mirror-ball';
      root.add(mirrorBall);
      disposables.push(mirrorBall.geometry, mirrorBall.material);

      ctx.scene.add(root);
      ctx.reportProgress(1, 'venue ready');
    },

    update(show: ShowState, ctx: StageContext) {
      const dark = show.manual.blackout ? 1 : show.blackout;
      const on = 1 - dark;
      const p = show.palette;
      const pale = p.chosen ? white : silverBlue;
      const kick = show.kick;
      const breakdown = show.section === 'breakdown';
      const buildup = show.section === 'buildup';
      const drop = show.section === 'drop';
      const gentlePulse = ctx.quality.reduceFlashing
        ? 0.5 + 0.5 * Math.sin((show.beat - show.skipped) * Math.PI * 0.5)
        : kick;

      // 1. Architectural LED strips: softly follow palette & beat, never competing with stage lights
      if (archLedMat) {
        tmpColor.copy(p.a).lerp(p.b, 0.35 + 0.25 * Math.sin(show.barPhase * Math.PI * 2));
        if (buildup) tmpColor.lerp(pale, show.buildup * 0.45);
        archLedMat.emissive.copy(tmpColor);
        const baseInt = breakdown ? 0.55 : drop ? 1.15 + 0.75 * gentlePulse : 0.8 + 0.45 * gentlePulse;
        archLedMat.emissiveIntensity = baseInt * on * (1 - show.bassCut * 0.35);
      }

      // 2. Warm back-bar practicals (shelves, pendant Edison lamps, sconces): steady warm islands of depth
      if (warmGlowMat) {
        // Stay atmospheric in breakdown; drop near dark during pre-drop blackout for maximum drop impact
        const barLevel = 0.05 + 0.95 * on;
        warmGlowMat.emissiveIntensity = (breakdown ? 1.85 : 2.25 + 0.25 * gentlePulse) * barLevel;
      }
      // Subtle warm amber back-bar glow spill + 3 soft warm floor pools in front of the bar
      if (on > 0.05) {
        ctx.lighting.addWash('back', warmAmber, (breakdown ? 0.14 : 0.1) * on);
        // Warm pendant light pools spilling gently onto the floor in front of the bar counter
        poolColor.copy(warmAmber);
        poolSpot.halfAngle = 0.68;
        poolSpot.softness = 0.92;
        poolSpot.gobo = 0;
        poolSpot.goboRotation = 0;
        poolSpot.intensity = (breakdown ? 0.62 : 0.48) * on;
        poolDir.set(0, -0.96, 0.28).normalize();
        for (let i = -1; i <= 1; i++) {
          poolOrigin.set(i * 6.2, 3.6, -38.1);
          ctx.lighting.addPool(poolSpot);
        }
      }

      // 3. Original 3D "DROPROOM" neon sign: signature warm magenta-coral tinted subtly toward palette.c, or the DJ's own colour
      if (neonMat) {
        if (p.chosen) tmpColor.copy(p.b).lerp(p.c, 0.15); else tmpColor.copy(neonBase).lerp(p.c, 0.32);
        neonMat.emissive.copy(tmpColor);
        const hum = 0.96 + 0.04 * Math.sin(show.beat * Math.PI * 2);
        neonMat.emissiveIntensity = (breakdown ? 3.4 : drop ? 5.2 + 1.1 * gentlePulse : 4.2 + 0.5 * gentlePulse) * (0.04 + 0.96 * on) * hum;
      }

      // 4. Subwoofer grilles & cones visibly pump outward on the kick & bass!
      if (subConeMesh) {
        const excursion = (kick * 0.042 + show.bass * 0.018) * (1 - show.bassCut * 0.85);
        subConeMesh.position.z = -excursion;
      }

      // 5. Mirror ball: always turning, and in the calm parts it fills the room with wandering light dots
      if (mirrorBall) {
        const angle = (show.beat - show.skipped) * 0.075;
        mirrorBall.rotation.y = angle;
        const wanted = breakdown ? 1 - 0.85 * show.buildup : show.section === 'intro' || show.section === 'outro' ? 0.4 : show.section === 'silence' ? 0.12 : 0;
        ballShow += (wanted - ballShow) * (1 - Math.exp(-show.dt * 1.6));
        const glow = ballShow * on;
        tmpColor.copy(pale).lerp(p.b, 0.4);
        mirrorBall.material.uniforms.uGlow.value.copy(tmpColor).multiplyScalar(0.12 + glow);
        mirrorBall.material.uniforms.uTwinkle.value = angle * 2.2;
        ctx.lighting.setMirrorBall(tmpColor, glow * 34, angle);
      }
    },

    dispose() {
      root.removeFromParent();
      for (const d of disposables) d.dispose();
      disposables.length = 0;
      textures?.dispose();
      textures = null;
    },
  };
};

export default createVenueModule;
