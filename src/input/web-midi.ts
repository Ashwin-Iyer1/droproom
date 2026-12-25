/**
 * WEB MIDI: the DDJ-FLX4 without the input helper, for the Mac and for browsers. macOS lets several programs listen to one controller.
 * The Windows desktop app never comes here: there a MIDI port belongs to one program at a time, and the helper knows when it is free.
 */
export type MidiState = 'off' | 'asking' | 'open' | 'missing' | 'busy' | 'denied' | 'unsupported';

/** asks the FLX4 where all its knobs and faders stand. It keeps reporting as long as the question is repeated (docs/reference) */
const REPORT_POSITIONS = [0xf0, 0x00, 0x40, 0x05, 0x00, 0x00, 0x04, 0x05, 0x00, 0x50, 0x02, 0xf7];
const REPORT_INTERVAL = 200;
const FLX4 = /FLX4/i;

export class WebMidi {
  state: MidiState = 'off';
  /** ask for all positions again and again. Only while the FLX4 plays the demo decks: beside rekordbox nothing is ever sent to it */
  asks = false;
  private access: MIDIAccess | null = null;
  private input: MIDIInput | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly onMessage: (data: readonly number[]) => void) {}

  /** in a browser this shows a question, so call it after a click */
  async start(): Promise<void> {
    if (this.access || this.state === 'asking') return;
    if (typeof navigator.requestMIDIAccess !== 'function') { this.state = 'unsupported'; return; }
    this.state = 'asking';
    let access: MIDIAccess;
    try {
      // without system messages the controller works too, only the positions of untouched knobs stay unknown
      access = await navigator.requestMIDIAccess({ sysex: true }).catch(() => navigator.requestMIDIAccess({ sysex: false }));
    } catch { this.state = 'denied'; return; }
    if ((this.state as MidiState) === 'off') return; // stopped while the question was open
    this.access = access;
    access.onstatechange = () => void this.connect();
    this.timer = setInterval(() => this.ask(), REPORT_INTERVAL);
    await this.connect();
  }

  /** plugged in, unplugged, or taken by another program */
  private async connect(): Promise<void> {
    if (!this.access) return;
    const input = [...this.access.inputs.values()].find((p) => p.state === 'connected' && FLX4.test(p.name ?? '')) ?? null;
    if (input && input === this.input) return;
    if (this.input) this.input.onmidimessage = null;
    this.input = input;
    if (!input) { this.state = 'missing'; return; }
    try { await input.open(); } catch { if (this.input === input) { this.input = null; this.state = 'busy'; } return; }
    if (this.input !== input) return; // unplugged in the meantime
    input.onmidimessage = (e) => { if (e.data) this.onMessage([...e.data]); };
    this.state = 'open';
    this.ask();
  }

  private ask(): void {
    if (!this.asks || this.state !== 'open' || !this.access?.sysexEnabled) return;
    const output = [...this.access.outputs.values()].find((p) => p.state === 'connected' && FLX4.test(p.name ?? ''));
    try { output?.send(REPORT_POSITIONS); } catch { /* unplugged this very moment: the next change of state sorts it out */ }
  }

  /** gives the controller back, so that another program can have it */
  stop(): void {
    if (this.timer) clearInterval(this.timer);
    if (this.access) {
      this.access.onstatechange = null;
      for (const port of [...this.access.inputs.values(), ...this.access.outputs.values()]) if (FLX4.test(port.name ?? '')) void port.close();
    }
    if (this.input) this.input.onmidimessage = null;
    this.timer = this.access = this.input = null;
    this.state = 'off';
  }
}
