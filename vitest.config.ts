import { availableParallelism } from 'node:os';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    testTimeout: 20000,
    // 測試會啟動子行程；限制並發，避免爭用資源而掩蓋真正的逾時。
    minWorkers: 1,
    maxWorkers: Math.min(4, availableParallelism()),
    pool: 'forks'
  }
});
