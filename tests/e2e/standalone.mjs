#!/usr/bin/env node
/**
 * The app that hears the computer and talks to the FLX4 by itself: on a Mac without and with the helper that sees the decks, and in a browser.
 * Sound, controller and helper are pretended: nothing of this computer is captured, and no MIDI port is opened.
 *   node tests/e2e/standalone.mjs --part mac|permission|helper|browser [--shots tests/shots/standalone]     exit code 1 when a check fails
 * The parts do not depend on each other: run them at the same time to finish sooner.
 */
import { createServer } from 'vite';
import { mkdirSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { openBrowser, testPort } from '../../tools/browser.mjs';

const part = process.argv.includes('--part') ? process.argv[process.argv.indexOf('--part') + 1] : 'all';
const shots = process.argv.includes('--shots') ? resolve(process.argv[process.argv.indexOf('--shots') + 1]) : null;
if (shots) mkdirSync(dirname(shots), { recursive: true });
const cacheDir = join(tmpdir(), `droproom-vite-${process.pid}`);
const server = await createServer({ root: resolve(import.meta.dirname, '../..'), cacheDir, logLevel: 'error', server: { host: '127.0.0.1', port: testPort, hmr: false, watch: null } });
await server.listen();
const url = `http://127.0.0.1:${server.httpServer.address().port}/index.html`;
const browser = await openBrowser();
let failed = 0;
const check = (name, ok, extra = '') => { if (!ok) failed++; console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${extra !== '' ? `  (${extra})` : ''}`); };

/** runs in the page before the app: a computer that plays the demo track, and a controller */
function pretend({ desktop, helper }) {
  const fake = (window.__fake = { sound: 'plays', midi: 'there', wish: null, sent: [], stream: null, questions: 0 });
  if (desktop) window.droproom = { platform: 'darwin', helper: helper !== null, bridgeUrl: async () => helper, rekordboxWindow: async () => null, restartBridge() {}, rekordboxWindowAt() {}, askToSee() { fake.questions++; }, toggleFullscreen() {}, setShowRunning() {} };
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
  const open = async (desktop, helper = null, prepare = async () => {}) => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 720 } }), page = await context.newPage();
    page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text().slice(0, 300)); });
    page.on('pageerror', (e) => errors.push(String(e.stack ?? e).slice(0, 500)));
    await prepare(page);
    await page.addInitScript(pretend, { desktop, helper });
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

  if (part === 'mac' || part === 'all') {
  // ── the desktop app on a Mac without a helper ──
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
  }

  if (part === 'permission' || part === 'all') {
  // ── the same Mac asks before anybody may listen ──
  const mac = await open(true), { lamps, brain, notice, doors, leave } = tools(mac);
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
  await mac.waitForFunction(() => window.__droproom.brain.state.bpm > 0, null, { timeout: 15000 }).catch(() => {});
  check('a set with a tempo', await brain('s.bpm > 0'), await brain('s.bpm.toFixed(1)'));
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

  if (part === 'helper' || part === 'all') {
  // ── the desktop app on a Mac, with the helper that sees the decks ──
  const helper = { send: () => {}, end: () => {}, sources: 0 };
  const status = (rekordbox) => ({
    type: 'status', time: 0, rekordbox: { running: true, version: '7.3.0', pid: 1, readable: true, mixerVisible: true, pcMasterOut: false, layout: '2Deck Horizontal', mode: 'PERFORMANCE', problem: null, allowed: true, ...rekordbox },
    audio: { source: 'off', state: 'off', device: null, sampleRate: 48000, peak: 0, error: null, lineInputs: [] }, midi: { present: false, open: false, busy: false, device: null }, library: { state: 'ready', tracks: 1, withPhrases: 1 },
  });
  let current = status({ running: false, readable: false, mode: null, mixerVisible: null, pcMasterOut: null });
  const setStatus = async (s) => { current = status(s); helper.send(current); await mac.waitForTimeout(350); };
  const mac = await open(true, 'ws://127.0.0.1:59998/?token=t', (page) => page.routeWebSocket('ws://127.0.0.1:59998/**', (ws) => {
    helper.send = (m) => ws.send(JSON.stringify(m));
    helper.end = () => ws.close();
    ws.onMessage((text) => {
      const m = JSON.parse(text);
      if (m.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: m.id, time: performance.now() }));
      if (m.type === 'audioSource') helper.sources++;
    });
    helper.send(current);
  }));
  const { lamps, brain, notice, doors, leave } = tools(mac), allow = mac.getByRole('button', { name: 'Allow it in System Settings' });
  const window = (decks, mixer) => helper.send({ type: 'rb', time: performance.now(), decks: [{}, {}].map((d, i) => ({ ...d, ...decks[i] })), ...(mixer ? { mixer } : {}) });
  const deck = (title, more) => ({ loaded: true, title, artist: 'x', bpm: 126, trackBpm: 126, elapsed: 10, remaining: 100, hi: 0, mid: 0, low: 0, fader: 1, cfx: 0, ...more });
  check('Mac: rekordbox is not running, and that is fine', (await lamps())[0].startsWith('off: Not running') && !(await allow.isVisible()), (await lamps()).join(' | '));
  await setStatus({ allowed: false, readable: false, mode: null, mixerVisible: null });
  check('Mac: without permission the entrance asks for it', (await lamps())[0].startsWith('warn: Let Droproom see') && await allow.isVisible(), (await lamps())[0]);
  if (shots) await mac.screenshot({ path: `${shots}-allow.png` });
  await allow.click();
  check('Mac: the button opens the question of macOS', await mac.evaluate(() => window.__fake.questions) === 1);
  await doors.click();
  await mac.waitForFunction(() => window.__droproom.brain.state.level > 0.05, null, { timeout: 15000 }).catch(() => {});
  await mac.waitForTimeout(1800);
  check('Mac: the show starts without the permission, from the sound alone', await brain('!b.decksKnown && !b.feedBroken && s.level > 0.05') && await notice() === '', await notice());
  // allowed during the show
  await setStatus({});
  window([deck('A'), deck('B', { fader: 0 })], { crossfader: -0.2 });
  await mac.waitForTimeout(400);
  check('Mac: allowed in the middle of the show, the decks are followed at once', await brain('b.decksKnown && !b.feedBroken && b.decks[0].raw.title === "A" && Math.abs(b.mixer.crossfader + 0.2) < 1e-6'));
  check('Mac: the sound still comes from the computer', helper.sources === 0 && await brain('s.level > 0.05'));
  await mac.waitForTimeout(1800);
  check('Mac: nothing to complain about, also without PC MASTER OUT', await notice() === '', await notice());
  // the bass goes down on the FLX4, while the window still shows older values
  const bass = [];
  for (let i = 0; i <= 20; i++) {
    const v = Math.round(8191 * (1 - i / 20));
    await mac.evaluate(([hi, lo]) => { window.__fake.midiIn(0xb0, 0x0f, hi); window.__fake.midiIn(0xb0, 0x2f, lo); }, [v >> 7, v & 127]);
    window([{ low: Math.min(0, -(i - 3) / 20), elapsed: 10 + i / 10 }, {}]);
    await mac.waitForTimeout(12);
    bass.push(await brain('b.decks[0].raw.low'));
  }
  check('Mac: a turning knob never jumps back', bass.every((v, i) => i === 0 || v <= bass[i - 1] + 1e-6) && bass.at(-1) < -0.99, bass.map((v) => v.toFixed(2)).join(' '));
  check('Mac: the time of the track is not held back', await brain('b.decks[0].raw.elapsed === 12'));
  await mac.waitForTimeout(400);
  check('Mac: afterwards the window has the last word', await brain('Math.abs(b.decks[0].raw.low + 0.85) < 1e-6'), await brain('b.decks[0].raw.low'));
  // the FX panel is closed: only the button tells
  await mac.evaluate(() => { window.__fake.midiIn(0x94, 0x47, 0x7f); window.__fake.midiIn(0x94, 0x47, 0x00); });
  check('Mac: the FX button counts while the FX panel is closed', await brain('b.mixer.fxOn === true'));
  window([{}, {}], { fxOn: false });
  await mac.waitForTimeout(100);
  await mac.evaluate(() => { window.__fake.midiIn(0x94, 0x47, 0x7f); });
  check('Mac: once the panel is open, it knows better', await brain('b.mixer.fxOn === false'));
  if (shots) await mac.screenshot({ path: `${shots}-decks.png` });
  await setStatus({ mode: 'EXPORT' });
  await mac.waitForTimeout(1800);
  check('Mac: EXPORT mode is explained', (await notice()).includes('PERFORMANCE'), await notice());
  await setStatus({});
  helper.end();
  await mac.waitForFunction(() => window.__droproom.brain.decksKnown === false, null, { timeout: 3000 }).catch(() => {});
  check('Mac: when the helper stops, the sound carries the show', await brain('!b.decksKnown && !b.feedBroken && s.level > 0.05'));
  await leave();
  await mac.waitForFunction(() => document.querySelector('.check').dataset.state === 'ok', null, { timeout: 8000 }).catch(() => {});
  check('Mac: and it comes back by itself', (await lamps())[0].startsWith('ok: Connected.'), (await lamps())[0]);
  await mac.keyboard.press('Escape');
  check('Mac: beside rekordbox nothing was sent to the controller', await mac.evaluate(() => window.__fake.sent.length) === 0);
  }

  if (part === 'browser' || part === 'all') {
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
