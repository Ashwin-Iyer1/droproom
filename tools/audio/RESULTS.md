# Audio verification

Run `npx vitest run tests/audio` for the assertions. Run `node tools/audio/evaluate.mjs --tracks` and `node tools/audio/evaluate.mjs --synth` for the tables. The latter accepts `--rekordbox-wav <path>` for an explicitly supplied local capture. The recording is not packaged.

Tempo error is the absolute difference between reference tempo and median reported BPM. Phase is median absolute grid error at reference beats, using the preceding display sample. Both use the portion after eight seconds, or the last 5.5 seconds for changes of tempo. Kick F1 uses one-to-one matching within 45 ms. Impact times are detection delays from the reference returns, followed by the number of false detections. CPU measures Node process time per second of audio, including sampling and onset collection. Decoding and fixture generation are excluded.

| Case | BPM error | Phase ms | Kick F1 | Impacts right / false | Delay ms | CPU ms/s |
|---|---:|---:|---:|---:|---:|---:|
| demo.ogg (no hint) | 0.004 | 1.1 | 0.994 | 2 / 0 | 22, 27 | 13.18 |
| demo.ogg (hint +80ms) | 0.000 | 0.9 | 0.988 | 2 / 0 | 22, 27 | 10.55 |
| demo.ogg (hint -80ms) | 0.000 | 0.9 | 0.988 | 2 / 0 | 22, 27 | 10.47 |
| demo2.ogg (no hint) | 0.010 | 0.7 | 0.998 | 2 / 0 | 24, 24 | 10.59 |
| demo2.ogg (hint +80ms) | 0.000 | 0.7 | 0.983 | 2 / 0 | 24, 24 | 10.51 |
| demo2.ogg (hint -80ms) | 0.000 | 0.7 | 0.983 | 2 / 0 | 24, 24 | 9.89 |
| house 44100 | 0.02 | 1.2 | 1.000 | 0 / 0 | — | 24.75 |
| house 124 | 0.03 | 1.3 | 1.000 | 0 / 0 | — | 14.10 |
| techno 138 | 0.00 | 1.0 | 1.000 | 0 / 0 | — | 10.15 |
| hiphop90 | 0.00 | 3.1 | 1.000 | 0 / 0 | — | 11.75 |
| halftime140 | 0.00 | 3.0 | 1.000 | 0 / 0 | — | 10.38 |
| dnb174 | 0.04 | 4.7 | 1.000 | 0 / 0 | — | 11.75 |
| broken125 | 0.00 | 3.0 | 1.000 | 0 / 0 | — | 11.71 |
| hard cut 124 to 138 | 0.01 | 0.8 | 1.000 | 0 / 0 | — | 12.00 |
| pitch ramp 126 to 136.1 | 0.00 | 3.8 | 1.000 | 0 / 0 | — | 11.71 |
| pitch ramp 126 to 115.9 | 0.01 | 3.8 | 1.000 | 0 / 0 | — | 10.42 |
| blend swap | 0.01 | 0.9 | 1.000 | 0 / 0 | — | 10.27 |
| blend 30ms | 0.01 | 1.1 | 1.000 | 0 / 0 | — | 10.76 |
| echo out | 0.00 | 0.7 | 1.000 | 0 / 0 | — | 12.29 |
| master ride | 0.01 | 0.9 | 0.989 | 0 / 0 | — | 11.64 |
| toms | — | - | 0 false | 0 / 0 | — | 10.33 |
| bass kill 1beats | 0.02 | 2.0 | 1.000 | 0 / 0 | — | 10.94 |
| bass kill 2beats | 0.03 | 1.8 | 1.000 | 1 / 0 | 33 | 12.34 |
| bass kill 4beats | 0.01 | 0.9 | 1.000 | 1 / 0 | 32 | 10.94 |
| filter sweep riser | 0.00 | 1.1 | 0.970 | 1 / 0 | 30 | 13.65 |
| crowd loud 126 | 0.01 | 0.7 | 1.000 | 0 / 0 | — | 12.75 |
| very quiet 126 (-30dB) | 0.01 | 0.6 | 1.000 | 0 / 0 | — | 13.69 |
| clipping 126 | 0.01 | 0.3 | 0.985 | 0 / 0 | — | 8.81 |
| pure vocal no kicks | — | - | 0 false | 0 / 0 | — | 12.50 |
| pure bassline no kicks | — | - | 0 false | 0 / 0 | — | 10.80 |
| vinyl scratch | — | - | 0 false | 0 / 0 | — | 8.00 |
| silence | — | - | 0 false | 0 / 0 | — | 10.33 |
| Supplied capture | — | — | — | — | — | 10.20 |

The supplied 75-second capture was 76% silent. There were 32 detected kicks, zero impacts and a median 130.43 BPM during confident active frames. No ground truth was provided. A separate test checked a four-beat bass kill returning without a concurrent kick at the swap.

## Demos

The built-in decks read `demo.json` and `demo2.json` under the demo asset directory and resolve each Ogg through its metadata. Run `python tools/audio/generate_demo.py` or `python tools/audio/generate_demo2.py` to render, and `python tools/audio/measure.py` to inspect decoded octave bands, stereo correlation, crest factor and low-end contrast by section.

| Track | Duration | Key | BPM | Drops at beats | Decoded LUFS | True peak dBTP | Build / groove mean riser |
|---|---:|---|---:|---|---:|---:|---:|
| Nocturne Pulse | 3m 33s | F minor | 126 | 160, 320 | −9.46 | −0.3 | 0.70 / 0.01 |
| Black Glass | 3m 00s | C minor | 128 | 128, 288 | −9.52 | −0.6 | 0.78 / 0.01 |

The first groove's low end is 6.4 dB louder in the first quarter of the beat than in the offbeat half, up from 5.2 dB. The remaster increased the first groove-to-breakdown contrast from 1.7 to 8.7 LU. On the first drop the two lowest octaves measure about 6–8 dB above the midrange, slightly bass-forward against the +5 dB pink reference. The second track keeps the low end prominent and the mids darker. Its 32-beat mix windows carry drums without a lead. Both files decoded to their exact intended lengths with zero initial timing offset.

## Integration limits

Use the refined phase for animation, the deck grid for bar and phrase, and the kick envelope for immediate punches. Combine impact with a prior buildup or breakdown to identify a drop. A short EQ return can produce the same onset. Prefer deck motion over audio-only scratch inference. The demo synth and synthetic mixtures do not establish performance on all DJ sets. Quiet or clickless kicks may be missed, and dense percussion can obscure the exact roll subdivision. The kick, bass and level thresholds were reached together in 10.2–18.9 ms across 48 isolated kick placements measured at hop boundaries. Capture buffering, Worker scheduling and display latency are additional.

