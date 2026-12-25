"""
Facial expressions for the crowd, made by posing the Rocketbox face bones.

Three morph targets per person (see CROWD_FACE_STRIDE in src/core/crowd-format.ts): smile, shout, closed.
The result is one offset per source vertex. avatar_export.py stores the offsets as mesh attributes BEFORE decimation, so every LOD
gets them with the same interpolation as its positions and upper and lower lip can never be mixed up.

Pure numpy, no Blender import. Space: Droproom (metres, x = the person's left, y up, z forward).
"""
import numpy as np

EXPRESSIONS = ('smile', 'shout', 'closed')
# distance between the eyes for which the millimetre values below were tuned
REFERENCE_EYE_DISTANCE = 0.062
# keep a little headroom below CROWD_FACE_RANGE (0.04 m)
MAX_OFFSET = 0.0396


def _rot_x(deg):
    a = np.radians(deg)
    c, s = np.cos(a), np.sin(a)
    return np.array([[1, 0, 0], [0, c, -s], [0, s, c]])


# Bone moves in millimetres (out = away from the middle of the face, up, forward). 'M' bones have no side.
# jaw = opening angle, lid_top / lid_bottom = rotation of the eyelids around the eyeball, all in degrees.
SMILE = {
    'jaw': 4.0, 'lid_top': 3.0, 'lid_bottom': 9.0,
    'MouthCorner': (11.0, 10.0, -7.0), 'Caninus': (5.0, 5.0, -0.5), 'Upperlip': (4.0, 4.0, -1.8), 'MUpperLip': (0, 3.2, -1.6),
    'Cheek': (2.5, 6.5, 3.5), 'Masseter': (3.0, 1.5, 0.0), 'MouthBottom': (5.0, 1.6, -2.4), 'MBottomLip': (0, -0.6, -1.0),
    'OuterEyebrow': (0, 1.2, 0), 'InnerEyebrow': (0, 0.8, 0), 'MMiddleEyebrow': (0, 0.4, 0), 'MNose': (0, 0.5, 0),
}
SHOUT = {
    'jaw': 19.0, 'lid_top': -3.0, 'lid_bottom': 3.0,
    'MouthCorner': (1.5, 1.0, -2.0), 'Caninus': (1.0, 3.2, 0.5), 'Upperlip': (0.8, 3.6, 0.5), 'MUpperLip': (0, 3.6, 0.5),
    'Cheek': (0.5, 3.0, 1.5), 'Masseter': (-0.5, -2.0, 0.0), 'MouthBottom': (1.0, -1.0, 0.5), 'MBottomLip': (0, -1.0, 0.5),
    'OuterEyebrow': (0, 5.0, 0), 'InnerEyebrow': (0, 5.5, 0), 'MMiddleEyebrow': (0, 4.5, 0), 'MNose': (0, 0.8, 0),
}
CLOSED = {
    'jaw': 0.0, 'lid_top': 45.0, 'lid_bottom': 9.0,
    'OuterEyebrow': (0, -1.0, 0), 'InnerEyebrow': (0, -0.8, 0), 'MMiddleEyebrow': (0, -0.5, 0), 'Cheek': (0, 0.8, 0),
}
POSES = {'smile': SMILE, 'shout': SHOUT, 'closed': CLOSED}
JAW_CHILDREN = ('MBottomLip', 'LMouthBottom', 'RMouthBottom', 'MTongue')


def expression_offsets(pos, weights, pivots, pose):
    """pos (N,3); weights {bone: (N,)}; pivots {bone: (3,)}; bone names without the 'Bip01 ' prefix. Returns (N,3) offsets in metres."""
    pos = np.asarray(pos, dtype=np.float64)
    out = np.zeros_like(pos)
    eye_distance = abs(pivots['LEye'][0] - pivots['REye'][0])
    unit = 0.001 * eye_distance / REFERENCE_EYE_DISTANCE
    jaw = _rot_x(pose.get('jaw', 0.0))

    for bone, w in weights.items():
        if bone not in pivots or not np.any(w > 0):
            continue
        side = 1.0 if bone[0] == 'L' else -1.0 if bone[0] == 'R' else 0.0
        kind = bone[1:] if side else bone
        moved = pos
        if bone == 'MJaw' or bone in JAW_CHILDREN:
            moved = (pos - pivots['MJaw']) @ jaw.T + pivots['MJaw']
        if kind in ('EyeBlinkTop', 'EyeBlinkBottom'):
            # lids slide over the eyeball. Positive rotation around +x turns the front of the ball downwards
            eye = pivots[('L' if side > 0 else 'R') + 'Eye']
            angle = pose.get('lid_top', 0.0) if kind == 'EyeBlinkTop' else -pose.get('lid_bottom', 0.0)
            moved = (pos - eye) @ _rot_x(angle).T + eye
        move = pose.get(kind)
        if move is not None:
            moved = moved + np.array([side * move[0], move[1], move[2]]) * unit
        out += w[:, None] * (moved - pos)

    length = np.linalg.norm(out, axis=1, keepdims=True)
    return out * np.minimum(1.0, MAX_OFFSET / np.maximum(length, 1e-9))


def all_offsets(pos, weights, pivots):
    return {name: expression_offsets(pos, weights, pivots, POSES[name]) for name in EXPRESSIONS}
