#!/usr/bin/env node
/**
 * The app without its input helper, as on a Mac or in a browser: it hears the computer and talks to the FLX4 by itself.
 * Sound and controller are pretended: nothing of this computer is captured, and no MIDI port is opened.
 *   node tests/e2e/standalone.mjs --part mac|browser [--shots tests/shots/standalone]     exit code 1 when a check fails
 * The two parts do not depend on each other: run them at the same time to finish sooner.
 */
import { createServer } from 'vite';
import { mkdirSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { openBrowser } from '../../tools/browser.mjs';

const part = process.argv.includes('--part') ? process.argv[process.argv.indexOf('--part') + 1] : 'all';
const shots = process.argv.includes('--shots') ? resolve(process.argv[process.argv.indexOf('--shots') + 1]) : null;
if (shots) mkdirSync(dirname(shots), { recursive: true });
const cacheDir = join(tmpdir(), `droproom-vite-${process.pid}`);
const server = await createServer({ root: resolve(import.meta.dirname, '../..'), cacheDir, logLevel: 'error', server: { host: '127.0.0.1', port: 5200 + (process.pid % 2000), hmr: false, watch: null } });
await server.listen();
const url = `http://127.0.0.1:${server.httpServer.address().port}/index.html`;
const browser = await openBrowser();
let failed = 0;
const check = (name, ok, extra = '') => { if (!ok) failed++; console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${extra !== '' ? `  (${extra})` : ''}`); };

/** runs in the page before the app: a computer that plays the demo track, and a controller */
function pretend({ desktop }) {
  const fake = (window.__fake = { sound: 'plays', midi: 'there', wish: null, sent: [], stream: null });
  if (desktop) window.droproom = { platform: 'darwin', helper: false, bridgeUrl: async () => null, rekordboxWindow: async () => null, restartBridge() {}, rekordboxWindowAt() {}, toggleFullscreen() {}, setShowRunning() {} };
  navigator.mediaDevices.getDisplayMedia = async (wish) => {
    fake.wish = wish;
    if (fake.sound === 'denied') throw new DOMException('Permission denied', 'NotAllowedError');
    // macOS shows its question, and the DJ takes a moment to read it
    if (fake.sound === 'asks') await new Promise((r) => setTimeout(r, 4000));
    const context = new AudioContext({ sampleRate: 48000 }), out = context.createMediaStreamDestination();
    const track = await context.decodeAudioData(await (await fetch('./assets/demo/demo.ogg')).arrayBuffer());
    // a short version of the track: 24 beats of groove, 8 of breakdown, the last 16 of the build-up, then the drop
    let at = context.currentTime + 0.05;
    for (const [from, to] of [[72, 96], [96, 104], [144, 160], [160, 220]]) {
      const source = context.createBufferSource(), beats = (n) => (n * 60) / 126;
      source.buffer = track;
      source.connect(out);
      source.start(at, beats(from), beats(to - from));
      at += beats(to - from);
    }
    // a Mac without permission: the track is there, but it has already ended
    if (fake.sound === 'ended') out.stream.getAudioTracks()[0].stop();
    fake.stream = new MediaStream([...document.createElement('canvas').captureStream(1).getVideoTracks(), ...out.stream.getAudioTracks()]);
    return fake.stream;
  };
  const port = (type, name) => ({ type, name, state: 'connected', onmidimessage: null, open: async () => { if (fake.midi === 'busy') throw new DOMException('in use', 'InvalidAccessError'); }, close: async () => { fake.closed = true; }, send: (data) => { fake.sent.push(data.join(' ')); } });
  navigator.requestMIDIAccess = async (options) => {
    if (fake.midi === 'denied') throw new DOMException('no', 'SecurityError');
    const input = port('input', 'DDJ-FLX4'), there = fake.midi !== 'missing';
    fake.access = { sysexEnabled: options.sysex, inputs: new Map([['a', port('input', 'Some keyboard')], ...(there ? [['b', input]] : [])]), outputs: new Map(there ? [['c', port('output', 'DDJ-FLX4')]] : []), onstatechange: null };
    fake.input = input;
    fake.plug = (on) => { if (on) fake.access.inputs.set('b', input); else { input.state = 'disconnected'; fake.access.inputs.delete('b'); } if (on) input.state = 'connected'; fake.access.onstatechange?.({}); };
    return fake.access;
  };
  fake.midiIn = (...data) => fake.input.onmidimessage?.({ data: new Uint8Array(data) });
}

try {
  const errors = [];
  const open = async (desktop) => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 720 } }), page = await context.newPage();
    page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text().slice(0, 300)); });
    page.on('pageerror', (e) => errors.push(String(e.stack ?? e).slice(0, 500)));
    await page.addInitScript(pretend, { desktop });
    await page.goto(url);
    await page.waitForFunction(() => document.querySelector('.loading')?.classList.contains('gone') && [...document.querySelectorAll('.door button')].every((b) => !b.disabled), null, { timeout: 60000 });
    await page.waitForTimeout(500);
    return page;
  };
  const tools = (page) => ({
    lamps: () => page.evaluate(() => [...document.querySelectorAll('.check')].map((c) => `${c.dataset.state}: ${c.querySelector('p').textContent}`)),
    brain: (f) => page.evaluate(new Function(`const d = window.__droproom, b = d.brain, s = b.state; return (${f});`)),
    notice: () => page.evaluate(() => (document.querySelector('.notice').hidden ? '' : document.querySelector('.notice').textContent)),
    doors: page.getByRole('button', { name: 'Open the doors' }), demo: page.getByRole('button', { name: 'Play the demo set' }),
    leave: async () => { await page.keyboard.press('Escape'); await page.getByRole('button', { name: 'Back to the entrance' }).click(); await page.waitForTimeout(700); },
  });

  if (part !== 'browser') {
  // ── the desktop app on a Mac ──
  const mac = await open(true), { lamps, brain, notice, doors, demo, leave } = tools(mac);
  const l = await lamps();
  check('entrance: the FLX4 is there without asking, the sound waits for the doors', l[2] === 'ok: Connected.' && /starts to listen/.test(l[1]) && /sound alone/.test(l[0]), l.join(' | '));
  check('opening the doors is the main button', await doors.evaluate((b) => b.classList.contains('go')));
  if (shots) await mac.screenshot({ path: `${shots}-entrance.png` });
  await mac.evaluate(() => { window.__fake.midiIn(0xb0, 0x13, 0x20); window.__fake.midiIn(0xb0, 0x33, 0x00); });
  await doors.click();
  await mac.evaluate(() => { window.__seen = []; const m = window.__droproom.stage.modules[0], f = m.onEvent; m.onEvent = function (e, ...r) { window.__seen.push(e.type); return f?.call(this, e, ...r); }; });
  await mac.waitForFunction(() => window.__droproom.brain.state.level > 0.05, null, { timeout: 15000 }).catch(() => {});
  check('the computer is heard', await brain('s.level > 0.05'), await brain('s.level.toFixed(2)'));
  check('the wish: sound without tricks, and not our own', await mac.evaluate(() => { const { audio, video } = window.__fake.wish; return video === true && audio.restrictOwnAudio && audio.echoCancellation === false && audio.noiseSuppression === false && audio.autoGainControl === false && !audio.suppressLocalAudioPlayback; }));
  check('the picture that comes with the sound is thrown away', await mac.evaluate(() => window.__fake.stream.getVideoTracks().length === 0));
  // the drop comes 48 beats after the start
  const story = [];
  for (let i = 0; i < 130 && !(await mac.evaluate(() => window.__seen.includes('drop'))); i++) { const now = await brain('s.section'); if (story.at(-1) !== now) story.push(now); await mac.waitForTimeout(250); }
  const waited = await mac.evaluate(() => window.__seen.filter((e) => e === 'beat').length);
  check('the drop is found by the sound alone', await brain('s.section === "drop"') && waited > 36 && waited < 56, `${[...story, await brain('s.section')].join(' > ')}, after ${waited} beats`);
  check('the tempo too', Math.abs(await brain('s.bpm') - 126) < 0.6, await brain('s.bpm.toFixed(2)'));
  if (shots) await mac.screenshot({ path: `${shots}-drop.png` });
  await mac.evaluate(() => { const { midiIn } = window.__fake; for (const [cc, v] of [[0x1f, 0x7f], [0x3f, 0x7f], [0x17, 0x00], [0x37, 0x00]]) midiIn(0xb6, cc, v); for (const [cc, v] of [[0x0f, 0x00], [0x2f, 0x00]]) midiIn(0xb1, cc, v); });
  await mac.waitForTimeout(200);
  check('the controller in the booth moves with the real one', await brain('Math.abs(s.decks[0].fader - 0.25) < 0.02 && s.mixer.crossfader > 0.98 && s.decks[0].filter < -0.98 && s.decks[1].low < -0.98'), await brain('[s.decks[0].fader, s.mixer.crossfader, s.decks[0].filter, s.decks[1].low].map((v) => v.toFixed(2)).join(" ")'));
  check('beside rekordbox nothing is sent to the controller', await mac.evaluate(() => window.__fake.sent.length) === 0);
  check('nothing to complain about', await notice() === '', await notice());
  await mac.keyboard.press('Escape');
  check('no choice of sources that do not exist here', await mac.getByRole('combobox', { name: 'Listen to' }).count() === 0);
  await mac.keyboard.press('Escape');
  await leave();
  check('back at the entrance nobody listens any more', await mac.evaluate(() => window.__fake.stream.getTracks().every((t) => t.readyState === 'ended')));
  check('and the club is quiet', await brain('b.audio.sample(performance.now() / 1000).silent'));

  // the FLX4 on the demo decks
  await demo.click();
  await mac.waitForFunction(() => (window.__droproom.brain.decks[0].gridBeat() ?? -1) > 3, null, { timeout: 20000 });
  check('for the demo decks the FLX4 is asked where its knobs stand', await mac.evaluate(() => window.__fake.sent.length > 3 && window.__fake.sent[0] === '240 0 64 5 0 0 4 5 0 80 2 247'), await mac.evaluate(() => window.__fake.sent.length));
  await mac.evaluate(() => { window.__fake.midiIn(0x91, 0x0b, 0x7f); window.__fake.midiIn(0x91, 0x0b, 0x00); });
  await mac.waitForTimeout(400);
  check('play on the FLX4 starts deck 2', await brain('d.decks.autoDj === false && b.decks[1].playing'));
  await mac.evaluate(() => window.__fake.plug(false));
  await leave();
  check('unplugged: the lamp goes out', (await lamps())[2].startsWith('off: Not found'), (await lamps())[2]);
  await mac.evaluate(() => window.__fake.plug(true));
  await mac.waitForTimeout(300);
  check('plugged in again: it is back', (await lamps())[2] === 'ok: Connected.', (await lamps())[2]);

  // no permission
  await mac.evaluate(() => { window.__fake.sound = 'ended'; });
  await doors.click();
  await mac.waitForFunction(() => !document.querySelector('.notice').hidden, null, { timeout: 8000 }).catch(() => {});
  check('without permission the Mac says where to allow it', (await notice()).includes('System Settings'), await notice());
  if (shots) await mac.screenshot({ path: `${shots}-denied.png` });
  await leave();
  check('and so does the entrance', (await lamps())[1].startsWith('off') || (await lamps())[1].includes('System Settings'), (await lamps())[1]);
  await mac.evaluate(() => { window.__fake.sound = 'plays'; });
  await doors.click();
  await mac.waitForFunction(() => window.__droproom.brain.state.level > 0.05, null, { timeout: 15000 }).catch(() => {});
  check('once allowed, the next try works', await brain('s.level > 0.05') && await notice() === '');
  await leave();

  // while macOS asks
  await mac.evaluate(() => { window.__fake.sound = 'asks'; window.__fake.stream = null; });
  await doors.click();
  await mac.waitForTimeout(2200);
  check('the tempo of the last set is forgotten', await brain('s.bpm') === 0 && !(await mac.evaluate(() => document.querySelector('#ui').innerText.includes('BPM'))), await brain('s.bpm'));
  check('while macOS asks, the DJ is told what for', (await notice()).startsWith('Allow Droproom') && (await lamps())[1] === 'off: Waiting for your permission.', `${await notice()} | ${(await lamps())[1]}`);
  await mac.waitForFunction(() => document.querySelector('.notice').hidden && window.__droproom.brain.state.level > 0.05, null, { timeout: 15000 }).catch(() => {});
  check('and after the answer it goes on', await notice() === '' && await brain('s.level > 0.05'));
  await leave();
  await mac.evaluate(() => { window.__fake.stream = null; });
  await doors.click();
  await mac.waitForTimeout(700);
  await leave();
  await mac.waitForFunction(() => window.__fake.stream !== null, null, { timeout: 8000 });
  await mac.waitForTimeout(300);
  check('an answer after the DJ has left is not used', await mac.evaluate(() => window.__fake.stream.getTracks().every((t) => t.readyState === 'ended')));
  }

  if (part !== 'mac') {
  // ── a normal browser ──
  const web = await open(false), w = tools(web), l = await w.lamps();
  check('browser: MIDI is not asked for before a click', /asks for permission/.test(l[2]) && await web.evaluate(() => window.__fake.access === undefined), l.join(' | '));
  check('browser: the demo set is the main button', await w.demo.evaluate((b) => b.classList.contains('go')));
  if (shots) await web.screenshot({ path: `${shots}-browser.png` });
  await w.demo.click();
  await web.waitForFunction(() => (window.__droproom.brain.decks[0].gridBeat() ?? -1) > 1, null, { timeout: 20000 });
  check('browser: with the demo set comes the FLX4', await web.evaluate(() => window.__fake.access !== undefined && window.__fake.sent.length > 0));
  await w.leave();
  check('browser: leaving gives the controller back', await web.evaluate(() => window.__fake.closed === true && window.__fake.access.onstatechange === null));
  await web.evaluate(() => { window.__fake.sound = 'denied'; window.__fake.midi = 'busy'; });
  await w.doors.click();
  await web.waitForFunction(() => !document.querySelector('.notice').hidden, null, { timeout: 8000 }).catch(() => {});
  check('browser: not sharing the sound is explained', (await w.notice()).includes('share a tab'), await w.notice());
  await w.leave();
  await w.demo.click();
  await web.waitForTimeout(600);
  await w.leave();
  check('browser: another program has the controller, and nothing breaks', errors.length === 0);
  }
  check('no errors on the page', errors.length === 0, errors.slice(0, 3).join(' | '));
} catch (error) { failed++; console.log(`FAIL ${error.stack ?? error}`); }
finally { await browser.close(); await server.close(); rmSync(cacheDir, { recursive: true, force: true }); }
console.log(failed ? `${failed} failed` : 'all passed');
process.exit(failed ? 1 : 0);
