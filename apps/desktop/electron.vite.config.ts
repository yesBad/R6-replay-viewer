/**
 * electron-vite build config (READ-ONLY for units; coordinator-owned).
 * - @r6/* workspace packages are TypeScript sources → always bundled (never externalized).
 * - Native / WASM deps (koffi, texture2ddecoder.js, ww2ogg-ts) stay external (node_modules at runtime).
 * - Preload is a sandboxed CommonJS bundle (out/preload/index.cjs).
 * - Workers: `import createX from './workers/x.worker?nodeWorker'` (built as separate chunks).
 */
import { resolve } from 'node:path';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'electron-vite';

const here = import.meta.dirname;
const repoRoot = resolve(here, '../..');
const WORKSPACE = ['@r6/shared', '@r6/rec-parser', '@r6/forge', '@r6/game-data'];
const BUNDLED_IN_MAIN = [...WORKSPACE, 'fzstd', 'pngjs', 'chokidar'];

export default defineConfig({
  main: {
    build: {
      externalizeDeps: { exclude: BUNDLED_IN_MAIN },
      rollupOptions: {
        input: { index: resolve(here, 'src/main/index.ts') },
      },
    },
  },
  preload: {
    build: {
      externalizeDeps: false,
      rollupOptions: {
        input: { index: resolve(here, 'src/preload/index.ts') },
        output: { format: 'cjs', entryFileNames: '[name].cjs' },
      },
    },
  },
  renderer: {
    root: resolve(here, 'src/renderer'),
    plugins: [react(), tailwindcss()],
    resolve: {
      alias: { '@renderer': resolve(here, 'src/renderer/src') },
    },
    server: { fs: { allow: [repoRoot] } },
    build: {
      rollupOptions: { input: { index: resolve(here, 'src/renderer/index.html') } },
      chunkSizeWarningLimit: 4096,
    },
  },
});
