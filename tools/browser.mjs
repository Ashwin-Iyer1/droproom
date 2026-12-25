/** Chrome for tests, measurements and pictures: without a window, silent, and on the real graphics card of this computer */
import { chromium } from 'playwright-core';

const GRAPHICS = { win32: 'd3d11', darwin: 'metal', linux: 'vulkan' };
export function openBrowser(...more) {
  const args = ['--force_high_performance_gpu', `--use-angle=${GRAPHICS[process.platform] ?? 'default'}`, '--ignore-gpu-blocklist', '--autoplay-policy=no-user-gesture-required', '--mute-audio', ...more];
  return chromium.launch({ channel: 'chrome', headless: true, args });
}
