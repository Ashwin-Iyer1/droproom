/**
 * TYPE FOR THE LED WALLS, drawn to two canvases:
 *  - atlas (1024 x 1024): the countdown digits 1..8, a banner with the name, seven short words for drops and one for a drop that waits
 *  - strip (2048 x 192, repeats endlessly): the name in big letters for the moving type. Red = filled letters, green = outlines
 * The name is the DJ's own, or DROPROOM.
 */
import * as THREE from 'three';

export const DROP_WORDS = ['IGNITE', 'SURGE', 'PULSE', 'IMPACT', 'VOLTAGE', 'RESONATE', 'VELOCITY'] as const;
/** stands behind the drop words, instead of a number, while the DJ keeps the drop waiting */
const WAIT_WORD = 'WAIT FOR IT';
export const WAIT_SLOT = DROP_WORDS.length;
export const DEFAULT_NAME = 'DROPROOM';

const FAMILY = '"Archivo Variable", "Arial Black", "Segoe UI", sans-serif';
const ATLAS = 1024;
const STRIP_W = 2048;
const STRIP_H = 192;

function setFont(g: CanvasRenderingContext2D, size: number): void {
  g.font = `900 ${Math.round(size)}px ${FAMILY}`;
  g.fontStretch = 'expanded';
}

/** biggest font size up to `size` with which the text is at most `width` wide */
function fit(g: CanvasRenderingContext2D, text: string, width: number, size: number): void {
  setFont(g, size);
  const w = g.measureText(text).width;
  if (w > width) setFont(g, (size * width) / w);
}

/** draws the text so that its capital letters are centred on y */
function centred(g: CanvasRenderingContext2D, text: string, x: number, y: number): void {
  const m = g.measureText('H');
  g.fillText(text, x, y + m.actualBoundingBoxAscent / 2);
}

export class LedType {
  readonly atlas: THREE.CanvasTexture;
  readonly strip: THREE.CanvasTexture;
  private readonly g: CanvasRenderingContext2D;
  private readonly s: CanvasRenderingContext2D;
  private name = '';

  constructor(name: string, anisotropy: number) {
    const canvas = (w: number, h: number) => { const c = document.createElement('canvas'); c.width = w; c.height = h; return c.getContext('2d')!; };
    this.g = canvas(ATLAS, ATLAS);
    this.s = canvas(STRIP_W, STRIP_H);
    this.drawAtlas();
    this.atlas = this.texture(this.g.canvas, anisotropy);
    this.strip = this.texture(this.s.canvas, anisotropy);
    this.strip.wrapS = THREE.RepeatWrapping;
    this.setName(name);
  }

  private texture(canvas: HTMLCanvasElement, anisotropy: number): THREE.CanvasTexture {
    const t = new THREE.CanvasTexture(canvas);
    t.minFilter = THREE.LinearMipmapLinearFilter;
    t.magFilter = THREE.LinearFilter;
    t.generateMipmaps = true;
    t.anisotropy = anisotropy;
    return t;
  }

  /** cheap when the name did not change */
  setName(name: string): void {
    const text = (name.trim() || DEFAULT_NAME).toLocaleUpperCase();
    if (text === this.name) return;
    this.name = text;
    this.drawBanner(text);
    this.drawStrip(text);
    this.atlas.needsUpdate = true;
    this.strip.needsUpdate = true;
  }

  private drawAtlas(): void {
    const g = this.g;
    g.fillStyle = '#000';
    g.fillRect(0, 0, ATLAS, ATLAS);
    g.textAlign = 'center';
    g.textBaseline = 'alphabetic';

    // rows 0-255: digits, 128 px wide each
    g.strokeStyle = 'rgba(255,255,255,0.45)';
    g.lineWidth = 4;
    for (let i = 0; i < 8; i++) {
      const x = i * 128 + 14, y = 22, w = 100, h = 212, c = 24;
      g.beginPath();
      for (const [cx, cy, dx, dy] of [[x, y, 1, 1], [x + w, y, -1, 1], [x, y + h, 1, -1], [x + w, y + h, -1, -1]] as const) {
        g.moveTo(cx, cy + dy * c); g.lineTo(cx, cy); g.lineTo(cx + dx * c, cy);
      }
      g.stroke();
      g.fillStyle = '#fff';
      setFont(g, 176);
      const digit = String(i + 1), squeeze = Math.min(1, 92 / g.measureText(digit).width);
      g.save();
      g.translate(i * 128 + 64, 0);
      g.scale(squeeze, 1);
      centred(g, digit, 0, 128);
      g.restore();
    }

    // rows 512-1023: words, two columns, four lines
    [...DROP_WORDS, WAIT_WORD].forEach((word, i) => {
      const x = (i % 2) * 512, y = 512 + Math.floor(i / 2) * 128;
      g.fillStyle = 'rgba(255,255,255,0.7)';
      g.fillRect(x + 26, y + 14, 460, 5);
      g.fillRect(x + 26, y + 109, 460, 5);
      g.fillStyle = '#fff';
      fit(g, word, 452, 92);
      centred(g, word, x + 256, y + 64);
    });
  }

  /** rows 256-511 of the atlas */
  private drawBanner(text: string): void {
    const g = this.g;
    g.fillStyle = '#000';
    g.fillRect(0, 256, ATLAS, 256);
    g.fillStyle = 'rgba(255,255,255,0.85)';
    g.fillRect(48, 290, 928, 7);
    g.fillRect(48, 471, 928, 7);
    g.fillStyle = '#fff';
    fit(g, text, 916, 178);
    centred(g, text, ATLAS / 2, 384);
  }

  /** the name as often as it fits, with a diamond in between, stretched a little so that the ends meet exactly */
  private drawStrip(text: string): void {
    const s = this.s;
    s.setTransform(1, 0, 0, 1, 0, 0);
    s.globalCompositeOperation = 'source-over';
    s.fillStyle = '#000';
    s.fillRect(0, 0, STRIP_W, STRIP_H);
    s.globalCompositeOperation = 'lighter';
    s.textAlign = 'left';
    s.textBaseline = 'alphabetic';
    s.lineJoin = 'round';
    setFont(s, 196);
    const gap = 118, unit = s.measureText(text).width + gap;
    const count = Math.max(1, Math.round(STRIP_W / unit)), stretch = STRIP_W / (count * unit);
    const base = STRIP_H / 2 + s.measureText('H').actualBoundingBoxAscent / 2;
    s.scale(stretch, 1);
    for (let i = 0; i < count; i++) {
      const x = i * unit + gap / 2, d = i * unit; // the diamond sits on the seam between two names
      s.fillStyle = '#f00';
      s.fillText(text, x, base);
      for (const at of i === 0 ? [d, STRIP_W / stretch] : [d]) {
        s.beginPath();
        s.moveTo(at, STRIP_H / 2 - 30); s.lineTo(at + 30, STRIP_H / 2); s.lineTo(at, STRIP_H / 2 + 30); s.lineTo(at - 30, STRIP_H / 2);
        s.fill();
      }
      s.strokeStyle = '#0f0';
      s.lineWidth = 7;
      s.strokeText(text, x, base);
    }
  }

  dispose(): void { this.atlas.dispose(); this.strip.dispose(); }
}
