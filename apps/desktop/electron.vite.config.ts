import path from 'node:path';
import { defineConfig, externalizeDepsPlugin } from 'electron-vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

export default defineConfig({
  main: {
    plugins: [
      externalizeDepsPlugin({
        exclude: ['@family-orca/core', '@family-orca/shared'],
      }),
    ],
    build: {
      rollupOptions: {
        external: ['node:sqlite'],
      },
    },
    resolve: {
      alias: {
        '@family-orca/shared': path.resolve(__dirname, '../../packages/shared/src/index.ts'),
        '@family-orca/core': path.resolve(__dirname, '../../packages/core/src/index.ts'),
      },
    },
  },
  preload: {
    plugins: [
      externalizeDepsPlugin({
        exclude: ['@family-orca/shared'],
      }),
    ],
  },
  renderer: {
    resolve: {
      alias: {
        '@renderer': path.resolve(__dirname, 'src/renderer/src'),
        '@family-orca/shared': path.resolve(__dirname, '../../packages/shared/src/index.ts'),
      },
    },
    plugins: [react(), tailwindcss()],
  },
});
