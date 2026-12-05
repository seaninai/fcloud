import { defineConfig } from 'vitest/config';

// 组件 / 表单校验的单元测试用 jsdom 跑
export default defineConfig({
  test: {
    environment: 'jsdom',
    include: ['src/**/*.test.{ts,tsx}'],
    globals: false,
  },
});
