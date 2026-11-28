/**
 * The browser suite: every flow in German and once in English at desktop size,
 * the fail2ban flow also at 360 px; the screenshots in German (one page also in
 * English). One worker: the flows share one mailserver and one badclient address.
 * Runs compiled (dist/browser), inside the compose network; nothing is published on the host.
 */
import path from 'node:path';
import { defineConfig } from '@playwright/test';
import { ENV } from '../lib/env.js';

const desktop = { width: 1280, height: 900 };

export default defineConfig({
  testDir: path.join(__dirname, 'specs'),
  testMatch: /\.spec\.js$/,
  timeout: 300_000,
  expect: { timeout: 20_000 },
  workers: 1,
  fullyParallel: false,
  retries: 0,
  forbidOnly: true,
  globalSetup: path.join(__dirname, 'global-setup.js'),
  reporter: [[path.join(__dirname, 'reporter.js')]],
  outputDir: path.join(ENV.resultsDir, 'browser-output'),
  use: {
    baseURL: ENV.portalUrl,
    trace: 'off',
    screenshot: 'only-on-failure',
    actionTimeout: 30_000,
    navigationTimeout: 60_000,
  },
  projects: [
    { name: 'de', use: { browserName: 'chromium', locale: 'de-DE', viewport: desktop } },
    { name: 'en', use: { browserName: 'chromium', locale: 'en-US', viewport: desktop }, testIgnore: /screenshots/ },
    { name: 'de-360', use: { browserName: 'chromium', locale: 'de-DE', viewport: { width: 360, height: 780 }, isMobile: true, hasTouch: true }, testMatch: /fail2ban\.spec\.js$/ },
  ],
});
