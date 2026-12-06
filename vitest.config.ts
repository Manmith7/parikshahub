import { defineConfig } from 'vitest/config';

/**
 * unit: pure logic, no infrastructure.
 * e2e:  scenarios and random-sequence invariant tests against the running stack
 *       (docker compose --profile test run --rm tests). Run one file at a time: the
 *       simulators' fault switches are global.
 */
export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: 'unit',
          include: ['packages/**/*.test.ts', 'services/**/*.test.ts', 'tools/**/*.unit.test.ts'],
        },
      },
      {
        test: {
          name: 'e2e',
          include: ['tools/runner/test/**/*.e2e.test.ts'],
          testTimeout: 600_000,
          hookTimeout: 120_000,
          fileParallelism: false,
        },
      },
    ],
  },
});
