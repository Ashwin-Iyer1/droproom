/**
 * Lightweight geometry builder that merges static architectural meshes per material
 * with consistent world-scale UVs and baked vertex colors (AO, grime, damp stains).
 */
import * as THREE from 'three';

export type VertexColorFn = (x: number, y: number, z: number, nx: number, ny: number, nz: number, out: THREE.Color) => void;

const _c = new THREE.Color();
const _v = new THREE.Vector3();
const _n = new THREE.Vector3();
const _m = new THREE.Matrix4();
const _nm = new THREE.Matrix3();

/** Default architectural weathering: damp grime near floor, subtle roof darkening, soft horizontal noise. */
export function warehouseColor(x: number, y: number, z: number, _nx: number, ny: number, _nz: number, out: THREE.Color): void {
  const floorGrime = 0.56 + 0.44 * Math.min(1, Math.max(0, y / 1.9));
  const ceilAO = 1 - 0.22 * Math.min(1, Math.max(0, (y - 10.5) / 2.5));
  const underBalc = (Math.abs(x) > 15.2 || z < -34.5) && y < 4.55 ? 0.72 + 0.28 * Math.min(1, y / 4.2) : 1.0;
  // Low-frequency non-repeating macro stain so large surfaces never look uniform
  const macro = 0.88 + 0.12 * Math.sin(x * 0.27 + z * 0.19) * Math.cos(z * 0.31 - y * 0.43);
  const upTint = ny > 0.5 ? 0.94 : ny < -0.5 ? 0.78 : 1.0;
  const v = floorGrime * ceilAO * underBalc * macro * upTint;
  // Slightly warmer brownish damp stain near floor
  const damp = 1 - Math.min(1, y / 1.4);
  out.setRGB(v * (1 + damp * 0.06), v * (1 + damp * 0.02), v * (1 - damp * 0.06));
}

export class GeoBuilder {
  private readonly pos: number[] = [];
  private readonly norm: number[] = [];
  private readonly uv: number[] = [];
  private readonly col: number[] = [];
  private readonly idx: number[] = [];
  private vertCount = 0;

  constructor(private readonly uvScale = 0.25) {}

  /** Append an axis-aligned or rotated box with world-scale triplanar UVs and vertex colors. */
  addBox(
    cx: number, cy: number, cz: number,
    sx: number, sy: number, sz: number,
    colorFn: VertexColorFn = warehouseColor,
    rotX = 0, rotY = 0, rotZ = 0,
    uvScale = this.uvScale,
  ): void {
    const hx = sx * 0.5, hy = sy * 0.5, hz = sz * 0.5;
    const hasRot = rotX !== 0 || rotY !== 0 || rotZ !== 0;
    if (hasRot) {
      _m.makeRotationFromEuler(new THREE.Euler(rotX, rotY, rotZ));
      _nm.getNormalMatrix(_m);
    }

    // 6 faces: [normal, uAxis, vAxis, 4 local corners]
    const faces: Array<[number, number, number, [number, number, number][]]> = [
      [1, 0, 0, [[hx, -hy, hz], [hx, -hy, -hz], [hx, hy, -hz], [hx, hy, hz]]],
      [-1, 0, 0, [[-hx, -hy, -hz], [-hx, -hy, hz], [-hx, hy, hz], [-hx, hy, -hz]]],
      [0, 1, 0, [[-hx, hy, hz], [hx, hy, hz], [hx, hy, -hz], [-hx, hy, -hz]]],
      [0, -1, 0, [[-hx, -hy, -hz], [hx, -hy, -hz], [hx, -hy, hz], [-hx, -hy, hz]]],
      [0, 0, 1, [[-hx, -hy, hz], [hx, -hy, hz], [hx, hy, hz], [-hx, hy, hz]]],
      [0, 0, -1, [[hx, -hy, -hz], [-hx, -hy, -hz], [-hx, hy, -hz], [hx, hy, -hz]]],
    ];

    for (const [fnx, fny, fnz, corners] of faces) {
      const base = this.vertCount;
      if (hasRot) {
        _n.set(fnx, fny, fnz).applyMatrix3(_nm).normalize();
      } else {
        _n.set(fnx, fny, fnz);
      }
      for (const [lx, ly, lz] of corners) {
        if (hasRot) {
          _v.set(lx, ly, lz).applyMatrix4(_m);
          _v.x += cx; _v.y += cy; _v.z += cz;
        } else {
          _v.set(cx + lx, cy + ly, cz + lz);
        }
        this.pos.push(_v.x, _v.y, _v.z);
        this.norm.push(_n.x, _n.y, _n.z);

        // World-space planar UVs per face orientation
        let u: number, v: number;
        if (Math.abs(fnx) > 0.5) { u = _v.z * uvScale; v = _v.y * uvScale; }
        else if (Math.abs(fny) > 0.5) { u = _v.x * uvScale; v = _v.z * uvScale; }
        else { u = _v.x * uvScale; v = _v.y * uvScale; }
        this.uv.push(u, v);

        colorFn(_v.x, _v.y, _v.z, _n.x, _n.y, _n.z, _c);
        this.col.push(_c.r, _c.g, _c.b);
        this.vertCount++;
      }
      this.idx.push(base, base + 1, base + 2, base, base + 2, base + 3);
    }
  }

  /** Subdivided quad (good for walls/floors so vertex-color grime & AO interpolate smoothly). */
  addGridPlane(
    cx: number, cy: number, cz: number,
    width: number, height: number,
    segX: number, segY: number,
    normalAxis: 'x+' | 'x-' | 'y+' | 'y-' | 'z+' | 'z-',
    colorFn: VertexColorFn = warehouseColor,
    uvScale = this.uvScale,
  ): void {
    const base = this.vertCount;
    let nx = 0, ny = 0, nz = 0;
    if (normalAxis === 'x+') nx = 1;
    else if (normalAxis === 'x-') nx = -1;
    else if (normalAxis === 'y+') ny = 1;
    else if (normalAxis === 'y-') ny = -1;
    else if (normalAxis === 'z+') nz = 1;
    else nz = -1;

    for (let iy = 0; iy <= segY; iy++) {
      const ty = iy / segY - 0.5;
      for (let ix = 0; ix <= segX; ix++) {
        const tx = ix / segX - 0.5;
        let wx = cx, wy = cy, wz = cz, u = 0, v = 0;
        if (normalAxis === 'y+') {
          wx = cx + tx * width; wz = cz - ty * height;
          u = wx * uvScale; v = wz * uvScale;
        } else if (normalAxis === 'y-') {
          wx = cx + tx * width; wz = cz + ty * height;
          u = wx * uvScale; v = wz * uvScale;
        } else if (normalAxis === 'z+') {
          wx = cx + tx * width; wy = cy + ty * height;
          u = wx * uvScale; v = wy * uvScale;
        } else if (normalAxis === 'z-') {
          wx = cx - tx * width; wy = cy + ty * height;
          u = wx * uvScale; v = wy * uvScale;
        } else if (normalAxis === 'x+') {
          wz = cz - tx * width; wy = cy + ty * height;
          u = wz * uvScale; v = wy * uvScale;
        } else {
          wz = cz + tx * width; wy = cy + ty * height;
          u = wz * uvScale; v = wy * uvScale;
        }
        this.pos.push(wx, wy, wz);
        this.norm.push(nx, ny, nz);
        this.uv.push(u, v);
        colorFn(wx, wy, wz, nx, ny, nz, _c);
        this.col.push(_c.r, _c.g, _c.b);
        this.vertCount++;
      }
    }
    const stride = segX + 1;
    for (let iy = 0; iy < segY; iy++) {
      for (let ix = 0; ix < segX; ix++) {
        const a = base + iy * stride + ix;
        const b = a + 1;
        const c = a + stride;
        const d = c + 1;
        this.idx.push(a, b, d, a, d, c);
      }
    }
  }

  /** Add a strut / tube / cylinder connecting point A to point B. */
  addTube(
    ax: number, ay: number, az: number,
    bx: number, by: number, bz: number,
    radius: number,
    radialSegs = 6,
    colorFn: VertexColorFn = warehouseColor,
    radiusEnd = radius,
  ): void {
    const dx = bx - ax, dy = by - ay, dz = bz - az;
    const len = Math.hypot(dx, dy, dz);
    if (len < 1e-4) return;
    const ux = dx / len, uy = dy / len, uz = dz / len;

    // Orthonormal basis perpendicular to axis
    let px: number, py: number, pz: number;
    if (Math.abs(uy) < 0.95) {
      px = uz; py = 0; pz = -ux;
    } else {
      px = 1; py = 0; pz = 0;
    }
    const plen = Math.hypot(px, py, pz);
    px /= plen; py /= plen; pz /= plen;
    const qx = uy * pz - uz * py;
    const qy = uz * px - ux * pz;
    const qz = ux * py - uy * px;

    const base = this.vertCount;
    for (let ring = 0; ring < 2; ring++) {
      const rx = ring === 0 ? ax : bx;
      const ry = ring === 0 ? ay : by;
      const rz = ring === 0 ? az : bz;
      const r = ring === 0 ? radius : radiusEnd;
      const vCoord = ring * len * this.uvScale;
      for (let s = 0; s <= radialSegs; s++) {
        const a = (s / radialSegs) * Math.PI * 2;
        const ca = Math.cos(a), sa = Math.sin(a);
        const nx = px * ca + qx * sa;
        const ny = py * ca + qy * sa;
        const nz = pz * ca + qz * sa;
        const wx = rx + nx * r, wy = ry + ny * r, wz = rz + nz * r;
        this.pos.push(wx, wy, wz);
        this.norm.push(nx, ny, nz);
        this.uv.push((s / radialSegs) * (Math.PI * 2 * r * this.uvScale), vCoord);
        colorFn(wx, wy, wz, nx, ny, nz, _c);
        this.col.push(_c.r, _c.g, _c.b);
        this.vertCount++;
      }
    }
    const stride = radialSegs + 1;
    for (let s = 0; s < radialSegs; s++) {
      const a0 = base + s;
      const a1 = a0 + 1;
      const b0 = a0 + stride;
      const b1 = b0 + 1;
      this.idx.push(a0, b0, b1, a0, b1, a1);
    }
  }

  /** Add a standard BufferGeometry transformed by a matrix, baking vertex color. */
  addGeometry(geo: THREE.BufferGeometry, matrix: THREE.Matrix4, colorFn: VertexColorFn = warehouseColor): void {
    const g = geo.index ? geo : geo;
    const pAttr = g.getAttribute('position');
    const nAttr = g.getAttribute('normal');
    const uvAttr = g.getAttribute('uv');
    const idxAttr = g.getIndex();
    _nm.getNormalMatrix(matrix);
    const base = this.vertCount;

    for (let i = 0; i < pAttr.count; i++) {
      _v.fromBufferAttribute(pAttr, i).applyMatrix4(matrix);
      if (nAttr) _n.fromBufferAttribute(nAttr, i).applyMatrix3(_nm).normalize();
      else _n.set(0, 1, 0);
      this.pos.push(_v.x, _v.y, _v.z);
      this.norm.push(_n.x, _n.y, _n.z);
      if (uvAttr) this.uv.push(uvAttr.getX(i), uvAttr.getY(i));
      else this.uv.push(_v.x * this.uvScale, _v.y * this.uvScale);
      colorFn(_v.x, _v.y, _v.z, _n.x, _n.y, _n.z, _c);
      this.col.push(_c.r, _c.g, _c.b);
      this.vertCount++;
    }
    if (idxAttr) {
      for (let i = 0; i < idxAttr.count; i++) this.idx.push(base + idxAttr.getX(i));
    } else {
      for (let i = 0; i < pAttr.count; i++) this.idx.push(base + i);
    }
  }

  get empty(): boolean { return this.vertCount === 0; }

  build(): THREE.BufferGeometry {
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(this.pos, 3));
    geo.setAttribute('normal', new THREE.Float32BufferAttribute(this.norm, 3));
    geo.setAttribute('uv', new THREE.Float32BufferAttribute(this.uv, 2));
    geo.setAttribute('color', new THREE.Float32BufferAttribute(this.col, 3));
    geo.setIndex(this.idx);
    geo.computeBoundingSphere();
    return geo;
  }
}

export function flatColor(r: number, g: number, b: number): VertexColorFn {
  return (_x, _y, _z, _nx, _ny, _nz, out) => { out.setRGB(r, g, b); };
}
