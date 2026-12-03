import path from 'path';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// VITE_PORT / VITE_API_TARGET: a second dev copy (e.g. against the test DB) beside the main one
const apiTarget = process.env.VITE_API_TARGET || 'http://localhost:3001';

export default defineConfig(() => {
    return {
      server: {
        port: Number(process.env.VITE_PORT) || 3000,
        host: process.env.VITE_HOST || 'localhost', // LAN access only when VITE_HOST is set
        strictPort: true,
        proxy: {
          '/api': {
            target: apiTarget,
            changeOrigin: true
          },
          '/socket.io': {
            target: apiTarget,
            ws: true,
            changeOrigin: true
          },
          // Media (chat attachments, templates, catalog images) — same path as nginx in production
          '/uploads': {
            target: apiTarget,
            changeOrigin: true
          }
        },
        hmr: {
          host: 'localhost'
        }
      },
      plugins: [react()],
      build: {
        rollupOptions: {
          output: {
            // big libraries change rarely: their own chunks stay cached across app releases (B-6)
            manualChunks: {
              'vendor-react': ['react', 'react-dom'],
              'vendor-ui': ['framer-motion', 'lucide-react'],
              'vendor-io': ['socket.io-client'],
            },
          },
        },
      },
      // NOTE: no `define` for API keys. A key defined here is inlined into the public JS bundle.
      // AI calls go through the backend (Phase A-9).
      resolve: {
        alias: {
          '@': path.resolve(__dirname, '.'),
        }
      }
    };
});
