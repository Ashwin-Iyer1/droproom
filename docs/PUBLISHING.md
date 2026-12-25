# Publishing Droproom

How to give Droproom to other people as a fun app for DJs. Prices and rules were looked up in December 2026.

**Recommendation: [itch.io](https://itch.io), free of charge, with one zip for Windows and one for the Mac.** GitHub keeps the source code, itch.io has the page that people see.

| | itch.io | GitHub Releases | Steam | Microsoft Store | Mac App Store |
|---|---|---|---|---|---|
| Costs | nothing. If you ask for money, you choose itch.io's share ([10 % by default](https://itch.io/docs/creators/payments)) | nothing | $100 per app | nothing | $99 a year |
| Time until it is online | minutes | minutes | [21 days and more](https://partner.steamgames.com/doc/gettingstarted/onboarding) | days | days |
| A page with pictures for normal people | yes | no | yes | yes | yes |
| Windows and Mac | yes | yes | yes | Windows | Mac |
| Fits Droproom | **yes** | as a second place, if the repository is public | later, if many people want it | possible, extra packaging work | no: the sandbox forbids looking into rekordbox |

## Before the store page: your decisions

1. **The name.** "Droproom" is already used by others: [Drop Room](https://droproom.hu), a DJ studio in Budapest (the closest, because it is about DJs too), an iPhone app for sharing files, and a small record label. No registered trademark turned up in a web search, but the official databases were not checked: [USPTO](https://tmsearch.uspto.gov), [EUIPO](https://www.tmdn.org/tmview/). For a free hobby project this is a small risk, for a business it is not. If you change the name, search for `Droproom` and `droproom` in the whole repository. The bundle id, the names in `package.json` and `tools/release.mjs`, the sign in the club (`src/venue/`), the LED walls (`src/ledwall/`), the crowd's signs and the icon carry it.
2. **Free or paid.** Free is recommended: no taxes, no support duties, and no question about earning money next to somebody else's trademark. itch.io lets people pay what they want if you like.
3. **The licence of the source code.** Decided: [MIT](../LICENSE). Everybody may use, change and pass on the code, also in paid products, as long as the licence text stays with it. The parts made by others keep their own licences, see [CREDITS.md](../CREDITS.md).
4. **Signing.** Without a signature Windows shows *Windows protected your PC* at the first start: *More info → Run anyway*. PCs with Smart App Control refuse unsigned apps completely. [Azure Artifact Signing](https://learn.microsoft.com/en-us/azure/artifact-signing/quickstart) costs about $10 a month for people in the USA. For the Mac see [MAC.md](MAC.md#signing). Many small itch.io games are unsigned: explain it on the page (text below) and decide later.

## itch.io, step by step

You must be 18, or have the permission of a parent ([terms](https://itch.io/docs/legal/terms)).

1. Take both zips from [GitHub Releases](https://github.com/Ashwin-Iyer1/droproom/releases/latest) (230 MB for Windows, 155 MB for the Mac), or make them yourself: `npm run release -- --zip 1`, on Windows and on a Mac.
2. Create an account at [itch.io](https://itch.io/register), then *Dashboard → Create new project*.
3. Fill in the page:

| Field | Value |
|---|---|
| Title | Droproom |
| Short description | Play your set in rekordbox and a club of 1,200 people reacts to every move you make. |
| Classification | Tools or Games. *Games* brings more visitors, *Tools* is more honest. Choose Games if you present the demo set first |
| Kind of project | Downloadable |
| Pricing | No payments, or *$0 or donate* |
| Uploads | both zips, one marked as *Windows*, the other as *macOS* |
| Genre, tags | Rhythm / Simulation. Tags: `dj`, `music`, `crowd`, `club`, `rekordbox`, `ddj-flx4`, `3d`, `first-person`, `midi` |
| Input | Keyboard, Mouse, Other (MIDI controller) |
| Generative AI disclosure | **Yes, truthfully**: code, text, and the graphics and sounds made with it. itch.io [asks for a truthful answer](https://itch.io/docs/creators/quality-guidelines) |
| Cover image | `docs/pictures/cover.png`, 630 × 500 |
| Screenshots | `docs/pictures/`: `drop.jpg` first, then `crowd.jpg`, `orange-to-red.jpg`, `breakdown.jpg`, `above.jpg` |
| Community | Comments |
| Visibility | *Draft* first. *Restricted* with a password to let friends try it. *Public* when you are happy |

   After a change to the club, or for another name on the cover, take the pictures again. It takes half a minute:
   `node tools/store-pictures.mjs --title "NEW NAME" --line "You play. 1,200 people react."`

4. Look at the page as a visitor, download the zip on another PC, unpack and start it.
5. Set it to *Public*. It appears in the search [when it is public and has a cover, a description and a download](https://itch.io/docs/creators/getting-indexed).

### New versions

[butler](https://itch.io/docs/butler/) uploads only what has changed, and the itch.io app keeps everybody up to date:

```
butler login
butler push release/Droproom <your itch name>/droproom:windows --userversion 1.2.0
butler push release/Droproom <your itch name>/droproom:mac --userversion 1.2.0        on the Mac
```

### Text for the page

> **You stand behind the decks. In front of you: a club with 1,200 people, lasers, strobes, CO₂ and flames.**
>
> Play your real set in rekordbox on your DDJ-FLX4. Droproom runs beside it and the room reacts to what you do. Take the bass out and they hold their breath. Bring it back and they jump. Tease the drop, stop it at the last moment, and they know that you fooled them. Clash two tracks and you will see it in their faces.
>
> No controller? Play the demo set and watch, or switch through the five cameras.
>
> **What you need**
> - Windows 11 and a graphics card for games, or a Mac with an Apple chip and macOS 14.2 or newer
> - for your own set: rekordbox 7 in PERFORMANCE mode, with the Mixer panel shown, on Windows also PC MASTER OUT turned on. Tested with the DDJ-FLX4
>
> **What it does not do**
> It changes nothing in rekordbox, records nothing, never uses a microphone and never connects to the internet.
>
> **The first start**
> This app is free and not signed, so your computer warns you once. Windows: click *More info*, then *Run anyway*. Mac: click *Done*, then open System Settings → Privacy & Security and click *Open Anyway*. On a Mac, Droproom also asks to hear the sound and to see the rekordbox window. It only listens and looks.
>
> ⚠️ **Contains strobes and flashing lights that may trigger seizures in people with photosensitive epilepsy.** Stop immediately if you feel unwell. *Reduced flashing* at the entrance replaces the strobes with slow, soft changes.
>
> *Works with rekordbox and the DDJ-FLX4. Unofficial fan project, not affiliated with, endorsed or sponsored by AlphaTheta Corporation or Pioneer Corporation. Trademarks belong to their owners.*

Keep product names out of the title and use no logos. "Works with …" in the text is how they may be mentioned ([AlphaTheta's trademarks](https://alphatheta.com/en/company/trademarks/)).

### The warning about flashing lights

Games count as risky from [three flashes a second](https://learn.microsoft.com/en-us/gaming/accessibility/xbox-accessibility-guidelines/118). The full light show goes above that on purpose, *Reduced flashing* stays below. Keep the warning on the page and at the entrance of the app.

## A demo in the browser

The page of Droproom also runs without the desktop app, with the demo set only. itch.io can show it directly on the page (*Kind of project: HTML*), so that people can look before they download:

```
npm run build:web          then zip the contents of dist/, without dev.html
```

The folder is about 45 MB, far below itch.io's limits ([500 MB, 1,000 files](https://itch.io/docs/creators/html5)). Best as a second project or as an additional upload marked *This file will be played in the browser*. Not tried on itch.io yet.

## GitHub Releases

The finished apps are at [Releases](https://github.com/Ashwin-Iyer1/droproom/releases/latest), and the README links to them. For the next version, with the number of your version instead of 1.2.0:

1. Change the version in `package.json` and `package-lock.json` (`npm version 1.2.0 --no-git-tag-version`), commit and push.
2. Let GitHub build both versions from that commit and fetch them:

   ```
   gh workflow run build.yml -f system=both
   gh run watch
   gh run download --name droproom-macOS --dir release
   gh run download --name droproom-Windows --dir release
   ```

3. Go through the checklist below. Do not start the Mac download on a Mac that has a Droproom signed with your own certificate: both have the same name for macOS, and the permissions of your own one could get lost.
4. Write `notes.md` for the people who download it: what is new, the warning about flashing lights, how to get past the warning at the first start. Then:

   ```
   gh release create v1.2.0 release/Droproom-1.2.0-windows.zip release/Droproom-1.2.0-mac-arm64.zip --title "Droproom 1.2.0" --notes-file notes.md
   ```

## Checklist for every public version

- [ ] new version number in `package.json`
- [ ] `npm run typecheck`, `npm test`, `npm run test:app`
- [ ] a zip that was built at home comes from `npm run release -- --zip 1`, never with `--fuses 0`
- [ ] unpack the zip into a new folder and start it once, best on a PC without developer tools: `node tests/e2e/start.mjs --exe <folder>/Droproom/Droproom.exe`
- [ ] flashing: `node tools/light-levels.mjs --from 318 --calm 1` stays below 3 flashes a second
- [ ] the page says what is new
