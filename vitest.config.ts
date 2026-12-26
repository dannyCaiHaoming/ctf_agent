import { availableParallelism } from 'node:os';
import { defineConfig } from 'vitest/config';
import { fileURLToPath } from 'node:url';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/**/*.{test,gate}.ts'],
    testTimeout: 20000,
    // 單一測試可再啟動多個 Worker。限制預設並發，避免子行程爭用資源而掩蓋真正的逾時。
    minWorkers: 1,
    maxWorkers: Math.min(4, availableParallelism()),
    pool: 'forks'
  },
  resolve: {
    alias: {
      '@ctf/policy': fileURLToPath(new URL('./packages/policy/src/index.ts', import.meta.url)),
      '@ctf/pi-bridge': fileURLToPath(new URL('./packages/pi-bridge/src/index.ts', import.meta.url)),
      '@ctf/local-target': fileURLToPath(new URL('./fixtures/local-target/src/server.ts', import.meta.url))
    }
  }
});
