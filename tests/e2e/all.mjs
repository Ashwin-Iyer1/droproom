#!/usr/bin/env node
/** All tests that need a browser, four at a time. Prints what failed.   npm run test:app [-- --at-once 2] */
import { spawn } from 'node:child_process';
import { join } from 'node:path';

// the longest first, so that nobody has to wait for it at the end
const parts = [['standalone', 'mac'], ['bridge', 'flx4'], ['bridge', 'rekordbox'], ['standalone', 'permission'], ['app', 'show'], ['app', 'settings'], ['standalone', 'helper'], ['standalone', 'browser']];
const atOnce = process.argv.includes('--at-once') ? Number(process.argv[process.argv.indexOf('--at-once') + 1]) : 4;
let failed = 0;
const run = ([file, part]) => new Promise((done) => {
  const started = Date.now(), child = spawn(process.execPath, [join(import.meta.dirname, `${file}.mjs`), '--part', part], { stdio: ['ignore', 'pipe', 'pipe'] });
  let text = '';
  child.stdout.on('data', (d) => { text += d; });
  child.stderr.on('data', (d) => { text += d; });
  child.on('exit', (code) => {
    if (code !== 0) failed++;
    const checks = text.split('\n').filter((l) => l.startsWith('ok ')).length;
    console.log(`${code === 0 ? 'ok  ' : 'FAIL'} ${file} ${part}: ${checks} checks, ${Math.round((Date.now() - started) / 1000)} s${code === 0 ? '' : `\n${text.split('\n').filter((l) => l && !l.startsWith('ok ')).slice(0, 25).join('\n')}`}`);
    done();
  });
});
const waiting = [...parts];
await Promise.all(Array.from({ length: atOnce }, async () => { while (waiting.length) await run(waiting.shift()); }));
console.log(failed ? `${failed} failed` : 'all passed');
process.exit(failed ? 1 : 0);
