import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { resolve } from 'node:path';

export default defineConfig({
  root: resolve(import.meta.dirname, 'src/renderer'),
  base: './',
  plugins: [
    react(),
    tailwindcss(),
    {
      name: 'triad-dev-csp',
      apply: 'serve',
      transformIndexHtml(html) {
        // Electron supplies the development CSP, including the React HMR bootstrap.
        return html.replace(/<meta\s+http-equiv="Content-Security-Policy"[^>]*>/, '');
      },
    },
  ],
  server: {
    host: '127.0.0.1',
    port: 5173,
    strictPort: true,
  },
  build: {
    outDir: resolve(import.meta.dirname, 'dist/renderer'),
    emptyOutDir: true,
    sourcemap: false,
    target: 'es2022',
  },
});
