/** Chrome for tests, measurements and pictures: without a window, silent, and on the real graphics card of this computer */
import { chromium } from 'playwright-core';

/** where a test serves the app. Chrome refuses to open some ports, for example 6000 and 6665, so it stays away from those */
export const testPort = 8200 + (process.pid % 1100);

const GRAPHICS = { win32: 'd3d11', darwin: 'metal', linux: 'vulkan' };
export async function openBrowser(...more) {
  const args = ['--force_high_performance_gpu', `--use-angle=${GRAPHICS[process.platform] ?? 'default'}`, '--ignore-gpu-blocklist', '--autoplay-policy=no-user-gesture-required', '--mute-audio', ...more];
  // when several start at the same moment, one of them sometimes ends at once, or right after it has said that it runs
  for (let tries = 3; ; tries--) {
    let browser;
    try {
      browser = await chromium.launch({ channel: 'chrome', headless: true, args });
      await (await browser.newPage()).close();
      return browser;
    } catch (error) {
      await browser?.close().catch(() => {});
      if (tries === 1) throw error;
      await new Promise((r) => setTimeout(r, 1500));
    }
  }
}
