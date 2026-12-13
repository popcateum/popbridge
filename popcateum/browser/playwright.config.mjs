import { defineConfig, devices } from '@playwright/test';
import { fileURLToPath } from 'node:url';

const baseURL = process.env.POPBRIDGE_TEST_URL ?? 'http://127.0.0.1:4181';
const target = new URL(baseURL);
if (
  target.protocol !== 'http:' ||
  !['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname)
) {
  throw new Error('Browser integration tests require an owned local demo.');
}

export default defineConfig({
  testDir: '.',
  testMatch: '**/*.spec.mjs',
  fullyParallel: false,
  workers: 1,
  timeout: 90_000,
  expect: { timeout: 15_000 },
  retries: 0,
  outputDir: fileURLToPath(new URL('./test-results', import.meta.url)),
  reporter: [
    ['list'],
    [
      'html',
      {
        outputFolder: fileURLToPath(new URL('./report', import.meta.url)),
        open: 'never',
      },
    ],
  ],
  use: {
    baseURL,
    timezoneId: 'Asia/Seoul',
    actionTimeout: 15_000,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  projects: [
    {
      name: 'chromium',
      use: {
        ...devices['Desktop Chrome'],
        viewport: { width: 1440, height: 1000 },
      },
    },
  ],
});
