import { defineConfig } from '@playwright/test';
export default defineConfig({
  testDir: './tests/ui',
  workers: 1,
  timeout: 30000,
  use: { browserName: 'chromium', headless: true, trace: 'retain-on-failure' },
  reporter: 'list',
});
