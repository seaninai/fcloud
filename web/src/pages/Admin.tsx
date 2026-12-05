import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Navigate, Link } from 'react-router-dom';
import { Check, Copy, Pencil, Plus, RefreshCw, RotateCcw, Save } from 'lucide-react';
import { LIMITS } from '@fcloud/shared';
import type { Invite, Task, User } from '@fcloud/shared';
import { Container, SiteHeader } from '../components/SiteHeader.js';
import { Field, FormAlert, buttonClass, inputClass } from '../components/ui.js';
import { StatusPill, UsablePill } from '../components/StatusPill.js';
import { ApiRequestError, api } from '../api.js';
import { SystemTab } from './AdminSystem.js';
import {
  ADMIN_TASK_FILTERS,
  OP_KIND_LABELS,
  TASK_STATUS_LABELS,
  USER_LIMIT_MAX,
  adminApi,
  diffUserLimitsInput,
  formatBytes,
  formatCount,
  formatCpuMs,
  formatExpiry,
  formatUserLimits,
  isInviteUsable,
  toCreateInviteInput,
  toUserLimitsFormValues,
  validateInviteForm,
  validateUserLimitsForm,
  type AdminUser,
  type InviteFormErrors,
  type OpKindStats,
  type TaskOp,
  type UpdateUserLimitsInput,
  type UserLimitsFormErrors,
  type UserLimitsFormValues,
} from '../admin-api.js';

/** 页面分区：概览 / 邀请码 / 用户 / 任务 / 重活统计 / 系统。 */
type Tab = 'overview' | 'invites' | 'users' | 'tasks' | 'ops' | 'system';

const TABS: Array<{ id: Tab; label: string }> = [
  { id: 'overview', label: '概览' },
  { id: 'invites', label: '邀请码' },
  { id: 'users', label: '用户' },
  { id: 'tasks', label: '任务' },
  { id: 'ops', label: '重活统计' },
  { id: 'system', label: '系统' },
];

type Guard =
  | { kind: 'checking' }
  | { kind: 'signedOut' }
  | { kind: 'forbidden' }
  | { kind: 'allowed'; user: User };

/**
 * /admin 管理后台（issue #23）。
 *
 * 权限：先 GET /api/me 判断角色。
 * - 401 → 未登录，跳 /login（带上来源，登录后回来）
 * - 200 但 role !== 'admin' → 显示「没有权限」（就地显示，不跳转）
 * - 200 且 admin → 渲染后台
 * 注意后端 /api/admin/* 自己也会用 requireAdmin 再挡一次（403），前端这层只是为了体验。
 */
export function AdminPage(): React.JSX.Element {
  const [guard, setGuard] = useState<Guard>({ kind: 'checking' });
  const [tab, setTab] = useState<Tab>('overview');

  useEffect(() => {
    let cancelled = false;
    api
      .me()
      .then((res) => {
        if (cancelled) return;
        setGuard(res.user.role === 'admin' ? { kind: 'allowed', user: res.user } : { kind: 'forbidden' });
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        // 401 = 没登录；其他错误（网络等）也给个明确提示，而不是白屏
        setGuard({ kind: 'signedOut' });
        if (!(err instanceof ApiRequestError && err.status === 401)) {
          setGuard({ kind: 'forbidden' });
        }
      });
    return () => {
      cancelled = true;
    };
  }, []);

  if (guard.kind === 'signedOut') {
    return <Navigate to="/login" replace state={{ from: '/admin' }} />;
  }

  return (
    <div className="flex min-h-full flex-col">
      <SiteHeader
        right={
          <Link
            to="/app"
            className="rounded-lg px-3 py-2 text-sm text-fg-muted transition-colors hover:bg-surface-2 hover:text-fg"
          >
            返回工作台
          </Link>
        }
      />
      <main className="flex-1">
        <Container className="py-10 sm:py-14">
          <p className="eyebrow-gold">Admin</p>
          <h1 className="title-display mt-2.5 text-[clamp(1.6rem,4vw,2.25rem)] text-fg">管理后台</h1>

          {guard.kind === 'checking' ? (
            <p className="mt-6 text-sm text-fg-muted">正在检查权限…</p>
          ) : guard.kind === 'forbidden' ? (
            <NoPermission />
          ) : (
            <>
              <p className="mt-2 text-sm text-fg-muted">当前管理员：{guard.user.email}</p>

              {/* 窄屏用横向滚动标签条，宽屏正常排开；不换行避免撑破 375px */}
              <div className="mt-8 flex gap-1 overflow-x-auto border-b border-line pb-px">
                {TABS.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => setTab(item.id)}
                    aria-current={tab === item.id ? 'page' : undefined}
                    className={
                      'shrink-0 rounded-t-lg px-3.5 py-2.5 text-sm font-medium transition ' +
                      (tab === item.id
                        ? 'border-b-2 border-fg text-fg'
                        : 'border-b-2 border-transparent text-fg-muted hover:text-fg')
                    }
                  >
                    {item.label}
                  </button>
                ))}
              </div>

              <div className="mt-8">
                {tab === 'overview' && <OverviewTab />}
                {tab === 'invites' && <InvitesTab />}
                {tab === 'users' && <UsersTab />}
                {tab === 'tasks' && <TasksTab />}
                {tab === 'ops' && <OpsTab />}
                {tab === 'system' && <SystemTab />}
              </div>
            </>
          )}
        </Container>
      </main>
    </div>
  );
}

function NoPermission(): React.JSX.Element {
  return (
    <div className="mt-8 rounded-xl border border-line bg-surface p-6">
      <h2 className="text-lg font-semibold text-fg">没有权限</h2>
      <p className="mt-2 text-sm text-fg-muted">
        这个页面只对管理员开放。如果你觉得自己应该能访问，请联系管理员确认账号角色。
      </p>
      <Link to="/app" className={buttonClass('secondary', 'mt-5')}>
        返回工作台
      </Link>
    </div>
  );
}

/** 通用加载/错误包装：三个列表页都要「加载中 → 出错 → 空 → 有数据」。 */
function Section({
  loading,
  error,
  onRetry,
  children,
}: {
  loading: boolean;
  error?: string;
  onRetry: () => void;
  children: React.ReactNode;
}): React.JSX.Element {
  if (loading) return <p className="text-sm text-fg-muted">正在加载…</p>;
  if (error) {
    return (
      <div className="rounded-lg border border-danger/40 bg-danger/10 px-4 py-3 text-sm text-danger">
        <p className="break-anywhere">{error}</p>
        <button type="button" onClick={onRetry} className={buttonClass('secondary', 'mt-3')}>
          <RefreshCw className="h-4 w-4" aria-hidden />
          重试
        </button>
      </div>
    );
  }
  return <>{children}</>;
}

function EmptyState({ title, hint }: { title: string; hint?: string }): React.JSX.Element {
  return (
    <div className="rounded-xl border border-dashed border-line bg-surface px-5 py-10 text-center">
      <p className="text-sm font-medium text-fg">{title}</p>
      {hint ? <p className="mt-1.5 text-[13px] text-fg-subtle">{hint}</p> : null}
    </div>
  );
}

// ---------- 概览 ----------

/** 抓取数据的通用小 hook：返回 data / loading / error / reload。 */
function useFetch<T>(fetcher: () => Promise<T>, deps: unknown[] = []): {
  data?: T;
  loading: boolean;
  error?: string;
  reload: () => void;
} {
  const [data, setData] = useState<T>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string>();
  const [nonce, setNonce] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(undefined);
    fetcher()
      .then((res) => {
        if (!cancelled) setData(res);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        // 统一展示后端的中文 message（api.ts 已经做过映射）
        setError(err instanceof ApiRequestError ? err.message : '加载失败，请稍后再试');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- fetcher 每次渲染都是新函数，用 deps 控制
  }, [...deps, nonce]);

  return { data, loading, error, reload: () => setNonce((n) => n + 1) };
}

function StatCard({ label, value, hint }: { label: string; value: string; hint?: string }): React.JSX.Element {
  return (
    <div className="rounded-xl border border-line bg-surface p-4">
      <p className="text-[13px] text-fg-muted">{label}</p>
      <p className="mt-1.5 text-2xl font-semibold tracking-tight text-fg tabular-nums">{value}</p>
      {hint ? <p className="mt-1 text-[12px] text-fg-subtle">{hint}</p> : null}
    </div>
  );
}

function OverviewTab(): React.JSX.Element {
  const { data, loading, error, reload } = useFetch(() => adminApi.stats());

  return (
    <Section loading={loading} error={error} onRetry={reload}>
      {data ? (
        <div className="flex flex-col gap-6">
          {/* 2 列：375px 下每列约 160px，数字放得下；不用 4 列避免挤爆 */}
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
            <StatCard label="用户数" value={formatCount(data.userCount)} />
            <StatCard label="今日任务" value={formatCount(data.todayTaskCount)} />
            <StatCard label="今日 token" value={formatCount(data.todayTokens)} />
            <StatCard label="存储占用" value={formatBytes(data.artifactBytes)} hint="产物文件合计" />
            <StatCard label="失败任务" value={formatCount(data.tasksByStatus.failed ?? 0)} />
            <StatCard label="进行中" value={formatCount((data.tasksByStatus.running ?? 0) + (data.tasksByStatus.verifying ?? 0))} />
          </div>

          <div className="rounded-xl border border-line bg-surface p-5">
            <h2 className="text-sm font-semibold text-fg">各状态任务数</h2>
            <ul className="mt-3 grid grid-cols-2 gap-x-6 gap-y-2 sm:grid-cols-3">
              {(Object.keys(TASK_STATUS_LABELS) as Array<keyof typeof TASK_STATUS_LABELS>).map((status) => (
                <li key={status} className="flex items-baseline justify-between gap-2 text-[13px]">
                  <span className="text-fg-muted">{TASK_STATUS_LABELS[status]}</span>
                  <span className="font-medium tabular-nums text-fg">{formatCount(data.tasksByStatus[status] ?? 0)}</span>
                </li>
              ))}
            </ul>
          </div>

          {/* issue #77：按用户当日用量。只显示邮箱与数字 —— 后台不需要、也不应该看到对话内容。 */}
          <div className="rounded-xl border border-line bg-surface p-5">
            <h2 className="text-sm font-semibold text-fg">按用户用量（今日任务）</h2>
            <p className="mt-1 text-[11.5px] text-fg-muted">只按任务结算的 token 统计，不含对话回合。</p>
            {data.topUserUsageByTask.length === 0 ? (
              <p className="mt-3 text-[13px] text-fg-muted">今天还没有产生用量的用户。</p>
            ) : (
              <table className="mt-3 w-full text-[13px]">
                <thead>
                  <tr className="text-left text-fg-muted">
                    <th className="py-1 font-normal">邮箱</th>
                    <th className="py-1 text-right font-normal">token</th>
                  </tr>
                </thead>
                <tbody>
                  {data.topUserUsageByTask.map((row) => (
                    <tr key={row.email} className="border-t border-line/60">
                      <td className="max-w-0 truncate py-1.5 text-fg" title={row.email}>{row.email}</td>
                      <td className="py-1.5 text-right font-medium tabular-nums text-fg">{formatCount(row.tokens)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>

          {/* issue #115：近 7 天按 kind 汇总。攒数据用来看「重活到底重在哪」，不参与任务流程。 */}
          <OpsStatsCard />
        </div>
      ) : null}
    </Section>
  );
}

/**
 * 近 7 天的重活汇总（issue #115）。独立请求：统计接口挂了不该让概览页整页报错，
 * 所以它自己管理 loading / 错误，取不到就显示一句「暂时取不到」。
 */
function OpsStatsCard(): React.JSX.Element {
  const { data, loading, error } = useFetch(() => adminApi.opsStats());

  return (
    <div className="rounded-xl border border-line bg-surface p-5 md:col-span-2">
      <h2 className="text-sm font-semibold text-fg">近 7 天重活占用</h2>
      <p className="mt-1 text-[11.5px] text-fg-muted">
        按每一次重活分别统计（验收 / 渲染 / 耗时超过 5 秒的命令）。读不到的样本不计入平均与 P90，但计入次数。
      </p>
      {loading ? (
        <p className="mt-3 text-[13px] text-fg-subtle">加载中…</p>
      ) : error ? (
        <p className="mt-3 text-[13px] text-fg-subtle">暂时取不到重活统计（{error}）</p>
      ) : data ? (
        <OpsKindsTable kinds={data.kinds} />
      ) : null}
    </div>
  );
}

/**
 * 按 kind 的统计表（概览卡片与「重活统计」页共用，避免两处渲染逻辑漂移）。
 * 十列：重活 / 次数 / CPU 平均·P90 / 峰值平均·P90 / 用时平均·P90 / 排队平均·P90 / 降级次数。
 *
 * 「排队」= 拿重活令牌排了多久（毫秒）。开关关闭或该 kind 不占令牌时后端给 null，
 * 显示「—」而不是 0 —— 「没排队」和「不适用」是两件事（后者说明令牌没启用）。
 */
function OpsKindsTable({ kinds }: { kinds: OpKindStats[] }): React.JSX.Element {
  return (
    <div className="mt-3 overflow-x-auto">
      <table className="w-full min-w-[44rem] text-[13px]">
        <thead>
          <tr className="text-left text-fg-muted">
            <th className="py-1 font-normal">重活</th>
            <th className="py-1 text-right font-normal">次数</th>
            <th className="py-1 text-right font-normal">CPU 平均</th>
            <th className="py-1 text-right font-normal">CPU P90</th>
            <th className="py-1 text-right font-normal">峰值平均</th>
            <th className="py-1 text-right font-normal">峰值 P90</th>
            <th className="py-1 text-right font-normal">用时平均</th>
            <th className="py-1 text-right font-normal">用时 P90</th>
            <th className="py-1 text-right font-normal" title="拿重活令牌排队等待的时间">排队平均</th>
            <th className="py-1 text-right font-normal" title="拿重活令牌排队等待的时间">排队 P90</th>
            <th className="py-1 text-right font-normal" title="等超时、没拿到令牌就照常执行的次数">降级</th>
          </tr>
        </thead>
        <tbody>
          {kinds.map((row) => (
            <tr key={row.kind} className="border-t border-line/60">
              <td className="py-1.5 text-fg">{OP_KIND_LABELS[row.kind] ?? row.kind}</td>
              <td className="py-1.5 text-right tabular-nums text-fg">{formatCount(row.count)}</td>
              <td className="py-1.5 text-right tabular-nums text-fg-muted">{formatCpuMs(row.cpuMs.avg)}</td>
              <td className="py-1.5 text-right tabular-nums text-fg-muted">{formatCpuMs(row.cpuMs.p90)}</td>
              <td className="py-1.5 text-right tabular-nums text-fg-muted">{formatBytes(row.memPeakBytes.avg)}</td>
              <td className="py-1.5 text-right tabular-nums text-fg-muted">{formatBytes(row.memPeakBytes.p90)}</td>
              <td className="py-1.5 text-right tabular-nums text-fg-muted">{formatCpuMs(row.wallMs.avg)}</td>
              <td className="py-1.5 text-right tabular-nums text-fg-muted">{formatCpuMs(row.wallMs.p90)}</td>
              <td className="py-1.5 text-right tabular-nums text-fg-muted">{formatCpuMs(row.tokenWaitMs.avg)}</td>
              <td className="py-1.5 text-right tabular-nums text-fg-muted">{formatCpuMs(row.tokenWaitMs.p90)}</td>
              <td
                className="py-1.5 text-right tabular-nums text-fg-muted"
                title={row.tokenDegraded > 0 ? '有降级：这些重活没拿到令牌就执行了' : undefined}
              >
                <span className={row.tokenDegraded > 0 ? 'font-medium text-fg' : undefined}>
                  {formatCount(row.tokenDegraded)}
                </span>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/**
 * 「重活统计」页：完整版。
 *
 * 两半：
 *   1. 近 7 天按 kind 的实测占用（/api/admin/ops-stats，与概览卡片的表同源）
 *   2. 重活令牌的实时状态（/api/admin/heavy-tokens：已用份额 / 总份额 / 排队长度）
 *
 * 两个请求各自管理 loading / 错误：令牌面板挂了不该让统计表也看不见，反过来也一样。
 */
function OpsTab(): React.JSX.Element {
  return (
    <div className="space-y-4">
      <div className="rounded-xl border border-line bg-surface p-5">
        <h2 className="text-sm font-semibold text-fg">按 kind 的实测占用（近 7 天）</h2>
        <p className="mt-1 text-[11.5px] text-fg-muted">
          每一次重活单独记一行（验收 / 渲染 / 耗时超过 5 秒的命令）。读不到的样本（cgroup 读不到）
          <strong className="font-medium text-fg">不计入</strong>平均与 P90，但计入次数 —— 所以「次数 &gt; 样本数」是正常的。
        </p>
        <OpsStatsSection />
      </div>

      <HeavyTokenCard />
    </div>
  );
}

/** 统计表的加载 / 错误包装（OpsTab 用，把 useFetch 的三种状态各渲染一次）。 */
function OpsStatsSection(): React.JSX.Element {
  const { data, loading, error } = useFetch(() => adminApi.opsStats());
  if (loading) return <p className="mt-3 text-[13px] text-fg-subtle">加载中…</p>;
  if (error) return <p className="mt-3 text-[13px] text-fg-subtle">暂时取不到重活统计（{error}）</p>;
  if (!data) return <p className="mt-3 text-[13px] text-fg-subtle">还没有数据。</p>;
  return <OpsKindsTable kinds={data.kinds} />;
}

/**
 * 重活令牌的实时状态。
 *
 * 三个状态要分清楚（这是这个页面存在的意义）：
 *   - 未启用：`enabled: false` —— worker 不走令牌（`HEAVY_TOKEN_ENABLED` 没开），这时不该显示「0 份在用」；
 *   - 已启用：显示 已用 / 总份额 + 排队数；
 *   - 读不到：`error` 有值 —— 说明 Redis 出问题了，显示原因而不是假装 0。
 */
function HeavyTokenCard(): React.JSX.Element {
  const { data, loading, error } = useFetch(() => adminApi.heavyTokens());

  return (
    <div className="rounded-xl border border-line bg-surface p-5">
      <h2 className="text-sm font-semibold text-fg">当前令牌</h2>
      <p className="mt-1 text-[11.5px] text-fg-muted">
        沙箱只在重活（截图验收 / 转 PDF / 视频渲染）时占 CPU 份额，等模型回复时不占。
        这里显示此刻占了多少份额、有几个重活在排队。
      </p>
      {loading ? (
        <p className="mt-3 text-[13px] text-fg-subtle">加载中…</p>
      ) : error ? (
        <p className="mt-3 text-[13px] text-fg-subtle">暂时取不到令牌状态（{error}）</p>
      ) : !data ? null : !data.enabled ? (
        <p className="mt-3 text-[13px] text-fg-subtle">
          未启用（HEAVY_TOKEN_ENABLED 没打开）。现在 worker 不做重活限流，所有重活直接执行。
        </p>
      ) : data.error ? (
        <p className="mt-3 text-[13px] text-fg-subtle">读不到令牌状态：{data.error}</p>
      ) : (
        <div className="mt-4 grid gap-3 sm:grid-cols-2">
          <TokenStat
            label="已用份额"
            value={`${formatCount(data.used ?? 0)} / ${formatCount(data.total ?? 0)}`}
            hint="进行中的重活按权重扣份（截图 1 / PDF 1 / 视频 3）"
          />
          <TokenStat
            label="排队中"
            value={formatCount(data.queued ?? 0)}
            hint="拿不到份额、在原地等的重活数"
          />
        </div>
      )}
    </div>
  );
}

/** 令牌面板里的一个数字块。 */
function TokenStat({ label, value, hint }: { label: string; value: string; hint: string }): React.JSX.Element {
  return (
    <div className="rounded-lg border border-line/70 bg-surface-2/40 px-4 py-3">
      <p className="text-[11.5px] font-medium uppercase tracking-wide text-fg-subtle">{label}</p>
      <p className="mt-1 text-xl font-semibold tabular-nums text-fg">{value}</p>
      <p className="mt-1 text-[11.5px] text-fg-muted">{hint}</p>
    </div>
  );
}

// ---------- 邀请码 ----------

function InvitesTab(): React.JSX.Element {
  const { data, loading, error, reload } = useFetch(() => adminApi.invites());
  const [maxUses, setMaxUses] = useState('');
  const [expiresInDays, setExpiresInDays] = useState('');
  const [fieldErrors, setFieldErrors] = useState<InviteFormErrors>({});
  const [formError, setFormError] = useState<string>();
  const [creating, setCreating] = useState(false);
  const [created, setCreated] = useState<Invite>();

  async function onSubmit(e: FormEvent): Promise<void> {
    e.preventDefault();
    setFormError(undefined);
    setCreated(undefined);
    const errors = validateInviteForm({ maxUses, expiresInDays });
    setFieldErrors(errors);
    if (Object.keys(errors).length > 0) return;

    setCreating(true);
    try {
      const res = await adminApi.createInvite(toCreateInviteInput({ maxUses, expiresInDays }));
      setCreated(res.invite);
      setMaxUses('');
      setExpiresInDays('');
      reload();
    } catch (err) {
      setFormError(err instanceof ApiRequestError ? err.message : '生成失败，请稍后再试');
    } finally {
      setCreating(false);
    }
  }

  return (
    <div className="flex flex-col gap-6">
      <form onSubmit={onSubmit} className="rounded-xl border border-line bg-surface p-5" noValidate>
        <h2 className="text-sm font-semibold text-fg">生成邀请码</h2>
        <p className="mt-1 text-[13px] text-fg-muted">两项都留空 = 只能使用 1 次、永不过期。</p>

        <div className="mt-4 flex flex-col gap-4 sm:flex-row sm:items-start">
          <Field id="maxUses" label="可用次数（可选）" error={fieldErrors.maxUses}>
            <input
              id="maxUses"
              type="text"
              inputMode="numeric"
              className={inputClass}
              placeholder="1"
              value={maxUses}
              onChange={(e) => setMaxUses(e.target.value)}
              aria-invalid={fieldErrors.maxUses ? true : undefined}
              aria-describedby={fieldErrors.maxUses ? 'maxUses-error' : undefined}
            />
          </Field>
          <Field id="expiresInDays" label="有效天数（可选）" error={fieldErrors.expiresInDays}>
            <input
              id="expiresInDays"
              type="text"
              inputMode="numeric"
              className={inputClass}
              placeholder="不过期"
              value={expiresInDays}
              onChange={(e) => setExpiresInDays(e.target.value)}
              aria-invalid={fieldErrors.expiresInDays ? true : undefined}
              aria-describedby={fieldErrors.expiresInDays ? 'expiresInDays-error' : undefined}
            />
          </Field>
        </div>

        <div className="mt-4 flex flex-col gap-3">
          <FormAlert message={formError} />
          <button type="submit" className={buttonClass('primary', 'sm:self-start')} disabled={creating}>
            <Plus className="h-4 w-4" aria-hidden />
            {creating ? '生成中…' : '生成邀请码'}
          </button>
        </div>

        {created ? <CreatedInvite invite={created} /> : null}
      </form>

      <Section loading={loading} error={error} onRetry={reload}>
        {data && data.invites.length === 0 ? (
          <EmptyState title="还没有邀请码" hint="用上面的表单生成第一个。" />
        ) : (
          data && <InviteList invites={data.invites} />
        )}
      </Section>
    </div>
  );
}

function CreatedInvite({ invite }: { invite: Invite }): React.JSX.Element {
  const [copied, setCopied] = useState(false);

  async function copy(): Promise<void> {
    try {
      await navigator.clipboard.writeText(invite.code);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // 非 HTTPS 或浏览器拒绝时剪贴板不可用：让用户手动选中（下面就是可选中的文本）
      setCopied(false);
    }
  }

  return (
    <div className="mt-4 rounded-lg border border-line bg-surface-2 p-4">
      <p className="text-[13px] text-fg-muted">新邀请码（只显示这一次，请立即复制保存）</p>
      <div className="mt-2 flex flex-col gap-2 sm:flex-row sm:items-center">
        <code className="select-all break-all rounded-md bg-surface px-3 py-2 font-mono text-sm text-fg">
          {invite.code}
        </code>
        <button type="button" onClick={() => void copy()} className={buttonClass('secondary', 'sm:shrink-0')}>
          {copied ? <Check className="h-4 w-4" aria-hidden /> : <Copy className="h-4 w-4" aria-hidden />}
          {copied ? '已复制' : '复制'}
        </button>
      </div>
      <p className="mt-2 text-[12px] text-fg-subtle">
        可用 {invite.maxUses} 次 · {formatExpiry(invite.expiresAt)}
      </p>
    </div>
  );
}

function InviteList({ invites }: { invites: Invite[] }): React.JSX.Element {
  return (
    <>
      {/* 窄屏卡片，宽屏表格（issue：375px 不许横向滚动） */}
      <ul className="flex flex-col gap-3 sm:hidden">
        {invites.map((invite) => (
          <li key={invite.id} className="rounded-xl border border-line bg-surface p-4">
            <code className="break-all font-mono text-sm text-fg">{invite.code}</code>
            <dl className="mt-2 grid grid-cols-2 gap-x-4 gap-y-1 text-[13px]">
              <dt className="text-fg-muted">已用 / 上限</dt>
              <dd className="text-right font-medium tabular-nums text-fg">
                {invite.usedCount} / {invite.maxUses}
              </dd>
              <dt className="text-fg-muted">过期</dt>
              <dd className="text-right text-fg">{formatExpiry(invite.expiresAt)}</dd>
              <dt className="text-fg-muted">状态</dt>
              <dd className="text-right">
                <UsableBadge usable={isInviteUsable(invite)} />
              </dd>
            </dl>
          </li>
        ))}
      </ul>

      <div className="hidden overflow-hidden rounded-xl border border-line sm:block">
        <table className="w-full border-collapse text-sm">
          <thead className="bg-surface-2 text-left text-[13px] text-fg-muted">
            <tr>
              <th scope="col" className="px-4 py-2.5 font-medium">码</th>
              <th scope="col" className="px-4 py-2.5 font-medium">已用 / 上限</th>
              <th scope="col" className="px-4 py-2.5 font-medium">过期时间</th>
              <th scope="col" className="px-4 py-2.5 font-medium">状态</th>
            </tr>
          </thead>
          <tbody>
            {invites.map((invite) => (
              <tr key={invite.id} className="border-t border-line">
                <td className="px-4 py-2.5 font-mono text-[13px] text-fg">{invite.code}</td>
                <td className="px-4 py-2.5 tabular-nums text-fg">
                  {invite.usedCount} / {invite.maxUses}
                </td>
                <td className="px-4 py-2.5 text-fg">{formatExpiry(invite.expiresAt)}</td>
                <td className="px-4 py-2.5">
                  <UsableBadge usable={isInviteUsable(invite)} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}

function UsableBadge({ usable }: { usable: boolean }): React.JSX.Element {
  // 统一走 StatusPill 的胶囊样式（可用 = 通过绿，不可用 = 中性）
  return <UsablePill usable={usable} />;
}

// ---------- 用户 ----------

function UsersTab(): React.JSX.Element {
  const { data, loading, error, reload } = useFetch(() => adminApi.users());
  // 保存成功的提示放在这一层：列表刷新会卸载编辑器，「已保存」写在编辑器里会被立刻清掉。
  const [notice, setNotice] = useState<string>();

  return (
    <div className="flex flex-col gap-3">
      {notice ? (
        <p role="status" className="rounded-lg border border-jade/40 bg-jade/10 px-3.5 py-2.5 text-[13px] text-jade">
          {notice}
        </p>
      ) : null}
      <Section loading={loading} error={error} onRetry={reload}>
        {data && data.users.length === 0 ? (
          <EmptyState title="还没有用户" hint="用邀请码注册后就会出现在这里。" />
        ) : (
          data && (
            <UserList
              users={data.users}
              onSaved={(email) => {
                setNotice(`已保存 ${email} 的限制`);
                reload();
              }}
            />
          )
        )}
      </Section>
    </div>
  );
}

/**
 * 用户列表 + 按用户的限制（并发 / 每分钟提交 / 每日 token 额度）。
 * 限制为空 = 用全站默认；「编辑」展开一行表单，「恢复默认」把三项清成 NULL。
 */
function UserList({ users, onSaved }: { users: AdminUser[]; onSaved: (email: string) => void }): React.JSX.Element {
  const [editingId, setEditingId] = useState<number | null>(null);
  const editingUser = users.find((user) => user.id === editingId) ?? null;
  const editing = (id: number): boolean => editingId === id;

  return (
    <>
      <p className="mb-3 text-[13px] text-fg-subtle">
        限制为空 = 用全站默认。「编辑」可以按用户调并发上限、每分钟提交次数、每日 token 额度（压测单账号时用）。
      </p>

      <ul className="flex flex-col gap-3 sm:hidden">
        {users.map((user) => (
          <li key={user.id} className="rounded-xl border border-line bg-surface p-4">
            <p className="break-anywhere text-sm font-medium text-fg">{user.email}</p>
            <p className="mt-1 text-[13px] text-fg-muted">
              {user.role === 'admin' ? '管理员' : '普通用户'} ·{' '}
              {new Date(user.createdAt).toLocaleDateString('zh-CN')} 注册
            </p>
            <p className="mt-1.5 text-[13px] text-fg-muted">限制：{formatUserLimits(user.limits)}</p>
            <button
              type="button"
              onClick={() => setEditingId(editing(user.id) ? null : user.id)}
              className={buttonClass('secondary', 'mt-3 px-3 py-2 text-[13px]')}
              aria-expanded={editing(user.id)}
            >
              <Pencil className="h-3.5 w-3.5" aria-hidden />
              {editing(user.id) ? '收起' : '编辑限制'}
            </button>
          </li>
        ))}
      </ul>

      <div className="hidden overflow-hidden rounded-xl border border-line sm:block">
        <table className="w-full border-collapse text-sm">
          <thead className="bg-surface-2 text-left text-[13px] text-fg-muted">
            <tr>
              <th scope="col" className="px-4 py-2.5 font-medium">ID</th>
              <th scope="col" className="px-4 py-2.5 font-medium">邮箱</th>
              <th scope="col" className="px-4 py-2.5 font-medium">角色</th>
              <th scope="col" className="px-4 py-2.5 font-medium">限制</th>
              <th scope="col" className="px-4 py-2.5 font-medium">注册时间</th>
              <th scope="col" className="px-4 py-2.5 font-medium">
                <span className="sr-only">操作</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {users.map((user) => (
              <tr key={user.id} className="border-t border-line">
                <td className="px-4 py-2.5 tabular-nums text-fg-muted">{user.id}</td>
                <td className="px-4 py-2.5 text-fg">{user.email}</td>
                <td className="px-4 py-2.5 text-fg">{user.role === 'admin' ? '管理员' : '普通用户'}</td>
                <td className="px-4 py-2.5 text-fg-muted">{formatUserLimits(user.limits)}</td>
                <td className="px-4 py-2.5 text-fg-muted">
                  {new Date(user.createdAt).toLocaleString('zh-CN')}
                </td>
                <td className="px-4 py-2.5 text-right">
                  <button
                    type="button"
                    onClick={() => setEditingId(editing(user.id) ? null : user.id)}
                    className={buttonClass('ghost', 'px-3 py-1.5 text-[13px]')}
                    aria-expanded={editing(user.id)}
                  >
                    {editing(user.id) ? '收起' : '编辑'}
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {/* 编辑器只渲染一份（两种布局共用），避免同一用户出现两套输入框 / 重复的 label id */}
      {editingUser ? (
        <div className="mt-4 rounded-xl border border-line bg-surface p-4">
          <p className="mb-3 text-[13px] text-fg-muted">
            正在编辑：<span className="break-anywhere font-medium text-fg">{editingUser.email}</span>
          </p>
          <UserLimitsEditor
            // key：换一个用户编辑时必须重新初始化输入框（否则会带着上一个用户的值）
            key={editingUser.id}
            user={editingUser}
            onSaved={() => {
              const email = editingUser.email;
              setEditingId(null);
              onSaved(email);
            }}
            onClose={() => setEditingId(null)}
          />
        </div>
      ) : null}
    </>
  );
}

/** 单个用户的三项限制表单：保存（空串 = 默认）/ 恢复默认（三项清成 NULL）/ 关闭。 */
function UserLimitsEditor({
  user,
  onSaved,
  onClose,
}: {
  user: AdminUser;
  onSaved: () => void;
  onClose: () => void;
}): React.JSX.Element {
  const [values, setValues] = useState<UserLimitsFormValues>(() => toUserLimitsFormValues(user.limits));
  const [errors, setErrors] = useState<UserLimitsFormErrors>({});
  const [formError, setFormError] = useState<string>();
  const [hint, setHint] = useState<string>();
  const [saving, setSaving] = useState(false);
  // 打开编辑时的值：保存时只发变化的字段（两个管理员改不同字段不会互相覆盖）
  const initial = toUserLimitsFormValues(user.limits);

  async function save(payload: UpdateUserLimitsInput): Promise<void> {
    setSaving(true);
    setFormError(undefined);
    setHint(undefined);
    try {
      await adminApi.updateUserLimits(user.id, payload);
      // 成功提示由 UsersTab 显示（列表刷新会卸载本组件，写在这里会被立刻清掉）
      onSaved();
    } catch (err) {
      setFormError(err instanceof ApiRequestError ? err.message : '保存失败，请稍后再试');
    } finally {
      setSaving(false);
    }
  }

  function onSubmit(e: FormEvent): void {
    e.preventDefault();
    const next = validateUserLimitsForm(values);
    setErrors(next);
    if (Object.keys(next).length > 0) return;
    const payload = diffUserLimitsInput(values, initial);
    if (Object.keys(payload).length === 0) {
      setHint('没有改动');
      return;
    }
    void save(payload);
  }

  function restoreDefaults(): void {
    setValues({ maxRunning: '', submitsPerMinute: '', dailyTokenBudget: '' });
    setErrors({});
    void save({ maxRunning: null, submitsPerMinute: null, dailyTokenBudget: null });
  }

  const renderField = (key: keyof UserLimitsFormValues, label: string, hint: string): React.JSX.Element => {
    const id = `limits-${user.id}-${key}`;
    return (
      <Field id={id} label={label} error={errors[key]} hint={hint}>
        <input
          id={id}
          type="text"
          inputMode="numeric"
          className={inputClass}
          value={values[key]}
          placeholder="默认"
          onChange={(e) => setValues((prev) => ({ ...prev, [key]: e.target.value }))}
          aria-invalid={errors[key] ? true : undefined}
          aria-describedby={errors[key] ? `${id}-error` : `${id}-hint`}
        />
      </Field>
    );
  };

  return (
    <form onSubmit={onSubmit} noValidate className="flex flex-col gap-3">
      <div className="grid gap-3 sm:grid-cols-3">
        {renderField('maxRunning', '并发上限', `同时进行中的任务数；留空 = 默认（${LIMITS.maxRunningPerUser}）`)}
        {renderField('submitsPerMinute', '每分钟提交', `留空 = 默认（${LIMITS.submitsPerMinute}）`)}
        {renderField('dailyTokenBudget', '每日 token 额度', '留空 = 按部署配置的默认；单位 token')}
      </div>
      <FormAlert message={formError} />
      {hint ? (
        <p role="status" className="text-[13px] text-fg-subtle">
          {hint}
        </p>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <button type="submit" className={buttonClass('primary', 'px-3.5 py-2 text-[13px]')} disabled={saving}>
          <Save className="h-3.5 w-3.5" aria-hidden />
          {saving ? '保存中…' : '保存'}
        </button>
        <button
          type="button"
          onClick={restoreDefaults}
          className={buttonClass('secondary', 'px-3.5 py-2 text-[13px]')}
          disabled={saving}
        >
          <RotateCcw className="h-3.5 w-3.5" aria-hidden />
          恢复默认
        </button>
        <button
          type="button"
          onClick={onClose}
          className={buttonClass('ghost', 'px-3.5 py-2 text-[13px]')}
          disabled={saving}
        >
          关闭
        </button>
      </div>
      <p className="text-[12px] text-fg-subtle">
        合法值：1 ~ {USER_LIMIT_MAX.toLocaleString('zh-CN')} 的整数；留空 = 恢复该项的默认。
      </p>
    </form>
  );
}

// ---------- 任务 ----------

function TasksTab(): React.JSX.Element {
  const [status, setStatus] = useState<string>('');
  const { data, loading, error, reload } = useFetch(() => adminApi.tasks({ status: status as never }), [status]);

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-2">
        <label htmlFor="taskStatus" className="text-[13px] text-fg-muted">
          按状态筛选
        </label>
        <select
          id="taskStatus"
          value={status}
          onChange={(e) => setStatus(e.target.value)}
          className="rounded-lg border border-line bg-surface px-3 py-2 text-sm text-fg outline-none focus:border-fg/40 focus:ring-2 focus:ring-fg/10"
        >
          {ADMIN_TASK_FILTERS.map((item) => (
            <option key={item.value} value={item.value}>
              {item.label}
            </option>
          ))}
        </select>
        <button type="button" onClick={reload} className={buttonClass('ghost', 'px-3 py-2')}>
          <RefreshCw className="h-4 w-4" aria-hidden />
          刷新
        </button>
      </div>

      <Section loading={loading} error={error} onRetry={reload}>
        {data && data.tasks.length === 0 ? (
          <EmptyState
            title={status ? '这个状态下没有任务' : '还没有任务'}
            hint={status ? '换个状态试试。' : '用户在工作台提交任务后会出现在这里。'}
          />
        ) : (
          data && <TaskList tasks={data.tasks} />
        )}
      </Section>
    </div>
  );
}

// ---------- 重活记录（issue #115） ----------

/**
 * 一个任务的重活记录：点开才请求（任务列表一页 50 行，不该先拉全部 ops）。
 * `compact` 用在桌面表格的窄列里，只显示摘要按钮。
 */
function TaskOps({ taskId, compact = false }: { taskId: string; compact?: boolean }): React.JSX.Element {
  const [open, setOpen] = useState(false);
  const [ops, setOps] = useState<TaskOp[] | null>(null);
  const [error, setError] = useState<string>();
  const [loading, setLoading] = useState(false);

  const toggle = (): void => {
    const next = !open;
    setOpen(next);
    // 已经加载过 / 正在加载就不重复请求
    if (!next || ops !== null || loading) return;
    setLoading(true);
    setError(undefined);
    void adminApi.taskOps(taskId)
      .then(({ ops: list }) => setOps(list))
      .catch((cause: unknown) => setError(cause instanceof ApiRequestError ? cause.message : '无法加载重活记录'))
      .finally(() => setLoading(false));
  };

  const label = ops === null ? '展开' : `${ops.length} 条`;
  return (
    <div className={compact ? 'flex flex-col items-start gap-1' : 'mt-2'}>
      <button
        type="button"
        className={buttonClass('ghost', 'px-2 py-1 text-[12px]')}
        aria-expanded={open}
        onClick={toggle}
      >
        {open ? '收起' : label}
      </button>
      {open && (
        <div className="w-full">
          {loading && <p className="text-[12px] text-fg-subtle">加载中…</p>}
          {error && <p className="text-[12px] text-red-500">{error}</p>}
          {ops && ops.length === 0 && <p className="text-[12px] text-fg-subtle">这个任务没有记录到重活。</p>}
          {ops && ops.length > 0 && (
            <ul className="mt-1 flex flex-col gap-1">
              {ops.map((op) => (
                <li key={op.id} className="text-[12px] text-fg-muted">
                  <span className={op.ok ? 'text-fg' : 'text-red-500'}>{OP_KIND_LABELS[op.kind] ?? op.kind}</span>
                  {' · '}CPU {formatCpuMs(op.cpuMs)}
                  {' · '}峰值 {formatBytes(op.memPeakBytes)}
                  {' · '}用时 {formatCpuMs(op.wallMs)}
                  {op.detail && <span className="text-fg-subtle"> · {op.detail}</span>}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}

function TaskList({ tasks }: { tasks: Task[] }): React.JSX.Element {
  return (
    <>
      <ul className="flex flex-col gap-3 sm:hidden">
        {tasks.map((task) => (
          <li key={task.id} className="rounded-xl border border-line bg-surface p-4">
            <div className="flex items-start justify-between gap-2">
              <code className="break-all font-mono text-[12px] text-fg-muted">{task.id}</code>
              <StatusBadge status={task.status} />
            </div>
            <p className="mt-2 break-anywhere text-sm text-fg">{task.prompt}</p>
            <p className="mt-1.5 text-[12px] text-fg-subtle">
              {task.type} · {new Date(task.createdAt).toLocaleString('zh-CN')} · token {task.tokensIn + task.tokensOut}
            </p>
            <p className="mt-1 text-[12px] text-fg-subtle">
              沙箱 {formatCpuMs(task.sandboxCpuMs)} agent · {formatCpuMs(task.sandboxVerifyCpuMs)} 验收 · 峰值 {formatBytes(task.sandboxMemPeakBytes)} · 用时 {formatCpuMs(task.sandboxWallMs)}
            </p>
            <TaskOps taskId={task.id} />
          </li>
        ))}
      </ul>

      <div className="hidden overflow-hidden rounded-xl border border-line sm:block">
        <table className="w-full border-collapse text-sm">
          <thead className="bg-surface-2 text-left text-[13px] text-fg-muted">
            <tr>
              <th scope="col" className="px-4 py-2.5 font-medium">任务</th>
              <th scope="col" className="px-4 py-2.5 font-medium">状态</th>
              <th scope="col" className="px-4 py-2.5 font-medium">类型</th>
              <th scope="col" className="px-4 py-2.5 font-medium">tokens</th>
              <th scope="col" className="px-4 py-2.5 font-medium" title="agent 阶段 CPU（写代码、等模型）">CPU agent</th>
              <th scope="col" className="px-4 py-2.5 font-medium" title="验收阶段 CPU（截图 / 转 PDF / 渲染）">CPU 验收</th>
              <th scope="col" className="px-4 py-2.5 font-medium" title="cgroup memory.peak">内存峰值</th>
              <th scope="col" className="px-4 py-2.5 font-medium" title="任务 wall time">用时</th>
              <th scope="col" className="px-4 py-2.5 font-medium">创建时间</th>
              <th scope="col" className="px-4 py-2.5 font-medium" title="每一次重活的实测占用（issue #115）">重活</th>
            </tr>
          </thead>
          <tbody>
            {tasks.map((task) => (
              <tr key={task.id} className="border-t border-line">
                <td className="max-w-[22rem] px-4 py-2.5">
                  <p className="truncate text-fg">{task.prompt}</p>
                  <code className="font-mono text-[11px] text-fg-subtle">{task.id}</code>
                </td>
                <td className="px-4 py-2.5">
                  <StatusBadge status={task.status} />
                </td>
                <td className="px-4 py-2.5 text-fg-muted">{task.type}</td>
                <td className="px-4 py-2.5 tabular-nums text-fg-muted">{task.tokensIn + task.tokensOut}</td>
                <td className="px-4 py-2.5 tabular-nums text-fg-muted">{formatCpuMs(task.sandboxCpuMs)}</td>
                <td className="px-4 py-2.5 tabular-nums text-fg-muted">{formatCpuMs(task.sandboxVerifyCpuMs)}</td>
                <td className="px-4 py-2.5 tabular-nums text-fg-muted">{formatBytes(task.sandboxMemPeakBytes)}</td>
                <td className="px-4 py-2.5 tabular-nums text-fg-muted">{formatCpuMs(task.sandboxWallMs)}</td>
                <td className="px-4 py-2.5 text-fg-muted">{new Date(task.createdAt).toLocaleString('zh-CN')}</td>
                <td className="px-4 py-2.5">
                  <TaskOps taskId={task.id} compact />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}

function StatusBadge({ status }: { status: Task['status'] }): React.JSX.Element {
  // 全站统一的状态胶囊：done 绿、failed 红、running/verifying 金、其余中性
  return <StatusPill status={status} />;
}
