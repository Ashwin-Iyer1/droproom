"""Retarget Rocketbox social and cheer takes using animated anatomical landmarks."""
import base64
from pathlib import Path
import subprocess

import numpy as np
from scipy.interpolate import CubicSpline
from scipy.ndimage import gaussian_filter1d

from puppeteer import T, ease, mv, unit, columns

SOURCES = {
    'talk_explain': 'f_gestic_talk_excited_01',
    'talk_listen': 'm_gestic_talk_relaxed_01',
    'cheer_spin': 'f_cheer_04',
    'cheer_roar': 'm_cheer_01',
    'wave_hello': 'f_wave_01',
    'look_around': 'm_idle_look_around_01',
}


def import_takes(folder, blender):
    args = [str(blender), '-b', '--factory-startup', '--disable-autoexec', '--python-exit-code', '1',
            '--python', str(Path(__file__).with_name('clips_fbx.py')), '--', str(folder.resolve()), *SOURCES.values()]
    proc = subprocess.run(args, capture_output=True, check=False, timeout=55)
    result = {}
    for line in proc.stdout.splitlines():
        if line.startswith(b'DROPROOM '):
            _, key, data = line.split()
            result[key.decode('ascii')] = np.frombuffer(base64.b64decode(data,validate=True),'<f4').reshape(161,15,3)
    if proc.returncode or set(result)!=set(SOURCES.values()):
        raise RuntimeError('Blender could not sample the Rocketbox takes. Check the input folder and Blender version.')
    return {name: landmarks(result[key]) for name,key in SOURCES.items()}


def landmarks(data):
    if not np.isfinite(data).all():
        raise ValueError('Invalid FBX motion')
    # Preserve the active part of a take and blend its two resting handles.
    curve = CubicSpline(np.linspace(-1,9,len(data)), gaussian_filter1d(data,1.3,axis=0))
    time = np.where(T>7,T-8,T)
    blend = ease((1-time)/2)[:,None,None]
    pos = curve(time)*(1-blend) + curve(np.minimum(9,time+8))*blend
    def frame(across, upwards):
        z = unit(np.cross(across,upwards))
        x = unit(np.cross(upwards,z))
        return columns(x,unit(upwards),z)
    chest = frame(pos[:,5]-pos[:,8],pos[:,2]-pos[:,0])
    head = frame(pos[:,13]-pos[:,14],pos[:,4]-pos[:,3])
    hip = frame(pos[:,11]-pos[:,12],pos[:,1]-pos[:,0])
    relative = pos[:,0]-pos[:,0].mean(0)
    arms = [mv(chest.transpose(0,2,1),pos[:,j]-pos[:,j-2]) for j in (7,10)]
    return relative,hip,chest,head,arms
