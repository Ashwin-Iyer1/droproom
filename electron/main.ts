/**
 * Desktop shell: one window, the input helper (DroproomBridge) as a child process, and the picture of the rekordbox window.
 * On Windows the helper does everything. On a Mac it only looks at the decks: the page hears the computer and the FLX4 by itself.
 */
import { app, BrowserWindow, desktopCapturer, ipcMain, Menu, net, powerSaveBlocker, protocol, screen, session, shell, systemPreferences, type DesktopCapturerSource, type Rectangle } from 'electron';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, normalize, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

// use the fast graphics card on PCs with two, and never slow down because another window (rekordbox) is in front
app.commandLine.appendSwitch('force_high_performance_gpu');
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
// a Mac: listen to every output. Chromium wants to hear only the one chosen in the system settings, but a DJ often plays through the controller alone
if (process.platform === 'darwin') app.commandLine.appendSwitch('enable-features', 'MacCatapCaptureAllDevices');

const WINDOWS = process.platform === 'win32', MAC = process.platform === 'darwin';
const root = join(import.meta.dirname, '..');
const devUrl = process.env.DROPROOM_DEV_URL;
/** automatic tests: extra page parameters, and a window that does not take the focus away from the user */
const testQuery = process.env.DROPROOM_TEST;
/** tests leave the window where it is, except the one that looks at the first start */
const mayMove = testQuery === undefined || testQuery.includes('place=1');
// tests have their own settings and make no sound: they can run while the user has Droproom open, or is asleep
if (testQuery !== undefined) {
  app.setPath('userData', join(app.getPath('temp'), 'droproom-test'));
  app.commandLine.appendSwitch('mute-audio');
}

// the page is served from its own address: files opened directly (file://) may not use fetch, workers or audio worklets
const HOME = 'droproom://app/';
protocol.registerSchemesAsPrivileged([{ scheme: 'droproom', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, codeCache: true } }]);
/** the page only runs its own files and only talks to the input helper on this PC */
const CONTENT_POLICY = [
  "default-src 'none'", "script-src 'self' 'wasm-unsafe-eval'", "worker-src 'self'", "style-src 'self' 'unsafe-inline'", "font-src 'self'",
  "img-src 'self' data: blob:", "media-src 'self' blob:", "connect-src 'self' ws://127.0.0.1:*", "base-uri 'none'", "form-action 'none'", "frame-ancestors 'none'",
].join('; ');
function servePage(): void {
  const folder = join(root, 'dist') + sep;
  protocol.handle('droproom', async (request) => {
    const file = normalize(join(folder, decodeURIComponent(new URL(request.url).pathname)));
    if (!file.startsWith(folder) || !existsSync(file)) return new Response('Not found', { status: 404 });
    const response = await net.fetch(pathToFileURL(file).toString());
    if (!file.endsWith('.html')) return response;
    return new Response(response.body, { status: response.status, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': CONTENT_POLICY } });
  });
}
let win: BrowserWindow | null = null;

// ───────────── input helper ─────────────

const HELPER = WINDOWS ? 'DroproomBridge.exe' : 'DroproomBridge';
const helperPath = [join(process.resourcesPath ?? '', 'bridge', HELPER), join(root, 'dist-bridge', HELPER)].find((p) => existsSync(p));
/** on Windows it belongs to the app, also when it is missing by mistake: only the helper knows when the FLX4 is free. A Mac can do without */
const hasHelper = WINDOWS || helperPath !== undefined;
let bridge: ChildProcess | null = null;
let bridgeUrl: string | null = null;
let quitting = false;
let restartDelay = 500;

function startBridge(): void {
  if (!helperPath) { if (hasHelper) console.error(`[bridge] ${HELPER} is missing. Run: npm run build:bridge`); return; }
  const child = spawn(helperPath, ['--parent', String(process.pid)], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  bridge = child;
  let line = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    if (bridgeUrl) return;
    line += chunk;
    const end = line.indexOf('\n');
    if (end < 0) return;
    try {
      const ready = JSON.parse(line.slice(0, end)) as { ready: boolean; port: number; token: string };
      if (ready.ready) { bridgeUrl = `ws://127.0.0.1:${ready.port}/?token=${encodeURIComponent(ready.token)}`; restartDelay = 500; }
    } catch { console.error('[bridge] unexpected first line'); }
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (text: string) => process.stderr.write(`[bridge] ${text}`));
  child.on('error', (e) => console.error('[bridge]', e.message));
  child.on('exit', (code) => {
    bridgeUrl = null;
    bridge = null;
    if (quitting) return;
    console.error(`[bridge] stopped (${code}), restarting`);
    setTimeout(startBridge, restartDelay);
    restartDelay = Math.min(10000, restartDelay * 2);
  });
}

/** the page has asked several times and got no answer. The exit handler starts a new helper */
ipcMain.on('restart-bridge', () => {
  if (!bridge) return;
  console.error('[bridge] does not answer, ending it');
  bridgeUrl = null;
  bridge.kill();
});

// ───────────── window ─────────────

interface WindowMemory { bounds: Rectangle; fullscreen: boolean }
const memoryFile = join(app.getPath('userData'), 'window.json');
let remembered: WindowMemory | null = null;
function loadMemory(): WindowMemory | null {
  try {
    const m = JSON.parse(readFileSync(memoryFile, 'utf8')) as WindowMemory;
    const { x, y, width, height } = m.bounds;
    if (![x, y, width, height].every(Number.isFinite)) return null;
    // the monitor may have been unplugged since
    const area = screen.getDisplayMatching(m.bounds).workArea;
    const visible = x < area.x + area.width - 100 && x + width > area.x + 100 && y < area.y + area.height - 100 && y >= area.y - 20;
    return visible ? m : null;
  } catch { return null; }
}
function saveMemory(): void {
  if (!win || testQuery !== undefined) return;
  const memory: WindowMemory = { bounds: win.getNormalBounds(), fullscreen: win.isFullScreen() };
  try { writeFileSync(memoryFile, JSON.stringify(memory)); } catch { /* the next start uses the default place */ }
}

function createWindow(): void {
  remembered = testQuery === undefined ? loadMemory() : null;
  win = new BrowserWindow({
    width: 1600, height: 900, ...remembered?.bounds,
    minWidth: 960, minHeight: 540, backgroundColor: '#050507', title: 'Droproom', show: false, autoHideMenuBar: true,
    ...(WINDOWS ? { icon: join(root, 'build', 'icon.ico') } : {}),
    webPreferences: { preload: join(import.meta.dirname, 'preload.cjs'), contextIsolation: true, sandbox: true, nodeIntegration: false, backgroundThrottling: false, additionalArguments: hasHelper ? ['--droproom-helper'] : [] },
  });
  // a Mac shows the menu of the app at the top of the screen, and Quit, Copy and Paste live there
  if (MAC) Menu.setApplicationMenu(Menu.buildFromTemplate([{ role: 'appMenu' }, { role: 'editMenu' }, { role: 'windowMenu' }]));
  else win.removeMenu();
  win.once('ready-to-show', () => {
    if (testQuery !== undefined) { win?.showInactive(); return; }
    win?.show();
    if (remembered?.fullscreen) win?.setFullScreen(true);
  });
  win.on('close', saveMemory);
  win.on('closed', () => { win = null; });
  // the page never opens other pages; real links go to the browser
  win.webContents.setWindowOpenHandler(({ url }) => { if (url.startsWith('https://')) void shell.openExternal(url); return { action: 'deny' }; });
  win.webContents.on('will-navigate', (e, url) => { if (!url.startsWith(devUrl ?? HOME)) e.preventDefault(); });
  win.webContents.on('before-input-event', (_e, input) => { if (input.type === 'keyDown' && input.key === 'F11') toggleFullscreen(); });
  void win.loadURL(`${devUrl ?? `${HOME}index.html`}${testQuery ? `?${testQuery}` : ''}`);
}

/** first start with two monitors: leave rekordbox alone and open on the other one */
let placed = false;
let rekordboxHandle = 0;
ipcMain.on('rekordbox-window-at', (_e, rect: { hwnd: number; x: number; y: number; width: number; height: number; minimized: boolean }) => {
  if (![rect.hwnd, rect.x, rect.y, rect.width, rect.height].every(Number.isFinite)) return;
  rekordboxHandle = rect.hwnd;
  if (rect.minimized || placed || remembered || !win || !mayMove || win.isFullScreen()) return;
  placed = true;
  // Windows counts in real pixels, a Mac in the units Electron uses too
  const busy = screen.getDisplayMatching(WINDOWS ? screen.screenToDipRect(null, rect) : rect);
  if (screen.getDisplayMatching(win.getBounds()).id !== busy.id) return;
  const free = screen.getAllDisplays().filter((d) => d.id !== busy.id).sort((a, b) => b.size.width * b.scaleFactor - a.size.width * a.scaleFactor)[0];
  if (!free) return;
  const { x, y, width, height } = free.workArea;
  // a monitor that stands upright is filled from top to bottom: the decks below, the lights above
  const w = Math.min(1600, width), h = height > width ? height : Math.min(900, height);
  const place = { x: Math.round(x + (width - w) / 2), y: Math.round(y + (height - h) / 2), width: w, height: h };
  // the first call moves the window, but in the scale of the old monitor. Only the second one gives it the right size
  win.setBounds(place);
  win.setBounds(place);
});
function toggleFullscreen(): void { win?.setFullScreen(!win.isFullScreen()); }

let blocker: number | null = null;
ipcMain.handle('bridge-url', () => bridgeUrl);
/**
 * The only window this app ever captures. The helper tells its handle: other programs can have "rekordbox" in their title too.
 * Not on a Mac: it would need the permission to record the whole screen, and a small picture in the booth is not worth that.
 */
async function rekordboxWindow(): Promise<DesktopCapturerSource | null> {
  if (!WINDOWS || rekordboxHandle === 0) return null;
  const sources = await desktopCapturer.getSources({ types: ['window'], thumbnailSize: { width: 0, height: 0 } });
  return sources.find((s) => s.id.startsWith(`window:${rekordboxHandle}:`)) ?? null;
}
ipcMain.handle('rekordbox-window', async () => (await rekordboxWindow())?.id ?? null);
/** macOS shows its own question, with a button that opens the right page of the settings. The helper sees the answer within a second */
let asked = false;
ipcMain.on('ask-to-see', () => {
  if (!MAC) return;
  const allowed = systemPreferences.isTrustedAccessibilityClient(true);
  // the question only comes up once in a while. Whoever clicks again wants to get there
  if (!allowed && asked) void shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility');
  asked = true;
});
ipcMain.on('toggle-fullscreen', toggleFullscreen);
ipcMain.on('show-running', (_e, running: boolean) => {
  if (running && blocker === null) blocker = powerSaveBlocker.start('prevent-display-sleep');
  else if (!running && blocker !== null) { powerSaveBlocker.stop(blocker); blocker = null; }
});

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });
  void app.whenReady().then(() => {
    // window capture for the laptop and speaker selection; no camera, no microphone, nothing else. MIDI only where the helper does not take care of the FLX4
    const allowed = new Set<string>(['fullscreen', 'display-capture', 'speaker-selection', ...(WINDOWS ? [] : ['midi', 'midiSysex'])]);
    session.defaultSession.setPermissionRequestHandler((_w, permission, done) => done(allowed.has(permission)));
    session.defaultSession.setDisplayMediaRequestHandler((request, done) => {
      if (WINDOWS) { void rekordboxWindow().then((source) => done(source ? { video: source } : {})); return; }
      // the sound of the whole computer. A picture has to come with it: the one of this window, so that no screen is captured
      done(request.frame ? { video: request.frame, audio: 'loopback' } : {});
    });
    servePage();
    startBridge();
    createWindow();
  });
  app.on('window-all-closed', () => app.quit());
  app.on('before-quit', () => { quitting = true; bridge?.stdin?.end(); const b = bridge; setTimeout(() => b?.kill(), 800); });
}
