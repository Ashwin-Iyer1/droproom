import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('droproom', {
  platform: process.platform,
  helper: process.argv.includes('--droproom-helper'),
  bridgeUrl: () => ipcRenderer.invoke('bridge-url'),
  rekordboxWindow: () => ipcRenderer.invoke('rekordbox-window'),
  restartBridge: () => ipcRenderer.send('restart-bridge'),
  rekordboxWindowAt: (window: { hwnd: number; x: number; y: number; width: number; height: number; minimized: boolean }) => ipcRenderer.send('rekordbox-window-at', window),
  askToSee: () => ipcRenderer.send('ask-to-see'),
  toggleFullscreen: () => ipcRenderer.send('toggle-fullscreen'),
  setShowRunning: (running: boolean) => ipcRenderer.send('show-running', running),
});
