/**
 * Procedural high-resolution textures for the DDJ-FLX4:
 *   - Faceplate albedo (crisp printed labels, ticks, rings, brushed mixer contrast, subtle fingerprints & micro-dust)
 *   - Faceplate roughness (matte textured deck vs fine satin mixer vs glossy bezels & subtle skin-oil smudges near controls)
 *   - Faceplate bump (plastic grain, brushed centre hairlines, seam grooves)
 *   - Jog platter albedo + roughness + bump (concentric micro-grooves, radial ticks, brushed satin metallic sheen)
 *
 * All textures are drawn once in init() with zero external images and zero manufacturer logos.
 */
import * as THREE from 'three';
import { DECK1_LAYOUT, FLX4, MIXER_LAYOUT, mmToCanvasUV } from './flx4-layout';

export interface Flx4TextureSet {
  faceAlbedo: THREE.CanvasTexture;
  faceRoughness: THREE.CanvasTexture;
  faceBump: THREE.CanvasTexture;
  jogAlbedo: THREE.CanvasTexture;
  jogRoughness: THREE.CanvasTexture;
  jogBump: THREE.CanvasTexture;
  dispose(): void;
}

/** Deterministic PRNG for repeatable dust, grain, and fingerprints across runs. */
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

export function createFlx4Textures(anisotropy: number): Flx4TextureSet {
  const W = 2048;
  const H = Math.round((W * FLX4.depth) / FLX4.width); // 1159 px (~4.25 px/mm, razor crisp at 4K, fast init)

  const px = (xMM: number) => mmToCanvasUV(xMM, 0)[0] * W;
  const py = (zMM: number) => mmToCanvasUV(0, zMM)[1] * H;
  const sx = (mm: number) => (mm / FLX4.width) * W;
  const sy = (mm: number) => (mm / FLX4.depth) * H;
  const s = (mm: number) => 0.5 * (sx(mm) + sy(mm));

  // ── 1. Shared grain tile (fast pattern stamping instead of slow per-pixel loops) ──
  const grainCanvas = document.createElement('canvas');
  grainCanvas.width = 256;
  grainCanvas.height = 256;
  const gCtx = grainCanvas.getContext('2d')!;
  const gImg = gCtx.createImageData(256, 256);
  const rand = mulberry32(40499);
  for (let i = 0; i < gImg.data.length; i += 4) {
    const v = 112 + Math.floor((rand() - 0.5) * 44);
    gImg.data[i] = v;
    gImg.data[i + 1] = v;
    gImg.data[i + 2] = v + 2;
    gImg.data[i + 3] = 255;
  }
  gCtx.putImageData(gImg, 0, 0);

  // ── 2. Faceplate Albedo Canvas ──
  const albCanvas = document.createElement('canvas');
  albCanvas.width = W;
  albCanvas.height = H;
  const ctx = albCanvas.getContext('2d')!;

  // Base dark graphite matte plastic for outer decks (rich club black, never washed-out grey)
  ctx.fillStyle = '#141518';
  ctx.fillRect(0, 0, W, H);

  // Fine matte grain overlay across outer decks
  ctx.save();
  ctx.globalAlpha = 0.1;
  ctx.fillStyle = ctx.createPattern(grainCanvas, 'repeat')!;
  ctx.fillRect(0, 0, W, H);
  ctx.restore();

  // Subtle metallic/satin raised centre mixer panel (-77 .. +77 mm)
  const mixL = px(-FLX4.mixerHalfW);
  const mixR = px(FLX4.mixerHalfW);
  const mixGrad = ctx.createLinearGradient(mixL, 0, mixR, 0);
  mixGrad.addColorStop(0.0, '#18191d');
  mixGrad.addColorStop(0.24, '#1d1f24');
  mixGrad.addColorStop(0.25, '#212329');
  mixGrad.addColorStop(0.5, '#25272e');
  mixGrad.addColorStop(0.75, '#212329');
  mixGrad.addColorStop(0.76, '#1d1f24');
  mixGrad.addColorStop(1.0, '#18191d');
  ctx.fillStyle = mixGrad;
  ctx.fillRect(mixL, 0, mixR - mixL, H);

  // Fine horizontal brushed micro-streaks inside the inner mixer strip (-40 .. +40 mm)
  const inL = px(-FLX4.innerHalfW);
  const inR = px(FLX4.innerHalfW);
  ctx.save();
  ctx.beginPath();
  ctx.rect(inL, 0, inR - inL, H);
  ctx.clip();
  for (let i = 0; i < 420; i++) {
    const y = rand() * H;
    ctx.fillStyle = rand() > 0.5 ? 'rgba(255,255,255,0.025)' : 'rgba(0,0,0,0.05)';
    ctx.fillRect(inL, y, inR - inL, 1 + rand() * 1.5);
  }
  ctx.restore();

  // Subtle panel seam grooves at mixer boundaries (-77, +77) and inner channel seams (-40, +40)
  for (const seamX of [-FLX4.mixerHalfW, FLX4.mixerHalfW]) {
    const x = px(seamX);
    ctx.fillStyle = '#09090b';
    ctx.fillRect(x - 3, 0, 6, H);
    ctx.fillStyle = 'rgba(255,255,255,0.07)';
    ctx.fillRect(x + (seamX < 0 ? 3 : -5), 0, 2, H);
  }
  for (const seamX of [-FLX4.innerHalfW, FLX4.innerHalfW]) {
    const x = px(seamX);
    ctx.fillStyle = '#111216';
    ctx.fillRect(x - 2, 0, 4, H);
  }

  // Subtle vertical dark decorative channel accents behind EQ/faders & pads
  ctx.fillStyle = 'rgba(0,0,0,0.18)';
  ctx.fillRect(px(-37.5), py(-106), sx(75), sy(142));
  ctx.fillRect(px(-37.5), py(41), sx(75), sy(58));

  // Helper drawing routines for crisp silk-screened markings
  const INK = '#c9cdd4';
  const INK_BRIGHT = '#e6e9ef';
  const INK_DIM = '#898e98';
  const INK_MUTED = '#666b74';

  const drawLabel = (
    text: string,
    xMM: number,
    zMM: number,
    sizeMM: number,
    color = INK,
    weight = '600',
    align: CanvasTextAlign = 'center',
  ) => {
    ctx.fillStyle = color;
    ctx.font = `${weight} ${Math.round(s(sizeMM))}px "Segoe UI", Arial, sans-serif`;
    ctx.textAlign = align;
    ctx.textBaseline = 'middle';
    ctx.fillText(text, px(xMM), py(zMM));
  };

  const drawBoxedLabel = (text: string, xMM: number, zMM: number, wMM: number, hMM: number, color = INK_DIM) => {
    const x = px(xMM) - sx(wMM) / 2;
    const y = py(zMM) - sy(hMM) / 2;
    ctx.strokeStyle = color;
    ctx.lineWidth = Math.max(1.2, s(0.35));
    ctx.strokeRect(x, y, sx(wMM), sy(hMM));
    drawLabel(text, xMM, zMM + 0.1, hMM * 0.62, color, '600');
  };

  const drawKnobScale = (
    xMM: number,
    zMM: number,
    rMM: number,
    ticks: number,
    centerDetent: boolean,
    leftLbl?: string,
    rightLbl?: string,
  ) => {
    const cx = px(xMM);
    const cy = py(zMM);
    const r0 = s(rMM);
    const r1 = s(rMM + 1.8);
    // -135 deg to +135 deg around top (-PI/2)
    for (let i = 0; i < ticks; i++) {
      const f = ticks === 1 ? 0.5 : i / (ticks - 1);
      const a = -Math.PI / 2 + (f - 0.5) * Math.PI * 1.5;
      const isCenter = centerDetent && Math.abs(f - 0.5) < 0.01;
      const isEnd = i === 0 || i === ticks - 1;
      ctx.strokeStyle = isCenter || isEnd ? INK_BRIGHT : INK_DIM;
      ctx.lineWidth = isCenter ? s(0.65) : s(0.4);
      ctx.beginPath();
      ctx.moveTo(cx + Math.cos(a) * r0, cy + Math.sin(a) * r0);
      ctx.lineTo(cx + Math.cos(a) * (isCenter ? r1 + s(0.9) : r1), cy + Math.sin(a) * (isCenter ? r1 + s(0.9) : r1));
      ctx.stroke();
    }
    if (leftLbl) drawLabel(leftLbl, xMM - rMM * 0.92, zMM + rMM * 1.05, 2.5, INK_DIM, '600');
    if (rightLbl) drawLabel(rightLbl, xMM + rMM * 0.92, zMM + rMM * 1.05, 2.5, INK_DIM, '600');
  };

  const drawFaderTicks = (xMM: number, zMM: number, lenMM: number, halfGapMM: number, isHorizontal = false) => {
    const count = 9;
    for (let i = 0; i < count; i++) {
      const f = i / (count - 1) - 0.5;
      const major = i === 0 || i === count - 1 || i === Math.floor(count / 2);
      ctx.strokeStyle = major ? INK_BRIGHT : INK_DIM;
      ctx.lineWidth = major ? s(0.55) : s(0.35);
      const tickLen = major ? 4.6 : 3.2;
      if (!isHorizontal) {
        const y = py(zMM + f * lenMM);
        for (const side of [-1, 1]) {
          const x0 = px(xMM + side * halfGapMM);
          const x1 = px(xMM + side * (halfGapMM + tickLen));
          ctx.beginPath();
          ctx.moveTo(x0, y);
          ctx.lineTo(x1, y);
          ctx.stroke();
        }
      } else {
        const x = px(xMM + f * lenMM);
        for (const side of [-1, 1]) {
          const y0 = py(zMM + side * halfGapMM);
          const y1 = py(zMM + side * (halfGapMM + tickLen));
          ctx.beginPath();
          ctx.moveTo(x, y0);
          ctx.lineTo(x, y1);
          ctx.stroke();
        }
      }
    }
  };

  // ── 3. Draw Both Decks (Deck 0 and Deck 1 = exact +deckShiftX) ──
  for (const deck of [0, 1] as const) {
    const dx = deck === 0 ? 0 : FLX4.deckShiftX;
    const jx = DECK1_LAYOUT.jog.x + dx;
    const jz = DECK1_LAYOUT.jog.z;

    // Jog well perimeter hairline + subtle "SEARCH" arc tag top-left of jog
    ctx.strokeStyle = 'rgba(255,255,255,0.08)';
    ctx.lineWidth = s(0.6);
    ctx.beginPath();
    ctx.arc(px(jx), py(jz), s(FLX4.jogWellR + 1.2), 0, Math.PI * 2);
    ctx.stroke();

    // Top Loop / Sync row labels
    drawLabel('IN', DECK1_LAYOUT.loopIn.x + dx, DECK1_LAYOUT.loopIn.z - 10.2, 3.0, INK);
    drawBoxedLabel('IN ADJ', DECK1_LAYOUT.loopIn.x + dx, DECK1_LAYOUT.loopIn.z + 10.6, 13.5, 3.8, INK_MUTED);
    drawLabel('OUT', DECK1_LAYOUT.loopOut.x + dx, DECK1_LAYOUT.loopOut.z - 10.2, 3.0, INK);
    drawBoxedLabel('OUT ADJ', DECK1_LAYOUT.loopOut.x + dx, DECK1_LAYOUT.loopOut.z + 10.6, 15.5, 3.8, INK_MUTED);
    drawLabel('4 BEAT / EXIT', DECK1_LAYOUT.loop4Beat.x + dx, DECK1_LAYOUT.loop4Beat.z - 10.2, 2.7, INK);
    drawBoxedLabel('ACTIVE', DECK1_LAYOUT.loop4Beat.x + dx, DECK1_LAYOUT.loop4Beat.z + 10.6, 12.5, 3.8, INK_MUTED);

    drawLabel('CUE/LOOP', (DECK1_LAYOUT.callLeft.x + DECK1_LAYOUT.callRight.x) / 2 + dx, DECK1_LAYOUT.callLeft.z - 12.0, 2.7, INK);
    drawLabel('CALL', (DECK1_LAYOUT.callLeft.x + DECK1_LAYOUT.callRight.x) / 2 + dx, DECK1_LAYOUT.callLeft.z - 8.2, 2.5, INK_DIM);
    drawLabel('1/2X', DECK1_LAYOUT.callLeft.x + dx, DECK1_LAYOUT.callLeft.z + 6.4, 2.1, INK_MUTED);
    drawLabel('2X', DECK1_LAYOUT.callRight.x + dx, DECK1_LAYOUT.callRight.z + 6.4, 2.1, INK_MUTED);
    drawBoxedLabel('LOOP', (DECK1_LAYOUT.callLeft.x + DECK1_LAYOUT.callRight.x) / 2 + dx, DECK1_LAYOUT.callLeft.z + 6.4, 10.0, 3.4, INK_MUTED);

    drawLabel('MASTER', DECK1_LAYOUT.beatSync.x + dx, DECK1_LAYOUT.beatSync.z - 10.4, 2.6, INK);
    drawBoxedLabel('TEMPO RANGE', DECK1_LAYOUT.beatSync.x + dx, DECK1_LAYOUT.beatSync.z + 10.8, 19.0, 3.8, INK_MUTED);

    // Connecting thin line between IN and OUT
    ctx.strokeStyle = INK_MUTED;
    ctx.lineWidth = s(0.35);
    ctx.beginPath();
    ctx.moveTo(px(DECK1_LAYOUT.loopIn.x + dx + 7.5), py(DECK1_LAYOUT.loopIn.z));
    ctx.lineTo(px(DECK1_LAYOUT.loopOut.x + dx - 7.5), py(DECK1_LAYOUT.loopOut.z));
    ctx.stroke();

    // SHIFT + Transport labels
    drawBoxedLabel('SHIFT', DECK1_LAYOUT.shift.x + dx, DECK1_LAYOUT.shift.z - 7.8, 11.5, 4.0, INK_DIM);
    drawLabel('PLAY / PAUSE', DECK1_LAYOUT.play.x + dx, DECK1_LAYOUT.play.z + 16.5, 2.8, INK_DIM);

    // Pad mode labels & shift secondary labels
    const modes = [
      ['HOT CUE', 'KEYBOARD'],
      ['PAD FX1', 'PAD FX2'],
      ['BEAT JUMP', 'BEAT LOOP'],
      ['SAMPLER', 'KEY SHIFT'],
    ] as const;
    for (let i = 0; i < 4; i++) {
      const mx = DECK1_LAYOUT.padColsX[i] + dx;
      drawBoxedLabel(modes[i][1], mx, DECK1_LAYOUT.padModeZ + 6.8, 17.5, 3.6, INK_MUTED);
    }

    // Tempo fader scale + labels
    const tx = DECK1_LAYOUT.tempoX + dx;
    const tz = DECK1_LAYOUT.tempoZ;
    drawFaderTicks(tx, tz, 56, 3.6, false);
    drawLabel('-', tx - 10.5, tz - 28.0, 3.6, INK_BRIGHT, '700');
    drawLabel('0', tx - 10.5, tz, 2.8, INK_DIM, '600');
    drawLabel('+', tx - 10.5, tz + 28.0, 3.6, INK_BRIGHT, '700');
    drawLabel('TEMPO', tx, tz + 42.5, 2.9, INK_DIM, '600');
  }

  // ── 4. Draw Center Mixer Labels & Markings ──
  // Left column: the club's own name. No product names and no logos of a manufacturer
  drawLabel('PERFORMANCE', MIXER_LAYOUT.leftColX, -104.0, 2.5, INK_DIM, '600');
  drawLabel('DJ CONTROLLER', MIXER_LAYOUT.leftColX, -99.5, 2.5, INK_DIM, '600');
  drawLabel('DROPROOM', MIXER_LAYOUT.leftColX, -91.5, 4.3, INK_BRIGHT, '700');

  // Subtle decorative divider line under model name
  ctx.strokeStyle = 'rgba(255,255,255,0.16)';
  ctx.lineWidth = s(0.4);
  ctx.beginPath();
  ctx.moveTo(px(MIXER_LAYOUT.leftColX - 14), py(-85.5));
  ctx.lineTo(px(MIXER_LAYOUT.leftColX + 14), py(-85.5));
  ctx.stroke();

  // Left mixer column knobs/buttons (shifted slightly up so tall knobs never cover labels from DJ POV)
  drawLabel('MIC LEVEL', MIXER_LAYOUT.micLevel.x, MIXER_LAYOUT.micLevel.z - 13.0, 2.6, INK);
  drawKnobScale(MIXER_LAYOUT.micLevel.x, MIXER_LAYOUT.micLevel.z, 8.8, 9, false, '-∞', '0');

  drawBoxedLabel('FX SELECT', MIXER_LAYOUT.smartCfx.x, MIXER_LAYOUT.smartCfx.z + 10.5, 14.5, 3.6, INK_MUTED);

  drawLabel('HEADPHONES MIX', MIXER_LAYOUT.hpMix.x, MIXER_LAYOUT.hpMix.z - 12.8, 2.2, INK);
  drawKnobScale(MIXER_LAYOUT.hpMix.x, MIXER_LAYOUT.hpMix.z, 8.8, 9, true, 'CUE', 'MST');

  drawLabel('LEVEL', MIXER_LAYOUT.hpLevel.x, MIXER_LAYOUT.hpLevel.z - 12.6, 2.5, INK);
  drawKnobScale(MIXER_LAYOUT.hpLevel.x, MIXER_LAYOUT.hpLevel.z, 8.8, 9, false, '-∞', '0');

  // Top Browse / Load
  drawLabel('LOAD', MIXER_LAYOUT.load[0].x, MIXER_LAYOUT.load[0].z - 7.5, 2.8, INK);
  drawLabel('LOAD', MIXER_LAYOUT.load[1].x, MIXER_LAYOUT.load[1].z - 7.5, 2.8, INK);
  drawBoxedLabel('BACK', MIXER_LAYOUT.backBtn.x, MIXER_LAYOUT.backBtn.z + 0.2, 11.5, 4.0, INK_MUTED);
  drawBoxedLabel('VIEW', MIXER_LAYOUT.viewBtn.x, MIXER_LAYOUT.viewBtn.z + 0.2, 11.5, 4.0, INK_MUTED);
  drawLabel('MIDI', MIXER_LAYOUT.midiLed.x, MIXER_LAYOUT.midiLed.z + 4.2, 2.0, INK_MUTED);

  // Channel 1 & 2 EQ / TRIM / CFX / Faders
  for (const ch of [0, 1] as const) {
    const cx = MIXER_LAYOUT.chX[ch];
    drawLabel('TRIM', cx, MIXER_LAYOUT.trimZ - 11.4, 2.5, INK);
    drawKnobScale(cx, MIXER_LAYOUT.trimZ, 8.2, 9, true, '-∞', '+9');

    drawLabel('HI', cx, MIXER_LAYOUT.hiZ - 12.8, 2.7, INK);
    drawKnobScale(cx, MIXER_LAYOUT.hiZ, 9.5, 11, true, '-26', '+6');

    drawLabel('MID', cx, MIXER_LAYOUT.midZ - 12.8, 2.7, INK);
    drawKnobScale(cx, MIXER_LAYOUT.midZ, 9.5, 11, true, '-26', '+6');

    drawLabel('LOW', cx, MIXER_LAYOUT.lowZ - 12.8, 2.7, INK);
    drawKnobScale(cx, MIXER_LAYOUT.lowZ, 9.5, 11, true, '-26', '+6');

    drawLabel('CFX', cx, MIXER_LAYOUT.cfxZ - 13.4, 2.8, INK_BRIGHT);
    drawKnobScale(cx, MIXER_LAYOUT.cfxZ, 10.4, 11, true, 'LOW', 'HI');

    // Channel number above fader
    drawLabel(String(ch + 1), cx, 42.0, 4.8, INK_BRIGHT, '700');
    drawFaderTicks(cx, MIXER_LAYOUT.chFaderZ, 41.0, 3.8, false);
  }

  // Crossfader ticks + subtle model mark above crossfader (NO manufacturer logo)
  drawFaderTicks(0, MIXER_LAYOUT.crossfaderZ, 44.0, 4.2, true);
  drawLabel('CROSSFADER', 0, 101.8, 2.4, INK_MUTED, '600');

  // Right mixer column (MASTER + BEAT FX)
  drawLabel('MASTER LEVEL', MIXER_LAYOUT.masterLevel.x, MIXER_LAYOUT.masterLevel.z - 13.8, 2.6, INK);
  drawKnobScale(MIXER_LAYOUT.masterLevel.x, MIXER_LAYOUT.masterLevel.z, 9.5, 11, false, '-∞', '0');

  drawLabel('BEAT FX', MIXER_LAYOUT.rightColX, -43.0, 3.4, INK_BRIGHT, '700');
  drawLabel('1   2  1&2', MIXER_LAYOUT.fxChSwitch.x, MIXER_LAYOUT.fxChSwitch.z - 7.8, 2.4, INK_DIM);
  drawLabel('FX SELECT', MIXER_LAYOUT.fxSelect.x, MIXER_LAYOUT.fxSelect.z - 7.8, 2.4, INK);
  drawLabel('BEAT', MIXER_LAYOUT.rightColX, MIXER_LAYOUT.fxBeatLeft.z - 8.0, 2.6, INK);
  drawBoxedLabel('AUTO', MIXER_LAYOUT.fxBeatLeft.x, MIXER_LAYOUT.fxBeatLeft.z + 7.5, 10.5, 3.4, INK_MUTED);
  drawBoxedLabel('TAP', MIXER_LAYOUT.fxBeatRight.x, MIXER_LAYOUT.fxBeatRight.z + 7.5, 10.5, 3.4, INK_MUTED);

  drawLabel('LEVEL / DEPTH', MIXER_LAYOUT.fxDepth.x, MIXER_LAYOUT.fxDepth.z - 13.8, 2.5, INK);
  drawKnobScale(MIXER_LAYOUT.fxDepth.x, MIXER_LAYOUT.fxDepth.z, 9.6, 11, false, 'MIN', 'MAX');
  drawLabel('ON / OFF', MIXER_LAYOUT.fxOnOff.x, MIXER_LAYOUT.fxOnOff.z - 11.2, 2.7, INK);
  drawBoxedLabel('RELEASE FX', MIXER_LAYOUT.fxOnOff.x, MIXER_LAYOUT.fxOnOff.z + 11.5, 16.5, 3.6, INK_MUTED);

  // Subtle fingerprints, light wear around faders/pads, and micro dust specks so it never looks like sterile CAD
  const smudgeSpots: Array<[number, number, number, number]> = [
    [-157, 88, 28, 0.045],
    [157, 88, 28, 0.04],
    [-20, 72, 22, 0.05],
    [20, 72, 22, 0.05],
    [0, 117, 24, 0.055],
    [-218, 92, 18, 0.04],
    [97, 92, 18, 0.035],
    [57, 88, 16, 0.04],
  ];
  for (const [xm, zm, rm, alpha] of smudgeSpots) {
    const gr = ctx.createRadialGradient(px(xm), py(zm), s(rm * 0.1), px(xm), py(zm), s(rm));
    gr.addColorStop(0, `rgba(210,220,235,${alpha})`);
    gr.addColorStop(1, 'rgba(210,220,235,0)');
    ctx.fillStyle = gr;
    ctx.beginPath();
    ctx.arc(px(xm), py(zm), s(rm), 0, Math.PI * 2);
    ctx.fill();
  }
  // Tiny subtle dust motes
  ctx.fillStyle = 'rgba(220,225,235,0.16)';
  for (let i = 0; i < 160; i++) {
    const x = rand() * W;
    const y = rand() * H;
    const r = 0.7 + rand() * 1.4;
    ctx.fillRect(x, y, r, r);
  }

  // ── 5. Faceplate Roughness Map (G channel used by three.js) ──
  const roughCanvas = document.createElement('canvas');
  roughCanvas.width = 1024;
  roughCanvas.height = Math.round((1024 * FLX4.depth) / FLX4.width);
  const rCtx = roughCanvas.getContext('2d')!;
  const RW = roughCanvas.width;
  const RH = roughCanvas.height;
  const rpx = (xMM: number) => mmToCanvasUV(xMM, 0)[0] * RW;
  const rpy = (zMM: number) => mmToCanvasUV(0, zMM)[1] * RH;
  const rs = (mm: number) => (mm / FLX4.width) * RW;

  // Outer decks: matte textured polycarbonate (~0.68 roughness)
  rCtx.fillStyle = 'rgb(174,174,174)';
  rCtx.fillRect(0, 0, RW, RH);

  // Grain variation in roughness
  rCtx.save();
  rCtx.globalAlpha = 0.16;
  rCtx.fillStyle = rCtx.createPattern(grainCanvas, 'repeat')!;
  rCtx.fillRect(0, 0, RW, RH);
  rCtx.restore();

  // Centre mixer panel: slightly sleeker satin plastic (~0.52)
  rCtx.fillStyle = 'rgb(136,136,136)';
  rCtx.fillRect(rpx(-FLX4.mixerHalfW), 0, rpx(FLX4.mixerHalfW) - rpx(-FLX4.mixerHalfW), RH);
  // Inner brushed metal-look strip: smoother satin (~0.38)
  rCtx.fillStyle = 'rgb(98,98,98)';
  rCtx.fillRect(rpx(-FLX4.innerHalfW), 0, rpx(FLX4.innerHalfW) - rpx(-FLX4.innerHalfW), RH);

  // Subtle skin-oil glossy smudges around heavily used faders, pads & transport buttons (lower roughness!)
  for (const [xm, zm, rm] of smudgeSpots) {
    const gr = rCtx.createRadialGradient(rpx(xm), rpy(zm), rs(rm * 0.1), rpx(xm), rpy(zm), rs(rm));
    gr.addColorStop(0, 'rgba(55,55,55,0.45)');
    gr.addColorStop(1, 'rgba(55,55,55,0)');
    rCtx.fillStyle = gr;
    rCtx.beginPath();
    rCtx.arc(rpx(xm), rpy(zm), rs(rm), 0, Math.PI * 2);
    rCtx.fill();
  }

  // ── 6. Faceplate Bump Map ──
  const bumpCanvas = document.createElement('canvas');
  bumpCanvas.width = 512;
  bumpCanvas.height = Math.round((512 * FLX4.depth) / FLX4.width);
  const bCtx = bumpCanvas.getContext('2d')!;
  bCtx.fillStyle = '#808080';
  bCtx.fillRect(0, 0, bumpCanvas.width, bumpCanvas.height);
  bCtx.save();
  bCtx.globalAlpha = 0.45;
  bCtx.fillStyle = bCtx.createPattern(grainCanvas, 'repeat')!;
  bCtx.fillRect(0, 0, bumpCanvas.width, bumpCanvas.height);
  bCtx.restore();
  // Seam grooves
  for (const seamX of [-FLX4.mixerHalfW, FLX4.mixerHalfW, -FLX4.innerHalfW, FLX4.innerHalfW]) {
    const bx = mmToCanvasUV(seamX, 0)[0] * bumpCanvas.width;
    bCtx.fillStyle = '#202020';
    bCtx.fillRect(bx - 1.5, 0, 3, bumpCanvas.height);
  }

  // ── 7. Jog Platter Textures (512x512 concentric brushed aluminum grooves + inner tick ring) ──
  const JW = 512;
  const jAlbC = document.createElement('canvas');
  jAlbC.width = JW;
  jAlbC.height = JW;
  const jCtx = jAlbC.getContext('2d')!;

  const jRghC = document.createElement('canvas');
  jRghC.width = JW;
  jRghC.height = JW;
  const jrCtx = jRghC.getContext('2d')!;

  const jBmpC = document.createElement('canvas');
  jBmpC.width = JW;
  jBmpC.height = JW;
  const jbCtx = jBmpC.getContext('2d')!;

  const jc = JW / 2;
  // Base dark gunmetal brushed platter
  jCtx.fillStyle = '#181a1e';
  jCtx.fillRect(0, 0, JW, JW);
  jrCtx.fillStyle = 'rgb(74,74,74)'; // sleek brushed sheen (~0.29 roughness)
  jrCtx.fillRect(0, 0, JW, JW);
  jbCtx.fillStyle = '#808080';
  jbCtx.fillRect(0, 0, JW, JW);

  // Subtle anisotropic-like radial sheen wedges on platter
  for (let a = 0; a < 360; a += 2) {
    const rad = (a * Math.PI) / 180;
    const sheen = Math.pow(Math.abs(Math.sin(rad * 2 + 0.6)), 3);
    jCtx.strokeStyle = `rgba(255,255,255,${(0.015 + sheen * 0.055).toFixed(3)})`;
    jCtx.lineWidth = 4;
    jCtx.beginPath();
    jCtx.moveTo(jc + Math.cos(rad) * (JW * 0.25), jc + Math.sin(rad) * (JW * 0.25));
    jCtx.lineTo(jc + Math.cos(rad) * (JW * 0.49), jc + Math.sin(rad) * (JW * 0.49));
    jCtx.stroke();
  }

  // Concentric fine micro-grooves on platter (r = 0.255 .. 0.495 of JW)
  for (let r = Math.floor(JW * 0.245); r < Math.floor(JW * 0.496); r += 2) {
    const bright = (r / 2) % 2 === 0;
    jCtx.strokeStyle = bright ? 'rgba(148,158,175,0.22)' : 'rgba(4,5,7,0.52)';
    jCtx.lineWidth = 1.15;
    jCtx.beginPath();
    jCtx.arc(jc, jc, r, 0, Math.PI * 2);
    jCtx.stroke();

    jbCtx.strokeStyle = bright ? '#c8c8c8' : '#3a3a3a';
    jbCtx.lineWidth = 1.15;
    jbCtx.beginPath();
    jbCtx.arc(jc, jc, r, 0, Math.PI * 2);
    jbCtx.stroke();
  }

  // Dark recess ring around inner display (r = 0.215..0.245)
  jCtx.strokeStyle = '#07080a';
  jCtx.lineWidth = JW * 0.024;
  jCtx.beginPath();
  jCtx.arc(jc, jc, JW * 0.228, 0, Math.PI * 2);
  jCtx.stroke();

  // Metallic radial tick ring (r = 0.175..0.215) — iconic FLX4 jog center ring!
  for (let i = 0; i < 72; i++) {
    const a = (i / 72) * Math.PI * 2;
    const major = i % 6 === 0;
    jCtx.strokeStyle = major ? '#cfd6e2' : '#7b8290';
    jCtx.lineWidth = major ? 2.6 : 1.4;
    jCtx.beginPath();
    jCtx.moveTo(jc + Math.cos(a) * (JW * 0.178), jc + Math.sin(a) * (JW * 0.178));
    jCtx.lineTo(jc + Math.cos(a) * (JW * 0.212), jc + Math.sin(a) * (JW * 0.212));
    jCtx.stroke();
  }

  // Crisp brushed silver inner ring border
  jCtx.strokeStyle = '#9aa4b4';
  jCtx.lineWidth = 3.5;
  jCtx.beginPath();
  jCtx.arc(jc, jc, JW * 0.165, 0, Math.PI * 2);
  jCtx.stroke();

  // Glossy black center cap (r < 0.16) with crisp cue-position marker notch so rotation is unmistakably visible!
  jCtx.fillStyle = '#08090c';
  jCtx.beginPath();
  jCtx.arc(jc, jc, JW * 0.162, 0, Math.PI * 2);
  jCtx.fill();

  // Glossy center cap gets very low roughness (mirror-like acrylic!)
  jrCtx.fillStyle = 'rgb(18,18,18)';
  jrCtx.beginPath();
  jrCtx.arc(jc, jc, JW * 0.162, 0, Math.PI * 2);
  jrCtx.fill();

  // Center subtle geometric cue-ring emblem & bright needle marker at 12 o'clock (original, no Pioneer logo)
  jCtx.strokeStyle = 'rgba(200,210,225,0.22)';
  jCtx.lineWidth = 4.5;
  jCtx.beginPath();
  jCtx.arc(jc, jc, JW * 0.082, 0.35, Math.PI * 2 - 0.35);
  jCtx.stroke();

  // Bright rotation needle indicator on jog cap so real-time jogAngle spinning reads instantly!
  jCtx.fillStyle = '#eef3fc';
  jCtx.fillRect(jc - 3.5, jc - JW * 0.156, 7, JW * 0.068);

  // Subtle fingerprints on the brushed platter
  for (let i = 0; i < 3; i++) {
    const a = 0.7 + i * 2.1;
    const fx = jc + Math.cos(a) * JW * 0.36;
    const fy = jc + Math.sin(a) * JW * 0.36;
    const gr = jrCtx.createRadialGradient(fx, fy, 8, fx, fy, 75);
    gr.addColorStop(0, 'rgba(135,135,135,0.42)');
    gr.addColorStop(1, 'rgba(135,135,135,0)');
    jrCtx.fillStyle = gr;
    jrCtx.beginPath();
    jrCtx.arc(fx, fy, 75, 0, Math.PI * 2);
    jrCtx.fill();
  }

  const makeTex = (canvas: HTMLCanvasElement, srgb: boolean): THREE.CanvasTexture => {
    const t = new THREE.CanvasTexture(canvas);
    t.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
    t.anisotropy = Math.min(8, anisotropy);
    t.needsUpdate = true;
    return t;
  };

  const faceAlbedo = makeTex(albCanvas, true);
  const faceRoughness = makeTex(roughCanvas, false);
  const faceBump = makeTex(bumpCanvas, false);
  const jogAlbedo = makeTex(jAlbC, true);
  const jogRoughness = makeTex(jRghC, false);
  const jogBump = makeTex(jBmpC, false);

  return {
    faceAlbedo,
    faceRoughness,
    faceBump,
    jogAlbedo,
    jogRoughness,
    jogBump,
    dispose() {
      faceAlbedo.dispose();
      faceRoughness.dispose();
      faceBump.dispose();
      jogAlbedo.dispose();
      jogRoughness.dispose();
      jogBump.dispose();
    },
  };
}
