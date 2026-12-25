# Building Droproom

Everything a developer needs, from a fresh computer to a file that can be given away. For the Mac there is more in [MAC.md](MAC.md).

## What you need

| | Windows | Mac |
|---|---|---|
| [Node.js 24](https://nodejs.org) or newer (22 is too old) | yes | yes |
| [.NET 10 SDK](https://dotnet.microsoft.com/download) | yes, for the input helper | yes, for the input helper. Without it the app follows the sound alone |
| Apple's command line tools: `xcode-select --install` | | yes, for the helper, the Mac package and the checks |
| [Google Chrome](https://www.google.com/chrome/) | only for the tests that use a browser | same |
| [ffmpeg](https://ffmpeg.org) (`winget install ffmpeg`, `brew install ffmpeg`) | optional: two test files need it to decode the demo music, without it they are skipped | same |
| Python 3 with NumPy, SciPy and Pillow, Blender 5.1 | only to rebuild people, dances, sounds or the icon | same |

The finished app needs none of this.

.NET for one user of a Mac, without an administrator's password: `curl -fsSL https://dot.net/v1/dotnet-install.sh | bash -s -- --channel 10.0`. It goes into `~/.dotnet`, and the build finds it there. If you choose other folders, for .NET or for its packages (`NUGET_PACKAGES`), their paths must not contain a space, or linking the helper fails.

## Start it

```
git clone https://github.com/Ashwin-Iyer1/droproom.git
cd droproom
npm install
npm run build
npm start
```

| Command | What it does |
|---|---|
| `npm run build` | page into `dist/`, desktop shell into `dist-electron/`, input helper into `dist-bridge/` (on a Mac without .NET it is left out) |
| `npm start` | runs the desktop app from these folders |
| `npm run dev` | only the page, with live reload, at http://127.0.0.1:5180. `/dev.html` shows single modules with a simulated set |
| `npm run release` | the finished app: `release/Droproom/Droproom.exe` or `release/Droproom/Droproom.app` |
| `npm run typecheck` | TypeScript, strict |

To work on the page inside the desktop app, start `npm run dev`, set the environment variable `DROPROOM_DEV_URL=http://127.0.0.1:5180/` and run `npm start` in a second terminal.

## Test it

| Command | What it checks | Needs |
|---|---|---|
| `npm test` | brain, sound analysis, FLX4 messages, crowd, crowd sound, colours (about 20 s) | nothing |
| `npm run test:app` | the app like a user would use it: demo set, keys, settings, a pretended helper with rekordbox and FLX4, a pretended Mac (about a minute and a half) | Chrome |
| `npm run build && node tests/e2e/desktop.mjs` | the desktop app with the real helper, also when the helper hangs | Windows, a desktop |
| `npm run release && node tests/e2e/start.mjs --exe release/Droproom/Droproom.app` | does the finished app start, play and end? (`Droproom.exe` on Windows). On a Mac `--beat 1` also plays a beat out loud and checks that the crowd hears it | a desktop |
| `npm run release && node tests/e2e/mac-decks.mjs --exe release/Droproom/Droproom.app` | the whole way from a rekordbox window to the crowd, with a pretended rekordbox that turns its knobs | a Mac without rekordbox running, the Accessibility permission for the terminal |
| `dist-bridge/DroproomBridge --selftest` | the helper's own tests. On a Mac add `tests/bridge/rekordbox-mac-window.jsonl`: a recorded rekordbox window, read like a real one | nothing |
| `node tests/bridge/client.mjs --seconds 10` | does a helper keep to [the protocol](PROTOCOL.md)? | a helper |

No test opens the microphone, takes the FLX4 away from rekordbox or records anything.

## Look at it and measure it

```
node tools/shot.mjs --app "demo=1&beat=150" --beats 158,160.2,168 --out tests/shots/app     pictures of the real app at exact beats
node tools/shot.mjs --mods lights,crowd --t 46 --cam pov --out tests/shots/mix              pictures of single modules
node tools/store-pictures.mjs                                                                the pictures in the README and on the store page, taken again
node tools/frame-profile.mjs --vsync 1 --size 3840x2160                                      time per frame and module
node tools/light-levels.mjs --from 318                                                       brightness of the crowd per beat, flashes per second
node tools/sound-levels.mjs --from 150                                                       loudness of music and crowd
node tools/live-log.mjs --seconds 60 --trace set.json                                        what the club would do with the set that plays in rekordbox (Windows)
node tools/replay.mjs set.json                                                               what today's brain does with that recorded set, in a second
node tools/replay.mjs set.json --sound 1                                                     the same without rekordbox's data: what the sound alone makes of it
node tools/replay.mjs set.json --mac 1                                                       for a set that was recorded on a Mac
node tools/hear.mjs track.mp3 --bpm 126                                                      what the crowd hears in a record: tempo, kicks, parts, drops (needs ffmpeg)
```

Pictures and measurements use the real graphics card in a Chrome without a window.

## Package it

`npm run release` builds all parts and puts one folder into `release/`. It never touches a copy that is running.

| Option | Meaning |
|---|---|
| `--zip 1` | also makes `release/Droproom-<version>-windows.zip` or `…-mac-arm64.zip` for a download |
| `--arch universal` | Mac: one app for Apple chips and Intel. Default: the chip of this Mac |
| `--helper 0` | Mac: leaves out the input helper. Without this option a release needs the .NET SDK, so that nobody gives away half an app by accident |
| `--sign "<certificate>" --notarize <profile>` | Mac: see [MAC.md](MAC.md#signing) |
| `--fuses 0` | leaves Electron's debugging switches in. Only for `tests/e2e/desktop.mjs --exe …`, never for a version you give away |

The version number comes from `package.json`. The README in the package is the one of this repository without the parts between `<!-- GitHub only -->` marks.

A Mac package can only be made on a Mac, a Windows package only on Windows. If you do not have both, GitHub does:

## Let GitHub build it

*Actions → Build → Run workflow* and choose `mac`, `windows` or `both`, or on the command line:

```
gh workflow run build.yml -f system=mac
gh run watch
gh run download --name droproom-macOS
```

The run does the type check, the unit tests, the helper's own tests, a start test with pictures, and uploads the finished zip for 14 days. On the Mac it also answers macOS's question about the sound, first with no and then with yes, and checks that the crowd hears a beat from another program (`.github/press.swift` presses the button). A pretended rekordbox shows whether the helper can follow the decks there. And it unpacks the zip like a download, to see the warning that visitors get. It only runs when you ask for it. For a public repository like this one it is free. In a private copy GitHub counts the minutes against a free monthly allowance ([prices](https://docs.github.com/en/billing/reference/actions-runner-pricing)), and a Mac costs about six times as much as Windows.

## Where things are

| Folder | |
|---|---|
| `src/` | the page: picture, sound analysis, brain, user interface ([ARCHITECTURE.md](ARCHITECTURE.md)) |
| `electron/` | the window around it |
| `bridge/` | the input helper, C# ([PROTOCOL.md](PROTOCOL.md)). `dotnet build -p:For=mac` compiles the Mac's version on Windows: good for a look and its self test, not for reading a window |
| `public/assets/` | people, dances, crowd sounds, demo music |
| `tools/` | packaging, pictures, measurements, and the scripts that made the assets |
| `tools/mac/` | finds out what a Mac can see of rekordbox and the FLX4 |
| `tests/` | see above. `tests/shots/` is for pictures and stays out of git |
| `docs/credits/` | where every asset comes from and how to rebuild it |

## Rebuild the assets

Not needed to build the app: the finished files are in `public/assets/`.

| What | Command | Notes |
|---|---|---|
| People | `python tools/crowd/build_people.py --work <folder>` | needs the Rocketbox avatars, see [credits/crowd-people.md](credits/crowd-people.md) |
| Dances | `python -I -B tools/crowd/build_clips.py <folder with the Rocketbox animations>` | see [credits/crowd-dances.md](credits/crowd-dances.md) |
| Crowd sounds | `python tools/crowdaudio/build_assets.py` | needs the recordings, see [credits/crowdaudio.md](credits/crowdaudio.md) |
| Demo music | `python tools/audio/generate_demo.py`, `generate_demo2.py` | made from nothing but numbers |
| Icon | `python tools/make-icon.py` | writes `icon.png`, `icon.ico`, `icon.icns` |

`node tools/crowd/validate.mjs` checks people and dances afterwards.
