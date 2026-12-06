// 集成测试配置：只匹配 *.int.test.ts（要 Docker / 真网络）。
// CI 的 e2e job 会显式跑 document / slides / xlsx-helper / video 这几个 int 文件；
// 本地全跑：npm run -w worker test:int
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
