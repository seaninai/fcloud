import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import type { Invite, User } from '@fcloud/shared';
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
    expect(tasksMock).toHaveBeenLastCalledWith({ status: 'failed' });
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
