import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const source = (name: string) =>
  fileURLToPath(new URL(`./packages/${name}/src/index.ts`, import.meta.url));

// The tests import the packages by name and run against their sources.
const alias = {
  '@code-sherpas/event-exchange/testing': fileURLToPath(
    new URL('./packages/event-exchange/src/testing/index.ts', import.meta.url),
  ),
  '@code-sherpas/event-exchange-postgres': source('event-exchange-postgres'),
  '@code-sherpas/event-exchange-oauth2': source('event-exchange-oauth2'),
  '@code-sherpas/event-exchange-heartbeat': source('event-exchange-heartbeat'),
  '@code-sherpas/event-exchange': source('event-exchange'),
};

export default defineConfig({
  test: {
    projects: [
      {
        resolve: { alias },
        test: {
          name: 'unit',
          include: ['packages/*/src/**/*.test.ts', 'tests/readme/**/*.test.ts'],
        },
      },
      {
        resolve: { alias },
        test: {
          name: 'postgres',
          include: ['packages/*/src/**/*.pg-test.ts'],
          testTimeout: 30_000,
        },
      },
      {
        resolve: { alias },
        test: {
          name: 'e2e',
          include: ['tests/e2e/**/*.test.ts'],
          testTimeout: 60_000,
        },
      },
    ],
  },
});
