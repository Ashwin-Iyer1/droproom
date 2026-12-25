# Decisions

Why Droproom is built the way it is, and what was tried and did not work. Read this before you change direction: most detours have been taken already.

## How the show learns what the DJ does

**The problem.** On Windows a MIDI device belongs to one program at a time. While rekordbox runs, it has the DDJ-FLX4, and nobody else can listen.

**What was tried**

| Way | Result |
|---|---|
| Open the FLX4's MIDI port beside rekordbox (WinMM and WinRT) | refused, rekordbox holds it |
| Read the FLX4 as a HID device | it sends nothing there |
| Watch the USB traffic with Windows' own tracing | needs administrator rights, and the contents of the messages are not in it |
| Listen to the FLX4's own sound output | nothing arrives |
| A virtual MIDI cable between controller and rekordbox | not tried: rekordbox would no longer recognise its controller, and the DJ would have to install something |
| Read rekordbox's memory | not tried: breaks with every update, looks like cheating software to virus scanners |
| A cable from the FLX4 back into the PC | works, but quiet, and it only gives sound |

**What works, and is used:** three things together, all read only.

1. The controls in the rekordbox window, through the interface that screen readers use (UI Automation, on a Mac Accessibility): faders, EQ, crossfader, filter, titles, tempo, time.
2. The sound of rekordbox alone, through Windows' process loopback. It needs PC MASTER OUT. On a Mac the sound of the whole computer.
3. The analysis files that rekordbox writes for every track: beat grid, phrases, cues, waveform. They make the countdown to the drop possible.

Each of them can be missing, and the show goes on with the others.

**The controller is free when rekordbox is closed.** Then the FLX4 plays the two built-in decks. The helper gives the port back the moment rekordbox starts.

**The database is off limits.** rekordbox's library is an encrypted database that is in use. The analysis files have everything that is needed.

## How the app is built

**A desktop app and not a web page.** A page cannot read another program, cannot hear one program alone, and is slowed down when another window is in front. The page still runs in a browser, and that keeps testing simple: the demo set, the settings and all pictures work without the shell.

**A helper in its own process.** When reading rekordbox goes wrong, the picture does not stop. The shell restarts the helper by itself. It also means the helper can be written in whatever language suits the system.

**C# for the helper, on both systems.** UI Automation and WASAPI are easy to reach from it, and it can be shipped so that nobody has to install anything. For the Mac a second helper in Swift was considered. But most of the helper has nothing to do with the system: the analysis files, what to read how often, how a new layout is noticed, what to send. All of that is shared now, and the Mac needed only about 500 new lines. Compiled ahead of time it is a single file of 4.5 MB.

**On a Mac the helper looks and the page listens.** macOS lets several programs listen to one controller, and Chromium can hear the computer, with a permission that belongs to Droproom. A helper that did both once more would need more permissions and could only fail in more ways. The price: the crowd hears everything the Mac plays, not rekordbox alone.

**A strong permission, asked for politely.** To read another program's window on a Mac, an app needs the Accessibility permission, and with it an app could also click and type. So Droproom says first what it is for, macOS asks only after a click, and the helper contains nothing but reading calls (`Accessibility.Mac.cs`). Whoever says no still gets a crowd that follows the sound.

**WebGL 2 with our own light.** three.js draws the scene, but none of its lights are used. More than a thousand people lit by dozens of moving lamps would be far too slow that way. Instead the lamps write into a few shared light fields that every surface reads (`src/render/lighting.ts`). GLSL was the safer choice than the younger WebGPU path, because every effect here is written by hand.

**One brain.** Only `src/brain/` decides what happens. The light, the crowd, the LED wall and the crowd's voices all read the same `ShowState`. That is why everything hits together.

**Read positions like a time display.** rekordbox shows the time in steps of 0.1 s, and reading takes time. A reading can be late but never early, so the reading that proves the furthest position wins (`src/brain/motion.ts`).

**A loop holds the story, not the party.** A DJ who loops the last bars before a drop wants the room to wait. So the countdown stands still, the dancing goes on, and the tension rises until the record is let go. The app knows a loop from the first jump back of the time display. On a Mac the loop buttons of the FLX4 tell it earlier. So would a loop in the analysis files, but rekordbox does not write its cues there.

**The picture measures the computer.** Quality is *Automatic*: behind the loading screen the app draws the club in two sizes and measures the time. A fast computer keeps everything. Others give up pixels first (a Retina screen has plenty), then smooth edges, then people. During a set the quality only goes down, at most once a minute, and only when the graphics chip stays behind for six seconds. A quality chosen by hand stays.

**People are drawn from one side.** Only their hair, made of flat cards, needs both. Every card has a twin that faces the other way, so the graphics chip can leave out the far side of everybody. That saves 2 to 3 ms per picture on an Apple M3 Pro, and nobody can see it.

**The sound is late, and that is measured.** With PC MASTER OUT it arrives about 90 ms after the time on rekordbox's display. The app compares every kick it hears with the waveform of the track and corrects the delay by itself. On a Mac there is nothing to correct: the app gets the sound at the moment rekordbox makes it.

## How it looks and sounds

**An original club.** It started from the wish for something like [vasconez.live](https://vasconez.live/), but nothing is taken from there: no code, no models, no pictures, no name.

**People from Microsoft Rocketbox.** Real proportions, faces and clothes under the MIT licence, reduced to what a crowd needs: 26 bones, four levels of detail, colours that can be changed.

**Dances made by hand.** An earlier version used loops from a motion capture collection whose terms were not clear enough for passing the app on. They were replaced by original choreography. Please keep it that way: everything in `public/assets/` has a known source and a licence that allows giving the app away ([../CREDITS.md](../CREDITS.md)).

**Crowd sounds only from the public domain.** The voices are placed in the room and react to the same events as the light.

**No brand names in the picture.** The controller in the booth looks like the one on your desk, but carries the name of the club. Names of products are only used to say what the app works with.

**Flags and signs mean nothing outside the club.** One flag used to show rays around a disc. To many people that is the war flag of Japan, so it is a heart now. Look at every new pattern with that in mind.

**The DJ's view stays free.** Nobody with a flag stands in front of the neon sign, no sign hides another one, and nobody stands right in front of the lens in the crowd camera (`src/crowd/placement.ts`).

**Every lamp stands on something.** The room can be seen from five places. A projector that looks fine from the booth can float in the air in the crowd's view.

**Black before the drop.** The room goes dark for one beat, then everything hits on the first beat. This contrast matters more than any single effect.

**Colours.** By default every drop brings a new look. A DJ who picks a gradient gets those two colours and white, and nothing else.

**Care for people with epilepsy.** The entrance asks before the first strobe. *Reduced flashing* replaces strobes with slow changes. `tools/light-levels.mjs` counts the flashes per second.

## What real sets taught us

It is listed with the tests in [ARCHITECTURE.md](ARCHITECTURE.md#what-real-sets-taught-us).

## Without the helper: what the sound alone can do

The page finds the beat, build-ups, breakdowns and drops by listening. It was tried with the two demo tracks (every part found, drops exact) and with a recorded real set, where it found four of six drops at the right moment. It cannot know a drop in advance. One lesson: after a drop, the memory of the build-up has to be forgotten at once, or the show falls back into a breakdown a few beats later (`src/brain/narrator.ts`, test in `tests/brain/ears.test.ts`).

**The beat, tried with 44 real records.** They are free releases of netlabels from the [Internet Archive](https://archive.org/details/netlabels). The true tempo came from the repetitions in the whole record, measured with a separate program. The share of the time, after the first ten seconds, in which the tempo was right within 1%:

| | Records | First version | Now |
|---|---|---|---|
| House, techno, minimal, trance, disco | 33 | 94%, the worst 52% | 98%, the worst 86% |
| Hip-hop | 2 | 75% | 98% |
| Dubstep | 2 | 80% | 92% |
| Drum & bass | 4 | 51%, and 32% at half the tempo or double | 16%, and 67% at half the tempo or double: it stays with one of them now |
| Cumbia and electropop without a steady drum | 3 | 10% | 13% |

Two things were learned from the records that went wrong:

- **Some kicks have no click.** The analysis knows a kick by its short, broad click, because that tells it from toms, voices and plucked basses. One record in 24 has a round kick instead, and the crowd stood still for three minutes. Now a low drum that has been playing on nearly every beat counts as the kick of this record, whatever it sounds like (`isSoftKick` in `src/audio/dsp-core.ts`). This helps beside rekordbox, too: with the known beat of 28 of these records, about 870 more kicks were heard on the beat and 11 elsewhere.
- **A fill is not a new tempo.** Four even kicks on dotted notes look like 168 BPM in a record of 126. The clock now remembers the tempo of the evening and wants better reasons to leave it (`home`, `trust` and `rival` in `src/audio/clock.ts`).

Listen to any record with the ears of the crowd: `node tools/hear.mjs track.mp3 --bpm 126`. Tests: `tests/audio/dsp-core.test.ts`.

## Still open

- The Mac: hearing rekordbox alone, and the picture of rekordbox on the laptop in the booth, see [MAC.md](MAC.md)
- Four decks. rekordbox has a four-deck layout, the helper reads two
- Other controllers. Beside rekordbox the app does not care which controller is used, because it reads the window. Only the demo decks and the model in the booth are made for the DDJ-FLX4
- Languages other than English in rekordbox. The helper finds the controls by their English help texts. Not tested with others
