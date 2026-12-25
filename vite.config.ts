import { defineConfig } from 'vite';
import { resolve } from 'node:path';

export default defineConfig({
  base: './',
  server: { port: Number(process.env.PORT ?? 5180), strictPort: false },
  build: {
    target: 'chrome140',
    chunkSizeWarningLimit: 4000,
    // scripts stay real files: the desktop app's content policy does not allow scripts from data: addresses
    assetsInlineLimit: (file) => (file.endsWith('.js') ? false : undefined),
    rollupOptions: { input: { main: resolve(import.meta.dirname, 'index.html'), dev: resolve(import.meta.dirname, 'dev.html') } },
  },
  worker: { format: 'es' },
});
