#!/usr/bin/env node
/**
 * What does this Mac let us see of rekordbox and the FLX4? Writes a report into mac-report/ and prints a summary.
 *   npm run mac:check                 rekordbox in PERFORMANCE mode with the Mixer panel shown, the FLX4 connected, a track playing
 * It only reads the windows of rekordbox. The report holds the names of the loaded tracks: it stays on this Mac (mac-report/ is ignored by git).
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';

if (process.platform !== 'darwin') { console.log('This check is made for a Mac.'); process.exit(1); }
const probe = join(mkdtempSync(join(tmpdir(), 'droproom-')), 'probe');
const built = spawnSync('swiftc', ['-O', join(import.meta.dirname, 'probe.swift'), '-o', probe], { encoding: 'utf8' });
if (built.status !== 0) { console.error(built.error ? 'Swift is missing. Install Apple\'s command line tools with: xcode-select --install' : built.stderr); process.exit(1); }
const folder = resolve('mac-report');
mkdirSync(folder, { recursive: true });
const run = (name, args) => {
  const { stdout, stderr, status } = spawnSync(probe, args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  writeFileSync(join(folder, `${name}.txt`), stdout + stderr);
  return { lines: stdout.split('\n'), problem: stderr.trim(), status };
};

/** what the Windows helper reads, by how the help text begins (docs/reference/flx4-and-rekordbox.md) */
const NEEDED = ['EQ/ISO (High) knob:', 'EQ/ISO (Mid) knob:', 'EQ/ISO (Low) knob:', 'Channel Fader:', 'CROSSFADER:', 'COLOR Knob (Channel):', 'FX Level/Depth knob:', 'Deck BPM display:', 'Beat Sync:', 'PC MASTER OUT:', 'Show/Hide Mixer panel', 'Change EXPORT/PERFORMANCE'];
/** these need the FX panel of rekordbox */
const IN_FX_PANEL = ['COLOR Knob (Channel):', 'FX Level/Depth knob:'];

console.log('Reading the rekordbox window. Please play a track and move faders and knobs for 15 seconds …');
const window = run('window', ['window', '--watch', '15']);
if (window.problem) console.log(`  ${window.problem}`);
else {
  const rows = window.lines.map((l) => l.split('\t')).filter((r) => r.length === 13 && r[0] !== 'depth');
  const byHelp = (text) => rows.filter((r) => r[5].toLowerCase().startsWith(text.toLowerCase()));
  const fxHidden = byHelp('Show/Hide FX panel').some((r) => r[6] === 'Off');
  for (const text of NEEDED) {
    const found = byHelp(text);
    const more = found.length ? ` ${found.length}x ${found[0][1]}, ${found.map((r) => r[6] || '(no value)').join(' and ')} (${found[0][7] || 'no type'})` : fxHidden && IN_FX_PANEL.includes(text) ? ' (the FX panel is hidden: show it in rekordbox and try again)' : '';
    console.log(`  ${found.length ? 'found  ' : 'MISSING'} ${text}${more}`);
  }
  for (const l of window.lines.filter((l) => l.startsWith('# '))) console.log(`  ${l.slice(2)}`);
}
console.log('Listening to the FLX4. Hands off for 3 seconds, then move a few things …');
const midi = run('midi', ['midi', '--listen', '10']);
for (const l of midi.problem ? [midi.problem] : midi.lines.filter((l) => l.startsWith('# '))) console.log(`  ${l.replace(/^# /, '')}`);
console.log('Looking for the analysis files …');
for (const l of run('files', ['files']).lines.filter(Boolean)) console.log(`  ${l}`);
console.log(`The whole report: ${folder}`);
