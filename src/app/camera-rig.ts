/**
 * CAMERA: the DJ's eyes. Mouse drag looks around, the wheel zooms, the head nods along and the drop kicks. Keys 1-5 cut to
 * other views; the optional auto director changes the view on phrases like a live broadcast would, but always comes home for the drop.
 */
import * as THREE from 'three';
import { CAMERA_PRESETS, type CameraPresetName } from '../core/venue';
import type { ShowEvent, ShowState } from '../core/types';
import { approach, clamp, seeded } from '../brain/util';

const CUTAWAYS: CameraPresetName[] = ['crowd', 'drone', 'side', 'balcony'];

export class CameraRig {
  view: CameraPresetName = 'pov';
  auto = false;
  headMotion = true;
  /** field of view of the DJ's eyes */
  fov = 64;
  private yaw = 0;
  private pitch = 0;
  private targetYaw = 0;
  private targetPitch = 0;
  private zoom = 0;
  private shake = 0;
  private punch = 0;
  private autoView: CameraPresetName = 'pov';
  private readonly random = seeded(11);
  private viewTime = 0;
  private readonly position = new THREE.Vector3();
  private readonly look = new THREE.Vector3();
  private readonly euler = new THREE.Euler(0, 0, 0, 'YXZ');
  private readonly offset = new THREE.Quaternion();

  constructor(private readonly camera: THREE.PerspectiveCamera, element: HTMLElement) {
    let dragging = false;
    element.addEventListener('pointerdown', (e) => { if (e.button === 0) { dragging = true; element.setPointerCapture(e.pointerId); } });
    element.addEventListener('pointerup', () => { dragging = false; });
    element.addEventListener('pointercancel', () => { dragging = false; });
    element.addEventListener('pointermove', (e) => {
      if (!dragging) return;
      const k = (this.camera.fov * Math.PI) / 180 / Math.max(1, element.clientHeight);
      this.targetYaw = clamp(this.targetYaw + e.movementX * k, -2.6, 2.6);
      this.targetPitch = clamp(this.targetPitch + e.movementY * k, -0.85, 0.9);
    });
    element.addEventListener('dblclick', () => this.recentre());
    element.addEventListener('wheel', (e) => { this.zoom = clamp(this.zoom + e.deltaY * 0.02, -30, 16); }, { passive: true });
  }

  recentre(): void { this.targetYaw = 0; this.targetPitch = 0; this.zoom = 0; }

  setView(view: CameraPresetName): void {
    this.view = view;
    this.auto = false;
    this.viewTime = 0;
    this.recentre();
  }

  onEvent(e: ShowEvent): void {
    if (e.type === 'drop') { this.shake = Math.max(this.shake, 0.5 + 0.5 * e.strength); this.punch = 1; }
    else if (e.type === 'co2' || e.type === 'pyro') this.shake = Math.max(this.shake, 0.3);
    if (!this.auto) return;
    // be back behind the decks before a drop, look at the room afterwards
    if (e.type === 'buildup' || e.type === 'preDrop' || e.type === 'transitionStart') this.cut('pov');
    else if (e.type === 'phrase' && this.viewTime > 8) this.cut(this.autoView === 'pov' && this.random() < 0.65 ? CUTAWAYS[Math.floor(this.random() * CUTAWAYS.length)] : 'pov');
  }

  private cut(view: CameraPresetName): void {
    if (view === this.autoView) return;
    this.autoView = view;
    this.viewTime = 0;
  }

  update(show: ShowState): void {
    const dt = show.dt, t = show.time;
    this.viewTime += dt;
    this.shake = approach(this.shake, 0, dt, 0.45);
    this.punch = approach(this.punch, 0, dt, 0.35);
    this.yaw = approach(this.yaw, this.targetYaw, dt, 0.07);
    this.pitch = approach(this.pitch, this.targetPitch, dt, 0.07);

    const name = this.auto ? this.autoView : this.view;
    const p = CAMERA_PRESETS[name];
    this.position.set(...p.pos);
    this.look.set(...p.look);
    const pov = name === 'pov';
    if (!pov) {
      // slow crane and dolly moves, so cutaways never look like a security camera
      const a = this.viewTime * 0.05;
      this.position.x += Math.sin(a) * (name === 'drone' ? 5 : 1.2);
      this.position.y += Math.sin(a * 0.7) * (name === 'drone' ? 1 : 0.25);
      this.position.z += Math.cos(a * 0.8) * (name === 'drone' ? 2.4 : 0.5) - (name === 'drone' ? 2.4 : 0.5);
    } else if (this.headMotion) {
      const groove = show.section === 'silence' ? 0 : clamp(show.energy, 0.15, 1) * show.beatConfidence;
      const nod = Math.pow(1 - show.beatPhase, 3);
      this.position.y -= 0.018 * nod * groove;
      this.position.z -= 0.012 * nod * groove;
      this.position.x += Math.sin((show.beat - show.skipped) * Math.PI * 0.5) * 0.018 * groove + Math.sin(t * 0.31) * 0.01;
      this.look.y -= 0.05 * nod * groove;
    }
    const s = this.shake * this.shake * (this.headMotion ? 1 : 0.3);
    this.position.x += (Math.sin(t * 61) + Math.sin(t * 43.7)) * 0.006 * s;
    this.position.y += (Math.sin(t * 53.3) + Math.sin(t * 71.9)) * 0.006 * s;

    const c = this.camera;
    c.position.copy(this.position);
    c.lookAt(this.look);
    this.euler.setFromQuaternion(c.quaternion, 'YXZ');
    this.euler.y += this.yaw;
    this.euler.x = clamp(this.euler.x + this.pitch, -1.35, 1.35);
    this.euler.z += Math.sin(t * 57) * 0.0016 * s;
    c.quaternion.copy(this.offset.setFromEuler(this.euler));

    const fov = clamp((pov ? this.fov : p.fov) + this.zoom + (this.headMotion ? this.punch * 3.5 : 0), 24, 95);
    if (Math.abs(c.fov - fov) > 0.01) { c.fov = fov; c.updateProjectionMatrix(); }
  }
}
