import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

// 开发时把 /api 代理到本地 api（默认 8000，可用 VITE_API_TARGET 覆盖），
// 前端代码里一律用相对路径 /api；线上由宿主机 nginx 把 /api 转发到 api Service。
//
// 端口同样可以用 VITE_PORT 覆盖：Playwright 的 e2e 用 15173，避免和开发栈的 5173 撞车
// （e2e 可以与 dev 栈同时跑，见 web/e2e/env.ts 的端口表）。
export default defineConfig({
  plugins: [react(), tailwindcss()],
  // 产物要挂在与控制台同源的 /app 之类路径下也能用，但不能影响 /api：
  // 这里保持默认绝对路径（静态托管由维护者在 #10 做，届时按部署路径调整）。
  server: {
    port: Number(process.env.VITE_PORT) || 5173,
    proxy: {
      '/api': { target: process.env.VITE_API_TARGET ?? 'http://127.0.0.1:8000', changeOrigin: false },
    },
  },
});
