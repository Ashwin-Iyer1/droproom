/**
 * DJ Booth Laptop on a low articulated stand (to the DJ's left, below crowd front-row sightlines).
 *
 * Displays ctx.media.laptop (live HTMLVideoElement capture of rekordbox, handling dynamic appearance,
 * resolution/aspect changes, or disappearance every frame). When null, renders an original two-deck
 * DJ software view on a canvas at ~15 fps using ShowState (scrolling waveforms, titles, BPM, time,
 * keys, beat counter, EQ/filter indicators).
 *
 * Draw calls: 3 (stand+unibody, backlit keyboard, live glossy screen).
 */
import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import type { DeckState, ShowState, StageContext } from '../core/types';
import { VENUE } from '../core/venue';
import { patchBoothMaterial, type BoothLocalLightUniforms } from './lighting-ext';

export interface LaptopInstance {
  group: THREE.Group;
  update(show: ShowState, ctx: StageContext, localUniforms: BoothLocalLightUniforms): void;
  dispose(): void;
}

function prep(g: THREE.BufferGeometry): THREE.BufferGeometry {
  const out = g.index ? g.toNonIndexed() : g.clone();
  if (!out.getAttribute('normal')) out.computeVertexNormals();
  if (!out.getAttribute('uv')) {
    const c = out.getAttribute('position').count;
    out.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(c * 2), 2));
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

/** Creates a crisp backlit laptop keyboard texture once at init. */
function createKeyboardTexture(): { map: THREE.CanvasTexture; emissive: THREE.CanvasTexture } {
  const W = 512;
  const H = 256;
  const alb = document.createElement('canvas');
  alb.width = W;
  alb.height = H;
  const ac = alb.getContext('2d')!;

  const emi = document.createElement('canvas');
  emi.width = W;
  emi.height = H;
  const ec = emi.getContext('2d')!;

  ac.fillStyle = '#121418';
  ac.fillRect(0, 0, W, H);
  ec.fillStyle = '#000000';
  ec.fillRect(0, 0, W, H);

  // Subtle recessed keyboard well
  ac.fillStyle = '#0a0b0e';
  ac.fillRect(28, 18, W - 56, 134);

  const rows = [14, 14, 13, 12, 8];
  const rowH = 22;
  for (let r = 0; r < rows.length; r++) {
    const cols = rows[r];
    const y = 24 + r * (rowH + 3);
    const totalW = W - 68;
    const kw = (totalW - (cols - 1) * 3) / cols;
    for (let c = 0; c < cols; c++) {
      let x = 34 + c * (kw + 3);
      let w = kw;
      if (r === 4 && c === 3) {
        w = kw * 2.4;
      } else if (r === 4 && c > 3) {
        x += kw * 1.4;
      }
      if (x + w > W - 32) continue;
      // Keycap
      ac.fillStyle = '#1b1d22';
      ac.fillRect(x, y, w, rowH);
      // Soft backlit key rim + tiny legend glow
      ec.strokeStyle = 'rgba(180,210,255,0.65)';
      ec.lineWidth = 1.4;
      ec.strokeRect(x + 0.5, y + 0.5, w - 1, rowH - 1);
      ec.fillStyle = 'rgba(210,230,255,0.45)';
      ec.fillRect(x + w * 0.35, y + rowH * 0.42, w * 0.3, 2.5);
    }
  }

  // Trackpad outline
  ac.strokeStyle = '#262930';
  ac.lineWidth = 2;
  ac.strokeRect(W * 0.34, 166, W * 0.32, 76);

  const map = new THREE.CanvasTexture(alb);
  map.colorSpace = THREE.SRGBColorSpace;
  const emissive = new THREE.CanvasTexture(emi);
  emissive.colorSpace = THREE.SRGBColorSpace;
  return { map, emissive };
}

function fmtTime(sec: number): string {
  const s = Math.max(0, sec);
  const m = Math.floor(s / 60);
  const r = s - m * 60;
  const whole = Math.floor(r);
  const tenth = Math.floor((r - whole) * 10);
  return `${String(m).padStart(2, '0')}:${String(whole).padStart(2, '0')}.${tenth}`;
}

/** Deterministic pseudo-waveform energy function from beat index and deck seed. */
function waveSample(beatPos: number, seed: number): { low: number; mid: number; high: number } {
  const bi = Math.floor(beatPos);
  const frac = beatPos - bi;
  const phrase = ((bi % 32) + 32) % 32;
  const kick = Math.exp(-frac * 6.5) * (phrase < 24 ? 0.95 : 0.45);
  const h1 = Math.abs(Math.sin(beatPos * 3.1 + seed * 1.7) * Math.cos(beatPos * 1.37 + seed));
  const h2 = Math.abs(Math.sin(beatPos * 9.4 + seed * 2.9));
  const low = Math.min(1, kick * 0.85 + 0.22 * h1);
  const mid = Math.min(1, 0.25 + 0.55 * h1 + 0.2 * Math.sin(beatPos * 0.5 + seed));
  const high = Math.min(1, 0.15 + 0.65 * h2 * (0.4 + 0.6 * Math.exp(-(((frac + 0.5) % 1) * 5))));
  return { low, mid, high };
}

/** Draws our original two-deck DJ software UI onto the fallback screen canvas. */
function drawSoftwareUI(ctx: CanvasRenderingContext2D, W: number, H: number, show: ShowState): void {
  // Draw in crisp 1024x640 logical space scaled cleanly onto the fast 512x320 backing canvas
  ctx.save();
  ctx.scale(W / 1024, H / 640);
  const LW = 1024;
  const LH = 640;
  // Deep OLED dark slate background
  ctx.fillStyle = '#090b10';
  ctx.fillRect(0, 0, LW, LH);

  // Top header bar
  ctx.fillStyle = '#11151e';
  ctx.fillRect(0, 0, LW, 44);
  ctx.fillStyle = '#1e2636';
  ctx.fillRect(0, 43, LW, 1);

  // Original software title mark
  ctx.fillStyle = '#e4ebf8';
  ctx.font = '700 18px "Segoe UI", Arial, sans-serif';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.fillText('DROPROOM DECKS', 18, 22);

  // Section badge
  const sec = show.section.toUpperCase();
  const secCol =
    show.section === 'drop'
      ? '#ff3b5c'
      : show.section === 'buildup'
        ? '#ffaa22'
        : show.section === 'breakdown'
          ? '#4ea4ff'
          : '#32d48c';
  ctx.fillStyle = secCol;
  ctx.fillRect(212, 10, 108, 24);
  ctx.fillStyle = '#07090d';
  ctx.font = '700 13px "Segoe UI", Arial, sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText(sec, 266, 22);

  // Master BPM & 4-beat counter pills
  ctx.fillStyle = '#f2f6ff';
  ctx.font = '700 20px "Consolas", "Segoe UI", monospace';
  ctx.textAlign = 'center';
  ctx.fillText(`${show.bpm > 0 ? show.bpm.toFixed(1) : '---.-'} BPM`, LW * 0.5, 22);

  const curBeat = ((Math.floor(show.beat) % 4) + 4) % 4;
  for (let b = 0; b < 4; b++) {
    const active = b === curBeat;
    ctx.fillStyle = active ? (b === 0 ? '#ff4655' : '#35b8ff') : '#1c2330';
    ctx.fillRect(LW * 0.62 + b * 24, 13, 18, 18);
  }

  // Master stereo bar right side
  const ml = Math.min(1, show.level * 1.15);
  for (let ch = 0; ch < 2; ch++) {
    const y = 13 + ch * 11;
    ctx.fillStyle = '#181e2a';
    ctx.fillRect(LW - 185, y, 165, 7);
    const fillW = Math.round(ml * 165 * (ch === 0 ? 1 : 0.94));
    ctx.fillStyle = ml > 0.85 ? '#ff3548' : ml > 0.65 ? '#f5b82e' : '#22d878';
    ctx.fillRect(LW - 185, y, fillW, 7);
  }

  // ── Dual Scrolling Color Waveforms (center-top strip: y = 52 .. 288) ──
  const waveTop = 52;
  const waveH = 112;
  const waveGap = 12;

  for (let dIdx = 0; dIdx < 2; dIdx++) {
    const deck: DeckState = show.decks[dIdx];
    const wy = waveTop + dIdx * (waveH + waveGap);
    const midY = wy + waveH * 0.5;

    ctx.fillStyle = '#0d1018';
    ctx.fillRect(14, wy, LW - 28, waveH);
    ctx.strokeStyle = dIdx === 0 ? '#24405c' : '#52284e';
    ctx.lineWidth = 1.5;
    ctx.strokeRect(14, wy, LW - 28, waveH);

    // Scrolling waveform bars (~14 beats visible across screen, 96 crisp columns)
    const bps = (deck.bpm || 128) / 60;
    const centerBeat = deck.positionSec * bps;
    const beatsVisible = 14;
    const cols = 96;
    const xStart = 18;
    const usableW = LW - 36;
    const colW = usableW / cols;
    const barW = Math.max(2, colW - 1.5);
    const energyBoost = 0.72 + 0.35 * (dIdx === 0 ? show.bass : show.mid);

    // Batch by color (3 fillStyle changes instead of 288!)
    ctx.fillStyle = dIdx === 0 ? '#1b6cff' : '#b832e6';
    for (let i = 0; i < cols; i++) {
      const smp = waveSample(centerBeat + (i / cols - 0.5) * beatsVisible, dIdx === 0 ? 1.1 : 4.7);
      const amp = smp.low * (waveH * 0.44) * energyBoost;
      ctx.fillRect(xStart + i * colW, midY - amp, barW, amp * 2);
    }
    ctx.fillStyle = dIdx === 0 ? '#32d8ff' : '#ff6b4a';
    for (let i = 0; i < cols; i++) {
      const smp = waveSample(centerBeat + (i / cols - 0.5) * beatsVisible, dIdx === 0 ? 1.1 : 4.7);
      const amp = smp.mid * (waveH * 0.34) * energyBoost;
      ctx.fillRect(xStart + i * colW, midY - amp, barW, amp * 2);
    }
    ctx.fillStyle = '#e8f4ff';
    for (let i = 0; i < cols; i++) {
      const smp = waveSample(centerBeat + (i / cols - 0.5) * beatsVisible, dIdx === 0 ? 1.1 : 4.7);
      const amp = smp.high * (waveH * 0.22);
      ctx.fillRect(xStart + i * colW, midY - amp, barW, amp * 2);
    }

    // Vertical beat grid lines & red downbeat ticks
    const firstBeat = Math.floor(centerBeat - beatsVisible * 0.5);
    const lastBeat = Math.ceil(centerBeat + beatsVisible * 0.5);
    for (let b = firstBeat; b <= lastBeat; b++) {
      const x = xStart + ((b - centerBeat) / beatsVisible + 0.5) * usableW;
      if (x < xStart || x > xStart + usableW) continue;
      const isDown = ((b % 4) + 4) % 4 === 0;
      ctx.fillStyle = isDown ? 'rgba(255,70,90,0.9)' : 'rgba(220,235,255,0.28)';
      ctx.fillRect(x, wy, isDown ? 2 : 1, waveH);
    }

    // Deck badge left corner
    ctx.fillStyle = dIdx === 0 ? '#22a6ff' : '#e848b8';
    ctx.fillRect(14, wy, 26, 24);
    ctx.fillStyle = '#06080d';
    ctx.font = '800 15px "Segoe UI", Arial, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText(String(dIdx + 1), 27, wy + 12);
  }

  // Crisp bright center playhead across both waveforms
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(LW * 0.5 - 1.5, waveTop - 3, 3, waveH * 2 + waveGap + 6);

  // ── Lower Deck 1 & Deck 2 Info Panels (y = 300 .. 624) ──
  const panelY = 300;
  const panelH = LH - panelY - 14;
  const panelW = (LW - 42) * 0.5;

  for (let dIdx = 0; dIdx < 2; dIdx++) {
    const deck = show.decks[dIdx];
    const px = 14 + dIdx * (panelW + 14);
    const accent = dIdx === 0 ? '#2ea8ff' : '#ec54c8';

    ctx.fillStyle = '#10141d';
    ctx.fillRect(px, panelY, panelW, panelH);
    ctx.strokeStyle = deck.audible > 0.15 ? accent : '#222a3a';
    ctx.lineWidth = deck.audible > 0.15 ? 2 : 1;
    ctx.strokeRect(px, panelY, panelW, panelH);

    // Track title & artist
    ctx.fillStyle = '#f2f6ff';
    ctx.font = '700 22px "Segoe UI", Arial, sans-serif';
    ctx.textAlign = 'left';
    ctx.fillText(deck.loaded ? deck.title || 'Untitled Track' : 'NO TRACK LOADED', px + 16, panelY + 26);

    ctx.fillStyle = '#8b96ad';
    ctx.font = '500 15px "Segoe UI", Arial, sans-serif';
    ctx.fillText(deck.loaded ? deck.artist || 'Unknown Artist' : '---', px + 16, panelY + 50);

    // Key badge
    ctx.fillStyle = '#1b2436';
    ctx.fillRect(px + panelW - 72, panelY + 14, 56, 32);
    ctx.strokeStyle = accent;
    ctx.lineWidth = 1.5;
    ctx.strokeRect(px + panelW - 72, panelY + 14, 56, 32);
    ctx.fillStyle = '#f0f5ff';
    ctx.font = '700 17px "Consolas", monospace';
    ctx.textAlign = 'center';
    ctx.fillText(deck.key || '--', px + panelW - 44, panelY + 30);

    // BPM + Elapsed / Remaining readouts
    ctx.textAlign = 'left';
    ctx.fillStyle = accent;
    ctx.font = '700 26px "Consolas", monospace';
    ctx.fillText(deck.bpm > 0 ? deck.bpm.toFixed(1) : '000.0', px + 16, panelY + 88);
    ctx.fillStyle = '#6c7890';
    ctx.font = '600 12px "Segoe UI", sans-serif';
    ctx.fillText('BPM', px + 104, panelY + 91);

    const rem = Math.max(0, (deck.durationSec || 360) - deck.positionSec);
    ctx.textAlign = 'right';
    ctx.fillStyle = '#dce4f4';
    ctx.font = '600 18px "Consolas", monospace';
    ctx.fillText(`-${fmtTime(rem)}`, px + panelW - 16, panelY + 80);
    ctx.fillStyle = '#7c879e';
    ctx.font = '500 14px "Consolas", monospace';
    ctx.fillText(fmtTime(deck.positionSec), px + panelW - 16, panelY + 102);

    // Status pills (PLAY, SYNC, LOOP, ON AIR)
    const pills: Array<[string, boolean, string]> = [
      ['PLAY', deck.playing, '#22d67c'],
      ['SYNC', deck.synced, '#ff9f2e'],
      ['LOOP', deck.looping, '#34c0ff'],
      ['ON AIR', deck.audible > 0.1, '#ff3d5a'],
    ];
    for (let i = 0; i < pills.length; i++) {
      const [lbl, on, col] = pills[i];
      const bx = px + 16 + i * 74;
      ctx.fillStyle = on ? col : '#19202e';
      ctx.fillRect(bx, panelY + 118, 66, 22);
      ctx.fillStyle = on ? '#07090e' : '#586278';
      ctx.font = '700 11px "Segoe UI", sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText(lbl, bx + 33, panelY + 129);
    }

    // Mini overview track progress bar
    const barY = panelY + 156;
    const barW = panelW - 32;
    ctx.fillStyle = '#151b27';
    ctx.fillRect(px + 16, barY, barW, 24);
    const prog = deck.durationSec > 0 ? Math.min(1, Math.max(0, deck.positionSec / deck.durationSec)) : 0;
    ctx.fillStyle = dIdx === 0 ? 'rgba(46,168,255,0.45)' : 'rgba(236,84,200,0.45)';
    ctx.fillRect(px + 16, barY, barW * prog, 24);
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(px + 16 + barW * prog - 1, barY - 2, 2, 28);

    // EQ / Filter mini bars (HI, MID, LOW, CFX, VOL)
    const eqVals: Array<[string, number]> = [
      ['HI', deck.hi * 0.5 + 0.5],
      ['MID', deck.mid * 0.5 + 0.5],
      ['LOW', deck.low * 0.5 + 0.5],
      ['CFX', deck.filter * 0.5 + 0.5],
      ['VOL', deck.fader],
    ];
    for (let i = 0; i < eqVals.length; i++) {
      const [lbl, val] = eqVals[i];
      const ex = px + 18 + i * 92;
      const ey = panelY + 196;
      ctx.fillStyle = '#75829a';
      ctx.font = '600 11px "Segoe UI", sans-serif';
      ctx.textAlign = 'left';
      ctx.fillText(lbl, ex, ey);
      ctx.fillStyle = '#1a2232';
      ctx.fillRect(ex, ey + 10, 78, 8);
      ctx.fillStyle = lbl === 'LOW' && deck.low < -0.5 ? '#ff3d5a' : accent;
      ctx.fillRect(ex, ey + 10, Math.max(2, Math.min(78, val * 78)), 8);
    }

    // 8 Hot Cue pad strip along bottom
    const padY = panelY + 232;
    const padGap = 6;
    const pw = (barW - padGap * 7) / 8;
    const padCols = ['#ff5522', '#ff9918', '#1ad860', '#20a0ff', '#ff2848', '#a838ff', '#ffd020', '#18e0d8'];
    for (let i = 0; i < 8; i++) {
      const b = deck.pads[i] ?? 0;
      const x = px + 16 + i * (pw + padGap);
      ctx.fillStyle = '#151b26';
      ctx.fillRect(x, padY, pw, 62);
      ctx.globalAlpha = 0.22 + 0.78 * b;
      ctx.fillStyle = padCols[i];
      ctx.fillRect(x + 2, padY + 2, pw - 4, 12);
      ctx.globalAlpha = 0.14 + 0.45 * b;
      ctx.fillRect(x + 2, padY + 16, pw - 4, 44);
      ctx.globalAlpha = 1.0;
      ctx.fillStyle = '#dce4f4';
      ctx.font = '700 12px "Consolas", monospace';
      ctx.textAlign = 'center';
      ctx.fillText(`CUE ${i + 1}`, x + pw * 0.5, padY + 42);
    }
  }
  ctx.restore();
}

export function createLaptop(
  ctx: StageContext,
  localUniforms: BoothLocalLightUniforms,
): LaptopInstance {
  const group = new THREE.Group();
  group.name = 'booth-laptop';

  // Positioned on a low stand to the DJ's left, angled cleanly toward DJ, staying BELOW crowd front rows!
  group.position.set(-0.53, VENUE.boothTopY, -0.265);
  group.rotation.y = 0.60; // ~34 deg inward toward DJ

  const bodyW = 0.292;
  const bodyD = 0.202;
  const bodyH = 0.012;
  const standH = 0.020;
  const standTilt = 0.16; // ~9 deg ergonomic low-profile tilt toward DJ
  const lidOpen = -0.36; // lid opened slightly flatter so top bezel clears crowd front rows completely!

  const screenW = 0.274;
  const screenH = 0.168; // ~16:10 aspect
  const lidH = 0.182;
  const lidThick = 0.006;

  // ── 1. Low Articulated Aluminum Stand + Laptop Unibody & Lid Shell (1 draw call) ──
  const chassisParts: THREE.BufferGeometry[] = [];
  const STAND_COL: [number, number, number] = [0.032, 0.034, 0.04];
  const ALU_DARK: [number, number, number] = [0.068, 0.072, 0.082];
  const BEZEL_BLK: [number, number, number] = [0.008, 0.009, 0.011];
  const RUBBER_PAD: [number, number, number] = [0.014, 0.015, 0.018];

  // Stand base plate (sits flush on desk y = 0)
  {
    const base = new THREE.BoxGeometry(0.24, 0.005, 0.19);
    base.translate(0, 0.0025, 0.0);
    chassisParts.push(colorize(prep(base), ...STAND_COL));

    // Two angled stand risers (left & right)
    for (const sx of [-0.088, 0.088]) {
      // short enough to end below the laptop, otherwise they poke through the keyboard
      const leg = new THREE.BoxGeometry(0.022, 0.022, 0.014);
      leg.rotateX(-0.32);
      leg.translate(sx, 0.012, -0.025);
      chassisParts.push(colorize(prep(leg), ...STAND_COL));
      // Support arm under laptop
      const arm = new THREE.BoxGeometry(0.024, 0.005, 0.19);
      arm.rotateX(standTilt);
      arm.translate(sx, standH, 0.0);
      chassisParts.push(colorize(prep(arm), ...STAND_COL));
      // Front retaining lip stop
      const lip = new THREE.BoxGeometry(0.024, 0.018, 0.005);
      lip.rotateX(standTilt);
      lip.translate(sx, standH - Math.sin(standTilt) * 0.092 + 0.008, 0.095);
      chassisParts.push(colorize(prep(lip), ...RUBBER_PAD));
    }
    // Rear crossbar
    const bar = new THREE.BoxGeometry(0.18, 0.012, 0.012);
    bar.translate(0, 0.014, -0.035);
    chassisParts.push(colorize(prep(bar), ...STAND_COL));
  }

  // Helper to place geometry in tilted laptop-base local space
  const baseMat4 = new THREE.Matrix4()
    .makeTranslation(0, standH + 0.004, 0)
    .multiply(new THREE.Matrix4().makeRotationX(standTilt));

  // Laptop lower unibody chassis
  {
    const lower = new THREE.BoxGeometry(bodyW, bodyH, bodyD);
    lower.translate(0, bodyH * 0.5, 0);
    lower.applyMatrix4(baseMat4);
    chassisParts.push(colorize(prep(lower), ...ALU_DARK));

    // Hinge cylinder at rear of laptop base
    const hinge = new THREE.CylinderGeometry(0.0055, 0.0055, bodyW * 0.72, 12);
    hinge.rotateZ(Math.PI / 2);
    hinge.translate(0, bodyH + 0.002, -bodyD * 0.5 + 0.006);
    hinge.applyMatrix4(baseMat4);
    chassisParts.push(colorize(prep(hinge), ...BEZEL_BLK));
  }

  // Compute lid transform matrix (hinged at rear edge of laptop base)
  const lidMat4 = baseMat4
    .clone()
    .multiply(new THREE.Matrix4().makeTranslation(0, bodyH + 0.002, -bodyD * 0.5 + 0.006))
    .multiply(new THREE.Matrix4().makeRotationX(lidOpen));

  // Laptop lid back shell + dark glass bezel backing
  {
    const lid = new THREE.BoxGeometry(bodyW, lidH, lidThick);
    lid.translate(0, lidH * 0.5, -lidThick * 0.5);
    lid.applyMatrix4(lidMat4);
    chassisParts.push(colorize(prep(lid), ...ALU_DARK));

    const bezel = new THREE.BoxGeometry(bodyW - 0.006, lidH - 0.006, 0.0015);
    bezel.translate(0, lidH * 0.5, 0.0005);
    bezel.applyMatrix4(lidMat4);
    chassisParts.push(colorize(prep(bezel), ...BEZEL_BLK));
  }

  const chassisGeo = mergeGeometries(chassisParts, false);
  for (const p of chassisParts) p.dispose();
  const chassisMat = patchBoothMaterial(
    ctx.lighting,
    new THREE.MeshStandardMaterial({
      vertexColors: true,
      roughness: 0.34,
      metalness: 0.74,
      envMapIntensity: 1.1,
    }),
    localUniforms,
    { haze: true, gain: 1.05 },
  );
  group.add(new THREE.Mesh(chassisGeo, chassisMat));

  // ── 2. Backlit Keyboard Deck (1 draw call) ──
  const kbTex = createKeyboardTexture();
  const kbGeo = new THREE.PlaneGeometry(bodyW - 0.022, bodyD - 0.024);
  kbGeo.rotateX(-Math.PI / 2);
  kbGeo.translate(0, bodyH + 0.0008, 0.004);
  kbGeo.applyMatrix4(baseMat4);
  const kbMat = patchBoothMaterial(
    ctx.lighting,
    new THREE.MeshStandardMaterial({
      map: kbTex.map,
      emissive: new THREE.Color(0.55, 0.72, 1.0),
      emissiveMap: kbTex.emissive,
      emissiveIntensity: 0.55,
      roughness: 0.55,
      metalness: 0.12,
    }),
    localUniforms,
    { haze: true, gain: 0.9 },
  );
  group.add(new THREE.Mesh(kbGeo, kbMat));

  // ── 3. Live Glossy Screen (ctx.media.laptop VideoTexture OR fallback 2-deck UI canvas, 1 draw call) ──
  // 512x320 without mipmap regeneration keeps 15 fps canvas uploads <0.15 ms even at 4K!
  const uiCanvas = document.createElement('canvas');
  uiCanvas.width = 512;
  uiCanvas.height = 320;
  const uiCtx = uiCanvas.getContext('2d')!;
  const uiTexture = new THREE.CanvasTexture(uiCanvas);
  uiTexture.colorSpace = THREE.SRGBColorSpace;
  uiTexture.generateMipmaps = false;
  uiTexture.minFilter = THREE.LinearFilter;
  uiTexture.magFilter = THREE.LinearFilter;

  let boundVideo: HTMLVideoElement | null = null;
  let videoTexture: THREE.VideoTexture | null = null;
  let usingVideo = false;
  let lastDrawTime = -999;
  let lastAspect = screenW / screenH;

  const screenMat = patchBoothMaterial(
    ctx.lighting,
    new THREE.MeshStandardMaterial({
      color: 0x050608,
      emissive: new THREE.Color(1, 1, 1),
      emissiveMap: uiTexture,
      emissiveIntensity: 1.45,
      roughness: 0.09,
      metalness: 0.05,
      envMapIntensity: 1.15,
    }),
    localUniforms,
    { haze: true, gain: 0.45 },
  );

  const screenGeo = new THREE.PlaneGeometry(screenW, screenH);
  const screenPivot = new THREE.Group();
  const screenCenterLocal = new THREE.Vector3(0, lidH * 0.52, 0.0022).applyMatrix4(lidMat4);
  const lidQuat = new THREE.Quaternion().setFromRotationMatrix(lidMat4);
  screenPivot.position.copy(screenCenterLocal);
  screenPivot.quaternion.copy(lidQuat);

  const screenMesh = new THREE.Mesh(screenGeo, screenMat);
  screenPivot.add(screenMesh);
  group.add(screenPivot);

  // Compute world-space laptop screen position & facing normal once for soft table glow uniform
  group.updateMatrixWorld(true);
  const screenWorldPos = new THREE.Vector3();
  const screenWorldDir = new THREE.Vector3(0, 0, 1);
  screenPivot.getWorldPosition(screenWorldPos);
  screenWorldDir.applyQuaternion(screenPivot.getWorldQuaternion(new THREE.Quaternion())).normalize();
  localUniforms.uBoothLaptopPos.value.copy(screenWorldPos);
  localUniforms.uBoothLaptopDir.value.copy(screenWorldDir);

  const panelAspect = screenW / screenH;

  const setScreenAspect = (aspect: number) => {
    if (Math.abs(aspect - lastAspect) < 0.002) return;
    lastAspect = aspect;
    if (aspect > panelAspect) {
      screenMesh.scale.set(1, panelAspect / aspect, 1);
    } else {
      screenMesh.scale.set(aspect / panelAspect, 1, 1);
    }
  };

  const update = (show: ShowState, stageCtx: StageContext, uniforms: BoothLocalLightUniforms): void => {
    const vid = stageCtx.media.laptop;
    const videoReady = vid !== null && vid.readyState >= 2 && vid.videoWidth > 0 && vid.videoHeight > 0;

    if (videoReady && vid) {
      if (boundVideo !== vid) {
        videoTexture?.dispose();
        videoTexture = new THREE.VideoTexture(vid);
        videoTexture.colorSpace = THREE.SRGBColorSpace;
        // the capture is several times larger than the laptop on screen: without mipmaps its small text turns into flicker
        videoTexture.generateMipmaps = true;
        videoTexture.minFilter = THREE.LinearMipmapLinearFilter;
        videoTexture.anisotropy = 8;
        videoTexture.magFilter = THREE.LinearFilter;
        // a window in which nothing moves sends no further frame, so the picture that is there already has to do
        videoTexture.needsUpdate = true;
        boundVideo = vid;
      }
      if (!usingVideo && videoTexture) {
        screenMat.emissiveMap = videoTexture;
        screenMat.needsUpdate = true;
        usingVideo = true;
      }
      setScreenAspect(vid.videoWidth / vid.videoHeight);
    } else {
      if (usingVideo) {
        screenMat.emissiveMap = uiTexture;
        screenMat.needsUpdate = true;
        usingVideo = false;
        setScreenAspect(panelAspect);
      }
      // Deterministic ~15 fps fallback redraw (redraws immediately on seeks backward too)
      if (show.time < lastDrawTime || show.time - lastDrawTime >= 1 / 15) {
        drawSoftwareUI(uiCtx, uiCanvas.width, uiCanvas.height, show);
        uiTexture.needsUpdate = true;
        lastDrawTime = show.time;
      }
    }

    // Subtle soft glow cast onto the desk and FLX4 left edge from the screen
    const dim = 1 - show.blackout * 0.25;
    const p = show.palette;
    uniforms.uBoothLaptopCol.value.setRGB(
      (0.14 + 0.14 * p.a.r) * dim,
      (0.24 + 0.12 * p.a.g) * dim,
      (0.42 + 0.12 * p.b.b) * dim,
    );
  };

  return {
    group,
    update,
    dispose() {
      chassisGeo.dispose();
      chassisMat.dispose();
      kbGeo.dispose();
      kbMat.dispose();
      kbTex.map.dispose();
      kbTex.emissive.dispose();
      screenGeo.dispose();
      screenMat.dispose();
      uiTexture.dispose();
      videoTexture?.dispose();
    },
  };
}
