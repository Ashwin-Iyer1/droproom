"""
Contact sheets of the packed people (reads only public/assets/crowd, so it also proves that the binary files are right).

    python tools/crowd/faces_preview.py faces  out.jpg f_party_01,m_adult_04 [--lod 0] [--size 300]    neutral, smile, shout, closed, 3/4 view
    python tools/crowd/faces_preview.py lods   out.jpg f_party_01,m_adult_04                           full body and head at LOD 0-3
    python tools/crowd/faces_preview.py masks  out.jpg ...                                             clothing (pink) and hair (green)

A small numpy rasteriser: slow, but no Blender and no GPU needed.
"""
import argparse
import json
from concurrent.futures import ProcessPoolExecutor
from itertools import repeat
from pathlib import Path
import numpy as np
from PIL import Image, ImageDraw

ASSETS = Path(__file__).resolve().parents[2] / 'public' / 'assets' / 'crowd'
VERTEX = np.dtype([('pos', '<f4', 3), ('nrm_ao', 'i1', 4), ('uv', '<u2', 2), ('bones', 'u1', 4), ('weights', 'u1', 4)])
FACE_RANGE = 0.04


class People:
    def __init__(self):
        self.manifest = json.loads((ASSETS / 'manifest.json').read_text(encoding='utf-8'))
        raw = (ASSETS / 'mesh.bin').read_bytes()
        info = self.manifest['mesh']
        self.verts = np.frombuffer(raw, VERTEX, info['vertexCount'])
        self.idx = np.frombuffer(raw, '<u4', info['indexCount'], info['indexOffsetBytes'])
        self.faces = np.frombuffer((ASSETS / 'faces.bin').read_bytes(), 'i1').reshape(-1, 3, 4)[:, :, :3] / 127.0 * FACE_RANGE
        assert len(self.faces) == len(self.verts)

    def avatar(self, name):
        return next(a for a in self.manifest['avatars'] if a['id'] == name)


def render(people, av, lod, weights, center, extent, size, yaw=0.0, mode='color'):
    """Orthographic picture of size x size, `extent` metres high around `center`."""
    l = av['lods'][lod]
    tris = people.idx[l['firstIndex']:l['firstIndex'] + l['indexCount']].reshape(-1, 3)
    used, tris = np.unique(tris, return_inverse=True)
    tris = tris.reshape(-1, 3)
    v = people.verts[used]
    pos = v['pos'] + np.einsum('k,nkc->nc', np.asarray(weights, float), people.faces[used])
    nrm = v['nrm_ao'][:, :3] / 127.0
    ao = v['nrm_ao'][:, 3] / 127.0
    uv = v['uv'] / 65535.0
    c, s = np.cos(yaw), np.sin(yaw)
    rot = np.array([[c, 0, s], [0, 1, 0], [-s, 0, c]])
    p = (pos - center) @ rot.T
    n = nrm @ rot.T
    sx = (p[:, 0] / extent + 0.5) * size
    sy = (0.5 - p[:, 1] / extent) * size
    color = np.asarray(Image.open(ASSETS / av['colorMap']).convert('RGBA'))
    detail = np.asarray(Image.open(ASSETS / av['detailMap']).convert('RGBA'))
    img = np.zeros((size, size, 3)) + [0.05, 0.05, 0.07]
    depth = np.full((size, size), -1e9)
    light = np.array([0.35, 0.45, 0.82])
    for t in tris:
        x, y = sx[t], sy[t]
        x0, x1 = max(int(x.min()), 0), min(int(x.max()) + 2, size)
        y0, y1 = max(int(y.min()), 0), min(int(y.max()) + 2, size)
        if x0 >= x1 or y0 >= y1:
            continue
        det = (y[1] - y[2]) * (x[0] - x[2]) + (x[2] - x[1]) * (y[0] - y[2])
        if abs(det) < 1e-9:
            continue
        gy, gx = np.mgrid[y0:y1, x0:x1] + 0.5
        a = ((y[1] - y[2]) * (gx - x[2]) + (x[2] - x[1]) * (gy - y[2])) / det
        b = ((y[2] - y[0]) * (gx - x[2]) + (x[0] - x[2]) * (gy - y[2])) / det
        w = np.stack([a, b, 1 - a - b], -1)
        z = w @ p[t, 2]
        ok = (w >= -1e-4).all(-1) & (z > depth[y0:y1, x0:x1])
        if not ok.any():
            continue
        tuv = w[ok] @ uv[t]
        tex = color[np.clip((tuv[:, 1] * 2048).astype(int), 0, 2047), np.clip((tuv[:, 0] * 2048).astype(int), 0, 2047)] / 255.0
        op = tex[:, 3] > 0.4
        yy, xx = np.nonzero(ok)
        yy, xx, tex, tuv, wo = yy[op] + y0, xx[op] + x0, tex[op], tuv[op], w[ok][op]
        nn = wo @ n[t]
        nn /= np.maximum(np.linalg.norm(nn, axis=1, keepdims=True), 1e-6)
        nn *= np.where(nn[:, 2:] < 0, -1, 1)
        shade = (0.35 + 0.75 * np.clip(nn @ light, 0, 1)) * (0.35 + 0.65 * (wo @ ao[t]))
        rgb = tex[:, :3] ** 2.2
        if mode == 'masks':
            d = detail[np.clip((tuv[:, 1] * 1024).astype(int), 0, 1023), np.clip((tuv[:, 0] * 1024).astype(int), 0, 1023)] / 255.0
            hair = np.where((tuv[:, 0] < 0.5) & (tuv[:, 1] > 0.5), 1.0, np.where((tuv[:, 0] > 0.5) & (tuv[:, 1] < 0.5), np.clip((d[:, 2] - 0.62) / 0.12, 0, 1), 0))
            rgb = rgb * (1 - d[:, 3:4]) + np.array([0.9, 0.05, 0.7]) * d[:, 3:4]
            rgb = rgb * (1 - hair[:, None]) + np.array([0.05, 0.8, 0.1]) * hair[:, None]
        img[yy, xx] = rgb * shade[:, None]
        depth[yy, xx] = z[ok][op]
    return Image.fromarray((np.clip(img, 0, 1) ** (1 / 2.2) * 255).astype(np.uint8))


def render_row(name, args):
    people = People()
    av = people.avatar(name)
    h = av['height']
    # the head bone sits at the base of the skull
    ib = np.array(av['inverseBind']).reshape(26, 3, 4)[5]
    head = -ib[:, :3].T @ ib[:, 3]
    face = np.array([0, head[1] + 0.055, head[2]])
    body = np.array([0, h * 0.5, 0])

    def shot(w, lod=args.lod, yaw=0.0, c=face, e=0.32, m='color'):
        return render(people, av, lod, w, c, e, args.size, yaw, m)

    rest = (0, 0, 0)
    if args.kind == 'faces':
        row = [shot(rest), shot((1, 0, 0)), shot((0, 1, 0)), shot((0, 0, 1)), shot((0.6, 0.7, 0)), shot((0, 1, 0), yaw=0.7)]
    elif args.kind == 'lods':
        row = [shot(rest, i, 0.0, body, h * 1.08) for i in range(4)] + [shot(rest, i, 0.0, face, 0.45) for i in (1, 2, 3)] + [shot(rest, 3, 1.57, face, 0.45)]
    else:
        row = [shot(rest, 0, y, body, h * 1.08, 'masks') for y in (0.0, 3.14)] + [shot(rest, 0, y, face, 0.45, 'masks') for y in (0.0, 1.57, 3.14)]
    ImageDraw.Draw(row[0]).text((5, 4), name, fill=(255, 255, 120))
    return row


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('kind', choices=['faces', 'lods', 'masks'])
    ap.add_argument('out')
    ap.add_argument('ids')
    ap.add_argument('--lod', type=int, default=0)
    ap.add_argument('--size', type=int, default=300)
    args = ap.parse_args()
    names = [a['id'] for a in People().manifest['avatars']] if args.ids == 'all' else args.ids.split(',')
    with ProcessPoolExecutor(min(6, len(names))) as pool:
        rows = list(pool.map(render_row, names, repeat(args)))
    sheet = Image.new('RGB', (args.size * len(rows[0]), args.size * len(rows)))
    for y, row in enumerate(rows):
        for x, im in enumerate(row):
            sheet.paste(im, (x * args.size, y * args.size))
    sheet.save(args.out, quality=88)
    print(args.out, sheet.size)


if __name__ == '__main__':
    main()
