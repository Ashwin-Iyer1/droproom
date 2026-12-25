#!/usr/bin/env node
/**
 * Builds the finished app for the system it runs on, with everything it needs. Nobody has to install anything to use it.
 *   Windows: release/Droproom/Droproom.exe        Mac: release/Droproom/Droproom.app
 *
 *   node tools/release.mjs                    build all parts and package them
 *   node tools/release.mjs --zip 1            and pack the folder for a download: release/Droproom-<version>-<system>.zip
 *   node tools/release.mjs --fuses 0          keep Electron's debugging switches. tests/e2e/desktop.mjs needs them to look inside the packaged app
 *   node tools/release.mjs --helper 0         leave out the input helper, for Macs without the .NET SDK
 *   node tools/release.mjs --arch universal   Mac: arm64 (Apple chip), x64 (Intel) or universal (both). Without it: like this Mac
 *   node tools/release.mjs --sign "<certificate>" [--keychain <file>] [--notarize <keychain profile>]     Mac: see docs/MAC.md, "Signing"
 */
import { packager } from '@electron/packager';
import { flipFuses, FuseV1Options, FuseVersion } from '@electron/fuses';
import { spawn, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';

const windows = process.platform === 'win32', mac = process.platform === 'darwin';
if (!windows && !mac) throw new Error('Packages are made for Windows and macOS. Here you can run the app with: npm run build && npm start');
/** macOS remembers permissions and settings under this name: never change it after the first public version */
const BUNDLE_ID = 'club.droproom.app';

const root = resolve(import.meta.dirname, '..');
const args = {};
for (let i = 2; i < process.argv.length; i += 2) args[process.argv[i].replace(/^--/, '')] = process.argv[i + 1];
const arch = windows ? 'x64' : args.arch ?? process.arch;
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const started = Date.now();
const work = join(tmpdir(), `droproom-release-${process.pid}`);
const stage = join(work, 'app'), bridge = join(work, 'bridge');
mkdirSync(stage, { recursive: true });

const run = (label, command, commandArgs, more = {}) => new Promise((done, fail) => {
  const child = spawn(command, commandArgs, { cwd: root, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, ...more });
  let text = '';
  child.stdout.on('data', (d) => { text += d; });
  child.stderr.on('data', (d) => { text += d; });
  child.on('error', fail);
  child.on('exit', (code) => { if (code === 0) { console.log(`${label} ok`); done(); } else fail(new Error(`${label} failed (${code})\n${text.slice(-4000)}`)); });
});

/** The helper that reads rekordbox. An app without it is only half of Droproom, so leaving it out has to be on purpose */
function buildHelper() {
  if (args.helper === '0') { console.log('without the input helper: this app cannot see the decks'); return; }
  return run('input helper', process.execPath, ['tools/build-bridge.mjs', '--out', bridge, '--release', '1', '--arch', arch]);
}

/** without a certificate ("-") the app runs on this Mac, and on others after they have allowed it once */
async function signMac(app) {
  const identity = args.sign ?? '-';
  // --deep only looks where programs usually are inside an app, and the helper is not there
  const helper = join(app, 'Contents', 'Resources', 'bridge', 'DroproomBridge');
  if (identity.startsWith('Developer ID')) {
    const { sign } = await import('@electron/osx-sign');
    await sign({ app, identity });
    if (args.notarize) { const { notarize } = await import('@electron/notarize'); await notarize({ appPath: app, keychainProfile: args.notarize }); console.log('notarized'); }
  } else {
    const keychain = args.keychain ? ['--keychain', resolve(args.keychain)] : [];
    if (existsSync(helper)) await run('signature of the helper', 'codesign', ['--force', ...keychain, '--sign', identity, '--identifier', `${BUNDLE_ID}.helper`, helper]);
    await run('signature', 'codesign', ['--force', '--deep', ...keychain, '--sign', identity, app]);
  }
  await run('signature check', 'codesign', ['--verify', '--deep', '--strict', app]);
}

try {
  await Promise.all([
    run('page', process.execPath, ['node_modules/vite/bin/vite.js', 'build', '--logLevel', 'warn']),
    run('desktop shell', process.execPath, ['tools/build-electron.mjs']),
    buildHelper(),
  ]);

  // only what the app needs goes in: no sources, no tools, no developer page
  for (const folder of ['dist', 'dist-electron', 'build']) cpSync(join(root, folder), join(stage, folder), { recursive: true });
  rmSync(join(stage, 'dist', 'dev.html'), { force: true });
  writeFileSync(join(stage, 'package.json'), JSON.stringify({ name: pkg.name, productName: pkg.productName, version: pkg.version, type: pkg.type, main: pkg.main, description: pkg.description }, null, 2));
  // people who only use the app do not need the parts for developers
  const readme = readFileSync(join(root, 'README.md'), 'utf8'), short = readme.replace(/<!-- GitHub only -->[\s\S]*?<!-- \/GitHub only -->\n*/g, '');
  if (short === readme || /<!--|npm |docs\//.test(short)) throw new Error('README.md has changed: check what goes into the release');
  // the licence ends in .txt here, so that a double click opens it
  const linked = (text) => text.replaceAll('](LICENSE)', '](LICENSE.txt)');
  const texts = { 'README.md': linked(short), 'CREDITS.md': linked(readFileSync(join(root, 'CREDITS.md'), 'utf8')), 'LICENSE.txt': readFileSync(join(root, 'LICENSE'), 'utf8') };

  const [made] = await packager({
    dir: stage, out: join(work, 'out'), name: 'Droproom', executableName: 'Droproom', platform: process.platform, arch, overwrite: true, prune: false, asar: true, quiet: true,
    electronVersion: JSON.parse(readFileSync(join(root, 'node_modules/electron/package.json'), 'utf8')).version,
    icon: join(root, 'build', windows ? 'icon.ico' : 'icon.icns'), extraResource: existsSync(bridge) ? [bridge] : [],
    win32metadata: { ProductName: 'Droproom', FileDescription: 'Droproom', CompanyName: 'Droproom' },
    appBundleId: BUNDLE_ID, appCategoryType: 'public.app-category.music',
    extendInfo: {
      // without this text macOS gives the app silence instead of sound, and says nothing
      NSAudioCaptureUsageDescription: 'Droproom listens to your music so that the crowd can react to it. Nothing is recorded or sent anywhere.',
      // Electron comes with "This app needs access to ..." for these. Droproom never asks for them
      ...Object.fromEntries(['Microphone', 'Camera', 'BluetoothAlways', 'BluetoothPeripheral'].map((what) => [`NS${what}UsageDescription`, 'Droproom does not need this. Please do not allow it.'])),
    },
  });
  // Electron calls its own licence just LICENSE, as if it were the one of this app
  renameSync(join(made, 'LICENSE'), join(made, 'LICENSE.electron.txt'));
  for (const [name, words] of Object.entries(texts)) writeFileSync(join(made, name), words);
  const app = join(made, windows ? 'Droproom.exe' : 'Droproom.app');
  if (args.fuses !== '0') {
    await flipFuses(app, {
      version: FuseVersion.V1, resetAdHocDarwinSignature: mac,
      [FuseV1Options.RunAsNode]: false,
      [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
      [FuseV1Options.EnableNodeCliInspectArguments]: false,
      [FuseV1Options.OnlyLoadAppFromAsar]: true,
    });
  }
  // the signature covers everything, so it comes last
  if (mac) await signMac(app);

  // replace the previous release only when the new one is complete, and never while somebody is using it: Windows cannot rename a folder in use.
  // A Mac can, and the running app would lose its files
  const target = join(root, 'release', 'Droproom'), old = join(root, 'release', `old-${process.pid}`);
  mkdirSync(join(root, 'release'), { recursive: true });
  if (existsSync(target)) {
    try {
      if (mac && spawnSync('ps', ['-axo', 'command='], { encoding: 'utf8' }).stdout.includes(`${target}/`)) throw new Error('somebody is using it');
      renameSync(target, old);
    } catch { throw new Error('release/Droproom is in use. Close Droproom and build again. The old version was not touched'); }
  }
  try { renameSync(made, target); } catch { cpSync(made, target, { recursive: true, verbatimSymlinks: true }); }
  rmSync(old, { recursive: true, force: true });
  console.log(`release/Droproom/Droproom.${windows ? 'exe' : 'app'} is ready (${Math.round((Date.now() - started) / 1000)} s)`);

  if (args.zip) {
    const file = join(root, 'release', `Droproom-${pkg.version}-${windows ? 'windows' : `mac-${arch}`}.zip`);
    rmSync(file, { force: true });
    if (windows) await run('zip', join(process.env.SystemRoot, 'System32', 'tar.exe'), ['-a', '-c', '-f', file, 'Droproom'], { cwd: join(root, 'release') });
    else await run('zip', 'ditto', ['-c', '-k', '--keepParent', target, file]);
    console.log(file);
  }
} finally { rmSync(work, { recursive: true, force: true }); }
