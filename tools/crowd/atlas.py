"""
Builds 2048x2048 color-XX.webp (sRGB + hair alpha) and 1024x1024 detail-XX.webp
(linear: RG=normal xy, B=roughness, A=clothing recolor mask) from Rocketbox TGAs
and the UV diagnostics saved by avatar_export.py.
"""
import glob
import io
import os
import numpy as np
from PIL import Image, ImageDraw
from scipy import ndimage

from pack import write_atomic


# roughness in the head quadrant of the detail atlas: skin stays below the first value, hair has exactly the second one
HEAD_SKIN_MAX_ROUGHNESS = 0.56
HAIR_ROUGHNESS = 0.82


def srgb_to_lab(rgb_u8):
    """Convert HxWx3 uint8 sRGB image to CIE L*a*b* float32."""
    rgb = rgb_u8.astype(np.float32) / 255.0
    lin = np.where(rgb <= 0.04045, rgb / 12.92, ((rgb + 0.055) / 1.055) ** 2.4)
    # sRGB D65 -> XYZ
    x = lin[..., 0] * 0.4124564 + lin[..., 1] * 0.3575761 + lin[..., 2] * 0.1804375
    y = lin[..., 0] * 0.2126729 + lin[..., 1] * 0.7151522 + lin[..., 2] * 0.0721750
    z = lin[..., 0] * 0.0193339 + lin[..., 1] * 0.1191920 + lin[..., 2] * 0.9503041
    x /= 0.95047
    z /= 1.08883
    eps = 216.0 / 24389.0
    kappa = 24389.0 / 27.0

    def f(t):
        return np.where(t > eps, np.cbrt(np.maximum(t, 0.0)), (kappa * t + 16.0) / 116.0)

    fx, fy, fz = f(x), f(y), f(z)
    L = 116.0 * fy - 16.0
    a = 500.0 * (fx - fy)
    b = 200.0 * (fy - fz)
    return np.stack([L, a, b], axis=-1)


def dilate_rgb_from_mask(rgb_arr, valid_mask, max_dist=12):
    """Fill pixels where valid_mask is False with the nearest valid pixel color (prevents mipmap halos)."""
    if valid_mask.all() or not valid_mask.any():
        return rgb_arr
    dist, idx = ndimage.distance_transform_edt(~valid_mask, return_indices=True)
    filled = rgb_arr[idx[0], idx[1]]
    out = rgb_arr.copy()
    apply_mask = (~valid_mask) & (dist <= max_dist)
    out[apply_mask] = filled[apply_mask]
    return out


def find_texture(tex_dir, kind, suffix):
    """Locate Rocketbox texture matching *_{kind}_{suffix}.tga (case-insensitive)."""
    pats = [
        os.path.join(tex_dir, f"*_{kind}_{suffix}.tga"),
        os.path.join(tex_dir, f"*_{kind}_{suffix}.png"),
    ]
    for p in pats:
        hits = glob.glob(p)
        if hits:
            return hits[0]
    # Case-insensitive fallback
    target = f"_{kind}_{suffix}."
    for fn in sorted(os.listdir(tex_dir)):
        if target in fn.lower():
            return os.path.join(tex_dir, fn)
    return None


def save_webp(rgba, path, quality):
    """Atomic, because the running app may read the old file at this moment."""
    buf = io.BytesIO()
    Image.fromarray(rgba, mode='RGBA').save(buf, format='WEBP', quality=quality, method=5, exact=True)
    write_atomic(path, buf.getvalue())


def polish_albedo(rgb_u8, valid_mask, tuning):
    """
    Gentle, natural exposure & contrast polish so dark or washed-out Rocketbox
    textures look rich and realistic under club lighting without altering ethnicity.
    """
    arr = rgb_u8.astype(np.float32) / 255.0
    gain = float(tuning.get('gain', 1.0))
    gamma = float(tuning.get('gamma', 1.0))
    sat = float(tuning.get('sat', 1.06))
    black_lift = float(tuning.get('black_floor', 0.0))

    if black_lift > 0.0:
        arr = np.clip((arr - black_lift) / max(1e-4, 1.0 - black_lift), 0.0, 1.0)
    if gamma != 1.0:
        arr = np.power(np.clip(arr, 0.0, 1.0), gamma)
    if gain != 1.0:
        arr = np.clip(arr * gain, 0.0, 1.0)
    if sat != 1.0:
        lum = arr[..., 0:1] * 0.2126 + arr[..., 1:2] * 0.7152 + arr[..., 2:3] * 0.0722
        arr = np.clip(lum + (arr - lum) * sat, 0.0, 1.0)

    out = np.round(arr * 255.0).astype(np.uint8)
    # Keep invalid background black before dilation
    out[~valid_mask] = 0
    return out


def whiten_teeth(head_rgb):
    """The source teeth are painted for a closed mouth, far too dark for a laugh. Same place in every Rocketbox head texture."""
    h, w = head_rgb.shape[:2]
    out = head_rgb.copy()
    y0, y1, x1 = int(0.73 * h), int(0.89 * h), int(0.15 * w)
    area = out[y0:y1, :x1].astype(np.float32)
    # teeth are the only bright texels between the gums
    tooth = np.clip((area[..., 1] - 45.0) / 45.0, 0.0, 1.0)[..., None]
    out[y0:y1, :x1] = np.clip(area * (1.0 - tooth) + np.minimum(area * 1.75, [236, 226, 208]) * tooth, 0, 255).astype(np.uint8)
    return out


def uv_islands(tris_uv):
    """Island id per triangle: triangles that share a UV corner belong together."""
    keys = np.round(np.asarray(tris_uv) * 8192).astype(np.int64)
    flat = keys[..., 0] * 100003 + keys[..., 1]
    _, corner = np.unique(flat.ravel(), return_inverse=True)
    corner = corner.reshape(-1, 3)
    parent = np.arange(corner.max() + 1)

    def find(i):
        while parent[i] != i:
            parent[i] = parent[parent[i]]
            i = parent[i]
        return i

    for a, b, c in corner:
        ra, rb, rc = find(a), find(b), find(c)
        parent[rb] = ra
        parent[find(rc)] = ra
    roots = np.array([find(c[0]) for c in corner])
    _, ids = np.unique(roots, return_inverse=True)
    return ids


def drop_small(mask, min_px):
    """Remove connected specks smaller than min_px."""
    labels, n = ndimage.label(mask)
    if n == 0:
        return mask
    keep = np.bincount(labels.ravel()) >= min_px
    keep[0] = False
    return keep[labels]


def fill_small_holes(mask, area, max_px):
    """Close holes up to max_px, only inside area."""
    return mask | (area & ~mask & ~drop_small(area & ~mask, max_px + 1))


def compute_clothing_mask(body_rgb_512, head_rgb_512, face_uvs, body_tris_uv, body_tris_zone, tuning):
    """
    512x512 float mask for the body quadrant: 1 = clothing that may be recoloured, 0 = skin, hands, neck, shoes. Second result: skin.
    Decided per UV island: an island is a garment, a shoe, a hand or a mixed piece (torso with a neckline). Only mixed pieces keep
    a skin border, everything else is filled completely, because a single unmasked texel shows up as a white dash on black cloth.
    """
    size = 512

    # --- skin colour of this person, from cheeks and nose
    head_lab = srgb_to_lab(head_rgb_512)
    body_lab = srgb_to_lab(body_rgb_512)
    samples = np.zeros((0, 3), dtype=np.float32)
    if len(face_uvs) > 10:
        xs = np.clip(np.round(face_uvs[:, 0] * (size - 1)).astype(int), 0, size - 1)
        ys = np.clip(np.round(face_uvs[:, 1] * (size - 1)).astype(int), 0, size - 1)
        ok = head_rgb_512[ys, xs].max(axis=1) > 15
        samples = head_lab[ys[ok], xs[ok]]
    if len(samples) < 10:
        patch = head_lab[120:200, 210:300].reshape(-1, 3)
        samples = patch[patch[:, 0] > 8]

    # --- islands
    islands = uv_islands(body_tris_uv)
    img = Image.new('I', (size, size), 0)
    draw = ImageDraw.Draw(img)
    for tri, isl in zip(body_tris_uv, islands):
        draw.polygon([(float(u) * (size - 1), float(v) * (size - 1)) for u, v in tri], fill=int(isl) + 1)
    island_map = np.asarray(img)
    covered = island_map > 0
    hand_share = np.zeros(islands.max() + 2)
    foot_share = np.zeros(islands.max() + 2)
    for isl in range(islands.max() + 1):
        zone = body_tris_zone[islands == isl]
        hand_share[isl + 1] = (zone[:, 0] > 0.5).mean()
        foot_share[isl + 1] = ((zone[:, 1] > 0.5) | (zone[:, 3] < 0.09)).mean()

    # hands on their own or on an arm island: also use their colour as skin reference
    hand_img = Image.new('L', (size, size), 0)
    neck_img = Image.new('L', (size, size), 0)
    dh, dn = ImageDraw.Draw(hand_img), ImageDraw.Draw(neck_img)
    for tri, z in zip(body_tris_uv, body_tris_zone):
        pts = [(float(u) * (size - 1), float(v) * (size - 1)) for u, v in tri]
        if z[0] > 0.6:
            dh.polygon(pts, fill=255)
        if z[2] > 0.45:
            dn.polygon(pts, fill=255)
    hand_mask = np.asarray(hand_img) > 127
    neck_mask = np.asarray(neck_img) > 127
    med = np.median(samples, axis=0)
    hand_px = hand_mask & (body_rgb_512.max(axis=-1) > 12)
    if hand_px.sum() > 80:
        h_lab = body_lab[hand_px]
        d = np.hypot(h_lab[:, 1] - med[1], h_lab[:, 2] - med[2])
        if float(np.median(d)) < 14.0:  # otherwise gloves
            samples = np.concatenate([samples, h_lab[d < 18.0]], axis=0)
    med = np.median(samples, axis=0)
    spread = np.maximum(np.percentile(np.abs(samples - med), 85, axis=0), [7.0, 3.2, 3.8])

    # --- which texels look like skin
    k = float(tuning.get('skin_thresh', 1.0))
    smooth_lab = ndimage.gaussian_filter(body_lab, sigma=(1.2, 1.2, 0))
    d_l = smooth_lab[..., 0] - med[0]
    # shaded skin gets darker much more often than lighter
    n_l = np.where(d_l < 0, -d_l / (spread[0] * 2.6 + 10.0), d_l / (spread[0] * 2.0 + 7.0))
    n_ab = np.hypot((smooth_lab[..., 1] - med[1]) / (spread[1] * 2.2 + 3.5), (smooth_lab[..., 2] - med[2]) / (spread[2] * 2.2 + 4.2))
    looks_skin = covered & (n_ab < 1.25 * k) & (n_l < 1.35 * k) & (not tuning.get('covered_body', False))
    # skin on a body is always a large patch. Reddish stripes, seams and leather grain are small
    looks_skin = drop_small(ndimage.binary_opening(looks_skin, iterations=2), 500)
    looks_skin = fill_small_holes(looks_skin, covered, 700)

    # a triangle that belongs to the hand can reach into the cuff: only bare skin and whole hands count, so the sleeve ends where it is painted
    hand_islands = np.isin(island_map, np.nonzero(hand_share > 0.6)[0])
    hand_mask &= looks_skin | hand_islands

    # --- decide per island
    cloth = np.zeros((size, size), dtype=bool)
    keep_skin = np.zeros((size, size), dtype=bool)
    shoes = np.zeros((size, size), dtype=bool)
    for isl in range(1, islands.max() + 2):
        area = island_map == isl
        px = int(area.sum())
        if foot_share[isl] > 0.6:
            shoes |= area
            continue
        if px < 24 or hand_share[isl] > 0.6:
            continue
        share = float((area & looks_skin).sum()) / px
        if share < 0.06:
            cloth |= area
        elif share < 0.97:
            cloth |= area & ~looks_skin
            keep_skin |= area & looks_skin
    for u0, v0, u1, v1 in tuning.get('exclude_uv_boxes', []):
        cloth[int(v0 * size):int(v1 * size) + 1, int(u0 * size):int(u1 * size) + 1] = False
    for u0, v0, u1, v1 in tuning.get('include_uv_boxes', []):
        cloth[int(v0 * size):int(v1 * size) + 1, int(u0 * size):int(u1 * size) + 1] = True
    cloth &= covered & ~hand_mask & ~(neck_mask & looks_skin)
    cloth = drop_small(cloth, 60)
    cloth = fill_small_holes(cloth, covered & ~hand_mask, 220)
    # bleed over the island borders so that mipmaps never mix in unmasked background, then stay one texel off the skin
    cloth = cloth | (ndimage.binary_dilation(cloth, iterations=5) & ~covered)
    cloth &= ~ndimage.binary_dilation(keep_skin | hand_mask, iterations=1)
    # what is neither garment nor shoe is skin, highlights and moles included
    skin = ~cloth & (~shoes | (looks_skin & covered))
    recolor = np.zeros_like(cloth) if tuning.get('no_recolor', False) else cloth
    return ndimage.gaussian_filter(recolor.astype(np.float32), sigma=0.7), ndimage.gaussian_filter(skin.astype(np.float32), sigma=0.7)


def compute_hair_mask(head_rgb_512, face_uvs, head_tris_uv, head_tris_pos, eyes):
    """
    512x512 float mask for the head quadrant, 1 = hair painted on the scalp. Colour alone fails (dark skin, blond hair, shaded cheeks),
    so the 3D position of each texel decides first: the front of the face can only be hair where a dark or blond strand covers it.
    """
    size = 512
    pos_map = np.zeros((size, size, 3), dtype=np.float32)
    seen = np.zeros((size, size), dtype=bool)
    ys, xs = np.mgrid[0:size, 0:size]
    for uv, p in zip(head_tris_uv * (size - 1), head_tris_pos):
        x0, y0 = np.maximum(np.floor(uv.min(axis=0)).astype(int) - 1, 0)
        x1, y1 = np.minimum(np.ceil(uv.max(axis=0)).astype(int) + 2, size)
        a, b, c = uv
        det = (b[1] - c[1]) * (a[0] - c[0]) + (c[0] - b[0]) * (a[1] - c[1])
        if abs(det) < 1e-6 or x1 <= x0 or y1 <= y0:
            continue
        gx, gy = xs[y0:y1, x0:x1], ys[y0:y1, x0:x1]
        w0 = ((b[1] - c[1]) * (gx - c[0]) + (c[0] - b[0]) * (gy - c[1])) / det
        w1 = ((c[1] - a[1]) * (gx - c[0]) + (a[0] - c[0]) * (gy - c[1])) / det
        w2 = 1 - w0 - w1
        inside = (w0 >= -0.05) & (w1 >= -0.05) & (w2 >= -0.05)
        pos_map[y0:y1, x0:x1][inside] = (w0[..., None] * p[0] + w1[..., None] * p[1] + w2[..., None] * p[2])[inside]
        seen[y0:y1, x0:x1] |= inside

    lab = ndimage.gaussian_filter(srgb_to_lab(head_rgb_512), sigma=(1.5, 1.5, 0))
    fx = np.clip(np.round(face_uvs[:, 0] * (size - 1)).astype(int), 0, size - 1)
    fy = np.clip(np.round(face_uvs[:, 1] * (size - 1)).astype(int), 0, size - 1)
    skin_ref = np.median(lab[fy, fx], axis=0)

    eye_y, eye_z = float(eyes[:, 1].mean()), float(eyes[:, 2].mean())
    up = pos_map[..., 1] - eye_y      # metres above the eyes
    back = eye_z - pos_map[..., 2]    # metres behind the eyes
    # crown and back of the head are certainly hair: their colour is the hair reference
    sure_hair = seen & ((up > 0.085) | ((back > 0.12) & (up > -0.02)))
    if sure_hair.sum() < 200:
        return np.zeros((size, size), dtype=np.float32)
    hair_ref = np.median(lab[sure_hair], axis=0)
    d_skin = np.linalg.norm((lab - skin_ref) * [0.8, 1.6, 1.2], axis=-1)
    d_hair = np.linalg.norm((lab - hair_ref) * [0.8, 1.6, 1.2], axis=-1)
    like_hair = d_skin / np.maximum(d_skin + d_hair, 1e-3)  # 0 = skin colour, 1 = hair colour
    # prior from the position: crown 0.9, temples 0.5, front of the face and neck 0.1
    high = np.clip((up - 0.035) / 0.05, 0, 1)
    rear = np.clip((back - 0.03) / 0.07, 0, 1) * np.clip((up + 0.075) / 0.05, 0, 1)
    prior = 0.12 + 0.78 * np.maximum(high, rear)
    face_front = (np.abs(pos_map[..., 0]) < 0.055) & (up < 0.03) & (back < 0.03)
    prior[face_front] = 0.02
    score = like_hair * 0.62 + prior * 0.38
    hair = seen & (score > 0.52)
    # ponytails, buns and curls have their own islands in the lower part of the texture
    pieces = seen & (ys > 0.68 * size) & (xs > 0.4 * size) & (d_hair < d_skin * 1.4)
    hair = fill_small_holes(drop_small(hair | pieces, 150), seen & ~face_front, 1500)
    # separate hair pieces (ponytail, curls) sit far behind or below: small islands that match the hair colour well
    hair |= ~seen & (d_hair < d_skin * 0.7) & (head_rgb_512.max(axis=-1) > 6)
    hair = hair | (ndimage.binary_dilation(hair, iterations=4) & ~seen)
    return ndimage.gaussian_filter(hair.astype(np.float32), sigma=1.5)


def build_avatar_atlases(tex_dir, npz_path, out_color_webp, out_detail_webp, tuning=None):
    """Build 2048px color WebP and 1024px detail WebP for one avatar."""
    tuning = tuning or {}
    npz = np.load(npz_path)
    face_uvs = npz['face_uvs']
    body_tris_uv = npz['body_tris_uv']
    body_tris_zone = npz['body_tris_zone']

    p_body_c = find_texture(tex_dir, 'body', 'color')
    p_body_n = find_texture(tex_dir, 'body', 'normal')
    p_body_s = find_texture(tex_dir, 'body', 'specular')
    p_head_c = find_texture(tex_dir, 'head', 'color')
    p_head_n = find_texture(tex_dir, 'head', 'normal')
    p_head_s = find_texture(tex_dir, 'head', 'specular')
    p_opac_c = find_texture(tex_dir, 'opacity', 'color')
    # Optional extra material (hat or security equipment) packed into bottom-right quadrant
    extra_kind = None
    for cand in ('hat', 'equipment'):
        if find_texture(tex_dir, cand, 'color'):
            extra_kind = cand
            break
    p_extra_c = find_texture(tex_dir, extra_kind, 'color') if extra_kind else None
    p_extra_n = find_texture(tex_dir, extra_kind, 'normal') if extra_kind else None
    p_extra_s = find_texture(tex_dir, extra_kind, 'specular') if extra_kind else None

    if not p_body_c or not p_head_c:
        raise FileNotFoundError(f"Missing body/head color TGA in {tex_dir}")

    # Load and resize to 1024x1024 quadrants for 2048x2048 color atlas
    body_c = np.asarray(Image.open(p_body_c).convert('RGB').resize((1024, 1024), Image.LANCZOS))
    head_c = np.asarray(Image.open(p_head_c).convert('RGB').resize((1024, 1024), Image.LANCZOS))

    body_valid = body_c.max(axis=-1) > 4
    head_valid = head_c.max(axis=-1) > 4

    # Auto subtle exposure check on face skin: lift only if severely murky (e.g. max channel < 180 on whole head)
    # while keeping genuine dark skin natural!
    head_max99 = float(np.percentile(head_c[head_valid], 99.2)) if head_valid.any() else 255.0
    auto_tuning = dict(tuning)
    if 'gain' not in auto_tuning and head_max99 < 175.0:
        auto_tuning['gain'] = min(1.22, 195.0 / max(head_max99, 80.0))

    body_c = polish_albedo(body_c, body_valid, auto_tuning)
    head_c = polish_albedo(head_c, head_valid, auto_tuning)
    body_c = dilate_rgb_from_mask(body_c, body_valid, max_dist=14)
    head_c = dilate_rgb_from_mask(whiten_teeth(head_c), head_valid, max_dist=14)

    # Opacity (hair cards) RGBA
    if p_opac_c:
        op_im = Image.open(p_opac_c).convert('RGBA').resize((1024, 1024), Image.LANCZOS)
        op_arr = np.asarray(op_im).copy()
        op_rgb = op_arr[..., :3]
        op_a = op_arr[..., 3]
        hair_valid = op_a > 24
        if hair_valid.any():
            # Apply same gain/gamma to hair so it matches head hair base
            op_rgb = polish_albedo(op_rgb, hair_valid, auto_tuning)
            # Dilate hair strand color into transparent pixels so WebP/mipmaps have zero black halos!
            op_rgb = dilate_rgb_from_mask(op_rgb, hair_valid, max_dist=28)
        op_arr[..., :3] = op_rgb
        op_arr[..., 3] = op_a
    else:
        op_arr = np.zeros((1024, 1024, 4), dtype=np.uint8)

    # Assemble 2048x2048 RGBA color atlas (v=0 is top!)
    color_atlas = np.zeros((2048, 2048, 4), dtype=np.uint8)
    # Top-left: body (alpha = 255)
    color_atlas[0:1024, 0:1024, :3] = body_c
    color_atlas[0:1024, 0:1024, 3] = 255
    # Top-right: head (alpha = 255)
    color_atlas[0:1024, 1024:2048, :3] = head_c
    color_atlas[0:1024, 1024:2048, 3] = 255
    # Bottom-left: opacity (hair cards with alpha)
    color_atlas[1024:2048, 0:1024, :] = op_arr
    # Bottom-right: optional extra material (hat/equipment) or solid black
    if p_extra_c:
        ex_c = np.asarray(Image.open(p_extra_c).convert('RGB').resize((1024, 1024), Image.LANCZOS))
        ex_valid = ex_c.max(axis=-1) > 4
        ex_c = polish_albedo(ex_c, ex_valid, auto_tuning)
        ex_c = dilate_rgb_from_mask(ex_c, ex_valid, max_dist=14)
        color_atlas[1024:2048, 1024:2048, :3] = ex_c
    color_atlas[1024:2048, 1024:2048, 3] = 255

    os.makedirs(os.path.dirname(out_color_webp), exist_ok=True)
    save_webp(color_atlas, out_color_webp, int(tuning.get('color_quality', 88)))

    # --- Build 1024x1024 Detail Atlas ---
    # R, G = tangent-space normal xy; B = roughness; A = clothing recolor mask (0 on skin/hair/face)
    body_512 = np.asarray(Image.fromarray(body_c).resize((512, 512), Image.LANCZOS))
    head_512 = np.asarray(Image.fromarray(head_c).resize((512, 512), Image.LANCZOS))

    cloth_mask, body_skin = compute_clothing_mask(
        body_512, head_512, face_uvs, body_tris_uv, body_tris_zone, tuning
    )

    def load_rg_normal(path):
        if not path:
            return np.full((512, 512, 2), 128, dtype=np.uint8)
        arr = np.asarray(Image.open(path).convert('RGB').resize((512, 512), Image.LANCZOS))
        return arr[..., :2]

    def load_spec(path):
        if not path:
            return np.full((512, 512), 0.08, dtype=np.float32)
        arr = np.asarray(Image.open(path).convert('L').resize((512, 512), Image.LANCZOS), dtype=np.float32) / 255.0
        return arr

    body_n_rg = load_rg_normal(p_body_n)
    head_n_rg = load_rg_normal(p_head_n)
    body_spec = load_spec(p_body_s)
    head_spec = load_spec(p_head_s)

    # Convert Rocketbox specular to physically plausible PBR roughness
    # Skin: ~0.42..0.56 (catches subtle club specular rim); Fabric: ~0.72..0.88 (matte unless glossy spec)
    # The specular maps are noisy, so they are blurred: a hard step in gloss looks like a patch of paint on the skin
    body_spec = ndimage.gaussian_filter(body_spec, 1.5)
    head_spec_soft = ndimage.gaussian_filter(head_spec, 3.0)
    body_rough = np.clip(0.84 - 0.55 * body_spec, 0.25, 0.92) * (1.0 - body_skin) + np.clip(0.54 - 0.20 * body_spec, 0.40, 0.56) * body_skin
    head_rough = np.clip(0.52 - 0.22 * head_spec_soft, 0.36, 0.54)
    # eyeballs are wet, their place is the same in every Rocketbox head texture
    head_rough[int(0.86 * 512):, int(0.20 * 512):int(0.38 * 512)] = 0.14
    # Painted hair gets a roughness that no skin texel reaches. The crowd shader uses it to tell hair from skin in the head quadrant
    head_rough = np.minimum(head_rough, HEAD_SKIN_MAX_ROUGHNESS)
    is_head = (npz['lod0_uv'][:, 0] > 0.5) & (npz['lod0_uv'][:, 1] < 0.5)
    tris = npz['lod0_indices'].reshape(-1, 3)
    tris = tris[is_head[tris].all(axis=1)]
    head_uv = (npz['lod0_uv'][tris] - [0.5, 0.0]) * 2.0
    hair = compute_hair_mask(head_512, face_uvs, head_uv, npz['lod0_pos'][tris], npz['eyes'])
    if tuning.get('no_hair', False):
        hair[:] = 0.0
    hair[int(tuning.get('no_hair_below', 1.0) * 512):] = 0.0
    head_rough = head_rough * (1.0 - hair) + HAIR_ROUGHNESS * hair

    detail_atlas = np.zeros((1024, 1024, 4), dtype=np.uint8)
    # Top-left: body
    detail_atlas[0:512, 0:512, 0:2] = body_n_rg
    detail_atlas[0:512, 0:512, 2] = np.round(body_rough * 255.0).astype(np.uint8)
    detail_atlas[0:512, 0:512, 3] = np.round(cloth_mask * 255.0).astype(np.uint8)
    # Top-right: head (clothing mask strictly 0!)
    detail_atlas[0:512, 512:1024, 0:2] = head_n_rg
    detail_atlas[0:512, 512:1024, 2] = np.round(head_rough * 255.0).astype(np.uint8)
    detail_atlas[0:512, 512:1024, 3] = 0
    # Bottom-left: opacity hair (neutral normal, ~0.58 roughness, clothing mask strictly 0!)
    detail_atlas[512:1024, 0:512, 0] = 128
    detail_atlas[512:1024, 0:512, 1] = 128
    detail_atlas[512:1024, 0:512, 2] = 148
    detail_atlas[512:1024, 0:512, 3] = 0
    # Bottom-right: optional extra material normal/roughness or constant neutral
    if p_extra_c:
        ex_n_rg = load_rg_normal(p_extra_n)
        ex_spec = load_spec(p_extra_s)
        ex_rough = np.clip(0.75 - 0.50 * ex_spec, 0.22, 0.90)
        detail_atlas[512:1024, 512:1024, 0:2] = ex_n_rg
        detail_atlas[512:1024, 512:1024, 2] = np.round(ex_rough * 255.0).astype(np.uint8)
        detail_atlas[512:1024, 512:1024, 3] = 0
    else:
        detail_atlas[512:1024, 512:1024, 0] = 128
        detail_atlas[512:1024, 512:1024, 1] = 128
        detail_atlas[512:1024, 512:1024, 2] = 200
        detail_atlas[512:1024, 512:1024, 3] = 0

    save_webp(detail_atlas, out_detail_webp, int(tuning.get('detail_quality', 95)))

    return {
        'color_kb': os.path.getsize(out_color_webp) / 1024.0,
        'detail_kb': os.path.getsize(out_detail_webp) / 1024.0,
        'cloth_pct': float((cloth_mask > 0.5).mean() * 100.0),
    }
