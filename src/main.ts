/** DROPROOM: puts everything together. */
import { createAudioEngine } from './audio/index';
import { ShowBrain } from './brain/brain';
import { Lasting, rekordboxAdvice, soundAdvice } from './app/advice';
import { better, drawsEverything, pixelsPerPoint, Rhythm, slower, SlowWatch, tune, type Tuned } from './app/auto-quality';
import { CameraRig } from './app/camera-rig';
import { desktop, findBridge, hasHelper, listensItself, openLaptopVideo } from './app/desktop';
import { gradientOf, loadSettings, saveSettings, type Settings } from './app/settings';
import type { CrowdAudio, CrowdAudioFactory } from './core/crowd-audio-types';
import type { StatusMsg } from './core/bridge-protocol';
import type { ShowEventType } from './core/types';
import type { CameraPresetName } from './core/venue';
import { GRADIENTS } from './core/palettes';
import { loadFactories } from './core/modules';
import { StageRuntime } from './core/runtime';
import { createQuality, QUALITY_PRESETS } from './core/show-state';
import { BridgeClient } from './input/bridge-client';
import { BuiltInDecks } from './input/built-in-decks';
import { Flx4Decoder, loopButton, type Flx4Control } from './input/flx4';
import { KnobMerge, type WindowValues } from './input/knob-merge';
import { SystemSound } from './input/system-sound';
import { WebMidi } from './input/web-midi';
import { Ui } from './ui/ui';

const ASSETS = './assets/';
const canvas = document.querySelector<HTMLCanvasElement>('#stage')!;
const settings: Settings = loadSettings();
type Mode = 'door' | 'live' | 'demo';
let mode: Mode = 'door';

// ───────────── stage ─────────────

const rhythm = new Rhythm(), watch = new SlowWatch();
/** what this computer can draw. null = not measured yet, or the user has chosen the quality */
let tuned: Tuned | null = null;
let measuring = false;
const automatic = () => (settings.quality === 'auto' ? tuned : null);
const makeQuality = () => {
  const auto = automatic(), chosen = {
    reduceFlashing: settings.reduceFlashing, strobeIntensity: settings.strobeIntensity, ...(settings.crowdCount > 0 ? { crowdCount: settings.crowdCount } : {}),
  };
  if (!auto) return createQuality(settings.quality === 'auto' ? 'high' : settings.quality, devicePixelRatio, chosen);
  return createQuality(auto.preset, devicePixelRatio, { ...chosen, msaa: auto.msaa, pixelRatio: pixelsPerPoint(auto, innerWidth, innerHeight, devicePixelRatio, rhythm.beat) });
};
const stage = new StageRuntime(canvas, makeQuality(), ASSETS);
const camera = new CameraRig(stage.camera, canvas);
let density = devicePixelRatio;
const resize = () => {
  if (measuring) return; // it draws in sizes of its own, and calls this at the end
  // the window may be on another screen now, with other pixels
  density = devicePixelRatio;
  stage.ctx.quality.pixelRatio = makeQuality().pixelRatio;
  stage.resize(innerWidth, innerHeight);
};
window.addEventListener('resize', resize);
resize();

// ───────────── hearing and thinking ─────────────

const audio = createAudioEngine();
const brain = new ShowBrain(audio);
let status: StatusMsg | null = null;
let rekordboxHeard = false;

const decks = new BuiltInDecks(ASSETS, {
  onAudio: (pcm, rate, at) => audio.push(pcm, rate, at),
  onDeck: (i, delta, at) => brain.decks[i].apply(delta, at),
  onTrack: (t) => brain.setTrack(t.deck, t),
  onMixer: (crossfader, fxDepth) => { brain.mixer.crossfader = crossfader; brain.mixer.fxDepth = fxDepth; brain.mixer.fxOn = fxDepth > 0.02; },
});

const flx4 = new Flx4Decoder();
function onMidi(data: readonly number[]): void {
  const c = flx4.decode(data);
  if (!c) return;
  if (mode === 'demo') decks.control(c, performance.now() / 1000);
  else if (midi) mirror(c);
}
const knobs = new KnobMerge();
/** rekordbox only shows whether its effect is on while the FX panel is open. Otherwise the button of the FLX4 has to tell */
let effectSeen = false;
/** beside rekordbox: every movement counts at once, before the window of rekordbox shows it */
function mirror(c: Flx4Control): void {
  const now = performance.now() / 1000;
  knobs.controller(c, now);
  if (c.kind === 'deck') brain.decks[c.deck].apply(c.delta, now);
  if (c.kind === 'fx' && c.down && !effectSeen) brain.mixer.fxOn = !brain.mixer.fxOn;
  if ('deck' in c) {
    const d = brain.decks[c.deck], loop = loopButton(c);
    if (loop) d.loopPressed(loop, now);
    if (c.kind === 'jogTouch') d.hands.touch(c.down, d.playing);
    else if (c.kind === 'jog') d.hands.turn(c.ticks, c.top);
    else if (c.kind === 'pad' && c.down && !c.shift) d.hands.pad(c.bank, c.pad);
    else if (c.kind === 'button' && c.name === 'cue' && c.down) d.hands.place();
  }
  if (c.kind !== 'mixer') return;
  if (c.crossfader !== undefined) brain.mixer.crossfader = c.crossfader;
  if (c.fxDepth !== undefined) brain.mixer.fxDepth = c.fxDepth;
}
/** what the window of rekordbox shows */
function follow({ decks: [one, two], mixer }: WindowValues, at: number): void {
  brain.decks[0].apply(one, at);
  brain.decks[1].apply(two, at);
  if (mixer?.crossfader !== undefined) brain.mixer.crossfader = mixer.crossfader;
  if (mixer?.fxDepth !== undefined) brain.mixer.fxDepth = mixer.fxDepth;
  if (mixer?.fxOn !== undefined) { brain.mixer.fxOn = mixer.fxOn; effectSeen = true; }
}
/** Mac and browser: the page listens to the computer and to the FLX4 by itself. When nobody can see the decks, the sound alone runs the show */
const ears = listensItself ? new SystemSound((pcm, rate, at) => { if (mode === 'live') audio.push(pcm, rate, at); }) : null;
const midi = listensItself ? new WebMidi(onMidi) : null;
// rekordbox for the Mac draws its time only ten times a second
if (ears) for (const d of brain.decks) d.slowDisplay = true;

const bridge = new BridgeClient(findBridge, {
  onAudio: (pcm, rate, at) => { if (mode !== 'demo') audio.push(pcm, rate, at); },
  onRb: (msg, at) => {
    if (mode === 'demo') return;
    follow(midi ? knobs.window(msg, performance.now() / 1000) : msg, at);
    rekordboxHeard = true;
    followRekordbox();
  },
  onTrack: (msg) => { if (mode !== 'demo') brain.setTrack(msg.deck, msg); },
  onStatus: (msg) => { status = msg; followRekordbox(); },
  onMidi: (msg) => onMidi(msg.data),
  onWindow: (w) => desktop?.rekordboxWindowAt({ hwnd: w.hwnd, x: w.x, y: w.y, width: w.w, height: w.h, minimized: w.minimized }),
  onConnection: (connected) => {
    if (connected) applyAudioSource();
    else { status = null; rekordboxHeard = effectSeen = false; if (mode !== 'demo') brain.forgetDecks(); }
    followRekordbox();
  },
  onHang: () => desktop?.restartBridge(),
});

function applyAudioSource(): void {
  if (ears || (settings.audioSource === 'linein' && !settings.lineInput)) return;
  bridge.send({ type: 'audioSource', source: settings.audioSource, deviceId: settings.lineInput || undefined });
}
/** what the show can rely on at this moment: the decks, the sound, or both */
function followRekordbox(): void {
  if (mode === 'demo') { brain.decksKnown = true; brain.feedBroken = false; return; }
  const rb = status?.rekordbox, source = settings.audioSource;
  brain.decksKnown = rekordboxHeard && (rb?.readable ?? false) && rb?.mixerVisible !== false && brain.decks.every((d) => d.faderKnown);
  brain.feedBroken = ears ? ears.state !== 'ok' : !status || source === 'off' || status.audio.state === 'error' || (source === 'rekordbox' && rb?.pcMasterOut === false);
  followDelay();
}

/**
 * The PC plays the sound later than the controller does, and a Mac lets the app hear it at once. What was measured last time is the best
 * first guess for tonight
 */
let delayOf: 'delayPc' | 'delayController' | 'delayEars' | null = null;
function followDelay(): void {
  const next = ears ? 'delayEars' : settings.audioSource === 'linein' || status?.rekordbox.pcMasterOut === false ? 'delayController' : 'delayPc';
  if (next !== delayOf) { delayOf = next; brain.soundDelay.start(settings[next] / 1000); return; }
  const found = Math.round(brain.soundDelay.seconds * 1000);
  if (brain.soundDelay.measured && Math.abs(found - settings[next]) > 3) { settings[next] = found; saveSettings(settings); }
}
setInterval(() => { if (mode === 'live') followDelay(); }, 5000);

// ───────────── crowd sound ─────────────

const crowdModules = import.meta.glob<{ default: CrowdAudioFactory }>('./crowdaudio/index.ts');
let crowd: CrowdAudio | null = null;
async function startCrowdSound(): Promise<void> {
  if (crowd) return;
  const load = crowdModules['./crowdaudio/index.ts'];
  if (!load) return;
  try {
    const c = (await load()).default(ASSETS);
    c.setVolume(settings.crowdVolume);
    c.setMuted(settings.crowdMuted);
    await c.start();
    if (settings.crowdOutput) await c.setOutputDevice(settings.crowdOutput);
    crowd = c;
  } catch (error) { console.error('[crowd sound] could not start', error); }
}

// ───────────── laptop picture ─────────────

let laptopTry = 0;
async function refreshLaptop(): Promise<void> {
  const media = stage.ctx.media;
  const alive = media.laptop && (media.laptop.srcObject as MediaStream | null)?.active;
  if (mode === 'live' && status?.rekordbox.running) {
    if (alive || performance.now() < laptopTry) return;
    laptopTry = performance.now() + 5000;
    media.laptop = await openLaptopVideo().catch(() => null);
  } else if (media.laptop) {
    (media.laptop.srcObject as MediaStream | null)?.getTracks().forEach((t) => t.stop());
    media.laptop = null;
  }
}
setInterval(() => void refreshLaptop(), 1500);

// ───────────── user interface ─────────────

function change(patch: Partial<Settings>): void {
  Object.assign(settings, patch);
  saveSettings(settings);
  const q = stage.ctx.quality;
  if ('reduceFlashing' in patch || 'strobeIntensity' in patch) { q.reduceFlashing = settings.reduceFlashing; q.strobeIntensity = settings.strobeIntensity; stage.qualityChanged(); }
  if ('colors' in patch || 'ownFrom' in patch || 'ownTo' in patch) brain.setColors(gradientOf(settings));
  if ('quality' in patch) { if (settings.quality === 'auto' && !tuned) void measureComputer(); else applyQuality(); }
  if ('crowdVolume' in patch) crowd?.setVolume(settings.crowdVolume);
  if ('crowdMuted' in patch) crowd?.setMuted(settings.crowdMuted);
  if ('demoVolume' in patch) decks.setVolume(settings.demoVolume);
  if ('audioSource' in patch || 'lineInput' in patch) { applyAudioSource(); followRekordbox(); }
  if ('camera' in patch) { camera.setView(settings.camera); settings.autoCamera = false; }
  stage.ctx.media.djName = settings.djName.trim();
  camera.auto = settings.autoCamera;
  camera.headMotion = settings.headMotion;
  camera.fov = settings.fov;
  brain.settings.syncOffset = settings.syncOffset / 1000;
  ui.refresh();
}
function applyQuality(): void {
  const next = makeQuality();
  const resized = next.pixelRatio !== stage.ctx.quality.pixelRatio || next.msaa !== stage.ctx.quality.msaa;
  Object.assign(stage.ctx.quality, next);
  if (resized) resize();
  stage.qualityChanged();
}

/** draws the club from the DJ's place, which is the most expensive one, until it is clear what this computer can do. The picture stands still meanwhile, for about a second */
async function measureComputer(): Promise<void> {
  if (measuring) return;
  measuring = true;
  const start = performance.now();
  try {
    camera.setView('pov');
    camera.update(brain.state);
    // the refresh rate of the screen. No answer when it is asleep
    let n = 0;
    const seen = new Promise<void>((done) => { requestAnimationFrame(function next(at) { rhythm.due(at, false); if (++n > 25) done(); else requestAnimationFrame(next); }); });
    await Promise.race([seen, new Promise((done) => setTimeout(done, 700))]);
    rhythm.look();
    const { width, height } = screen;
    const found = await tune(async (step, part) => {
      Object.assign(stage.ctx.quality, createQuality(step.preset, 1, { ...makeQuality(), preset: step.preset, msaa: step.msaa, ...(settings.crowdCount > 0 ? {} : { crowdCount: QUALITY_PRESETS[step.preset].crowdCount }) }));
      stage.qualityChanged();
      const scale = devicePixelRatio * Math.sqrt(part);
      return stage.measure(brain.state, width * scale, height * scale);
    }, width, height, devicePixelRatio, rhythm.beat);
    tuned = tuned ? better(tuned, found) : found;
  } finally {
    measuring = false;
    camera.setView(settings.camera);
    camera.auto = settings.autoCamera;
    applyQuality();
    resize();
  }
  performance.measure('measure computer', { start, end: performance.now() });
}

async function enter(next: 'live' | 'demo', atBeat = 0): Promise<void> {
  mode = next;
  if (midi) midi.asks = next === 'demo';
  // both may show a question of the browser, which is only allowed right after a click
  if (next === 'live') void ears?.start().then(followRekordbox);
  else void midi?.start();
  settings.flashingAnswered = true;
  saveSettings(settings);
  ui.show(true);
  desktop?.setShowRunning(true);
  void startCrowdSound();
  if (next === 'demo') {
    brain.forgetDecks();
    followRekordbox();
    audio.reset();
    try { await decks.start(settings.demoVolume, atBeat); }
    catch (error) { console.error('[demo]', error); ui.call('The demo track could not be loaded', 4); leave(); }
  } else {
    decks.stop();
    followRekordbox();
    bridge.send({ type: 'refresh' });
  }
}
function leave(): void {
  // rekordbox sends everything again, the demo decks are gone
  if (mode === 'demo') { brain.forgetDecks(); rekordboxHeard = effectSeen = false; knobs.forget(); }
  mode = 'door';
  decks.stop();
  ears?.stop();
  if (midi) { midi.asks = false; if (!desktop) midi.stop(); }
  audio.reset();
  brain.endSet();
  followRekordbox();
  bridge.send({ type: 'refresh' });
  desktop?.setShowRunning(false);
  ui.show(false);
  lookAgain = performance.now() + QUIET;
}

const ui = new Ui(document.querySelector<HTMLElement>('#ui')!, settings, {
  enter: (m) => void enter(m),
  leave,
  change,
  fullscreen: () => { if (desktop) desktop.toggleFullscreen(); else if (document.fullscreenElement) void document.exitFullscreen(); else void document.documentElement.requestFullscreen(); },
  recentre: () => camera.recentre(),
  askToSee: () => desktop?.askToSee(),
});

const VIEWS: Record<string, CameraPresetName> = { Digit1: 'pov', Digit2: 'crowd', Digit3: 'drone', Digit4: 'side', Digit5: 'balcony' };
const TRIGGERS: Record<string, ShowEventType> = { Space: 'drop', KeyK: 'co2', KeyJ: 'confetti', KeyP: 'pyro', KeyW: 'wave' };
const HOLD: Record<string, 'strobe' | 'lasers' | 'blackout'> = { KeyS: 'strobe', KeyL: 'lasers', KeyB: 'blackout' };

window.addEventListener('keydown', (e) => {
  if (e.repeat || e.ctrlKey || e.altKey || e.metaKey) return;
  if (e.code === 'Escape') { if (mode !== 'door') { ui.toggleSettings(); if (!ui.settingsOpen) applyCrowdCount(); } return; }
  if (mode === 'door' || ui.settingsOpen) return;
  if (VIEWS[e.code]) change({ camera: VIEWS[e.code] });
  else if (TRIGGERS[e.code]) brain.trigger(TRIGGERS[e.code]);
  else if (HOLD[e.code]) brain.state.manual[HOLD[e.code]] = true;
  else if (e.code === 'KeyC') change({ autoCamera: !settings.autoCamera });
  else if (e.code === 'KeyG') nextColors();
  else if (e.code === 'KeyM') change({ crowdMuted: !settings.crowdMuted });
  else if (e.code === 'KeyH') change({ hud: !settings.hud });
  else if (e.code === 'KeyF') { if (desktop) desktop.toggleFullscreen(); else void document.documentElement.requestFullscreen(); }
  else return;
  e.preventDefault();
});
function nextColors(): void {
  const all = ['music', ...GRADIENTS.map((g) => g.id), 'own'];
  change({ colors: all[(all.indexOf(settings.colors) + 1) % all.length] });
  ui.call(gradientOf(settings)?.name ?? 'Colors with the music', 1.6);
}
window.addEventListener('keyup', (e) => { if (HOLD[e.code]) brain.state.manual[HOLD[e.code]] = false; });
window.addEventListener('blur', () => { brain.state.manual.strobe = brain.state.manual.lasers = brain.state.manual.blackout = false; });
function applyCrowdCount(): void {
  if (makeQuality().crowdCount !== stage.ctx.quality.crowdCount) applyQuality();
}

// ───────────── the loop ─────────────

let last = performance.now();
let nextInputs = 0;
let firstFrame = true;
/** milliseconds at the entrance until the computer is measured once more: it may have been busy at the start, or warm after a set */
const QUIET = 8000;
let lookAgain = performance.now() + QUIET;
function frame(at: number): void {
  requestAnimationFrame(frame);
  const auto = automatic(), saving = auto !== null && !drawsEverything(auto, stage.ctx.quality.pixelRatio, devicePixelRatio);
  if (measuring || !rhythm.due(at, saving)) return;
  if (devicePixelRatio !== density) resize();
  const now = performance.now(), busy = auto !== null && stage.busy;
  if (mode === 'door' && now > lookAgain) { lookAgain = Infinity; if (saving) void measureComputer(); }
  const dt = Math.min(0.1, Math.max(0.0005, (at - last) / 1000));
  last = at;
  decks.update(now / 1000, dt);
  const late = mode === 'demo' ? null : knobs.due(now / 1000);
  if (late) follow(late, now / 1000);
  const events = brain.update(now / 1000, dt);
  const show = brain.state;
  for (const e of events) { camera.onEvent(e); if (mode !== 'door') { crowd?.onEvent(e, show); ui.onEvent(e, show); } }
  if (mode !== 'door') crowd?.update(show);
  camera.update(show);
  stage.update(show, events);
  stage.render(show);
  if (firstFrame) { firstFrame = false; performance.measure('first frame', { start: now, end: performance.now() }); performance.measure('since page start', { start: 0, end: performance.now() }); }
  ui.update(show);
  if (now > nextInputs) {
    nextInputs = now + 150;
    ui.setInputs({ bridge: bridge.connected, status, level: show.level, own: ears && midi ? { sound: ears.state, peak: ears.peak, midi: midi.state } : null });
    ui.setNotice(trouble.read(mode === 'live' ? problem() : '', now / 1000));
  }
  if (!auto) return;
  stage.markPicture();
  const ms = watch.read(at, busy, performance.now() - now);
  if (ms > 0) { tuned = slower(auto, ms, (stage.pipeline.width * stage.pipeline.height) / 1e6); applyQuality(); }
}

const trouble = new Lasting(1.5);
/** the one thing that stops the show from working, in words the user can act on */
function problem(): string {
  if (ears) {
    if (ears.state === 'denied') return soundAdvice(desktop?.platform);
    if (ears.state === 'asking') return 'Allow Droproom to hear your music, then the crowd wakes up.';
    // The sound alone is enough for a show, with any DJ program. But when the decks could be seen, say what is in the way
    return status?.rekordbox.running && status.rekordbox.allowed ? rekordboxAdvice(status.rekordbox, 'off') : '';
  }
  if (!bridge.connected) return 'The input helper stopped. It restarts by itself in a moment.';
  if (!status) return 'Waiting for the input helper.';
  const advice = rekordboxAdvice(status.rekordbox, settings.audioSource);
  if (advice) return advice;
  return status.audio.state === 'error' ? status.audio.error ?? 'The sound cannot be captured.' : '';
}

async function main(): Promise<void> {
  // loading the modules takes about as long as preparing the shaders
  stage.onProgress = (f, label) => ui.progress(label === 'shaders' ? 0.55 + 0.44 * f : 0.55 * f, LABELS[label] ?? label);
  change({ colors: settings.colors });
  camera.setView(settings.camera);
  camera.auto = settings.autoCamera;
  if (hasHelper) bridge.start();
  // the desktop app may use MIDI without asking. In a browser the question comes with the demo set
  if (desktop) void midi?.start();
  await stage.load(await loadFactories());
  brain.update(performance.now() / 1000, 1 / 60);
  camera.update(brain.state);
  await stage.warmUp(brain.state);
  if (settings.quality === 'auto') await measureComputer();
  last = performance.now();
  lookAgain = last + QUIET;
  requestAnimationFrame(frame);
  ui.progress(1, 'Ready');
  // ?demo=1&beat=150 or ?live=1 start straight into the show, used by the automatic tests
  const query = new URLSearchParams(location.search);
  if (query.get('demo') === '1') void enter('demo', Number(query.get('beat') ?? 0));
  else if (query.get('live') === '1') void enter('live');
}
const LABELS: Record<string, string> = { ledwall: 'Switching on the LED walls', lights: 'Hanging the lights', fx: 'Filling the CO₂ tanks', venue: 'Unlocking the club', booth: 'Setting up your decks', crowd: 'Letting people in', shaders: 'Testing the lights' };

declare global { interface Window { __droproom?: { brain: ShowBrain; stage: StageRuntime; decks: BuiltInDecks; enter: typeof enter } } }
window.__droproom = { brain, stage, decks, enter };

void main();
