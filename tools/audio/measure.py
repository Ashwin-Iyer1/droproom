"""Measure the decoded assets, including the first and second half of each beat."""
import json
import subprocess
from pathlib import Path
import numpy as np
from scipy.signal import butter, sosfilt, welch
from generate_demo import measure_lufs, SR


def measure(asset):
    meta = json.loads(asset.read_text())
    raw = subprocess.check_output(['ffmpeg', '-v', 'error', '-i', str(asset.with_suffix('.ogg')),
                                   '-f', 'f32le', '-ac', '2', '-ar', str(SR), '-'])
    audio = np.frombuffer(raw, '<f4').reshape(-1, 2)
    step = SR * 60 / meta['bpm']
    sub = sosfilt(butter(4, 115, fs=SR, output='sos'), audio.mean(axis=1))
    print(asset.stem, 'LUFS', round(measure_lufs(audio)[0], 2), 'peak dBFS', round(20*np.log10(abs(audio).max()), 2),
          'seam step', np.round(audio[0]-audio[-1], 4))
    print('section    LUFS  crest  corr  kick/bass  octave dBFS from 32 Hz to 16 kHz')
    for section in meta['sections']:
        a, b = [round(step*section[k]) for k in ('startBeat','endBeat')]
        x = audio[a:b]
        f, power = welch(x, fs=SR, nperseg=8192, axis=0)
        octaves = [10*np.log10(power[(f>=hz)&(f<2*hz)].sum()*f[1]/2) for hz in 32*2**np.arange(9)]
        crest = 20*np.log10(abs(x).max()/np.sqrt(np.mean(x*x)))
        corr = np.corrcoef(x.T)[0,1]
        phase = (np.arange(a,b)/step)%1
        balance = 10*np.log10(np.mean(sub[a:b][phase<.25]**2)/np.mean(sub[a:b][phase>=.5]**2))
        print(f"{section['kind']:10} {measure_lufs(x)[0]:5.1f} {crest:5.1f} {corr:5.2f} {balance:6.1f}    ", np.round(octaves).astype(int))


if __name__ == '__main__':
    for asset in sorted((Path(__file__).resolve().parents[2]/'public/assets/demo').glob('demo*.json')):
        measure(asset)

