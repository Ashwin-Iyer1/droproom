/** What the Electron shell offers the page (see electron/preload.ts). Undefined in a normal browser. */
export interface DesktopApi {
  /** win32, darwin, linux */
  platform: string;
  /** the app has an input helper on this system. It sees the decks */
  helper: boolean;
  /** ws:// address of the running bridge, or null while it starts */
  bridgeUrl(): Promise<string | null>;
  /** the helper does not answer any more: end it and start a new one */
  restartBridge(): void;
  /** capture id of the rekordbox window, or null. Always null on a Mac */
  rekordboxWindow(): Promise<string | null>;
  /** which window is rekordbox and where it is (physical pixels), so the first start can use the other monitor */
  rekordboxWindowAt(window: { hwnd: number; x: number; y: number; width: number; height: number; minimized: boolean }): void;
  /** Mac: macOS asks whether Droproom may look at the window of rekordbox. Only after a click of the user */
  askToSee(): void;
  toggleFullscreen(): void;
  /** true while a show runs: keeps the screen awake */
  setShowRunning(running: boolean): void;
}

declare global {
  interface Window { droproom?: DesktopApi }
}

export const desktop: DesktopApi | undefined = window.droproom;

/** In the browser the bridge address can be given as ?bridge=ws://127.0.0.1:1234/?token=... */
const given = new URLSearchParams(location.search).get('bridge');
export const hasHelper: boolean = desktop ? desktop.helper : given !== null;
/**
 * The page hears the computer (input/system-sound) and the FLX4 (input/web-midi) by itself. On Windows the helper does both: it hears
 * rekordbox alone, and it knows when the FLX4 is free. On a Mac they work together: the helper sees the decks, the page listens.
 */
export const listensItself: boolean = desktop ? desktop.platform !== 'win32' : given === null;
export async function findBridge(): Promise<string | null> {
  return desktop ? desktop.bridgeUrl() : given;
}

/** live picture of the rekordbox window for the laptop in the booth */
export async function openLaptopVideo(): Promise<HTMLVideoElement | null> {
  const id = await desktop?.rekordboxWindow();
  if (!id) return null;
  // Electron's way of capturing one window: these constraints are not part of the web standard types
  const constraints = { audio: false, video: { mandatory: { chromeMediaSource: 'desktop', chromeMediaSourceId: id, maxFrameRate: 15, maxWidth: 1920, maxHeight: 1200 } } } as unknown as MediaStreamConstraints;
  const stream = await navigator.mediaDevices.getUserMedia(constraints);
  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.srcObject = stream;
  await video.play();
  return video;
}
