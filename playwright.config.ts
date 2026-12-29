import { defineConfig } from '@playwright/test';
// Uses the installed Google Chrome, and a throwaway database that never touches data/.
export default defineConfig({
  testDir: 'test/browser', workers: 1, timeout: 45_000,
  use: { baseURL: 'http://127.0.0.1:4455', channel: 'chrome', viewport: { width: 1500, height: 900 } },
  webServer: { command: 'rm -rf test-results/data && node src/server/index.ts', url: 'http://127.0.0.1:4455', env: { PORT: '4455', TICKETS_DATA: 'test-results/data' }, reuseExistingServer: false },
});
