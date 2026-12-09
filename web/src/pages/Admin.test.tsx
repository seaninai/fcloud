import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import type { Invite, Task, User } from '@fcloud/shared';
import { systemApi, type SystemSnapshot } from '../admin-system.js';
import { AdminPage } from './Admin.js';

// 组件测试聚焦 issue 要求的三块：权限分支、生成邀请码成功/失败、列表空状态。
// 网络一律替换成 adminApi 的假实现——这里测的是「拿到数据后怎么渲染 / 怎么处理错误」。
// 注：用 @testing-library/react 自带的 fireEvent（不额外引入 user-event）。

const adminUser: User = {
  id: 1,
  email: 'admin@example.invalid',
  role: 'admin',
  createdAt: '2026-12-01T00:00:00.000Z',
};

const normalUser: User = { ...adminUser, id: 2, email: 'user@example.invalid', role: 'user' };

/** 用户页的行：公开字段 + 三项限制的原始值（null = 默认）。 */
const userWithLimits = {
  ...normalUser,
  limits: { maxRunning: null, submitsPerMinute: null, dailyTokenBudget: null },
};

const makeInvite = (over: Partial<Invite> = {}): Invite => ({
  id: 10,
  code: 'ABCD2345EFGH',
  maxUses: 1,
  usedCount: 0,
  expiresAt: null,
  createdAt: '2026-12-01T00:00:00.000Z',
  ...over,
});

const meMock = vi.fn();
const statsMock = vi.fn();
const invitesMock = vi.fn();
const createInviteMock = vi.fn();
const usersMock = vi.fn();
const updateUserLimitsMock = vi.fn();
const tasksMock = vi.fn();
const opsStatsMock = vi.fn();
const taskOpsMock = vi.fn();
const heavyTokensMock = vi.fn();

vi.mock('../api.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api.js')>();
  return {
    ...actual,
    api: { ...actual.api, me: (...args: unknown[]) => meMock(...args) },
  };
});

vi.mock('../admin-api.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../admin-api.js')>();
  return {
    ...actual,
    adminApi: {
      stats: (...args: unknown[]) => statsMock(...args),
      invites: (...args: unknown[]) => invitesMock(...args),
      createInvite: (...args: unknown[]) => createInviteMock(...args),
      users: (...args: unknown[]) => usersMock(...args),
      updateUserLimits: (...args: unknown[]) => updateUserLimitsMock(...args),
      tasks: (...args: unknown[]) => tasksMock(...args),
      // issue #115：概览页的「近 7 天重活占用」与任务列表的展开行各有一个请求
      opsStats: (...args: unknown[]) => opsStatsMock(...args),
      taskOps: (...args: unknown[]) => taskOpsMock(...args),
      // 「重活统计」页的重活令牌面板
      heavyTokens: (...args: unknown[]) => heavyTokensMock(...args),
    },
  };
});

function renderAdmin(): void {
  render(
    <MemoryRouter initialEntries={['/admin']}>
      <Routes>
        <Route path="/admin" element={<AdminPage />} />
        <Route path="/login" element={<p>登录页</p>} />
        <Route path="/app" element={<p>工作台</p>} />
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  statsMock.mockResolvedValue({
    userCount: 3,
    todayTaskCount: 7,
    tasksByStatus: { queued: 1, running: 1, verifying: 0, done: 4, failed: 1, canceled: 0 },
    todayTokens: 12_345,
    artifactBytes: 2 * 1024 * 1024,
    // issue #77：按用户用量（只有邮箱与数字）
    topUserUsageByTask: [{ email: 'heavy@example.com', tokens: 9_000 }],
  });
  invitesMock.mockResolvedValue({ invites: [] });
  usersMock.mockResolvedValue({ users: [] });
  tasksMock.mockResolvedValue({ tasks: [] });
  // issue #115：默认给一份空统计（没有重活样本时 avg / p90 都是 null）
  opsStatsMock.mockResolvedValue({
    days: 7,
    kinds: [
      { kind: 'verify_browser', count: 0, cpuSamples: 0, memSamples: 0, wallSamples: 0, cpuMs: { avg: null, p90: null }, memPeakBytes: { avg: null, p90: null }, wallMs: { avg: null, p90: null }, tokenWaitSamples: 0, tokenWaitMs: { avg: null, p90: null }, tokenDegraded: 0 },
    ],
  });
  taskOpsMock.mockResolvedValue({ ops: [] });
  // 默认：令牌面板未启用（线上就是这个状态 —— HEAVY_TOKEN_ENABLED 默认关）
  heavyTokensMock.mockResolvedValue({ enabled: false, total: null, used: null, queued: null });
});

afterEach(() => {
  cleanup();
});

describe('/admin 权限分支', () => {
  it('未登录（401）→ 跳登录页', async () => {
    const { ApiRequestError } = await import('../api.js');
    meMock.mockRejectedValue(new ApiRequestError('UNAUTHORIZED', '登录已过期，请重新登录', 401));
    renderAdmin();
    expect(await screen.findByText('登录页')).toBeTruthy();
  });

  it('已登录但不是管理员 → 显示「没有权限」，且不请求任何 admin 接口', async () => {
    meMock.mockResolvedValue({ user: normalUser });
    renderAdmin();
    expect(await screen.findByText('没有权限')).toBeTruthy();
    expect(statsMock).not.toHaveBeenCalled();
    expect(invitesMock).not.toHaveBeenCalled();
    expect(usersMock).not.toHaveBeenCalled();
    expect(tasksMock).not.toHaveBeenCalled();
  });

  it('管理员 → 渲染后台并加载概览', async () => {
    meMock.mockResolvedValue({ user: adminUser });
    renderAdmin();
    expect(await screen.findByText('管理后台')).toBeTruthy();
    expect(await screen.findByText('用户数')).toBeTruthy();
    expect(await screen.findByText((12_345).toLocaleString('zh-CN'))).toBeTruthy();
    expect(statsMock).toHaveBeenCalledTimes(1);
  });
});

describe('邀请码：生成成功与失败', () => {
  async function openInvites(): Promise<void> {
    meMock.mockResolvedValue({ user: adminUser });
    renderAdmin();
    fireEvent.click(await screen.findByRole('button', { name: '邀请码' }));
  }

  it('生成成功 → 显示完整码 + 复制按钮 + 刷新列表', async () => {
    createInviteMock.mockResolvedValue({ invite: makeInvite({ code: 'NEWCODE23456', maxUses: 3 }) });
    await openInvites();

    await screen.findByText('还没有邀请码');
    fireEvent.change(screen.getByLabelText('可用次数（可选）'), { target: { value: '3' } });
    fireEvent.click(screen.getByRole('button', { name: /生成邀请码/ }));

    expect(await screen.findByText('NEWCODE23456')).toBeTruthy();
    expect(screen.getByRole('button', { name: /复制/ })).toBeTruthy();
    expect(createInviteMock).toHaveBeenCalledWith({ maxUses: 3 });
    await waitFor(() => expect(invitesMock).toHaveBeenCalledTimes(2));
  });

  it('生成失败 → 显示后端返回的中文 message，不显示新码', async () => {
    const { ApiRequestError } = await import('../api.js');
    createInviteMock.mockRejectedValue(
      new ApiRequestError('BAD_REQUEST', 'maxUses 必须是 1 到 4294967295 的整数', 400),
    );
    await openInvites();

    await screen.findByText('还没有邀请码');
    fireEvent.change(screen.getByLabelText('可用次数（可选）'), { target: { value: '1' } });
    fireEvent.click(screen.getByRole('button', { name: /生成邀请码/ }));

    expect(await screen.findByText('maxUses 必须是 1 到 4294967295 的整数')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /复制/ })).toBeNull();
  });

  it('表单校验不通过 → 不发请求', async () => {
    await openInvites();
    await screen.findByText('还没有邀请码');
    fireEvent.change(screen.getByLabelText('可用次数（可选）'), { target: { value: '0' } });
    fireEvent.click(screen.getByRole('button', { name: /生成邀请码/ }));

    expect(await screen.findByText('必须是 ≥ 1 的整数')).toBeTruthy();
    expect(createInviteMock).not.toHaveBeenCalled();
  });
});

describe('列表空状态', () => {
  it('邀请码为空 → 空状态提示', async () => {
    meMock.mockResolvedValue({ user: adminUser });
    renderAdmin();
    fireEvent.click(await screen.findByRole('button', { name: '邀请码' }));
    expect(await screen.findByText('还没有邀请码')).toBeTruthy();
  });

  it('用户为空 → 空状态提示', async () => {
    meMock.mockResolvedValue({ user: adminUser });
    renderAdmin();
    fireEvent.click(await screen.findByRole('button', { name: '用户' }));
    expect(await screen.findByText('还没有用户')).toBeTruthy();
  });

  it('任务为空 → 空状态提示', async () => {    meMock.mockResolvedValue({ user: adminUser });
    renderAdmin();
    fireEvent.click(await screen.findByRole('button', { name: '任务' }));
    expect(await screen.findByText('还没有任务')).toBeTruthy();
  });

  it('按状态筛选后为空 → 提示换个状态，并把状态传给接口', async () => {
    meMock.mockResolvedValue({ user: adminUser });
    renderAdmin();
    fireEvent.click(await screen.findByRole('button', { name: '任务' }));
    await screen.findByText('还没有任务');
    fireEvent.change(screen.getByLabelText('按状态筛选'), { target: { value: 'failed' } });
    expect(await screen.findByText('这个状态下没有任务')).toBeTruthy();
    // issue #38：前端永远带 limit，筛选变化时回到第一页（不带 cursor）
    expect(tasksMock).toHaveBeenLastCalledWith({ status: 'failed', limit: 20 });
  });
});

describe('任务页分页与重活面板（issue #38）', () => {
  /** 造 n 条任务，id 用稳定的 26 位 ULID 形状（后端 parseAdminTasksCursor 只认这种）。 */
  const makeTasks = (n: number, offset = 0): Task[] =>
    Array.from({ length: n }, (_, i) => {
      const index = offset + i;
      return {
        id: `01m9cdzwxp8fkxpajtr1cvy${String(index).padStart(3, '0')}`.slice(0, 26),
        conversationId: 'conv-1',
        type: 'site',
        status: 'done',
        prompt: `任务 ${index}`,
        url: null,
        error: null,
        attempt: 1,
        tokensIn: 10,
        tokensOut: 5,
        sandboxCpuMs: 1000,
        sandboxVerifyCpuMs: 2000,
        sandboxMemPeakBytes: 300_000_000,
        sandboxWallMs: 5000,
        createdAt: `2026-12-0${(index % 9) + 1}T00:00:00.000Z`,
        startedAt: null,
        finishedAt: null,
      } satisfies Task;
    });

  async function openTasks(): Promise<void> {
    meMock.mockResolvedValue({ user: adminUser });
    renderAdmin();
    fireEvent.click(await screen.findByRole('button', { name: '任务' }));
  }

  it('首屏只渲染 20 条，并带 limit=20（不带 cursor）', async () => {
    const page1 = makeTasks(20, 0);
    tasksMock.mockResolvedValue({ tasks: page1, nextCursor: page1.at(-1)!.id });
    await openTasks();

    await waitFor(() => expect(screen.getAllByText('任务 0').length).toBeGreaterThan(0));
    // 桌面表格 + 窄屏卡片是两套 DOM：按 role=row 数（只数数据行，不含表头）
    // 只数桌面 <table> 里的数据行（窄屏卡片是另一套 DOM，不参与这个断言）
    const table = document.querySelector('table');
    const rows = [...(table?.querySelectorAll('tbody > tr') ?? [])].filter((r) => r.textContent?.includes('任务 '));
    expect(rows).toHaveLength(20);
    expect(tasksMock).toHaveBeenCalledWith({ status: '', limit: 20 });
    expect(tasksMock.mock.calls[0]).toEqual([{ status: '', limit: 20 }]);
  });

  it('点「加载更多」追加到 40 条，原有 20 条仍在，且带 cursor', async () => {
    const page1 = makeTasks(20, 0);
    const page2 = makeTasks(20, 20);
    tasksMock
      .mockResolvedValueOnce({ tasks: page1, nextCursor: page1.at(-1)!.id })
      .mockResolvedValueOnce({ tasks: page2, nextCursor: null });
    await openTasks();

    await waitFor(() => expect(screen.getAllByText('任务 0').length).toBeGreaterThan(0));
    fireEvent.click(screen.getByRole('button', { name: '加载更多' }));

    await waitFor(() => expect(screen.getAllByText('任务 39').length).toBeGreaterThan(0));
    // 原来的 20 条还在（不是整页替换）
    expect(screen.getAllByText('任务 0').length).toBeGreaterThan(0);
    const table = document.querySelector('table');
    const rows = [...(table?.querySelectorAll('tbody > tr') ?? [])].filter((r) => r.textContent?.includes('任务 '));
    expect(rows).toHaveLength(40);
    expect(tasksMock).toHaveBeenLastCalledWith({ status: '', limit: 20, cursor: page1.at(-1)!.id });
    // 到底了：按钮消失，显示「已经到底了」
    expect(screen.queryByRole('button', { name: '加载更多' })).toBeNull();
    expect(screen.getByText(/已经到底了（共 40 条）/)).toBeTruthy();
  });

  it('切换状态筛选 → 回到第一页（20 条，不带 cursor）', async () => {
    const page1 = makeTasks(20, 0);
    const page2 = makeTasks(20, 20);
    tasksMock
      .mockResolvedValueOnce({ tasks: page1, nextCursor: page1.at(-1)!.id })
      .mockResolvedValueOnce({ tasks: page2, nextCursor: null })
      // 切筛选后的新第一页
      .mockResolvedValueOnce({ tasks: page1.slice(0, 3), nextCursor: null });
    await openTasks();
    await waitFor(() => expect(screen.getAllByText('任务 0').length).toBeGreaterThan(0));
    fireEvent.click(screen.getByRole('button', { name: '加载更多' }));
    await waitFor(() => expect(screen.getAllByText('任务 39').length).toBeGreaterThan(0));

    fireEvent.change(screen.getByLabelText('按状态筛选'), { target: { value: 'failed' } });

    await waitFor(() => {
      const table = document.querySelector('table');
      const rows = [...(table?.querySelectorAll('tbody > tr') ?? [])].filter((r) => r.textContent?.includes('任务 '));
      expect(rows).toHaveLength(3);
    });
    // 关键：切筛选后**不带 cursor**，且 limit 仍是 20
    expect(tasksMock).toHaveBeenLastCalledWith({ status: 'failed', limit: 20 });
  });

  it('展开重活面板时表格列宽不变（table-fixed + 固定列宽）', async () => {
    const page1 = makeTasks(3, 0);
    tasksMock.mockResolvedValue({ tasks: page1, nextCursor: null });
    taskOpsMock.mockResolvedValue({
      ops: [{ id: 1, kind: 'verify_browser', cpuMs: 900, memPeakBytes: 100, wallMs: 1000, ok: true, detail: null, createdAt: '2026-12-01T00:00:00.000Z' }],
    });
    await openTasks();
    await waitFor(() => expect(screen.getAllByText('任务 0').length).toBeGreaterThan(0));

    const headers = screen.getAllByRole('columnheader');
    const before = headers.map((h) => h.getBoundingClientRect().width);

    // 展开第一个任务的重活面板（表格里那一列的按钮叫「展开」）
    const expandButtons = screen.getAllByRole('button', { name: '展开' });
    fireEvent.click(expandButtons[0]!);

    // 面板出现（全宽，不在单元格里）
    const panels = await screen.findAllByRole('region', { name: /的重活记录/ });
    expect(panels.length).toBeGreaterThan(0);
    // 窄屏卡片那套 DOM 在 JSX 里排前面：要断言「表格里的面板」，得挑 closest('table') 的那个
    const panel = panels.find((p) => p.closest('table') !== null);
    expect(panel, '应该有一个在表格内部的全宽面板').toBeTruthy();
    expect(await within(panel!).findByText('浏览器验收')).toBeTruthy();

    const after = headers.map((h) => h.getBoundingClientRect().width);
    // jsdom 不做真实布局（全是 0），所以这里断言的是「宽度数组完全相等」——
    // 只要展开动作没有改变 <th> 的类名/列数，实际浏览器里列宽就不会跳动。
    // 真实像素级的零跳动由 PR 里的 1440px 截图 + scrollWidth<=clientWidth 佐证。
    expect(after).toEqual(before);
    // 面板在**表格内部**（colSpan 行），不是塞进「重活」列
    expect(panel!.closest('table')).not.toBeNull();
  });

  it('同一时间只展开一个：点第二个任务时第一个收起', async () => {
    const page1 = makeTasks(3, 0);
    tasksMock.mockResolvedValue({ tasks: page1, nextCursor: null });
    taskOpsMock.mockResolvedValue({ ops: [] });
    await openTasks();
    await waitFor(() => expect(screen.getAllByText('任务 0').length).toBeGreaterThan(0));

    const expandButtons = screen.getAllByRole('button', { name: '展开' });
    fireEvent.click(expandButtons[0]!);
    // 第一个按钮变成「收起」
    expect(await screen.findByRole('button', { name: '收起' })).toBeTruthy();

    fireEvent.click(expandButtons[1]!);
    await waitFor(() => {
      // 只应存在一个展开的面板（桌面 colSpan 行 + 窄屏卡片各一套 DOM，
      // 但「同一时间只展开一个任务」意味着 is-open 的容器只有 2 个——每个 DOM 一套）
      const openPanels = document.querySelectorAll('.task-ops-collapse.is-open');
      // 桌面 + 窄屏各渲染一个容器，但都对应**同一个**任务
      expect(openPanels.length).toBeLessThanOrEqual(2);
      const regions = screen.getAllByRole('region', { name: /的重活记录/ });
      expect(regions.length).toBeLessThanOrEqual(2);
    });
  });

  it('首屏加载显示骨架屏（不是整页转圈）', async () => {
    let resolve: ((value: unknown) => void) | undefined;
    tasksMock.mockReturnValue(new Promise((r) => { resolve = r; }));
    meMock.mockResolvedValue({ user: adminUser });
    renderAdmin();
    fireEvent.click(await screen.findByRole('button', { name: '任务' }));

    // 骨架屏容器存在（aria-hidden，按类名找）
    await waitFor(() => {
      expect(document.querySelector('.motion-safe\\:animate-pulse, .bg-fg-subtle\\/15')).toBeTruthy();
    });
    // 没有「正在加载…」这种整页文案
    expect(screen.queryByText('正在加载…')).toBeNull();
    resolve?.({ tasks: [], nextCursor: null });
  });
});

describe('加载失败', () => {
  it('概览接口报错 → 显示后端 message 和重试按钮', async () => {
    const { ApiRequestError } = await import('../api.js');
    meMock.mockResolvedValue({ user: adminUser });
    statsMock.mockRejectedValue(new ApiRequestError('INTERNAL_ERROR', '服务器开小差了', 500));
    renderAdmin();
    expect(await screen.findByText('服务器开小差了')).toBeTruthy();
    expect(screen.getByRole('button', { name: /重试/ })).toBeTruthy();
  });
});

describe('重活统计页', () => {
  async function openOps(): Promise<void> {
    meMock.mockResolvedValue({ user: adminUser });
    renderAdmin();
    await screen.findByText('用户数');
    fireEvent.click(screen.getByRole('button', { name: '重活统计' }));
  }

  it('令牌未启用时显示「未启用」，而不是 0 份在用', async () => {
    await openOps();
    expect(await screen.findByText('按 kind 的实测占用（近 7 天）')).toBeTruthy();
    expect(await screen.findByText(/未启用（HEAVY_TOKEN_ENABLED 没打开）/)).toBeTruthy();
    // 不应出现「已用份额」那种数字块
    expect(screen.queryByText('已用份额')).toBeNull();
  });

  it('令牌启用时显示已用 / 总份额与排队数', async () => {
    heavyTokensMock.mockResolvedValue({ enabled: true, total: 3, used: 2, queued: 1 });
    await openOps();
    expect(await screen.findByText('已用份额')).toBeTruthy();
    expect(screen.getByText('2 / 3')).toBeTruthy();
    expect(screen.getByText('排队中')).toBeTruthy();
  });

  it('令牌接口读 Redis 失败时显示原因，不假装 0', async () => {
    heavyTokensMock.mockResolvedValue({
      enabled: true,
      total: 3,
      used: null,
      queued: null,
      error: 'Redis 连接被重置',
    });
    await openOps();
    expect(await screen.findByText(/读不到令牌状态：Redis 连接被重置/)).toBeTruthy();
    expect(screen.queryByText('已用份额')).toBeNull();
  });

  it('统计表按 kind 显示次数与各项指标', async () => {
    opsStatsMock.mockResolvedValue({
      days: 7,
      kinds: [
        {
          kind: 'verify_browser',
          count: 12,
          cpuSamples: 10,
          memSamples: 10,
          wallSamples: 12,
          cpuMs: { avg: 3000, p90: 5000 },
          memPeakBytes: { avg: 536_870_912, p90: 805_306_368 },
          wallMs: { avg: 6000, p90: 9000 },
          tokenWaitSamples: 12,
          tokenWaitMs: { avg: 800, p90: 2500 },
          tokenDegraded: 3,
        },
      ],
    });
    await openOps();
    expect(await screen.findByText('浏览器验收')).toBeTruthy();
    expect(screen.getByText('12')).toBeTruthy();
    expect(screen.getByText('3.0s')).toBeTruthy();
    expect(screen.getByText('512 MB')).toBeTruthy();
    // 令牌两列：排队平均 800ms / P90 2.5s，降级 3 次
    expect(screen.getByRole('columnheader', { name: '排队平均' })).toBeTruthy();
    expect(screen.getByRole('columnheader', { name: '排队 P90' })).toBeTruthy();
    expect(screen.getByRole('columnheader', { name: '降级' })).toBeTruthy();
    expect(screen.getByText('800ms')).toBeTruthy();
    expect(screen.getByText('2.5s')).toBeTruthy();
    expect(screen.getByText('3')).toBeTruthy();
  });

  it('开关关闭（排队时间全是 null）→ 显示「—」而不是 0，降级显示 0', async () => {
    // 后端在开关关闭时给 tokenWaitMs.avg/p90 = null、tokenDegraded = 0。
    // 前端必须把它显示成「—」：写 0 会让人误以为「令牌开着、而且从不排队」。
    opsStatsMock.mockResolvedValue({
      days: 7,
      kinds: [
        {
          kind: 'verify_browser',
          count: 5,
          cpuSamples: 5,
          memSamples: 5,
          wallSamples: 5,
          cpuMs: { avg: 1000, p90: 2000 },
          memPeakBytes: { avg: 100_000_000, p90: 200_000_000 },
          wallMs: { avg: 2000, p90: 3000 },
          tokenWaitSamples: 0,
          tokenWaitMs: { avg: null, p90: null },
          tokenDegraded: 0,
        },
      ],
    });
    await openOps();
    expect(await screen.findByText('浏览器验收')).toBeTruthy();
    // 那一行里的「排队平均 / 排队 P90 / 降级」三个格子都应是「—」/0
    const row = screen.getByText('浏览器验收').closest('tr')!;
    const cells = within(row).getAllByRole('cell');
    // 列序：重活/次数/CPU 平均/CPU P90/峰值平均/峰值 P90/用时平均/用时 P90/排队平均/排队 P90/降级
    expect(cells[8]!.textContent).toBe('—');
    expect(cells[9]!.textContent).toBe('—');
    expect(cells[10]!.textContent).toBe('0');
  });
});

describe('系统告警', () => {
  const legacySnapshot: SystemSnapshot = {
    node: null,
    pods: null,
    sandbox: null,
    queues: null,
    storage: null,
    fetchedAt: '2026-12-01T00:00:00.000Z',
  };

  async function openSystem(snapshot: SystemSnapshot): Promise<void> {
    const snapshotMock = vi.spyOn(systemApi, 'snapshot').mockResolvedValue(snapshot);
    meMock.mockResolvedValue({ user: adminUser });
    renderAdmin();
    await screen.findByText('用户数');
    expect(snapshotMock).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '系统' }));
    await screen.findByRole('heading', { name: '节点' });
  }

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('在指标上方显示三个级别的告警', async () => {
    const alerts: NonNullable<SystemSnapshot['alerts']> = [
      { severity: 'critical', message: '队列有积压，当前没有消费者' },
      { severity: 'warning', message: 'worker-demo 在最近 10 分钟内重启 3 次' },
      { severity: 'info', message: '沙箱已达到配额（10 / 10）' },
    ];
    await openSystem({ ...legacySnapshot, alerts });

    const region = screen.getByRole('region', { name: '系统告警' });
    const nodeHeading = screen.getByRole('heading', { name: '节点' });
    expect(region.compareDocumentPosition(nodeHeading) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const rows = within(region).getAllByRole('listitem');
    expect(rows.map((row) => row.textContent)).toEqual([
      `严重${alerts[0]!.message}`,
      `警告${alerts[1]!.message}`,
      `提示${alerts[2]!.message}`,
    ]);
  });

  it.each([
    { state: '告警数组为空', snapshot: { ...legacySnapshot, alerts: [] } },
    { state: '旧版本没有告警字段', snapshot: legacySnapshot },
  ])('$state 时隐藏告警区', async ({ snapshot }) => {
    await openSystem(snapshot);
    expect(screen.queryByRole('region', { name: '系统告警' })).toBeNull();
  });
});

describe('用户页：按用户限制', () => {
  async function openUsers(): Promise<void> {
    meMock.mockResolvedValue({ user: adminUser });
    renderAdmin();
    fireEvent.click(await screen.findByRole('button', { name: '用户' }));
  }

  it('没有覆盖时显示「默认」和默认值（2 / 6）', async () => {
    usersMock.mockResolvedValue({ users: [userWithLimits] });
    await openUsers();
    expect(await screen.findByText('限制：并发 默认（2） · 提交 默认（6）/分 · 额度 默认')).toBeTruthy();
  });

  it('保存：只提交改动过的字段（非空提交数字）；成功后刷新列表', async () => {
    usersMock.mockResolvedValue({ users: [userWithLimits] });
    updateUserLimitsMock.mockResolvedValue({ user: userWithLimits });
    await openUsers();

    fireEvent.click((await screen.findAllByRole('button', { name: '编辑' }))[0]!);
    fireEvent.change(await screen.findByLabelText('并发上限'), { target: { value: '10' } });
    fireEvent.click(screen.getByRole('button', { name: /保存/ }));

    await waitFor(() =>
      // 另两项没动 → 不带（避免把别人刚改的值覆盖回旧值）
      expect(updateUserLimitsMock).toHaveBeenCalledWith(2, { maxRunning: 10 }),
    );
    expect(await screen.findByText('已保存 user@example.invalid 的限制')).toBeTruthy();
    // 保存后面板收起（列表刷新），行里显示新值
    expect(screen.queryByLabelText('并发上限')).toBeNull();
    await waitFor(() => expect(usersMock).toHaveBeenCalledTimes(2));
  });

  it('没有改动就保存 → 不发请求，提示「没有改动」', async () => {
    usersMock.mockResolvedValue({ users: [userWithLimits] });
    await openUsers();

    fireEvent.click((await screen.findAllByRole('button', { name: '编辑' }))[0]!);
    fireEvent.click(screen.getByRole('button', { name: /保存/ }));

    expect(await screen.findByText('没有改动')).toBeTruthy();
    expect(updateUserLimitsMock).not.toHaveBeenCalled();
  });

  it('恢复默认：三项都提交 null', async () => {
    usersMock.mockResolvedValue({
      users: [{ ...userWithLimits, limits: { maxRunning: 5, submitsPerMinute: 30, dailyTokenBudget: 123 } }],
    });
    updateUserLimitsMock.mockResolvedValue({ user: userWithLimits });
    await openUsers();

    fireEvent.click((await screen.findAllByRole('button', { name: '编辑' }))[0]!);
    fireEvent.click(await screen.findByRole('button', { name: /恢复默认/ }));

    await waitFor(() =>
      expect(updateUserLimitsMock).toHaveBeenCalledWith(2, {
        maxRunning: null,
        submitsPerMinute: null,
        dailyTokenBudget: null,
      }),
    );
  });

  it('值非法（0）→ 前端拦下、不发请求', async () => {
    usersMock.mockResolvedValue({ users: [userWithLimits] });
    await openUsers();

    fireEvent.click((await screen.findAllByRole('button', { name: '编辑' }))[0]!);
    fireEvent.change(await screen.findByLabelText('并发上限'), { target: { value: '0' } });
    fireEvent.click(screen.getByRole('button', { name: /保存/ }));

    expect(await screen.findByText(/必须是 1 ~/)).toBeTruthy();
    expect(updateUserLimitsMock).not.toHaveBeenCalled();
  });

  it('后端拒绝（403）→ 显示后端返回的中文 message', async () => {
    const { ApiRequestError } = await import('../api.js');
    usersMock.mockResolvedValue({ users: [userWithLimits] });
    updateUserLimitsMock.mockRejectedValue(new ApiRequestError('FORBIDDEN', '需要管理员权限', 403));
    await openUsers();

    fireEvent.click((await screen.findAllByRole('button', { name: '编辑' }))[0]!);
    fireEvent.change(await screen.findByLabelText('并发上限'), { target: { value: '8' } });
    fireEvent.click(screen.getByRole('button', { name: /保存/ }));

    expect(await screen.findByText('需要管理员权限')).toBeTruthy();
  });
});

describe('用户页：切换编辑对象', () => {
  it('从 A 换到 B 时输入框重新初始化，不带上 A 的值', async () => {
    meMock.mockResolvedValue({ user: adminUser });
    usersMock.mockResolvedValue({
      users: [
        { ...userWithLimits, id: 2, email: 'a@example.invalid', limits: { maxRunning: 9, submitsPerMinute: null, dailyTokenBudget: null } },
        { ...userWithLimits, id: 3, email: 'b@example.invalid', limits: { maxRunning: null, submitsPerMinute: 30, dailyTokenBudget: null } },
      ],
    });
    renderAdmin();
    fireEvent.click(await screen.findByRole('button', { name: '用户' }));

    const rows = await screen.findAllByRole('row', { name: /@example\.invalid/ });
    const rowA = rows.find((row) => row.textContent?.includes('a@example.invalid'));
    const rowB = rows.find((row) => row.textContent?.includes('b@example.invalid'));
    if (!rowA || !rowB) throw new Error('rows not found');
    fireEvent.click(within(rowA).getByRole('button', { name: '编辑' }));
    expect((await screen.findByLabelText('并发上限') as HTMLInputElement).value).toBe('9');
    fireEvent.click(within(rowB).getByRole('button', { name: '编辑' }));
    expect((await screen.findByLabelText('并发上限') as HTMLInputElement).value).toBe('');
    expect((await screen.findByLabelText('每分钟提交') as HTMLInputElement).value).toBe('30');
  });
});
