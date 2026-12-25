#!/usr/bin/env node
/**
 * The real app with a pretended input helper: rekordbox problems, a stuck helper, and the FLX4 on the built-in decks.
 *   node tests/e2e/bridge.mjs --part flx4|rekordbox [--shots tests/shots/bridge]     exit code 1 when a check fails
 * The two parts do not depend on each other: run them at the same time to finish sooner.
 */
import { openBrowser } from '../../tools/browser.mjs';
import { createServer } from 'vite';
import { mkdirSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';

const shots = process.argv.includes('--shots') ? resolve(process.argv[process.argv.indexOf('--shots') + 1]) : null;
if (shots) mkdirSync(dirname(shots), { recursive: true });
const part = process.argv.includes('--part') ? process.argv[process.argv.indexOf('--part') + 1] : 'all';
const cacheDir = join(tmpdir(), `droproom-vite-${process.pid}`);
const server = await createServer({ root: resolve(import.meta.dirname, '../..'), cacheDir, logLevel: 'error', server: { host: '127.0.0.1', port: 5200 + (process.pid % 2000), hmr: false, watch: null } });
await server.listen();
const browser = await openBrowser();
let failed = 0;
const check = (name, ok, extra = '') => { if (!ok) failed++; console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${extra !== '' ? `  (${extra})` : ''}`); };

// ── the pretended helper ──
const helper = { answers: true, connections: 0, send: () => {}, sources: [] };
const status = (rekordbox = {}, audio = {}, midi = {}) => ({
  type: 'status', time: 0,
  rekordbox: { running: true, version: '7.3.0', pid: 1, readable: true, mixerVisible: true, pcMasterOut: true, layout: null, mode: 'PERFORMANCE', problem: null, ...rekordbox },
  audio: { source: 'rekordbox', state: 'silent', device: null, sampleRate: 48000, peak: 0, error: null, lineInputs: [], ...audio },
  midi: { present: true, open: false, busy: true, device: 'DDJ-FLX4', ...midi },
  library: { state: 'ready', tracks: 1, withPhrases: 1 },
});
let current = status({ running: false, readable: false, mode: null, mixerVisible: null, pcMasterOut: null }, {}, { open: true, busy: false });
const setStatus = (s) => { current = s; helper.send(s); };

try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
  const errors = [];
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text().slice(0, 300)); });
  page.on('pageerror', (e) => errors.push(String(e.stack ?? e).slice(0, 500)));
  await page.routeWebSocket('ws://127.0.0.1:59999/**', (ws) => {
    helper.connections++;
    helper.send = (m) => ws.send(JSON.stringify(m));
    helper.end = () => ws.close();
    ws.onMessage((text) => {
      const m = JSON.parse(text);
      if (m.type === 'ping' && helper.answers) ws.send(JSON.stringify({ type: 'pong', id: m.id, time: performance.now() }));
      if (m.type === 'audioSource') helper.sources.push(m.source);
    });
    if (helper.answers) helper.send(current);
  });
  const state = (f, a) => page.evaluate(f, a);
  const brain = (f) => state(new Function(`const d = window.__droproom, b = d.brain; return (${f});`));
  const notice = () => state(() => (document.querySelector('.notice').hidden ? '' : document.querySelector('.notice').textContent));
  await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/index.html?bridge=${encodeURIComponent('ws://127.0.0.1:59999/?token=t')}`);
  await page.waitForFunction(() => document.querySelector('.loading').classList.contains('gone') && [...document.querySelectorAll('.door button')].every((b) => !b.disabled), null, { timeout: 40000 });
  await page.waitForTimeout(400);
  const lamps = () => state(() => [...document.querySelectorAll('.check')].map((c) => `${c.dataset.state}: ${c.querySelector('p').textContent}`));
  check('entrance: rekordbox is missing, the FLX4 is connected directly', (await lamps())[0].startsWith('warn: Not running') && (await lamps())[2].startsWith('ok: Connected directly'), (await lamps()).join(' | '));

  if (part !== 'rekordbox') {
  // ── FLX4 on the built-in decks ──
  // where the controls of the real FLX4 stand: both channel faders up, crossfader left of the centre, deck 2 bass turned down
  const panel = { '176,19': 16383, '177,19': 16000, '182,31': 4200, '176,15': 8192, '177,15': 1000, '176,0': 9500, '177,0': 8192, '180,2': 6000, '182,23': 8192, '182,24': 8192 };
  const midi = (...data) => helper.send({ type: 'midi', time: performance.now(), data });
  const report = () => { for (const [k, v] of Object.entries(panel)) { const [s, cc] = k.split(',').map(Number); midi(s, cc, v >> 7); midi(s, cc + 32, v & 127); } };
  const keepAlive = setInterval(report, 200);
  await page.getByRole('button', { name: 'Play the demo set' }).click();
  await page.waitForFunction(() => (window.__droproom.brain.decks[0].gridBeat() ?? -1) > 5, null, { timeout: 15000 });
  check('the FLX4 repeats its positions, the auto DJ keeps playing', await brain('d.decks.autoDj === true && b.decks[0].playing'));
  check('the grid of the demo track is used', await brain('b.decks[0].structure !== null && b.state.dropIn < 200'), `drop in ${await brain('b.state.dropIn.toFixed(1)')} beats`);
  check('no advice about rekordbox during the demo', await notice() === '');
  midi(0x91, 0x0b, 0x7f); midi(0x91, 0x0b, 0x00); // play on deck 2
  await page.waitForTimeout(500);
  check('pressing play hands the decks to the DJ', await brain('d.decks.autoDj === false'));
  check('deck 2 plays, deck 1 plays on', await brain('b.decks[0].playing && b.decks[1].playing'));
  check('the decks now stand where the real knobs stand', await brain('Math.abs(b.decks[1].raw.fader - 0.977) < 0.02 && Math.abs(b.mixer.crossfader + 0.487) < 0.02 && b.decks[1].raw.low < -0.8'), await brain('[b.decks[1].raw.fader, b.mixer.crossfader, b.decks[1].raw.low].map((v) => v.toFixed(2)).join(" ")'));
  check('the tempo slider waits until it is moved', await brain('Math.abs(b.decks[0].rate - 1) < 0.001'), await brain('b.decks[0].rate.toFixed(3)'));
  for (let v = 9500; v <= 12000; v += 250) { panel['176,0'] = v; report(); await page.waitForTimeout(10); }
  await page.waitForTimeout(300);
  check('and then it changes the speed', await brain('b.decks[0].rate > 1.02'), await brain('b.decks[0].rate.toFixed(3)'));
  for (let v = 4200; v < 16383; v += 700) { panel['182,31'] = Math.min(16383, v); report(); await page.waitForTimeout(8); }
  panel['182,31'] = 16383; report();
  await page.waitForTimeout(500);
  check('crossfader to the right: deck 2 is the one the crowd hears', await brain('b.gestures.dominant === 1'), await brain('b.mixer.crossfader.toFixed(2)'));
  // hand on the platter of deck 2, back and forth
  await state(() => { window.__seen = []; const m = window.__droproom.stage.modules[0], f = m.onEvent; m.onEvent = function (e, ...r) { window.__seen.push(e.type); return f?.call(this, e, ...r); }; });
  midi(0x91, 0x36, 0x7f);
  for (let i = 0; i < 60; i++) { midi(0xb1, 0x22, 0x40 + Math.round(Math.sin(i / 3) * 14)); await page.waitForTimeout(10); }
  midi(0x91, 0x36, 0x00);
  await page.waitForTimeout(300);
  check('scratching on the platter is seen', await state(() => window.__seen.includes('scratch')), (await state(() => [...new Set(window.__seen)].join(' '))));
  if (shots) await page.screenshot({ path: `${shots}-flx4.png` });
  // loops and beat jumps on deck 2
  const press = async (status, note) => { midi(status, note, 0x7f); await page.waitForTimeout(30); midi(status, note, 0); };
  const loop = (beats) => page.waitForFunction((n) => window.__droproom.brain.state.loop.beats === n, beats, { timeout: 9000 }).then(() => true, () => false);
  await press(0x91, 0x4d);
  check('4 BEAT / EXIT starts a loop', await loop(4), await brain('b.state.loop.beats'));
  const at = await brain('b.decks[1].gridBeat()');
  await page.waitForTimeout(2600);
  check('the record stays in it', Math.abs(await brain('b.decks[1].gridBeat()') - at) < 4.2);
  await press(0x91, 0x4d);
  check('and ends it', await loop(0));
  await press(0x99, 0x62); // pad 3 in BEAT LOOP mode
  check('a pad loops one beat', await loop(1), await brain('b.state.loop.beats'));
  await press(0x99, 0x62);
  check('and lets go', await loop(0));
  const from = await brain('b.decks[1].gridBeat()');
  await press(0x99, 0x27); // pad 8 in BEAT JUMP mode
  await page.waitForTimeout(250);
  const jumped = await brain('b.decks[1].gridBeat()') - from;
  check('a pad jumps eight beats', jumped > 7.9 && jumped < 9.5, jumped.toFixed(1));
  clearInterval(keepAlive);

  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Back to the entrance' }).click();
  check('the demo decks are gone', await brain('!b.decks[0].raw.loaded && !b.decks[1].playing && !b.decksKnown'));
  }

  if (part !== 'flx4') {
  // ── rekordbox problems during the show ──
  setStatus(status());
  const deck = (title, more) => ({ loaded: true, title, artist: 'x', bpm: 126, trackBpm: 126, elapsed: 10, remaining: 100, hi: 0, mid: 0, low: 0, fader: 1, cfx: 0, ...more });
  helper.send({ type: 'rb', time: performance.now(), full: true, decks: [deck('A'), deck('B')], mixer: { crossfader: 0 } });
  await page.waitForTimeout(300);
  check('rekordbox decks are followed', await brain('b.decksKnown && !b.feedBroken'));
  await page.getByRole('button', { name: 'Open the doors' }).click();
  await page.waitForTimeout(2000);
  check('nothing to complain about', await notice() === '', await notice());
  setStatus(status({ mixerVisible: false }));
  await page.waitForTimeout(500);
  check('without the Mixer panel the old fader values do not count', await brain('!b.decksKnown'));
  check('no message for a short moment', await notice() === '');
  await page.waitForTimeout(1600);
  check('then the user is told', (await notice()).includes('Mixer panel'), await notice());
  setStatus(status({ mode: 'EXPORT', mixerVisible: false, readable: true }));
  await page.waitForTimeout(2000);
  check('EXPORT mode is explained', (await notice()).includes('PERFORMANCE'), await notice());
  setStatus(status({ pcMasterOut: false }));
  await page.waitForTimeout(2000);
  check('PC MASTER OUT is explained and the show runs on track data', (await notice()).includes('PC MASTER OUT') && await brain('b.feedBroken && b.decksKnown'), await notice());
  if (shots) await page.screenshot({ path: `${shots}-notice.png` });
  setStatus(status());
  await page.waitForTimeout(500);
  check('all good again', await notice() === '' && await brain('!b.feedBroken'));

  // ── the choice of what to listen to ──
  await page.keyboard.press('Escape');
  const lineRow = page.getByRole('combobox', { name: 'Line input' }), listen = page.getByRole('combobox', { name: 'Listen to' });
  const hiddenBefore = !(await lineRow.isVisible());
  await listen.selectOption('linein');
  check('line input choice only appears when it is used', hiddenBefore && await lineRow.isVisible());
  await listen.selectOption('rekordbox');
  check('the helper is told what to listen to', helper.sources.at(-1) === 'rekordbox' && !(await lineRow.isVisible()), helper.sources.join(' '));
  await page.keyboard.press('Escape');

  // ── the helper gets stuck ──
  const before = helper.connections;
  helper.answers = false;
  await page.waitForFunction(() => !document.querySelector('.notice').hidden, null, { timeout: 14000 }).catch(() => {});
  check('a stuck helper is noticed', (await notice()).includes('helper'), await notice());
  check('old values do not count any more', await brain('!b.decksKnown && b.feedBroken'));
  helper.answers = true;
  helper.end(); // the desktop shell has ended the stuck process and started a new one
  await page.waitForFunction(() => document.querySelector('.notice').hidden, null, { timeout: 14000 }).catch(() => {});
  check('the app connects again by itself', helper.connections > before && await notice() === '', `${helper.connections - before} attempts`);
  }
  check('no errors on the page', errors.length === 0, errors.slice(0, 3).join(' | '));
} catch (error) { failed++; console.log(`FAIL ${error.stack ?? error}`); }
finally {
  await browser.close();
  await server.close();
  rmSync(cacheDir, { recursive: true, force: true });
}
console.log(failed ? `${failed} failed` : 'all passed');
process.exit(failed ? 1 : 0);
