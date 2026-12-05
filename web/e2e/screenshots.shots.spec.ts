// 截图用例（issue #41）：给「e2e 确实跑在真界面上」留视觉证据。
//
// 与 workbench.spec.ts 的区别：这里**不做断言**，只按业务流程走一遍并截图，
// 产物落到 .shots/（已 git/info/exclude，不进仓库）。CI 不跑这个文件
// （playwright.config.ts 的 testIgnore 已排除 *.shots.spec.ts）。
import { test } from '@playwright/test';
import { E2E_ACCOUNT_PASSWORD, E2E_INVITE_CODE } from './stack.js';
import { ensureSidebar, login, register, workbench } from './selectors.js';

const shots = process.env.E2E_SHOT_DIR ?? '../.shots';

test('截图：工作台主流程', async ({ page }, testInfo) => {
  const project = testInfo.project.name;
  const email = `shot-${project}-${Date.now().toString(36)}@example.com`;

  await page.goto('/register');
  await register.code(page).fill(E2E_INVITE_CODE);
  await register.email(page).fill(email);
  await register.password(page).fill(E2E_ACCOUNT_PASSWORD);
  await register.confirm(page).fill(E2E_ACCOUNT_PASSWORD);
  await register.submit(page).click();
  await page.waitForURL(/\/app/);
  await page.waitForTimeout(400);
  await page.screenshot({ path: `${shots}/e2e-${project}-01-empty.png` });

  // 模板选择器（role=dialog）。
  await workbench.templateButton(page).click();
  await workbench.templateDialog(page).waitFor();
  await page.waitForTimeout(250);
  await page.screenshot({ path: `${shots}/e2e-${project}-02-templates.png` });

  // 视频标签（issue #79）：4 个视频模板 + 就地播放的演示片。
  await workbench.templateTab(page, '视频').click();
  await page.waitForTimeout(400);
  await page.screenshot({ path: `${shots}/e2e-${project}-03-video-templates.png` });
  await workbench.demoPlay(page, '竖屏产品宣传').click();
  await workbench.demoVideo(page, '竖屏产品宣传').waitFor();
  await page.waitForTimeout(800);
  await page.screenshot({ path: `${shots}/e2e-${project}-03b-video-demo.png` });
  await workbench.templateDialog(page).getByRole('button', { name: '返回模板' }).click();

  // 横屏演示（数据动画）：确认 16:9 的片子也没被裁切
  await workbench.demoPlay(page, '数据动画').click();
  await workbench.demoVideo(page, '数据动画').waitFor();
  await page.waitForTimeout(5000);
  await page.screenshot({ path: `${shots}/e2e-${project}-03c-video-landscape.png` });
  await workbench.templateDialog(page).getByRole('button', { name: '返回模板' }).click();
  await workbench.closeTemplate(page).click();


  // 发一句话：第一次发送时才建会话。
  await workbench.prompt(page).fill('做一个咖啡馆介绍页，暖色调，带菜单');
  await workbench.submitButton(page).click();

  // 运行中：任务区已出现、任务还没结束。
  await workbench.taskRegion(page).first().waitFor();
  await page.waitForTimeout(900);
  await page.screenshot({ path: `${shots}/e2e-${project}-04-running.png` });

  // 完成：Worked for 折叠行 + 成果卡。
  await workbench.status(page, '已完成').first().waitFor({ timeout: 90_000 });
  await page.waitForTimeout(300);
  await page.screenshot({ path: `${shots}/e2e-${project}-05-done.png` });

  // 展开过程记录（Worked for …）。
  await workbench.workedButton(page).click();
  await page.waitForTimeout(250);
  await page.screenshot({ path: `${shots}/e2e-${project}-06-worked.png` });

  // 预览面板。
  await workbench.previewButton(page).click();
  await workbench.previewFrame(page).waitFor({ timeout: 30_000 });
  await page.waitForTimeout(500);
  await page.screenshot({ path: `${shots}/e2e-${project}-07-preview.png` });
  await workbench.closePreview(page).click();

  // 登录页（顺带覆盖未登录态）。
  await ensureSidebar(page);
  await workbench.logout(page).click();
  await page.waitForURL(/\/login/);
  await page.screenshot({ path: `${shots}/e2e-${project}-08-login.png` });

  await login.email(page).fill(email);
  await login.password(page).fill(E2E_ACCOUNT_PASSWORD);
  await login.submit(page).click();
  await page.waitForURL(/\/app/);
});
