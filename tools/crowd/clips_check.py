"""Read actual clip rows. Run with python -I -B tools/crowd/clips_check.py."""
import json
from pathlib import Path
import sys

import numpy as np
from scipy.spatial.transform import Rotation

sys.path.insert(0, str(Path(__file__).resolve().parent))
from pack import VERTEX_DTYPE
from puppeteer import ASSETS, AVATARS, CROWD_PARENTS, dot, mv

OFFSETS = np.asarray([a['offsets'] for a in AVATARS]).reshape(-1, 26, 3)
BIND = np.asarray([a['inverseBind'] for a in AVATARS]).reshape(-1, 26, 3, 4)
REST = -mv(BIND[..., :3].swapaxes(-1, -2), BIND[..., 3])


def shoes():
    """Preweight the sole vertices in each influencing bone's local space."""
    mesh = json.loads((ASSETS/'manifest.json').read_text())['mesh']
    vertices = np.fromfile(ASSETS/mesh['file'], VERTEX_DTYPE, count=mesh['vertexCount'])
    indices = np.fromfile(ASSETS/mesh['file'], '<u4', offset=mesh['indexOffsetBytes'])
    for i, avatar in enumerate(AVATARS):
        lod = avatar['lods'][0]
        start = lod['firstIndex']
        verts = vertices[np.unique(indices[start:start+lod['indexCount']])]
        verts = verts[verts['pos'][:,1]<.06]
        bones = np.unique(verts['bones'][verts['weights']>0])
        local = []
        for j in bones:
            weights = (verts['weights']*(verts['bones']==j)).sum(1)/255
            pos = verts['pos'] @ BIND[i,j,:,:3].T+BIND[i,j,:,3]
            local.append(np.column_stack((pos, np.ones(len(pos))))*weights[:,None])
        yield bones, np.hstack(local).T.copy()


SHOES = list(shoes())


def length(v):
    return np.sqrt(np.sum(v*v, axis=-1))


def segment_distance(a, b, c, d):
    """Closest points on two closed segments, including parallel and end cases."""
    u, v, r = b-a, d-c, a-c
    uu, uv, vv = dot(u, u), dot(u, v), dot(v, v)
    ur, vr = dot(u, r), dot(v, r)
    s = np.clip((uv*vr-vv*ur)/np.maximum(uu*vv-uv*uv, 1e-12), 0, 1)
    t = np.clip((uv*s+vr)/np.maximum(vv, 1e-12), 0, 1)
    s = np.clip((uv*t-ur)/np.maximum(uu, 1e-12), 0, 1)
    return length(r+s*u-t*v)


def collisions(p, w):
    # Anatomical cores in metres, excluding the shoulder socket shared by
    # torso and upper arm. Fingers are allowed to touch during claps.
    head = p[:, :, 5] + mv(w[:, 5], [0, .014, .02])
    crown = head + mv(w[:, 5], [0, .084, 0])
    chest = p[:, :, 3] + mv(w[:, 3], [0, .061, .028])
    belly = p[:, :, 1] + mv(w[:, 1], [0, .046, .012])
    parts = []
    for i in (7, 13):
        a, b, c, d = (p[:, :, j] for j in range(i, i+4))
        parts.append([(.74*a+.26*b, b, .041), (b, c, .034), (c, d, .026)])
    tests = {}
    for side, arm in enumerate(parts):
        for j, (a, b, radius) in enumerate(arm):
            key = 'LR'[side]+('upper','fore','hand')[j]
            tests[key+'/head'] = segment_distance(a,b,head,crown).min() - radius - .081
            tests[key+'/body'] = segment_distance(a,b,belly,chest).min() - radius - .113
    for j, (a,b,r) in enumerate(parts[0]):
        for k, (c,d,s) in enumerate(parts[1]):
            tests[f'arms{j}{k}'] = segment_distance(a,b,c,d).min() - r - s
    return min(tests.items(), key=lambda x:x[1])


def drift(xyz, planted):
    # Peak-to-peak displacement during a whole contact, including across wrap.
    worst = 0
    for foot, mask in zip(xyz, planted):
        if not np.any(mask):
            continue
        split = np.argmin(mask)
        ordered = np.roll(foot, -split, axis=0)
        edges = np.diff(np.r_[False, np.roll(mask, -split), False].astype(int))
        for a, b in zip(*[np.flatnonzero(edges==sign) for sign in (1, -1)]):
            worst = max(worst, np.linalg.norm(np.ptp(ordered[a:b, [0,2]], axis=0)))
    return worst


def check(cl, rows):
    errors = []
    if len(rows) != cl['beats']*16 or not cl['loop'] or not np.isfinite(rows).all():
        return ['invalid sample grid'], ''
    q = rows[:, :104].reshape(-1, 26, 4).astype(float)
    if np.max(abs(length(q)-1)) > 1e-5:
        return ['non-unit quaternion'], ''
    cosines = dot(q, np.roll(q, 1, axis=0))
    if cosines.min() < 0:
        errors.append('quaternion flip')
    angle = np.degrees(2*np.arccos(np.clip(cosines[..., 0], -1, 1)))
    if angle.max() > 52:
        errors.append(f'fast joint {angle.max():.1f} at {np.unravel_index(angle.argmax(),angle.shape)}')
    w = Rotation.from_quat(q.reshape(-1,4)).as_matrix().reshape(len(rows),26,3,3)
    p = np.empty((len(AVATARS),len(rows),26,3))
    p[:, :, 0] = rows[:,104:107]*OFFSETS[:,None,0,1:2]
    if length(p[:,:,0][:,:,[0,2]]).max() > .25:
        errors.append('travelling')
    for i in range(1,26):
        parent = CROWD_PARENTS[i]
        p[:,:,i] = p[:,:,parent] + mv(w[:,parent], OFFSETS[:,None,i])
        w[:,i] = w[:,parent] @ w[:,i]
    # Compare the seam displacement and change of velocity with the interior
    # of the phrase, per joint. A genuine impact repeats inside the clip.
    velocity = p-np.roll(p,1,axis=1)
    accel = velocity-np.roll(velocity,1,axis=1)
    for label, data, eps in [('step',velocity,.005), ('accel',accel,.009)]:
        mag = length(data)
        excess = mag[:, :2].max(1)-1.24*mag[:,2:].max(1)
        if excess.max() > eps:
            errors.append(f'seam {label} +{excess.max():.3f}')
    # A twist around a limb can leave joint positions unchanged.
    angular = q-np.roll(q,1,axis=0)
    for diff in (angular, angular-np.roll(angular,1,axis=0)):
        mag = length(diff)
        if (mag[:2].max(0)-1.25*mag[2:].max(0)).max() > .025:
            errors.append('rotational seam')
    for i, s in ((7,1),(13,-1)):
        if (w[:,i,:,2]*w[:,i+1,:,0]*s).sum(1).min() < -.001:
            errors.append('reversed elbow')
        if (w[:,i+1,:,0]*w[:,i+2,:,0]).sum(1).min() < .68:
            errors.append('wrist')
    for i in (18,22):
        if (w[:,i,:,2]*w[:,i+1,:,1]).sum(1).min() < -.001:
            errors.append('reversed knee')
    slip, floor = 0., 1.
    for i in (20,24):
        # Heel and front sole offsets from actual bind ankle height.
        ankle = p[:,:,i]
        def sole(z):
            return ankle + mv(w[:,i], np.stack([0*REST[:,i,1], -REST[:,i,1],
                                                z+0*REST[:,i,1]],axis=-1)[:,None])
        heel, toe = sole(-.065), sole(.178)
        y = np.minimum(heel[:,:,1], toe[:,:,1])
        floor = min(floor, y.min())
        planted = y < .009
        if 'rider' not in cl['tags'] and not planted.any(axis=1).all():
            errors.append('no contact')
        slip = max(slip, drift(heel,planted), drift(toe,planted))
        if 'jump' in cl['tags']:
            impact = planted & ~np.roll(planted,1,axis=1)
            frames = np.nonzero(impact)[1]
            if not len(frames) or np.any(abs((frames+8)%16-8)>1):
                errors.append('landing')
            if y.max() > .30 or y.max(1).min() < .18:
                errors.append(f'air {y.max():.3f}')
    # Also check actual skinned LOD0 shoes, including mixed calf weights.
    for i,(bones, local) in enumerate(SHOES):
        y_transform = np.concatenate((w[:,bones,1], p[i][:,bones,1:2]),axis=-1)
        floor = min(floor, (y_transform.reshape(len(rows),-1) @ local).min())
    if slip > .02 or floor < -.01:
        errors.append('contact')
    phase = np.arange(0,len(rows),16)[:,None]+np.arange(-4,5)
    offset = np.abs(np.argmin(rows[phase,105],axis=1)-4).max()
    if offset>1:
        errors.append('timing')
    applicable = [a['sex']==cl['sex'] or cl['sex']=='any' for a in AVATARS]
    part, gap = collisions(p[applicable],w)
    if gap < 0:
        errors.append(f'{part} {1000*gap:.1f}mm')
    stats = f'beat +/-{offset}f   drift {slip*1000:4.1f}mm   floor {floor*1000:+5.1f}mm   peak {angle.max():4.1f}deg'
    return errors, stats


def validate(clips):
    failed = 0
    for cl in clips:
        errors, stats = check(cl, cl['rows'])
        failed += int(bool(errors))
        print('FAIL' if errors else 'PASS', f"{cl['name']:22}", stats, ', '.join(errors))
    print(f'{len(clips)-failed}/{len(clips)} passed across {len(AVATARS)} rigs (arm capsules on matching rigs)')
    return not failed


if __name__ == '__main__':
    index = json.loads((ASSETS/'clips.json').read_text())
    rows = np.fromfile(ASSETS/index['file'], '<f4').reshape(index['totalFrames'],108)
    for cl in index['clips']:
        i = cl['firstFrame']
        cl['rows'] = rows[i:i+cl['frames']]
    sys.exit(0 if validate(index['clips']) else 1)
