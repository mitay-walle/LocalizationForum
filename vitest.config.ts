import { defineConfig } from 'vitest/config';

// Run integration tests serially because they share a test database.
export default defineConfig({ test: { include: ['test/**/*.test.ts'], fileParallelism: false } });
