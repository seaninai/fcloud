// Playwright 配置（issue #41）。
//
// 两个 project 跑同一份 spec：
//   desktop 1440×900、mobile 390×844（iPhone 14 视口附近），都走同一个 Chromium。
// 覆盖主流宽度，又不引入 WebKit / Firefox 的额外下载与不稳定因素。
//
// 稳定性约定（CI 要能反复跑绿）：
//   - retries：CI 上 2 次、本地 0 次；靠重试掩盖问题不算数，所以本地必须连续 3 次全绿。
//   - workers=1：e2e 里的账号 / 会话是共享的 MySQL 数据，并行跑会互相干扰。
//   - trace / screenshot / video 只在失败时保留，产物目录已 gitignore，不进仓库。
import { defineConfig, devices } from '@playwright/test';
import { WEB_URL } from './e2e/env.js';

export default defineConfig({
  testDir: './e2e',
  // 截图用例（*.shots.spec.ts）只用于本地留证据，不做断言，CI 不跑。
  testIgnore: process.env.CI ? ['**/*.shots.spec.ts'] : [],
  // 用例本身会起 api / worker / vite（见 globalSetup），所以不配 webServer。
  fullyParallel: false,
  workers: 1,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 0,
  timeout: 90_000,
  expect: { timeout: 20_000 },
  reporter: process.env.CI
    ? [['list'], ['html', { open: 'never', outputFolder: 'playwright-report' }]]
    : [['list']],
  outputDir: 'test-results',
  use: {
    baseURL: WEB_URL,
    // 3.6.0 起没选过语言时按浏览器语言显示；e2e 的选择器是中文文案，固定成中文浏览器
    locale: 'zh-CN',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    video: 'retain-on-failure',
    actionTimeout: 15_000,
    navigationTimeout: 30_000,
  },
  globalSetup: './e2e/global-setup.ts',
  globalTeardown: './e2e/global-teardown.ts',
  projects: [
    {
      name: 'desktop',
      use: { ...devices['Desktop Chrome'], viewport: { width: 1440, height: 900 } },
    },
    {
      name: 'mobile',
      use: {
        ...devices['Pixel 7'],
        // 390×844：手机实测里用户报的宽度，页面在 375～430 都要能用。
        viewport: { width: 390, height: 844 },
      },
    },
  ],
});
