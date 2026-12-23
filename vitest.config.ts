import { defineConfig } from 'vitest/config';
import { fileURLToPath } from 'node:url';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/**/*.{test,gate}.ts'],
    testTimeout: 20000,
    pool: 'forks'
  },
  resolve: {
    alias: {
      '@ctf/policy': fileURLToPath(new URL('./packages/policy/src/index.ts', import.meta.url)),
      '@ctf/opencode-plugin': fileURLToPath(new URL('./apps/opencode-plugin/src/index.ts', import.meta.url)),
      '@ctf/opencode-bridge': fileURLToPath(new URL('./packages/opencode-bridge/src/index.ts', import.meta.url)),
      '@ctf/local-target': fileURLToPath(new URL('./fixtures/local-target/src/server.ts', import.meta.url))
    }
  }
});
