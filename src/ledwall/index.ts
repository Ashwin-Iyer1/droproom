/**
 * LEDWALL MODULE:
 * - Main LED wall behind DJ (VENUE.ledWall, faces -Z)
 * - Wide back screen facing DJ (VENUE.backScreen, faces +Z)
 * - 14 beat-locked generative shaders rendered to mipmapped HDR LED textures
 * - A visual that suits the section, phrase transitions, buildup countdown (dropIn <= 8), the DJ's name & drop words,
 *   spectrum + gesture reactivity (scratch, filter, bassCut)
 * - Zero-stall analytic average color feeding lighting.addWash('stage' & 'back')
 */
import * as THREE from 'three';
import type { ModuleFactory, Section, ShowEvent, ShowModule, ShowState, StageContext } from '../core/types';
import { VENUE } from '../core/venue';
import { DROP_WORDS, LedType, WAIT_SLOT } from './glyphs';
import { VISUAL_FRAG, VISUAL_VERT } from './visuals-shader';
import { buildScreenCabinet, createLedDisplayMaterial } from './display-shader';

/** Analytic per-visual luminance & palette weighting so we light the room without any GPU readback stall. */
const VISUAL_WEIGHTS: ReadonlyArray<[number, number, number, number]> = [
  // [aWeight, bWeight, cWeight, brightness]
  [0.45, 0.35, 0.20, 0.72], // 0 Tunnel
  [0.35, 0.45, 0.20, 0.78], // 1 Liquid Metal
  [0.42, 0.32, 0.26, 0.65], // 2 Wireframe Terrain
  [0.38, 0.38, 0.24, 0.80], // 3 Kaleidoscope
  [0.35, 0.35, 0.30, 0.58], // 4 Supernova Particles
  [0.45, 0.38, 0.17, 0.76], // 5 Moire
  [0.44, 0.38, 0.18, 0.70], // 6 Neon Ink
  [0.36, 0.42, 0.22, 0.74], // 7 Crystal Growth
  [0.35, 0.35, 0.30, 0.72], // 8 Glitch
  [0.42, 0.38, 0.20, 0.68], // 9 Spectrum Monolith
  [0.40, 0.34, 0.26, 0.76], // 10 Moving type
  [0.48, 0.22, 0.30, 0.70], // 11 Solar Eclipse
  [0.40, 0.40, 0.20, 0.68], // 12 Cyber Grid
  [0.36, 0.36, 0.28, 0.72], // 13 Harmonic Ribbons
];

/** which visuals suit which part of the night, see evalVisual() in visuals-shader.ts */
const POOLS: Record<Section, readonly number[]> = {
  silence: [11, 6, 1],
  intro: [0, 7, 12, 2],
  groove: [5, 9, 12, 3, 7, 10, 2, 8, 13],
  breakdown: [6, 1, 11, 13, 4],
  buildup: [0, 12, 2],
  drop: [10, 3, 8, 4, 0, 9, 5],
  outro: [13, 7, 11, 1],
};
const SECTIONS = Object.keys(POOLS) as Section[];

/** depends only on the section and the phrase number, so a screenshot of the same moment always looks the same */
function choose(section: Section, phrase: number, screen: 0 | 1, now: number): number {
  const pool = POOLS[section], n = pool.length;
  const at = (((phrase + screen * Math.ceil(n / 2)) % n) + n) % n;
  return pool[at] === now ? pool[(at + 1) % n] : pool[at];
}

const createLedWallModule: ModuleFactory = (): ShowModule => {
  const root = new THREE.Group();
  root.name = 'ledwall';

  // Offscreen fullscreen triangle pass for rendering both LED textures
  const passScene = new THREE.Scene();
  const passCam = new THREE.Camera();
  const passGeo = new THREE.BufferGeometry();
  passGeo.setAttribute('position', new THREE.BufferAttribute(new Float32Array([-1, -1, 0, 3, -1, 0, -1, 3, 0]), 3));

  let mainTarget: THREE.WebGLRenderTarget | null = null;
  let backTarget: THREE.WebGLRenderTarget | null = null;
  let transTarget: THREE.WebGLRenderTarget | null = null;
  let visualMat: THREE.RawShaderMaterial | null = null;
  let mainDisplayMat: THREE.ShaderMaterial | null = null;
  let backDisplayMat: THREE.ShaderMaterial | null = null;
  let type: LedType | null = null;

  const spectrumBytes = new Uint8Array(64 * 4);
  const spectrumTex = new THREE.DataTexture(spectrumBytes, 64, 1, THREE.RGBAFormat);
  spectrumTex.minFilter = THREE.LinearFilter;
  spectrumTex.magFilter = THREE.LinearFilter;
  spectrumTex.wrapS = THREE.ClampToEdgeWrapping;
  spectrumTex.wrapT = THREE.ClampToEdgeWrapping;

  // 1x1 dummy texture bound to uPrevTex while rendering into transTarget to prevent WebGL feedback loops
  const dummyTex = new THREE.DataTexture(new Uint8Array([0, 0, 0, 255]), 1, 1, THREE.RGBAFormat);
  dummyTex.needsUpdate = true;

  const disposables: Array<{ dispose(): void }> = [];

  // Reused scratch colors for zero-allocation room washes
  const stageWash = new THREE.Color();
  const backWash = new THREE.Color();
  const white = new THREE.Color(1, 1, 1);

  // Event-boosted text pulse (also supported deterministically from sectionTime)
  let eventWordTimer = 0;
  let dropCount = 0;
  let mainMode = 0, mainPrev = 0, backMode = 7, backPrev = 7;
  let lastKey: number | null = null;
  let lastSection: Section | null = null;
  let changedAt = 0, changeBeats = 0;
  let eventWordSlot = -1;

  function computeWash(
    out: THREE.Color,
    mode: number,
    show: ShowState,
    on: number,
    wordAlpha: number,
    countdownOn: boolean,
  ): number {
    const [wa, wb, wc, baseLum] = VISUAL_WEIGHTS[mode % VISUAL_WEIGHTS.length];
    const p = show.palette;
    out.setRGB(
      p.a.r * wa + p.b.r * wb + p.c.r * wc,
      p.a.g * wa + p.b.g * wb + p.c.g * wc,
      p.a.b * wa + p.b.b * wb + p.c.b * wc,
    );
    if (show.section === 'buildup') out.lerp(white, show.buildup * 0.45);
    if (wordAlpha > 0.1 || countdownOn) out.lerp(white, 0.25);

    const secGain = show.section === 'breakdown' ? 0.55
      : show.section === 'drop' ? 1.15 + show.kick * 0.45
      : show.section === 'buildup' ? 0.75 + show.buildup * 0.45
      : 0.8 + show.kick * 0.25;

    return baseLum * secGain * on * (1 - show.bassCut * 0.35);
  }

  return {
    name: 'ledwall',

    async init(ctx: StageContext) {
      ctx.reportProgress(0.15, 'ledwall');
      await document.fonts.load('900 64px "Archivo Variable"').catch(() => []);
      type = new LedType(ctx.media.djName, Math.min(8, ctx.renderer.capabilities.getMaxAnisotropy()));

      // Mipmapped HalfFloat LED render targets (LED physical resolution, zero moire at distance!)
      const rtOpts: THREE.RenderTargetOptions = {
        type: THREE.HalfFloatType,
        format: THREE.RGBAFormat,
        depthBuffer: false,
        stencilBuffer: false,
        minFilter: THREE.LinearMipmapLinearFilter,
        magFilter: THREE.LinearFilter,
        generateMipmaps: true,
      };
      mainTarget = new THREE.WebGLRenderTarget(640, 288, rtOpts);
      backTarget = new THREE.WebGLRenderTarget(768, 176, rtOpts);
      transTarget = new THREE.WebGLRenderTarget(320, 144, {
        ...rtOpts, minFilter: THREE.LinearFilter, generateMipmaps: false,
      });

      ctx.reportProgress(0.45, 'ledwall');
      visualMat = new THREE.RawShaderMaterial({
        glslVersion: THREE.GLSL3,
        vertexShader: VISUAL_VERT,
        fragmentShader: VISUAL_FRAG,
        depthTest: false,
        depthWrite: false,
        uniforms: {
          uBeat: { value: 0 },
          uBeatPhase: { value: 0 },
          uBarPhase: { value: 0 },
          uTime: { value: 0 },
          uAspect: { value: 2.2 },
          uKick: { value: 0 },
          uSnare: { value: 0 },
          uHat: { value: 0 },
          uBass: { value: 0 },
          uMid: { value: 0 },
          uHigh: { value: 0 },
          uEnergy: { value: 0.5 },
          uBuildup: { value: 0 },
          uDropEnergy: { value: 0 },
          uBlackout: { value: 0 },
          uBassCut: { value: 0 },
          uFilter: { value: 0 },
          uScratch: { value: 0 },
          uDeckRate: { value: 1 },
          uSection: { value: 1 },
          uReduceFlash: { value: 0 },
          uColA: { value: new THREE.Color(0.3, 0.1, 1.0) },
          uColB: { value: new THREE.Color(0.0, 0.7, 1.0) },
          uColC: { value: new THREE.Color(1.0, 0.1, 0.4) },
          uMode: { value: 0 },
          uTrans: { value: 1 },
          uTransType: { value: 0 },
          uPrevTex: { value: dummyTex },
          uCountdown: { value: 0 },
          uCountdownFrac: { value: 0 },
          uWordAlpha: { value: 0 },
          uWordSlot: { value: -1 },
          uSpectrum: { value: spectrumTex },
          uAtlas: { value: type.atlas },
          uStrip: { value: type.strip },
        },
      });
      const passMesh = new THREE.Mesh(passGeo, visualMat);
      passMesh.frustumCulled = false;
      passScene.add(passMesh);

      ctx.reportProgress(0.75, 'ledwall');
      const L = ctx.lighting;

      // 1. Main LED wall behind DJ (faces crowd, -Z)
      const mw = VENUE.ledWall;
      mainDisplayMat = createLedDisplayMaterial(L, mainTarget.texture, mw.w, mw.h, 300, 136);
      const mainGeo = new THREE.PlaneGeometry(mw.w, mw.h);
      const mainMesh = new THREE.Mesh(mainGeo, mainDisplayMat);
      mainMesh.name = 'ledwall-main';
      mainMesh.position.set(mw.x, mw.y, mw.z);
      mainMesh.rotation.y = Math.PI; // face -Z towards crowd
      root.add(mainMesh);
      disposables.push(mainGeo, mainDisplayMat);

      const mainCab = buildScreenCabinet(L, mw.w, mw.h, mw.x, mw.y, mw.z, -1);
      root.add(mainCab);

      // 2. Wide back screen on back wall (faces DJ, +Z)
      const bs = VENUE.backScreen;
      backDisplayMat = createLedDisplayMaterial(L, backTarget.texture, bs.w, bs.h, 320, 72);
      const backGeo = new THREE.PlaneGeometry(bs.w, bs.h);
      const backMesh = new THREE.Mesh(backGeo, backDisplayMat);
      backMesh.name = 'ledwall-back';
      backMesh.position.set(bs.x, bs.y, bs.z);
      // PlaneGeometry naturally faces +Z towards DJ
      root.add(backMesh);
      disposables.push(backGeo, backDisplayMat);

      const backCab = buildScreenCabinet(L, bs.w, bs.h, bs.x, bs.y, bs.z, 1);
      root.add(backCab);

      ctx.scene.add(root);
      ctx.reportProgress(1, 'ledwall');
    },

    onEvent(event: ShowEvent, _show: ShowState, _ctx: StageContext) {
      if (event.type === 'drop') {
        dropCount++;
        eventWordTimer = 1.6;
        eventWordSlot = dropCount % 2 === 0 ? -1 : (dropCount >> 1) % DROP_WORDS.length;
      } else if (event.type === 'start' || event.type === 'transitionStart') {
        eventWordTimer = 2.0;
        eventWordSlot = -1; // the name
      }
    },

    update(show: ShowState, ctx: StageContext) {
      if (!visualMat || !mainTarget || !backTarget || !mainDisplayMat || !backDisplayMat) return;
      type?.setName(ctx.media.djName);

      // 1. Upload live 64-band audio spectrum (zero allocations)
      const specArr = show.spectrum;
      for (let i = 0; i < 64; i++) {
        const v = Math.max(0, Math.min(255, Math.round(specArr[i] * 255)));
        const o = i * 4;
        spectrumBytes[o] = v;
        spectrumBytes[o + 1] = v;
        spectrumBytes[o + 2] = v;
        spectrumBytes[o + 3] = 255;
      }
      spectrumTex.needsUpdate = true;

      // 2. Determine section, blackout, visual modes, transitions, countdown & word hits
      const dark = show.manual.blackout ? 1 : show.blackout;
      const on = 1 - dark;
      const secCode =
        show.section === 'breakdown' || show.section === 'silence' || show.section === 'outro' ? 0
          : show.section === 'buildup' ? 2
          : show.section === 'drop' ? 3
          : 1;

      const phraseIdx = Math.floor(show.beat / 32);
      const phraseBeat = show.beat - phraseIdx * 32;

      // a new visual for every phrase and every new part of the track. The drop cuts, everything else blends
      const key = phraseIdx * SECTIONS.length + SECTIONS.indexOf(show.section);
      if (key !== lastKey) {
        const cut = show.section === 'drop' && lastSection !== 'drop';
        mainPrev = mainMode; backPrev = backMode;
        mainMode = choose(show.section, phraseIdx, 0, mainMode);
        backMode = choose(show.section, phraseIdx, 1, backMode);
        changedAt = show.beat;
        changeBeats = lastKey === null ? 0 : cut ? 0.2 : 2.5;
        lastKey = key;
        lastSection = show.section;
      }
      const since = show.beat - changedAt;
      const transProgress = changeBeats > 0 && since >= 0 ? Math.min(1, since / changeBeats) : 1;
      const transType = ((phraseIdx % 5) + 5) % 5;

      // Graphic buildup countdown in the final 8 beats when dropIn is finite. A drop that the DJ keeps waiting has no number
      let countdown = 0;
      let countdownFrac = 0;
      const near = show.section === 'buildup' && show.dropIn <= 8.0 && dark < 0.5, waits = near && show.dropWaits;
      if (near && !waits && show.dropIn > 0.05) {
        countdown = Math.ceil(show.dropIn);
        countdownFrac = 1 - (show.dropIn - Math.floor(show.dropIn));
      }

      // Typographic moments:
      // - Punchy drop word in first ~3.2 beats of a drop (deterministic + event-driven)
      // - The name on groove phrase openers (first 3 beats of every 2nd phrase) and on every second drop
      if (eventWordTimer > 0) eventWordTimer = Math.max(0, eventWordTimer - show.dt);
      let wordAlpha = 0;
      let wordSlot = -1;
      if (show.section === 'drop' && show.sectionTime < 1.65) {
        wordSlot = dropCount % 2 === 0 ? -1 : (dropCount >> 1) % DROP_WORDS.length;
        const t = show.sectionTime / 1.65;
        wordAlpha = t < 0.12 ? t / 0.12 : Math.max(0, 1 - (t - 0.12) / 0.88);
      } else if (show.section === 'groove' && phraseBeat < 3.5 && (phraseIdx % 2 === 0)) {
        wordSlot = -1; // the name
        const t = phraseBeat / 3.5;
        wordAlpha = t < 0.18 ? t / 0.18 : Math.max(0, 1 - (t - 0.18) / 0.82);
      } else if (waits) {
        wordSlot = WAIT_SLOT;
        wordAlpha = ctx.quality.reduceFlashing ? 0.85 : 0.5 + 0.5 * Math.pow(1 - show.beatPhase, 2);
      } else if (eventWordTimer > 0) {
        wordSlot = eventWordSlot;
        wordAlpha = Math.min(1, eventWordTimer / 0.6);
      }

      // Active deck rate for scratch shearing
      const d0 = show.decks[0], d1 = show.decks[1];
      const activeRate = d0.audible >= d1.audible ? d0.rate : d1.rate;

      // 3. Populate shared visual shader uniforms
      const u = visualMat.uniforms;
      // the pictures are caught in the DJ's loop too: they jump back whenever the music does
      const { beats: loop, start } = show.loop;
      const caught = loop >= (ctx.quality.reduceFlashing ? 2 : 0.25);
      const beat = caught ? start + ((((show.beat - start) % loop) + loop) % loop) : show.beat;
      u.uBeat.value = beat;
      u.uBeatPhase.value = caught ? beat - Math.floor(beat) : show.beatPhase;
      u.uBarPhase.value = show.barPhase;
      u.uTime.value = show.time;
      u.uKick.value = show.kick;
      u.uSnare.value = show.snare;
      u.uHat.value = show.hat;
      u.uBass.value = show.bass;
      u.uMid.value = show.mid;
      u.uHigh.value = show.high;
      u.uEnergy.value = show.energy;
      u.uBuildup.value = show.buildup;
      u.uDropEnergy.value = show.dropEnergy;
      u.uBlackout.value = dark;
      u.uBassCut.value = show.bassCut;
      u.uFilter.value = show.filter;
      u.uScratch.value = show.scratch;
      u.uDeckRate.value = activeRate;
      u.uSection.value = secCode;
      u.uReduceFlash.value = ctx.quality.reduceFlashing ? 1 : 0;
      (u.uColA.value as THREE.Color).copy(show.palette.a);
      (u.uColB.value as THREE.Color).copy(show.palette.b);
      (u.uColC.value as THREE.Color).copy(show.palette.c);
      u.uTrans.value = transProgress;
      u.uTransType.value = transType;
      u.uCountdown.value = countdown;
      u.uCountdownFrac.value = countdownFrac;
      u.uWordAlpha.value = wordAlpha;
      u.uWordSlot.value = wordSlot;

      // 4. Render both LED screens into their mipmapped HDR render targets
      const renderer = ctx.renderer;
      const prevTarget = renderer.getRenderTarget();

      const renderScreen = (target: THREE.WebGLRenderTarget, aspect: number, mode: number, prevMode: number) => {
        u.uAspect.value = aspect;
        if (transProgress < 0.999 && transTarget) {
          // Bind dummyTex while writing transTarget so WebGL never sees a framebuffer-texture feedback loop
          u.uPrevTex.value = dummyTex;
          u.uMode.value = prevMode;
          u.uTrans.value = 1;
          renderer.setRenderTarget(transTarget);
          renderer.render(passScene, passCam);
          u.uPrevTex.value = transTarget.texture;
        } else {
          u.uPrevTex.value = dummyTex;
        }
        u.uMode.value = mode;
        u.uTrans.value = transProgress;
        renderer.setRenderTarget(target);
        renderer.render(passScene, passCam);
      };

      renderScreen(mainTarget, VENUE.ledWall.w / VENUE.ledWall.h, mainMode, mainPrev);
      renderScreen(backTarget, VENUE.backScreen.w / VENUE.backScreen.h, backMode, backPrev);

      renderer.setRenderTarget(prevTarget);

      // 5. Update physical LED display HDR gain, low-pass mipmap blur & blackout
      const hdrGain = show.section === 'breakdown' ? 2.1
        : show.section === 'drop' ? 3.2 + (ctx.quality.reduceFlashing ? 0.25 : 0.65 * show.kick)
        : show.section === 'buildup' ? 2.5 + show.buildup * 0.9
        : 2.55 + 0.35 * show.kick;

      const lpBlur = Math.max(0, -show.filter) * 4.5;
      mainDisplayMat.uniforms.uHdrGain.value = hdrGain;
      mainDisplayMat.uniforms.uBlackout.value = dark;
      mainDisplayMat.uniforms.uFilterBlur.value = lpBlur;
      backDisplayMat.uniforms.uHdrGain.value = hdrGain * 0.95;
      backDisplayMat.uniforms.uBlackout.value = dark;
      backDisplayMat.uniforms.uFilterBlur.value = lpBlur;

      // 6. Feed analytic average screen colors into the shared room lighting rig (zero GPU stalls!)
      if (on > 0.01) {
        const stageInt = computeWash(stageWash, mainMode, show, on, wordAlpha, countdown > 0) * 0.58;
        const backInt = computeWash(backWash, backMode, show, on, wordAlpha, countdown > 0) * 0.42;
        ctx.lighting.addWash('stage', stageWash, stageInt);
        ctx.lighting.addWash('back', backWash, backInt);
      }
    },

    dispose() {
      root.removeFromParent();
      passGeo.dispose();
      visualMat?.dispose();
      mainTarget?.dispose();
      backTarget?.dispose();
      transTarget?.dispose();
      type?.dispose();
      spectrumTex.dispose();
      dummyTex.dispose();
      for (const d of disposables) d.dispose();
      disposables.length = 0;
    },
  };
};

export default createLedWallModule;
