#!/usr/bin/env node
/**
 * Does the finished app start on this system? Entrance, demo set, sound of the computer, clean end. For build machines too, where nobody plays anything.
 *   node tools/release.mjs --fuses 0 && node tests/e2e/start.mjs --exe release/Droproom/Droproom.app       (Windows: Droproom.exe)
 *   node tests/e2e/start.mjs                 the app as it was built with: npm run build
 *   --live 1     also opens the doors: on a Mac that makes the app listen to the computer, and macOS may ask for permission
 * The window opens behind the others. Exit code 1 when a check fails.
 */
import { _electron } from 'playwright-core';
import electronPath from 'electron';
import { mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

const args = {};
for (let i = 2; i < process.argv.length; i += 2) args[process.argv[i].replace(/^--/, '')] = process.argv[i + 1];
const shots = args.shots ? resolve(args.shots) : null;
if (shots) mkdirSync(dirname(shots), { recursive: true });
let failed = 0;
const check = (name, ok, extra = '') => { if (!ok) failed++; console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${extra !== '' ? `  (${extra})` : ''}`); };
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

  if (args.live) {
    await page.getByRole('button', { name: 'Open the doors' }).click();
    await page.waitForTimeout(6000);
    console.log(`     doors open: ${await lamps()}\n     message: ${await page.evaluate(() => (document.querySelector('.notice').hidden ? 'none' : document.querySelector('.notice').textContent))}`);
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
