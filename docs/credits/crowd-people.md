# Droproom crowd people

## Source

The 24 people are based on the **Microsoft Rocketbox Avatar Library**, https://github.com/microsoft/Microsoft-Rocketbox (folder `Assets/Avatars`), under the MIT licence printed below.

| Droproom | Rocketbox avatar |
|---|---|
| `f_party_01` | Adults/Female_Party_01 |
| `f_party_02` | Adults/Female_Party_02 |
| `f_adult_01` | Adults/Female_Adult_01 |
| `f_adult_02` | Adults/Female_Adult_02 |
| `f_adult_03` | Adults/Female_Adult_03 |
| `f_adult_04` | Adults/Female_Adult_04 |
| `f_adult_07` | Adults/Female_Adult_07 |
| `f_adult_08` | Adults/Female_Adult_08 |
| `f_adult_11` | Adults/Female_Adult_11 |
| `f_adult_12` | Adults/Female_Adult_12 |
| `f_adult_13` | Adults/Female_Adult_13 |
| `f_staff_01` | Professions/Security_Female_01 |
| `m_adult_01` | Adults/Male_Adult_01 |
| `m_adult_04` | Adults/Male_Adult_04 |
| `m_adult_06` | Adults/Male_Adult_06 |
| `m_adult_07` | Adults/Male_Adult_07 |
| `m_adult_08` | Adults/Male_Adult_08 |
| `m_adult_09` | Adults/Male_Adult_09 |
| `m_adult_10` | Adults/Male_Adult_10 |
| `m_adult_12` | Adults/Male_Adult_12 |
| `m_adult_16` | Adults/Male_Adult_16 |
| `m_adult_17` | Adults/Male_Adult_17 |
| `m_adult_18` | Adults/Male_Adult_18 |
| `m_staff_01` | Professions/Security_Male_01 |

They end up in `public/assets/crowd/` as `mesh.bin`, `faces.bin`, `manifest.json`, `color-XX.webp` and `detail-XX.webp`. The dances have their own file: [crowd-dances.md](crowd-dances.md).

## What we changed

- Reduced the skeleton to 26 bones and moved the weights to them
- Made four levels of detail per person (about 8000, 2700, 900 and 440 triangles) and baked ambient occlusion into the vertices
- Made three expressions per person (smile, shout, closed eyes) by posing the face bones, stored as offsets per vertex
- Packed body, head and hair textures into one colour atlas and one detail atlas per person, with masks for clothes and hair so that both can be recoloured while the app runs
- Phones, glow sticks, caps, glasses, drinks and signs are original Droproom geometry

## Rebuilding

Put the FBX and TGA files of each avatar into `<work folder>/rocketbox/avatars/<Name>/`, then:

```powershell
python tools/crowd/build_people.py --work <work folder>
node tools/crowd/validate.mjs
```

This needs Blender 5.1 and Python with NumPy, SciPy and Pillow. The contact sheets `tools/crowd/preview/avatars_01.jpg` to `avatars_04.jpg` (levels of detail, expressions) come from `tools/crowd/faces_preview.py`.

## Licence of the Rocketbox library

```text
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
```
