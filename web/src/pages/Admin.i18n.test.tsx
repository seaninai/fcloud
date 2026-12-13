import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import type { Invite, Task, User } from '@fcloud/shared';
import { LANG_STORAGE_KEY } from '../i18n.js';
import { AdminPage } from './Admin.js';

// 管理后台英文化（issue #3）：每个 tab 在 en 下都不应出现中文。
// 断言只扫用户界面文案 —— 用户数据（邮箱 / 任务提示词 / 邀请码）保持英文，不算 UI 文案。

/** 中文字符（含全角标点之外的 CJK 统一表意文字）。 */
const CJK = /[\u4e00-\u9fff]/;

const adminUser: User = {
  id: 1,
  email: 'admin@example.invalid',
  role: 'admin',
  createdAt: '2026-12-01T00:00:00.000Z',
};

const normalUser: User = { ...adminUser, id: 2, email: 'user@example.invalid', role: 'user' };

const makeInvite = (over: Partial<Invite> = {}): Invite => ({
  id: 10,
  code: 'ABCD2345EFGH',
  maxUses: 3,
  usedCount: 0,
  expiresAt: null,
  createdAt: '2026-12-01T00:00:00.000Z',
  ...over,
});

const makeTask = (index: number): Task => ({
  id: `01m9cdzwxp8fkxpajtr1cvy${String(index).padStart(3, '0')}`.slice(0, 26),
  conversationId: 'conv-1',
  type: 'site',
  status: 'done',
  prompt: `Build a landing page ${index}`,
  url: null,
  error: null,
  attempt: 1,
  tokensIn: 1_200,
  tokensOut: 800,
  sandboxCpuMs: 1_500,
  sandboxVerifyCpuMs: 2_500,
  sandboxMemPeakBytes: 300_000_000,
  sandboxWallMs: 5_000,
  createdAt: '2026-12-01T00:00:00.000Z',
  startedAt: null,
  finishedAt: null,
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
      opsStats: (...args: unknown[]) => opsStatsMock(...args),
      taskOps: (...args: unknown[]) => taskOpsMock(...args),
      heavyTokens: (...args: unknown[]) => heavyTokensMock(...args),
    },
  };
});

vi.mock('../admin-system.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../admin-system.js')>();
  return {
    ...actual,
    systemApi: {
      snapshot: () => systemApiSnapshot(),
    },
  };
});
const systemApiSnapshot = vi.fn();

function renderAdmin(): void {
  render(
    <MemoryRouter initialEntries={['/admin']}>
      <Routes>
        <Route path="/admin" element={<AdminPage />} />
        <Route path="/login" element={<p>Login page</p>} />
        <Route path="/app" element={<p>Workspace</p>} />
      </Routes>
    </MemoryRouter>,
  );
}

/** 当前文档里所有可见文本拼起来（跳过语言切换按钮 —— 它按设计显示目标语言的自称）。 */
function documentText(): string {
  const clone = document.body.cloneNode(true) as HTMLElement;
  clone.querySelectorAll('[data-lang-switch]').forEach((el) => el.remove());
  return clone.textContent ?? '';
}

/** 断言当前页面不含中文，并把出现的中文片段打出来方便定位。 */
function expectNoCjk(where: string): void {
  const text = documentText();
  const hit = text.match(CJK);
  if (hit) {
    const around = text.slice(Math.max(0, text.indexOf(hit[0]) - 40), text.indexOf(hit[0]) + 40);
    throw new Error(`${where} 仍有中文：…${around}…`);
  }
  expect(CJK.test(text)).toBe(false);
}

/** 断言所有 aria-label / title / placeholder 里也没有中文（屏幕阅读器也算 UI 文案）。 */
function expectNoCjkInAttributes(where: string): void {
  const attrs = ['aria-label', 'title', 'placeholder'];
  for (const el of document.querySelectorAll('*')) {
    if (el.closest('[data-lang-switch]')) continue;
    for (const name of attrs) {
      const value = el.getAttribute(name);
      if (value && CJK.test(value)) throw new Error(`${where} 的属性 ${name}="…${value}…" 仍有中文`);
    }
  }
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.setItem(LANG_STORAGE_KEY, 'en');
  meMock.mockResolvedValue({ user: adminUser });
  statsMock.mockResolvedValue({
    userCount: 3,
    todayTaskCount: 7,
    tasksByStatus: { queued: 1, running: 1, verifying: 0, done: 4, failed: 1, canceled: 0 },
    todayTokens: 12_345,
    artifactBytes: 2 * 1024 * 1024,
    topUserUsageByTask: [{ email: 'heavy@example.invalid', tokens: 9_000 }],
  });
  invitesMock.mockResolvedValue({ invites: [makeInvite({ code: 'FIRSTCODE2345' })] });
  createInviteMock.mockResolvedValue({ invite: makeInvite({ code: 'NEWCODE23456' }) });
  usersMock.mockResolvedValue({
    users: [
      { ...adminUser, limits: { maxRunning: null, submitsPerMinute: null, dailyTokenBudget: null } },
      {
        ...normalUser,
        limits: { maxRunning: 2, submitsPerMinute: 10, dailyTokenBudget: 500_000_000 },
      },
    ],
  });
  updateUserLimitsMock.mockResolvedValue({ ok: true });
  tasksMock.mockResolvedValue({ tasks: [makeTask(1), makeTask(2)], nextCursor: null });
  opsStatsMock.mockResolvedValue({
    days: 7,
    kinds: [
      {
        kind: 'verify_browser',
        count: 12,
        cpuSamples: 10,
        memSamples: 10,
        wallSamples: 10,
        cpuMs: { avg: 1_200, p90: 2_400 },
        memPeakBytes: { avg: 300_000_000, p90: 500_000_000 },
        wallMs: { avg: 4_000, p90: 8_000 },
        tokenWaitSamples: 10,
        tokenWaitMs: { avg: 200, p90: 400 },
        tokenDegraded: 2,
      },
    ],
  });
  taskOpsMock.mockResolvedValue({ ops: [{ id: 'op-1', taskId: 't', kind: 'verify_browser', ok: true, cpuMs: 900, memPeakBytes: 200_000_000, wallMs: 3_000, detail: null }] });
  heavyTokensMock.mockResolvedValue({ enabled: true, total: 6, used: 2, queued: 1 });
  systemApiSnapshot.mockResolvedValue({
    node: {
      name: 'node-1',
      cpuCores: 8,
      cpuMillicores: 1_250,
      memoryTotalBytes: 16 * 1024 * 1024 * 1024,
      memoryUsedBytes: 8 * 1024 * 1024 * 1024,
      podCount: 12,
    },
    pods: [
      { name: 'api-7d9f', phase: 'Running', ready: true, restarts: 0, cpuMillicores: 250, memoryBytes: 128 * 1024 * 1024 },
      { name: 'worker-1', phase: 'Pending', ready: false, restarts: 3, cpuMillicores: null, memoryBytes: null },
    ],
    sandbox: { running: 2, quota: 5 },
    queues: [{ name: 'tasks', messages: 4, consumers: 2 }],
    storage: { mysqlBytes: 1024 * 1024, artifactBytes: 2 * 1024 * 1024 },
    alerts: [{ severity: 'warning', message: 'Task queue backlog growing' }],
    fetchedAt: '2026-12-01T00:00:00.000Z',
  });
});

afterEach(() => {
  cleanup();
  localStorage.removeItem(LANG_STORAGE_KEY);
});

describe('/admin 英文界面：每个 tab 都不含中文', () => {
  it('概览 tab', async () => {
    renderAdmin();
    expect(await screen.findByText('Admin console')).toBeTruthy();
    expect(await screen.findByText('Users')).toBeTruthy();
    await waitFor(() => expect(statsMock).toHaveBeenCalled());
    expectNoCjk('overview');
    expectNoCjkInAttributes('overview');
  });

  it('邀请码 tab（含空状态与生成结果）', async () => {
    renderAdmin();
    fireEvent.click(await screen.findByRole('button', { name: 'Invites' }));
    expect((await screen.findAllByText('FIRSTCODE2345')).length).toBeGreaterThan(0);
    expectNoCjk('invites');
    expectNoCjkInAttributes('invites');

    // 生成一个新码：按钮、提示、复制按钮也都是英文
    fireEvent.click(screen.getByRole('button', { name: /Create invite code/ }));
    expect((await screen.findAllByText('NEWCODE23456')).length).toBeGreaterThan(0);
    expect(screen.getByRole('button', { name: /Copy/ })).toBeTruthy();
    expectNoCjk('invites-created');
  });

  it('邀请码 tab 空状态', async () => {
    invitesMock.mockResolvedValue({ invites: [] });
    renderAdmin();
    fireEvent.click(await screen.findByRole('button', { name: 'Invites' }));
    expect(await screen.findByText('No invite codes yet')).toBeTruthy();
    expectNoCjk('invites-empty');
  });

  it('用户 tab（含限制编辑器展开）', async () => {
    renderAdmin();
    fireEvent.click(await screen.findByRole('button', { name: 'Users' }));
    expect((await screen.findAllByText('user@example.invalid')).length).toBeGreaterThan(0);
    expectNoCjk('users');
    expectNoCjkInAttributes('users');

    fireEvent.click(screen.getAllByRole('button', { name: 'Edit' })[0]!);
    expect(await screen.findByText('Editing:')).toBeTruthy();
    expectNoCjk('users-editing');
    expectNoCjkInAttributes('users-editing');
  });

  it('用户 tab 空状态', async () => {
    usersMock.mockResolvedValue({ users: [] });
    renderAdmin();
    fireEvent.click(await screen.findByRole('button', { name: 'Users' }));
    expect(await screen.findByText('No users yet')).toBeTruthy();
    expectNoCjk('users-empty');
  });

  it('用户 tab 校验错误也是英文', async () => {
    usersMock.mockResolvedValue({ users: [{ ...adminUser, limits: { maxRunning: null, submitsPerMinute: null, dailyTokenBudget: null } }] });
    renderAdmin();
    fireEvent.click(await screen.findByRole('button', { name: 'Users' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
    const input = document.getElementById('limits-1-maxRunning')!;
    fireEvent.change(input, { target: { value: 'abc' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText(/must be an integer from 1 to/)).toBeTruthy();
    expectNoCjk('users-invalid');
  });

  it('任务 tab（含重活面板展开）', async () => {
    renderAdmin();
    fireEvent.click(await screen.findByRole('button', { name: 'Tasks' }));
    expect((await screen.findAllByText('Build a landing page 1')).length).toBeGreaterThan(0);
    expectNoCjk('tasks');
    expectNoCjkInAttributes('tasks');

    // 桌面表格里的「重活」按钮（Show / Hide）
    fireEvent.click(screen.getAllByRole('button', { name: 'Show' })[0]!);
    expect((await screen.findAllByText('Heavy job records')).length).toBeGreaterThan(0);
    expect((await screen.findAllByText('Browser check')).length).toBeGreaterThan(0);
    expectNoCjk('tasks-ops-expanded');
    expectNoCjkInAttributes('tasks-ops-expanded');
  });

  it('任务 tab 空状态与按状态筛选空状态', async () => {
    tasksMock.mockResolvedValue({ tasks: [], nextCursor: null });
    renderAdmin();
    fireEvent.click(await screen.findByRole('button', { name: 'Tasks' }));
    expect(await screen.findByText('No tasks yet')).toBeTruthy();
    expectNoCjk('tasks-empty');

    fireEvent.change(screen.getByLabelText('Filter by status'), { target: { value: 'failed' } });
    expect(await screen.findByText('No tasks with this status')).toBeTruthy();
    expectNoCjk('tasks-empty-filtered');
  });

  it('重活统计 tab（统计表 + 令牌面板）', async () => {
    renderAdmin();
    fireEvent.click(await screen.findByRole('button', { name: 'Heavy jobs' }));
    expect(await screen.findByText('Measured load by kind (last 7 days)')).toBeTruthy();
    expect(await screen.findByText('Browser check')).toBeTruthy();
    expect(await screen.findByText('Current tokens')).toBeTruthy();
    expectNoCjk('ops');
    expectNoCjkInAttributes('ops');
  });

  it('系统 tab（节点 / 队列 / 存储 / Pod 表 / 告警）', async () => {
    renderAdmin();
    fireEvent.click(await screen.findByRole('button', { name: 'System' }));
    expect(await screen.findByText('Node')).toBeTruthy();
    expect(await screen.findByText('Queues')).toBeTruthy();
    expect(await screen.findByText('System alerts')).toBeTruthy();
    await waitFor(() => expect(documentText()).toContain('node-1'));
    expectNoCjk('system');
    expectNoCjkInAttributes('system');
  });

  it('没有权限的分支也是英文', async () => {
    meMock.mockResolvedValue({ user: normalUser });
    renderAdmin();
    expect(await screen.findByText('No access')).toBeTruthy();
    expectNoCjk('no-permission');
  });
});

describe('/admin 语言切换', () => {
  it('页头有语言切换按钮：英文界面显示「中文」，点一下切到中文界面（按钮变「EN」）', async () => {
    renderAdmin();
    // 按钮文案是「目标语言的自称」：英文界面里显示「中文」（与首页 / 登录页一致）
    const toggle = await screen.findByRole('button', { name: '切换到中文' });
    expect(toggle.textContent).toBe('中文');

    fireEvent.click(toggle);
    expect(await screen.findByText('管理后台')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Switch to English' }).textContent).toBe('EN');
    // 切换后中文界面确实回来了（抽一条列表页文案）
    fireEvent.click(screen.getByRole('button', { name: '邀请码' }));
    expect((await screen.findAllByText('生成邀请码')).length).toBeGreaterThan(0);
  });
});

describe('admin-api / admin-system 的 en 口径', () => {
  it('formatExpiry / formatCount / formatUserLimits / opKindLabel 在 en 下不出现中文', async () => {
    const api = await import('../admin-api.js');
    expect(api.formatExpiry(null, Date.now(), 'en')).toBe('Never expires');
    expect(api.formatExpiry('not-a-date', Date.now(), 'en')).toBe('Invalid date');
    expect(api.formatCount(12_345, 'en')).toBe((12_345).toLocaleString('en-US'));
    expect(api.formatTokenBudget(500_000_000, 'en')).toBe((500_000_000).toLocaleString('en-US'));
    expect(api.formatUserLimits({ maxRunning: null, submitsPerMinute: null, dailyTokenBudget: null }, 'en')).not.toMatch(CJK);
    expect(api.opKindLabel('verify_browser', 'en')).toBe('Browser check');
    expect(api.taskStatusLabel('verifying', 'en')).toBe('Verifying');
    expect(api.adminTaskFilters('en').map((item) => item.label)).toEqual([
      'All',
      'Queued',
      'Running',
      'Verifying',
      'Done',
      'Failed',
      'Canceled',
    ]);
  });

  it('formatMillicores / podStatusText 在 en 下不出现中文', async () => {
    const sys = await import('../admin-system.js');
    expect(sys.formatMillicores(1_250, 'en')).toBe('1.25 cores');
    expect(sys.formatMillicores(250, 'en')).toBe('250m');
    expect(sys.podStatusText({ name: 'p', phase: 'Running', ready: true, restarts: 0, cpuMillicores: null, memoryBytes: null }, 'en')).toBe('Running');
    expect(sys.podStatusText({ name: 'p', phase: '', ready: false, restarts: 0, cpuMillicores: null, memoryBytes: null }, 'en')).toBe('Unknown');
  });
});
