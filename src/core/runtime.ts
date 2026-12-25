/**
 * STAGE RUNTIME: owns the renderer, the pipeline and the module list. Used by the app and by the dev harness.
 * Frame order: lighting.beginFrame -> events -> module.update (in list order) -> lighting.commit -> pipeline.render
 */
import * as THREE from 'three';
import type { ModuleFactory, QualitySettings, ShowEvent, ShowModule, ShowState, StageContext } from './types';
import { StageLighting } from '../render/lighting';
import { RenderPipeline } from '../render/pipeline';

const MAX_FAULTS = 5;

export class StageRuntime {
  readonly renderer: THREE.WebGLRenderer;
  readonly scene = new THREE.Scene();
  readonly camera = new THREE.PerspectiveCamera(64, 16 / 9, 0.05, 160);
  readonly lighting: StageLighting;
  readonly pipeline: RenderPipeline;
  readonly ctx: StageContext;
  readonly modules: ShowModule[] = [];
  onProgress: ((fraction: number, label: string) => void) | null = null;
  onFault: ((module: string, error: unknown, disabled: boolean) => void) | null = null;
  private readonly faults = new Map<ShowModule, number>();

  constructor(canvas: HTMLCanvasElement, quality: QualitySettings, assetBase = './assets/') {
    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: false, alpha: false, depth: false, stencil: false, powerPreference: 'high-performance' });
    this.renderer.setPixelRatio(1);
    this.renderer.debug.checkShaderErrors = import.meta.env.DEV;
    this.lighting = new StageLighting();
    this.scene.environment = this.lighting.buildEnvironment(this.renderer);
    this.pipeline = new RenderPipeline(this.renderer, this.scene, this.camera);
    this.ctx = {
      media: { laptop: null, djName: '' },
      renderer: this.renderer, scene: this.scene, camera: this.camera, quality, lighting: this.lighting,
      depth: this.pipeline.depth, assetBase, reportProgress: (f, l) => this.onProgress?.(f, l),
    };
  }

  /** CSS pixel size. The real render size is css * quality.pixelRatio */
  resize(cssWidth: number, cssHeight: number): void {
    const pr = this.ctx.quality.pixelRatio;
    const w = Math.max(16, Math.round(cssWidth * pr)), h = Math.max(16, Math.round(cssHeight * pr));
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.pipeline.resize(w, h, this.ctx.quality);
  }

  async load(factories: Array<{ name: string; factory: ModuleFactory }>): Promise<void> {
    const report = this.ctx.reportProgress;
    for (let i = 0; i < factories.length; i++) {
      const { name, factory } = factories[i];
      this.ctx.reportProgress = (f, l) => this.onProgress?.((i + Math.min(1, Math.max(0, f))) / factories.length, l);
      this.ctx.reportProgress(0, name);
      const start = performance.now();
      try {
        const m = factory();
        await m.init(this.ctx);
        this.modules.push(m);
      } catch (error) {
        console.error(`[stage] module "${name}" failed to start`, error);
        this.onFault?.(name, error, true);
      }
      performance.measure(`load ${name}`, { start, end: performance.now() });
    }
    this.ctx.reportProgress = report;
    this.onProgress?.(1, 'ready');
  }

  /**
   * Prepares every shader and texture, so the first real frame does not freeze. The first pass only asks the driver to
   * compile: it works on many shaders at once in the background and the page stays alive. The second pass draws for real.
   */
  async warmUp(show: ShowState): Promise<void> {
    const { renderer } = this;
    const start = performance.now();
    const draw = renderer.render;
    renderer.render = (scene, camera) => { renderer.compile(scene as THREE.Scene, camera); };
    try { this.update(show, []); this.render(show); }
    finally { renderer.render = draw; }
    const waiting = new Set((renderer.info.programs ?? []) as unknown as Array<{ isReady(): boolean; getUniforms(): unknown }>);
    const total = Math.max(1, waiting.size);
    const giveUp = start + 30_000;
    while (waiting.size > 0 && performance.now() < giveUp) {
      const pause = performance.now() + 14;
      for (const p of waiting) {
        if (!p.isReady()) continue;
        p.getUniforms(); // asks the driver for all uniform locations, which would otherwise happen in the first frame
        waiting.delete(p);
        if (performance.now() > pause) break;
      }
      this.onProgress?.(1 - waiting.size / total, 'shaders');
      await new Promise((resolve) => setTimeout(resolve, waiting.size ? 12 : 0));
    }
    performance.measure('compile shaders', { start, end: performance.now() });
    this.update(show, []);
    this.render(show);
  }

  /** advance every module without drawing (also used to warm up particles and crowds) */
  update(show: ShowState, events: readonly ShowEvent[]): void {
    this.lighting.beginFrame();
    this.pipeline.post.flash = 0;
    for (const m of this.modules) {
      if ((this.faults.get(m) ?? 0) >= MAX_FAULTS) continue;
      try {
        if (m.onEvent) for (const e of events) m.onEvent(e, show, this.ctx);
        m.update(show, this.ctx);
      } catch (error) {
        const n = (this.faults.get(m) ?? 0) + 1;
        this.faults.set(m, n);
        console.error(`[stage] module "${m.name}" threw (${n}/${MAX_FAULTS})`, error);
        this.onFault?.(m.name, error, n >= MAX_FAULTS);
      }
    }
  }

  render(show: ShowState): void {
    this.lighting.commit(this.renderer);
    this.pipeline.render(show.time);
  }

  qualityChanged(): void {
    for (const m of this.modules) m.onQualityChanged?.(this.ctx);
  }

  dispose(): void {
    for (const m of this.modules) m.dispose?.();
    this.lighting.dispose();
    this.pipeline.dispose();
    this.renderer.dispose();
  }
}
