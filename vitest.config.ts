import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: [
      // Keep the `@/` path alias identical to tsconfig.
      { find: /^@\/(.*)$/, replacement: fileURLToPath(new URL('./src/$1', import.meta.url)) },
    ],
  },
  test: {
    environment: 'node',
    // Until rsch-941 the files after openapi-routes still run on node:test.
    include: ['tests/[a-o]*.test.ts'],
    exclude: ['tests/answer-blocks.test.ts', 'tests/app-shell.test.ts'],
    testTimeout: 20_000,
  },
});
