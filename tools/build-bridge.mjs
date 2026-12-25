/**
 * Builds the input helper, the small program that reads rekordbox (bridge/DroproomBridge, C#), into dist-bridge/.
 *   Windows   DroproomBridge.exe, uses the .NET of this PC. The one in a release brings its own
 *   Mac       DroproomBridge, one file of machine code. Needs the Xcode command line tools as well
 * On a Mac the app also works without it, from the sound alone. So a Mac without the .NET SDK is no reason to stop here.
 */
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const windows = process.platform === 'win32', mac = process.platform === 'darwin';
const root = resolve(import.meta.dirname, '..');
/** Microsoft's script for one user (dotnet-install.sh) puts it here, where no terminal looks for it */
const own = join(homedir(), '.dotnet', 'dotnet');
const dotnet = mac && existsSync(own) ? own : 'dotnet';
export const hasDotnet = () => spawnSync(dotnet, ['--version'], { stdio: 'ignore', cwd: root }).status === 0;

const run = (command, args) => {
  const { status, error, stdout, stderr } = spawnSync(command, args, { cwd: root, encoding: 'utf8', windowsHide: true });
  if (error) throw error;
  if (status !== 0) throw new Error(`${command} ${args[0]} failed (${status})\n${(stdout + stderr).slice(-4000)}`);
};
const publish = (out, ...more) => run(dotnet, ['publish', 'bridge/DroproomBridge', '-c', 'Release', '-o', out, '--nologo', '-p:DebugType=none', ...more]);

/** @param {string} out folder @param {{ arch?: 'x64' | 'arm64' | 'universal', alone?: boolean }} options `alone`: has to work without .NET on the computer */
export function buildHelper(out, { arch = process.arch, alone = false } = {}) {
  if (windows) { publish(out, ...(alone ? ['-r', 'win-x64', '--self-contained', 'true', '-p:PublishReadyToRun=true'] : [])); return; }
  // a Mac with an Apple chip can also build for Intel
  const parts = (arch === 'universal' ? ['arm64', 'x64'] : [arch]).map((a) => ({ a, folder: join(tmpdir(), `droproom-helper-${process.pid}-${a}`) }));
  try {
    for (const { a, folder } of parts) publish(folder, '-r', `osx-${a}`, '-p:CopyOutputSymbolsToPublishDirectory=false');
    mkdirSync(out, { recursive: true });
    for (const file of readdirSync(parts[0].folder)) if (/\.txt$/i.test(file)) copyFileSync(join(parts[0].folder, file), join(out, file));
    run('lipo', ['-create', ...parts.map((p) => join(p.folder, 'DroproomBridge')), '-output', join(out, 'DroproomBridge')]);
  } finally { for (const p of parts) rmSync(p.folder, { recursive: true, force: true }); }
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (!windows && !mac) console.log('input helper: nothing to build on this system. The app listens by itself, see docs/MAC.md');
  else if (!hasDotnet()) {
    console.log('The .NET SDK is missing, so there is no input helper. Install it from https://dotnet.microsoft.com/download');
    if (windows) process.exit(1);
    console.log('The app works without it: it hears your music and the FLX4, but it cannot see your decks (docs/MAC.md)');
  } else {
    buildHelper(join(root, 'dist-bridge'));
    console.log(`input helper: dist-bridge/DroproomBridge${windows ? '.exe' : ''}`);
  }
}
