/** Bundles the desktop shell into dist-electron/ */
import { build } from 'esbuild';

const shared = { bundle: true, platform: 'node', target: 'node24', external: ['electron'], logLevel: 'info' };
await build({ ...shared, entryPoints: ['electron/main.ts'], outfile: 'dist-electron/main.js', format: 'esm' });
await build({ ...shared, entryPoints: ['electron/preload.ts'], outfile: 'dist-electron/preload.cjs', format: 'cjs' });
