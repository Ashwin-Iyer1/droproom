#!/usr/bin/env node
/** Shows what blocks the main thread while the app starts: slow shader programs, texture uploads.   node tools/startup-profile.mjs */
import { openBrowser } from './browser.mjs';
import { createServer } from 'vite';
import { rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';

const cacheDir = join(tmpdir(), `droproom-vite-${process.pid}`);
const server = await createServer({ root: resolve(import.meta.dirname, '..'), cacheDir, logLevel: 'error', server: { host: '127.0.0.1', port: 5200 + (process.pid % 2000), hmr: false, watch: null } });
await server.listen();
const browser = await openBrowser();
try {
  const page = await browser.newPage({ viewport: { width: 1600, height: 900 } });
  await page.addInitScript(() => {
    const G = WebGL2RenderingContext.prototype, slow = (window.__slow = []);
    const names = new WeakMap(), sources = new WeakMap();
    const shaderSource = G.shaderSource, attachShader = G.attachShader;
    G.shaderSource = function (s, text) { sources.set(s, text); return shaderSource.call(this, s, text); };
    G.attachShader = function (p, s) {
      const t = sources.get(s) ?? '';
      if (/gl_FragColor|pc_fragColor|out vec4|out highp vec4/.test(t)) names.set(p, (t.match(/#define SHADER_NAME (\S*)/)?.[1] ?? '') + ' | ' + t.replace(/\s+/g, ' ').slice(-90));
      return attachShader.call(this, p, s);
    };
    for (const f of ['getProgramParameter', 'getProgramInfoLog', 'useProgram', 'linkProgram', 'compileShader', 'texImage2D', 'texSubImage2D', 'texImage3D', 'texSubImage3D', 'generateMipmap', 'bufferData', 'drawElements', 'drawElementsInstanced', 'drawArrays', 'drawArraysInstanced', 'getUniformLocation', 'getActiveUniform', 'readPixels', 'multiDrawElementsInstancedWEBGL']) {
      const original = G[f];
      if (!original) continue;
      G[f] = function (...a) { const t = performance.now(); const r = original.apply(this, a); const d = performance.now() - t; if (d > 8) slow.push([Math.round(t), Math.round(d), f, a[0] && typeof a[0] === 'object' ? names.get(a[0]) ?? '' : '']); return r; };
    }
  });
  await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/index.html`);
  await page.waitForFunction(() => performance.getEntriesByName('first frame').length > 0, null, { timeout: 60000 });
  console.log(await page.evaluate(() => performance.getEntriesByType('measure').map((m) => `${m.name} ${Math.round(m.duration)}`).join(', ')));
  const slow = await page.evaluate(() => window.__slow);
  const sums = {};
  for (const [, d, f] of slow) sums[f] = (sums[f] ?? 0) + d;
  console.log('blocking calls over 8 ms, summed:', JSON.stringify(sums));
  for (const [t, d, f, name] of slow.sort((a, b) => b[1] - a[1]).slice(0, 22)) console.log(`${String(d).padStart(6)} ms  at ${t}  ${f}  ${String(name).slice(0, 170)}`);
} finally { await browser.close(); await server.close(); rmSync(cacheDir, { recursive: true, force: true }); }
