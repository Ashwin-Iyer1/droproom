#!/usr/bin/env node
/**
 * The pictures for the store page and the README, taken in the real app while it plays the demo set. About a minute.
 *   node tools/store-pictures.mjs                        all of them, into docs/pictures
 *   node tools/store-pictures.mjs --only crowd,cover     some of them
 *   node tools/store-pictures.mjs --out tests/shots/new --title "NEW NAME" --line "You play. 1,200 people react."
 */
import { openBrowser } from './browser.mjs';
import { createServer } from 'vite';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';

const args = {};
for (let i = 2; i < process.argv.length; i += 2) args[process.argv[i].replace(/^--/, '')] = process.argv[i + 1];
const out = resolve(args.out ?? 'docs/pictures');
/** `beat` of the demo track (exactly on the drop the flash washes out all colours), `from` = where the music starts, `key` = the camera */
const PICTURES = [
  { name: 'drop', beat: 160.35 },
  { name: 'lasers', beat: 166.9 },
  { name: 'crowd', beat: 168, key: 'Digit2' },
  { name: 'above', beat: 176, key: 'Digit3' },
  { name: 'breakdown', from: 108, beat: 128 },
  { name: 'orange-to-red', beat: 160.4, colors: ['#ff8a00', '#ff0014'] },
  { name: 'cover', beat: 160.35, title: args.title ?? 'DROPROOM', line: args.line ?? 'You play. 1,200 people react.' },
].filter((p) => !args.only || args.only.split(',').includes(p.name));

const cacheDir = join(tmpdir(), `droproom-vite-${process.pid}`);
const server = await createServer({ root: resolve(import.meta.dirname, '..'), cacheDir, logLevel: 'error', server: { host: '127.0.0.1', port: 5200 + (process.pid % 2000), strictPort: false, hmr: false, watch: null } });
await server.listen();
const browser = await openBrowser('--enable-gpu', '--hide-scrollbars');

async function take({ name, beat, from = 150, key, colors, title, line }) {
  // the cover is 630 x 500, drawn twice as large
  const page = await browser.newPage({ viewport: title ? { width: 1260, height: 1000 } : { width: 1920, height: 1080 } });
  await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/index.html?demo=1&beat=${from}`);
  await page.waitForFunction(() => performance.getEntriesByName('first frame').length > 0, null, { timeout: 90000 });
  if (colors) await page.evaluate(([a, b]) => window.__droproom.brain.setColors({ id: 'picture', name: '', from: a, to: b }), colors);
  if (key) await page.keyboard.press(key);
  if (title) await page.evaluate(([title, line]) => {
    const text = (words, css) => { const e = document.createElement('div'); e.textContent = words; e.style.cssText = `position:absolute;left:0;right:0;text-align:center;font-family:"Archivo Variable",sans-serif;color:#fff;white-space:nowrap;${css}`; return e; };
    const cover = document.createElement('div');
    cover.style.cssText = 'position:fixed;inset:0;z-index:50;pointer-events:none;background:linear-gradient(180deg,transparent 52%,rgba(5,5,7,.78) 80%,rgba(5,5,7,.92))';
    const name = text(title, 'bottom:118px;font-variation-settings:"wdth" 125,"wght" 900;font-size:158px;letter-spacing:-5px;line-height:.9;text-shadow:0 0 40px rgba(255,40,180,.55)');
    cover.append(name, text(line, 'bottom:52px;font-weight:600;font-size:44px;opacity:.92'));
    document.body.append(cover);
    const range = document.createRange(); range.selectNodeContents(name);
    name.style.fontSize = `${Math.min(158, (158 * 1200) / range.getBoundingClientRect().width)}px`;
    for (const c of ['.hud', '.tools']) document.querySelector(c).style.display = 'none';
  }, [title, line]);
  await page.waitForFunction((b) => (window.__droproom.brain.decks[0].gridBeat() ?? -1) >= b, beat, { timeout: 90000, polling: 'raf' });
  if (!title) { await page.screenshot({ path: join(out, `${name}.jpg`), type: 'jpeg', quality: 88 }); await page.close(); return `${name}.jpg`; }
  const large = (await page.screenshot({ type: 'png' })).toString('base64');
  await page.close();
  const paper = await browser.newPage();
  const small = await paper.evaluate(async (data) => {
    const picture = new Image(); picture.src = `data:image/png;base64,${data}`; await picture.decode();
    const c = document.createElement('canvas'); c.width = 630; c.height = 500;
    const pen = c.getContext('2d'); pen.imageSmoothingQuality = 'high'; pen.drawImage(picture, 0, 0, 630, 500);
    return c.toDataURL('image/png').split(',')[1];
  }, large);
  writeFileSync(join(out, `${name}.png`), Buffer.from(small, 'base64'));
  return `${name}.png`;
}

try {
  mkdirSync(out, { recursive: true });
  const waiting = [...PICTURES];
  await Promise.all([1, 2, 3].map(async () => { for (let p = waiting.shift(); p; p = waiting.shift()) console.log(await take(p)); }));
} finally {
  await browser.close();
  await server.close();
  rmSync(cacheDir, { recursive: true, force: true });
}
