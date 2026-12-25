# Working on Droproom

For people and for coding agents. Start with [README.md](README.md), then the document that fits the task:

| Task | Read |
|---|---|
| Build, test, package | [docs/BUILDING.md](docs/BUILDING.md) |
| Anything about the Mac | [docs/MAC.md](docs/MAC.md) |
| The input helper | [docs/PROTOCOL.md](docs/PROTOCOL.md), [docs/reference/flx4-and-rekordbox.md](docs/reference/flx4-and-rekordbox.md) |
| Light, crowd, picture, brain | [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) |
| "Why is it like this?" | [docs/DECISIONS.md](docs/DECISIONS.md) |
| Giving it to others | [docs/PUBLISHING.md](docs/PUBLISHING.md) |

## Commands

```
npm install && npm run build && npm start      run it
npm run typecheck && npm test                  after every change
npm run test:app                               after changes in src/ (needs Chrome, about a minute and a half)
npm run release                                the finished app in release/
```

## Rules

**The DJ's evening comes first.** Droproom runs beside a live set.
- Only read from rekordbox: no clicks, no key presses, no focus, no writing into its folders, never its database.
- On Windows never hold the FLX4's MIDI port while rekordbox runs. Never send anything to the controller beside rekordbox.
- Never open a microphone. Never record sound. Never connect to the internet.
- Do not end processes by name, and do not overwrite `release/Droproom` while somebody uses it (`tools/release.mjs` takes care of that).
- Tests must not take the focus, play sound or need rekordbox.

**Flashing lights are a health matter.** `quality.reduceFlashing` stays below 3 flashes a second. Check with `node tools/light-levels.mjs --calm 1` after changes in `src/lights`, `src/fx`, `src/ledwall` or `src/render`.

**Every asset needs a known source** and a licence that allows giving the app away. Write it into `CREDITS.md` and `docs/credits/`. No brand names or logos in the picture. Do not copy code from GPL projects.

**Private data stays private.** This repository is public: everybody can read what you push, at once and for good. Reports, recorded sets and pictures of rekordbox hold track names: they belong into the ignored folders (`tests/shots/`, `mac-report/`).

## Style

- TypeScript strict, two spaces, long lines are fine. Comments say *why*, in simple English. The words on the screen are short and tell the user what to do.
- One place for every decision: `src/brain` decides what happens, visual modules only draw it. Positions are in `src/core/venue.ts`, helper messages in `src/core/bridge-protocol.ts`.
- `update()` of a visual module allocates nothing and uses no clock and no `Math.random()`, so pictures can be repeated.
- A bug found with a real set gets a test in `tests/brain/`.
- When you find out something about rekordbox, the FLX4 or macOS, write it into the documents above. That is the most valuable part of this repository.
