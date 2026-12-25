# Droproom crowd dances

The library contains 82 eight-beat loops. Frame zero is the downbeat. The contact sheets show 13 views across the first two beats, then samples at 3, 4, 5.5 and 7 beats. Cyan traces the left wrist, orange the right wrist and green the pelvis. Paths cover the full phrase. Each sheet uses a skinned LOD2 avatar and a common floor line.

## Rebuilding

From the project root, supply the directory containing the Rocketbox animation FBXs. The build reads the current avatar manifest and mesh, runs one headless Blender process, validates the output, publishes with pack_clips and generates the JPEGs. It uses Python with NumPy, SciPy and Pillow. The default Blender executable is Blender 5.1 for Windows. Use --blender to override it, --no-preview to skip the sheets or --out to write the two clip files to another folder for a look first.

```powershell
python -I -B "tools/crowd/build_clips.py" "path/to/rocketbox/animations"
python -I -B "tools/crowd/clips_check.py"
node "tools/crowd/validate.mjs"
```

The checker reads the packed data independently. It evaluates all frames for joint direction, rotation continuity, wrap displacement and acceleration, downbeat timing, root travel, contacts, foot drift and floor penetration. It tests heel and toe positions and skins the bottom 6 cm of the LOD0 shoes. Head, chest and arm collision tests use capsules on compatible rigs. These tests cover single clips before runtime blends, overlays, inter-person contact or prop placement. The seated rider has no floor contact. Its pelvis is in the same coordinate system as the standing poses, so the runtime must subtract the seated pelvis height from the desired mount height.

## Sources and modifications

- **Authored** means original Droproom choreography, using beat functions, world-space targets and two-bone inverse kinematics. No motion capture is involved. The 13 club dances in `clips_club.py` are keyed by hand as scores of steps, knee bends, body angles and hand positions; weight transfer, heel roll and the delay of head and hands are computed from them. The two rig families have separate contact poses for heart hands and claps. The hand rig combines four fingers, so individual finger gestures are approximate.
- **Rocketbox** uses six [Microsoft Rocketbox animations](https://github.com/microsoft/Microsoft-Rocketbox/tree/master/Assets/Animations/all_animations_max_motextr_static) under the [MIT licence](https://github.com/microsoft/Microsoft-Rocketbox/blob/master/LICENSE.md). We sampled the animated landmarks, blended the loop ends and combined the gestures with authored foot placement, gaze and arm targets. The preview meshes are from the same Microsoft library.

## Clip index

| Clip | Tags | Energy | Rig | Source | Sheet |
|---|---|---:|---|---|---:|
| `bounce_pocket` | bounce | 0.46 | any | Authored | [01](../../tools/crowd/preview/clips_01.jpg) |
| `bounce_chest` | bounce | 0.62 | any | Authored | [01](../../tools/crowd/preview/clips_01.jpg) |
| `bounce_loose` | bounce | 0.53 | any | Authored | [01](../../tools/crowd/preview/clips_01.jpg) |
| `two_step_tap` | twostep | 0.48 | any | Authored | [01](../../tools/crowd/preview/clips_01.jpg) |
| `two_step_skip` | twostep | 0.66 | any | Authored | [01](../../tools/crowd/preview/clips_01.jpg) |
| `hip_pendulum` | groove | 0.43 | any | Authored | [01](../../tools/crowd/preview/clips_01.jpg) |
| `hip_figure_eight` | groove | 0.57 | any | Authored | [02](../../tools/crowd/preview/clips_02.jpg) |
| `pump_left` | fistpump | 0.82 | any | Authored | [02](../../tools/crowd/preview/clips_02.jpg) |
| `hands_up_spring` | handsUp | 0.81 | any | Authored | [02](../../tools/crowd/preview/clips_02.jpg) |
| `hands_up_roll` | handsUp | 0.75 | any | Authored | [02](../../tools/crowd/preview/clips_02.jpg) |
| `jump_driver` | jump | 0.90 | any | Authored | [02](../../tools/crowd/preview/clips_02.jpg) |
| `jump_throw` | jump | 0.96 | any | Authored | [02](../../tools/crowd/preview/clips_02.jpg) |
| `jump_open` | jump handsUp | 0.98 | any | Authored | [03](../../tools/crowd/preview/clips_03.jpg) |
| `clap_kick` | clap | 0.77 | f | Authored | [03](../../tools/crowd/preview/clips_03.jpg) |
| `sway_dream` | sway | 0.27 | any | Authored | [03](../../tools/crowd/preview/clips_03.jpg) |
| `idle_shy` | idle | 0.07 | any | Authored | [03](../../tools/crowd/preview/clips_03.jpg) |
| `idle_waiting` | idle | 0.09 | m | Authored | [03](../../tools/crowd/preview/clips_03.jpg) |
| `idle_cool` | idle | 0.12 | f | Authored | [03](../../tools/crowd/preview/clips_03.jpg) |
| `idle_tired` | idle | 0.05 | any | Authored | [04](../../tools/crowd/preview/clips_04.jpg) |
| `weight_shift` | idle | 0.14 | any | Authored | [04](../../tools/crowd/preview/clips_04.jpg) |
| `sway_close` | sway | 0.22 | any | Authored | [04](../../tools/crowd/preview/clips_04.jpg) |
| `sway_tipsy` | sway | 0.33 | any | Authored | [04](../../tools/crowd/preview/clips_04.jpg) |
| `nod_sub` | nod | 0.26 | any | Authored | [04](../../tools/crowd/preview/clips_04.jpg) |
| `nod_half` | nod | 0.19 | any | Authored | [04](../../tools/crowd/preview/clips_04.jpg) |
| `talk_explain` | talk | 0.21 | any | Rocketbox `f_gestic_talk_excited_01.max.fbx` | [05](../../tools/crowd/preview/clips_05.jpg) |
| `talk_listen` | talk | 0.13 | any | Rocketbox `m_gestic_talk_relaxed_01.max.fbx` | [05](../../tools/crowd/preview/clips_05.jpg) |
| `drink_long` | drink | 0.14 | any | Authored | [05](../../tools/crowd/preview/clips_05.jpg) |
| `drink_taste` | drink | 0.19 | any | Authored | [05](../../tools/crowd/preview/clips_05.jpg) |
| `look_around` | idle | 0.10 | any | Rocketbox `m_idle_look_around_01.max.fbx` | [05](../../tools/crowd/preview/clips_05.jpg) |
| `phone_film` | phone | 0.24 | any | Authored | [05](../../tools/crowd/preview/clips_05.jpg) |
| `phone_light` | torch | 0.32 | any | Authored | [06](../../tools/crowd/preview/clips_06.jpg) |
| `build_rise` | reach handsUp | 0.73 | any | Authored | [06](../../tools/crowd/preview/clips_06.jpg) |
| `wave_slow` | armWave | 0.34 | any | Authored | [06](../../tools/crowd/preview/clips_06.jpg) |
| `wave_ocean` | armWave | 0.46 | any | Authored | [06](../../tools/crowd/preview/clips_06.jpg) |
| `low_wait` | crouch | 0.44 | any | Authored | [06](../../tools/crowd/preview/clips_06.jpg) |
| `reach_dj` | reach | 0.71 | any | Authored | [06](../../tools/crowd/preview/clips_06.jpg) |
| `point_dj` | point | 0.69 | any | Authored | [07](../../tools/crowd/preview/clips_07.jpg) |
| `cheer_salute` | cheer | 0.79 | any | Authored | [07](../../tools/crowd/preview/clips_07.jpg) |
| `cheer_victory` | cheer | 0.91 | any | Authored | [07](../../tools/crowd/preview/clips_07.jpg) |
| `cheer_roar` | cheer | 0.94 | m | Rocketbox `m_cheer_01.max.fbx` | [07](../../tools/crowd/preview/clips_07.jpg) |
| `cheer_spin` | cheer | 0.86 | f | Rocketbox `f_cheer_04.max.fbx` | [07](../../tools/crowd/preview/clips_07.jpg) |
| `cheer_pull` | cheer | 0.88 | any | Authored | [07](../../tools/crowd/preview/clips_07.jpg) |
| `applause_chest` | applause | 0.53 | f | Authored | [08](../../tools/crowd/preview/clips_08.jpg) |
| `applause_face` | applause | 0.68 | f | Authored | [08](../../tools/crowd/preview/clips_08.jpg) |
| `wave_hello` | wave | 0.48 | any | Rocketbox `f_wave_01.max.fbx` | [08](../../tools/crowd/preview/clips_08.jpg) |
| `heart_hands` | heart | 0.39 | f | Authored | [08](../../tools/crowd/preview/clips_08.jpg) |
| `no_way` | shock | 0.63 | any | Authored | [08](../../tools/crowd/preview/clips_08.jpg) |
| `shrug_what` | shrug | 0.21 | any | Authored | [08](../../tools/crowd/preview/clips_08.jpg) |
| `shrug_one` | shrug | 0.16 | any | Authored | [09](../../tools/crowd/preview/clips_09.jpg) |
| `block_noise` | earsCovered | 0.22 | any | Authored | [09](../../tools/crowd/preview/clips_09.jpg) |
| `wonder` | lookUp | 0.31 | any | Authored | [09](../../tools/crowd/preview/clips_09.jpg) |
| `on_shoulders` | rider | 0.89 | any | Authored | [09](../../tools/crowd/preview/clips_09.jpg) |
| `support_rider` | carrier | 0.55 | any | Authored | [09](../../tools/crowd/preview/clips_09.jpg) |
| `rail_hang` | barrier | 0.38 | any | Authored | [09](../../tools/crowd/preview/clips_09.jpg) |
| `rail_drive` | barrier | 0.62 | any | Authored | [10](../../tools/crowd/preview/clips_10.jpg) |
| `balcony_watch` | balcony | 0.16 | any | Authored | [10](../../tools/crowd/preview/clips_10.jpg) |
| `balcony_wave` | balcony | 0.34 | any | Authored | [10](../../tools/crowd/preview/clips_10.jpg) |
| `door_guard` | security | 0.04 | any | Authored | [10](../../tools/crowd/preview/clips_10.jpg) |
| `jump_compact` | jump | 0.88 | any | Authored | [10](../../tools/crowd/preview/clips_10.jpg) |
| `jump_windup` | jump | 0.95 | any | Authored | [10](../../tools/crowd/preview/clips_10.jpg) |
| `jump_anthem` | jump handsUp | 1.00 | any | Authored | [11](../../tools/crowd/preview/clips_11.jpg) |
| `headbang_whiplash` | headbang | 0.93 | any | Authored | [11](../../tools/crowd/preview/clips_11.jpg) |
| `clap_backbeat` | clap | 0.60 | f | Authored | [11](../../tools/crowd/preview/clips_11.jpg) |
| `running_man` | twostep | 0.81 | any | Authored | [11](../../tools/crowd/preview/clips_11.jpg) |
| `house_jack` | twostep groove | 0.61 | any | Authored | [11](../../tools/crowd/preview/clips_11.jpg) |
| `house_skate` | twostep groove | 0.67 | any | Authored | [11](../../tools/crowd/preview/clips_11.jpg) |
| `house_switch` | twostep groove | 0.64 | any | Authored | [12](../../tools/crowd/preview/clips_12.jpg) |
| `bounce_bass` | bounce | 0.59 | any | Authored | [12](../../tools/crowd/preview/clips_12.jpg) |
| `two_step_coast` | twostep | 0.54 | any | Authored | [12](../../tools/crowd/preview/clips_12.jpg) |
| `shuffle_heel` | twostep | 0.73 | any | Authored | [12](../../tools/crowd/preview/clips_12.jpg) |
| `hip_ripple` | groove | 0.51 | any | Authored | [12](../../tools/crowd/preview/clips_12.jpg) |
| `shoulder_roll` | groove | 0.55 | any | Authored | [12](../../tools/crowd/preview/clips_12.jpg) |
| `pump_right` | fistpump | 0.87 | any | Authored | [13](../../tools/crowd/preview/clips_13.jpg) |
| `pump_trade` | fistpump | 0.92 | any | Authored | [13](../../tools/crowd/preview/clips_13.jpg) |
| `superfan_whip` | superfan groove | 0.94 | any | Authored | [13](../../tools/crowd/preview/clips_13.jpg) |
| `superfan_krump` | superfan groove | 0.98 | any | Authored | [13](../../tools/crowd/preview/clips_13.jpg) |
| `superfan_cut` | superfan fistpump | 0.96 | any | Authored | [13](../../tools/crowd/preview/clips_13.jpg) |
| `clap_kick_m` | clap | 0.77 | m | Authored | [13](../../tools/crowd/preview/clips_13.jpg) |
| `applause_chest_m` | applause | 0.53 | m | Authored | [14](../../tools/crowd/preview/clips_14.jpg) |
| `applause_face_m` | applause | 0.68 | m | Authored | [14](../../tools/crowd/preview/clips_14.jpg) |
| `heart_hands_m` | heart | 0.39 | m | Authored | [14](../../tools/crowd/preview/clips_14.jpg) |
| `clap_backbeat_m` | clap | 0.60 | m | Authored | [14](../../tools/crowd/preview/clips_14.jpg) |

## Microsoft Rocketbox licence

MIT License

Copyright (c) 2020 Microsoft

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

