import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  server: {
    host: '127.0.0.1',
    port: 5173,
    strictPort: true,
    cors: false,
    proxy: {
      '/api': { target: 'http://127.0.0.1:3001', changeOrigin: false, ws: true },
      '/preview': { target: 'http://127.0.0.1:3001', changeOrigin: false, ws: true },
    },
  },
});
