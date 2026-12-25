"""
Rebuilds the people of the crowd with one command:

    python tools/crowd/build_people.py --work <work folder> [--steps export,atlas,pack] [--only f_party_01,m_adult_04]

<work folder>/rocketbox/avatars/<Name>/ holds the downloaded FBX and TGA files (see docs/credits/crowd-people.md),
<work folder>/processed/avatars/<id>/ gets the intermediate meshes. Result: manifest.json, mesh.bin, faces.bin and the *.webp atlases in
public/assets/crowd/. The dances (clips.json, clips.bin) are built separately by build_clips.py.

Steps: export = Blender, meshes with 4 LODs, AO and facial expressions (about 2 s per person)
       atlas  = colour and detail textures      pack = binary files and manifest (always for everybody)
"""
import argparse
import json
import subprocess
import sys
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from atlas import build_avatar_atlases  # noqa: E402
from pack import pack_people  # noqa: E402
from roster import AVATAR_ROSTER, AVATAR_TUNING  # noqa: E402

BLENDER = r'C:\Program Files\Blender Foundation\Blender 5.1\blender.exe'
ASSETS = HERE.parents[1] / 'public' / 'assets' / 'crowd'
# enough to be quick, few enough to leave the PC usable
WORKERS = 6
CREDITS = ['Microsoft Rocketbox Avatar Library (MIT License) - https://github.com/microsoft/Microsoft-Rocketbox']


def build_atlas(job):
    name, tex_dir, npz, color, detail = job
    info = build_avatar_atlases(tex_dir, npz, color, detail, AVATAR_TUNING.get(name))
    return f"ATLAS {name:12s} cloth {info['cloth_pct']:.0f}% {info['color_kb'] + info['detail_kb']:.0f} kB"


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--work', required=True)
    ap.add_argument('--steps', default='export,atlas,pack')
    ap.add_argument('--only', default='')
    args = ap.parse_args()
    steps = args.steps.split(',')
    only = set(filter(None, args.only.split(',')))
    source = Path(args.work).resolve() / 'rocketbox' / 'avatars'
    processed = Path(args.work).resolve() / 'processed' / 'avatars'
    if not source.is_dir():
        sys.exit(f'No downloaded avatars in {source}')
    chosen = [(i, a) for i, a in enumerate(AVATAR_ROSTER) if not only or a['id'] in only]

    if 'export' in steps:
        cfg = {'out_dir': str(processed), 'avatars': []}
        for _, a in chosen:
            cfg['avatars'].append({'id': a['id'], 'sourceName': a['name'], 'sex': a['sex'], 'fbx': str(source / a['name'] / f"{a['name']}.fbx")})
        cfg_path = processed.parent / 'export.json'
        cfg_path.write_text(json.dumps(cfg), encoding='utf-8')
        run = subprocess.run([BLENDER, '-b', '--python-exit-code', '1', '-P', str(HERE / 'avatar_export.py'), '--', str(cfg_path)],
                             capture_output=True, text=True, encoding='utf-8', errors='replace')
        print('\n'.join(line for line in run.stdout.splitlines() if line.startswith('EXPORTED')))
        if run.returncode != 0:
            sys.exit(run.stdout[-3000:] + run.stderr[-3000:])

    if 'atlas' in steps:
        jobs = [(a['id'], str(source / a['name'] / 'Textures'), str(processed / a['id'] / 'mesh_lods.npz'),
                 str(ASSETS / f'color-{i:02d}.webp'), str(ASSETS / f'detail-{i:02d}.webp')) for i, a in chosen]
        with ProcessPoolExecutor(WORKERS) as pool:
            for line in pool.map(build_atlas, jobs):
                print(line)

    if 'pack' in steps:
        entries = [{'id': a['id'], 'processed_dir': str(processed / a['id']), 'color_file': f'color-{i:02d}.webp', 'detail_file': f'detail-{i:02d}.webp'}
                   for i, a in enumerate(AVATAR_ROSTER)]
        manifest = pack_people(entries, str(ASSETS), CREDITS)
        print(f"PACKED {len(entries)} people, {manifest['mesh']['vertexCount']} vertices, {manifest['mesh']['indexCount'] // 3} triangles")


if __name__ == '__main__':
    main()
