/**
 * Custom DJ Booth Desk, Crowd-Facing Front LED Pattern, Booth Monitor Speakers (with bass-driven
 * moving woofers), Gooseneck Lamp (with warm tungsten pool & soft volumetric cone), Power Distro,
 * and lived-in DJ props (headphones, drink with ice, phone, USB sticks, wristband, gaffer tape
 * with handwritten notes, dynamic microphone).
 *
 * Total draw calls: ~12 (aggressively merged by material to stay well under the 40-call booth budget).
 */
import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import type { ShowState, StageContext } from '../core/types';
import { VENUE } from '../core/venue';
import { DR_DEPTH_PARS, LAYER_SOFT } from '../render/pipeline';
import { patchBoothMaterial, type BoothLocalLightUniforms } from './lighting-ext';

export interface DeskPropsInstance {
  group: THREE.Group;
  update(show: ShowState, ctx: StageContext, localUniforms: BoothLocalLightUniforms): void;
  dispose(): void;
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function prep(g: THREE.BufferGeometry): THREE.BufferGeometry {
  const out = g.index ? g.toNonIndexed() : g.clone();
  if (!out.getAttribute('normal')) out.computeVertexNormals();
  if (!out.getAttribute('uv')) {
    const c = out.getAttribute('position').count;
    out.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(c * 2), 2));
  }
  for (const k of Object.keys(out.attributes)) {
    if (k !== 'position' && k !== 'normal' && k !== 'uv' && k !== 'color') out.deleteAttribute(k);
  }
  return out;
}

function colorize(g: THREE.BufferGeometry, r: number, gr: number, b: number): THREE.BufferGeometry {
  const c = g.getAttribute('position').count;
  const arr = new Float32Array(c * 3);
  for (let i = 0; i < c; i++) {
    arr[i * 3] = r;
    arr[i * 3 + 1] = gr;
    arr[i * 3 + 2] = b;
  }
  g.setAttribute('color', new THREE.BufferAttribute(arr, 3));
  return g;
}

/** Procedural worn black phenolic/composite booth surface texture (albedo + roughness + bump). */
function createWornDeskTextures(anisotropy: number) {
  const S = 512;
  const rand = mulberry32(88211);

  const albC = document.createElement('canvas');
  albC.width = S;
  albC.height = S;
  const ac = albC.getContext('2d')!;

  const rghC = document.createElement('canvas');
  rghC.width = S;
  rghC.height = S;
  const rc = rghC.getContext('2d')!;

  const bmpC = document.createElement('canvas');
  bmpC.width = S;
  bmpC.height = S;
  const bc = bmpC.getContext('2d')!;

  // Base dark charcoal-black wood-laminate/phenolic desk
  ac.fillStyle = '#15161a';
  ac.fillRect(0, 0, S, S);
  rc.fillStyle = 'rgb(168,168,168)';
  rc.fillRect(0, 0, S, S);
  bc.fillStyle = '#808080';
  bc.fillRect(0, 0, S, S);

  // Subtle dark wood/composite directional grain
  for (let i = 0; i < 650; i++) {
    const y = rand() * S;
    const h = 1 + rand() * 3;
    const light = rand() > 0.5;
    ac.fillStyle = light ? 'rgba(255,255,255,0.018)' : 'rgba(0,0,0,0.06)';
    ac.fillRect(0, y, S, h);
    bc.fillStyle = light ? 'rgba(200,200,200,0.08)' : 'rgba(40,40,40,0.08)';
    bc.fillRect(0, y, S, h);
  }

  // Worn shiny hand-rest zones & scuffs
  for (let i = 0; i < 24; i++) {
    const x = rand() * S;
    const y = rand() * S;
    const r = 30 + rand() * 110;
    const gr = rc.createRadialGradient(x, y, 4, x, y, r);
    gr.addColorStop(0, 'rgba(72,72,72,0.38)');
    gr.addColorStop(1, 'rgba(72,72,72,0)');
    rc.fillStyle = gr;
    rc.beginPath();
    rc.arc(x, y, r, 0, Math.PI * 2);
    rc.fill();
  }

  // Fine scratch marks from flight cases and gear
  for (let i = 0; i < 95; i++) {
    const x0 = rand() * S;
    const y0 = rand() * S;
    const len = 14 + rand() * 68;
    const ang = (rand() - 0.5) * 0.8;
    ac.strokeStyle = `rgba(175,180,192,${(0.03 + rand() * 0.06).toFixed(3)})`;
    ac.lineWidth = 0.8 + rand() * 1.1;
    ac.beginPath();
    ac.moveTo(x0, y0);
    ac.lineTo(x0 + Math.cos(ang) * len, y0 + Math.sin(ang) * len);
    ac.stroke();

    rc.strokeStyle = 'rgba(215,215,215,0.28)';
    rc.lineWidth = 1.2;
    rc.beginPath();
    rc.moveTo(x0, y0);
    rc.lineTo(x0 + Math.cos(ang) * len, y0 + Math.sin(ang) * len);
    rc.stroke();
  }

  // Subtle drink ring stain
  ac.strokeStyle = 'rgba(190,195,205,0.055)';
  ac.lineWidth = 3;
  ac.beginPath();
  ac.arc(S * 0.74, S * 0.42, 34, 0, Math.PI * 2);
  ac.stroke();

  const make = (c: HTMLCanvasElement, srgb: boolean) => {
    const t = new THREE.CanvasTexture(c);
    t.wrapS = THREE.RepeatWrapping;
    t.wrapT = THREE.RepeatWrapping;
    t.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
    t.anisotropy = Math.min(8, anisotropy);
    return t;
  };
  return {
    albedo: make(albC, true),
    roughness: make(rghC, false),
    bump: make(bmpC, false),
  };
}

/** Procedural gaffer tape strip with woven cloth texture & handwritten Sharpie DJ set cues. */
function createGafferTapeTexture(anisotropy: number): THREE.CanvasTexture {
  const W = 512;
  const H = 160;
  const c = document.createElement('canvas');
  c.width = W;
  c.height = H;
  const ctx = c.getContext('2d')!;

  // Matte natural beige-grey cloth gaffer tape (darker value so club washes don't clip it white)
  ctx.fillStyle = '#8b8578';
  ctx.fillRect(0, 0, W, H);

  // Fine cloth weave lines
  for (let y = 0; y < H; y += 3) {
    ctx.fillStyle = y % 6 === 0 ? 'rgba(0,0,0,0.055)' : 'rgba(255,255,255,0.05)';
    ctx.fillRect(0, y, W, 1.5);
  }
  for (let x = 0; x < W; x += 4) {
    ctx.fillStyle = 'rgba(0,0,0,0.04)';
    ctx.fillRect(x, 0, 1, H);
  }
  // Slightly frayed darker torn edges
  ctx.fillStyle = 'rgba(40,36,30,0.22)';
  ctx.fillRect(0, 0, 8, H);
  ctx.fillRect(W - 8, 0, 8, H);

  // Handwritten marker notes (generic club cues, zero personal data)
  ctx.save();
  ctx.fillStyle = '#181a1f';
  ctx.font = 'italic 700 32px "Segoe Print", "Comic Sans MS", cursive, sans-serif';
  ctx.textBaseline = 'middle';
  ctx.rotate(-0.02);
  ctx.fillText('128 BPM   4A -> 5A', 28, 52);
  ctx.font = 'italic 700 25px "Segoe Print", "Comic Sans MS", cursive, sans-serif';
  ctx.fillStyle = '#252830';
  ctx.fillText('CUT LOW @ 28  /  DROP!', 32, 108);
  ctx.restore();

  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = Math.min(8, anisotropy);
  return tex;
}

/** Dim smartphone dark-mode lockscreen texture. */
function createPhoneScreenTexture(): THREE.CanvasTexture {
  const W = 256;
  const H = 512;
  const c = document.createElement('canvas');
  c.width = W;
  c.height = H;
  const ctx = c.getContext('2d')!;

  const bg = ctx.createLinearGradient(0, 0, 0, H);
  bg.addColorStop(0, '#09101d');
  bg.addColorStop(1, '#120a18');
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, W, H);

  ctx.fillStyle = '#dce6ff';
  ctx.font = '600 68px "Segoe UI", sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText('02:14', W * 0.5, 138);

  ctx.fillStyle = '#7e8da8';
  ctx.font = '500 18px "Segoe UI", sans-serif';
  ctx.fillText('SAT NIGHT SET', W * 0.5, 178);

  // Subtle notification pill
  ctx.fillStyle = 'rgba(255,255,255,0.08)';
  ctx.fillRect(22, 230, W - 44, 64);
  ctx.fillStyle = '#b8c8e8';
  ctx.font = '600 16px "Segoe UI", sans-serif';
  ctx.textAlign = 'left';
  ctx.fillText('BOOTH MONITOR', 36, 254);
  ctx.fillStyle = '#6f7f9e';
  ctx.font = '400 14px "Segoe UI", sans-serif';
  ctx.fillText('Level OK · Peak -3 dB', 36, 276);

  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

const FRONT_LED_VERT = /* glsl */ `
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}`;

const FRONT_LED_FRAG = /* glsl */ `
precision highp float;
varying vec2 vUv;
uniform float uBeat;
uniform float uBeatPhase;
uniform float uKick;
uniform float uBass;
uniform float uEnergy;
uniform float uBuildup;
uniform float uDrop;
uniform float uBlackout;
uniform float uReduceFlash;
uniform vec3 uColA;
uniform vec3 uColB;
uniform vec3 uColC;

void main() {
  // Architectural segmented LED pixel grid along the crowd-facing front of the DJ booth
  float cols = 48.0;
  float rows = 5.0;
  vec2 cell = vec2(vUv.x * cols, vUv.y * rows);
  vec2 f = fract(cell);
  float mask = smoothstep(0.08, 0.18, f.x) * smoothstep(0.92, 0.82, f.x)
             * smoothstep(0.14, 0.28, f.y) * smoothstep(0.86, 0.72, f.y);

  float cx = abs(vUv.x - 0.5) * 2.0; // 0 at centre, 1 at edges
  float cy = abs(vUv.y - 0.5) * 2.0;

  // Symmetric travelling beat pulse from centre outward
  float wave = exp(-abs(cx - fract(uBeat * 0.5)) * 9.0);
  float barEq = smoothstep(cx, cx + 0.08, 0.22 + 0.72 * uBass + 0.28 * uKick);

  // Build-up converging sweep; drop punchy horizontal strobe/pulse
  float buildSweep = uBuildup * (0.5 + 0.5 * sin((1.0 - cx) * 18.0 - uBeat * 12.566));
  float dropPulse = uDrop * (0.45 + 0.55 * uKick) * (1.0 - 0.4 * cy);
  float centerRail = smoothstep(0.55, 0.1, cy) * (0.35 + 0.65 * uKick);

  float intensity = mix(barEq * 0.65 + wave * 0.55 + centerRail * 0.45, buildSweep * 1.15 + 0.3, uBuildup);
  intensity += dropPulse * 0.85;

  // Colour blend from palette A -> B -> C on peaks, keeping rich saturation (avoid washing out to flat white)
  vec3 col = mix(uColA, uColB, smoothstep(0.15, 0.85, cx));
  col = mix(col, uColC, clamp(wave * 0.65 + uKick * 0.35, 0.0, 0.85));
  col = mix(col, vec3(1.0), uBuildup * 0.42 + uDrop * uKick * 0.16 * (1.0 - uReduceFlash * 0.7));

  float on = (1.0 - uBlackout) * (0.26 + 0.74 * uEnergy);
  // Subtle dark glass backing + crisp saturated HDR LED bars + slim upper border accent (punches cleanly through club haze)
  float borderBar = smoothstep(0.86, 0.94, cy) * (0.65 + 0.45 * uKick);
  vec3 glass = vec3(0.010, 0.011, 0.015);
  vec3 led = col * (intensity * mask * (1.85 + 1.95 * uDrop) + borderBar * 1.4) * on;
  gl_FragColor = vec4(glass + led, 1.0);
}`;

const LAMP_CONE_VERT = /* glsl */ `
varying vec2 vUv;
varying vec3 vNormalV;
varying vec3 vViewDir;
varying float vViewDist;
void main() {
  vUv = uv;
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  vViewDist = -mv.z;
  vNormalV = normalize(normalMatrix * normal);
  vViewDir = normalize(-mv.xyz);
  gl_Position = projectionMatrix * mv;
}`;

const LAMP_CONE_FRAG = /* glsl */ `
precision highp float;
${DR_DEPTH_PARS}
varying vec2 vUv;
varying vec3 vNormalV;
varying vec3 vViewDir;
varying float vViewDist;
uniform vec3 uColor;
void main() {
  float edge = pow(abs(dot(normalize(vNormalV), normalize(vViewDir))), 2.5);
  float along = smoothstep(0.0, 0.20, vUv.y) * smoothstep(1.0, 0.28, vUv.y);
  float fade = drSoftFade(vViewDist, 0.06);
  float a = edge * along * fade * 0.095;
  // Premultiplied alpha for LAYER_SOFT
  gl_FragColor = vec4(uColor * a, a * 0.25);
}`;

export function createDeskAndProps(
  ctx: StageContext,
  localUniforms: BoothLocalLightUniforms,
): DeskPropsInstance {
  const group = new THREE.Group();
  group.name = 'booth-desk-and-props';

  const anisotropy = ctx.renderer.capabilities.getMaxAnisotropy();
  const deskTex = createWornDeskTextures(anisotropy);
  const gafferTex = createGafferTapeTexture(anisotropy);
  const phoneTex = createPhoneScreenTexture();

  const stageY = VENUE.stageY;
  const topY = VENUE.boothTopY;
  const deskH = topY - stageY; // 1.02 m

  // ── 1. Custom DJ Booth Desk (worn black surface, solid pedestal, FLX4 isolation riser, 1 draw call) ──
  const deskParts: THREE.BufferGeometry[] = [];
  const deskW = 1.86;
  const deskD = 0.68;
  const deskZ = -0.32; // front edge +0.02 (near DJ), rear edge -0.66 (facing crowd)

  // Main thick tabletop slab (top flush at topY)
  {
    const top = new THREE.BoxGeometry(deskW, 0.052, deskD);
    top.translate(0, topY - 0.026, deskZ);
    deskParts.push(prep(top));
  }
  // Low custom isolation plinth/riser under the DDJ-FLX4 (topY = 2.42 -> 2.464 so FLX4 faceplate sits at VENUE.controller[1] = 2.50!)
  {
    const riser = new THREE.BoxGeometry(0.506, 0.044, 0.296);
    riser.translate(VENUE.controller[0], topY + 0.022, VENUE.controller[2]);
    deskParts.push(prep(riser));
  }
  // Recessed rear cable management trough walls & low front privacy lip (keeps rear cables neat)
  {
    const lip = new THREE.BoxGeometry(deskW - 0.04, 0.042, 0.028);
    lip.translate(0, topY + 0.021, deskZ - deskD * 0.5 + 0.014);
    deskParts.push(prep(lip));
  }
  // Solid angled club booth front & side fascia panels reaching down to stageY
  {
    const frontWall = new THREE.BoxGeometry(deskW - 0.04, deskH - 0.052, 0.08);
    frontWall.translate(0, stageY + (deskH - 0.052) * 0.5, deskZ - deskD * 0.5 + 0.05);
    deskParts.push(prep(frontWall));

    for (const sx of [-1, 1]) {
      const sideWall = new THREE.BoxGeometry(0.065, deskH - 0.052, deskD - 0.06);
      sideWall.translate(sx * (deskW * 0.5 - 0.04), stageY + (deskH - 0.052) * 0.5, deskZ);
      deskParts.push(prep(sideWall));
    }
    // Lower equipment shelf inside booth (visible in side cutaway)
    const shelf = new THREE.BoxGeometry(deskW - 0.14, 0.032, 0.44);
    shelf.translate(0, stageY + 0.48, deskZ - 0.05);
    deskParts.push(prep(shelf));
    // Kickplate base plinth
    const plinth = new THREE.BoxGeometry(deskW - 0.08, 0.09, deskD - 0.12);
    plinth.translate(0, stageY + 0.045, deskZ - 0.02);
    deskParts.push(prep(plinth));
  }

  const deskGeo = mergeGeometries(deskParts, false);
  for (const p of deskParts) p.dispose();
  const deskMat = patchBoothMaterial(
    ctx.lighting,
    new THREE.MeshStandardMaterial({
      map: deskTex.albedo,
      roughnessMap: deskTex.roughness,
      bumpMap: deskTex.bump,
      bumpScale: 0.0014,
      roughness: 1.0,
      metalness: 0.08,
      envMapIntensity: 0.75,
    }),
    localUniforms,
    { haze: true, gain: 1.05 },
  );
  group.add(new THREE.Mesh(deskGeo, deskMat));

  // ── 2. Brushed Steel Desk Trim, Monitor Stands, Power Distro & Metal Prop Accents (1 draw call) ──
  const steelParts: THREE.BufferGeometry[] = [];
  const STEEL: [number, number, number] = [0.22, 0.24, 0.27];
  const DARK_IRON: [number, number, number] = [0.032, 0.034, 0.04];
  const CHROME: [number, number, number] = [0.68, 0.70, 0.74];

  // Front, rear, and side chamfered brushed steel edge rails on the desk
  {
    const frontRail = new THREE.BoxGeometry(deskW + 0.012, 0.056, 0.016);
    frontRail.translate(0, topY - 0.026, deskZ + deskD * 0.5 + 0.006);
    steelParts.push(colorize(prep(frontRail), ...STEEL));

    const rearRail = new THREE.BoxGeometry(deskW + 0.012, 0.024, 0.018);
    rearRail.translate(0, topY + 0.036, deskZ - deskD * 0.5 - 0.004);
    steelParts.push(colorize(prep(rearRail), ...STEEL));

    for (const sx of [-1, 1]) {
      const sideRail = new THREE.BoxGeometry(0.016, 0.056, deskD + 0.012);
      sideRail.translate(sx * (deskW * 0.5 + 0.005), topY - 0.026, deskZ);
      steelParts.push(colorize(prep(sideRail), ...STEEL));
    }

    // Two rear cable grommet rings
    for (const gx of [-0.14, 0.16]) {
      const grom = new THREE.TorusGeometry(0.026, 0.005, 8, 20);
      grom.rotateX(Math.PI / 2);
      grom.translate(gx, topY + 0.002, -0.56);
      steelParts.push(colorize(prep(grom), ...DARK_IRON));
    }

    // Compact booth power distro / rack mixer strip neatly mounted on far right-rear edge
    const distro = new THREE.BoxGeometry(0.24, 0.056, 0.11);
    distro.translate(0.76, topY + 0.028, -0.53);
    steelParts.push(colorize(prep(distro), ...DARK_IRON));
    // Faceplate rack ears + knobs + small metal handles on distro
    const dFace = new THREE.BoxGeometry(0.244, 0.048, 0.006);
    dFace.translate(0.76, topY + 0.028, -0.474);
    steelParts.push(colorize(prep(dFace), ...STEEL));
    for (const hx of [0.648, 0.872]) {
      const handle = new THREE.BoxGeometry(0.006, 0.036, 0.018);
      handle.translate(hx, topY + 0.028, -0.464);
      steelParts.push(colorize(prep(handle), ...STEEL));
    }
    for (let k = 0; k < 4; k++) {
      const kn = new THREE.CylinderGeometry(0.008, 0.009, 0.014, 12);
      kn.rotateX(Math.PI / 2);
      kn.translate(0.69 + k * 0.034, topY + 0.028, -0.466);
      steelParts.push(colorize(prep(kn), ...DARK_IRON));
    }
  }

  // Booth monitor floor stands (left & right at x = ±1.06, z = -0.36)
  const monPositions: ReadonlyArray<{ x: number; z: number; rotY: number }> = [
    { x: -1.06, z: -0.36, rotY: 0.62 },
    { x: 1.06, z: -0.36, rotY: -0.62 },
  ];
  const monStandTopY = 2.41;
  for (const mp of monPositions) {
    // Heavy tripod-style steel base plate on stage floor
    const base = new THREE.CylinderGeometry(0.18, 0.21, 0.024, 6);
    base.translate(mp.x, stageY + 0.012, mp.z);
    steelParts.push(colorize(prep(base), ...DARK_IRON));
    // Vertical telescopic steel column
    const post = new THREE.CylinderGeometry(0.026, 0.032, monStandTopY - stageY - 0.02, 16);
    post.translate(mp.x, stageY + (monStandTopY - stageY) * 0.5, mp.z);
    steelParts.push(colorize(prep(post), ...DARK_IRON));
    // Top speaker mounting plate
    const plate = new THREE.BoxGeometry(0.24, 0.012, 0.24);
    plate.rotateY(mp.rotY);
    plate.translate(mp.x, monStandTopY, mp.z);
    steelParts.push(colorize(prep(plate), ...DARK_IRON));
  }

  // Gooseneck Lamp flexible ribbed arm + metal clamp + hood collar (mounted rear-right of FLX4, sleek & low)
  const lampBase = new THREE.Vector3(0.35, topY, -0.50);
  const lampCurve = new THREE.CatmullRomCurve3([
    new THREE.Vector3(0.35, topY + 0.018, -0.50),
    new THREE.Vector3(0.36, topY + 0.11, -0.50),
    new THREE.Vector3(0.33, topY + 0.195, -0.46),
    new THREE.Vector3(0.28, topY + 0.215, -0.41),
  ]);
  {
    const lBase = new THREE.CylinderGeometry(0.032, 0.038, 0.02, 20);
    lBase.translate(lampBase.x, lampBase.y + 0.01, lampBase.z);
    steelParts.push(colorize(prep(lBase), ...DARK_IRON));

    const arm = new THREE.TubeGeometry(lampCurve, 24, 0.0055, 10, false);
    steelParts.push(colorize(prep(arm), ...STEEL));

    // Lamp hood aiming gently down-left across the FLX4 mixer & right deck
    const headPos = lampCurve.getPoint(1);
    const targetPos = new THREE.Vector3(0.01, topY + 0.08, -0.31);
    const lampDir = targetPos.clone().sub(headPos).normalize();
    const q = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, -1, 0), lampDir);

    const hood = new THREE.CylinderGeometry(0.011, 0.028, 0.048, 20, 1, true);
    hood.translate(0, -0.02, 0);
    hood.applyQuaternion(q);
    hood.translate(headPos.x, headPos.y, headPos.z);
    steelParts.push(colorize(prep(hood), ...DARK_IRON));

    const cap = new THREE.SphereGeometry(0.011, 14, 10);
    cap.translate(headPos.x, headPos.y, headPos.z);
    steelParts.push(colorize(prep(cap), ...STEEL));

    // Update local tungsten spot light uniform to exact lamp nozzle!
    const bulbPos = headPos.clone().addScaledVector(lampDir, 0.024);
    localUniforms.uBoothLampPos.value.copy(bulbPos);
    localUniforms.uBoothLampDir.value.copy(lampDir);
  }

  // Handheld dynamic microphone resting low in a desktop cradle on rear-right (x=0.50, z=-0.46)
  {
    const mx = 0.50;
    const mz = -0.46;
    const cradle = new THREE.BoxGeometry(0.056, 0.014, 0.042);
    cradle.rotateY(-0.35);
    cradle.translate(mx, topY + 0.007, mz);
    steelParts.push(colorize(prep(cradle), ...DARK_IRON));

    // Low resting dynamic mic (nearly horizontal, angled slightly upward ~18 deg)
    const mQuat = new THREE.Quaternion().setFromEuler(new THREE.Euler(1.28, -0.52, 0.1));
    const body = new THREE.CylinderGeometry(0.013, 0.0095, 0.145, 14);
    body.applyQuaternion(mQuat);
    body.translate(mx, topY + 0.026, mz);
    steelParts.push(colorize(prep(body), ...DARK_IRON));

    const band = new THREE.CylinderGeometry(0.014, 0.014, 0.008, 16);
    const bOff = new THREE.Vector3(0, 0.068, 0).applyQuaternion(mQuat);
    band.applyQuaternion(mQuat);
    band.translate(mx + bOff.x, topY + 0.026 + bOff.y, mz + bOff.z);
    steelParts.push(colorize(prep(band), ...CHROME));

    const grille = new THREE.SphereGeometry(0.023, 18, 14);
    const gOff = new THREE.Vector3(0, 0.086, 0).applyQuaternion(mQuat);
    grille.translate(mx + gOff.x, topY + 0.026 + gOff.y, mz + gOff.z);
    steelParts.push(colorize(prep(grille), 0.36, 0.38, 0.42));
  }

  const steelGeo = mergeGeometries(steelParts, false);
  for (const p of steelParts) p.dispose();
  const steelMat = patchBoothMaterial(
    ctx.lighting,
    new THREE.MeshStandardMaterial({
      vertexColors: true,
      roughness: 0.28,
      metalness: 0.82,
      envMapIntensity: 1.25,
    }),
    localUniforms,
    { haze: true, gain: 1.05 },
  );
  group.add(new THREE.Mesh(steelGeo, steelMat));

  // ── 3. Booth Monitor Speaker Cabinets + Tweeters (1 draw call) & Moving Bass Woofers (2 instances, 1 draw call) ──
  const monCabParts: THREE.BufferGeometry[] = [];
  // Deep linear black textured speaker cabinets!
  const CAB_BLK: [number, number, number] = [0.018, 0.02, 0.024];
  const BAFFLE_GRY: [number, number, number] = [0.028, 0.03, 0.036];
  const TWEETER_RING: [number, number, number] = [0.065, 0.07, 0.082];
  const FOAM_PAD: [number, number, number] = [0.012, 0.013, 0.015];

  const monTransforms: THREE.Matrix4[] = [];
  for (const mp of monPositions) {
    const m = new THREE.Matrix4()
      .makeTranslation(mp.x, monStandTopY + 0.024, mp.z)
      .multiply(new THREE.Matrix4().makeRotationY(mp.rotY))
      .multiply(new THREE.Matrix4().makeRotationX(-0.14)); // slightly tilted up toward DJ's ears
    monTransforms.push(m);

    // Acoustic foam wedge pad
    const pad = new THREE.BoxGeometry(0.24, 0.022, 0.25);
    pad.translate(0, -0.008, 0);
    pad.applyMatrix4(m);
    monCabParts.push(colorize(prep(pad), ...FOAM_PAD));

    // Main monitor enclosure (0.24 W x 0.34 H x 0.26 D)
    const cab = new THREE.BoxGeometry(0.24, 0.34, 0.26);
    cab.translate(0, 0.17, 0);
    cab.applyMatrix4(m);
    monCabParts.push(colorize(prep(cab), ...CAB_BLK));

    // Recessed front baffle surround
    const baf = new THREE.BoxGeometry(0.215, 0.315, 0.012);
    baf.translate(0, 0.17, 0.128);
    baf.applyMatrix4(m);
    monCabParts.push(colorize(prep(baf), ...BAFFLE_GRY));

    // Upper horn tweeter waveguide (+Z is speaker front facing DJ)
    const horn = new THREE.CylinderGeometry(0.044, 0.022, 0.018, 24);
    horn.rotateX(Math.PI / 2);
    horn.translate(0, 0.262, 0.132);
    horn.applyMatrix4(m);
    monCabParts.push(colorize(prep(horn), ...TWEETER_RING));

    // Lower bass-reflex port slot
    const port = new THREE.BoxGeometry(0.15, 0.022, 0.016);
    port.translate(0, 0.032, 0.13);
    port.applyMatrix4(m);
    monCabParts.push(colorize(prep(port), 0.02, 0.02, 0.024));

    // Woofer surround rubber ring + subtle brushed metallic trim bezel
    const surr = new THREE.TorusGeometry(0.072, 0.011, 10, 32);
    surr.translate(0, 0.132, 0.134);
    surr.applyMatrix4(m);
    monCabParts.push(colorize(prep(surr), 0.014, 0.015, 0.018));

    const trimRing = new THREE.TorusGeometry(0.083, 0.0032, 8, 36);
    trimRing.translate(0, 0.132, 0.135);
    trimRing.applyMatrix4(m);
    monCabParts.push(colorize(prep(trimRing), 0.14, 0.15, 0.17));
  }

  const monCabGeo = mergeGeometries(monCabParts, false);
  for (const p of monCabParts) p.dispose();
  const monCabMat = patchBoothMaterial(
    ctx.lighting,
    new THREE.MeshStandardMaterial({
      vertexColors: true,
      roughness: 0.56,
      metalness: 0.14,
      envMapIntensity: 0.85,
    }),
    localUniforms,
    { haze: true, gain: 1.05 },
  );
  group.add(new THREE.Mesh(monCabGeo, monCabMat));

  // Moving Bass Woofers (2 instances in 1 draw call, oscillating along local +Z with bass & kick!)
  const wooferParts: THREE.BufferGeometry[] = [];
  {
    // Concave cone (narrower inward, wider at rim)
    const cone = new THREE.CylinderGeometry(0.068, 0.024, 0.026, 28, 1, true);
    cone.rotateX(-Math.PI / 2);
    cone.translate(0, 0, -0.012);
    // Rich dark Kevlar-gold woven cone in linear RGB!
    wooferParts.push(colorize(prep(cone), 0.095, 0.068, 0.025));

    // Domed black dust cap in center
    const dust = new THREE.SphereGeometry(0.024, 18, 10, 0, Math.PI * 2, 0, Math.PI * 0.55);
    dust.rotateX(Math.PI / 2);
    dust.translate(0, 0, -0.022);
    wooferParts.push(colorize(prep(dust), 0.012, 0.013, 0.015));
  }
  const wooferGeo = mergeGeometries(wooferParts, false);
  for (const p of wooferParts) p.dispose();
  const wooferMat = patchBoothMaterial(
    ctx.lighting,
    new THREE.MeshStandardMaterial({
      vertexColors: true,
      roughness: 0.44,
      metalness: 0.18,
      side: THREE.DoubleSide,
    }),
    localUniforms,
    { haze: true, gain: 1.05 },
  );
  const wooferInst = new THREE.InstancedMesh(wooferGeo, wooferMat, 2);
  wooferInst.frustumCulled = false;
  group.add(wooferInst);

  // ── 4. Small Loose Props (tremble slightly with bass at the drop!) ──
  const trembleGroup = new THREE.Group();
  trembleGroup.name = 'booth-loose-props';
  group.add(trembleGroup);

  // 4a. Closed DJ Headphones, Smartphone Body, USB Sticks x2, Club Wristband, Coaster (1 draw call)
  const propParts: THREE.BufferGeometry[] = [];
  const LEATHER: [number, number, number] = [0.018, 0.019, 0.023];
  const PHONE_SLATE: [number, number, number] = [0.022, 0.024, 0.03];
  const USB_SILVER: [number, number, number] = [0.24, 0.26, 0.30];
  const USB_ORANGE: [number, number, number] = [0.46, 0.09, 0.012];
  const WRISTBAND_COL: [number, number, number] = [0.48, 0.04, 0.14];

  // Closed over-ear DJ Headphones resting flat & naturally on the right desk (x = 0.46, z = -0.24)
  {
    const hpMat = new THREE.Matrix4()
      .makeTranslation(0.46, topY + 0.026, -0.25)
      .multiply(new THREE.Matrix4().makeRotationY(-0.55))
      .multiply(new THREE.Matrix4().makeRotationX(Math.PI * 0.5)); // lying flat on desk!

    // Arched padded headband
    const band = new THREE.TorusGeometry(0.082, 0.012, 10, 28, Math.PI * 1.12);
    band.rotateZ(-Math.PI * 0.06);
    band.applyMatrix4(hpMat);
    propParts.push(colorize(prep(band), ...LEATHER));

    // Left & right closed earcups + plush pads
    for (const sx of [-1, 1]) {
      const cup = new THREE.CylinderGeometry(0.042, 0.038, 0.026, 22);
      cup.rotateZ(Math.PI / 2);
      cup.translate(sx * 0.078, -0.015, 0);
      cup.applyMatrix4(hpMat);
      propParts.push(colorize(prep(cup), 0.032, 0.035, 0.042));

      const cushion = new THREE.TorusGeometry(0.035, 0.011, 10, 22);
      cushion.rotateY(Math.PI / 2);
      cushion.translate(sx * 0.064, -0.015, 0);
      cushion.applyMatrix4(hpMat);
      propParts.push(colorize(prep(cushion), ...LEATHER));
    }
  }

  // Smartphone resting face-up clearly visible in POV (x = -0.34, z = -0.17)
  const phoneX = -0.34;
  const phoneZ = -0.175;
  const phoneRotY = 0.22;
  {
    const body = new THREE.BoxGeometry(0.072, 0.008, 0.148);
    body.rotateY(phoneRotY);
    body.translate(phoneX, topY + 0.004, phoneZ);
    propParts.push(colorize(prep(body), ...PHONE_SLATE));
  }

  // Two detailed USB export flash drives (metallic body + stepped collar + lanyard loop)
  for (const [ux, uz, rot, col] of [
    [-0.295, -0.29, 0.48, USB_SILVER],
    [-0.285, -0.24, -0.38, USB_ORANGE],
  ] as const) {
    const casing = new THREE.BoxGeometry(0.014, 0.0055, 0.036);
    casing.rotateY(rot);
    casing.translate(ux, topY + 0.003, uz);
    propParts.push(colorize(prep(casing), ...col));

    const collar = new THREE.BoxGeometry(0.012, 0.0048, 0.006);
    collar.translate(0, 0, -0.020);
    collar.rotateY(rot);
    collar.translate(ux, topY + 0.003, uz);
    propParts.push(colorize(prep(collar), 0.025, 0.027, 0.032));

    const plug = new THREE.BoxGeometry(0.0105, 0.0036, 0.012);
    plug.translate(0, 0, -0.028);
    plug.rotateY(rot);
    plug.translate(ux, topY + 0.003, uz);
    propParts.push(colorize(prep(plug), 0.36, 0.38, 0.42));

    const loop = new THREE.TorusGeometry(0.005, 0.0012, 6, 12);
    loop.rotateX(Math.PI / 2);
    loop.translate(0, 0, 0.021);
    loop.rotateY(rot);
    loop.translate(ux, topY + 0.003, uz);
    propParts.push(colorize(prep(loop), 0.36, 0.38, 0.42));
  }

  // Woven club artist fabric wristband (solid closed flat ribbon loop + dark cinch clasp)
  {
    const wb = new THREE.TorusGeometry(0.029, 0.0026, 8, 28);
    wb.rotateX(Math.PI / 2);
    wb.scale(1.22, 2.5, 0.78);
    wb.rotateY(0.45);
    wb.translate(0.32, topY + 0.0068, -0.265);
    propParts.push(colorize(prep(wb), ...WRISTBAND_COL));

    const clasp = new THREE.BoxGeometry(0.009, 0.013, 0.009);
    clasp.rotateY(0.45);
    clasp.translate(0.32 - 0.028, topY + 0.0068, -0.265 + 0.012);
    propParts.push(colorize(prep(clasp), 0.02, 0.022, 0.026));
  }

  // Coaster under drink glass (x = 0.62, z = -0.32)
  const drinkX = 0.62;
  const drinkZ = -0.32;
  {
    const coaster = new THREE.CylinderGeometry(0.048, 0.049, 0.004, 24);
    coaster.translate(drinkX, topY + 0.002, drinkZ);
    propParts.push(colorize(prep(coaster), 0.02, 0.021, 0.025));
  }

  const propGeo = mergeGeometries(propParts, false);
  for (const p of propParts) p.dispose();
  const propMat = patchBoothMaterial(
    ctx.lighting,
    new THREE.MeshStandardMaterial({
      vertexColors: true,
      roughness: 0.48,
      metalness: 0.16,
      envMapIntensity: 0.85,
    }),
    localUniforms,
    { haze: true, gain: 1.05 },
  );
  trembleGroup.add(new THREE.Mesh(propGeo, propMat));

  // 4b. Phone Dim Lockscreen Plane (1 draw call)
  const phoneScrGeo = new THREE.PlaneGeometry(0.068, 0.142);
  phoneScrGeo.rotateX(-Math.PI / 2);
  phoneScrGeo.rotateY(phoneRotY);
  phoneScrGeo.translate(phoneX, topY + 0.0085, phoneZ);
  const phoneScrMat = patchBoothMaterial(
    ctx.lighting,
    new THREE.MeshStandardMaterial({
      color: 0x050608,
      emissive: new THREE.Color(1, 1, 1),
      emissiveMap: phoneTex,
      emissiveIntensity: 0.42,
      roughness: 0.08,
      metalness: 0.05,
    }),
    localUniforms,
    { haze: true, gain: 0.5 },
  );
  trembleGroup.add(new THREE.Mesh(phoneScrGeo, phoneScrMat));

  // 4c. Rocks Glass Drink with Rich Glossy Amber Spirits, Faceted Ice Cubes & Lime Wedge
  const drinkInnerParts: THREE.BufferGeometry[] = [];
  {
    // Deep rich amber whisky liquid (opaque glossy linear RGB so club blue doesn't wash it milky!)
    const liq = new THREE.CylinderGeometry(0.034, 0.03, 0.048, 20);
    liq.translate(drinkX, topY + 0.036, drinkZ);
    drinkInnerParts.push(colorize(prep(liq), 0.16, 0.036, 0.004));

    // Three faceted translucent-looking crystal ice cubes floating near surface
    const iceOffsets: Array<[number, number, number, number]> = [
      [-0.01, 0.056, -0.007, 0.4],
      [0.011, 0.059, 0.006, 1.15],
      [-0.002, 0.049, 0.013, 2.2],
    ];
    for (const [ix, iy, iz, rot] of iceOffsets) {
      const cube = new THREE.BoxGeometry(0.019, 0.017, 0.019);
      cube.rotateX(rot * 0.4);
      cube.rotateY(rot);
      cube.translate(drinkX + ix, topY + iy, drinkZ + iz);
      drinkInnerParts.push(colorize(prep(cube), 0.48, 0.56, 0.64));
    }
    // Deep natural green lime wedge perched on ice
    const lime = new THREE.CylinderGeometry(0.017, 0.017, 0.0055, 12, 1, false, 0, Math.PI);
    lime.rotateZ(0.55);
    lime.translate(drinkX + 0.015, topY + 0.065, drinkZ - 0.009);
    drinkInnerParts.push(colorize(prep(lime), 0.04, 0.22, 0.015));
  }
  const drinkInnerGeo = mergeGeometries(drinkInnerParts, false);
  for (const p of drinkInnerParts) p.dispose();
  const drinkInnerMat = patchBoothMaterial(
    ctx.lighting,
    new THREE.MeshStandardMaterial({
      vertexColors: true,
      roughness: 0.08,
      metalness: 0.04,
      envMapIntensity: 1.5,
    }),
    localUniforms,
    { haze: true, gain: 0.72 },
  );
  trembleGroup.add(new THREE.Mesh(drinkInnerGeo, drinkInnerMat));

  // Outer heavy-bottomed clear rocks glass tumbler
  const glassParts: THREE.BufferGeometry[] = [];
  {
    const wall = new THREE.CylinderGeometry(0.039, 0.034, 0.088, 24, 1, true);
    wall.translate(drinkX, topY + 0.05, drinkZ);
    glassParts.push(prep(wall));
    const heavyBase = new THREE.CylinderGeometry(0.034, 0.034, 0.012, 24);
    heavyBase.translate(drinkX, topY + 0.01, drinkZ);
    glassParts.push(prep(heavyBase));
    const rim = new THREE.TorusGeometry(0.039, 0.0018, 8, 28);
    rim.rotateX(Math.PI / 2);
    rim.translate(drinkX, topY + 0.094, drinkZ);
    glassParts.push(prep(rim));
  }
  const glassGeo = mergeGeometries(glassParts, false);
  for (const p of glassParts) p.dispose();
  const glassMat = patchBoothMaterial(
    ctx.lighting,
    new THREE.MeshStandardMaterial({
      color: 0xffffff,
      roughness: 0.03,
      metalness: 0.12,
      transparent: true,
      opacity: 0.14,
      depthWrite: false,
      side: THREE.DoubleSide,
      envMapIntensity: 2.2,
    }),
    localUniforms,
    { haze: true, gain: 0.45 },
  );
  trembleGroup.add(new THREE.Mesh(glassGeo, glassMat));

  // 4d. Gaffer Tape Strip with Handwritten Set Cues (fully framed inside POV & look-down!)
  const gafferGeo = new THREE.PlaneGeometry(0.135, 0.040);
  gafferGeo.rotateX(-Math.PI / 2);
  gafferGeo.rotateY(0.12);
  gafferGeo.translate(0.325, topY + 0.0014, -0.195);
  const gafferMat = patchBoothMaterial(
    ctx.lighting,
    new THREE.MeshStandardMaterial({
      map: gafferTex,
      roughness: 0.86,
      metalness: 0.02,
    }),
    localUniforms,
    { haze: true, gain: 1.05 },
  );
  group.add(new THREE.Mesh(gafferGeo, gafferMat));

  // ── 5. Booth Accent LEDs (DJ-side palette bar + lamp tungsten bulb + speaker/distro LEDs, 1 instanced draw call) ──
  const accentGeo = new THREE.BoxGeometry(1, 1, 1);
  const accentMat = new THREE.MeshBasicMaterial({ color: 0xffffff, toneMapped: false });
  // 0: DJ-side recessed front LED strip
  // 1: Rear top LED accent line
  // 2: Gooseneck tungsten bulb glow
  // 3,4: Monitor speaker power LEDs (L, R)
  // 5,6: Power distro status LEDs
  const accentInst = new THREE.InstancedMesh(accentGeo, accentMat, 7);
  accentInst.frustumCulled = false;
  const dummy = new THREE.Object3D();
  const tmpCol = new THREE.Color();

  // 0: Front recessed LED line on DJ side (below front steel lip)
  dummy.position.set(0, topY - 0.012, deskZ + deskD * 0.5 + 0.015);
  dummy.rotation.set(0, 0, 0);
  dummy.scale.set(deskW - 0.08, 0.006, 0.006);
  dummy.updateMatrix();
  accentInst.setMatrixAt(0, dummy.matrix);

  // 1: Subtle top-rear lip accent LED facing DJ
  dummy.position.set(0, topY + 0.022, deskZ - deskD * 0.5 + 0.029);
  dummy.scale.set(deskW - 0.16, 0.005, 0.005);
  dummy.updateMatrix();
  accentInst.setMatrixAt(1, dummy.matrix);

  // 2: Gooseneck warm tungsten bulb inside hood
  dummy.position.copy(localUniforms.uBoothLampPos.value);
  dummy.scale.set(0.018, 0.012, 0.018);
  dummy.updateMatrix();
  accentInst.setMatrixAt(2, dummy.matrix);
  accentInst.setColorAt(2, tmpCol.setRGB(12.0, 5.8, 1.8)); // glowing warm tungsten

  // 3, 4: Monitor speaker power LEDs
  for (let i = 0; i < 2; i++) {
    const p = new THREE.Vector3(0.088, 0.305, 0.136).applyMatrix4(monTransforms[i]);
    dummy.position.copy(p);
    dummy.rotation.set(0, monPositions[i].rotY, 0);
    dummy.scale.set(0.006, 0.006, 0.004);
    dummy.updateMatrix();
    accentInst.setMatrixAt(3 + i, dummy.matrix);
    accentInst.setColorAt(3 + i, tmpCol.setRGB(0.4, 2.2, 4.2));
  }

  // 5, 6: Power distro status LEDs (green power + amber load)
  dummy.position.set(0.652, topY + 0.032, -0.47);
  dummy.rotation.set(0, 0, 0);
  dummy.scale.set(0.007, 0.007, 0.004);
  dummy.updateMatrix();
  accentInst.setMatrixAt(5, dummy.matrix);
  accentInst.setColorAt(5, tmpCol.setRGB(0.4, 3.2, 0.8));

  dummy.position.set(0.84, topY + 0.032, -0.47);
  dummy.updateMatrix();
  accentInst.setMatrixAt(6, dummy.matrix);
  accentInst.setColorAt(6, tmpCol.setRGB(3.2, 1.4, 0.2));

  accentInst.instanceMatrix.needsUpdate = true;
  if (accentInst.instanceColor) accentInst.instanceColor.needsUpdate = true;
  group.add(accentInst);

  // ── 6. Gooseneck Lamp Soft Volumetric Warm Cone (LAYER_SOFT, 1 draw call) ──
  const lampConeUniforms = {
    ...ctx.depth,
    uColor: { value: new THREE.Color(1.0, 0.54, 0.22) },
  };
  const coneLen = 0.28;
  const lampConeGeo = new THREE.ConeGeometry(0.145, coneLen, 24, 1, true);
  // Cone tip at origin, opening toward -Y
  lampConeGeo.translate(0, -coneLen * 0.5, 0);
  const lampConeMat = new THREE.ShaderMaterial({
    vertexShader: LAMP_CONE_VERT,
    fragmentShader: LAMP_CONE_FRAG,
    uniforms: lampConeUniforms,
    transparent: true,
    depthTest: false,
    depthWrite: false,
    side: THREE.DoubleSide,
    blending: THREE.CustomBlending,
    blendEquation: THREE.AddEquation,
    blendSrc: THREE.OneFactor,
    blendDst: THREE.OneMinusSrcAlphaFactor,
  });
  const lampConeMesh = new THREE.Mesh(lampConeGeo, lampConeMat);
  lampConeMesh.position.copy(localUniforms.uBoothLampPos.value);
  lampConeMesh.quaternion.setFromUnitVectors(new THREE.Vector3(0, -1, 0), localUniforms.uBoothLampDir.value);
  lampConeMesh.layers.set(LAYER_SOFT);
  group.add(lampConeMesh);

  // ── 7. Crowd-Facing Front Booth Beat-Reactive LED Pattern (1 draw call) ──
  const frontLedUniforms = {
    uBeat: { value: 0 },
    uBeatPhase: { value: 0 },
    uKick: { value: 0 },
    uBass: { value: 0 },
    uEnergy: { value: 0.5 },
    uBuildup: { value: 0 },
    uDrop: { value: 0 },
    uBlackout: { value: 0 },
    uReduceFlash: { value: 0 },
    uColA: { value: new THREE.Color(1, 0.2, 0.4) },
    uColB: { value: new THREE.Color(0.2, 0.6, 1) },
    uColC: { value: new THREE.Color(1, 0.9, 0.5) },
  };
  const frontLedGeo = new THREE.PlaneGeometry(1.74, 0.20);
  // Faces -Z toward the crowd camera!
  frontLedGeo.rotateY(Math.PI);
  frontLedGeo.translate(0, topY - 0.24, deskZ - deskD * 0.5 + 0.006);
  const frontLedMat = new THREE.ShaderMaterial({
    vertexShader: FRONT_LED_VERT,
    fragmentShader: FRONT_LED_FRAG,
    uniforms: frontLedUniforms,
    toneMapped: false,
  });
  group.add(new THREE.Mesh(frontLedGeo, frontLedMat));

  // Reusable temporaries for per-frame updates
  const wooferOffsetMat = new THREE.Matrix4();
  const wooferFinalMat = new THREE.Matrix4();

  const update = (show: ShowState, stageCtx: StageContext, uniforms: BoothLocalLightUniforms): void => {
    const p = show.palette;
    const on = 1 - show.blackout;

    // 1. Update booth monitor bass woofer excursion (pumps physically on kick & bass!)
    const exc = 0.0055 * (show.bass * 0.65 + show.kick * 0.85) * Math.sin(show.time * 48.0 * Math.PI * 0.25 + show.beatPhase * Math.PI * 2);
    const kickPush = 0.0045 * show.kick + 0.0022 * show.bass + exc * 0.35;
    for (let i = 0; i < 2; i++) {
      wooferOffsetMat.makeTranslation(0, 0.132, 0.138 + kickPush);
      wooferFinalMat.multiplyMatrices(monTransforms[i], wooferOffsetMat);
      wooferInst.setMatrixAt(i, wooferFinalMat);
    }
    wooferInst.instanceMatrix.needsUpdate = true;

    // 2. DJ-side LED accent strips in current palette colour
    const stripBoost = (0.9 + 1.6 * show.kick + 0.9 * show.dropEnergy) * (0.25 + 0.75 * on);
    tmpCol.setRGB(p.a.r * stripBoost * 2.2, p.a.g * stripBoost * 2.2, p.a.b * stripBoost * 2.2);
    accentInst.setColorAt(0, tmpCol);
    tmpCol.setRGB(p.b.r * stripBoost * 1.4, p.b.g * stripBoost * 1.4, p.b.b * stripBoost * 1.4);
    accentInst.setColorAt(1, tmpCol);
    if (accentInst.instanceColor) accentInst.instanceColor.needsUpdate = true;

    uniforms.uBoothEdgeCol.value.setRGB(p.a.r * 0.14 * stripBoost, p.a.g * 0.14 * stripBoost, p.a.b * 0.14 * stripBoost);

    // 3. Crowd-facing front booth LED pattern
    frontLedUniforms.uBeat.value = show.beat;
    frontLedUniforms.uBeatPhase.value = show.beatPhase;
    frontLedUniforms.uKick.value = show.kick;
    frontLedUniforms.uBass.value = show.bass;
    frontLedUniforms.uEnergy.value = show.energy;
    frontLedUniforms.uBuildup.value = show.buildup;
    frontLedUniforms.uDrop.value = show.dropEnergy;
    frontLedUniforms.uBlackout.value = show.blackout;
    frontLedUniforms.uReduceFlash.value = stageCtx.quality.reduceFlashing ? 1.0 : 0.0;
    frontLedUniforms.uColA.value.copy(p.a);
    frontLedUniforms.uColB.value.copy(p.b);
    frontLedUniforms.uColC.value.copy(p.c);

    // 4. Subtle bass tremble on small loose props ONLY when heavy drop bass hits
    const rattle = show.dropEnergy * (0.35 * show.bass + 0.65 * show.kick) * 0.00085;
    if (rattle > 0.00005) {
      trembleGroup.position.set(
        Math.sin(show.time * 97.3) * rattle,
        Math.abs(Math.sin(show.time * 131.7)) * rattle * 0.7,
        Math.cos(show.time * 83.9) * rattle,
      );
    } else {
      trembleGroup.position.set(0, 0, 0);
    }
  };

  return {
    group,
    update,
    dispose() {
      deskTex.albedo.dispose();
      deskTex.roughness.dispose();
      deskTex.bump.dispose();
      gafferTex.dispose();
      phoneTex.dispose();
      deskGeo.dispose();
      deskMat.dispose();
      steelGeo.dispose();
      steelMat.dispose();
      monCabGeo.dispose();
      monCabMat.dispose();
      wooferGeo.dispose();
      wooferMat.dispose();
      propGeo.dispose();
      propMat.dispose();
      phoneScrGeo.dispose();
      phoneScrMat.dispose();
      drinkInnerGeo.dispose();
      drinkInnerMat.dispose();
      glassGeo.dispose();
      glassMat.dispose();
      gafferGeo.dispose();
      gafferMat.dispose();
      accentGeo.dispose();
      accentMat.dispose();
      lampConeGeo.dispose();
      lampConeMat.dispose();
      frontLedGeo.dispose();
      frontLedMat.dispose();
    },
  };
}
