"""
Fast, exact-binary 3D software renderer (pure numpy + PIL) for Droproom crowd assets.
Reads the actual exported public/assets/crowd/ files (manifest.json, mesh.bin, clips.bin,
color-XX.webp, detail-XX.webp), runs the exact GPU skinning + FK math, and renders:
  - Avatar contact sheets: front, side, face close-up, clothing-mask tint check, LOD0..LOD3
  - Clip contact sheets: 13 frames front + 13 frames side per clip with exact y=0 floor line

Usage:
  python -I tools/crowd/render_clips_preview.py --dir public/assets/crowd --out tools/crowd/preview [--mode all|avatars|clips]
"""
import argparse
import json
import math
import os
import numpy as np
from PIL import Image, ImageDraw, ImageFont

VERTEX_DTYPE = np.dtype([
    ('pos', '<f4', 3),
    ('nrm_ao', 'i1', 4),
    ('uv', '<u2', 2),
    ('bones', 'u1', 4),
    ('weights', 'u1', 4),
])


def q_mul(a, b):
    ax, ay, az, aw = a
    bx, by, bz, bw = b
    return np.array([
        aw * bx + ax * bw + ay * bz - az * by,
        aw * by - ax * bz + ay * bw + az * bx,
        aw * bz + ax * by - ay * bx + az * bw,
        aw * bw - ax * bx - ay * by - az * bz,
    ], dtype=np.float64)


def q_to_mat(q):
    x, y, z, w = q
    return np.array([
        [1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w)],
        [2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w)],
        [2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y)],
    ], dtype=np.float64)


def eval_skin_matrices(avatar, parents, row):
    """Exact GPU FK + skinning matrix evaluation (26, 3, 4)."""
    hip = float(avatar['hipHeight'])
    offsets = np.asarray(avatar['offsets'], dtype=np.float64).reshape(26, 3)
    inv_bind = np.asarray(avatar['inverseBind'], dtype=np.float64).reshape(26, 3, 4)

    world_R = [None] * 26
    world_P = [None] * 26
    world_Q = [None] * 26

    q0 = row[0:4].astype(np.float64)
    world_Q[0] = q0
    world_R[0] = q_to_mat(q0)
    world_P[0] = row[104:107].astype(np.float64) * hip

    for b in range(1, 26):
        p = parents[b]
        qb = row[b * 4:b * 4 + 4].astype(np.float64)
        world_Q[b] = q_mul(world_Q[p], qb)
        world_R[b] = q_to_mat(world_Q[b])
        world_P[b] = world_P[p] + world_R[p] @ offsets[b]

    skin = np.zeros((26, 3, 4), dtype=np.float32)
    for b in range(26):
        # worldTransform (3x4) * invBind (4x4 with bottom row 0,0,0,1)
        Rw = world_R[b]
        tw = world_P[b]
        Ri = inv_bind[b, :, :3]
        ti = inv_bind[b, :, 3]
        skin[b, :, :3] = (Rw @ Ri).astype(np.float32)
        skin[b, :, 3] = (Rw @ ti + tw).astype(np.float32)
    return skin, np.array(world_P, dtype=np.float32)


def skin_mesh(verts, indices, skin_mats):
    """Apply 4-bone linear blend skinning to referenced vertices of one LOD."""
    uniq, inv_idx = np.unique(indices, return_inverse=True)
    v = verts[uniq]
    pos = v['pos'].astype(np.float32)
    nrm = v['nrm_ao'][:, :3].astype(np.float32) / 127.0
    ao = np.clip(v['nrm_ao'][:, 3].astype(np.float32) / 127.0, 0.0, 1.0)
    uv = v['uv'].astype(np.float32) / 65535.0
    bones = v['bones']
    weights = v['weights'].astype(np.float32) / 255.0

    # Blend 3x4 skinning matrices per vertex
    M = np.zeros((len(uniq), 3, 4), dtype=np.float32)
    for k in range(4):
        M += skin_mats[bones[:, k]] * weights[:, k, None, None]

    out_pos = np.einsum('nij,nj->ni', M[:, :, :3], pos) + M[:, :, 3]
    out_nrm = np.einsum('nij,nj->ni', M[:, :, :3], nrm)
    nl = np.linalg.norm(out_nrm, axis=1, keepdims=True)
    out_nrm = np.where(nl > 1e-6, out_nrm / np.maximum(nl, 1e-6), np.array([[0, 1, 0]], dtype=np.float32))
    tris = inv_idx.reshape(-1, 3)
    return out_pos, out_nrm, ao, uv, tris


def render_mesh_view(pos, nrm, ao, uv, tris, color_rgba, detail_rgba,
                     cam_pos, cam_target, width, height, fov_deg=36.0,
                     tint_mask=False, floor_line=False, bg=(22, 24, 30)):
    """Fast scanline-free tiled/vectorized software z-buffer rasterizer with texture + alpha test + floor grid."""
    cam_pos = np.asarray(cam_pos, dtype=np.float32)
    cam_target = np.asarray(cam_target, dtype=np.float32)
    fwd = cam_target - cam_pos
    fwd /= max(float(np.linalg.norm(fwd)), 1e-6)
    up_w = np.array([0.0, 1.0, 0.0], dtype=np.float32)
    right = np.cross(fwd, up_w)
    right /= max(float(np.linalg.norm(right)), 1e-6)
    up = np.cross(right, fwd)

    # Transform to camera space (+Z into scene for depth)
    rel = pos - cam_pos
    cx = rel @ right
    cy = rel @ up
    cz = rel @ fwd

    f = 0.5 * height / math.tan(math.radians(fov_deg) * 0.5)
    inv_z = 1.0 / np.maximum(cz, 0.05)
    sx = cx * inv_z * f + width * 0.5
    sy = -cy * inv_z * f + height * 0.5

    # Per-vertex shading (front key + cool rim + AO)
    L_key = np.array([0.42, 0.58, 0.70], dtype=np.float32)
    L_key /= np.linalg.norm(L_key)
    L_rim = np.array([-0.55, 0.40, -0.73], dtype=np.float32)
    L_rim /= np.linalg.norm(L_rim)
    ndotl = np.maximum(0.0, (nrm @ L_key) * 0.75 + 0.25)
    rim = np.maximum(0.0, nrm @ L_rim) ** 2 * 0.45
    shade = np.clip((0.28 + 0.82 * ndotl) * (0.45 + 0.55 * ao) + rim, 0.12, 1.35)

    img = np.empty((height, width, 3), dtype=np.uint8)
    img[:, :] = bg
    zbuf = np.full((height, width), 1e9, dtype=np.float32)

    # Optional y=0 floor plane line / subtle shadow grid
    if floor_line:
        # Project horizontal floor line at z = 0, y = 0 and a few reference ticks
        for fz in (-0.35, 0.0, 0.35):
            for x0, x1 in [(-0.7, 0.7)]:
                p0 = np.array([x0, 0.0, fz], dtype=np.float32) - cam_pos
                p1 = np.array([x1, 0.0, fz], dtype=np.float32) - cam_pos
                if p0 @ fwd > 0.1 and p1 @ fwd > 0.1:
                    u0 = (p0 @ right) / (p0 @ fwd) * f + width * 0.5
                    v0 = -(p0 @ up) / (p0 @ fwd) * f + height * 0.5
                    u1 = (p1 @ right) / (p1 @ fwd) * f + width * 0.5
                    v1 = -(p1 @ up) / (p1 @ fwd) * f + height * 0.5
                    steps = max(int(math.hypot(u1 - u0, v1 - v0)) + 1, 2)
                    xs = np.round(np.linspace(u0, u1, steps)).astype(int)
                    ys = np.round(np.linspace(v0, v1, steps)).astype(int)
                    ok = (xs >= 0) & (xs < width) & (ys >= 0) & (ys < height)
                    col = (85, 220, 120) if fz == 0.0 else (48, 56, 68)
                    img[ys[ok], xs[ok]] = col
        # Side-view floor line along Z at x = 0
        p0 = np.array([0.0, 0.0, -0.7], dtype=np.float32) - cam_pos
        p1 = np.array([0.0, 0.0,  0.7], dtype=np.float32) - cam_pos
        if p0 @ fwd > 0.1 and p1 @ fwd > 0.1:
            u0 = (p0 @ right) / (p0 @ fwd) * f + width * 0.5
            v0 = -(p0 @ up) / (p0 @ fwd) * f + height * 0.5
            u1 = (p1 @ right) / (p1 @ fwd) * f + width * 0.5
            v1 = -(p1 @ up) / (p1 @ fwd) * f + height * 0.5
            steps = max(int(math.hypot(u1 - u0, v1 - v0)) + 1, 2)
            xs = np.round(np.linspace(u0, u1, steps)).astype(int)
            ys = np.round(np.linspace(v0, v1, steps)).astype(int)
            ok = (xs >= 0) & (xs < width) & (ys >= 0) & (ys < height)
            img[ys[ok], xs[ok]] = (85, 220, 120)

    # Triangle arrays
    i0, i1, i2 = tris[:, 0], tris[:, 1], tris[:, 2]
    x0, y0, z0 = sx[i0], sy[i0], cz[i0]
    x1, y1, z1 = sx[i1], sy[i1], cz[i1]
    x2, y2, z2 = sx[i2], sy[i2], cz[i2]

    # Signed screen area (CW/CCW); keep double-sided for opacity hair cards (bottom-left: u < 0.5, v > 0.5)
    area = (x1 - x0) * (y2 - y0) - (y1 - y0) * (x2 - x0)
    is_hair = ((uv[i0, 1] > 0.501) & (uv[i0, 0] < 0.499)) | ((uv[i1, 1] > 0.501) & (uv[i1, 0] < 0.499))
    # In screen coords (y down), front-facing CCW in 3D has negative signed area
    keep = (z0 > 0.1) & (z1 > 0.1) & (z2 > 0.1) & (np.abs(area) > 0.15) & ((area < 0) | is_hair)

    ch, cw = color_rgba.shape[:2]
    dh, dw = detail_rgba.shape[:2] if detail_rgba is not None else (1, 1)

    valid_tris = np.where(keep)[0]
    # Sort opaque before hair so alpha cutout looks crisp
    order = np.argsort(is_hair[valid_tris].astype(np.int8))
    valid_tris = valid_tris[order]

    for ti in valid_tris:
        ax, ay, az = float(x0[ti]), float(y0[ti]), float(z0[ti])
        bx, by, bz = float(x1[ti]), float(y1[ti]), float(z1[ti])
        cx_, cy_, cz_ = float(x2[ti]), float(y2[ti]), float(z2[ti])
        ar = float(area[ti])

        minx = max(0, int(math.floor(min(ax, bx, cx_))))
        maxx = min(width - 1, int(math.ceil(max(ax, bx, cx_))))
        miny = max(0, int(math.floor(min(ay, by, cy_))))
        maxy = min(height - 1, int(math.ceil(max(ay, by, cy_))))
        if minx > maxx or miny > maxy:
            continue

        px = np.arange(minx, maxx + 1, dtype=np.float32) + 0.5
        py = np.arange(miny, maxy + 1, dtype=np.float32) + 0.5
        gx, gy = np.meshgrid(px, py)

        inv_ar = 1.0 / ar
        w0 = ((bx - gx) * (cy_ - gy) - (by - gy) * (cx_ - gx)) * inv_ar
        w1 = ((cx_ - gx) * (ay - gy) - (cy_ - gy) * (ax - gx)) * inv_ar
        w2 = 1.0 - w0 - w1

        inside = (w0 >= -1e-4) & (w1 >= -1e-4) & (w2 >= -1e-4)
        if not inside.any():
            continue

        iy, ix = np.where(inside)
        b0, b1, b2 = w0[iy, ix], w1[iy, ix], w2[iy, ix]
        py_i = miny + iy
        px_i = minx + ix

        z = b0 * az + b1 * bz + b2 * cz_
        z_ok = z < zbuf[py_i, px_i]
        if not z_ok.any():
            continue

        py_i, px_i = py_i[z_ok], px_i[z_ok]
        b0, b1, b2 = b0[z_ok], b1[z_ok], b2[z_ok]
        z = z[z_ok]

        v0, v1, v2 = i0[ti], i1[ti], i2[ti]
        tu = np.clip(b0 * uv[v0, 0] + b1 * uv[v1, 0] + b2 * uv[v2, 0], 0.0, 0.9999)
        tv = np.clip(b0 * uv[v0, 1] + b1 * uv[v1, 1] + b2 * uv[v2, 1], 0.0, 0.9999)

        tx = (tu * (cw - 1)).astype(np.int32)
        ty = (tv * (ch - 1)).astype(np.int32)
        rgba = color_rgba[ty, tx]

        if is_hair[ti]:
            a_ok = rgba[:, 3] >= 95
            if not a_ok.any():
                continue
            py_i, px_i = py_i[a_ok], px_i[a_ok]
            b0, b1, b2 = b0[a_ok], b1[a_ok], b2[a_ok]
            z = z[a_ok]
            rgba = rgba[a_ok]
            tu, tv = tu[a_ok], tv[a_ok]

        sh = (b0 * shade[v0] + b1 * shade[v1] + b2 * shade[v2])[:, None]
        rgb = rgba[:, :3].astype(np.float32) * sh

        if tint_mask and detail_rgba is not None:
            dtx = (tu * (dw - 1)).astype(np.int32)
            dty = (tv * (dh - 1)).astype(np.int32)
            mask = detail_rgba[dty, dtx, 3].astype(np.float32)[:, None] / 255.0
            # Blend vivid neon magenta wherever clothing mask > 0 so ANY stray skin pixel pops out!
            neon = np.array([[255.0, 20.0, 210.0]], dtype=np.float32)
            rgb = rgb * (1.0 - 0.65 * mask) + neon * (0.65 * mask)

        zbuf[py_i, px_i] = z
        img[py_i, px_i] = np.clip(rgb, 0, 255).astype(np.uint8)

    return img


def load_crowd_assets(asset_dir):
    with open(os.path.join(asset_dir, 'manifest.json'), 'r', encoding='utf-8') as f:
        manifest = json.load(f)
    with open(os.path.join(asset_dir, 'clips.json'), 'r', encoding='utf-8') as f:
        index = json.load(f)
    manifest.update(fps=index['fps'], clipFile=index['file'], totalFrames=index['totalFrames'], clips=index['clips'])
    with open(os.path.join(asset_dir, manifest['mesh']['file']), 'rb') as f:
        mbuf = f.read()
    vc = manifest['mesh']['vertexCount']
    ioff = manifest['mesh']['indexOffsetBytes']
    ic = manifest['mesh']['indexCount']
    verts = np.frombuffer(mbuf, dtype=VERTEX_DTYPE, count=vc, offset=0)
    indices = np.frombuffer(mbuf, dtype='<u4', count=ic, offset=ioff)
    with open(os.path.join(asset_dir, manifest['clipFile']), 'rb') as f:
        clips_raw = np.frombuffer(f.read(), dtype='<f4').reshape(manifest['totalFrames'], 108)
    return manifest, verts, indices, clips_raw


def draw_label(pil_img, text, xy=(6, 4), color=(235, 240, 250)):
    d = ImageDraw.Draw(pil_img)
    d.rectangle([xy[0] - 2, xy[1] - 1, xy[0] + len(text) * 6 + 6, xy[1] + 13], fill=(10, 12, 18))
    d.text(xy, text, fill=color)


def render_avatar_sheets(asset_dir, out_dir, max_per_sheet=6):
    manifest, verts, indices, clips_raw = load_crowd_assets(asset_dir)
    os.makedirs(out_dir, exist_ok=True)
    # Use frame 0 of first idle clip (or first clip) as relaxed standing pose for preview
    idle_idx = next((i for i, c in enumerate(manifest['clips']) if 'idle' in c['tags']), 0)
    idle_row = clips_raw[manifest['clips'][idle_idx]['firstFrame']]
    parents = manifest['parents']

    # 8 columns per avatar row: Front, Side, Face Close-up, Mask Check, LOD0, LOD1, LOD2, LOD3
    tile_w, tile_h = 200, 280
    cols = 8
    avatars = manifest['avatars']
    saved = []

    for chunk_idx in range(0, len(avatars), max_per_sheet):
        chunk = avatars[chunk_idx:chunk_idx + max_per_sheet]
        sheet = Image.new('RGB', (cols * tile_w, len(chunk) * tile_h), (16, 18, 24))
        for r, av in enumerate(chunk):
            # Downsample textures to 1024/512 in memory for blazing fast software rasterization
            col_arr = np.asarray(Image.open(os.path.join(asset_dir, av['colorMap'])).convert('RGBA').resize((1024, 1024), Image.BILINEAR))
            det_arr = np.asarray(Image.open(os.path.join(asset_dir, av['detailMap'])).convert('RGBA').resize((512, 512), Image.BILINEAR))
            skin_mats, _ = eval_skin_matrices(av, parents, idle_row)
            h = float(av['height'])
            mid_y = h * 0.50

            # LOD0 mesh in standing pose
            l0 = av['lods'][0]
            p0, n0, a0, u0, t0 = skin_mesh(verts, indices[l0['firstIndex']:l0['firstIndex'] + l0['indexCount']], skin_mats)

            views = [
                ('Front',    [0.0, mid_y, 3.0],  [0.0, mid_y, 0.0],  36, False, True,  (p0, n0, a0, u0, t0)),
                ('Side',     [3.0, mid_y, 0.0],  [0.0, mid_y, 0.0],  36, False, True,  (p0, n0, a0, u0, t0)),
                ('Face',     [0.08, h - 0.14, 0.72], [0.0, h - 0.16, 0.0], 34, False, False, (p0, n0, a0, u0, t0)),
                ('MaskChk',  [0.0, mid_y, 3.0],  [0.0, mid_y, 0.0],  36, True,  False, (p0, n0, a0, u0, t0)),
            ]
            for li in range(4):
                ld = av['lods'][li]
                pl, nl, al, ul, tl = skin_mesh(verts, indices[ld['firstIndex']:ld['firstIndex'] + ld['indexCount']], skin_mats)
                views.append((f'LOD{li} ({ld["indexCount"]//3})', [0.45, mid_y, 2.95], [0.0, mid_y, 0.0], 36, False, False, (pl, nl, al, ul, tl)))

            for c, (lbl, cp, ct, fov, tmask, fline, mdata) in enumerate(views):
                img_np = render_mesh_view(*mdata, col_arr, det_arr, cp, ct, tile_w, tile_h, fov, tmask, fline)
                tile = Image.fromarray(img_np)
                tag = f"{av['id']} {lbl}" if c == 0 else lbl
                draw_label(tile, tag)
                sheet.paste(tile, (c * tile_w, r * tile_h))

        out_path = os.path.join(out_dir, f'avatars_{chunk_idx // max_per_sheet + 1:02d}.jpg')
        sheet.save(out_path, quality=86)
        saved.append(out_path)
        print(f"SAVED {out_path}")
    return saved



def strip_view(mesh, texture, axis, paths, frame):
    """Orthographic small-mesh painter. Draw supersampled, far to near."""
    pos, nrm, ao, uv, tris = mesh
    scale = 114
    def project(points):
        return np.stack([133+scale*points[..., axis], 283-scale*points[..., 1]], axis=-1)
    tile = Image.new('RGB', (266, 294), (22, 27, 36) if frame % 16 else (33, 41, 54))
    d = ImageDraw.Draw(tile)
    d.line((0, 284, 266, 284), fill=(95, 124, 126), width=2)
    z = pos[:, 2 if axis == 0 else 0] * (1 if axis == 0 else -1)
    light = (.61+.34*np.maximum(0, nrm @ [.46, .69, .55])+.23*np.maximum(0, -nrm[:, 0]))*(.58+.42*ao)
    u, v = np.clip(uv*(len(texture)-1), 0, len(texture)-1).astype(int).T
    colors = texture[v, u]
    rgb = np.clip((colors[:, :3]*light[:, None])[tris].mean(1), 0, 255).astype(np.uint8)
    visible = colors[tris, 3].max(1)>72
    polygon = project(pos)[tris].reshape(-1, 6).astype(int)
    for j in np.argsort(z[tris].mean(1)):
        if visible[j]:
            d.polygon(polygon[j].tolist(), fill=tuple(rgb[j].tolist()))
    for i, col in zip((9, 15, 0), ('#61eff8', '#fe966c', '#befb7a')):
        pts = project(paths[:, i])
        if frame in (0, 16, 32):
            d.line(pts.ravel().tolist(), fill=col, width=2)
        x, y = pts[frame]
        d.ellipse((x-4, y-4, x+4, y+4), fill=col)
    return tile.resize((133, 147), Image.Resampling.LANCZOS)


def render_clip_sheets(asset_dir, out_dir, clips_per_sheet=6, pages=None):
    m, verts, idx, rows = load_crowd_assets(asset_dir)
    os.makedirs(out_dir, exist_ok=True)
    people = {sex: next(a for a in m['avatars'] if a['sex']==sex) for sex in 'fm'}
    textures = {sex: np.asarray(Image.open(os.path.join(asset_dir, a['colorMap'])).convert('RGBA').resize((512, 512)))
                for sex, a in people.items()}
    for start in range(0, len(m['clips']), clips_per_sheet):
        page = start//clips_per_sheet+1
        if pages and page not in pages:
            continue
        chunk = m['clips'][start:start+clips_per_sheet]
        sheet = Image.new('RGB', (17*133, len(chunk)*318), (12, 17, 24))
        d = ImageDraw.Draw(sheet)
        for n, cl in enumerate(chunk):
            sex = cl['sex'] if cl['sex']!='any' else 'fm'[n%2]
            av = people[sex]
            lod = av['lods'][2]
            indices = idx[lod['firstIndex']:lod['firstIndex']+lod['indexCount']]
            begin = cl['firstFrame']
            poses = [eval_skin_matrices(av, m['parents'], row) for row in rows[begin:begin+cl['frames']]]
            paths = np.stack([p for _, p in poses])
            y = n*318
            d.text((9, y+5), f"{cl['name']}    /    {', '.join(cl['tags'])}    /    {cl['energy']:.2f}    /    {sex}      |      0 - 2 beats    /    whole loop trails on kicks", '#dbe3ef')
            for j, (label, col) in enumerate(zip(('LEFT', 'RIGHT', 'PELVIS'), ('#61eff8', '#fe966c', '#befb7a'))):
                d.text((1500+j*72, y+5), label, col)
            extra = [48, 64, 88, 112]
            for j, frame in enumerate(extra):
                d.text(((j+13)*133+6,y+5), f'beat {frame/16:g}', '#b5cfe4')
            for k, frame in enumerate([*np.rint(np.linspace(0, 32, 13)).astype(int), *extra]):
                mesh = skin_mesh(verts, indices, poses[frame][0])
                for axis in (0, 2):
                    tile = strip_view(mesh, textures[sex], axis, paths, frame)
                    sheet.paste(tile, (133*k, y+24+(147 if axis else 0)))
        path = os.path.join(out_dir, f'clips_{page:02d}.jpg')
        sheet.save(path, quality=82)
        print('Saved', path, flush=True)


if __name__ == '__main__':
    ap = argparse.ArgumentParser()
    ap.add_argument('--dir', default='public/assets/crowd')
    ap.add_argument('--out', default='tools/crowd/preview')
    ap.add_argument('--mode', choices=['all', 'avatars', 'clips'], default='clips')
    ap.add_argument('--pages', type=int, nargs='+')
    args = ap.parse_args()
    if args.mode in ('all', 'avatars'):
        render_avatar_sheets(args.dir, args.out)
    if args.mode in ('all', 'clips'):
        render_clip_sheets(args.dir, args.out, pages=args.pages)
