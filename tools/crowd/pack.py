"""
Packs processed avatars (.npz + meta.json) into manifest.json + mesh.bin + faces.bin and animation clips into clips.json + clips.bin,
both in public/assets/crowd/. The two halves are independent.
"""
import json
import os
import struct
import numpy as np

CROWD_BONES = [
    'pelvis', 'spine', 'spine1', 'spine2', 'neck', 'head',
    'clavicleL', 'upperArmL', 'forearmL', 'handL', 'fingersL', 'fingerTipsL',
    'clavicleR', 'upperArmR', 'forearmR', 'handR', 'fingersR', 'fingerTipsR',
    'thighL', 'calfL', 'footL', 'toeL',
    'thighR', 'calfR', 'footR', 'toeR',
]
CROWD_PARENTS = [-1, 0, 1, 2, 3, 4, 3, 6, 7, 8, 9, 10, 3, 12, 13, 14, 15, 16, 0, 18, 19, 20, 0, 22, 23, 24]
VERTEX_DTYPE = np.dtype([
    ('pos', '<f4', 3),       # 0..12
    ('nrm_ao', 'i1', 4),     # 12..16  (nx, ny, nz, ao in 0..127)
    ('uv', '<u2', 2),        # 16..20  (u16n, v=0 is TOP row)
    ('bones', 'u1', 4),      # 20..24
    ('weights', 'u1', 4),    # 24..28  (sum = 255)
])
assert VERTEX_DTYPE.itemsize == 28
# metres at |value| = 127 in faces.bin, CROWD_FACE_RANGE in crowd-format.ts
FACE_RANGE = 0.04


def write_atomic(path, data):
    """The app or another tool may be reading the old file: replace it in one step."""
    tmp = path + '.tmp'
    with open(tmp, 'wb') as f:
        f.write(data)
    os.replace(tmp, path)


def pack_clips(clips, out_dir, credits, fps=30):
    """
    Writes clips.bin and clips.json, nothing else.
    clips: list of dicts { name, beats, frames, loop, energy, tags, sex, rows: (F, 108) float32 }
    """
    all_rows = []
    index_clips = []
    frame_cursor = 0
    for cl in clips:
        rows = np.asarray(cl['rows'], dtype=np.float32)
        assert rows.ndim == 2 and rows.shape[1] == 108, f"Bad clip row shape for {cl['name']}: {rows.shape}"
        all_rows.append(rows)
        index_clips.append({
            'name': cl['name'],
            'firstFrame': int(frame_cursor),
            'frames': int(rows.shape[0]),
            'beats': cl['beats'],
            'loop': bool(cl['loop']),
            'energy': round(float(cl['energy']), 3),
            'tags': list(cl['tags']),
            'sex': cl.get('sex', 'any'),
        })
        frame_cursor += int(rows.shape[0])
    index = {'version': 1, 'fps': fps, 'file': 'clips.bin', 'totalFrames': int(frame_cursor), 'clips': index_clips, 'credits': credits}
    write_atomic(os.path.join(out_dir, 'clips.bin'), np.concatenate(all_rows, axis=0).tobytes())
    write_atomic(os.path.join(out_dir, 'clips.json'), json.dumps(index, separators=(',', ':')).encode('utf-8'))
    return index


def quantize_faces(offsets):
    """(N, 3 expressions, 3) metres -> (N, 12) i8, the record layout of CROWD_FACE_STRIDE."""
    out = np.zeros((len(offsets), 3, 4), dtype=np.int8)
    out[:, :, :3] = np.clip(np.round(offsets / FACE_RANGE * 127.0), -127, 127)
    return out.reshape(-1, 12)


def pack_people(avatar_entries, out_dir, credits):
    """
    Writes manifest.json, mesh.bin and faces.bin, nothing else.
    avatar_entries: list of dicts { id, processed_dir, color_file, detail_file }
    """
    os.makedirs(out_dir, exist_ok=True)

    all_verts = []
    all_faces = []
    all_indices = []
    vert_cursor = 0
    idx_cursor = 0
    manifest_avatars = []

    for entry in avatar_entries:
        pdir = entry['processed_dir']
        with open(os.path.join(pdir, 'meta.json'), 'r', encoding='utf-8') as f:
            meta = json.load(f)
        npz = np.load(os.path.join(pdir, 'mesh_lods.npz'))

        lods_manifest = []
        for li in range(4):
            prefix = f'lod{li}'
            pos = npz[f'{prefix}_pos']
            nrm = npz[f'{prefix}_nrm']
            ao = npz[f'{prefix}_ao']
            uv = npz[f'{prefix}_uv']
            bones = npz[f'{prefix}_bones']
            weights = npz[f'{prefix}_weights']
            indices = npz[f'{prefix}_indices']

            n = len(pos)
            vbuf = np.empty(n, dtype=VERTEX_DTYPE)
            vbuf['pos'] = pos.astype(np.float32)

            # Quantize unit normals to i8n [-127, 127] and AO to [0, 127]
            nlen = np.linalg.norm(nrm, axis=1, keepdims=True)
            nrm_u = np.where(nlen > 1e-6, nrm / np.maximum(nlen, 1e-6), np.array([0.0, 1.0, 0.0], dtype=np.float32))
            vbuf['nrm_ao'][:, 0:3] = np.clip(np.round(nrm_u * 127.0), -127, 127).astype(np.int8)
            vbuf['nrm_ao'][:, 3] = np.clip(np.round(ao * 127.0), 0, 127).astype(np.int8)

            vbuf['uv'] = np.clip(np.round(uv * 65535.0), 0, 65535).astype(np.uint16)
            vbuf['bones'] = bones.astype(np.uint8)
            vbuf['weights'] = weights.astype(np.uint8)

            all_verts.append(vbuf)
            all_faces.append(quantize_faces(npz[f'{prefix}_face']))
            global_idx = indices.astype(np.uint32) + np.uint32(vert_cursor)
            all_indices.append(global_idx)

            lods_manifest.append({
                'firstIndex': int(idx_cursor),
                'indexCount': int(len(global_idx)),
            })
            vert_cursor += n
            idx_cursor += len(global_idx)

        manifest_avatars.append({
            'id': meta['id'],
            'sex': meta['sex'],
            'height': meta['height'],
            'hipHeight': meta['hipHeight'],
            'offsets': meta['offsets'],
            'inverseBind': meta['inverseBind'],
            'lods': lods_manifest,
            'colorMap': entry['color_file'],
            'detailMap': entry['detail_file'],
        })

    verts_cat = np.concatenate(all_verts, axis=0)
    indices_cat = np.concatenate(all_indices, axis=0)
    index_offset_bytes = int(len(verts_cat) * 28)

    write_atomic(os.path.join(out_dir, 'faces.bin'), np.concatenate(all_faces, axis=0).tobytes())
    write_atomic(os.path.join(out_dir, 'mesh.bin'), verts_cat.tobytes() + indices_cat.tobytes())

    manifest = {
        'version': 1,
        'bones': CROWD_BONES,
        'parents': CROWD_PARENTS,
        'mesh': {
            'file': 'mesh.bin',
            'vertexCount': int(len(verts_cat)),
            'indexOffsetBytes': index_offset_bytes,
            'indexCount': int(len(indices_cat)),
        },
        'faces': {'file': 'faces.bin'},
        'avatars': manifest_avatars,
        'credits': credits,
    }
    write_atomic(os.path.join(out_dir, 'manifest.json'), json.dumps(manifest, separators=(',', ':')).encode('utf-8'))

    return manifest
