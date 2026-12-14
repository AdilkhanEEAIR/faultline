import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// `npm run dev -w host/dashboard` serves the UI with hot reload and forwards
// the API and the WebSocket to a running `faultline serve` (default port 8080).
export default defineConfig({
  plugins: [react()],
  build: { outDir: 'dist', emptyOutDir: true, chunkSizeWarningLimit: 800 },
  server: {
    proxy: {
      '/api': 'http://127.0.0.1:8080',
      '/ws': { target: 'ws://127.0.0.1:8080', ws: true },
    },
  },
});
