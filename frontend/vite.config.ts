import path from 'path';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig(() => {
    return {
      server: {
        port: 3000,
        host: '0.0.0.0',
        strictPort: true,
        proxy: {
          '/api': {
            target: 'http://localhost:3001',
            changeOrigin: true
          },
          '/socket.io': {
            target: 'http://localhost:3001',
            ws: true,
            changeOrigin: true
          },
          // Media (chat attachments, templates, catalog images) — same path as nginx in production
          '/uploads': {
            target: 'http://localhost:3001',
            changeOrigin: true
          }
        },
        hmr: {
          host: 'localhost'
        }
      },
      plugins: [react()],
      // NOTE: no `define` for API keys. A key defined here is inlined into the public JS bundle.
      // AI calls go through the backend (Phase A-9).
      resolve: {
        alias: {
          '@': path.resolve(__dirname, '.'),
        }
      }
    };
});
