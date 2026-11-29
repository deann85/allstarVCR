import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';

// `npm run dev` proxies the API to a backend on :8080 (run it with AMI_MOCK=true for UI work).
// `npm run build` writes straight into ../backend/public, which Express serves.
export default defineConfig({
  plugins: [vue()],
  build: { outDir: '../backend/public', emptyOutDir: true },
  server: {
    port: 5173,
    proxy: {
      '/api': 'http://localhost:8080',
      '/ws': { target: 'ws://localhost:8080', ws: true },
    },
  },
});
