#!/usr/bin/env node
/**
 * The real desktop app with the real input helper: connects, shows rekordbox on the booth laptop, and recovers when the helper freezes.
 *   npm run build && node tests/e2e/desktop.mjs [--exe release/Droproom/Droproom.exe] [--shots tests/shots/desktop]
 * The window opens behind the others and does not take the focus. Works with and without rekordbox. Exit code 1 when a check fails.
 */
import { _electron } from 'playwright-core';
import electronPath from 'electron';
import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

const args = {};
for (let i = 2; i < process.argv.length; i += 2) args[process.argv[i].replace(/^--/, '')] = process.argv[i + 1];
const shots = args.shots ? resolve(args.shots) : null;
if (shots) mkdirSync(dirname(shots), { recursive: true });
let failed = 0;
const check = (name, ok, extra = '') => { if (!ok) failed++; console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${extra !== '' ? `  (${extra})` : ''}`); };
const powershell = (text) => execFileSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', text], { encoding: 'utf8' }).trim();
/** the helper that belongs to this app, never another one */
const helperOf = (parent) => Number(powershell(`(Get-CimInstance Win32_Process -Filter "ParentProcessId=${parent} AND Name='DroproomBridge.exe'").ProcessId`) || 0);

const app = await _electron.launch({ executablePath: args.exe ? resolve(args.exe) : electronPath, args: args.exe ? [] : [resolve(import.meta.dirname, '../..')], env: { ...process.env, DROPROOM_TEST: 'live=1&place=1' } });
const main = await app.evaluate(() => process.pid);
// where rekordbox is, as the helper tells the shell
await app.evaluate(({ ipcMain }) => { ipcMain.on('rekordbox-window-at', (_e, rect) => { globalThis.__rekordbox = rect; }); });
const log = [];
app.process().stderr.on('data', (d) => log.push(String(d)));
try {
  const page = await app.firstWindow();
  const errors = [];
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text().slice(0, 300)); });
  page.on('pageerror', (e) => errors.push(String(e.stack ?? e).slice(0, 500)));
  await page.waitForFunction(() => document.querySelector('.loading')?.classList.contains('gone'), null, { timeout: 40000 });
  const text = () => page.evaluate(() => [...document.querySelectorAll('.check p')].map((p) => p.textContent).join(' | '));
  const connected = () => page.waitForFunction(() => !/Waiting for the input helper|helper is starting|Checking/.test([...document.querySelectorAll('.check p')].map((p) => p.textContent).join()), null, { timeout: 15000 }).then(() => true, () => false);
  check('the app talks to its helper', await connected(), await text());
  const first = helperOf(main);
  check('one helper runs', first > 0);
  if (first === 0) throw new Error('without its helper there is nothing more to test');

  const rekordbox = !/Not running/.test(await text());
  if (rekordbox) {
    const video = await page.waitForFunction(() => { const v = window.__droproom.stage.ctx.media.laptop; return v && v.videoWidth > 0 ? `${v.videoWidth}x${v.videoHeight}` : null; }, null, { timeout: 15000 }).then((h) => h.jsonValue(), () => null);
    // a captured window can also be empty: look for real picture content
    const content = await page.evaluate(async () => {
      const c = new OffscreenCanvas(64, 36).getContext('2d', { willReadFrequently: true }), seen = [];
      for (let i = 0; i < 12; i++) {
        const v = window.__droproom.stage.ctx.media.laptop;
        if (v) { c.drawImage(v, 0, 0, 64, 36); const d = c.getImageData(0, 0, 64, 36).data; let n = 0; for (let k = 0; k < d.length; k += 4) if (d[k] + d[k + 1] + d[k + 2] > 60) n++; seen.push(Math.round((n / (d.length / 4)) * 100)); }
        await new Promise((r) => setTimeout(r, 250));
      }
      return seen;
    });
    check('the laptop in the booth shows the rekordbox window', video !== null && content.at(-1) > 3, `${video}, bright share over 3 s: ${content.join(' ')} %`);
    check('the decks are followed', await page.evaluate(() => window.__droproom.brain.decksKnown && window.__droproom.brain.decks.every((d) => d.faderKnown)));
    // no new frame may be needed: the picture must be there while nothing moves in rekordbox
    const shown = await page.evaluate(async () => {
      const canvas = document.querySelector('#stage'), c = new OffscreenCanvas(48, 30).getContext('2d', { willReadFrequently: true }), { stage } = window.__droproom;
      return new Promise((done) => { const render = stage.pipeline.render; stage.pipeline.render = function (...a) {
        render.apply(this, a); stage.pipeline.render = render;
        c.drawImage(canvas, canvas.width * 0.19, canvas.height * 0.72, canvas.width * 0.1, canvas.height * 0.08, 0, 0, 48, 30);
        const d = c.getImageData(0, 0, 48, 30).data; let sum = 0; for (let k = 0; k < d.length; k += 4) sum += (d[k] + d[k + 1] + d[k + 2]) / 3; done(Math.round(sum / (d.length / 4)));
      }; });
    });
    check('the picture is on the laptop in the room', shown > 25, `brightness ${shown}`);

    // the first start leaves the monitor of rekordbox alone
    const place = await app.evaluate(({ screen, BrowserWindow }) => {
      const rect = globalThis.__rekordbox, w = BrowserWindow.getAllWindows()[0].getBounds(), mine = screen.getDisplayMatching(w), area = mine.workArea;
      return { rect, monitors: screen.getAllDisplays().length, busy: screen.getDisplayMatching(screen.screenToDipRect(null, rect)).id, mine: mine.id, window: w, area };
    });
    const { window: w, area } = place;
    check('it opens on the monitor that rekordbox does not use', place.monitors < 2 || place.busy !== place.mine);
    check('and fits on it', w.x > area.x - 10 && w.y > area.y - 10 && w.x + w.width < area.x + area.width + 10 && w.y + w.height < area.y + area.height + 10, `${w.width}x${w.height} on ${area.width}x${area.height}`);
    // of the screen only four thin lines along the edge of the rekordbox window are read
    const { x, y, width, height } = place.rect, left = Math.max(0, x), top = Math.max(0, y), right = x + width + Math.min(0, x), bottom = y + height + Math.min(0, y);
    const yellow = place.rect.minimized ? 0 : Number(powershell(`Add-Type -AssemblyName System.Drawing; Add-Type -TypeDefinition 'using System.Runtime.InteropServices; public static class W { [DllImport("user32.dll")] public static extern bool SetProcessDPIAware(); }'; [void][W]::SetProcessDPIAware(); $yellow = 0; $all = 0
      foreach ($s in @(@(${left}, ${top}, ${right - left}, 4), @(${left}, ${bottom - 4}, ${right - left}, 4), @(${left}, ${top}, 4, ${bottom - top}), @(${right - 4}, ${top}, 4, ${bottom - top}))) {
        $b = New-Object Drawing.Bitmap $s[2], $s[3]; $g = [Drawing.Graphics]::FromImage($b); $g.CopyFromScreen($s[0], $s[1], 0, 0, $b.Size)
        for ($i = 0; $i -lt [Math]::Max($s[2], $s[3]); $i += 6) { for ($k = 0; $k -lt 4; $k++) { $c = if ($s[2] -gt $s[3]) { $b.GetPixel($i, $k) } else { $b.GetPixel($k, $i) }; $all++; if ($c.R -gt 170 -and $c.G -gt 120 -and $c.B -lt 90) { $yellow++ } } }
        $g.Dispose(); $b.Dispose() }
      [Math]::Round(100 * $yellow / $all, 1)`));
    check('no yellow frame around rekordbox while its picture is taken', yellow < 5, `${yellow} % of the edge`);
  } else console.log('note rekordbox is not running: its window and decks were not checked');
  if (shots) await page.screenshot({ path: `${shots}.png` });

  // freeze the helper like a program that hangs
  powershell(`Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public static class Nt { [DllImport("ntdll.dll")] public static extern int NtSuspendProcess(IntPtr h); }'; [void][Nt]::NtSuspendProcess((Get-Process -Id ${first}).Handle)`);
  const frozen = Date.now();
  await page.waitForFunction(() => window.__droproom.brain.decksKnown === false, null, { timeout: 20000 }).catch(() => {});
  let second = 0;
  while (Date.now() - frozen < 25000) { second = helperOf(main); if (second > 0 && second !== first) break; }
  check('a frozen helper is replaced', second > 0 && second !== first, `after ${((Date.now() - frozen) / 1000).toFixed(1)} s`);
  await page.waitForTimeout(1500);
  check('and the app is connected again', await connected(), await text());
  check('no errors on the page', errors.length === 0, errors.slice(0, 3).join(' | '));
} catch (error) { failed++; console.log(`FAIL ${error.stack ?? error}`); }
finally {
  await app.close();
  await new Promise((r) => setTimeout(r, 1500));
  check('the helper ends with the app', helperOf(main) === 0);
}
for (const l of log.join('').split('\n').filter((l) => /\[bridge\]|error/i.test(l)).slice(0, 8)) console.log(`     ${l.trim().slice(0, 200)}`);
console.log(failed ? `${failed} failed` : 'all passed');
process.exit(failed ? 1 : 0);
