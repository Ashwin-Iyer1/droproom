# FLX4 and rekordbox facts

Found out by trying, in December 2026, on Windows 11 24H2 with rekordbox 7.3.0 ("2Deck Horizontal" layout, PC MASTER OUT on). rekordbox is a JUCE app. A Mac shows the same controls in another way: [On a Mac](#on-a-mac).

## What works and what does not
| Path | Result |
|---|---|
| Opening the FLX4 MIDI port while rekordbox runs (WinMM or WinRT) | FAILS, rekordbox holds it exclusively |
| FLX4 HID reports, USB ETW payloads, loopback of the FLX4 audio endpoint | dead ends, do not retry |
| UI Automation (UIA) read of the rekordbox window | WORKS. Full tree ~600 elements, ~290 ms per pass. Polling ~29 cached sliders: ~54 ms average interval, 90 ms worst |
| WASAPI process loopback of rekordbox.exe | WORKS, 48 kHz stereo float (needs PC MASTER OUT on). Code: `bridge/DroproomBridge/AudioCapture.Windows.cs` |
| A cable from the FLX4 into the PC's line input | works, about 6x quieter than process loopback. Not needed |
| rekordbox analysis files (ANLZ) | WORK: beat grid for every track, phrases for nearly all |

## UIA map
Identify elements by the FIRST LINE of `HelpText`, never by coordinates alone. Deck 1 is the left half of the window, deck 2 the right half
(compare the element centre with the window centre). Coordinates below are for a 2560 px wide logical window.

Sliders (RangeValue pattern):
- `EQ/ISO (High) knob:` / `(Mid)` / `(Low)`: -50..50. Channel 1 at x~1232, channel 2 at x~1298 (so compare the two with each other, both sit near the centre)
- `Channel Fader:` 0..100, `CROSSFADER:` -10..10
- `COLOR Knob (Channel):` 0..1, 0.5 = off. This is the CFX knob. Channel 1 at x~1501, channel 2 at x~1656. Elements in that strip run S, 3, 1, 2, 4, M
- `FX Level/Depth knob:` 0..1
- `Trim knob:` -10..10. Not used
- TRIM, EQ, channel fader and crossfader exist ONLY while the Mixer panel is visible (toggle `Show/Hide Mixer panel`)

Text / edit elements:
- title: width ~966, y~380, "Not Loaded." when the deck is empty; artist, BPM, key at y~406
- remaining time "-02:16" plus a separate element ".4"; elapsed "01:13" plus ".6". Resolution 0.1 s. They follow jog wheel moves
- current BPM: Edit element with help `Deck BPM display:`

Toggles: `Beat Sync:`, `PC MASTER OUT:`, `Show/Hide Mixer panel`, pads (`PadFxPad` ...), SLIP. Combo boxes: layout, EXPORT / PERFORMANCE / EDIT mode.
PLAY, CUE and FX ON expose Invoke only, no state. Derive "playing" from the elapsed time moving.
JUCE fires no UIA events when a value changes, so the helper has to ask again and again.

Controls do not live as long as rekordbox: it throws some away and makes them anew, for example when a panel is opened or when an empty deck gets its first track. The reference to the old one never answers again. Look at the whole window once more then.

READ ONLY. Never call Invoke, Toggle, SetValue, SetFocus or send input to rekordbox. Never open its database. Never write to its files.

## On a Mac

Found out in December 2026 on a MacBook Pro (M3 Pro, macOS 27.2) with rekordbox 7.3 and a DDJ-FLX4. It is the same program: the same controls, help texts and layout, so the map above holds. What is different:

| | Windows | Mac |
|---|---|---|
| Interface | UI Automation | Accessibility: `AXUIElementCreateApplication(pid)`, then `AXUIElementCopyAttributeValue` |
| Permission | none | *Accessibility*, for the app that started the reader. A reader started from a terminal counts as that terminal |
| Name of a control | first line of `HelpText` | first line of `AXHelp`, the same words |
| Value | a number and its range | always a text: `"5.0802661"`, `"On"`, `"-00:25"`. The range is not told, it is the one in the map above |
| Labels | Text elements | `AXValue` of an `AXStaticText`. The BPM display is an `AXTextArea` |
| One value | about 3 ms | 0.03 to 0.08 ms |
| The whole window | ~600 elements, 290 ms | ~300 elements, 13 ms, with one `AXUIElementCopyMultipleAttributeValues` for each |
| Does it say when a value changes? | no | no |
| FLX4 MIDI while rekordbox runs | blocked | free, for as many programs as you like |
| Hearing rekordbox | only with PC MASTER OUT on | also without: what goes to the FLX4 can be heard as well |
| The time display | a new tenth of a second appears at once | drawn about ten times a second: a new tenth appears up to 0.1 s late, never early |
| The sound against the time display | about 100 ms late | at the same time as the earliest new tenth, within a few ms: it is copied before any loudspeaker has played it |
| Analysis files | `%APPDATA%\Pioneer\rekordbox\share\PIONEER\USBANLZ` | `~/Library/Pioneer/rekordbox/share/PIONEER/USBANLZ`, the same format |

- While the window is on another desktop (Droproom in full screen), `AXWindows` is empty. `AXMainWindow` still names it. An open dialog of rekordbox is its `AXMainWindow` too, so look for the window with the decks.
- While the screen is locked, macOS answers with rekordbox itself instead of its window: an `AXApplication` that is its own child. Whoever walks down from there without a limit never comes back. The helper only accepts an `AXWindow`: it says that it cannot read rekordbox, and keeps looking.
- With the FX panel closed there are no `COLOR Knob` and `FX Level/Depth` controls. On a Mac that does not matter: the FLX4 tells its filter knobs itself.
- A loop shows only in the time display, which jumps back by the length of the loop. After 4 BEAT/EXIT, LOOP OUT or a BEAT LOOP pad the first jump comes one loop length later. The button alone proves nothing: sometimes no loop follows.
- When PC MASTER OUT is switched, rekordbox starts its sound anew and asks the FLX4 for all positions: a burst of messages in which nothing has moved.
- Below the letter of every hot cue pad (A to H) the window shows the time of its cue in whole seconds, in HOT CUE mode. Not used: the second press on a pad proves its cue as well.
- rekordbox writes no log that would help, and its database is none of our business.

## ANLZ files
`%APPDATA%\Pioneer\rekordbox\share\PIONEER\USBANLZ\<a>\<b>\ANLZ0000.DAT / .EXT / .2EX`, big-endian. (.3EX is something else, skip.)
Container `PMAI`: u32 header length at +4, then tags: 4-char id, u32 header length, u32 total length.
- `PPTH`: UTF-16BE path. In this library it only holds a name such as `?/Artist - Title.mp3`
- `PQTZ` (DAT): beat grid, u32 count at +20, entries from +24: u16 beat in bar (1..4), u16 BPM x 100, u32 time ms
- `PSSI` (EXT): phrases, NOT masked here. u32 entry size (24) at +12, u16 count at +16, u16 mood at +18 (1 high, 2 mid, 3 low), u16 end beat at +26,
  entries from +32: u16 index, u16 beat, u16 kind, ...
  High: 1 Intro, 2 Up, 3 Down, 5 Chorus, 6 Outro. Mid: 1 Intro, 2-7 Verse 1-6, 8 Bridge, 9 Chorus, 10 Outro. Low: 1 Intro, 2-4 Verse 1, 5-7 Verse 2, 8 Bridge, 9 Chorus, 10 Outro
- `PCOB` / `PCO2`: cues, hot cues and saved loops. The lists are there, but empty in every file on the PC and on the Mac: rekordbox keeps its cues in the database. The app reads them all the same, in case another version fills them
- `PWV3` (EXT): waveform detail, 150 entries per second (length / 150 = track duration). `PWV5`: colour waveform
A drop in club music is normally the start of a Chorus that follows Up, Down or Bridge.

## FLX4 MIDI
Official list: [DDJ-FLX4 List of MIDI messages](https://downloads.support.alphatheta.com/software_info/dj-controllers/DDJ-FLX4/DDJ-FLX4_MIDI_message_List_E1.pdf) (PDF, AlphaTheta). It may not be passed on, so it is not in this repository.

Deck 1 = 90/B0, deck 2 = 91/B1. Pads 97 / 98 (shift) deck 1, 99 / 9A (shift) deck 2. FX 94/95. Mixer + browse 96/B6.
Buttons: 7F press, 00 release. Knobs and faders are 14 bit (LSB on CC + 0x20).
- PLAY 0B (shift 0E), CUE 0C (shift 48), SHIFT 3F, LOOP IN 10 / OUT 11 (shift 4C/4E), 4 BEAT/EXIT 4D (shift 50), CUE/LOOP CALL left 51 (shift 3E), right 53 (shift 3D), BEAT SYNC 58 (long 5C, shift 60), TEMPO CC 00/20 (min = "-" side; the whole way is the range chosen in rekordbox, normally 6 % up and down)
- Jog: platter CC 22 (vinyl on) / 23 (off, never seen in a real set), + shift 29, side CC 21, relative around 0x40 (41+ clockwise, 3F- counter-clockwise), 720 steps for one turn. Touch note 36 (shift 67). As soon as the hand has left the top only CC 21 comes, also while the platter is still spinning
- TRIM CC 04, EQ HI 07, MID 0B, LOW 0F, CH FADER 13. CFX B6 17 (ch 1) / 18 (ch 2). CROSSFADER B6 1F. MASTER LEVEL B6 08
- MASTER CUE 96 63, CH CUE 54, MIC B6 05, SMART CFX 96 00, SMART FADER 96 01, HEADPHONE MIX B6 0C, HEADPHONE LEVEL B6 0D
- FX: channel select 94 10 / 95 11, FX SELECT 94 63 (shift 64), BEAT left 94 4A right 94 4B, LEVEL/DEPTH B4 02, ON/OFF 94 or 95 47 (shift 43)
- BROWSE B6 40 (shift 64), press 96 41, LOAD 96 46 (deck 1) / 47 (deck 2)
- Pad modes: HOT CUE 1B, PAD FX1 1E, BEAT JUMP 20, SAMPLER 22, KEYBOARD 69, PAD FX2 6B, BEAT LOOP 6D, KEY SHIFT 6F. Pad note base 00,10,20,30,40,50,60,70 + pad 0..7
- LEDs: same note, 7F on / 00 off (pads dim at 20). Channel level meter B0/B1 02. Track loaded 9F 00/01
- SysEx `F0 00 40 05 00 00 04 05 00 50 02 F7` asks the controller to report every analog position. Repeat it every ~200 ms as keep-alive
The SysEx line and some details are not in the official list. They were checked against the [Mixxx mapping](https://github.com/mixxxdj/mixxx/blob/main/res/controllers/Pioneer-DDJ-FLX4.midi.xml) (GPL: use the facts, never copy its code).
