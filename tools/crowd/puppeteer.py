"""Batched two-link puppeteer. Y up, dancer's left +X, facing +Z, metres.
The exported rig has canonical limb axes even though its mesh binds in an A pose.
World-space targets are solved before converting to full parent-local quaternions.
"""
import json
from pathlib import Path

import numpy as np
from scipy.spatial.transform import Rotation

from pack import CROWD_PARENTS

ASSETS = Path(__file__).resolve().parents[2] / 'public/assets/crowd'
AVATARS = json.loads((ASSETS / 'manifest.json').read_text())['avatars']
OFF = np.mean([a['offsets'] for a in AVATARS], axis=0).reshape(26, 3)
H = OFF[0, 1]
ANKLE = .103
T = np.arange(128) / 16
PI = np.pi
sin, cos = np.sin, np.cos


def vec(*args):
    return np.stack(np.broadcast_arrays(*args), axis=-1)


def unit(a):
    return a / np.maximum(1e-9, np.linalg.norm(a, axis=-1, keepdims=True))


def dot(a, b):
    return np.sum(a * b, axis=-1, keepdims=True)


def mv(m, v):
    return (m @ np.asarray(v)[..., None])[..., 0]


def rot(pitch=0, yaw=0, roll=0):
    return Rotation.from_euler('YXZ', vec(yaw, pitch, roll)).as_matrix()


def ease(x):
    u = np.clip(x, 0, 1)
    return u*u*(3 - 2*u)


def solve_two_bone_ik(base, target, l1, l2, pole, min_reach):
    delta = target - base
    along = unit(delta)
    # A soft limit avoids a pop into a straight elbow on a hard reach.
    radius = np.maximum(min_reach, np.linalg.norm(delta, axis=-1, keepdims=True))
    maximum = l1 + l2 - .002
    d = maximum - .016 * np.logaddexp(0, (maximum - radius) / .016) if min_reach > .1 else np.minimum(maximum, radius)
    proj = (l1*l1 - l2*l2 + d*d)/(2*d)
    outward = unit(pole - dot(pole, along)*along)
    mid = proj*along + np.sqrt(np.maximum(0, l1*l1 - proj*proj))*outward
    return unit(mid), unit(d*along - mid)


def columns(*args):
    return np.stack(args, axis=-1)


class Pose:
    """A whole 8-count. Hands are given relative to shoulder height, centred
    on the chest, in a heading frame so leaning doesn't drive a fist into a face.
    """
    def __init__(self, root, pelvis, chest, gaze, spine=None, palm_inset=0):
        self.palm_inset = palm_inset
        self.world = np.tile(np.eye(3), (len(T), 26, 1, 1))
        self.pos = np.zeros((len(T), 26, 3))
        self.pos[:, 0] = root
        self.world[:, 0] = pelvis
        for first, last, weights in ((0, chest, (.24, .59, 1.)), (3, gaze, (.39, 1.))):
            r = self.world[:, first]
            bend = Rotation.from_matrix(r.transpose(0, 2, 1) @ last).as_rotvec()
            for j, w in enumerate(weights, first + 1):
                frame = r @ Rotation.from_rotvec(w*bend).as_matrix()
                self.set(j, spine[j-1] if spine is not None and j <= 3 else frame)
        self.heading = rot(yaw=np.arctan2(chest[:, 0, 2], chest[:, 2, 2]))
        self.center = self.pos[:, 3] + mv(chest, (OFF[6] + OFF[7] + OFF[12] + OFF[13])*.5)

    def set(self, bone, matrix):
        parent = CROWD_PARENTS[bone]
        self.pos[:, bone] = self.pos[:, parent] + mv(self.world[:, parent], OFF[bone])
        self.world[:, bone] = matrix

    def leg(self, s, x, lift, z, turn=0, twist=0, pitch=0):
        i = 18 if s == 1 else 22
        hip = self.pos[:, 0] + mv(self.world[:, 0], OFF[i])
        ankle = vec(x + 0*T, ANKLE + lift, z)
        pole = vec(.23*s + twist + 0*T, 0., 1.)
        u, v = solve_two_bone_ik(hip, ankle, -OFF[i+1, 1], -OFF[i+2, 1], pole, .05)
        axis = unit(np.cross(u, v))
        for j, d in ((i, u), (i+1, v)):
            self.set(j, columns(axis, -d, np.cross(axis, -d)))
        self.set(i+2, rot(pitch, s*.065 + turn))
        self.set(i+3, self.world[:, i+2])

    def arm(self, s, x, y, z, curl=.45, roll=0, flex=0, tilt=0, flare=.48,
            shrug=0, pole=None, target=None, hand=None, push=0):
        i = 6 if s == 1 else 12
        raised = ease((y+.2)/.62)
        self.set(i, self.world[:, 3] @ rot(0, -s*(.05+.18*z+push), s*(.28*raised+shrug)))
        if target is None:
            target = self.center + mv(self.heading, vec(s*(x-self.palm_inset), y, z))
        shoulder = self.pos[:, i] + mv(self.world[:, i], OFF[i+1])
        if pole is None:
            pole = mv(self.heading, vec(s*flare, -.65, -.88+.64*raised))
        u, v = solve_two_bone_ik(shoulder, target, abs(OFF[i+2, 0]), abs(OFF[i+3, 0]), pole, .172)
        axis = unit(np.cross(v, s*u))
        for j, d in ((i+1, u), (i+2, v)):
            self.set(j, columns(s*d, axis, np.cross(s*d, axis)))
        palm = self.world[:, i+2] @ rot(s*roll) @ rot(0, s*tilt, s*flex)
        self.set(i+3, palm if hand is None else hand)
        self.set(i+4, self.world[:, i+3] @ rot(roll=-s*curl))
        self.set(i+5, self.world[:, i+4] @ rot(roll=-s*curl*1.12))

    def rows(self):
        local = self.world.copy()
        local[:, 1:] = self.world[:, CROWD_PARENTS[1:]].transpose(0, 1, 3, 2) @ self.world[:, 1:]
        q = Rotation.from_matrix(local.reshape(-1, 3, 3)).as_quat().reshape(len(T), 26, 4)
        q[1:] *= np.cumprod(np.where(dot(q[:-1], q[1:]) < 0, -1, 1), axis=0)
        return np.column_stack((q.reshape(len(T), -1), self.pos[:, 0]/H, 0*T)).astype('<f4')


def make_loop_clip(name, tags, energy, pose, sex='any'):
    return dict(name=name, beats=8, frames=len(T), loop=True, energy=energy,
                tags=tags.split(), sex=sex, rows=pose.rows())
