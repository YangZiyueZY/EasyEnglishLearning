import { defineConfig } from '@playwright/test';
import fs from 'node:fs';

// Standalone performance/resource acceptance Playwright config.
// Run against a NEW/staging environment (never against legacy production):
//   BASE_URL=http://staging:3101 pnpm exec playwright test --config playwright.perf.config.ts
// When BASE_URL or E2E_BASE_URL is provided, tests hit it directly with no webServer spawn.
const externalBaseUrl = process.env.BASE_URL || process.env.E2E_BASE_URL;
const baseURL = externalBaseUrl || 'http://127.0.0.1:3101';
const chromiumPath = process.env.CHROMIUM_PATH || '/usr/bin/chromium';

export default defineConfig({
  testDir: './e2e',
  testMatch: '**/resource-perf.spec.ts',
  timeout: 180000,
  expect: { timeout: 12000 },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [['list']],
  outputDir: 'test-results/perf-playwright',
  use: {
    baseURL,
    viewport: { width: 1440, height: 1000 },
    acceptDownloads: false,
    serviceWorkers: 'block',
    locale: 'zh-CN',
    trace: 'retain-on-failure',
    launchOptions: {
      executablePath: fs.existsSync(chromiumPath) ? chromiumPath : undefined,
      args: ['--no-sandbox', '--disable-dev-shm-usage'],
    },
  },
  webServer: externalBaseUrl ? undefined : {
    command: process.env.PERF_WEB_COMMAND || 'pnpm start',
    url: `${baseURL}/api/health`,
    reuseExistingServer: true,
    timeout: 120000,
  },
});
