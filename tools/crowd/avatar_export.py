"""
Blender 5.1 headless script: converts Rocketbox avatar FBXs into canonical 26-bone
4-LOD intermediate packages (.npz + .json) ready for atlas generation and packing.

Invoked via:
  "C:\\Program Files\\Blender Foundation\\Blender 5.1\\blender.exe" -b -P tools/crowd/avatar_export.py -- <config.json>
"""
import json
import math
import os
import sys
import bpy
import bmesh
import numpy as np
from mathutils import Vector, Matrix
from mathutils.bvhtree import BVHTree

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import faces  # noqa: E402  (needs the path above, Blender does not add the script's folder)

CROWD_BONES = [
    'pelvis', 'spine', 'spine1', 'spine2', 'neck', 'head',
    'clavicleL', 'upperArmL', 'forearmL', 'handL', 'fingersL', 'fingerTipsL',
    'clavicleR', 'upperArmR', 'forearmR', 'handR', 'fingersR', 'fingerTipsR',
    'thighL', 'calfL', 'footL', 'toeL',
    'thighR', 'calfR', 'footR', 'toeR',
]
BONE_INDEX = {name: i for i, name in enumerate(CROWD_BONES)}
CROWD_PARENTS = [-1, 0, 1, 2, 3, 4, 3, 6, 7, 8, 9, 10, 3, 12, 13, 14, 15, 16, 0, 18, 19, 20, 0, 22, 23, 24]

# Direct Rocketbox Bip01 -> CrowdBone mapping. Any unlisted bone walks up its FBX parent chain.
EXACT_BONE_MAP = {
    'Bip01 Pelvis': 'pelvis',
    'Bip01 Spine': 'spine',
    'Bip01 Spine1': 'spine1',
    'Bip01 Spine2': 'spine2',
    'Bip01 Neck': 'neck',
    'Bip01 Head': 'head',
    'Bip01 L Clavicle': 'clavicleL',
    'Bip01 L UpperArm': 'upperArmL',
    'Bip01 L Forearm': 'forearmL',
    'Bip01 L Hand': 'handL',
    'Bip01 L Finger0': 'handL', 'Bip01 L Finger01': 'handL', 'Bip01 L Finger02': 'handL',
    'Bip01 L Finger1': 'fingersL', 'Bip01 L Finger2': 'fingersL', 'Bip01 L Finger3': 'fingersL', 'Bip01 L Finger4': 'fingersL',
    'Bip01 L Finger11': 'fingerTipsL', 'Bip01 L Finger12': 'fingerTipsL',
    'Bip01 L Finger21': 'fingerTipsL', 'Bip01 L Finger22': 'fingerTipsL',
    'Bip01 L Finger31': 'fingerTipsL', 'Bip01 L Finger32': 'fingerTipsL',
    'Bip01 L Finger41': 'fingerTipsL', 'Bip01 L Finger42': 'fingerTipsL',
    'Bip01 R Clavicle': 'clavicleR',
    'Bip01 R UpperArm': 'upperArmR',
    'Bip01 R Forearm': 'forearmR',
    'Bip01 R Hand': 'handR',
    'Bip01 R Finger0': 'handR', 'Bip01 R Finger01': 'handR', 'Bip01 R Finger02': 'handR',
    'Bip01 R Finger1': 'fingersR', 'Bip01 R Finger2': 'fingersR', 'Bip01 R Finger3': 'fingersR', 'Bip01 R Finger4': 'fingersR',
    'Bip01 R Finger11': 'fingerTipsR', 'Bip01 R Finger12': 'fingerTipsR',
    'Bip01 R Finger21': 'fingerTipsR', 'Bip01 R Finger22': 'fingerTipsR',
    'Bip01 R Finger31': 'fingerTipsR', 'Bip01 R Finger32': 'fingerTipsR',
    'Bip01 R Finger41': 'fingerTipsR', 'Bip01 R Finger42': 'fingerTipsR',
    'Bip01 L Thigh': 'thighL',
    'Bip01 L Calf': 'calfL',
    'Bip01 L Foot': 'footL',
    'Bip01 L Toe0': 'toeL',
    'Bip01 R Thigh': 'thighR',
    'Bip01 R Calf': 'calfR',
    'Bip01 R Foot': 'footR',
    'Bip01 R Toe0': 'toeR',
}

# Material quadrant layout in the 2x2 atlas (u_off, v_off_top, scale=0.5)
# v = 0 is the TOP row of the image.
MAT_QUADRANTS = {
    'body':    (0.0, 0.0),  # top-left
    'head':    (0.5, 0.0),  # top-right
    'opacity': (0.0, 0.5),  # bottom-left (hair cards with alpha)
    'extra':   (0.5, 0.5),  # bottom-right (hat / security equipment)
}


def b2d_vec(v):
    """Blender (Z-up, -Y fwd, +X left) -> Droproom (Y-up, +Z fwd, +X left)."""
    return np.array([float(v[0]), float(v[2]), float(-v[1])], dtype=np.float64)


def norm3(v):
    n = np.linalg.norm(v)
    return v / n if n > 1e-9 else np.array([1.0, 0.0, 0.0], dtype=np.float64)


def classify_material(mat):
    """Map a Rocketbox material to 'body', 'head', 'opacity', 'extra', or 'drop'."""
    name = (mat.name if mat else '').lower()
    if any(k in name for k in ('pistol', 'gun', 'weapon')):
        return 'drop'
    if 'opacity' in name or 'hair' in name or 'lash' in name or 'alpha' in name:
        return 'opacity'
    if any(k in name for k in ('hat', 'equipment', 'cap', 'gear', 'prop')):
        return 'extra'
    if 'head' in name or 'face' in name:
        return 'head'
    if 'body' in name:
        return 'body'
    # Fallback: check linked image names
    if mat and mat.node_tree:
        for n in mat.node_tree.nodes:
            if n.type == 'TEX_IMAGE' and n.image:
                inm = (n.image.filepath + ' ' + n.image.name).lower()
                if any(k in inm for k in ('pistol', 'gun', 'weapon')):
                    return 'drop'
                if 'opacity' in inm:
                    return 'opacity'
                if any(k in inm for k in ('hat', 'equipment')):
                    return 'extra'
                if 'head' in inm:
                    return 'head'
    return 'body'


def resolve_bone_map(arm_obj):
    """Return dict: source_bone_name -> crowd_bone_index (0..25)."""
    bones = arm_obj.data.bones
    resolved = {}
    for b in bones:
        cur = b
        target = None
        while cur is not None:
            if cur.name in EXACT_BONE_MAP:
                target = EXACT_BONE_MAP[cur.name]
                break
            cur = cur.parent
        if target is None:
            # Handle any Bip01 root or stray bone
            target = 'pelvis'
        resolved[b.name] = BONE_INDEX[target]
    return resolved


def compute_canonical_skeleton(arm_obj, shift_d):
    """
    Build canonical 26-bone bind positions P_bind (26,3), canonical bind rotations R_bind (26,3,3),
    offsets (26,3), and inverseBind (26,12) in Droproom space.
    """
    mw = arm_obj.matrix_world
    bones = arm_obj.data.bones

    def bpos(name):
        return b2d_vec(mw @ bones[name].head_local) + shift_d

    def mean_bpos(names):
        pts = [bpos(n) for n in names if n in bones]
        return np.mean(pts, axis=0)

    P = np.zeros((26, 3), dtype=np.float64)
    P[0] = bpos('Bip01 Pelvis')
    P[1] = bpos('Bip01 Spine')
    P[2] = bpos('Bip01 Spine1')
    P[3] = bpos('Bip01 Spine2')
    P[4] = bpos('Bip01 Neck')
    P[5] = bpos('Bip01 Head')
    P[6] = bpos('Bip01 L Clavicle')
    P[7] = bpos('Bip01 L UpperArm')
    P[8] = bpos('Bip01 L Forearm')
    P[9] = bpos('Bip01 L Hand')
    P[10] = mean_bpos(['Bip01 L Finger1', 'Bip01 L Finger2', 'Bip01 L Finger3', 'Bip01 L Finger4'])
    P[11] = mean_bpos(['Bip01 L Finger11', 'Bip01 L Finger21', 'Bip01 L Finger31', 'Bip01 L Finger41'])
    P[12] = bpos('Bip01 R Clavicle')
    P[13] = bpos('Bip01 R UpperArm')
    P[14] = bpos('Bip01 R Forearm')
    P[15] = bpos('Bip01 R Hand')
    P[16] = mean_bpos(['Bip01 R Finger1', 'Bip01 R Finger2', 'Bip01 R Finger3', 'Bip01 R Finger4'])
    P[17] = mean_bpos(['Bip01 R Finger11', 'Bip01 R Finger21', 'Bip01 R Finger31', 'Bip01 R Finger41'])
    P[18] = bpos('Bip01 L Thigh')
    P[19] = bpos('Bip01 L Calf')
    P[20] = bpos('Bip01 L Foot')
    P[21] = bpos('Bip01 L Toe0')
    P[22] = bpos('Bip01 R Thigh')
    P[23] = bpos('Bip01 R Calf')
    P[24] = bpos('Bip01 R Foot')
    P[25] = bpos('Bip01 R Toe0')

    R = np.tile(np.eye(3, dtype=np.float64), (26, 1, 1))

    def frame_from_xz(x, z_hint):
        x = norm3(x)
        z = norm3(z_hint - np.dot(z_hint, x) * x)
        y = norm3(np.cross(z, x))
        return np.column_stack([x, y, z])

    def frame_from_xy(x, y_hint):
        x = norm3(x)
        y = norm3(y_hint - np.dot(y_hint, x) * x)
        z = norm3(np.cross(x, y))
        return np.column_stack([x, y, z])

    def frame_from_yz(y, z_hint):
        y = norm3(y)
        z = norm3(z_hint - np.dot(z_hint, y) * y)
        x = norm3(np.cross(y, z))
        return np.column_stack([x, y, z])

    def frame_from_yx(y, x_hint):
        y = norm3(y)
        x = norm3(x_hint - np.dot(x_hint, y) * y)
        z = norm3(np.cross(x, y))
        return np.column_stack([x, y, z])

    fwd_world = np.array([0.0, 0.0, 1.0], dtype=np.float64)

    # Left arm (+X along bone in canonical T-pose)
    R[7] = frame_from_xz(P[8] - P[7], fwd_world)
    R[8] = frame_from_xy(P[9] - P[8], R[7][:, 1])
    if 'Bip01 L Finger1' in bones and 'Bip01 L Finger4' in bones:
        palm_fwd_l = bpos('Bip01 L Finger1') - bpos('Bip01 L Finger4')
        R[9] = frame_from_xz(P[10] - P[9], palm_fwd_l)
    else:
        R[9] = frame_from_xy(P[10] - P[9], R[8][:, 1])
    R[10] = frame_from_xz(P[11] - P[10], R[9][:, 2])
    tip_end_l = mean_bpos(['Bip01 L Finger12', 'Bip01 L Finger22', 'Bip01 L Finger32', 'Bip01 L Finger42'])
    R[11] = frame_from_xz(tip_end_l - P[11], R[10][:, 2])

    # Right arm (-X along bone in canonical T-pose -> x = -bone_dir)
    R[13] = frame_from_xz(-(P[14] - P[13]), fwd_world)
    R[14] = frame_from_xy(-(P[15] - P[14]), R[13][:, 1])
    if 'Bip01 R Finger1' in bones and 'Bip01 R Finger4' in bones:
        palm_fwd_r = bpos('Bip01 R Finger1') - bpos('Bip01 R Finger4')
        R[15] = frame_from_xz(-(P[16] - P[15]), palm_fwd_r)
    else:
        R[15] = frame_from_xy(-(P[16] - P[15]), R[14][:, 1])
    R[16] = frame_from_xz(-(P[17] - P[16]), R[15][:, 2])
    tip_end_r = mean_bpos(['Bip01 R Finger12', 'Bip01 R Finger22', 'Bip01 R Finger32', 'Bip01 R Finger42'])
    R[17] = frame_from_xz(-(tip_end_r - P[17]), R[16][:, 2])

    # Legs (-Y along bone in canonical T-pose -> y = -bone_dir)
    R[18] = frame_from_yz(-(P[19] - P[18]), fwd_world)
    R[19] = frame_from_yx(-(P[20] - P[19]), R[18][:, 0])
    # footL (20), toeL (21) stay Identity so sole stays flat when worldRot = I
    R[22] = frame_from_yz(-(P[23] - P[22]), fwd_world)
    R[23] = frame_from_yx(-(P[24] - P[23]), R[22][:, 0])

    # Verify orthonormality
    for b in range(26):
        det = float(np.linalg.det(R[b]))
        if abs(det - 1.0) > 1e-4:
            raise RuntimeError(f"Non-orthonormal R_bind[{b}]: det={det}")

    # Offsets (in parent space) and row-major 3x4 inverseBind
    offsets = np.zeros((26, 3), dtype=np.float64)
    offsets[0] = P[0]
    for b in range(1, 26):
        p = CROWD_PARENTS[b]
        offsets[b] = R[p].T @ (P[b] - P[p])

    inv_bind = np.zeros((26, 12), dtype=np.float64)
    for b in range(26):
        Ri = R[b].T
        ti = -(Ri @ P[b])
        inv_bind[b] = [
            Ri[0, 0], Ri[0, 1], Ri[0, 2], ti[0],
            Ri[1, 0], Ri[1, 1], Ri[1, 2], ti[1],
            Ri[2, 0], Ri[2, 1], Ri[2, 2], ti[2],
        ]

    # Also save reference Rocketbox FBX bone world rotations (in Droproom space) for FBX animation retargeting
    M_b2d = np.array([[1, 0, 0], [0, 0, 1], [0, -1, 0]], dtype=np.float64)
    fbx_rest_R = {}
    for bname, cname in EXACT_BONE_MAP.items():
        if bname in bones and cname not in fbx_rest_R:
            bm = np.array((mw @ bones[bname].matrix_local).to_3x3(), dtype=np.float64)
            # Remove scale if any
            for col in range(3):
                bm[:, col] = norm3(bm[:, col])
            fbx_rest_R[cname] = (M_b2d @ bm).tolist()

    return P, R, offsets, inv_bind, fbx_rest_R


def fibonacci_hemisphere(n=48):
    """Unit directions on the +Z hemisphere."""
    dirs = []
    golden = math.pi * (3.0 - math.sqrt(5.0))
    for i in range(n):
        z = (i + 0.5) / n  # in (0, 1)
        r = math.sqrt(max(0.0, 1.0 - z * z))
        theta = golden * i
        dirs.append((r * math.cos(theta), r * math.sin(theta), z))
    return dirs


HEMI_DIRS = fibonacci_hemisphere(48)


def bake_vertex_ao(mesh_obj, mat_kinds):
    """
    Bake smooth per-vertex ambient occlusion in Blender world space using BVHTree.
    Excludes transparent opacity hair cards from casting harsh solid shadows onto the face.
    Stores result in a FLOAT vertex attribute '_ao' so decimation preserves it across LODs.
    """
    mw = mesh_obj.matrix_world
    me = mesh_obj.data

    # Build occluder BMesh from opaque (body + head) faces only in world space
    bm_occ = bmesh.new()
    bm_occ.from_mesh(me)
    bm_occ.transform(mw)
    opaque_remove = [f for f in bm_occ.faces if mat_kinds[f.material_index] == 'opacity']
    if opaque_remove:
        bmesh.ops.delete(bm_occ, geom=opaque_remove, context='FACES')
    bmesh.ops.triangulate(bm_occ, faces=bm_occ.faces[:])
    bvh = BVHTree.FromBMesh(bm_occ)
    floor_z = min((v.co.z for v in bm_occ.verts), default=0.0)
    bm_occ.free()

    # World positions & normals
    n_verts = len(me.vertices)
    inv_t = mw.inverted_safe().transposed().to_3x3()
    w_pos = [mw @ v.co for v in me.vertices]
    w_nrm = [(inv_t @ v.normal).normalized() for v in me.vertices]

    # Mark which vertices belong only to opacity material (soften AO on hair cards)
    vert_is_opacity = [True] * n_verts
    for p in me.polygons:
        if mat_kinds[p.material_index] != 'opacity':
            for vi in p.vertices:
                vert_is_opacity[vi] = False

    max_dist = 0.42
    ao = np.ones(n_verts, dtype=np.float32)

    for vi in range(n_verts):
        pos = w_pos[vi]
        n = w_nrm[vi]
        if n.length < 1e-6:
            continue
        # Orthonormal tangent frame around n
        up = Vector((0.0, 0.0, 1.0)) if abs(n.z) < 0.9 else Vector((1.0, 0.0, 0.0))
        t = up.cross(n).normalized()
        b = n.cross(t)
        origin = pos + n * 0.004

        occ = 0.0
        for dx, dy, dz in HEMI_DIRS:
            d = t * dx + b * dy + n * dz
            hit_loc, hit_nrm, hit_idx, hit_dist = bvh.ray_cast(origin, d, max_dist)
            if hit_idx is not None:
                occ += (1.0 - hit_dist / max_dist) * (0.4 + 0.6 * dz)
            elif d.z < -0.05:
                # Subtle floor bounce darkening near ankles/shoes
                td = (floor_z - origin.z) / d.z
                if 0.0 < td < 0.55:
                    occ += 0.35 * (1.0 - td / 0.55) * (0.4 + 0.6 * dz)

        val = 1.0 - min(1.0, (occ / len(HEMI_DIRS)) * 1.85)
        if vert_is_opacity[vi]:
            val = 0.72 + 0.28 * val  # keep hair cards airy
        ao[vi] = max(0.28, min(1.0, val))

    # One neighbor smoothing pass to remove ray sampling noise while preserving creases
    adj = [[] for _ in range(n_verts)]
    for e in me.edges:
        a, b = e.vertices
        adj[a].append(b)
        adj[b].append(a)
    ao_smooth = ao.copy()
    for vi in range(n_verts):
        nb = adj[vi]
        if nb:
            ao_smooth[vi] = 0.55 * ao[vi] + 0.45 * float(np.mean(ao[nb]))
    ao = ao_smooth

    # Store as FLOAT point attribute so Decimate modifier preserves it
    if '_ao' in me.attributes:
        me.attributes.remove(me.attributes['_ao'])
    attr = me.attributes.new(name='_ao', type='FLOAT', domain='POINT')
    attr.data.foreach_set('value', ao.tolist())
    return ao


def merge_vertex_groups_to_26(mesh_obj, bone_map):
    """Replace 80 Rocketbox vertex groups with the exact 26 CROWD_BONES groups."""
    me = mesh_obj.data
    n_verts = len(me.vertices)
    vg_idx_to_crowd = {}
    for vg in mesh_obj.vertex_groups:
        vg_idx_to_crowd[vg.index] = bone_map.get(vg.name, 0)

    weights = np.zeros((n_verts, 26), dtype=np.float32)
    for v in me.vertices:
        for g in v.groups:
            ci = vg_idx_to_crowd.get(g.group)
            if ci is not None and g.weight > 0.0:
                weights[v.index, ci] += g.weight

    # Ensure every vertex has non-zero total weight
    totals = weights.sum(axis=1)
    for vi in np.where(totals <= 1e-6)[0]:
        weights[vi, 0] = 1.0
        totals[vi] = 1.0
    weights /= totals[:, None]

    mesh_obj.vertex_groups.clear()
    new_vgs = [mesh_obj.vertex_groups.new(name=name) for name in CROWD_BONES]
    for ci in range(26):
        nz = np.where(weights[:, ci] > 1e-4)[0]
        vg = new_vgs[ci]
        for vi in nz:
            vg.add([int(vi)], float(weights[vi, ci]), 'REPLACE')
    return weights


def store_face_offsets(mesh_obj, arm_obj, shift_d):
    """
    Pose the face bones into every expression and store the vertex offsets as '_face_<name>' attributes (Droproom axes, metres).
    Must run before merge_vertex_groups_to_26 because that throws the face bones away.
    """
    me = mesh_obj.data
    mw = mesh_obj.matrix_world
    n = len(me.vertices)
    bones = arm_obj.data.bones
    face_bones = {b.name for b in bones['Bip01 Head'].children_recursive}
    groups = {g.index: g.name for g in mesh_obj.vertex_groups if g.name in face_bones}
    weights = {name[len('Bip01 '):]: np.zeros(n) for name in groups.values()}
    pos = np.empty((n, 3))
    for v in me.vertices:
        pos[v.index] = b2d_vec(mw @ v.co) + shift_d
        total = sum(g.weight for g in v.groups)
        for g in v.groups:
            if g.group in groups and total > 1e-6:
                weights[groups[g.group][len('Bip01 '):]][v.index] += g.weight / total
    pivots = {name[len('Bip01 '):]: b2d_vec(arm_obj.matrix_world @ bones[name].head_local) + shift_d for name in face_bones}
    for name, off in faces.all_offsets(pos, weights, pivots).items():
        attr = me.attributes.new(name=f'_face_{name}', type='FLOAT_VECTOR', domain='POINT')
        attr.data.foreach_set('vector', off.astype(np.float32).ravel())
    return np.array([pivots['LEye'], pivots['REye']], dtype=np.float32)


def add_protect_group(mesh_obj, mat_kinds, weights_26, head_y_d, shift_d):
    """Weight group '_protect' for quality decimation: protects faces, hands, and collar."""
    mw = mesh_obj.matrix_world
    me = mesh_obj.data
    n_verts = len(me.vertices)
    is_head_mat = np.zeros(n_verts, dtype=bool)
    is_opacity_mat = np.zeros(n_verts, dtype=bool)
    for p in me.polygons:
        k = mat_kinds[p.material_index]
        if k == 'head':
            for vi in p.vertices:
                is_head_mat[vi] = True
        elif k == 'opacity':
            for vi in p.vertices:
                is_opacity_mat[vi] = True

    vg = mesh_obj.vertex_groups.new(name='_protect')
    hand_bones = [9, 10, 11, 15, 16, 17]
    for vi, v in enumerate(me.vertices):
        pd = b2d_vec(mw @ v.co) + shift_d
        w = 0.15
        if is_head_mat[vi]:
            # Front of face gets max protection
            if pd[2] > 0.01 and pd[1] > head_y_d - 0.06:
                w = 1.0
            else:
                w = 0.45
        elif is_opacity_mat[vi]:
            w = 0.30
        hand_w = float(weights_26[vi, hand_bones].sum())
        if hand_w > 0.25:
            w = max(w, 0.70)
        vg.add([vi], w, 'REPLACE')
    return vg.name


def extract_uv_diagnostics(mesh_obj, mat_kinds, weights_26, arm_obj, shift_d):
    """
    Collect UV coordinates on head (for face-cheek skin sampling) and body triangles
    tagged by bone zone (hands, feet, neck/head, torso/arms/legs) for accurate clothing masking.
    """
    me = mesh_obj.data
    mw = mesh_obj.matrix_world
    uv_layer = me.uv_layers.active.data

    # Find face cheek/nose/forehead positions in Droproom space to locate exact face skin UVs
    bones = arm_obj.data.bones
    face_targets = []
    for bn in ['Bip01 LCheek', 'Bip01 RCheek', 'Bip01 MNose']:
        if bn in bones:
            face_targets.append(b2d_vec(arm_obj.matrix_world @ bones[bn].head_local) + shift_d)
    face_uvs = []
    if face_targets:
        v_pos_d = np.array([b2d_vec(mw @ v.co) + shift_d for v in me.vertices], dtype=np.float64)
        for p in me.polygons:
            if mat_kinds[p.material_index] != 'head':
                continue
            for li in p.loop_indices:
                vi = me.loops[li].vertex_index
                vp = v_pos_d[vi]
                # Keep vertices within 3.5cm of cheeks or nose (pure skin, avoids eyes/lips!)
                for ft in face_targets:
                    if np.linalg.norm(vp - ft) < 0.032:
                        u, v = uv_layer[li].uv
                        face_uvs.append([float(u), float(1.0 - v)])  # v=0 top!
                        break

    # Collect body triangles (in UV [0,1] with v=0 top) plus their bone-zone weights
    # Zones: 0=hand/fingers, 1=foot/toe, 2=head/neck, 3=forearm/upperArm, 4=calf/thigh, 5=torso
    body_tris_uv = []
    body_tris_zone = []
    hand_idx = [9, 10, 11, 15, 16, 17]
    foot_idx = [20, 21, 24, 25]
    neck_idx = [4, 5]
    for p in me.polygons:
        if mat_kinds[p.material_index] != 'body':
            continue
        loops = list(p.loop_indices)
        # Fan triangulate polygon
        for k in range(1, len(loops) - 1):
            tri_l = [loops[0], loops[k], loops[k + 1]]
            tri_v = [me.loops[li].vertex_index for li in tri_l]
            uvs = [[float(uv_layer[li].uv[0]), float(1.0 - uv_layer[li].uv[1])] for li in tri_l]
            w_avg = weights_26[tri_v].mean(axis=0)
            w_hand = float(w_avg[hand_idx].sum())
            w_foot = float(w_avg[foot_idx].sum())
            w_neck = float(w_avg[neck_idx].sum())
            # Also store average 3D Y height of triangle (helpful for shoe/collar bounds)
            y_avg = float(np.mean([(mw @ me.vertices[vi].co).z + shift_d[1] for vi in tri_v]))
            body_tris_uv.append(uvs)
            body_tris_zone.append([w_hand, w_foot, w_neck, y_avg])

    return (
        np.array(face_uvs, dtype=np.float32) if face_uvs else np.zeros((0, 2), dtype=np.float32),
        np.array(body_tris_uv, dtype=np.float32) if body_tris_uv else np.zeros((0, 3, 2), dtype=np.float32),
        np.array(body_tris_zone, dtype=np.float32) if body_tris_zone else np.zeros((0, 4), dtype=np.float32),
    )


def weld_within_materials(mesh_data, dist, metre):
    """
    Weld duplicate vertices that share the same material without merging across material boundaries.
    The weld happens with the mouth open (shout offset applied), otherwise closed lips and eyelids would be glued together.
    """
    bm = bmesh.new()
    bm.from_mesh(mesh_data)
    bm.verts.ensure_lookup_table()
    # only the size of the offset matters here, so the axes need no conversion. metre = one metre in mesh units
    shout = bm.verts.layers.float_vector['_face_shout']
    shifts = [(v, v[shout] * metre) for v in bm.verts]
    for v, d in shifts:
        v.co += d
    # Group vertices by the frozenset of materials of their incident faces
    groups = {}
    for v in bm.verts:
        mats = frozenset(f.material_index for f in v.link_faces)
        if len(mats) == 1:
            groups.setdefault(next(iter(mats)), []).append(v)
    for m_idx, verts in groups.items():
        if len(verts) > 1:
            bmesh.ops.remove_doubles(bm, verts=verts, dist=dist)
    for v in bm.verts:
        v.co -= v[shout] * metre
    bm.to_mesh(mesh_data)
    bm.free()


def remove_small_shells(mesh_data, min_area, mat_kinds, drop_opacity=False, keep_largest_per_mat=False):
    """Remove opacity faces (if requested) and tiny disconnected shells (teeth, tongue, eyelashes) for far LODs."""
    bm = bmesh.new()
    bm.from_mesh(mesh_data)
    if drop_opacity:
        rm = [f for f in bm.faces if mat_kinds[f.material_index] == 'opacity']
        if rm:
            bmesh.ops.delete(bm, geom=rm, context='FACES')
    if min_area > 0.0 or keep_largest_per_mat:
        bm.faces.ensure_lookup_table()
        visited = set()
        rm_faces = []
        comps_by_mat = {}
        for f in bm.faces:
            if f in visited:
                continue
            stack = [f]
            comp = []
            visited.add(f)
            while stack:
                cur = stack.pop()
                comp.append(cur)
                for e in cur.edges:
                    for nf in e.link_faces:
                        if nf not in visited:
                            visited.add(nf)
                            stack.append(nf)
            area = sum(cf.calc_area() for cf in comp)
            mk = mat_kinds[comp[0].material_index]
            comps_by_mat.setdefault(mk, []).append((area, comp))
        for mk, comps in comps_by_mat.items():
            comps.sort(key=lambda x: x[0], reverse=True)
            for idx, (area, comp) in enumerate(comps):
                if keep_largest_per_mat and idx > 0 and area < min_area * 3.0:
                    rm_faces.extend(comp)
                elif area < min_area and idx > 0:
                    rm_faces.extend(comp)
        if rm_faces:
            bmesh.ops.delete(bm, geom=rm_faces, context='FACES')
    bm.to_mesh(mesh_data)
    bm.free()


def decimate_part(part_obj, target_tris, protect_vg, protect_factor, pin_vg=None, use_uv_delimit=True):
    """Cleanly decimate a single material mesh part down to target_tris while protecting features & seam."""
    def tri_count(obj):
        return sum(max(0, len(p.vertices) - 2) for p in obj.data.polygons)

    t0 = part_obj.modifiers.new(name='Tri0', type='TRIANGULATE')
    bpy.context.view_layer.objects.active = part_obj
    bpy.ops.object.modifier_apply(modifier=t0.name)

    cur = tri_count(part_obj)
    if cur <= target_tris:
        return

    # Combine protect_vg and pin_vg (neck seam) into a single gentle protection group where min weight >= 0.25
    # so no region is ever completely starved to 0 triangles!
    use_vg = None
    if protect_factor > 0.0 and (protect_vg in part_obj.vertex_groups or (pin_vg and pin_vg in part_obj.vertex_groups)):
        vg_comb = part_obj.vertex_groups.new(name='_dec_w')
        p_idx = part_obj.vertex_groups[protect_vg].index if protect_vg in part_obj.vertex_groups else -1
        s_idx = part_obj.vertex_groups[pin_vg].index if (pin_vg and pin_vg in part_obj.vertex_groups) else -1
        for v in part_obj.data.vertices:
            pw, sw = 0.0, 0.0
            for g in v.groups:
                if g.group == p_idx:
                    pw = g.weight
                elif g.group == s_idx:
                    sw = g.weight
            # Keep collapse priority weight in [0.15, 1.0] (inverted: 1.0 = collapse first, 0.15 = protected)
            # Neck seam vertices get 0.0 so they stay watertight when rejoined!
            if sw > 0.5:
                w = 0.0
            else:
                w = max(0.20, 1.0 - protect_factor * pw)
            vg_comb.add([v.index], w, 'REPLACE')
        use_vg = vg_comb.name

    def run_pass(ratio, delimit, vg_name, fac):
        mod = part_obj.modifiers.new(name='Decimate', type='DECIMATE')
        mod.decimate_type = 'COLLAPSE'
        mod.ratio = max(0.01, min(1.0, ratio))
        mod.delimit = delimit
        if vg_name:
            mod.vertex_group = vg_name
            mod.vertex_group_factor = fac
        bpy.context.view_layer.objects.active = part_obj
        bpy.ops.object.modifier_apply(modifier=mod.name)

    if use_uv_delimit:
        run_pass(target_tris / float(cur), {'UV'}, use_vg, 1.0)
        cur = tri_count(part_obj)
    if cur > target_tris * 1.10:
        run_pass(target_tris / float(cur), set(), use_vg, 0.65)
        cur = tri_count(part_obj)
    if cur > target_tris * 1.15:
        run_pass(target_tris / float(cur), set(), None, 0.0)

    t1 = part_obj.modifiers.new(name='Tri1', type='TRIANGULATE')
    t1.quad_method = 'BEAUTY'
    t1.ngon_method = 'BEAUTY'
    bpy.context.view_layer.objects.active = part_obj
    bpy.ops.object.modifier_apply(modifier=t1.name)


def make_lod_copy(src_obj, name, lod_budgets, mat_kinds, protect_vg, protect_factor=0.6):
    """
    Build a balanced LOD by splitting by material ('body', 'head', 'opacity'),
    decimating each part to its own triangle budget (preventing head from starving body!),
    pinning the body/head neck seam so it stays watertight, then rejoining cleanly.
    lod_budgets: dict {'body': int, 'head': int, 'opacity': int}
    """
    copy_obj = src_obj.copy()
    copy_obj.data = src_obj.data.copy()
    copy_obj.name = name
    copy_obj.modifiers.clear()
    bpy.context.collection.objects.link(copy_obj)

    total_target = sum(lod_budgets.values())
    s = max(1e-4, float(abs(src_obj.matrix_world.to_scale().x)))
    inv_s = 1.0 / s
    inv_s2 = inv_s * inv_s

    # Weld split vertices within each material so Decimate can collapse cleanly
    weld_within_materials(copy_obj.data, (0.0005 if total_target >= 700 else 0.0015) * inv_s, inv_s)

    drop_op = lod_budgets.get('opacity', 0) <= 0
    if total_target <= 520:
        # LOD3: drop the inside of the mouth, the eyeballs and other small shells, keep the hair because it makes the silhouette
        remove_small_shells(copy_obj.data, min_area=0.004 * inv_s2, mat_kinds=mat_kinds, drop_opacity=drop_op, keep_largest_per_mat=False)
    elif total_target <= 1200:
        # LOD2 (~900 tris): drop tiny internal teeth/tongue/eyelash shells
        remove_small_shells(copy_obj.data, min_area=0.003 * inv_s2, mat_kinds=mat_kinds, drop_opacity=drop_op, keep_largest_per_mat=False)
    elif drop_op:
        remove_small_shells(copy_obj.data, min_area=0.0, mat_kinds=mat_kinds, drop_opacity=True, keep_largest_per_mat=False)

    # Mark neck seam vertices (vertices shared by both 'body' and 'head' faces, or within 3mm of the other material)
    pin_vg_name = None
    if total_target >= 600:
        me = copy_obj.data
        body_v, head_v = set(), set()
        for p in me.polygons:
            mk = mat_kinds[p.material_index]
            if mk == 'body':
                body_v.update(p.vertices)
            elif mk == 'head':
                head_v.update(p.vertices)
        seam_v = body_v & head_v
        if seam_v:
            pvg = copy_obj.vertex_groups.new(name='_seam')
            pvg.add(list(seam_v), 1.0, 'REPLACE')
            pin_vg_name = pvg.name

    # Split into per-kind sub-objects, decimate each to its exact budget, rejoin
    parts = []
    for kind in ('body', 'head', 'opacity', 'extra'):
        budget = lod_budgets.get(kind, 0)
        if budget <= 0:
            continue
        # Check if this kind has any faces
        has_faces = any(mat_kinds[p.material_index] == kind for p in copy_obj.data.polygons)
        if not has_faces:
            continue
        part = copy_obj.copy()
        part.data = copy_obj.data.copy()
        part.name = f'{name}_{kind}'
        bpy.context.collection.objects.link(part)

        bm = bmesh.new()
        bm.from_mesh(part.data)
        rm = [f for f in bm.faces if mat_kinds[f.material_index] != kind]
        if rm:
            bmesh.ops.delete(bm, geom=rm, context='FACES')
            bm.to_mesh(part.data)
        bm.free()

        if len(part.data.polygons) == 0:
            bpy.data.objects.remove(part, do_unlink=True)
            continue

        # Hair cards on LOD2/LOD1 don't need UV delimit locking every thin strip
        uv_del = (total_target >= 2000 and kind != 'opacity')
        pf = protect_factor if kind in ('body', 'head') else 0.0
        decimate_part(part, budget, protect_vg, pf, pin_vg_name if kind in ('body', 'head') else None, use_uv_delimit=uv_del)
        parts.append(part)

    bpy.data.objects.remove(copy_obj, do_unlink=True)
    if not parts:
        raise RuntimeError(f"LOD {name} produced no geometry")

    if len(parts) == 1:
        res = parts[0]
        res.name = name
        return res

    bpy.ops.object.select_all(action='DESELECT')
    for p in parts:
        p.select_set(True)
    bpy.context.view_layer.objects.active = parts[0]
    bpy.ops.object.join()
    res = parts[0]
    res.name = name
    return res


def open_mouth_ao(u, v):
    """
    AO is baked with closed lips, which makes teeth and eyeballs almost black. All Rocketbox heads share the same UV layout, so their
    place in the head texture tells what a vertex is. Returns the smallest AO allowed there.
    """
    if u < 0.15 and 0.73 < v < 0.89:
        return 0.80  # teeth
    if 0.20 < u < 0.38 and v > 0.85:
        return 0.85  # eyeballs
    return 0.0


def pack_lod_buffers(mesh_obj, mat_kinds, shift_d):
    """
    Extract deduplicated vertex + u32 index arrays for one triangulated LOD in Droproom space.
    Returns dict of numpy arrays: pos (N,3) f32, nrm (N,3) f32, ao (N,) f32, uv (N,2) f32,
    bones (N,4) u8, weights (N,4) u8, face (N,3,3) f32 offsets per expression, indices (M,) u32.
    """
    me = mesh_obj.data
    mw = mesh_obj.matrix_world
    inv_t = mw.inverted_safe().transposed().to_3x3()
    uv_layer = me.uv_layers.active.data

    n_raw = len(me.vertices)
    ao_raw = np.ones(n_raw, dtype=np.float32)
    if '_ao' in me.attributes:
        me.attributes['_ao'].data.foreach_get('value', ao_raw)

    face_raw = np.zeros((n_raw, len(faces.EXPRESSIONS), 3), dtype=np.float32)
    for k, name in enumerate(faces.EXPRESSIONS):
        flat = np.zeros(n_raw * 3, dtype=np.float32)
        me.attributes[f'_face_{name}'].data.foreach_get('vector', flat)
        face_raw[:, k] = flat.reshape(-1, 3)

    # Pre-read top-4 bone indices & uint8 weights (sum=255) per raw vertex
    vg_to_crowd = {}
    for vg in mesh_obj.vertex_groups:
        if vg.name in BONE_INDEX:
            vg_to_crowd[vg.index] = BONE_INDEX[vg.name]

    v_bones = np.zeros((n_raw, 4), dtype=np.uint8)
    v_weights = np.zeros((n_raw, 4), dtype=np.uint8)
    for v in me.vertices:
        pairs = []
        for g in v.groups:
            ci = vg_to_crowd.get(g.group)
            if ci is not None and g.weight > 1e-5:
                pairs.append((g.weight, ci))
        pairs.sort(reverse=True)
        pairs = pairs[:4]
        if not pairs:
            pairs = [(1.0, 0)]
        wsum = sum(w for w, _ in pairs)
        # Largest-remainder quantization to exact sum = 255
        exact = [(w / wsum) * 255.0 for w, _ in pairs]
        floors = [int(math.floor(x)) for x in exact]
        rem = 255 - sum(floors)
        order = sorted(range(len(exact)), key=lambda i: exact[i] - floors[i], reverse=True)
        for k in range(rem):
            floors[order[k]] += 1
        for k, (_, ci) in enumerate(pairs):
            v_bones[v.index, k] = ci
            v_weights[v.index, k] = floors[k]

    # Precompute Droproom positions & smooth vertex normals
    v_pos = np.empty((n_raw, 3), dtype=np.float32)
    v_nrm = np.empty((n_raw, 3), dtype=np.float32)
    for v in me.vertices:
        v_pos[v.index] = b2d_vec(mw @ v.co) + shift_d
        nd = b2d_vec((inv_t @ v.normal).normalized())
        nl = np.linalg.norm(nd)
        v_nrm[v.index] = nd / nl if nl > 1e-6 else np.array([0.0, 1.0, 0.0], dtype=np.float32)

    # Deduplicate per (vertex_index, quantized_atlas_uv, material_kind)
    vmap = {}
    out_pos, out_nrm, out_ao, out_uv, out_b, out_w, out_f = [], [], [], [], [], [], []
    indices = []

    for p in me.polygons:
        if len(p.loop_indices) != 3:
            continue
        mkind = mat_kinds[p.material_index]
        u_off, v_off = MAT_QUADRANTS[mkind]
        tri_idx = []
        for li in p.loop_indices:
            vi = me.loops[li].vertex_index
            u_raw, v_raw = uv_layer[li].uv
            # Clamp into [0.002, 0.998] inside each quadrant so bilinear sampling never bleeds
            u_c = max(0.002, min(0.998, float(u_raw)))
            v_c = max(0.002, min(0.998, 1.0 - float(v_raw)))  # v=0 is TOP of image!
            u_at = u_off + 0.5 * u_c
            v_at = v_off + 0.5 * v_c
            key = (vi, int(round(u_at * 4096)), int(round(v_at * 4096)))
            idx = vmap.get(key)
            if idx is None:
                idx = len(out_pos)
                vmap[key] = idx
                out_pos.append(v_pos[vi])
                out_nrm.append(v_nrm[vi])
                out_ao.append(max(ao_raw[vi], open_mouth_ao(u_c, v_c)) if mkind == 'head' else ao_raw[vi])
                out_uv.append((u_at, v_at))
                out_b.append(v_bones[vi])
                out_w.append(v_weights[vi])
                out_f.append(face_raw[vi])
            tri_idx.append(idx)
        # Skip degenerate triangles
        if tri_idx[0] != tri_idx[1] and tri_idx[1] != tri_idx[2] and tri_idx[2] != tri_idx[0]:
            indices.extend(tri_idx)

    return {
        'pos': np.array(out_pos, dtype=np.float32),
        'nrm': np.array(out_nrm, dtype=np.float32),
        'ao': np.array(out_ao, dtype=np.float32),
        'uv': np.array(out_uv, dtype=np.float32),
        'bones': np.array(out_b, dtype=np.uint8),
        'weights': np.array(out_w, dtype=np.uint8),
        'face': np.array(out_f, dtype=np.float32),
        'indices': np.array(indices, dtype=np.uint32),
    }


def export_avatar(item, out_root):
    av_id = item['id']
    fbx_path = item['fbx']
    sex = item['sex']
    out_dir = os.path.join(out_root, av_id)
    os.makedirs(out_dir, exist_ok=True)

    bpy.ops.wm.read_factory_settings(use_empty=True)
    bpy.ops.import_scene.fbx(filepath=fbx_path)

    arm_obj = None
    meshes = []
    for obj in bpy.data.objects:
        if obj.type == 'ARMATURE':
            arm_obj = obj
        elif obj.type == 'MESH':
            meshes.append(obj)

    if arm_obj is None or not meshes:
        raise RuntimeError(f"Missing armature or mesh in {fbx_path}")

    # If an FBX has multiple mesh objects (rare in Rocketbox), join them
    bpy.ops.object.select_all(action='DESELECT')
    if len(meshes) > 1:
        for m in meshes:
            m.select_set(True)
        bpy.context.view_layer.objects.active = meshes[0]
        bpy.ops.object.join()
        mesh_obj = meshes[0]
    else:
        mesh_obj = meshes[0]

    # Classify materials and remove any unwanted 'drop' faces (e.g., pistols on security avatars)
    mat_kinds = [classify_material(m) for m in mesh_obj.data.materials]
    if not mat_kinds:
        mat_kinds = ['body']
    if 'drop' in mat_kinds:
        bm = bmesh.new()
        bm.from_mesh(mesh_obj.data)
        rm = [f for f in bm.faces if mat_kinds[f.material_index] == 'drop']
        if rm:
            bmesh.ops.delete(bm, geom=rm, context='FACES')
            bm.to_mesh(mesh_obj.data)
        bm.free()

    # Compute grounding & horizontal centering shift in Droproom space
    mw_arm = arm_obj.matrix_world
    mw_mesh = mesh_obj.matrix_world
    pelvis_raw = b2d_vec(mw_arm @ arm_obj.data.bones['Bip01 Pelvis'].head_local)

    # Min Y across opaque vertices (shoes)
    opaque_verts = set()
    for p in mesh_obj.data.polygons:
        if mat_kinds[p.material_index] != 'opacity':
            opaque_verts.update(p.vertices)
    if not opaque_verts:
        opaque_verts = set(range(len(mesh_obj.data.vertices)))
    ys = [(mw_mesh @ mesh_obj.data.vertices[vi].co).z for vi in opaque_verts]
    min_y = min(ys)
    max_y = max((mw_mesh @ v.co).z for v in mesh_obj.data.vertices)

    shift_d = np.array([-pelvis_raw[0], -min_y, -pelvis_raw[2]], dtype=np.float64)
    height = float(max_y - min_y)

    # 1. Canonical 26-bone skeleton
    P_bind, R_bind, offsets, inv_bind, fbx_rest_R = compute_canonical_skeleton(arm_obj, shift_d)
    hip_height = float(P_bind[0, 1])

    # 2. Facial expressions, then merge the bone weights to 26 bones
    eyes = store_face_offsets(mesh_obj, arm_obj, shift_d)
    bone_map = resolve_bone_map(arm_obj)
    weights_26 = merge_vertex_groups_to_26(mesh_obj, bone_map)

    # 3. Extract UV diagnostics (face skin samples + body bone-zone triangles) before decimation
    face_uvs, body_tris_uv, body_tris_zone = extract_uv_diagnostics(mesh_obj, mat_kinds, weights_26, arm_obj, shift_d)

    # 4. Bake per-vertex AO on high-res mesh
    bake_vertex_ao(mesh_obj, mat_kinds)

    # 5. Create decimation protection vertex group
    protect_vg = add_protect_group(mesh_obj, mat_kinds, weights_26, float(P_bind[5, 1]), shift_d)

    # 6. Build 4 LODs with balanced per-part budgets (body + head + opacity hair + optional extra hat/gear)
    has_extra = 'extra' in mat_kinds
    lod_specs = [
        ('lod0', {'body': 4200 if has_extra else 4600, 'head': 3000, 'opacity': 1100, 'extra': 1200 if has_extra else 0}, 0.70),
        ('lod1', {'body': 1450 if has_extra else 1550, 'head': 880,  'opacity': 350,  'extra': 360  if has_extra else 0}, 0.60),
        ('lod2', {'body': 520  if has_extra else 560,  'head': 270,  'opacity': 70,   'extra': 90   if has_extra else 0}, 0.45),
        ('lod3', {'body': 210,                         'head': 170,  'opacity': 64,   'extra': 30   if has_extra else 0}, 0.20),
    ]
    npz_data = {
        'eyes': eyes,
        'P_bind': P_bind.astype(np.float32),
        'R_bind': R_bind.astype(np.float32),
        'face_uvs': face_uvs,
        'body_tris_uv': body_tris_uv,
        'body_tris_zone': body_tris_zone,
    }
    lod_stats = []
    for lod_name, budgets, p_fac in lod_specs:
        lod_obj = make_lod_copy(mesh_obj, lod_name, budgets, mat_kinds, protect_vg, p_fac)
        bufs = pack_lod_buffers(lod_obj, mat_kinds, shift_d)
        for k, arr in bufs.items():
            npz_data[f'{lod_name}_{k}'] = arr
        lod_stats.append({'name': lod_name, 'verts': int(len(bufs['pos'])), 'tris': int(len(bufs['indices']) // 3)})
        bpy.data.objects.remove(lod_obj, do_unlink=True)

    np.savez_compressed(os.path.join(out_dir, 'mesh_lods.npz'), **npz_data)

    meta = {
        'id': av_id,
        'sourceName': item.get('sourceName', av_id),
        'sex': sex,
        'height': round(height, 5),
        'hipHeight': round(hip_height, 5),
        'offsets': [round(float(x), 6) for x in offsets.reshape(-1)],
        'inverseBind': [round(float(x), 6) for x in inv_bind.reshape(-1)],
        'lodStats': lod_stats,
        'matKinds': mat_kinds,
        'fbxRestR': fbx_rest_R,
        'R_bind': R_bind.tolist(),
    }
    with open(os.path.join(out_dir, 'meta.json'), 'w', encoding='utf-8') as f:
        json.dump(meta, f, indent=2)

    tri_str = '/'.join(str(s['tris']) for s in lod_stats)
    print(f"EXPORTED {av_id:20s} sex={sex} h={height:.2f}m hip={hip_height:.2f}m tris=[{tri_str}]")


def main():
    argv = sys.argv
    cfg_path = argv[argv.index('--') + 1]
    with open(cfg_path, 'r', encoding='utf-8') as f:
        cfg = json.load(f)
    out_root = cfg['out_dir']
    os.makedirs(out_root, exist_ok=True)
    for item in cfg['avatars']:
        export_avatar(item, out_root)


if __name__ == '__main__':
    main()
