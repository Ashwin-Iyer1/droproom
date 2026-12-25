#!/usr/bin/env node
/**
 * Does the finished app start on this system? Entrance, demo set, sound of the computer, clean end. For build machines too, where nobody plays anything.
 *   node tools/release.mjs --fuses 0 && node tests/e2e/start.mjs --exe release/Droproom/Droproom.app       (Windows: Droproom.exe)
 *   node tests/e2e/start.mjs                 the app as it was built with: npm run build
 *   --live 1     also opens the doors: on a Mac that makes the app listen to the computer, and macOS may ask for permission
 *   --beat 1     Mac: opens the doors, plays a simple beat out loud for 20 seconds, and checks that the crowd hears it
 * The window opens behind the others. Exit code 1 when a check fails.
 */
import { _electron } from 'playwright-core';
import electronPath from 'electron';
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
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
const exe = args.exe ? resolve(args.exe) : null;
const app = await _electron.launch({
  executablePath: exe ? (exe.endsWith('.app') ? join(exe, 'Contents/MacOS/Droproom') : exe) : electronPath, args: exe ? [] : [resolve(import.meta.dirname, '../..')],
  env: { ...process.env, DROPROOM_TEST: 'start=1' }, timeout: 60000,
});
const log = [];
app.process().stderr.on('data', (d) => log.push(String(d)));
try {
  const page = await app.firstWindow();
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
  check('the page knows its system', (await page.evaluate(() => `${window.droproom.platform} ${window.droproom.helper}`)) === `${process.platform} ${process.platform === 'win32'}`);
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
  const ended = await Promise.race([app.close().then(() => true), new Promise((r) => setTimeout(() => r(false), 10000))]);
  check('the app ends by itself', ended);
}
for (const l of log.join('').split('\n').filter((l) => /\[bridge\]|error/i.test(l)).slice(0, 8)) console.log(`     ${l.trim().slice(0, 200)}`);
console.log(failed ? `${failed} failed` : 'all passed');
process.exit(failed ? 1 : 0);
