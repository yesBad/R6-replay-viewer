import { defineConfig } from 'vitest/config';

const worker = process.env.R6_WORKER === '1';
const exclude = [
  '**/node_modules/**',
  '**/out/**',
  '**/release/**',
  '.claude/**',
  '.fixtures/**',
  '**/e2e/**',
];

export default defineConfig({
  test: {
    maxWorkers: worker ? 2 : undefined,
    testTimeout: 60_000,
    hookTimeout: 120_000,
    projects: [
      {
        test: { name: 'shared', include: ['packages/shared/src/**/*.test.ts'], exclude, environment: 'node' },
      },
      {
        test: {
          name: 'rec-parser',
          include: ['packages/rec-parser/src/**/*.test.ts'],
          exclude,
          environment: 'node',
        },
      },
      {
        test: {
          name: 'game-data',
          include: ['packages/game-data/src/**/*.test.ts'],
          exclude,
          environment: 'node',
        },
      },
      {
        test: {
          name: 'forge',
          include: ['packages/forge/src/**/*.test.ts'],
          exclude,
          environment: 'node',
          pool: 'forks',
        },
      },
      {
        test: {
          name: 'desktop-main',
          include: ['apps/desktop/src/main/**/*.test.ts', 'apps/desktop/src/preload/**/*.test.ts'],
          exclude,
          environment: 'node',
        },
      },
      {
        test: {
          name: 'desktop-renderer',
          include: ['apps/desktop/src/renderer/**/*.test.{ts,tsx}'],
          exclude,
          environment: 'happy-dom',
        },
      },
    ],
  },
});
