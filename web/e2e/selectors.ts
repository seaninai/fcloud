// e2e 的选择器集中在这里（issue #41 明确要求：**只用 role / label / 文本**，不依赖 class）。
//
// 为什么集中：维护者在持续重写 /app 的界面。UI 一改，只有这个文件需要跟着改；
// spec 里不出现任何文案或结构假设。改 UI 时请只动这个文件。
//
// 反例（不要写）：page.locator('.wb-a.failed')、page.getByTestId('send')、page.locator('#composer')。
import { expect, type Locator, type Page } from '@playwright/test';

/** 可见性过滤：同一文案可能同时存在于侧栏与浮层，只取当前可见的那个。 */
const visible = (locator: Locator): Locator => locator.filter({ visible: true }).first();

/** 注册页。 */
export const register = {
  code: (page: Page): Locator => page.getByLabel('邀请码'),
  email: (page: Page): Locator => page.getByLabel('邮箱'),
  password: (page: Page): Locator => page.getByLabel('密码', { exact: true }),
  confirm: (page: Page): Locator => page.getByLabel('确认密码'),
  submit: (page: Page): Locator => page.getByRole('button', { name: '注册', exact: true }),
};

/** 登录页。 */
export const login = {
  email: (page: Page): Locator => page.getByLabel('邮箱'),
  password: (page: Page): Locator => page.getByLabel('密码'),
  submit: (page: Page): Locator => page.getByRole('button', { name: '登录', exact: true }),
};

/**
 * 工作台（当前界面：sidebar「新对话」+ 模板选择器；和桌面端一样没有产物类型模式）。
 *
 * 关键交互：
 *   - 「新对话」只切草稿态；**第一次发送时才建会话**，标题取描述前 24 字。
 *   - 输入框 aria-label 是「消息」。
 *   - 发送不带类型，由模型判断要不要动手（#43）；e2e 的假模型会对「做一个…」调 build。
 *   - 运行中与空闲是**同一个按钮**：空闲「发送」，运行中「停止」/「正在停止…」。
 *   - 状态在任务区内以 role=status 的文本出现（排队中 / 运行中 / 已完成 / 已取消…）。
 *   - 完成后的折叠按钮文字形如「Worked for 6.1s」。
 *   - 成果卡有「预览」（开右侧面板）与「打开」（新窗口）。
 */
export const workbench = {
  /** 侧栏整块（aside aria-label「侧栏」）。桌面常驻，手机是抽屉。 */
  sidebar: (page: Page): Locator => page.getByRole('complementary', { name: '侧栏' }),

  /** 「新对话」：切到草稿态（不建会话）。手机在抽屉里，用前先 ensureSidebar。 */
  newTask: (page: Page): Locator => visible(page.getByRole('button', { name: '新对话' })),

  /** 草稿态的页面标题（h1「新对话」）。 */
  draftHeading: (page: Page): Locator => page.getByRole('heading', { name: '新对话', level: 1 }),

  /** 空态标题「有什么可以帮你？」。 */
  emptyHeading: (page: Page): Locator => page.getByRole('heading', { name: '有什么可以帮你？' }),

  /** 会话列表（侧栏；手机上在抽屉里）。 */
  conversationList: (page: Page): Locator => page.getByRole('navigation', { name: '会话列表' }),

  /** 手机端打开侧栏抽屉。 */
  openSessions: (page: Page): Locator => visible(page.getByRole('button', { name: '打开会话列表' })),

  /** 登出（侧栏底部账号行）。 */
  logout: (page: Page): Locator => visible(page.getByRole('button', { name: '登出' })),

  /**
   * 输入框（aria-label「消息」）。
   * 必须 exact：不加的话还会匹配到「你的消息」「复制这条消息」等，触发 strict mode 违规。
   */
  prompt: (page: Page): Locator => page.getByLabel('消息', { exact: true }),

  /**
   * 主按钮：空闲「发送」，运行中「停止」，点下后短暂「正在停止…」。
   * 用正则一次覆盖三种状态；要判断当前处在哪种状态请用 send / stop。
   */
  submitButton: (page: Page): Locator => page.getByRole('button', { name: /^(发送|停止|正在停止…)$/ }),

  /** 空闲态：发送按钮。 */
  send: (page: Page): Locator => page.getByRole('button', { name: '发送', exact: true }),

  /** 运行中才会出现的「停止」——它可见就意味着任务还没结束。 */
  stop: (page: Page): Locator => visible(page.getByRole('button', { name: '停止', exact: true })),



  /** 「模板」按钮与模板选择器（role=dialog「选择模板」）。 */
  templateButton: (page: Page): Locator => page.getByRole('button', { name: '模板', exact: true }),
  templateDialog: (page: Page): Locator => page.getByRole('dialog', { name: '选择模板' }),
  closeTemplate: (page: Page): Locator => visible(page.getByRole('button', { name: '关闭模板' })),

  /** 模板选择器里的产物类型标签（网页 / PPT / 视频 / 文档 / 表格，#79 加了「视频」）。 */
  templateTab: (page: Page, name: string): Locator =>
    page.getByRole('dialog', { name: '选择模板' }).getByRole('tab', { name, exact: true }),

  /** 「看演示」：网页 / PPT 是新窗口链接，视频模板是就地播放按钮（#79）。 */
  demoLink: (page: Page, template: string): Locator => page.getByRole('link', { name: `看演示：${template}（新窗口）` }),
  demoPlay: (page: Page, template: string): Locator => page.getByRole('button', { name: `看演示：${template}` }),

  /** 视频演示播放器（<video controls>，不是 iframe）。 */
  demoVideo: (page: Page, template: string): Locator => page.getByLabel(`演示：${template}`),

  /** 任务区（section aria-label 形如「网站任务进度」）。 */
  taskRegion: (page: Page): Locator => page.getByRole('region', { name: /任务进度$/ }),

  /** 任务状态文本（role=status 在任务区内：排队中 / 运行中 / 已完成 / 已取消…）。 */
  status: (page: Page, name: string): Locator => page.getByRole('status').filter({ hasText: name }),

  /** 完成后的折叠按钮：「Worked for 6.1s」。 */
  workedButton: (page: Page): Locator => visible(page.getByRole('button', { name: /^Worked for / })),

  /** 成果卡按钮。 */
  previewButton: (page: Page): Locator => visible(page.getByRole('button', { name: '预览', exact: true })),
  openButton: (page: Page): Locator => visible(page.getByRole('link', { name: '打开', exact: true })),

  /**
   * 成果卡底部的验收结论。
   * 现在有两种文案：「FinalCheck 验收通过」（构建 + 自检）与「已上线」（直接上线）。
   * 用正则一起覆盖，不把测试绑在某一种上。
   */
  artifactVerdict: (page: Page): Locator => page.getByText(/FinalCheck 验收通过|已上线/).first(),

  /** 预览面板（aside aria-label「产物预览」）。 */
  previewPane: (page: Page): Locator => page.getByRole('complementary', { name: '产物预览' }),
  /** 预览里的产物 iframe（title 形如「网站产物预览」）。 */
  previewFrame: (page: Page): Locator => page.getByTitle(/产物预览$/),
  /**
   * 收起预览。
   * 注意：手机上顶栏那个同名按钮在 .wb-main（z-index 1），会被全屏遮罩
   * （.wb-scrim, z-index 55）盖住点不到——所以要点**面板内部**的那个。
   */
  closePreview: (page: Page): Locator =>
    page.getByRole('complementary', { name: '产物预览' }).getByRole('button', { name: '收起产物预览' }),
};

/**
 * worker 发出的步骤文案（来自 SSE 的 step 事件，属于后端，不随 UI 重写变化）：
 *   「第 N 轮：思考中」 / 「调用工具 <name>」
 */
// 时间线照桌面端：「思考中 / 调用工具」这类过程 step 不单独成行（#50），
// 能看到的是工具行标签（Write / Read…）或底部活动行（Thinking… / Working…）。
export const stepText = /^(Write|Edit|Read|List|Search|Terminal|Browser|Thought|Step)$|Thinking…|Working…|Calling |Writing /;

/** 侧栏里的会话标题。标题取任务描述前 24 字，所以按前缀匹配。 */
export const conversationItem = (page: Page, titlePrefix: string): Locator =>
  page
    .getByRole('navigation', { name: '会话列表' })
    .getByRole('button', { name: new RegExp(`^${titlePrefix}`) });

/**
 * 保证侧栏可见。
 * 桌面（>820px）侧栏常驻；手机是抽屉，默认 translateX(-102%) + visibility:hidden，
 * 需要先点「打开会话列表」。凡是侧栏里的元素（新对话 / 会话列表 / 登出）都先调用它。
 *
 * 不能直接用 isVisible()：它只查当前快照，页面刚 reload 时按钮还没渲染，
 * 会误判成「桌面」然后死等不可见的侧栏。先等「抽屉按钮或侧栏」任一个出现。
 */
export async function ensureSidebar(page: Page): Promise<void> {
  const menu = page.getByRole('button', { name: '打开会话列表' });
  const sidebar = workbench.sidebar(page);
  await expect(menu.or(sidebar)).toBeVisible({ timeout: 30_000 });
  if (await menu.isVisible()) await menu.click();
  await expect(sidebar).toBeVisible();
}

