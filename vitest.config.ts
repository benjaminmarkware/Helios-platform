import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    // Database tests share one database; run files one at a time so they never interfere.
    fileParallelism: false,
    globalSetup: ['tests/global-setup.ts'],
    testTimeout: 20000,
  },
});
