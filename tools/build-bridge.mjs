/** Builds the input helper into dist-bridge/. Windows only: on a Mac the app works without it (docs/MAC.md) */
import { spawnSync } from 'node:child_process';

if (process.platform !== 'win32') {
  console.log('input helper: nothing to build on this system. The app listens by itself, see docs/MAC.md');
  process.exit(0);
}
const { status, error } = spawnSync('dotnet', ['publish', 'bridge/DroproomBridge', '-c', 'Release', '-o', 'dist-bridge', '--nologo'], { stdio: 'inherit' });
if (error) console.error('The .NET SDK is missing. Install it from https://dotnet.microsoft.com/download');
process.exit(status ?? 1);
