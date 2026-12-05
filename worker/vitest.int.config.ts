// 集成测试配置：只匹配 *.int.test.ts（要 Docker / 真网络），CI 不跑。
// 本地：npm run -w worker test:int
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['src/**/*.int.test.ts'],
    testTimeout: 120_000,
    hookTimeout: 120_000,
    pool: 'forks',
    poolOptions: { forks: { singleFork: true } },
  },
});
