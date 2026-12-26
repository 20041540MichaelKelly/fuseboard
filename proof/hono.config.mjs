import { defineConfig } from 'vitest/config';
export default defineConfig({ esbuild: { jsx: 'automatic', jsxImportSource: process.env.HROOT + '/src/jsx' }, test: { globals: true, name: 'main', include: ['src/**/*.test.{ts,tsx}'], exclude: ['**/sandbox/**', '**/*.case.test.*', '**/node_modules/**'], testTimeout: 20000 } });
