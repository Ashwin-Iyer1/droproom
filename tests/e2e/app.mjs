#!/usr/bin/env node
/**
 * Walks through the real app like a user: entrance, demo show, every key, settings, back out, reload.
 *   node tests/e2e/app.mjs [--part show|settings] [--shots tests/shots/ui]     exit code 1 when a check fails
 * The two parts do not depend on each other: run them at the same time to finish sooner.
 */
import { openBrowser } from '../../tools/browser.mjs';
import { createServer } from 'vite';
import { mkdirSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';

const args = {};
for (let i = 2; i < process.argv.length; i += 2) args[process.argv[i].replace(/^--/, '')] = process.argv[i + 1];
const part = args.part ?? 'all';
const shots = args.shots ? resolve(args.shots) : null;
if (shots) mkdirSync(dirname(shots), { recursive: true });
const cacheDir = join(tmpdir(), `droproom-vite-${process.pid}`);
const server = await createServer({ root: resolve(import.meta.dirname, '../..'), cacheDir, logLevel: 'error', server: { host: '127.0.0.1', port: 5200 + (process.pid % 2000), hmr: false, watch: null } });
await server.listen();
const url = `http://127.0.0.1:${server.httpServer.address().port}/index.html`;
const browser = await openBrowser();
let failed = 0;
const check = (name, ok, extra = '') => { if (!ok) failed++; console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${extra !== '' ? `  (${extra})` : ''}`); };
try {
  const page = await browser.newPage({ viewport: { width: 1600, height: 900 } });
  const errors = [];
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text().slice(0, 300)); });
  page.on('pageerror', (e) => errors.push(String(e.stack ?? e).slice(0, 500)));
  const shot = async (name) => { if (shots) await page.screenshot({ path: `${shots}-${name}.png` }); };
  const state = (f) => page.evaluate(f);

  if (part !== 'settings') {
    // ── entrance ──
    await page.goto(url);
    const bar = [];
    for (let i = 0; i < 400; i++) {
      const p = await state(() => ({ p: Number(getComputedStyle(document.querySelector('.loading')).getPropertyValue('--p') || 0), done: document.querySelector('.loading').classList.contains('gone') }));
      if (bar.at(-1) !== p.p) bar.push(p.p);
      if (bar.length === 6) await shot('loading');
      if (p.done) break;
      await page.waitForTimeout(40);
    }
    check('loading bar moves in several steps', bar.length >= 6, `${bar.length} steps`);
    check('loading bar never goes back', bar.every((v, i) => i === 0 || v >= bar[i - 1] - 1e-6), bar.map((v) => v.toFixed(2)).join(' '));
    const demo = page.getByRole('button', { name: 'Play the demo set' }), live = page.getByRole('button', { name: 'Open the doors' });
    await page.waitForFunction(() => [...document.querySelectorAll('.door button')].every((b) => !b.disabled), null, { timeout: 5000 });
    check('both entrance buttons can be used', await demo.isEnabled() && await live.isEnabled());
    const drawn = await state(() => { const { stage } = window.__droproom, q = stage.ctx.quality; return { measured: performance.getEntriesByName('measure computer').length, what: `${q.preset}, ${q.msaa}x, ${q.crowdCount} people, ${stage.pipeline.width}x${stage.pipeline.height}` }; });
    check('the app finds out what this computer can draw', drawn.measured === 1, drawn.what);
    await page.waitForTimeout(700);
    await shot('entrance');
    const contrast = await state(() => {
      const lum = (c) => { const [r, g, b] = c.match(/[\d.]+/g).slice(0, 3).map((v) => { v /= 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
      const s = getComputedStyle(document.querySelector('.btn.go')), a = lum(s.color), b = lum(s.backgroundColor);
      return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
    });
    check('main button text is easy to read', contrast >= 4.5, `contrast ${contrast.toFixed(1)}`);
    await page.keyboard.press('Space');
    check('show keys do nothing at the entrance', await state(() => document.querySelector('.door').classList.contains('gone') === false));
    await page.getByRole('textbox', { name: 'Your name on the LED wall' }).fill('Night Shift');
    check('the DJ name reaches the stage', await state(() => window.__droproom.stage.ctx.media.djName === 'Night Shift'));
    await shot('entrance-name');
    await page.getByText('Reduced flashing').first().click();
    check('reduced flashing reaches the stage', await state(() => window.__droproom.stage.ctx.quality.reduceFlashing));
    await page.getByText('Full lights').click();
    check('full lights again', await state(() => !window.__droproom.stage.ctx.quality.reduceFlashing));

    // ── the show ──
    await demo.click();
    await page.waitForFunction(() => (window.__droproom.brain.decks[0].gridBeat() ?? -1) > 6, null, { timeout: 15000 });
    check('demo plays and the brain hears it', await state(() => window.__droproom.brain.state.level > 0.05), await state(() => window.__droproom.brain.state.level.toFixed(2)));
    check('tempo is known', Math.abs(await state(() => window.__droproom.brain.state.bpm) - 126) < 0.6, await state(() => window.__droproom.brain.state.bpm.toFixed(2)));
    check('display is visible', await state(() => document.querySelector('.hud').classList.contains('on')));
    await page.evaluate(() => {
      const seen = (window.__seen = []);
      const { stage } = window.__droproom;
      const m = stage.modules[0], f = m.onEvent;
      m.onEvent = function (e, ...rest) { seen.push(e.type); return f?.call(this, e, ...rest); };
    });
    for (const [key, type] of [['Space', 'drop'], ['KeyK', 'co2'], ['KeyJ', 'confetti'], ['KeyP', 'pyro'], ['KeyW', 'wave']]) {
      await page.keyboard.press(key);
      await page.waitForTimeout(90);
      check(`key ${key} makes a ${type}`, await page.evaluate((t) => window.__seen.includes(t), type));
    }
    for (const [key, flag] of [['KeyS', 'strobe'], ['KeyL', 'lasers'], ['KeyB', 'blackout']]) {
      await page.keyboard.down(key);
      await page.waitForTimeout(60);
      const on = await page.evaluate((f) => window.__droproom.brain.state.manual[f], flag);
      await page.keyboard.up(key);
      await page.waitForTimeout(60);
      const off = await page.evaluate((f) => window.__droproom.brain.state.manual[f], flag);
      check(`holding ${key} gives ${flag}`, on === true && off === false);
    }
    const views = [];
    for (const d of [2, 3, 4, 5, 1]) {
      await page.keyboard.press(`Digit${d}`);
      await page.waitForTimeout(1300);
      views.push(await state(() => window.__droproom.stage.camera.position.toArray().map((v) => Number(v.toFixed(1))).join('/')));
      await shot(`view${d}`);
    }
    check('five different camera places', new Set(views).size === 5, views.join('  '));
  }

  if (part !== 'show') {
    if (part === 'settings') {
      await page.goto(`${url}?demo=1`);
      await page.waitForFunction(() => (window.__droproom?.brain.decks[0].gridBeat() ?? -1) > 1, null, { timeout: 60000 });
    }
    // ── settings ──
    await page.keyboard.press('Escape');
    await page.waitForTimeout(600);
    check('Esc opens the settings', await state(() => document.querySelector('.drawer').classList.contains('open')));
    await shot('settings');
    const unnamed = await state(() => [...document.querySelectorAll('.drawer input, .drawer select, .drawer button')].filter((e) => !(e.getAttribute('aria-label') || e.textContent?.trim() || e.closest('label'))).length);
    check('every control has a name', unnamed === 0, unnamed);
    const overflow = await state(() => { const d = document.querySelector('.drawer'); return d.scrollWidth - d.clientWidth; });
    check('settings fit in their width', overflow <= 0, overflow);
    // ── light colors ──
    const palette = () => state(() => { const { palette: p } = window.__droproom.brain.state; return { chosen: p.chosen, name: p.name, red: p.a.r + p.b.r, green: p.a.g + p.b.g, blue: p.a.b + p.b.b }; });
    const tile = (name) => page.getByRole('radio', { name, exact: true });
    check('the colors follow the music at first', !(await palette()).chosen && await tile('With the music, new on every drop').isChecked());
    await tile('Orange to red').check();
    await page.waitForTimeout(900);
    let p = await palette();
    check('orange to red lights the room in orange and red', p.chosen && p.red > 1.9 && p.blue < 0.1, JSON.stringify(p));
    await shot('settings-colors');
    await page.keyboard.press('ArrowRight');
    await page.waitForTimeout(700);
    check('arrow keys move to the next gradient', (await palette()).name === 'Gold to pink', (await palette()).name);
    const from = page.getByLabel('From color'), hiddenColors = !(await from.isVisible());
    await tile('Your own').check();
    check('own colors can only be changed when they are used', hiddenColors && await from.isVisible());
    await from.fill('#00ff40');
    await page.getByLabel('To color').fill('#00ffcc');
    await page.waitForTimeout(900);
    p = await palette();
    check('own colors light the room', p.chosen && p.green > 1.2 && p.red < 0.1, JSON.stringify(p));
    await shot('settings-own-colors');
    check('nothing to choose about the sound without the helper', await page.getByLabel('Listen to').count() === 0 && await page.getByLabel('Line input').count() === 0);
    await page.getByRole('slider', { name: 'Strobe brightness' }).fill('0.4');
    check('strobe brightness reaches the stage', await state(() => window.__droproom.stage.ctx.quality.strobeIntensity === 0.4));
    await page.getByRole('slider', { name: 'Field of view' }).fill('75');
    await page.getByRole('slider', { name: 'People in the room' }).fill('600');
    const quality = page.getByRole('combobox', { name: 'Quality' });
    check('the quality is automatic at first', await quality.inputValue() === 'auto', await quality.inputValue());
    await quality.selectOption('medium');
    await page.evaluate(() => { document.querySelector('.drawer').scrollTop = 1e5; });
    await page.waitForTimeout(250);
    await shot('settings-end');
    const t0 = Date.now();
    await page.keyboard.press('Escape');
    await page.waitForTimeout(700);
    check('Esc closes the settings', await state(() => !document.querySelector('.drawer').classList.contains('open')));
    check('smaller crowd is used', await state(() => window.__droproom.stage.ctx.quality.crowdCount === 600), `${Date.now() - t0} ms`);
    check('field of view follows', Math.abs(await state(() => window.__droproom.stage.camera.fov) - 75) < 9, await state(() => window.__droproom.stage.camera.fov.toFixed(1)));
    await shot('small-crowd');
    await page.keyboard.press('KeyG');
    check('G goes on to the next colors and says so', await state(() => document.querySelector('.call.on')?.textContent) === 'Colors with the music');
    for (let i = 0; i < 2; i++) await page.keyboard.press('KeyG');
    await page.waitForTimeout(900);
    check('G again and again', (await palette()).name === 'Orange to red', (await palette()).name);

    // ── back to the entrance, and the settings survive a restart ──
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: 'Back to the entrance' }).click();
    await page.waitForTimeout(900);
    check('back at the entrance', await state(() => !document.querySelector('.door').classList.contains('gone')));
    await page.goto(url);
    await page.waitForFunction(() => document.querySelector('.loading').classList.contains('gone'), null, { timeout: 60000 });
    check('settings are remembered', await state(() => { const q = window.__droproom.stage.ctx.quality; return q.strobeIntensity === 0.4 && q.crowdCount === 600 && q.preset === 'medium'; }));
    check('a quality chosen by hand is not measured again', await state(() => performance.getEntriesByName('measure computer').length) === 0);
    check('and so are the light colors', (await palette()).name === 'Orange to red', (await palette()).name);
    await page.setViewportSize({ width: 1024, height: 600 });
    await page.waitForTimeout(500);
    await shot('entrance-small');
    const cut = await state(() => { const r = document.querySelector('.door-inner').getBoundingClientRect(); return [Math.round(r.top), Math.round(r.bottom), innerHeight]; });
    check('entrance fits a small window', cut[0] >= 0 && cut[1] <= cut[2], cut.join(' '));
  }
  check('no errors in the console', errors.length === 0, errors.slice(0, 3).join(' | '));
} finally { await browser.close(); await server.close(); rmSync(cacheDir, { recursive: true, force: true }); }
console.log(failed ? `${failed} FAILED` : 'all checks passed');
process.exit(failed ? 1 : 0);
