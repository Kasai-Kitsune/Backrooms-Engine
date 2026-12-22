import { defineConfig } from 'vitest/config';

export default defineConfig({
  // Relative asset paths: the built site works at a domain root and under a project path
  // such as https://<user>.github.io/Backrooms-Engine/ without a rebuild.
  base: './',
  server: {
    host: '0.0.0.0',
    port: 3000,
    strictPort: true,
  },
  preview: {
    host: '0.0.0.0',
    port: 3000,
    strictPort: true,
  },
  build: {
    target: 'es2022',
    chunkSizeWarningLimit: 1500,
  },
  test: {
    include: ['tests/**/*.test.ts'],
    environment: 'node',
    testTimeout: 60000,
  },
});
