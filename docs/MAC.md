# Droproom on a Mac

What works today, what to do on the first evening with a Mac, and how to get from there to the full version.

Written in December 2026. GitHub's Macs have built, started and tried Droproom ([what they have proven](#what-a-real-mac-has-proven)), but nobody has tried it yet with a DDJ-FLX4 and rekordbox beside it. Everything marked **unproven** is a well-founded guess. Please replace the guesses with what you find.

## What works today

| | Windows | Mac |
|---|---|---|
| The club, the crowd, all lights, views, settings | yes | yes |
| Demo set | yes | yes |
| Demo set, played by the FLX4 while rekordbox is closed | yes | yes (**unproven** with a real FLX4) |
| The crowd hears your set in rekordbox | yes, rekordbox alone | yes, everything the Mac plays (tried with another program, **unproven** with rekordbox) |
| The controller in the booth moves with yours | yes | yes, through MIDI (**unproven** beside rekordbox) |
| The crowd notices your bass cuts, filters, scratches, loops, mixes | yes | not yet |
| Countdown to the drop, from rekordbox's phrase analysis | yes | not yet: the crowd reacts when the bass comes in |
| Live picture of rekordbox on the laptop in the booth | yes | not yet |

The reason is the input helper, the small second program that reads rekordbox ([PROTOCOL.md](PROTOCOL.md)). It exists for Windows only. Without it the page does two things by itself: it listens to the sound of the computer and it talks to the FLX4 with Web MIDI.

How much the sound alone is worth:

- **The beat.** In 33 freely licensed house, techno, minimal, trance and disco records the tempo was right 98% of the time, in most of them within ten seconds. Drum & bass is felt at half the tempo, and records without a steady drum stay a riddle ([the numbers](DECISIONS.md#without-the-helper-what-the-sound-alone-can-do)).
- **The drops.** In a recorded five-minute set with six drops, four came at the right moment, one came 32 beats late, one was missed, and there was one too many.

What would the crowd make of your own records? That can be answered on any computer: `node tools/hear.mjs track.mp3` (needs ffmpeg). With a set recorded on Windows: `node tools/replay.mjs set.json --sound 1`.

## What a real Mac has proven

`.github/workflows/build.yml` runs on a Mac with an Apple chip and macOS 26, starts the finished app like a double click, and looks at it:

| | |
|---|---|
| Building and packaging, ad hoc signature | works |
| Unit tests | all pass, except for five that need ffmpeg and are skipped there (`brew install ffmpeg`) |
| Start | the entrance is ready after 4 to 21 seconds. The first start takes longest |
| The demo set | plays, the crowd hears it |
| Speed | 26 to 41 pictures per second at 1024×768 on the virtual graphics card of that machine. A real Mac should do much better, but nobody has measured one |
| The question of macOS | appears when the doors open, with the right name and text (picture below) |
| After **Don't Allow** | nothing breaks, and the app says where to allow it |
| After **Allow** | the crowd hears a beat that another program plays, finds its tempo, and notices when it stops. No restart needed |
| A downloaded copy | macOS gives its usual warning, not the hopeless *“is damaged”*. The settings then offer **Open Anyway**, and the app from the zip works |
| The programs that look at the Mac (`tools/mac/`) | compile and read a window |

![macOS asks: “Droproom” would like access to record your system audio](pictures/mac-question.jpg)

Not tried, because those machines have neither: rekordbox and a DDJ-FLX4.

## The first evening

### 1. Set up the Mac

You need macOS 14.2 or newer. Older versions cannot let an app hear other apps this way.

```
xcode-select --install                     Apple's command line tools: git, the Swift compiler, codesign
```

Install [Node.js 24](https://nodejs.org) (the macOS installer), then:

```
git clone https://github.com/Ashwin-Iyer1/droproom.git
cd droproom
npm install
npm run release
open release/Droproom/Droproom.app
```

Only to send your changes back you have to log in once, with the [GitHub CLI](https://cli.github.com): `gh auth login`.

You can also skip all this and [download the finished app](https://github.com/Ashwin-Iyer1/droproom/releases/latest). macOS then refuses to open it the first time, because it was downloaded and is not signed by a registered developer. Click **Done**: the blue button would throw the app away. Then open *System Settings → Privacy & Security*, scroll down and click **Open Anyway**. An app you have built on the same Mac opens at once.

![macOS says: “Droproom” Not Opened. The buttons are Move to Trash and Done](pictures/mac-warning.png)

### 2. The demo set

Close rekordbox, connect the FLX4, start Droproom. The entrance should say *Connected.* next to DDJ-FLX4. Click **Play the demo set** and touch the controller: from then on you play the built-in decks.

### 3. Your set

Start rekordbox, start Droproom, click **Open the doors**. macOS asks: *“Droproom” would like access to record your system audio.* That is the permission to listen. Click **Allow**. Nothing is stored.

If the crowd stays quiet: *System Settings → Privacy & Security → Screen & System Audio Recording*, allow Droproom under *System Audio Recording Only*, quit it and open it again.

Three things decide whether this works with your setup. Write down the answers, they are worth gold for the next steps:

1. **Where does the sound go?** If rekordbox plays only through the FLX4, does the Mac still hear it? If not, turn on PC MASTER OUT in rekordbox's audio settings.
2. **Does the controller move in the booth while rekordbox runs?** macOS lets several programs listen to one MIDI device, so it should.
3. **How late are the lights?** *Settings → Light timing* corrects it. Without the helper the delay cannot be measured automatically.

### 4. What can this Mac see?

This takes a minute and answers most questions about the full version. rekordbox in PERFORMANCE mode with the Mixer panel shown, FLX4 connected, a track playing:

```
npm run mac:check
```

macOS asks for the Accessibility permission for your terminal (from macOS 27.3 it is called [System & App Protection Override](https://support.apple.com/en-us/148830)). Allow it and start the command again. It reads the rekordbox window, listens to the FLX4 and looks for the analysis files. It clicks, changes and sends nothing. The report goes to `mac-report/`, which is ignored by git because it holds the names of your tracks.

The important lines:

| Line | Good | If not |
|---|---|---|
| `found EQ/ISO (High) knob …` and eleven more | the helper can work exactly like the one for Windows | see [If the window cannot be read](#if-the-window-cannot-be-read) |
| `… ms per round` | below 60 ms for all values | read the few important values more often than the others, as the Windows helper does |
| `listening to DDJ-FLX4: ok`, and packets while rekordbox runs | [step 1](#step-1-the-mixer-from-midi) is easy | the helper has to get the mixer from the window |
| `analysis files: .DAT …, .EXT …, .2EX …` | countdowns are possible | look at the folder named in the line above |

## The way to the full version

The steps are independent and each one is a visible improvement. The order is by effort.

### Step 1: the mixer from MIDI

The biggest gain for the least work, without any permission and without reading rekordbox at all.

On a Mac the page already gets every message of the FLX4 while rekordbox runs, and `mirror()` in `src/main.ts` already puts faders, EQ, filter and crossfader into the decks of the brain. But `followRekordbox()` tells the brain `decksKnown = false`, so it uses them only for the picture of the controller. The brain cannot simply be told that it knows the decks, because it does not know where the records are.

What is missing is a third state in the brain, *the mixer is known, the records are not*:

- `src/brain/brain.ts`: `decksKnown` becomes something like `known: 'nothing' | 'mixer' | 'everything'`. Everything about positions, grids and plans needs `everything`. Everything about bass cuts, filter, effects, scratching and which deck is heard needs only `mixer`.
- `src/brain/gestures.ts` decides which deck is heard from faders, crossfader and *playing*. Without positions, *playing* has to come from the play button (note `0B`) and the sound.
- `mirror()` ignores buttons, pads and jog wheels today. The decoder (`src/input/flx4.ts`) already understands them.
- The FLX4 only says where a fader stands when it is moved. At the start assume: faders up, EQ in the middle, crossfader in the middle. Never ask the controller for its positions beside rekordbox: rekordbox would get the answers too.

Tests to extend: `tests/e2e/standalone.mjs` (pretended Mac) and `tests/brain/`.

### Step 2: the helper

Write a program that keeps to [PROTOCOL.md](PROTOCOL.md) and put it at `dist-bridge/DroproomBridge`. The app starts it by itself, and `npm run release` puts it into the package.

**The short way: reuse the Windows helper.** .NET runs on a Mac too, and more than a third of the helper has nothing to do with Windows:

| File | On a Mac |
|---|---|
| `Protocol.cs`, `Server.cs` | as they are |
| `AnlzIndex.cs` | as it is, except for the two folders at the top (`DefaultAnlzRoot`, `DefaultCachePath`) |
| `Program.cs` | as it is, except for one call that tells Windows about screen scaling |
| `RekordboxReader.cs` | new: the Accessibility API instead of UI Automation. The logic around it (what is read how often, how a new layout is noticed) can stay |
| `AudioCapture.cs` | new: a CoreAudio process tap |
| `MidiPort.cs` | new and much shorter: CoreMIDI, and no fight about the port |

The project needs a second target (`net10.0` next to `net10.0-windows`) and one folder per system. The Apple parts can be called from C# directly, or live in a small Swift library.

**The other way: all in Swift.** Cleaner to sign and smaller, but the analysis files (1,400 lines) have to be written again.

#### The window

`AXUIElementCreateApplication(pid)`, walk the tree once, keep the elements that matter, then read `AXValue` of those again and again. `tools/mac/probe.swift` does exactly this and is a good start.

rekordbox is made with JUCE, the same toolkit on both systems. On Windows its controls carry a help text whose first line names them, for example `Channel Fader:`. JUCE passes the same text to macOS as `AXHelp`. **Unproven** for rekordbox. The names and value ranges are in [reference/flx4-and-rekordbox.md](reference/flx4-and-rekordbox.md#uia-map). Apple's *Accessibility Inspector* (part of Xcode) shows them with a mouse click.

#### If the window cannot be read

Then take the mixer from MIDI (step 1), and find the position in the track in another way:

- the analysis files know the beats and phrases of every track in the library, and the sound tells which beat is heard. What is missing is only which track is playing
- rekordbox writes its history about a minute after a track was started ([unbox](https://github.com/erikrichardlarson/unbox) reads it). Late, but early enough for most drops
- Ableton Link in PERFORMANCE mode gives tempo and beat, not the track

What to stay away from: reading rekordbox's memory. [rkbx_link](https://github.com/grufkork/rkbx_link) does it well, but it needs administrator rights and a re-signed rekordbox, and it breaks with every update.

#### The analysis files

`~/Library/Pioneer/rekordbox/share/PIONEER/USBANLZ/…`, the same format as on Windows ([source](https://docs.rs/crate/rekord-ripper/0.1.0/source/src/db.rs)). If the library was moved, `db-path` in `~/Library/Application Support/Pioneer/rekordboxAgent/storage/options.json` tells where it is ([pyrekordbox](https://github.com/dylanljones/pyrekordbox)). Only read. Never open the database.

#### The sound of rekordbox alone

Since macOS 14.2 an app can tap one process: `CATapDescription` with rekordbox's process, `AudioHardwareCreateProcessTap`, then an aggregate device that reads from it. Good examples: [AudioCap](https://github.com/insidegui/AudioCap) (BSD-2) and [audiotee](https://github.com/makeusabrew/audiotee) (MIT). `audiotee --include-processes <pid>` is a quick way to find out whether rekordbox can be heard at all.

Until then the crowd hears the whole computer, Droproom itself excluded.

### Step 3: the picture of rekordbox on the laptop

`openLaptopVideo()` in `src/app/desktop.ts` asks the desktop shell for the capture id of the rekordbox window. The helper has to send the window number (`CGWindowID`) as `hwnd` in the `window` message, then `electron/main.ts` finds the window. macOS wants the *Screen Recording* permission for this and reminds the user about it every month, so make it optional.

## How the app hears the Mac without a helper

`src/input/system-sound.ts` calls `getDisplayMedia`. The desktop shell answers with a picture of its own window, which is thrown away, and `audio: 'loopback'`, which is the sound of the computer.

- Since Electron 39 this uses CoreAudio taps on macOS 14.2 and newer ([Electron](https://www.electronjs.org/docs/latest/api/desktop-capturer)). Another page of the same manual still says "only supported on Windows". That page is out of date: it works (Electron 45, macOS 26).
- The app needs `NSAudioCaptureUsageDescription` in its `Info.plist` (`tools/release.mjs` adds it). Without the text or without the permission there is **no error message**, only a sound track that has already ended. The page notices this and tells the user where to allow it.
- The permission belongs to the program that *started* the app. With `npm start`, or when you start the file inside the package from a terminal, macOS asks for the terminal and not for Droproom, and most terminals do not have that text. **For anything with sound use the packaged app and start it with a double click or `open`.**
- To be asked again: `tccutil reset AudioCapture club.droproom.app`.

## Signing

macOS ties permissions to the signature of an app.

| Signature | How | Good for |
|---|---|---|
| none ("ad hoc") | `npm run release` | trying it out. After **every** new build macOS forgets the permission for the sound: remove Droproom from the list in the settings and allow it again |
| your own certificate, free | *Keychain Access → Certificate Assistant → Create a Certificate*, type *Code Signing*, then `npm run release -- --sign "<its name>"` | working on it: the permission is said to survive new builds |
| Apple Developer Program, 99 USD a year | `npm run release -- --arch universal --zip 1 --sign "Developer ID Application: …" --notarize droproom` | giving it to others: it opens with a double click |

For the last line store your login once: `xcrun notarytool store-credentials droproom` ([Apple's guide](https://developer.apple.com/documentation/security/customizing-the-notarization-workflow)). Without notarisation everybody who downloads the app has to go through *Open Anyway* once ([Apple](https://support.apple.com/guide/mac-help/mh40616/mac)).

Never change the bundle id `club.droproom.app` after the first public version, or every user loses settings and permissions.

The Mac App Store is not an option for the full version: its apps live in a sandbox and may not look into other apps.

## Traps

- **Silence is not always silence.** A tap without permission delivers zeros. If the lamp stays dark while music plays, it is the permission, not the code.
- **Bluetooth headphones and AirPlay** add a delay. *Light timing* goes from -150 to +200 ms.
- **The fan.** On a MacBook start with *Settings → Quality → Medium*. The picture was made for a fast PC graphics card and has not been measured on a Mac.
- **Notch and menu bar.** Full screen is `F` or `F11`.
- **The microphone.** Droproom never needs it. If macOS asks for the microphone, something is wrong: do not allow it.
- **An Intel Mac** works with `--arch x64` or `universal`, but its graphics may be too slow.

## Sources

Electron: [desktopCapturer](https://www.electronjs.org/docs/latest/api/desktop-capturer), [session](https://www.electronjs.org/docs/latest/api/session), [breaking changes](https://www.electronjs.org/docs/latest/breaking-changes). Apple: [Core Audio taps](https://developer.apple.com/documentation/coreaudio/capturing-system-audio-with-core-audio-taps), [lost permissions](https://developer.apple.com/forums/thread/795739), [MIDI services](https://developer.apple.com/documentation/coremidi/midi-services). AlphaTheta: [DDJ-FLX4](https://www.pioneerdj.com/en-us/product/controller/ddj-flx4/overview/) (no driver needed), [macOS 26 support](https://www.pioneerdj.com/en/landing/support-for-macos-tahoe-26/), [rekordbox manual](https://cdn.rekordbox.com/files/20260807093645/rekordbox7.2.18_manual_EN.pdf) (the Mixer panel is hidden when a controller is connected: page 173).
