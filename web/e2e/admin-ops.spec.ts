// 管理后台「重活统计」页的 e2e。
//
// 只测这一页存在的关键点（不做完整后台巡测）：
//   1. 管理员能进 /admin，切到「重活统计」tab
//   2. 按 kind 的统计表在（五个 kind 的行都在，列齐全）
//   3. 令牌面板显示「未启用」（e2e 栈不开 HEAVY_TOKEN_ENABLED，这正是线上默认状态）
//   4. 第二条用例直接打接口，确认开关关闭时 api 如实返回 enabled:false
//      —— 覆盖「api 与 worker 读同一个 HEAVY_TOKEN_ENABLED」这条约定
//
// 管理员账号：web/e2e/seed.ts 在每次运行开始时建（随机密码，只在本次临时库里有效）。
// 选择器只用 role / 文本，与其它 spec 同一套约定。
import { expect, test } from '@playwright/test';
import { E2E_ADMIN_EMAIL, E2E_ADMIN_PASSWORD, getApiOrigin } from './stack.js';
import { login } from './selectors.js';

/** 五个重活的展示名（与 web/src/admin-api.ts 的 OP_KIND_LABELS 一致）。 */
const KIND_LABELS = ['浏览器验收', '文档验收', '视频验收', '视频渲染', '重命令'];

test.describe('管理后台：重活统计', () => {
  test('管理员登录 → 切到重活统计 → 统计表与令牌面板都在', async ({ page }) => {
    await test.step('用管理员账号登录', async () => {
      await page.goto('/login');
      await login.email(page).fill(E2E_ADMIN_EMAIL);
      await login.password(page).fill(E2E_ADMIN_PASSWORD);
      await login.submit(page).click();
      // 普通用户登录后进 /app；管理员也一样，再从侧栏进后台。
      await expect(page).toHaveURL(/\/app/, { timeout: 30_000 });
    });

    await test.step('进入 /admin', async () => {
      // 后台入口：直接导航（/admin 只校验角色，不需要从界面点进去）。
      await page.goto('/admin');
      await expect(page.getByRole('heading', { name: '管理后台' })).toBeVisible({ timeout: 30_000 });
    });

    await test.step('切到「重活统计」', async () => {
      await page.getByRole('button', { name: '重活统计' }).click();
      await expect(page.getByRole('heading', { name: '按 kind 的实测占用（近 7 天）' })).toBeVisible();
    });

    await test.step('统计表：五个 kind 都在，列齐全', async () => {
      // 后端按全部 5 个 kind 输出（没样本的 count=0），所以五行一定都在。
      for (const label of KIND_LABELS) {
        await expect(page.getByRole('cell', { name: label, exact: true })).toBeVisible();
      }
      // 八列的表头（与概览卡片的表同源）
      for (const header of ['重活', '次数', 'CPU 平均', 'CPU P90', '峰值平均', '峰值 P90', '用时平均', '用时 P90']) {
        await expect(page.getByRole('columnheader', { name: header, exact: true })).toBeVisible();
      }
    });

    await test.step('令牌面板：e2e 没开开关 → 显示「未启用」', async () => {
      // 这条很重要：开关关着时不能显示「0 / 3 份在用」（那会让人以为限流生效了）。
      await expect(page.getByRole('heading', { name: '当前令牌' })).toBeVisible();
      await expect(page.getByText(/未启用（HEAVY_TOKEN_ENABLED 没打开）/)).toBeVisible();
      await expect(page.getByText('已用份额')).toHaveCount(0);
    });
  });

  test('开关关闭时 /api/admin/heavy-tokens 如实返回 enabled:false', async ({ request }) => {
    // 先用管理员登录拿 Cookie，再直接读接口 —— 覆盖「api 与 worker 读同一个
    // HEAVY_TOKEN_ENABLED」这条约定：e2e 栈没设它，所以这里必须是 false。
    const origin = getApiOrigin();
    const loginRes = await request.post(new URL('/api/auth/login', origin).href, {
      data: { email: E2E_ADMIN_EMAIL, password: E2E_ADMIN_PASSWORD },
    });
    expect(loginRes.status()).toBe(200);

    const res = await request.get(new URL('/api/admin/heavy-tokens', origin).href);
    expect(res.status()).toBe(200);
    expect(await res.json()).toEqual({ enabled: false, total: null, used: null, queued: null });
  });
});
