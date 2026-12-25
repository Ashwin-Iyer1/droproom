# Droproom

You stand behind the decks. In front of you is a club with 1,200 people, lasers, strobes, CO₂ jets and flames. You play your real set in rekordbox on your DDJ-FLX4, and the room reacts to what you do.

<!-- GitHub only -->
![The first beat of a drop, seen from behind the decks](docs/pictures/drop.jpg)

| | Windows 11 | Mac (macOS 14.2 or newer) |
|---|---|---|
| Demo set, played by the DDJ-FLX4 or by itself | yes | yes |
| Your own set in rekordbox | complete: the crowd follows your decks, mixer, sound and the phrases of your tracks | the same, once you allow Droproom to see the rekordbox window. Without that the crowd follows the sound |
| Where to get it | **[Download](https://github.com/Ashwin-Iyer1/droproom/releases/latest)** | **[Download](https://github.com/Ashwin-Iyer1/droproom/releases/latest)**, for Apple chips (M1 or newer) |

This page describes version 1.1.0. The downloads are still 1.0.0: there the Mac app follows the sound alone, and a loop before a drop starts the countdown again. Until 1.1.0 is out you can [build it yourself](docs/BUILDING.md).

Unpack the zip and open Droproom. It is free and not signed, so your computer warns you the first time:

- **Windows:** click **More info**, then **Run anyway**.
- **Mac:** click **Done**, not the blue *Move to Trash*. Then open System Settings → Privacy & Security, scroll down and click **Open Anyway**.

<!-- /GitHub only -->
## Start

1. Connect the DDJ-FLX4 and open rekordbox in **PERFORMANCE** mode.
2. In rekordbox, show the **Mixer** panel and turn on **PC MASTER OUT** (top right).
3. Open `Droproom.exe`. The entrance shows whether rekordbox, its sound and the FLX4 are connected. Type your name for the LED wall and click **Open the doors**.
4. Play.

rekordbox keeps playing the music and stays in control of the FLX4. Droproom runs beside it, best on a second monitor. `F` or `F11` switches to full screen.

### On a Mac

1. Open `Droproom.app`. If macOS says *“Droproom” Not Opened*, click **Done**, not the blue *Move to Trash*. Then System Settings → Privacy & Security → **Open Anyway**.
2. Open rekordbox in **PERFORMANCE** mode and show the **Mixer** panel. At the entrance click **Allow it in System Settings** and turn on Droproom in the list. macOS calls this permission *Accessibility*. Droproom only looks at your decks, it never clicks anything. If you say no, the crowd follows the sound alone, without a countdown to the drop.
3. Click **Open the doors** and allow Droproom to hear the sound of your Mac. Nothing is recorded.
4. Play.

### Without rekordbox

Click **Play the demo set**. Two built-in tracks play by themselves. If the FLX4 is connected and rekordbox is closed, touch any control and you take over the built-in decks: play, cue, sync, load, faders, EQ, filter, crossfader, tempo, loops, pads (hot cue, beat jump, beat loop), Beat FX and scratching all work.

> This show uses strobe lights and lasers, which can trigger seizures in some people. **Reduced flashing** at the entrance or in the settings replaces the strobes with slow, soft changes.

## What the room reacts to

| You do | They do |
|---|---|
| Play towards a drop | Hands go up, the lights get faster and whiter, the LED wall counts down, the room goes black, and everything hits on the first beat |
| Turn LOW down and back up | The room holds its breath, then jumps when the bass returns |
| Swap the bass between two tracks | They notice when it comes back. A track you bring in with LOW turned down does not dim the party |
| Loop | The LED wall is caught in the loop too, and the lights hit every time it starts again |
| Loop the last bars before a drop | The countdown stops, the wall says WAIT FOR IT, and the tension rises until you let the record go |
| Sweep the filter | The colors fade to white and back |
| Scratch or spin back | They point and shout, and the lights follow your platter |
| Hot cue, loop roll, Beat FX, hard cut | A burst of light, and they answer it |
| Mix two tracks cleanly | Applause |
| Let two tracks clash | Confused faces, hands over ears, and the lights stumble |
| Stop the drop at the last moment | They realise you fooled them |
| Stop the music | The house lights come up a little and they wait for you |

Drops are known in advance from the phrase analysis that rekordbox stores for your tracks. If a track has not been analysed, Droproom listens and reacts when the bass comes in.

## Light colors

The colors follow the music: every drop brings new ones. If you want one look for the whole night, open the settings and pick a gradient, for example **Orange to red**, or choose **Your own** and set two colors. Beams, lasers, LED walls and room lights then stay between those two. `G` goes to the next gradient while you play.

## Keys

| Key | |
|---|---|
| `1` – `5` | Views: behind the decks, in the crowd, above the floor, side of the stage, balcony |
| `C` | Let the cameras cut by themselves |
| Drag, scroll, double-click | Look around, zoom, look ahead again |
| `Space` `K` `J` `P` | Drop, CO₂, confetti, flames |
| `S` `L` `B` | Hold for strobes, lasers, blackout |
| `W` | Wave at the crowd |
| `G` | Next light colors |
| `M` `H` `F` | Mute the crowd, hide the display, full screen |
| `Esc` | Settings |

## If something is not right

| You see | Do this |
|---|---|
| The rekordbox lamp is orange | The text next to it says what is missing: PERFORMANCE mode, the Mixer panel, or a minimised window |
| Windows says "Windows protected your PC" | The app is not signed. Click **More info**, then **Run anyway**. If there is no such button, *Smart App Control* is turned on: it blocks every app that is not signed |
| The sound lamp stays dark while you play | On Windows, turn on **PC MASTER OUT** in rekordbox. On a Mac: System Settings → Privacy & Security → **Screen & System Audio Recording** → allow Droproom, then open it again |
| Lights hit a little late or early | Play one track alone for half a minute: Droproom measures how late your PC plays the sound, corrects it and remembers it. For the rest there is Settings → **Light timing** |
| The crowd is too loud or too quiet | Settings → **Crowd volume** |
| The picture is not smooth | Leave Settings → **Quality** on *Automatic*: Droproom finds out what your computer can draw. If that is not enough, choose Medium or Low |
| Drops come without a countdown | The track has no phrase analysis. In rekordbox: right-click the track → Analyze Track, with Phrase turned on |

## What it reads, and what it does not do

- It reads the controls in the rekordbox window, the sound of rekordbox, and the analysis files of your library. It changes nothing in any of them and sends nothing to the FLX4 while rekordbox is open.
- On a Mac it hears everything the Mac plays, and the movements of the FLX4.
- It records nothing, never opens a microphone, and never connects to the internet.
- The laptop in the booth shows a live picture of your rekordbox window (on a Mac not yet). No other window is captured.

<!-- GitHub only -->
## More pictures

| | |
|---|---|
| ![Lasers over the crowd](docs/pictures/lasers.jpg) | ![In the crowd](docs/pictures/crowd.jpg) |
| ![Phone lights in the breakdown](docs/pictures/breakdown.jpg) | ![The light colors Orange to red](docs/pictures/orange-to-red.jpg) |

## For developers

Needs [Node.js 24](https://nodejs.org) and the [.NET 10 SDK](https://dotnet.microsoft.com/download).

```
npm install
npm run build        # page, desktop shell, input helper
npm start            # run it
npm test             # unit tests
npm run release      # the finished app in release/Droproom
```

| | |
|---|---|
| [docs/BUILDING.md](docs/BUILDING.md) | build, test, measure, package, let GitHub build it |
| [docs/MAC.md](docs/MAC.md) | **the Mac: what works, permissions, what was measured, signing** |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | how the parts fit together |
| [docs/PROTOCOL.md](docs/PROTOCOL.md) | how the input helper talks to the app, and how to write another one |
| [docs/DECISIONS.md](docs/DECISIONS.md) | why it is built this way, and what did not work |
| [docs/PUBLISHING.md](docs/PUBLISHING.md) | itch.io step by step, and other stores |
| [docs/reference/flx4-and-rekordbox.md](docs/reference/flx4-and-rekordbox.md) | facts about the DDJ-FLX4, the rekordbox window and its analysis files |
| [CREDITS.md](CREDITS.md) | where people, dances, sounds and the typeface come from, with their licences |
| [AGENTS.md](AGENTS.md) | rules for working on it, for people and coding agents |

<!-- /GitHub only -->
## About

Droproom is free under the [MIT License](LICENSE): use it, change it, pass it on. The people, six of the dances, the crowd's voices and the typeface were made by others and keep their own licences: [CREDITS.md](CREDITS.md).

Works with rekordbox and the DDJ-FLX4. Droproom is an unofficial fan project, not affiliated with, endorsed or sponsored by AlphaTheta Corporation or Pioneer Corporation. rekordbox, Pioneer DJ and DDJ-FLX4 are trademarks of their owners.
