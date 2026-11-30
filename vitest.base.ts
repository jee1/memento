import { fileURLToPath } from 'node:url';

export const TEST_HOME_SETUP = fileURLToPath(new URL('./vitest.test-home.ts', import.meta.url));

export const baseTestConfig = {
  environment: 'node' as const,
  globalSetup: [TEST_HOME_SETUP],
  exclude: [
    '**/node_modules/**',
    '**/dist/**',
    ...(process.env.VITEST_INCLUDE_NIGHTLY !== '1' ? ['**/*.nightly.spec.ts'] : []),
  ],
};
