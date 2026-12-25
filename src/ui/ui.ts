/** USER INTERFACE: entrance, small in-show display, settings. Plain DOM on top of the canvas. */
import './ui.css';
import type { StatusMsg } from '../core/bridge-protocol';
import type { Section, ShowEvent, ShowState } from '../core/types';
import type { CameraPresetName } from '../core/venue';
import { GRADIENTS } from '../core/palettes';
import { rekordboxAdvice, soundAdvice } from '../app/advice';
import { desktop, hasHelper, listensItself } from '../app/desktop';
import type { Settings } from '../app/settings';
import { SystemSound, type SoundState } from '../input/system-sound';
import type { MidiState } from '../input/web-midi';

export interface UiActions {
  enter(mode: 'live' | 'demo'): void;
  leave(): void;
  change(patch: Partial<Settings>): void;
  fullscreen(): void;
  recentre(): void;
  /** Mac: macOS asks whether Droproom may look at rekordbox */
  askToSee(): void;
}

export interface Inputs {
  bridge: boolean; status: StatusMsg | null; level: number;
  /** what the page hears by itself, on a Mac and in browsers */
  own: { sound: SoundState; peak: number; midi: MidiState } | null;
}

type Child = Node | string;
function h<K extends keyof HTMLElementTagNameMap>(tag: K, props: Partial<HTMLElementTagNameMap[K]> & { class?: string; data?: Record<string, string> } = {}, ...children: Child[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  const { class: cls, data, ...rest } = props;
  if (cls) el.className = cls;
  if (data) Object.assign(el.dataset, data);
  Object.assign(el, rest);
  el.append(...children);
  return el;
}

const SECTION_NAMES: Record<Section, string> = { silence: 'Silence', intro: 'Intro', groove: 'Groove', breakdown: 'Breakdown', buildup: 'Build-up', drop: 'Drop', outro: 'Outro' };
const KEYS: Array<[string, string]> = [
  ['1 – 5', 'Switch the view'], ['C', 'Let the cameras cut by themselves'], ['Drag', 'Look around, double-click to look ahead'], ['Scroll', 'Zoom'], ['G', 'Next light colors'],
  ['S', 'Hold for strobes'], ['L', 'Hold for lasers'], ['B', 'Hold for blackout'], ['Space', 'Drop'], ['K', 'CO₂ jets'], ['J', 'Confetti'], ['P', 'Flames'],
  ['W', 'Wave at the crowd'], ['M', 'Mute the crowd'], ['H', 'Hide or show the display'], ['F', 'Full screen'], ['Esc', 'Settings'],
];

interface Check { root: HTMLLIElement; title: HTMLElement; text: HTMLElement }

export class Ui {
  private readonly door: HTMLElement;
  private readonly loading: HTMLElement;
  private readonly loadingText: HTMLElement;
  private readonly hud: HTMLElement;
  private readonly tools: HTMLElement;
  private readonly drawer: HTMLElement;
  private readonly live: HTMLButtonElement;
  private readonly demo: HTMLButtonElement;
  private readonly checks: Record<'rekordbox' | 'sound' | 'controller', Check>;
  private readonly allow: HTMLButtonElement;
  private readonly sectionName: HTMLElement;
  private readonly tempo: HTMLElement;
  private readonly ticks: HTMLElement[] = [];
  private readonly energy: HTMLElement;
  private readonly mood: HTMLElement;
  private readonly callBox: HTMLElement;
  private readonly notice: HTMLElement;
  private readonly lineSelect: HTMLSelectElement;
  private readonly lineRow: HTMLElement;
  private readonly sync: Array<() => void> = [];
  private callUntil = 0;
  private lastPointer = 0;
  private inShow = false;
  private ready = false;
  private lastBeat = -1;
  private lastLine = '';
  private noticeText = '';

  constructor(root: HTMLElement, private readonly settings: Settings, private readonly actions: UiActions) {
    // entrance
    const check = (title: string): Check => {
      const t = h('b', {}, title), p = h('p', {}, 'Checking …');
      return { title: t, text: p, root: h('li', { class: 'check' }, h('span', { class: 'lamp' }), h('div', {}, t, p)) };
    };
    this.checks = { rekordbox: check('rekordbox'), sound: check('Sound'), controller: check('DDJ-FLX4') };
    this.allow = h('button', { class: 'btn', type: 'button', hidden: true, onclick: () => actions.askToSee() }, 'Allow it in System Settings');
    this.checks.rekordbox.text.after(this.allow);
    this.live = h('button', { class: 'btn go', type: 'button', disabled: true, onclick: () => actions.enter('live') }, 'Open the doors');
    this.demo = h('button', { class: 'btn', type: 'button', disabled: true, onclick: () => actions.enter('demo') }, 'Play the demo set');
    const flashing = (value: boolean, label: string) => h('label', {}, h('input', { type: 'radio', name: 'flash', checked: settings.reduceFlashing === value, onchange: () => actions.change({ reduceFlashing: value, flashingAnswered: true }) }), label);
    const name = h('input', { type: 'text', maxLength: 18, placeholder: 'DROPROOM', value: settings.djName, autocomplete: 'off', spellcheck: false });
    name.oninput = () => actions.change({ djName: name.value });
    this.door = h('main', { class: 'door' }, h('div', { class: 'door-inner' },
      h('div', {}, h('h1', { class: 'wordmark' }, 'Droproom'), h('p', { class: 'tagline' }, 'Play your set in rekordbox. The room hears every move you make.')),
      h('ul', { class: 'checks' }, this.checks.rekordbox.root, this.checks.sound.root, this.checks.controller.root),
      h('label', { class: 'name' }, h('span', {}, 'Your name on the LED wall'), name),
      h('fieldset', { class: 'choice' }, h('legend', {}, 'This show uses strobe lights and lasers, which can trigger seizures in some people.'),
        h('div', { class: 'segments' }, flashing(false, 'Full lights'), flashing(true, 'Reduced flashing'))),
      h('div', { class: 'actions' }, this.live, this.demo)));

    this.loadingText = h('span', {}, 'Opening the club');
    this.loading = h('div', { class: 'loading' }, this.loadingText, h('i'));

    // in-show display
    this.sectionName = h('strong', {}, '');
    this.tempo = h('span', {}, '');
    const ruler = h('div', { class: 'ruler' });
    for (let i = 0; i < 32; i++) { const t = h('i'); this.ticks.push(t); ruler.append(t); }
    this.energy = h('div', { class: 'meter' }, h('i'));
    this.mood = h('span', {}, '');
    this.callBox = h('div', { class: 'call' });
    this.notice = h('div', { class: 'notice', hidden: true });
    this.hud = h('div', { class: 'hud' },
      h('div', { class: 'hud-left' }, h('div', { class: 'now' }, this.sectionName, this.tempo), ruler),
      h('div', { class: 'hud-right' }, this.mood, this.energy), this.callBox, this.notice);
    this.callBox.setAttribute('aria-live', 'polite');
    this.tools = h('div', { class: 'tools' },
      h('button', { class: 'btn', type: 'button', onclick: () => actions.fullscreen() }, 'Full screen'),
      h('button', { class: 'btn', type: 'button', onclick: () => this.toggleSettings() }, 'Settings'));

    // settings
    this.lineSelect = h('select', { onchange: () => actions.change({ lineInput: this.lineSelect.value }) });
    this.lineRow = h('div', { class: 'row' }, h('span', {}, 'Line input'), this.lineSelect);
    this.drawer = this.buildDrawer();

    root.append(this.door, this.loading, this.hud, this.tools, this.drawer);
    addEventListener('pointermove', () => { this.lastPointer = performance.now(); });
  }

  // ───────────── settings ─────────────

  private slider(label: string, key: 'strobeIntensity' | 'crowdVolume' | 'demoVolume' | 'syncOffset' | 'fov' | 'crowdCount', min: number, max: number, step: number, format: (v: number) => string, hint?: string): HTMLElement {
    const out = h('output', {}, format(this.settings[key]));
    const input = h('input', { type: 'range' });
    input.min = String(min); input.max = String(max); input.step = String(step); input.value = String(this.settings[key]);
    input.setAttribute('aria-label', label);
    input.oninput = () => { out.textContent = format(Number(input.value)); this.actions.change({ [key]: Number(input.value) }); };
    this.sync.push(() => { input.value = String(this.settings[key]); out.textContent = format(this.settings[key]); });
    return h('div', { class: 'row' }, h('span', {}, label), out, input, ...(hint ? [h('small', {}, hint)] : []));
  }

  private toggle(label: string, key: 'reduceFlashing' | 'crowdMuted' | 'autoCamera' | 'headMotion' | 'hud', hint?: string): HTMLElement {
    const input = h('input', { type: 'checkbox', checked: this.settings[key] });
    input.setAttribute('aria-label', label);
    input.onchange = () => this.actions.change({ [key]: input.checked });
    this.sync.push(() => { input.checked = this.settings[key]; });
    return h('label', { class: 'row' }, h('span', {}, label), input, ...(hint ? [h('small', {}, hint)] : []));
  }

  private select<K extends 'quality' | 'camera' | 'audioSource'>(label: string, key: K, options: Array<[Settings[K], string]>, hint?: string): HTMLElement {
    const s = h('select', {}, ...options.map(([value, text]) => h('option', { value, textContent: text })));
    s.value = this.settings[key];
    s.setAttribute('aria-label', label);
    s.onchange = () => this.actions.change({ [key]: s.value } as Partial<Settings>);
    this.sync.push(() => { s.value = this.settings[key]; });
    return h('div', { class: 'row' }, h('span', {}, label), s, ...(hint ? [h('small', {}, hint)] : []));
  }

  /** one tile per gradient, and two color fields for the DJ's own */
  private colors(): HTMLElement[] {
    const css = (from: string, to: string) => `linear-gradient(90deg, ${from}, ${to})`;
    const tile = (id: string, label: string, colors: () => string, cls = '') => {
      const input = h('input', { type: 'radio', name: 'colors', value: id, onchange: () => this.actions.change({ colors: id }) }), bar = h('i');
      this.sync.push(() => { input.checked = this.settings.colors === id; bar.style.background = colors(); });
      return h('label', { class: cls }, input, bar, h('span', {}, label));
    };
    const field = (label: string, key: 'ownFrom' | 'ownTo') => {
      const input = h('input', { type: 'color' });
      input.setAttribute('aria-label', `${label} color`);
      input.oninput = () => this.actions.change({ [key]: input.value, colors: 'own' });
      this.sync.push(() => { input.value = this.settings[key]; });
      return h('label', {}, h('span', {}, label), input);
    };
    const own = h('div', { class: 'row own' }, field('From', 'ownFrom'), field('To', 'ownTo'));
    this.sync.push(() => { own.hidden = this.settings.colors !== 'own'; });
    return [h('fieldset', { class: 'colors' }, h('legend', {}, 'Colors'),
      tile('music', 'With the music, new on every drop', () => 'linear-gradient(90deg, #7a2bff, #00b7ff 22%, #16e05a 40%, #ffc400 58%, #ff2a1a 76%, #ff1f9b)', 'wide'),
      ...GRADIENTS.map((g) => tile(g.id, g.name, () => css(g.from, g.to))),
      tile('own', 'Your own', () => css(this.settings.ownFrom, this.settings.ownTo), 'wide')), own];
  }

  private buildDrawer(): HTMLElement {
    const percent = (v: number) => `${Math.round(v * 100)} %`;
    const views: Array<[CameraPresetName, string]> = [['pov', '1  Behind the decks'], ['crowd', '2  In the crowd'], ['drone', '3  Above the floor'], ['side', '4  Side of the stage'], ['balcony', '5  Balcony']];
    const keys = h('div', { class: 'keys' });
    for (const [k, text] of KEYS) keys.append(h('kbd', {}, k), h('span', {}, text));
    this.lineSelect.setAttribute('aria-label', 'Line input');
    const showLine = () => { this.lineRow.hidden = this.settings.audioSource !== 'linein'; };
    this.sync.push(showLine);
    showLine();
    return h('aside', { class: 'drawer' },
      h('header', {}, h('h2', {}, 'Settings'), h('button', { class: 'btn', type: 'button', onclick: () => this.toggleSettings(false) }, 'Close')),
      h('h3', {}, 'Lights'),
      ...this.colors(),
      this.toggle('Reduced flashing', 'reduceFlashing', 'No fast strobes, softer hits.'),
      this.slider('Strobe brightness', 'strobeIntensity', 0, 1, 0.05, percent),
      h('h3', {}, 'View'),
      this.select('Camera', 'camera', views),
      this.toggle('Automatic camera cuts', 'autoCamera'),
      this.toggle('Head movement', 'headMotion', 'Turn off if the nodding makes you dizzy.'),
      this.slider('Field of view', 'fov', 50, 85, 1, (v) => `${v}°`),
      this.toggle('Show beat and mood', 'hud'),
      h('h3', {}, 'Sound'),
      this.toggle('Mute the crowd', 'crowdMuted'),
      this.slider('Crowd volume', 'crowdVolume', 0, 1, 0.01, percent),
      this.slider('Demo music volume', 'demoVolume', 0, 1, 0.01, percent),
      // only the input helper can choose what it hears
      ...(!listensItself ? [this.select('Listen to', 'audioSource', [['rekordbox', 'rekordbox'], ['linein', 'A line input'], ['off', 'Nothing, use track data']]), this.lineRow] : []),
      this.slider('Light timing', 'syncOffset', -150, 200, 5, (v) => `${v > 0 ? '+' : ''}${v} ms`, 'Move right if the lights hit late, left if they hit early.'),
      h('h3', {}, 'Picture'),
      this.select('Quality', 'quality', [['auto', 'Automatic'], ['ultra', 'Ultra'], ['high', 'High'], ['medium', 'Medium'], ['low', 'Low']], 'Automatic: as much as this computer can draw smoothly.'),
      this.slider('People in the room', 'crowdCount', 0, 2400, 100, (v) => (v === 0 ? 'Automatic' : String(v)), 'Changes when you close the settings.'),
      h('h3', {}, 'Keys'), keys,
      h('div', { class: 'actions' }, h('button', { class: 'btn', type: 'button', onclick: () => { this.toggleSettings(false); this.actions.leave(); } }, 'Back to the entrance')));
  }

  get settingsOpen(): boolean { return this.drawer.classList.contains('open'); }
  toggleSettings(open = !this.settingsOpen): void {
    this.drawer.classList.toggle('open', open);
    if (open) { this.refresh(); this.drawer.querySelector<HTMLButtonElement>('button')?.focus(); }
    else (document.activeElement as HTMLElement | null)?.blur();
  }
  /** settings were changed from elsewhere (keyboard) */
  refresh(): void { for (const f of this.sync) f(); }

  // ───────────── state ─────────────

  progress(fraction: number, label: string): void {
    this.loadingText.textContent = label;
    this.loading.style.setProperty('--p', String(fraction));
    if (fraction >= 1) { this.loading.classList.add('gone'); this.ready = true; }
  }

  show(inShow: boolean): void {
    this.inShow = inShow;
    this.door.classList.toggle('gone', inShow);
    this.door.inert = inShow;
  }

  /** a short line in big type */
  call(text: string, seconds = 2.2): void {
    this.callBox.textContent = text;
    this.callBox.classList.add('on');
    this.callUntil = performance.now() + seconds * 1000;
  }

  /** a problem the user should fix, or '' */
  setNotice(text: string): void {
    if (text === this.noticeText) return;
    this.noticeText = text;
    this.notice.textContent = text;
    this.notice.hidden = text === '';
  }

  onEvent(e: ShowEvent, show: ShowState): void {
    if (!this.settings.hud) return;
    if (e.type === 'transitionEnd') this.call(e.strength > 0.85 ? 'Clean mix' : e.strength > 0.5 ? 'They made it across' : 'That was bumpy');
    else if (e.type === 'clash') this.call('The decks are fighting');
    else if (e.type === 'fakeout') this.call('You fooled them');
    else if (e.type === 'cut') this.call('Sharp cut', 1.4);
    else if (e.type === 'drop' && show.hype > 0.85 && e.strength > 0.6) this.call('The room is yours');
  }

  setInputs(inputs: Inputs): void {
    const { bridge, status } = inputs;
    const set = (c: Check, state: 'ok' | 'warn' | 'off', text: string) => { if (c.text.textContent !== text) c.text.textContent = text; if (c.root.dataset.state !== state) c.root.dataset.state = state; };
    const rb = status?.rekordbox, audio = status?.audio, midi = status?.midi;
    const { rekordbox, sound, controller } = this.checks;
    this.allow.hidden = !(rb?.running && rb.allowed === false);
    if (inputs.own) {
      this.setOwnInputs(inputs.own, status, set);
    } else if (!bridge || !status) {
      set(rekordbox, 'off', bridge ? 'Checking …' : 'The input helper is starting.');
      set(sound, 'off', 'Waiting for the input helper.');
      set(controller, 'off', 'Waiting for the input helper.');
    } else {
      const advice = rekordboxAdvice(rb!, 'off'); // the sound has its own lamp
      if (!rb!.running) set(rekordbox, 'warn', 'Not running. Start rekordbox, or play the demo set.');
      else if (advice) set(rekordbox, 'warn', advice);
      else set(rekordbox, 'ok', 'Connected. Decks, mixer and track analysis are live.');
      if (audio!.state === 'ok') set(sound, 'ok', audio!.source === 'linein' ? 'Hearing your line input.' : 'Hearing your mix.');
      else if (rb!.running && rb!.pcMasterOut === false) set(sound, 'warn', 'Turn on PC MASTER OUT in rekordbox.');
      else if (audio!.state === 'error') set(sound, 'warn', audio!.error ?? 'The sound cannot be captured.');
      else set(sound, 'off', 'Quiet. Play a track and the lamp lights up.');
      if (midi!.open) set(controller, 'ok', 'Connected directly. It plays the demo decks.');
      else if (rb!.running && midi!.present) set(controller, 'ok', 'Connected through rekordbox.');
      else set(controller, midi!.present ? 'warn' : 'off', midi!.present ? 'Found, but another program is using it.' : 'Not found. Check the USB cable.');
      const lines = audio!.lineInputs;
      const signature = lines.map((l) => l.id).join('|');
      if (this.lineSelect.dataset.signature !== signature) {
        this.lineSelect.dataset.signature = signature;
        this.lineSelect.replaceChildren(h('option', { value: '', textContent: 'Choose …' }), ...lines.map((l) => h('option', { value: l.id, textContent: l.name })));
        this.lineSelect.value = this.settings.lineInput;
      }
    }
    sound.root.style.setProperty('--level', inputs.level.toFixed(2));
    this.live.disabled = !this.ready;
    this.demo.disabled = !this.ready;
    const live = inputs.own ? desktop !== undefined : rb?.running ?? false;
    this.live.classList.toggle('go', live);
    this.demo.classList.toggle('go', !live);
  }

  /** Mac and browser: the page listens by itself. A Mac with a helper also sees the decks, otherwise the music is all there is */
  private setOwnInputs({ sound, peak, midi }: NonNullable<Inputs['own']>, status: StatusMsg | null, set: (c: Check, state: 'ok' | 'warn' | 'off', text: string) => void): void {
    const c = this.checks, listens = SystemSound.possible, rb = status?.rekordbox;
    this.live.hidden = !listens;
    if (!hasHelper) set(c.rekordbox, 'off', desktop ? 'Play your set as usual. On this system the crowd follows the sound alone.' : listens ? 'The desktop app follows your decks. Here the crowd follows the sound alone.' : 'Needs the desktop app. Here you can play the demo set.');
    else if (!rb) set(c.rekordbox, 'off', 'The input helper is starting.');
    else if (!rb.running) set(c.rekordbox, 'off', 'Not running. With another DJ program the crowd follows the sound alone.');
    else {
      const advice = rekordboxAdvice(rb, 'off');
      set(c.rekordbox, advice ? 'warn' : 'ok', advice || 'Connected. Decks, mixer and track analysis are live.');
    }
    if (sound === 'ok') set(c.sound, peak > 0.002 ? 'ok' : 'off', peak > 0.002 ? 'Hearing your computer.' : 'Quiet. Play a track and the lamp lights up.');
    else if (sound === 'denied') set(c.sound, 'warn', soundAdvice(desktop?.platform));
    else if (sound === 'asking') set(c.sound, 'off', 'Waiting for your permission.');
    else set(c.sound, 'off', listens ? 'Droproom starts to listen when you open the doors.' : 'Only the demo set can be heard here.');
    const words: Record<MidiState, ['ok' | 'warn' | 'off', string]> = {
      open: ['ok', desktop ? 'Connected.' : 'Connected directly. It plays the demo decks.'], missing: ['off', 'Not found. Check the USB cable.'], busy: ['warn', 'Found, but another program is using it.'],
      denied: ['warn', 'Not allowed. Permit MIDI devices for this page to use it.'], unsupported: ['off', 'This browser cannot talk to controllers. Chrome and Edge can.'],
      asking: ['off', 'Waiting for your permission.'], off: ['off', 'Plays the demo decks. Your browser asks for permission first.'],
    };
    set(c.controller, ...words[midi]);
  }

  /** once per frame */
  update(show: ShowState): void {
    const now = performance.now();
    const moving = now - this.lastPointer < 3000;
    this.hud.classList.toggle('on', this.inShow && this.settings.hud);
    this.tools.classList.toggle('on', this.inShow && moving && !this.settingsOpen);
    this.tools.style.pointerEvents = this.inShow && moving ? 'auto' : 'none';
    document.documentElement.style.cursor = this.inShow && !moving && !this.settingsOpen ? 'none' : '';
    if (now > this.callUntil) this.callBox.classList.remove('on');
    if (!this.inShow || !this.settings.hud) return;

    // in a loop the beats go on, but the phrase and the countdown stand still
    const tick = show.section === 'silence' ? -1 : Math.floor(show.phraseBeat % 32), beats = Math.ceil(show.dropIn);
    const line = show.section === 'drop' ? SECTION_NAMES.drop : show.dropWaits ? 'The drop waits' : beats <= 32 && beats > 0 ? `Drop in ${beats}` : SECTION_NAMES[show.section];
    if (Math.floor(show.beat) === this.lastBeat && line === this.lastLine) return;
    this.lastBeat = Math.floor(show.beat);
    this.lastLine = line;
    const drop = show.dropIn <= 32 - tick + 0.5 && show.dropIn > 0 ? Math.round(tick + show.dropIn) : -1;
    for (let i = 0; i < 32; i++) this.ticks[i].className = i === tick ? 'here' : i === drop ? 'drop' : i < tick ? 'past' : '';
    this.sectionName.textContent = line;
    this.tempo.textContent = show.bpm > 0 && show.section !== 'silence' ? `${show.bpm.toFixed(1)} BPM` : '';
    (this.energy.firstChild as HTMLElement).style.setProperty('--v', show.energy.toFixed(3));
    this.mood.textContent = show.confusion > 0.5 ? 'The crowd is confused' : show.section === 'silence' ? 'The crowd is waiting' : show.hype > 0.8 ? 'The crowd is wild' : show.hype > 0.55 ? 'The crowd is loving it' : show.hype > 0.3 ? 'The crowd is warming up' : 'The crowd is cold';
  }
}
