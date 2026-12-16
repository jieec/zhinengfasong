import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';
import path from 'node:path';

export default defineConfig({
  plugins: [vue()],
  publicDir: 'public',
  build: {
    outDir: path.resolve(__dirname, '../public'),
    // 构建前请先清理 ../public/assets 与 ../public/index.html（见 README），避免旧哈希产物堆积
    emptyOutDir: false,
    assetsDir: 'assets',
    chunkSizeWarningLimit: 1600,
  },
  server: {
    port: 5173,
    proxy: {
      '/api': 'http://localhost:8787',
      '/s': 'http://localhost:8787',
    },
  },
});
