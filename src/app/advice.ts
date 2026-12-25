/** What the user has to do so that the show can follow rekordbox. One place, used by the entrance and during the show. */
import type { AudioSourceKind, StatusMsg } from '../core/bridge-protocol';

/** the first thing to do in rekordbox, or '' when everything can be read and heard */
export function rekordboxAdvice(rb: StatusMsg['rekordbox'], source: AudioSourceKind): string {
  if (!rb.running) return 'Start rekordbox.';
  if (rb.allowed === false) return 'Let Droproom see your decks: macOS calls that Accessibility. It only looks, and never clicks anything.';
  const performing = rb.mode === null || rb.mode.toUpperCase() === 'PERFORMANCE';
  if (!performing) return `Switch rekordbox from ${rb.mode} to PERFORMANCE mode.`;
  if (!rb.readable) return rb.problem ?? 'Open the rekordbox window so the crowd can follow your decks.';
  if (rb.mixerVisible === false) return 'Show the Mixer panel in rekordbox so the crowd can follow your faders.';
  if (source === 'rekordbox' && rb.pcMasterOut === false) return 'Turn on PC MASTER OUT in rekordbox so the crowd can hear you.';
  return '';
}

/** without the helper: why is nothing heard? */
export function soundAdvice(platform: string | undefined): string {
  if (platform === 'darwin') return 'Droproom may not hear your music. Allow it in System Settings → Privacy & Security → Screen & System Audio Recording, then open it again.';
  return platform ? 'The sound of this computer cannot be captured.' : 'To let the crowd hear your music, share a tab or your screen together with its sound.';
}

/** Problems that pass by themselves are not worth a message: a text counts only when it has been true for a while */
export class Lasting {
  private text = '';
  private since = 0;
  constructor(private readonly seconds: number) {}
  read(text: string, now: number): string {
    if (text !== this.text) { this.text = text; this.since = now; }
    return now - this.since >= this.seconds ? text : '';
  }
}
