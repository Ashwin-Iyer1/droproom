"""From the project root, with the folder of the Rocketbox animation FBX files:
python -I -B tools/crowd/build_clips.py "path/to/rocketbox/animations"
Uses the current avatar manifest. --no-preview skips the contact sheets.
--out writes clips.bin and clips.json to another folder, for a look before publishing.
"""
import argparse
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
from clips_check import validate
from clips_club import club
from clips_dance import FIRST, HIGH, dance
from clips_rocketbox import import_takes
from clips_social import CALM, MOMENTS, social
from pack import pack_clips
from puppeteer import ASSETS
from render_clips_preview import render_clip_sheets

CREDITS = [
    'Adapted Microsoft Rocketbox animations, Copyright (c) 2020 Microsoft, MIT. '
    'https://github.com/microsoft/Microsoft-Rocketbox (see docs/credits/crowd-dances.md).',
    'Droproom original choreography, retargeting, edits and foot placement.',
]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('rocketbox', type=Path)
    parser.add_argument('--blender', type=Path, default='C:/Program Files/Blender Foundation/Blender 5.1/blender.exe')
    parser.add_argument('--no-preview', action='store_true')
    parser.add_argument('--out', type=Path, default=ASSETS)
    args = parser.parse_args()
    clips = [dance(i, score) for i, score in enumerate(FIRST)]
    takes = import_takes(args.rocketbox,args.blender)
    clips.extend(social(i, score, takes.get(score[0])) for i, score in enumerate(CALM + MOMENTS))
    clips.extend(dance(i+len(FIRST), score) for i, score in enumerate(HIGH))
    clips.extend(club())
    # The two rig families differ by 4 cm across the shoulders. Solve the
    # contact gestures twice so the palms meet on both builds.
    inset = {'clap_kick': .021, 'clap_backbeat': .027, 'heart_hands': .030,
             'applause_chest': .021, 'applause_face': .021}
    for clip in list(clips):
        name = clip['name']
        if name not in inset:
            continue
        clip['sex'] = 'f'
        library, fn = (FIRST+HIGH, dance) if name.startswith('clap_') else (CALM+MOMENTS, social)
        i, score = next((i,s) for i,s in enumerate(library) if s[0]==name)
        variant = fn(i,score,palm_inset=inset[name])
        variant.update(name=name+'_m',sex='m')
        clips.append(variant)
    if not validate(clips):
        sys.exit('Validation failed. Published library unchanged.')
    index = pack_clips(clips, str(args.out), CREDITS)
    print(len(clips), 'clips,', index['totalFrames'], 'frames', flush=True)
    if not args.no_preview and args.out.resolve() == ASSETS.resolve():
        render_clip_sheets(ASSETS, Path(__file__).parent/'preview')


if __name__ == '__main__':
    main()
