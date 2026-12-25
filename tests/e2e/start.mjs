#!/usr/bin/env node
/**
 * Does the finished app start on this system? Entrance, demo set, sound of the computer, clean end. For build machines too, where nobody plays anything.
 *   npm run release && node tests/e2e/start.mjs --exe release/Droproom/Droproom.app       (Windows: Droproom.exe)
 *   node tests/e2e/start.mjs                 the app as it was built with: npm run build
 *   --live 1     also opens the doors: on a Mac that makes the app listen to the computer, and macOS may ask for permission
 *   --beat 1     Mac: opens the doors, plays a simple beat out loud for 20 seconds, and checks that the crowd hears it
 * The window opens behind the others. Exit code 1 when a check fails.
 */
import { chromium } from 'playwright-core';
import electronPath from 'electron';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';

const args = {};
for (let i = 2; i < process.argv.length; i += 2) args[process.argv[i].replace(/^--/, '')] = process.argv[i + 1];
const shots = args.shots ? resolve(args.shots) : null;
if (shots) mkdirSync(dirname(shots), { recursive: true });
let failed = 0;
const check = (name, ok, extra = '') => { if (!ok) failed++; console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${extra !== '' ? `  (${extra})` : ''}`); };
/** a kick on every beat, a bass between them and hats, as a sound file */
function beatFile(seconds, bpm) {
  const rate = 44100, n = seconds * rate, file = join(tmpdir(), 'droproom-beat.wav'), out = Buffer.alloc(44 + n * 4);
  out.write('RIFF', 0); out.writeUInt32LE(36 + n * 4, 4); out.write('WAVEfmt ', 8); out.writeUInt32LE(16, 16); out.writeUInt16LE(1, 20); out.writeUInt16LE(2, 22);
  out.writeUInt32LE(rate, 24); out.writeUInt32LE(rate * 4, 28); out.writeUInt16LE(4, 32); out.writeUInt16LE(16, 34); out.write('data', 36); out.writeUInt32LE(n * 4, 40);
  let noise = 1;
  for (let i = 0; i < n; i++) {
    const beat = ((i / rate) * bpm) / 60, t = ((beat % 1) * 60) / bpm, off = (((beat + 0.5) % 1) * 60) / bpm;
    noise = (noise * 48271) % 2147483647;
    const kick = Math.sin(2 * Math.PI * (50 * t + 12 * (1 - Math.exp(-t * 30)))) * Math.exp(-t * 9), bass = Math.sin(2 * Math.PI * 55 * t) * Math.min(1, t * 8) * 0.35, hat = (noise / 1073741823.5 - 1) * Math.exp(-off * 60) * 0.25;
    const v = Math.round(Math.max(-1, Math.min(1, kick * 0.8 + bass + hat)) * 26000);
    out.writeInt16LE(v, 44 + i * 4); out.writeInt16LE(v, 46 + i * 4);
  }
  writeFileSync(file, out);
  return file;
}
const exe = args.exe ? resolve(args.exe) : null, port = 9400 + (process.pid % 500), notes = join(tmpdir(), `droproom-start-${process.pid}.txt`);
const flags = [`--remote-debugging-port=${port}`];
/** the finished app has no doors for test tools, but its page can be asked from outside */
const app = exe?.endsWith('.app')
  // like a double click, but in the background (-g). Started any other way, the question of macOS would be about the terminal and not about Droproom
  ? spawn('open', ['-W', '-n', '-g', '--env', 'DROPROOM_TEST=start=1', '--stderr', notes, exe, '--args', ...flags], { stdio: 'ignore' })
  : spawn(exe ?? electronPath, [...(exe ? [] : [resolve(import.meta.dirname, '../..')]), ...flags], { env: { ...process.env, DROPROOM_TEST: 'start=1' }, stdio: ['ignore', 'ignore', 'pipe'] });
const log = [];
app.stderr?.on('data', (d) => log.push(String(d)));
const ended = new Promise((done) => app.on('exit', () => done(true)));
let page = null;
try {
  let browser = null;
  for (let i = 0; i < 60 && !browser; i++) { await new Promise((r) => setTimeout(r, 500)); browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`).catch(() => null); }
  if (!browser) throw new Error('the app does not open');
  page = browser.contexts()[0].pages()[0] ?? await browser.contexts()[0].waitForEvent('page', { timeout: 20000 });
  const errors = [];
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text().slice(0, 300)); });
  page.on('pageerror', (e) => errors.push(String(e.stack ?? e).slice(0, 500)));
  const brain = (f) => page.evaluate(new Function(`const d = window.__droproom, b = d.brain, s = b.state; return (${f});`));
  const lamps = () => page.evaluate(() => [...document.querySelectorAll('.check')].map((c) => `${c.dataset.state}: ${c.querySelector('p').textContent}`).join(' | '));
  const graphics = await page.evaluate(() => { const g = document.createElement('canvas').getContext('webgl2'), e = g?.getExtension('WEBGL_debug_renderer_info'); return g ? String(e ? g.getParameter(e.UNMASKED_RENDERER_WEBGL) : 'WebGL 2') : null; });
  check('the picture can be drawn here', graphics !== null, graphics ?? 'no WebGL 2');
  await page.waitForFunction(() => document.querySelector('.loading')?.classList.contains('gone') && [...document.querySelectorAll('.door button')].every((b) => !b.disabled), null, { timeout: 180000 });
  check('the entrance is ready', true, `${Math.round(await page.evaluate(() => performance.now() / 1000))} s after the start`);
  await page.waitForTimeout(3000);
  console.log(`     ${await lamps()}`);
  // a Mac app can be built without the helper, then it lives from the sound alone
  const helper = process.platform === 'win32' || existsSync(exe ? join(exe, 'Contents/Resources/bridge/DroproomBridge') : resolve(import.meta.dirname, '../../dist-bridge/DroproomBridge'));
  check('the page knows its system', (await page.evaluate(() => `${window.droproom.platform} ${window.droproom.helper}`)) === `${process.platform} ${helper}`, helper ? 'with helper' : 'without helper');
  if (helper) check('the helper answers', await page.waitForFunction(() => !/Checking|helper/.test(document.querySelector('.check p').textContent), null, { timeout: 15000 }).then(() => true, () => false), (await lamps()).split(' | ')[0]);
  if (shots) await page.screenshot({ path: `${shots}-entrance.png` });

  await page.getByRole('button', { name: 'Play the demo set' }).click();
  await page.waitForFunction(() => (window.__droproom.brain.decks[0].gridBeat() ?? -1) > 8 && window.__droproom.brain.state.level > 0.05, null, { timeout: 60000 }).catch(() => {});
  check('the demo set plays and is heard', await brain('s.level > 0.05 && Math.abs(s.bpm - 126) < 1'), await brain('`level ${s.level.toFixed(2)}, ${s.bpm.toFixed(1)} BPM`'));
  const fps = await page.evaluate(() => new Promise((done) => { let n = 0; const t = performance.now(); const f = () => { n++; if (performance.now() - t > 2000) done(n / 2); else requestAnimationFrame(f); }; requestAnimationFrame(f); }));
  console.log(`     ${fps.toFixed(0)} pictures per second`);
  if (shots) await page.screenshot({ path: `${shots}-demo.png` });
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Back to the entrance' }).click();
  await page.waitForTimeout(800);

  const message = () => page.evaluate(() => (document.querySelector('.notice').hidden ? 'none' : document.querySelector('.notice').textContent));
  if (args.live || args.beat) {
    await page.getByRole('button', { name: 'Open the doors' }).click();
    await page.waitForTimeout(args.beat ? 2000 : 6000);
    console.log(`     doors open: ${await lamps()}\n     message: ${await message()}`);
    // the question of macOS is not part of the page
    if (shots && process.platform === 'darwin') spawnSync('screencapture', ['-x', `${shots}-doors.png`]);
  }
  if (args.beat) {
    await page.waitForFunction(() => !/Waiting for your permission/.test(document.querySelectorAll('.check p')[1].textContent), null, { timeout: 30000 }).catch(() => {});
    console.log(`     answered: ${await lamps()}`);
    const player = spawn('afplay', [beatFile(20, 124)], { stdio: 'ignore' });
    const heard = await page.waitForFunction(() => { const { state: s } = window.__droproom.brain; return s.level > 0.05 && Math.abs(s.bpm - 124) < 1 && s.section !== 'silence'; }, null, { timeout: 18000 }).then(() => true, () => false);
    check('the crowd hears what another program plays', heard, `${await brain('`level ${s.level.toFixed(2)}, ${s.bpm.toFixed(1)} BPM, ${s.section}`')} | ${await lamps()} | message: ${await message()}`);
    if (shots) await page.screenshot({ path: `${shots}-beat.png` });
    player.kill();
    await page.waitForTimeout(4000);
    check('and notices when it stops', await brain('s.level < 0.05'), await brain('`level ${s.level.toFixed(3)}, ${s.section}`'));
  }
  check('no errors on the page', errors.length === 0, errors.slice(0, 3).join(' | '));
} catch (error) { failed++; console.log(`FAIL ${error.stack ?? error}`); }
finally {
  await page?.evaluate(() => { window.close(); }).catch(() => {});
  const byItself = await Promise.race([ended, new Promise((r) => setTimeout(() => r(false), 10000))]);
  check('the app ends when its window is closed', byItself);
  if (!byItself) app.kill();
}
if (existsSync(notes)) { log.push(readFileSync(notes, 'utf8')); rmSync(notes); }
for (const l of log.join('').split('\n').filter((l) => /\[bridge\]|error/i.test(l)).slice(0, 8)) console.log(`     ${l.trim().slice(0, 200)}`);
console.log(failed ? `${failed} failed` : 'all passed');
process.exit(failed ? 1 : 0);
