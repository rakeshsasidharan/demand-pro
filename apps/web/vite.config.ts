import { defineConfig } from 'vite';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { fileURLToPath } from 'node:url';

// `pnpm dev` runs the API on port 3000; the acceptance suite starts one of its own elsewhere and
// points the preview server's proxy at it.
const API_ORIGIN = process.env['DEMANDPRO_API_ORIGIN'] ?? 'http://127.0.0.1:3000';

export default defineConfig({
  plugins: [react(), tailwindcss()],
  build: {
    // The app ships as one bundle for now; the grid issues (#23) introduce code splitting.
    chunkSizeWarningLimit: 800,
  },
  resolve: {
    alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) },
  },
  server: {
    port: 5173,
    strictPort: true,
    proxy: {
      '/api': API_ORIGIN,
      '/auth': API_ORIGIN,
    },
  },
});
