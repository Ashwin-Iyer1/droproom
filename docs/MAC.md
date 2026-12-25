# Droproom on a Mac

The Mac version does what the Windows version does: the crowd sees your decks in rekordbox, hears your set, and knows when the drop comes. This page tells what works and how that was found out, how to build and sign it, and what is still missing.

Written in December 2026. Tried on a MacBook Pro (M3 Pro, macOS 27.2) with rekordbox 7.3 and a DDJ-FLX4, and with every build on one of GitHub's Macs (macOS 26).

## What works

| | Windows | Mac |
|---|---|---|
| The club, the crowd, all lights, views, settings, the demo set | yes | yes |
| The demo set, played by the FLX4 while rekordbox is closed | yes | yes |
| The crowd hears your set in rekordbox | yes, rekordbox alone, with PC MASTER OUT on | yes, everything the Mac plays except Droproom itself. PC MASTER OUT may be off |
| The crowd notices your bass cuts, filters, scratches, loops, mixes | yes | yes |
| Countdown to the drop, from rekordbox's phrase analysis | yes | yes |
| The controller in the booth moves with yours | a moment later: it is read from the rekordbox window | at once: macOS lets several programs listen to the FLX4 |
| Live picture of rekordbox on the laptop in the booth | yes | not yet |

You need macOS 14.2 or newer. Older versions cannot let an app hear other apps this way.

## Two permissions

On a Mac an app may hear and see other apps only when you say so. Droproom asks when it needs something, never before.

| | The sound | The decks |
|---|---|---|
| What for | the crowd hears your music | the crowd sees faders, EQ, titles and times in the rekordbox window |
| When | the first time you click **Open the doors** | when you click **Allow it in System Settings** at the entrance |
| If you say no | the crowd follows your decks and what rekordbox knows about your tracks | the crowd follows the sound alone, without a countdown |
| To change it: *Privacy & Security →* | *Screen & System Audio Recording → System Audio Recording Only* | *Accessibility* (from macOS 27.3 it is called [System & App Protection Override](https://support.apple.com/en-us/148830)) |
| To be asked again | `tccutil reset AudioCapture club.droproom.app` | `tccutil reset Accessibility club.droproom.app` |

| | |
|---|---|
| ![macOS asks: “Droproom” would like access to record your system audio](pictures/mac-question.jpg) | ![macOS asks: “Droproom” would like to control this computer using accessibility features](pictures/mac-accessibility.png) |

*Accessibility* is a strong permission: with it an app could also click and type. The program that looks at your decks contains only the calls that read (`bridge/DroproomBridge/Accessibility.Mac.cs`). Nothing is recorded, and nothing leaves the Mac.

## A downloaded copy

[The finished app](https://github.com/Ashwin-Iyer1/droproom/releases/latest) is for Macs with an Apple chip. It is not signed by a registered developer, so macOS refuses to open it the first time. Click **Done**: the blue button would throw the app away. Then open *System Settings → Privacy & Security*, scroll down and click **Open Anyway**. An app that you have built on the same Mac opens at once.

![macOS says: “Droproom” Not Opened. The buttons are Move to Trash and Done](pictures/mac-warning.png)

## What was measured

With a real set on the MacBook Pro, rekordbox and Droproom side by side, 1,200 people, 4x MSAA, the quality on *Automatic*:

| | |
|---|---|
| Pictures | a steady 60 a second at 2155 × 1237 pixels. 99 of 100 came within 17.6 ms, the slowest after 25.9 ms, also after half an hour |
| The helper that reads rekordbox | 2 % of one core, 24 MB of memory. It reads the decks every 16 ms |
| rekordbox | 77 % of one core with two decks. Its clock stayed within 0.012 % of the computer's: no stumble |
| Knobs and faders | the window and the FLX4 agree to 0.4 %. The window is 1 to 8 ms later in the middle, 128 ms at worst |
| Analysis files | found for all six tracks that were looked at, with beat grid and phrases |
| The drop | a recorded set, played again to the app: all ten drops that the room could hear, and none too many. The countdown is at most 34 ms off |
| Loops before a drop | the countdown never went back up. The dancers stayed within 1.24 times their speed for 99 % of the time, 1.6 times at worst |
| Hands | scratching was seen for 96 % of the time that a hand moved the record. Effect pads answer after 1 to 12 ms, hot cues from the second press on after 5 to 18 ms (16 of 17 fast ones) |
| The sound | arrives after 20 ms, with the exact time it was played |
| PC MASTER OUT off | the crowd heard the FLX4 alone for three minutes. When it is switched, rekordbox itself is silent for up to 3 s |
| FLX4 | 17,377 messages in one evening, all understood, rekordbox was not disturbed |
| Permissions | asked once each. They survive new builds with a certificate of your own ([Signing](#signing)) |

On GitHub's Macs, with every build that `.github/workflows/build.yml` makes. They have no FLX4 and no rekordbox, so a small program pretends to be rekordbox (`tests/mac/rekordbox.swift`): it shows a window that was written down on the MacBook, and turns its knobs.

| | |
|---|---|
| Start | the entrance is ready after 4 to 27 seconds. The first start takes longest |
| From the window to the crowd | a fader after 30 to 40 ms, a track on an empty deck after 0.1 to 0.4 s. The brain knows to 20 ms where the record is |
| rekordbox in the Dock or hidden | still read. EXPORT mode and closing rekordbox are noticed |
| Controls that rekordbox throws away and makes anew | are found again after 1.2 s |
| The question about the sound | appears when the doors open. After **Don't Allow** nothing breaks, and the app says where to allow it. After **Allow** the crowd hears a beat that another program plays |
| The question about the decks | appears when the button at the entrance is clicked, never by itself |
| A downloaded copy | gets the usual warning, not the hopeless *“is damaged”*, and works after **Open Anyway** |

Nobody has tried yet: a whole evening, a Mac on battery, an Intel Mac, more than one screen.

## Build it yourself

```
xcode-select --install                                                     Apple's command line tools: git, clang, codesign
curl -fsSL https://dot.net/v1/dotnet-install.sh | bash -s -- --channel 10.0        .NET for the helper, into ~/.dotnet, no password needed
```

Install [Node.js 24](https://nodejs.org) or newer (the macOS installer), then:

```
git clone https://github.com/Ashwin-Iyer1/droproom.git
cd droproom
npm install
npm run release
open release/Droproom/Droproom.app
```

Everything else is in [BUILDING.md](BUILDING.md).

## How it works

**The helper looks, the page listens.** `dist-bridge/DroproomBridge` is the same C# program as on Windows, compiled to one file of machine code (4.5 MB). It reads the rekordbox window over the Accessibility interface and finds the analysis files of your tracks. What it sends is described in [PROTOCOL.md](PROTOCOL.md), what it reads in [reference/flx4-and-rekordbox.md](reference/flx4-and-rekordbox.md#on-a-mac). The page itself hears the sound and the FLX4, and `src/input/knob-merge.ts` makes one knob out of two reports: the FLX4 at once, the window for everything the FLX4 has not said.

**The sound.** `src/input/system-sound.ts` calls `getDisplayMedia`. The desktop shell answers with a picture of its own window, which is thrown away, and `audio: 'loopback'`, which is the sound of the computer.

- Since Electron 39 this uses CoreAudio taps on macOS 14.2 and newer ([Electron](https://www.electronjs.org/docs/latest/api/desktop-capturer)). Another page of the same manual still says "only supported on Windows". That page is out of date.
- By default Chromium taps only the output that the Mac uses at the moment. A DJ's sound goes to the FLX4, so `electron/main.ts` turns on `MacCatapCaptureAllDevices`: every output is heard.
- The app needs `NSAudioCaptureUsageDescription` in its `Info.plist` (`tools/release.mjs` adds it). Without the text or without the permission there is **no error message**, only a sound track that has already ended. The page notices this and tells the user where to allow it.
- Every block of sound has a time stamp, and some of them are up to 10 ms wrong when the page is busy. `SoundClock` counts the samples and trusts the earliest stamps.

**Whose permission?** macOS holds the program responsible that *started* another one. With `npm start`, or when you start the file inside the package from a terminal, it asks for the terminal and not for Droproom. **For anything with sound or decks use the packaged app and start it with a double click or `open`.** The helper is started by Droproom, so it counts as Droproom.

## Signing

macOS ties permissions to the signature of an app.

| Signature | How | Good for |
|---|---|---|
| none ("ad hoc") | `npm run release` | trying it out, and giving it away. After **every** new build macOS forgets both permissions: remove Droproom from the two lists in the settings and allow it again |
| your own certificate, free | see below, then `npm run release -- --sign <certificate>` | working on it: the permissions survive new builds (tried with three) |
| Apple Developer Program, 99 USD a year | `npm run release -- --arch universal --zip 1 --sign "Developer ID Application: …" --notarize droproom` | giving it to others: it opens with a double click |

**Your own certificate** can be made with a few clicks (*Keychain Access → Certificate Assistant → Create a Certificate*, type *Code Signing*, then `--sign "<its name>"`). Or on the command line, in a keychain of its own and without a single question. Choose a folder outside the repository, use full paths, and set `PW` to a long random word:

```
cat > cert.cnf <<'EOF'
[req]
distinguished_name=dn
x509_extensions=ext
prompt=no
[dn]
CN=Droproom on my Mac
[ext]
basicConstraints=critical,CA:FALSE
keyUsage=critical,digitalSignature
extendedKeyUsage=critical,codeSigning
EOF
/usr/bin/openssl req -x509 -newkey rsa:2048 -nodes -keyout key.pem -out cert.pem -days 3650 -config cert.cnf
/usr/bin/openssl pkcs12 -export -inkey key.pem -in cert.pem -out id.p12 -passout "pass:$PW" -name "Droproom on my Mac"
security create-keychain -p "$PW" "$PWD/sign.keychain-db"
security set-keychain-settings "$PWD/sign.keychain-db"              no automatic lock
security unlock-keychain -p "$PW" "$PWD/sign.keychain-db"           again after every restart of the Mac
security import id.p12 -k "$PWD/sign.keychain-db" -P "$PW" -T /usr/bin/codesign
security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k "$PW" "$PWD/sign.keychain-db"
/usr/bin/openssl x509 -in cert.pem -noout -fingerprint -sha1        this number without the colons is the certificate for --sign
rm key.pem id.p12
```

Then `npm run release -- --sign <that number> --keychain <folder>/sign.keychain-db`. Keep the folder and the password: another certificate means asking the owner for both permissions again. Nobody else's Mac trusts this certificate, so it does not replace a Developer ID.

**A Developer ID**: store your login once with `xcrun notarytool store-credentials droproom` ([Apple's guide](https://developer.apple.com/documentation/security/customizing-the-notarization-workflow)). Without notarisation everybody who downloads the app has to go through *Open Anyway* once ([Apple](https://support.apple.com/guide/mac-help/mh40616/mac)).

Never change the bundle id `club.droproom.app` after the first public version, or every user loses settings and permissions.

The Mac App Store is not an option: its apps live in a sandbox and may not look into other apps.

## What is still missing

- **rekordbox alone.** The crowd hears everything the Mac plays, so a video or a notification sound reaches it too. Since macOS 14.2 an app can tap one process: `CATapDescription` with rekordbox's process, `AudioHardwareCreateProcessTap`, then an aggregate device that reads from it. Good examples: [AudioCap](https://github.com/insidegui/AudioCap) (BSD-2) and [audiotee](https://github.com/makeusabrew/audiotee) (MIT). The question of macOS would then come from the helper.
- **The picture of rekordbox on the laptop in the booth.** `openLaptopVideo()` in `src/app/desktop.ts` asks the desktop shell for the capture id of the rekordbox window. The helper has to send the window number (`CGWindowID`) as `hwnd` in the `window` message, then `electron/main.ts` finds the window. macOS wants the *Screen Recording* permission for this and reminds the user about it every month, so make it optional.
- **Intel.** `--arch universal` builds one app for both chips (the helper's Intel half passes its self test on an Apple chip), but nobody has measured the picture on an Intel Mac. *Settings → Quality* starts with what the Mac can draw in time.
- **A signature from Apple**, see above.

## Traps

- **Silence is not always silence.** A tap without permission delivers zeros. If the lamp stays dark while music plays, it is the permission, not the code.
- **A folder with a space in its name** stops the build of the helper: .NET hands the paths of its packages to clang without quotes. The default places are fine, `~/Library/Application Support` is not.
- **Load.** A test suite or a build beside a running set can make rekordbox stumble. Droproom itself did not disturb it, but do not build while you play.
- **Bluetooth headphones and AirPlay** add a delay. *Light timing* goes from -150 to +200 ms.
- **Notch and menu bar.** Full screen is `F` or `F11`.
- **The microphone.** Droproom never needs it. If macOS asks for the microphone, something is wrong: do not allow it.
- **Reading rekordbox's memory** ([rkbx_link](https://github.com/grufkork/rkbx_link)) works well, but it needs administrator rights and a re-signed rekordbox, and it breaks with every update. Stay away from it.

Something does not work with your Mac or your version of rekordbox? `npm run mac:check` reads the rekordbox window once, listens to the FLX4 and looks for the analysis files. It clicks, changes and sends nothing. The report goes to `mac-report/`, which is ignored by git because it holds the names of your tracks.

## Sources

Electron: [desktopCapturer](https://www.electronjs.org/docs/latest/api/desktop-capturer), [session](https://www.electronjs.org/docs/latest/api/session), [breaking changes](https://www.electronjs.org/docs/latest/breaking-changes). Apple: [Core Audio taps](https://developer.apple.com/documentation/coreaudio/capturing-system-audio-with-core-audio-taps), [AXUIElement](https://developer.apple.com/documentation/applicationservices/axuielement_h), [lost permissions](https://developer.apple.com/forums/thread/795739), [MIDI services](https://developer.apple.com/documentation/coremidi/midi-services). AlphaTheta: [DDJ-FLX4](https://www.pioneerdj.com/en-us/product/controller/ddj-flx4/overview/) (no driver needed), [macOS 26 support](https://www.pioneerdj.com/en/landing/support-for-macos-tahoe-26/), [rekordbox manual](https://cdn.rekordbox.com/files/20260807093645/rekordbox7.2.18_manual_EN.pdf) (the Mixer panel is hidden when a controller is connected: page 173).
