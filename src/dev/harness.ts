/**
 * DEV HARNESS (dev.html). Query parameters:
 *   mods=crowd,lights   which modules to load (default: all that exist)
 *   t=48.2              start time in the simulated set (see sim-show.ts for what happens when)
 *   freeze=1            render one deterministic frame at t and stop
 *   warm=3              seconds simulated before t so particles and crowds settle (default 3)
 *   cam=pov|crowd|drone|side|balcony   or  pos=x,y,z & look=x,y,z & fov=60
 *   q=low|medium|high|ultra   count=1200   reduce=1 (reduce flashing)   speed=1   bench=120 (frames)
 *   guide=1             show simple grey stand-ins for the room and crowd so a lone module has context
 * If the `lights` module is not loaded, a simple stand-in light show runs instead so surfaces are never black.
 * window.__shotReady becomes true when the frame is on screen. window.__seek(t) renders another moment.
 */
import '@fontsource-variable/archivo/wdth.css';
import * as THREE from 'three';
import { StageRuntime } from '../core/runtime';
import { loadFactories, MODULE_ORDER } from '../core/modules';
import { CAMERA_PRESETS, VENUE, type CameraPresetName } from '../core/venue';
import { createQuality } from '../core/show-state';
import type { QualitySettings } from '../core/types';
import { SimShow } from './sim-show';
import createFallbackLights from './fallback-lights';

declare global {
  interface Window {
    __shotReady?: boolean;
    __seek?: (t: number, cam?: string) => Promise<void>;
    __bench?: (frames: number) => Promise<{ msPerFrame: number; p95: number; calls: number; triangles: number }>;
    __faults?: string[];
  }
}

const q = new URLSearchParams(location.search);
const num = (k: string, d: number) => (q.has(k) ? Number(q.get(k)) : d);
const vec = (k: string) => (q.get(k) ?? '').split(',').map(Number) as [number, number, number];
const canvas = document.querySelector('canvas')!;
const hud = document.getElementById('hud')!;

const quality = createQuality((q.get('q') as QualitySettings['preset']) ?? 'high', num('pr', devicePixelRatio), {
  reduceFlashing: q.get('reduce') === '1', ...(q.has('count') ? { crowdCount: num('count', 1200) } : {}),
});
const stage = new StageRuntime(canvas, quality);
window.__faults = [];
stage.onFault = (m, e) => window.__faults!.push(`${m}: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);

function setCamera(name?: string): void {
  if (!name && q.has('pos')) {
    stage.camera.position.set(...vec('pos'));
    stage.camera.fov = num('fov', 60);
    stage.camera.lookAt(new THREE.Vector3(...vec('look')));
  } else {
    const p = CAMERA_PRESETS[(name ?? q.get('cam') ?? 'pov') as CameraPresetName] ?? CAMERA_PRESETS.pov;
    stage.camera.position.set(...p.pos);
    stage.camera.fov = num('fov', p.fov);
    stage.camera.lookAt(new THREE.Vector3(...p.look));
  }
  stage.camera.updateProjectionMatrix();
}

function addGuide(): void {
  const mat = stage.lighting.patch(new THREE.MeshStandardMaterial({ color: 0x55555c, roughness: 0.7 }), { crowdAO: true });
  const floor = new THREE.Mesh(new THREE.PlaneGeometry(40, 52).rotateX(-Math.PI / 2), mat);
  floor.position.set(0, 0, -17);
  const deck = new THREE.Mesh(new THREE.BoxGeometry(19, VENUE.stageY, 8), mat);
  deck.position.set(0, VENUE.stageY / 2, 1.8);
  const back = new THREE.Mesh(new THREE.BoxGeometry(40, 13, 0.2), mat);
  back.position.set(0, 6.5, VENUE.roomBackZ);
  const people = new THREE.InstancedMesh(new THREE.CapsuleGeometry(0.2, 1.3, 4, 10), mat, 900);
  const m = new THREE.Matrix4();
  for (let i = 0; i < 900; i++) {
    m.makeTranslation(-14 + (i % 30) * 0.96 + Math.sin(i * 7.3) * 0.25, 0.85, -4.8 - Math.floor(i / 30) * 0.95 + Math.cos(i * 3.1) * 0.2);
    people.setMatrixAt(i, m);
  }
  people.frustumCulled = false;
  stage.scene.add(floor, deck, back, people);
}

const show = new SimShow();
const DT = 1 / 60;
const settle = () => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())));

function resize(): void { stage.resize(innerWidth, innerHeight); }

async function renderAt(t: number, cam?: string): Promise<void> {
  setCamera(cam);
  const warm = num('warm', 3);
  show.seek(Math.max(0, t - warm));
  const steps = Math.round(Math.min(warm, t) / DT);
  for (let i = 0; i < steps; i++) stage.update(show.state, show.update(DT));
  if (steps === 0) stage.update(show.state, show.update(DT));
  stage.render(show.state);
  await settle();
  stage.render(show.state);
}

async function main(): Promise<void> {
  resize();
  if (q.get('guide') === '1') addGuide();
  const names = q.has('mods') ? q.get('mods')!.split(',').filter(Boolean) : [...MODULE_ORDER];
  stage.onProgress = (f, l) => { hud.textContent = `${Math.round(f * 100)}% ${l}`; };
  const factories = await loadFactories(names);
  if (!factories.some((f) => f.name === 'lights')) factories.unshift({ name: 'fallback-lights', factory: createFallbackLights });
  await stage.load(factories);
  hud.textContent = '';
  window.__seek = async (t, cam) => { window.__shotReady = false; await renderAt(t, cam); window.__shotReady = true; };
  window.__bench = async (frames) => {
    const gl = stage.renderer.getContext();
    const px = new Uint8Array(4);
    const times: number[] = [];
    for (let i = 0; i < frames + 20; i++) {
      const t0 = performance.now();
      stage.update(show.state, show.update(DT));
      stage.render(show.state);
      gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px); // wait for the GPU
      if (i >= 20) times.push(performance.now() - t0);
      if (i % 20 === 0) await new Promise((r) => setTimeout(r));
    }
    times.sort((a, b) => a - b);
    return {
      msPerFrame: times.reduce((a, b) => a + b, 0) / times.length, p95: times[Math.floor(times.length * 0.95)],
      calls: stage.renderer.info.render.calls, triangles: stage.renderer.info.render.triangles,
    };
  };
  await renderAt(num('t', 48));
  window.__shotReady = true;
  if (q.get('freeze') === '1') return;

  addEventListener('resize', resize);
  let last = performance.now(), fps = 0;
  const speed = num('speed', 1);
  const loop = (now: number) => {
    const dt = Math.min(0.05, (now - last) / 1000) * speed;
    fps += (1000 / Math.max(1, now - last) - fps) * 0.05;
    last = now;
    stage.update(show.state, show.update(dt));
    stage.render(show.state);
    const s = show.state;
    hud.textContent = `${fps.toFixed(0)} fps | t ${s.time.toFixed(1)} beat ${(s.beat % 192).toFixed(1)} ${s.section} build ${s.buildup.toFixed(2)} | calls ${stage.renderer.info.render.calls} tris ${(stage.renderer.info.render.triangles / 1e6).toFixed(2)}M`;
    requestAnimationFrame(loop);
  };
  requestAnimationFrame(loop);
}

main().catch((e) => { console.error(e); window.__faults!.push(String(e?.stack ?? e)); hud.textContent = String(e); window.__shotReady = true; });
