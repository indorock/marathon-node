import { defineConfig } from 'tsup';

export default defineConfig({
  entry: ['app.ts', 'worker.ts'],
  format: ['esm'],
  platform: 'node',
  target: 'node24',
  outDir: 'dist',
  clean: true,
});
