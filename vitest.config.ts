import { defineConfig } from 'vitest/config';
import { stackEnv } from './src/env.ts';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    // Resolved once, here, from the running local stack; nothing is read from a committed file.
    env: stackEnv(),
    testTimeout: 20_000,
    hookTimeout: 30_000,
  },
});
