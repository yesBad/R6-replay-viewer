import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './e2e',
  testMatch: '**/*.spec.ts',
  outputDir: './e2e/artifacts/.playwright',
  timeout: 120_000,
  expect: { timeout: 30_000 },
  workers: 1,
  retries: 1,
  fullyParallel: false,
  reporter: [['list']],
});
