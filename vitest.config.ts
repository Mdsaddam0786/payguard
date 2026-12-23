import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: true, // describe/test/expect without imports (same style as Jest)
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    setupFiles: ['tests/env.ts'],
    testTimeout: 20000,
    fileParallelism: false, // tests share one database
  },
});
