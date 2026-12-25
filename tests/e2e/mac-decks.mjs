#!/usr/bin/env node
/**
 * Mac: the whole way from a rekordbox window to the crowd, through the real Accessibility interface of macOS. For machines where nobody
 * plays: a pretended rekordbox (tests/mac/rekordbox.swift) shows a window that was written down on a Mac, and turns its knobs.
 *   npm run release && node tests/e2e/mac-decks.mjs --exe release/Droproom/Droproom.app [--shots shots/decks]
 *   node tests/e2e/mac-decks.mjs                 the app as it was built with: npm run build
 *   --question 1     starts the app like a double click. Nobody has allowed it to see other windows yet, and the entrance has to say so
 * The terminal needs the Accessibility permission. Refuses to run while the real rekordbox is open. Exit code 1 when a check fails.
 */
import { chromium } from 'playwright-core';
import electronPath from 'electron';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';

const args = {};
for (let i = 2; i < process.argv.length; i += 2) args[process.argv[i].replace(/^--/, '')] = process.argv[i + 1];
const root = resolve(import.meta.dirname, '../..'), exe = args.exe ? resolve(args.exe) : null, question = args.question === '1';
const shots = args.shots ? resolve(args.shots) : null;
if (process.platform !== 'darwin') throw new Error('This test is for a Mac');
if (question && !exe) throw new Error('--question needs a finished app: --exe release/Droproom/Droproom.app');
const PROGRAM = '/rekordbox.app/Contents/MacOS/rekordbox';
if (execFileSync('ps', ['-axo', 'comm='], { encoding: 'utf8' }).split('\n').some((l) => l.trim().endsWith(PROGRAM))) { console.log('rekordbox is open here. This test would disturb it, so it does nothing.'); process.exit(1); }
if (shots) mkdirSync(dirname(shots), { recursive: true });
let failed = 0;
const check = (name, ok, extra = '') => { if (!ok) failed++; console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${extra !== '' ? `  (${extra})` : ''}`); };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const work = mkdtempSync(join(tmpdir(), 'droproom-decks-')), fake = join(work, PROGRAM);
mkdirSync(dirname(fake), { recursive: true });
writeFileSync(join(work, 'rekordbox.app/Contents/Info.plist'), `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>CFBundleExecutable</key><string>rekordbox</string><key>CFBundleIdentifier</key><string>club.droproom.pretended-rekordbox</string>
<key>CFBundleName</key><string>rekordbox</string><key>CFBundlePackageType</key><string>APPL</string><key>CFBundleShortVersionString</key><string>7.3.0</string></dict></plist>
`);
execFileSync('swiftc', ['-O', join(root, 'tests/mac/rekordbox.swift'), '-o', fake], { stdio: ['ignore', 'ignore', 'inherit'] });
const rekordbox = spawn(fake, [join(root, 'tests/bridge/rekordbox-mac-window.jsonl')], { stdio: ['pipe', 'pipe', 'inherit'] });
/** where the pretended record really is, and when */
const told = [];
await new Promise((done) => rekordbox.stdout.on('data', (d) => {
  for (const l of String(d).split('\n').filter(Boolean)) { if (l === 'ready') done(); else if (l.startsWith('{"position"')) told.push(JSON.parse(l)); else console.log(`     [rekordbox] ${l}`); }
}));
const say = (command) => rekordbox.stdin.write(`${JSON.stringify(command)}\n`);

// first the helper alone: may this terminal look at other windows at all?
const helper = exe ? join(exe, 'Contents/Resources/bridge/DroproomBridge') : join(root, 'dist-bridge/DroproomBridge');
const seen = spawnSync(helper, ['--probe', '3'], { encoding: 'utf8' }).stdout ?? '';
if (!question && !seen.includes('allowed=True')) { rekordbox.stdin.end(); console.log('This terminal may not look at other windows: System Settings, Privacy & Security, Accessibility.'); process.exit(1); }
if (!question) check('the helper reads the window', /running=True ver=7\.3\.0 .*readable=True mixerVisible=True/.test(seen), seen.split('\n').filter((l) => /^(rekordbox|window) .*(ver=|reads=)/.test(l)).join(' | '));

const port = 9400 + (process.pid % 500), flags = [`--remote-debugging-port=${port}`], env = { ...process.env, DROPROOM_TEST: 'start=1' };
// macOS holds the program responsible that started the app: this terminal, or with `open` the app itself
const app = question ? spawn('open', ['-W', '-n', '-g', '--env', 'DROPROOM_TEST=start=1', exe, '--args', ...flags], { stdio: 'ignore' })
  : spawn(exe ? join(exe, 'Contents/MacOS/Droproom') : electronPath, [...(exe ? [] : [root]), ...flags], { env, stdio: ['ignore', 'ignore', 'pipe'] });
const log = [];
app.stderr?.on('data', (d) => log.push(String(d)));
const ended = new Promise((done) => app.on('exit', () => done(true)));
let page = null;
try {
  let browser = null;
  for (let i = 0; i < 60 && !browser; i++) { await wait(500); browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`).catch(() => null); }
  if (!browser) throw new Error('the app does not open');
  page = browser.contexts()[0].pages()[0] ?? await browser.contexts()[0].waitForEvent('page', { timeout: 20000 });
  const errors = [];
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text().slice(0, 300)); });
  page.on('pageerror', (e) => errors.push(String(e.stack ?? e).slice(0, 500)));
  const brain = (f) => page.evaluate(new Function(`const d = window.__droproom, b = d.brain, s = b.state; return (${f});`));
  /** waits for something that has to happen within a time, and tells how long it took */
  const soon = async (f, ms = 3000) => {
    const t = performance.now();
    const ok = await page.waitForFunction(new Function(`const d = window.__droproom, b = d.brain, s = b.state; return (${f});`), null, { timeout: ms, polling: 20 }).then(() => true, () => false);
    return { ok, took: `${Math.round(performance.now() - t)} ms` };
  };
  const lamp = () => page.evaluate(() => { const c = document.querySelector('.check'); return `${c.dataset.state}: ${c.querySelector('p').textContent}`; });
  const lampSays = (text, ms = 12000) => page.waitForFunction((t) => { const c = document.querySelector('.check'); return `${c.dataset.state}: ${c.querySelector('p').textContent}`.includes(t); }, text, { timeout: ms }).then(() => true, () => false);
  await page.waitForFunction(() => document.querySelector('.loading')?.classList.contains('gone') && [...document.querySelectorAll('.door button')].every((b) => !b.disabled), null, { timeout: 180000 });

  if (question) {
    const allow = page.getByRole('button', { name: 'Allow it in System Settings' });
    check('without permission the entrance asks for it', await lampSays('warn: Let Droproom see your decks') && await allow.isVisible(), await lamp());
    if (shots) await page.screenshot({ path: `${shots}-entrance.png` });
    await allow.click();
    await wait(4000);
    if (shots) spawnSync('screencapture', ['-x', `${shots}-question.png`]);
  } else {
    check('the entrance knows rekordbox', await lampSays('ok: Connected.'), await lamp());
    if (shots) { await page.screenshot({ path: `${shots}-entrance.png` }); spawnSync('screencapture', ['-x', `${shots}-screen.png`]); }
    await page.getByRole('button', { name: 'Open the doors' }).click();
    check('the decks are followed', (await soon('b.decksKnown && b.decks[1].raw.loaded')).ok);
    check('title, artist and tempo', await brain('b.decks[1].raw.title === "PAPER LIGHTS" && b.decks[1].raw.artist === "MIRA VOLTA" && b.decks[1].raw.bpm === 108 && !b.decks[0].raw.loaded'), await brain('JSON.stringify(b.decks.map((d) => [d.raw.loaded, d.raw.title, d.raw.artist, d.raw.bpm]))'));
    check('faders and crossfader', await brain('b.decks[1].raw.fader === 1 && Math.abs(b.mixer.crossfader - 0.508) < 0.001'), await brain('`${b.decks[1].raw.fader} ${b.mixer.crossfader}`'));

    say({ deck: 2, play: true, at: 20 });
    say({ help: 'CROSSFADER', value: '0.0000000' });
    await wait(2500);
    // rekordbox shows steps of 0.1 s, and the brain works out what is between them
    const off = [];
    for (let i = 0; i < 12; i++) {
      say({ deck: 2, tell: true });
      await wait(170);
      const { position, at } = told.at(-1), known = await page.evaluate((then) => window.__droproom.brain.decks[1].motion.position((then - performance.timeOrigin) / 1000), at);
      off.push((known - position) * 1000);
    }
    off.sort((a, b) => a - b);
    check('a running record: the brain knows where it is', await brain('b.decks[1].playing') && off[0] > -60 && off.at(-1) < 60, `${off.map((v) => v.toFixed(0)).join(' ')} ms`);
    say({ deck: 2, help: 'EQ/ISO (Low) knob', value: '-50' });
    let t = await soon('b.decks[1].raw.low === -1', 1500);
    check('the bass knob', t.ok, t.took);
    check('and the room notices that the bass is gone', (await soon('s.bassCut > 0.6', 1500)).ok);
    say({ deck: 2, help: 'EQ/ISO (Low) knob', value: '0' });
    check('and that it is back', (await soon('s.bassCut < 0.3', 1500)).ok);
    say({ deck: 2, help: 'Channel Fader', value: '40' });
    t = await soon('Math.abs(b.decks[1].raw.fader - 0.4) < 0.001', 1500);
    check('the fader', t.ok, t.took);
    say({ deck: 2, help: 'Channel Fader', value: '100' });
    say({ deck: 2, play: false });
    check('a stopped record', (await soon('!b.decks[1].playing', 2500)).ok);

    // an empty deck has no BPM display: the helper has to look at the window once more when the first track comes
    say({ deck: 1, title: 'NIGHT BUS', artist: 'OSCAR FERN', bpm: '126.00', length: 240 });
    t = await soon('b.decks[0].raw.loaded && b.decks[0].raw.title === "NIGHT BUS" && b.decks[0].raw.bpm === 126', 8000);
    check('a track on an empty deck', t.ok, `${t.took}, ${await brain('JSON.stringify([b.decks[0].raw.title, b.decks[0].raw.artist, b.decks[0].raw.bpm])')}`);

    // rekordbox throws controls away and makes them anew: the helper must not wait for the old ones
    say({ deck: 2, help: 'EQ/ISO (Low) knob', anew: true });
    say({ deck: 2, help: 'EQ/ISO (Low) knob', value: '-50' });
    t = await soon('b.decks[1].raw.low === -1', 6000);
    check('a knob that was made anew', t.ok, t.took);
    say({ deck: 2, help: 'EQ/ISO (Low) knob', value: '0' });
    say({ deck: 2, help: 'Deck BPM display', anew: true });
    say({ deck: 2, title: 'SLOW TIDE', artist: 'MIRA VOLTA', bpm: '104.00', length: 210 });
    t = await soon('b.decks[1].raw.title === "SLOW TIDE" && b.decks[1].raw.bpm === 104', 8000);
    check('a tempo display that was made anew', t.ok, t.took);
    say({ panel: 'FX' });
    say({ deck: 2, help: 'COLOR Knob (Channel)', value: '0.9000000' });
    t = await soon('b.decks[1].raw.cfx > 0.7', 6000);
    check('the filter knobs come with their panel', t.ok, `${t.took}, ${await brain('b.decks[1].raw.cfx')}`);

    for (const [there, back, name] of [['dock', 'back', 'in the Dock'], ['hide', 'show', 'hidden']]) {
      say({ window: there });
      await wait(2500);
      say({ deck: 1, play: true, at: 60 });
      say({ deck: 1, help: 'EQ/ISO (High) knob', value: '25' });
      const seen = await soon('b.decks[0].playing && b.decks[0].raw.hi === 0.5', 2500);
      // rekordbox itself may be different here: this only tells what macOS does
      console.log(`     ${name}: ${seen.ok ? `still read, ${seen.took}` : `not read, ${await brain('JSON.stringify([b.decksKnown, b.decks[0].playing, b.decks[0].raw.hi])')}`}`);
      say({ window: back });
      say({ deck: 1, play: true, at: 30 });
      say({ deck: 1, help: 'EQ/ISO (High) knob', value: '0' });
      check(`${name} and back again`, (await soon('b.decksKnown && b.decks[0].playing && b.decks[0].raw.hi === 0 && b.decks[0].raw.elapsed < 45', 6000)).ok);
    }
    if (shots) await page.screenshot({ path: `${shots}-club.png` });
    say({ help: 'Change EXPORT/PERFORMANCE/EDIT mode', deck: 1, value: 'EXPORT' });
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: 'Back to the entrance' }).click();
    check('EXPORT mode is explained', await lampSays('PERFORMANCE mode'), await lamp());
    rekordbox.stdin.end();
    check('rekordbox is closed', await lampSays('Not running'), await lamp());
  }
  check('no errors on the page', errors.length === 0, errors.slice(0, 3).join(' | '));
} catch (error) { failed++; console.log(`FAIL ${error.stack ?? error}`); }
finally {
  await page?.evaluate(() => { window.close(); }).catch(() => {});
  if (!await Promise.race([ended, wait(10000).then(() => false)])) { check('the app ends when its window is closed', false); app.kill(); }
  rekordbox.stdin.end();
  await Promise.race([new Promise((done) => (rekordbox.exitCode === null ? rekordbox.on('exit', done) : done())), wait(3000)]);
  rmSync(work, { recursive: true, force: true });
}
for (const l of log.join('').split('\n').filter((l) => /\[bridge\]|error/i.test(l)).slice(0, 8)) console.log(`     ${l.trim().slice(0, 200)}`);
console.log(failed ? `${failed} failed` : 'all passed');
process.exit(failed ? 1 : 0);
