// 完整链路 e2e（issue #41 A）。
//
// 一条用例覆盖 issue 列出的全部步骤，桌面 1440 与手机 390 跑**同一份**代码：
//   注册（邀请码）→ 登出 → 登录 → 进 /app → 新对话 → 发一句话
//   → 用户消息立即出现（此时任务还没结束）→ SSE 步骤行出现 → 完成出成果卡
//   → 打开预览 → 第二轮追问 → 停止运行中的任务 → 登出
//
// 稳定性设计：
//   - 后端是**真的** api + **真的** worker，只有模型换成脚本化的假模型
//     （worker/src/llm/fake.ts，NODE_ENV=test 才启用，每轮固定延迟 800ms）。
//   - 每条断言都等**可观测信号**（按钮出现 / 文案变化 / 网络响应），不写固定 sleep。
//   - 账号按 project 名 + 随机后缀生成：CI retries 与本地重跑都不会撞「邮箱已注册」。
//   - 选择器全部来自 selectors.ts，只用 role / label / 文本。
//   - 和桌面端一样没有产物类型选择：发送只带文本，要不要动手由模型判断（#43）。
import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { E2E_ACCOUNT_PASSWORD, E2E_INVITE_CODE, getApiOrigin } from './stack.js';
import { conversationItem, ensureSidebar, login, register, stepText, workbench } from './selectors.js';

/**
 * 每个 project 用自己的账号前缀，避免 desktop / mobile 互相踩。
 * UUID 只用于「让邮箱唯一」，不承担任何安全职责。
 */
function uniqueEmail(prefix: string): string {
  return `${prefix}-${randomUUID().slice(0, 8)}@example.com`;
}

/** 第一条任务描述：界面会拿前 24 字当会话标题。 */
const FIRST_PROMPT = '做一个咖啡馆介绍页，暖色调，带菜单';

test.describe('工作台完整链路', () => {
  test('注册 → 登录 → 发任务 → SSE → 成果卡 → 预览 → 第二轮 → 停止 → 登出', async ({ page, request }, testInfo) => {
    const email = uniqueEmail(testInfo.project.name);

    await test.step('注册（邀请码）', async () => {
      await page.goto('/register');
      await register.code(page).fill(E2E_INVITE_CODE);
      await register.email(page).fill(email);
      await register.password(page).fill(E2E_ACCOUNT_PASSWORD);
      await register.confirm(page).fill(E2E_ACCOUNT_PASSWORD);
      await register.submit(page).click();
      // 注册成功直接进 /app：进来就是草稿态（输入框可用），会话要等第一次发送才建。
      await expect(page).toHaveURL(/\/app/, { timeout: 30_000 });
      await expect(workbench.prompt(page)).toBeEnabled();
    });

    await test.step('登出', async () => {
      // 登出在侧栏底部账号行；手机要先打开抽屉。
      await ensureSidebar(page);
      await workbench.logout(page).click();
      await expect(page).toHaveURL(/\/login/);
      // 登出后 me 必须 401（不只是前端跳走）。
      const me = await request.get(new URL('/api/me', getApiOrigin()).href);
      expect(me.status()).toBe(401);
    });

    await test.step('登录', async () => {
      await login.email(page).fill(email);
      await login.password(page).fill(E2E_ACCOUNT_PASSWORD);
      await login.submit(page).click();
      await expect(page).toHaveURL(/\/app/, { timeout: 30_000 });
      await expect(workbench.prompt(page)).toBeEnabled();
    });

    await test.step('先发「你好」：只回复，不建任务（issue #43 对话优先）', async () => {
      // 和桌面端一样不选类型 → 后端走对话回合 → 假模型只回文字，不起沙箱。
      await workbench.prompt(page).fill('你好');
      const helloResponse = page.waitForResponse(
        (response) => response.url().includes('/messages') && response.request().method() === 'POST',
      );
      await workbench.submitButton(page).click();
      const response = await helloResponse;
      expect(response.status()).toBe(202);
      const body = (await response.json()) as { turn?: { id: string; taskId: string | null }; task?: unknown };
      // 返回的是 turn（不是 task）：这轮不该有任务
      expect(body.task).toBeUndefined();
      expect(body.turn?.taskId ?? null).toBeNull();

      // 关键：没有任务区、没有停止按钮、没有成果卡 → 真的没起沙箱
      await expect(workbench.taskRegion(page)).toHaveCount(0, { timeout: 30_000 });
      await expect(workbench.stop(page)).toHaveCount(0);
      await expect(workbench.previewButton(page)).toHaveCount(0);
    });

    await test.step('新对话并发送第一条（说「做一个…网站」，模型调 build 建任务）', async () => {
      await ensureSidebar(page);
      await workbench.newTask(page).click();
      await expect(workbench.draftHeading(page)).toBeVisible();
      await expect(workbench.prompt(page)).toBeEnabled();

      await workbench.prompt(page).fill(FIRST_PROMPT);

      // 没有类型 → 202 只带对话回合；任务由回合里的 build 调用异步建出来（#43），
      // 所以这里拿不到 taskId，等成果卡出来再从「打开」链接里取。
      const responsePromise = page.waitForResponse(
        (response) => response.url().includes('/messages') && response.request().method() === 'POST',
      );
      await workbench.submitButton(page).click();
      const response = await responsePromise;
      expect(response.status()).toBe(202);
      const body = (await response.json()) as { task?: unknown; turn?: { id: string } };
      expect(body.task).toBeUndefined();
      expect(body.turn?.id).toMatch(/^[0-9a-z]{26}$/);
    });

    await test.step('用户消息立即出现，且任务仍在运行', async () => {
      // 「立即」= 用户消息出现时任务还没结束。停止按钮可见就是最直接的证据
      // （任务一结束它就会消失），比看状态文案更不容易被快照 / 竞态骗过去。
      await expect(page.getByLabel('你的消息').first()).toBeVisible();
      await expect(workbench.stop(page)).toBeVisible();
    });

    await test.step('收到 SSE 步骤行', async () => {
      // step 事件来自 worker（「第 N 轮：思考中」「调用工具 write_file」），
      // 属于后端文案，不随 UI 重写变化。只断言「有步骤行」，不断言具体轮数。
      const region = workbench.taskRegion(page).first();
      await expect(region).toBeVisible();
      await expect(region.getByText(stepText).first()).toBeVisible({ timeout: 30_000 });
    });

    await test.step('任务完成，出成果卡与产物链接', async () => {
      await expect(workbench.status(page, '已完成').first()).toBeVisible({ timeout: 60_000 });
      // 完成后出现折叠按钮，文案是「Worked for 6.1s」。
      await expect(workbench.workedButton(page)).toBeVisible();
      // 成果卡：「预览」开面板，「打开」是新窗口链接，href 指向本次任务目录。
      await expect(workbench.previewButton(page)).toBeVisible();
      await expect(workbench.openButton(page)).toHaveAttribute('href', /\/p\/[0-9a-z]{26}\//);
      // 验收结论（「FinalCheck 验收通过」或「已上线」）。
      await expect(workbench.artifactVerdict(page)).toBeVisible();
    });

    await test.step('打开产物预览', async () => {
      await workbench.previewButton(page).click();
      await expect(workbench.previewPane(page)).toBeVisible();
      // 预览里是跨源 iframe（本地 files nginx）：只断言它出现，
      // 不去等 iframe 内部内容——那会把测试绑死在本机文件服务上。
      await expect(workbench.previewFrame(page)).toBeVisible({ timeout: 30_000 });
      // 手机上是覆盖层，不收起会挡住输入框；桌面顺手收起也更接近真实操作。
      await workbench.closePreview(page).click();
      await expect(workbench.previewFrame(page)).toHaveCount(0);
    });

    await test.step('第二轮追问', async () => {
      // 没有类型选择：要不要动手由模型判断。假模型看到「网页」会调 build。
      await workbench.prompt(page).fill('把网页标题改成「转角咖啡馆」');
      const responsePromise = page.waitForResponse(
        (response) => response.url().includes('/messages') && response.request().method() === 'POST',
      );
      await workbench.submitButton(page).click();
      expect((await responsePromise).status()).toBe(202);
      // 第一轮的消息与卡片必须还在（merge 语义），第二轮出现新的任务区。
      await expect(page.getByLabel('你的消息')).toHaveCount(2);
      await expect(workbench.taskRegion(page)).toHaveCount(2);
      // 等第二轮也完成再发「停止」用例：每用户最多 2 个并发任务（LIMITS.maxRunningPerUser），
      // 不等它结束就发第三条会被限流成 429，那样测试会偶发失败。
      await expect(workbench.status(page, '已完成')).toHaveCount(2, { timeout: 60_000 });
    });

    await test.step('停止运行中的任务', async () => {
      // 「slow 任务」会进入每轮 sleep 的假模型分支，跑得够久，能稳定点到停止。
      await expect(workbench.prompt(page)).toBeEnabled();
      // 「做一个网页」让假模型调 build；brief 里带 slow，worker 假模型走慢速分支
      await workbench.prompt(page).fill('做一个网页 slow 任务');
      await workbench.submitButton(page).click();

      // 运行时同一个按钮改叫「停止」。
      await expect(workbench.stop(page)).toBeVisible({ timeout: 30_000 });
      const cancelPromise = page.waitForResponse(
        (response) => response.url().includes('/cancel') && response.request().method() === 'POST',
      );
      await workbench.stop(page).click();
      expect((await cancelPromise).ok()).toBe(true);

      // 断言限定在**最后一张任务区**（就是刚发的这条）。
      const lastTask = workbench.taskRegion(page).last();
      // 取消是异步生效的（worker 在下一轮检查点才停），但要能在 30s 内看到结果。
      await expect(lastTask.getByRole('status').filter({ hasText: '已取消' })).toBeVisible({ timeout: 30_000 });
      await expect(lastTask.getByRole('button', { name: '停止' })).toHaveCount(0);
    });

    await test.step('登出', async () => {
      await ensureSidebar(page);
      await workbench.logout(page).click();
      await expect(page).toHaveURL(/\/login/);
      const me = await request.get(new URL('/api/me', getApiOrigin()).href);
      expect(me.status()).toBe(401);
    });
  });

  /**
   * 第二条：模板选择器（role=dialog「选择模板」）能打开、能选类型、能关掉。
   * 顺便验证「空态标题」与「草稿标题」这两个新界面标记。
   */
  test('模板选择器可以打开并关闭', async ({ page }, testInfo) => {
    const email = uniqueEmail(`template-${testInfo.project.name}`);

    await page.goto('/register');
    await register.code(page).fill(E2E_INVITE_CODE);
    await register.email(page).fill(email);
    await register.password(page).fill(E2E_ACCOUNT_PASSWORD);
    await register.confirm(page).fill(E2E_ACCOUNT_PASSWORD);
    await register.submit(page).click();
    await expect(page).toHaveURL(/\/app/, { timeout: 30_000 });

    await ensureSidebar(page);
    await workbench.newTask(page).click();
    await expect(workbench.emptyHeading(page)).toBeVisible();

    // 打开模板选择器：对话框出现，里面按产物类型分 tab。
    await workbench.templateButton(page).click();
    await expect(workbench.templateDialog(page)).toBeVisible();
    await expect(workbench.templateTab(page, '网页')).toBeVisible();
    // 3.26.2：六个产物类型标签，小游戏紧跟网页
    expect(await workbench.templateDialog(page).getByRole('tab').allTextContents()).toEqual([
      '网页', '小游戏', 'PPT', '视频', '文档', '表格',
    ]);

    // 视频标签（#79）：模板数量会随版本增减（2026-12 从 4 个扩到 8 个），
    // 这里只断言「至少 4 个、每张都带使用模板按钮」，不写死具体数字，
    // 否则每次加模板都要改这条 e2e。演示仍然是就地播放的 <video controls>，不是 iframe。
    await workbench.templateTab(page, '视频').click();
    const cards = workbench.templateDialog(page).getByRole('button', { name: /^使用模板：/ });
    await expect(cards.first()).toBeVisible();
    expect(await cards.count()).toBeGreaterThanOrEqual(4);
    await workbench.demoPlay(page, '竖屏产品宣传').click();
    const video = workbench.demoVideo(page, '竖屏产品宣传');
    await expect(video).toBeVisible();
    expect(await video.evaluate((el) => el.tagName)).toBe('VIDEO');
    expect(await video.getAttribute('src')).toBe('/templates/video-promo-vertical.mp4');
    expect(await workbench.templateDialog(page).locator('iframe').count()).toBe(0);
    // 播放器能收起来，回到模板列表（卡片数量不变）
    await workbench.templateDialog(page).getByRole('button', { name: '返回模板' }).click();
    await expect(cards.first()).toBeVisible();
    expect(await cards.count()).toBeGreaterThanOrEqual(4);

    // 关掉后对话框消失，输入框仍然可用。
    await workbench.closeTemplate(page).click();
    await expect(workbench.templateDialog(page)).toHaveCount(0);
    await expect(workbench.prompt(page)).toBeEnabled();
  });

  /**
   * 第三条：刷新后登录态（HttpOnly cookie）、会话列表与消息都还在。
   * 这条能抓到「会话列表接口挂了但主流程还能跑」这类回归。
   */
  test('刷新后登录态、会话列表与消息仍在', async ({ page }, testInfo) => {
    const email = uniqueEmail(`session-${testInfo.project.name}`);

    await page.goto('/register');
    await register.code(page).fill(E2E_INVITE_CODE);
    await register.email(page).fill(email);
    await register.password(page).fill(E2E_ACCOUNT_PASSWORD);
    await register.confirm(page).fill(E2E_ACCOUNT_PASSWORD);
    await register.submit(page).click();
    await expect(page).toHaveURL(/\/app/, { timeout: 30_000 });

    await ensureSidebar(page);
    await workbench.newTask(page).click();
    await expect(workbench.prompt(page)).toBeEnabled();
    await workbench.prompt(page).fill('刷新测试');
    await workbench.submitButton(page).click();
    await expect(page.getByLabel('你的消息').first()).toBeVisible();

    await page.reload();
    await expect(workbench.prompt(page)).toBeEnabled();
    await expect(page.getByLabel('你的消息').first()).toBeVisible();

    // 会话标题取描述前 24 字，所以是「刷新测试」本身。
    // 手机宽度下会话列表在抽屉里；桌面直接看侧栏。
    await ensureSidebar(page);
    await expect(conversationItem(page, '刷新测试')).toBeVisible();
  });
});
