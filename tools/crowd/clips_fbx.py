"""Blender-only isolated sampler. Emit numeric landmarks through a pipe, no scene files."""
import base64
from pathlib import Path
import sys

import bpy
import numpy as np

NAMES = ['Pelvis','Spine2','Neck','Head','HeadNub','L UpperArm','L Forearm','L Hand',
         'R UpperArm','R Forearm','R Hand','L Thigh','R Thigh','LEye','REye']


def sample(path):
    bpy.ops.wm.read_factory_settings(use_empty=True)
    bpy.ops.import_scene.fbx(filepath=str(path), use_image_search=False)
    arm = next(o for o in bpy.data.objects if o.type=='ARMATURE')
    bones = [arm.pose.bones['Bip01 '+name] for name in NAMES]
    start, end = arm.animation_data.action.frame_range
    if not 5 <= end-start <= 2400:
        raise ValueError('Unexpected take duration')
    data = np.empty((161,len(bones),3),dtype='<f4')
    for i,t in enumerate(np.linspace(start,end,len(data))):
        bpy.context.scene.frame_set(int(t),subframe=float(t%1))
        world = arm.matrix_world
        for j,bone in enumerate(bones):
            x,y,z = world @ bone.head
            data[i,j] = (x,z,-y)
    return data


if __name__=='__main__':
    if not sys.flags.isolated:
        raise RuntimeError('Use isolated Blender')
    folder, *names = sys.argv[sys.argv.index('--')+1:]
    for name in names:
        poses = sample(Path(folder)/(name+'.max.fbx'))
        print('DROPROOM', name, base64.b64encode(poses.tobytes()).decode('ascii'), flush=True)
