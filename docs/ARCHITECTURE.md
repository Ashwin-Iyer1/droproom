# How Droproom fits together

Droproom runs beside rekordbox. rekordbox owns the DDJ-FLX4 and plays the music; Droproom only watches and listens.

```
DDJ-FLX4 ── USB ──> rekordbox ──> speakers
                        │
                        │  its window (UI Automation, on a Mac Accessibility), its analysis files, on Windows also its sound
                        v
              DroproomBridge ── WebSocket on 127.0.0.1, random port and token ──> the page (Electron)

inside the page:
  input/bridge-client ──> sound ──> audio/   beat, bands, drums, risers, rolls (in a worker)
                     └──> decks ──> brain/   what is the DJ doing, where in the track are we, when does the drop come?
                                      │
                                      └──> ShowState + ShowEvents, once per frame
                                              └──> ledwall, lights, fx, venue, booth, crowd, crowdaudio, ui
```

Two switches in `src/app/desktop.ts` tell who does what:

| | `hasHelper` | `listensItself` | |
|---|---|---|---|
| Windows | yes | no | the helper reads the decks, hears rekordbox alone and has the FLX4 while rekordbox is closed |
| Mac | yes | yes | the helper reads the decks. `input/system-sound` hears the computer, `input/web-midi` the FLX4 |
| Browser, or a Mac app without the helper | no | yes | the brain works from the sound alone |

See [PROTOCOL.md](PROTOCOL.md#who-does-what) and [MAC.md](MAC.md).

| Folder | What it does |
|---|---|
| `bridge/` | The input helper, C#. Reads the rekordbox window at least 25 times per second and finds the beat grid and phrases of the loaded tracks in rekordbox's analysis files. On Windows it also captures the sound of rekordbox only, and holds the FLX4's MIDI port while rekordbox is not running. Files that end in `.Windows.cs` or `.Mac.cs` belong to one system, everything else is shared. Protocol: [PROTOCOL.md](PROTOCOL.md) |
| `electron/` | The window, the helper as a child process (restarted when it stops or hangs), the picture of the rekordbox window |
| `src/audio/` | Beat tracking and sound analysis. `dsp-core.ts` finds drums, bass and risers, `clock.ts` the tempo and the beat |
| `src/brain/` | Turns decks and sound into the story of the night. The only place that makes decisions |
| `src/input/` | Connection to the helper; the sound of the computer and MIDI where the page listens itself; the FLX4's messages; the two built-in decks with their auto DJ |
| `src/lights/`, `src/fx/`, `src/ledwall/`, `src/venue/`, `src/booth/`, `src/crowd/` | One visual module each |
| `src/crowdaudio/` | The sound of the room |
| `src/render/`, `src/core/` | Render pipeline, shared lighting, types, coordinates |
| `src/ui/`, `src/app/` | Entrance, display, settings, camera |

## The brain

| File | Question it answers |
|---|---|
| `motion.ts` | Where is the record right now, and is a hand on it? rekordbox shows the time in steps of 0.1 s and we may read it late, but never early. The reading that proves the furthest position defines the line; readings that cannot belong to it are a jump, a hand or a stop. On a Mac the display is drawn only ten times a second (`slowDisplay`): each step is less exact, but there is no doubt about the direction |
| `deck-tracker.ts` | Everything known about one deck: knobs, track, beat grid, position |
| `loops.ts` | Does the record play the same beats again and again? Then the story waits at the end of the loop |
| `lead.ts` | Which of the two records tells the story? The one that drives the room: with the bass, or with a drop that is near |
| `hands.ts` | What do the platter and the pads of the FLX4 say themselves? Only on a Mac, where two programs may listen to it |
| `gestures.ts` | What is the DJ doing: scratch, spin back, loop, loop roll, hot cue, bass cut, filter, cut, mix, clash |
| `clock.ts` | One steady beat for the whole room, from the grid and the kick drum |
| `sound-delay.ts`, `waveform.ts` | How much later than rekordbox's time display does the sound arrive? Every kick that is heard is held against the waveform of the track |
| `track-structure.ts`, `narrator.ts` | Which part of the track is this, and when is the next drop? Planned from the phrases, confirmed by the sound |
| `palettes.ts` | The three colours of the moment: a new look on every drop, or the DJ's own gradient (`setColors`) |

Works with less, too: without a beat grid the sound decides alone, without sound (PC MASTER OUT off) the track analysis runs the show.

### What real sets taught us

Recorded with `tools/live-log.mjs --trace`, replayed with `tools/replay.mjs`. Each point has a test in `tests/brain/`: `live.test.ts`, `loops.test.ts`, `lead.test.ts`, `hands.test.ts`.

- **The sound is late.** With PC MASTER OUT it arrives about 90 ms after the time rekordbox shows. Every position the brain uses is shifted by
  the measured delay, so beats land within about 15 ms of the kicks that are heard. The last value is kept in the settings
  (`delayPc`, `delayController`, and `delayEars` on a Mac, where the app hears the sound in the moment it is made).
- **Waveform bands.** The three bytes of PWV7 and PWV6 are low, mid, high, in this order. A beat's bass is the mean of the squared low band:
  a lone kick counts little, a running bass line fully, which is what people feel.
- **The crossfader** of rekordbox stays at full volume until just before the end (`src/core/crossfader.ts`).
- **During a mix the deck with the bass leads**, not the louder one. A track that is brought in with LOW turned down takes nothing away from the
  crowd; only bass that could be there and does not arrive counts as `bassCut`.
- **A hand on the platter stops the story.** A spin back runs through half the track within a second; phrases and drops wait until the record
  plays again.
- **Small drops need a witness.** The analysis also finds little lifts. They only count when the bass is really heard.
- **A loop does not count down.** Every jump back looked like a new place in the track: the countdown started again, and the beat was pushed
  ahead to line up with it, so everybody raced through their dance. Now the story waits at the end of the loop until the record is past it. The
  bars go on, the tension rises, the wall says WAIT FOR IT. Up to 16 beats are a loop, 32 are a whole phrase and are told again.
- **The beat may jump, people may not.** `skipped` holds all the beats that `beat` has jumped over. Dancers, cameras and walls follow
  `beat - skipped`, which only runs forward.
- **A drop at the end of a loop looks real** until the record jumps back. Without the buttons of the FLX4 nobody can know, so the show takes
  that drop back and builds up again.
- **A fader that is closed for a moment changes nothing**, and neither does one that is still on its way. The record keeps the lead for four beats,
  unless the DJ has cut to the other one's drop.
- **A drop needs a bass that comes in.** A record that is faded in over a running beat, in the middle of its own drop part, is no drop.
- **A pad tells more than its first press.** Nobody can read which hot cue pads are taken. The first press may only have set the cue, so the time
  display has to show a jump. From the second press on the crowd answers at once.
- **Calm on paper, loud in the room.** After six beats of kick and bass it is a groove, whatever the analysis calls that part. A record that takes
  over just before its calm part does not stop the party either.
- **A LOW knob takes away only what is there.** In a part without bass it is no bass cut.

## Frame loop

`StageRuntime` (`src/core/runtime.ts`) runs per frame: `lighting.beginFrame()` -> `module.onEvent()` for each event -> `module.update()`
in the order `ledwall, lights, fx, venue, booth, crowd` -> `lighting.commit()` -> `pipeline.render()`.

A visual module is a folder with an `index.ts` whose default export is a `ModuleFactory` returning a `ShowModule`. `init(ctx)` may be
async (load assets there, call `ctx.reportProgress`). `update(show, ctx)` runs once per frame. Never allocate in `update`: reuse vectors,
colours and arrays. Never use `Date.now()`, `performance.now()` or `Math.random()` in `update`; use `show.time`, `show.beat`,
`show.dt` and a seeded random so screenshots are repeatable. `onEvent` receives one-shot moments.

## Rendering rules

- Renderer: WebGL2 through three.js r188 `WebGLRenderer`. Everything is **linear HDR**; the pipeline tone maps at the end. Values above 1
  are welcome for light sources (LED pixel ~2-4, lamp lens ~10-30, laser core ~6-15). Bloom picks them up.
- **There are no three.js lights.** Do not add any. Surfaces use `ctx.lighting`:
  - `ctx.lighting.patch(new MeshStandardMaterial({...}), { crowdAO, haze, gain })` makes a standard material react to the shared rig.
  - Custom shaders: spread `...ctx.lighting.uniforms` into the uniforms, include `DR_LIGHTING_PARS`, call `drDiffuse(worldPos, normal) * albedo`,
    `drSpecular(...) * f0`, and finish with `drApplyHaze(color, worldPos)`.
  - `scene.environment` is a small procedural club reflection map, tinted live by the light colours.
- Light sources *contribute* each frame: `addWash('stage'|'back'|'left'|'right'|'top', color, intensity)`, `addPool({...})` for every spot
  beam that lands on people, `addStrobe`, `addAmbient`, `addHaze`. Everything is reset each frame and additive.
- Layers: solid objects stay on layer 0 (4x MSAA, depth). Volumetric things (beams, smoke, CO2) go on `LAYER_SOFT`: half resolution,
  **premultiplied alpha** (`CustomBlending`, src One, dst OneMinusSrcAlpha), `depthTest: false`, `depthWrite: false`. Lasers, sparks, lens
  glints go on `LAYER_CRISP`: full resolution, additive (One, One), no depth test. Both must fade against solid objects themselves:
  spread `...ctx.depth`, include `DR_DEPTH_PARS`, multiply by `drSoftFade(-vMvPosition.z, metres)`. `object.layers.set(LAYER_SOFT)` must be
  set on every mesh, children do not inherit it.
- Prefer few draw calls with instancing. Merge static geometry. Procedural textures may be drawn to a canvas once in `init`.

## Units and layout

Metres, Y up. The DJ stands at x = 0, z ~ +0.6 on a 1.4 m stage and looks towards -Z at the crowd. x < 0 is the DJ's left. All shared
positions are in `src/core/venue.ts`; use the constants, do not retype numbers. The main camera is `pov`. The others (`crowd`, `drone`,
`side`, `balcony`) are used for cutaways and must look good too, but **the DJ's view comes first**.

## What the show state means

| Field | Use it for |
|---|---|
| `beat`, `beatPhase`, `barPhase`, `phrasePhase` | all rhythmic motion. `beatPhase` 0 = the kick. Prefer functions of `beat` over timers |
| `kick`, `snare`, `hat` | punches: jump to 1 on the hit, then decay |
| `level`, `bass`, `mid`, `high`, `spectrum[64]` | continuous intensity and visualisers |
| `section` | the story: `silence, intro, groove, breakdown, buildup, drop, outro` |
| `buildup` 0..1 | tension. Everything tightens, speeds up, gets whiter, narrows. 1 right before the drop |
| `skipped` | whole beats that `beat` has jumped over. What moves smoothly follows `beat - skipped` |
| `phraseBeat` | beats since the phrase of the track began, stands still in a loop |
| `dropIn` | beats until the expected drop (Infinity if unknown): lets things anticipate. Never goes back in a loop |
| `dropWaits` | the DJ keeps the drop waiting, with a loop or the LOW knob: show no number, nobody knows when it comes |
| `blackout` | 1 in the beat before the drop: lights off. The black moment makes the drop hit |
| `dropEnergy` | 1 at the drop, fades over ~16 bars: scales the wildest effects |
| `energy` | overall activity right now; `hype` = how well the night is going |
| `loop` | length and beginning of the loop the crowd is hearing (`beats` 0 = none): repeat with it |
| `bassCut`, `filter`, `scratch`, `confusion`, `decks`, `mixer` | the DJ's hands. React visibly: this is what makes it feel connected |
| `palette.a/b/c` | the three colours of the moment (linear RGB). Use them; do not invent others except white, warm white and LED accents |
| `palette.chosen` | the DJ picked the colours: then nothing but them and white, no gold and no pale accent in the lasers |
| `manual.strobe / lasers / blackout` | keyboard overrides, obey while true |

**Section feel.** groove: steady, warm, moving on the bar. breakdown: dark, slow wide movements, one or two colours, few lights, space.
buildup: pulses double (1/4, 1/8, 1/16), beams converge and rise, colour drains to white, then `preDrop` + blackout. drop: everything at once
on beat 1, full contrast changes every beat for 4 bars, then settle into a strong repeating look that changes every 8 bars. outro: thin out.

**Flash safety.** `ctx.quality.reduceFlashing` must stop all flashing faster than 2 per second and soften the rest. `strobeIntensity` scales
strobes. Without reduceFlashing, keep full-screen white flashes under 12 per second and never longer than 8 bars.

## The simulated set (`src/dev/sim-show.ts`), 128 BPM, loops every 90 s

| Time | Beats | What |
|---|---|---|
| 0-15 s | 0-32 | groove (filter sweep at beat 20-28, bass killed 28-32) |
| 15-30 s | 32-64 | breakdown |
| 30-45 s | 64-96 | buildup, blackout during the last beat (44.53-45.0 s) |
| 45-75 s | 96-160 | drop at 45.0 s, scratch at beat 126.5 (59.3 s), CO2 at beat 144 |
| 75-90 s | 160-192 | groove, deck 2 mixed in, bass swap at beat 176 (82.5 s) |

Good test times: 10 (groove), 22 (breakdown), 36 and 43.5 (build-up), 44.7 (blackout), 45.05, 45.3 and 46 (drop), 52 (settled drop), 80 (transition).

## Speed

How to test and measure: [BUILDING.md](BUILDING.md).

Budget at 3840x2160 on an RTX 5080: crowd 5 ms, lights and effects 3.5 ms, venue and LED walls 2 ms, booth 1 ms of GPU time; 1.5 ms of CPU
time per module, crowd 3 ms.
