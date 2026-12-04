import path from 'node:path';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from 'tailwindcss';
import autoprefixer from 'autoprefixer';
// @ts-expect-error root tailwind config is an untyped JS module
import rootTailwindConfig from '../../tailwind.config.js';

const rootDir = path.resolve(__dirname, '../..');
const protoDir = path.resolve(__dirname);

export default defineConfig({
  root: protoDir,
  base: './',
  plugins: [react()],
  resolve: {
    alias: {
      '@': path.resolve(rootDir, 'src'),
    },
  },
  css: {
    postcss: {
      plugins: [
        tailwindcss({
          ...rootTailwindConfig,
          content: [
            path.resolve(rootDir, 'src/components/ui/**/*.{ts,tsx}'),
            path.resolve(rootDir, 'src/features/canvas/ui/**/*.{ts,tsx}'),
            path.resolve(protoDir, 'index.html'),
            path.resolve(protoDir, '**/*.{ts,tsx}'),
          ],
        }),
        autoprefixer(),
      ],
    },
  },
  build: {
    outDir: path.resolve(protoDir, 'dist'),
    emptyOutDir: true,
  },
  server: {
    port: 4317,
    strictPort: true,
  },
  preview: {
    port: 4317,
    strictPort: true,
  },
});
