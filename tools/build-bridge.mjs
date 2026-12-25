/**
 * Builds the input helper, the small program that reads rekordbox (bridge/DroproomBridge, C#), into dist-bridge/.
 *   Windows   DroproomBridge.exe, uses the .NET of this PC
 *   Mac       DroproomBridge, one file of machine code. Needs the Xcode command line tools as well
 * On a Mac the app also works without it, from the sound alone. So a Mac without the .NET SDK is no reason to stop here.
 *
 *   node tools/build-bridge.mjs [--out <folder>] [--release 1] [--arch arm64|x64|universal]
 * --release: for tools/release.mjs. The helper has to work on computers without .NET, and it must not be missing
 */
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const windows = process.platform === 'win32', mac = process.platform === 'darwin';
const root = resolve(import.meta.dirname, '..');
const args = {};
for (let i = 2; i < process.argv.length; i += 2) args[process.argv[i].replace(/^--/, '')] = process.argv[i + 1];
const release = args.release === '1', arch = args.arch ?? process.arch;
const out = resolve(args.out ?? join(root, 'dist-bridge'));

if (!windows && !mac) { console.log('input helper: nothing to build on this system. The app listens by itself, see docs/MAC.md'); process.exit(0); }

/** Microsoft's script for one user (dotnet-install.sh) puts it here, where no terminal looks for it */
const own = join(homedir(), '.dotnet', 'dotnet');
const dotnet = mac && existsSync(own) ? own : 'dotnet';
if (spawnSync(dotnet, ['--version'], { stdio: 'ignore', cwd: root }).status !== 0) {
  console.log('The .NET SDK is missing, so there is no input helper. Install it from https://dotnet.microsoft.com/download');
  if (mac) console.log(release ? 'To package the app without it: npm run release -- --helper 0' : 'The app works without it: it hears your music and the FLX4, but it cannot see your decks (docs/MAC.md)');
  process.exit(windows || release ? 1 : 0);
}

const run = (command, commandArgs) => {
  const { status, error, stdout, stderr } = spawnSync(command, commandArgs, { cwd: root, encoding: 'utf8', windowsHide: true });
  if (status === 0) return;
  console.error(`${command} ${commandArgs[0]} failed (${status})\n${error?.message ?? (stdout + stderr).slice(-4000)}`);
  process.exit(1);
};
const publish = (folder, ...more) => run(dotnet, ['publish', 'bridge/DroproomBridge', '-c', 'Release', '-o', folder, '--nologo', '-p:DebugType=none', ...more]);

if (windows) publish(out, ...(release ? ['-r', 'win-x64', '--self-contained', 'true', '-p:PublishReadyToRun=true'] : []));
else {
  // a Mac with an Apple chip can also build for Intel
  const parts = (arch === 'universal' ? ['arm64', 'x64'] : [arch]).map((a) => ({ a, folder: join(tmpdir(), `droproom-helper-${process.pid}-${a}`) }));
  for (const { a, folder } of parts) publish(folder, '-r', `osx-${a}`, '-p:CopyOutputSymbolsToPublishDirectory=false');
  mkdirSync(out, { recursive: true });
  const [{ folder }] = parts, program = join(out, 'DroproomBridge');
  for (const file of readdirSync(folder)) if (/\.txt$/i.test(file)) copyFileSync(join(folder, file), join(out, file));
  // a running program must not be overwritten, a new file in its place does no harm
  rmSync(program, { force: true });
  if (parts.length > 1) run('lipo', ['-create', ...parts.map((p) => join(p.folder, 'DroproomBridge')), '-output', program]);
  else copyFileSync(join(folder, 'DroproomBridge'), program);
  for (const p of parts) rmSync(p.folder, { recursive: true, force: true });
}
console.log(`input helper: ${join(out, `DroproomBridge${windows ? '.exe' : ''}`)}`);
