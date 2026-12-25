# The input helper and its protocol

The page draws the club and decides what happens. It cannot look into rekordbox. That is the job of a small second program, the **input helper**: `DroproomBridge`, written in C#, in `bridge/`. There is one for Windows and one for the Mac, made from the same project. Any program that keeps to the rules on this page can take its place.

The exact message types are in [`src/core/bridge-protocol.ts`](../src/core/bridge-protocol.ts). If this page and that file disagree, the file is right.

## Who does what

| | Windows | Mac |
|---|---|---|
| Decks, mixer, tracks | the helper | the helper |
| Sound | the helper: rekordbox alone | the page: everything the computer plays |
| FLX4 | the helper, only while rekordbox is closed | the page, always. Beside rekordbox it moves the controller in the booth, and tells every knob a moment before the window shows it |

On a Mac the page can listen by itself, so the helper there has no sound and no MIDI: `audio.state` is always `off` and `midi.present` is `false`. The page does not ask for them (`listensItself` in `src/app/desktop.ts`). Without a helper, in a browser or in a Mac app that was built without one, the page still follows the sound.

## Life of a helper

1. The desktop app starts it: `DroproomBridge --parent <process id of the app>`.
2. The helper opens a WebSocket server on `127.0.0.1` with a free port and prints **one line** on standard output:
   `{"ready":true,"version":1,"port":53211,"token":"<random>"}`
   Everything else it wants to say goes to standard error.
3. The page connects to `ws://127.0.0.1:<port>/?token=<token>`. The helper refuses every connection without the right token, so no other program or web page can listen in.
4. It sends `hello`, `status`, a full `rb`, `window` and the `track` of both decks, and from then on only what changes.
5. The page sends `ping` every 2 seconds. A helper that leaves three of them unanswered counts as stuck: the desktop app ends it and starts a new one.
6. It ends by itself when its parent is gone or its standard input is closed. It must never stay behind.

The desktop app looks for it at `resources/bridge/` in the finished app and at `dist-bridge/` during development. The name is `DroproomBridge.exe` on Windows and `DroproomBridge` elsewhere. When the file is there, the app uses it.

## What the helper sends

Text frames are JSON, binary frames are sound. All times are milliseconds of one steady clock of the helper. The page works out the difference to its own clock from `pong`, so the start of the clock does not matter.

| Message | When | What for |
|---|---|---|
| `hello` | on connect | version of the protocol |
| `pong` | answer to `ping`, at once | clocks, sign of life. `{type:'pong', id, time}` |
| `status` | on connect and on every change | the lamps at the entrance and the advice to the DJ: is rekordbox running, readable, in PERFORMANCE mode, is the Mixer panel shown, is there sound, who has the FLX4. On a Mac also `allowed`: may the helper look at other windows? |
| `rb` | about 25 times a second, only changed values | both decks and the mixer |
| `track` | when a track is loaded | beat grid, phrases, cues, waveform from the analysis files |
| `midi` | only while the helper holds the FLX4 | raw messages, for the built-in demo decks |
| `window` | when the rekordbox window moves | the first start opens on the other monitor, the laptop in the booth shows this window |
| `log` | any time | `warn` and `error` appear in the console of the page |

### `rb`: decks and mixer

```json
{"type":"rb","time":81234.5,"decks":[{"elapsed":73.4,"elapsedAge":12,"low":-1},{}],"mixer":{"crossfader":0.2}}
```

| Value | Range | |
|---|---|---|
| `hi` `mid` `low` | -1 … 1 | EQ, 0 = middle, -1 = turned down completely |
| `fader` | 0 … 1 | channel fader |
| `cfx` | -1 … 1 | filter knob, 0 = off |
| `crossfader` | -1 … 1 | |
| `bpm`, `trackBpm` | | as shown now, and of the original track. 0 = an empty deck |
| `elapsed` | seconds | the time display, steps of 0.1 s. **Repeat it with every reading** until 1.5 s after its last change: only a reading that shows the same time again proves that the deck stopped |
| `elapsedAge` | milliseconds | how old the reading of `elapsed` was at `time` |
| `loaded`, `title`, `artist`, `key`, `sync`, `remaining` | | |

The first `rb` after a connect has `"full": true` and every value that is known.

On a Mac the page hears of a moving knob twice, from the FLX4 and a moment later from the window. While the FLX4 talks about a control, the window has to wait (`src/input/knob-merge.ts`).

The page treats `elapsed` as a time display that can be read late but never early, and works out the exact position from many readings (`src/brain/motion.ts`). Rough timing is fine. Wrong order is not.

### `track`: what is known about a track

Beats (`t` in seconds, `n` = 1 … 4), phrases (`beat` is counted from 1, kinds `intro up down chorus verse bridge outro`), cues (`t`, and `end` for a saved loop), an overview of the loudness, one value per beat for bass, level and highs (`perBeat`) and, if possible, the waveform over time (`env`). `confidence` tells how sure the helper is that it found the right analysis: below 0.6 the page does not use it. Without a match send the message with empty arrays and `confidence: 0`.

How rekordbox stores all this is described in [reference/flx4-and-rekordbox.md](reference/flx4-and-rekordbox.md#anlz-files). `perBeat` and `env` are explained in the type file, and `bridge/DroproomBridge/AnlzIndex.cs` is a complete implementation.

### Sound

A binary frame about every 10 ms: 24 bytes of head, then interleaved stereo 32-bit floats. All little endian.

| Offset | Type | |
|---|---|---|
| 0 | u8 | 1 = sound |
| 1 | u8 | channels, 2 |
| 2 | u16 | bit 0: something is missing before this frame, bit 1: silence |
| 4 | u32 | sample rate |
| 8 | u32 | running number |
| 12 | u32 | samples per channel |
| 16 | f64 | time of the first sample, on the helper's clock |
| 24 | f32 … | left, right, left, right … |

The time has to be the moment the sound was captured, not the moment it was sent.

## What the page sends

| Message | |
|---|---|
| `{type:'ping', id}` | answer with `pong` |
| `{type:'audioSource', source, deviceId?}` | listen to `rekordbox`, to a `linein`, or `off` |
| `{type:'refresh'}` | send the state again, as after a connect |
| `{type:'midiOut', data}` | to the FLX4, only if the helper holds it. The page does not use it today |
| `{type:'midiEnable', enabled}` | may the helper take the FLX4 while rekordbox is closed? |

## Rules that are not up for discussion

- **Read only.** The helper never clicks, sets or focuses anything in rekordbox, never opens its database and never writes into its folders.
- **rekordbox comes first.** On Windows only one program can have the FLX4. The helper takes it only while rekordbox is not running and gives it back the moment rekordbox starts.
- **The helper never asks for a permission.** On a Mac the user has to allow looking at other windows. The helper only says whether that is so (`allowed`) and tries again by itself. The question comes from the app, after a click at the entrance.
- **Nothing leaves the computer.** The server listens on `127.0.0.1` only, asks for the token, and the helper opens no other connection.
- **No recording and no microphone.** Sound goes to the page and is gone.

## Try a helper without the app

```
node tests/bridge/client.mjs --seconds 10        checks every message and the timing (--bridge <file> for another helper)
dist-bridge/DroproomBridge --probe 8             prints for 8 seconds what it reads in the rekordbox window
npm run dev                                      then open http://127.0.0.1:5180/?bridge=ws://127.0.0.1:<port>/?token=<token>
```

The smallest useful helper answers `ping`, sends one `status` and streams sound. Everything else can come later: the page works with whatever it gets.
