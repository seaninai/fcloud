import { Fragment, useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { Navigate, Link } from 'react-router-dom';
import { Check, Copy, Pencil, Plus, RefreshCw, RotateCcw, Save } from 'lucide-react';
import { LIMITS } from '@fcloud/shared';
import type { Invite, Task, User } from '@fcloud/shared';
import { Container, SiteHeader } from '../components/SiteHeader.js';
import { Field, FormAlert, buttonClass, inputClass } from '../components/ui.js';
import { StatusPill, UsablePill } from '../components/StatusPill.js';
import { ApiRequestError, api } from '../api.js';
import { I18nProvider, useI18n, type MessageKey } from '../i18n.js';
import { SystemTab } from './AdminSystem.js';
import {
  TASK_STATUSES,
  USER_LIMIT_MAX,
  adminApi,
  adminTaskFilters,
  diffUserLimitsInput,
  formatBytes,
  formatCount,
  formatCpuMs,
  formatExpiry,
  formatUserLimits,
  isInviteUsable,
  opKindLabel,
  taskStatusLabel,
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

/** 标签文字走 i18n（admin.tab.*）。 */
const TABS: Array<{ id: Tab; key: MessageKey }> = [
  { id: 'overview', key: 'admin.tab.overview' },
  { id: 'invites', key: 'admin.tab.invites' },
  { id: 'users', key: 'admin.tab.users' },
  { id: 'tasks', key: 'admin.tab.tasks' },
  { id: 'ops', key: 'admin.tab.ops' },
  { id: 'system', key: 'admin.tab.system' },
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
  // /app 以外页面自己包一层 Provider（与 Login / Landing 一致）
  return (
    <I18nProvider>
      <AdminConsole />
    </I18nProvider>
  );
}

function AdminConsole(): React.JSX.Element {
  const { lang, setLang, t } = useI18n();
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
          <div className="flex items-center gap-1">
            {/* 语言切换：与登录 / 首页同一个交互（按钮文案是目标语言的自称） */}
            <button
              type="button"
              data-lang-switch="1"
              onClick={() => setLang(lang === 'zh' ? 'en' : 'zh')}
              aria-label={t('admin.langSwitchLabel')}
              className="rounded-lg px-3 py-2 text-sm text-fg-muted transition-colors hover:bg-surface-2 hover:text-fg"
            >
              {t('admin.langSwitch')}
            </button>
            <Link
              to="/app"
              className="rounded-lg px-3 py-2 text-sm text-fg-muted transition-colors hover:bg-surface-2 hover:text-fg"
            >
              {t('admin.backToApp')}
            </Link>
          </div>
        }
      />
      <main className="flex-1">
        <Container className="py-10 sm:py-14">
          <p className="eyebrow-gold">Admin</p>
          <h1 className="title-display mt-2.5 text-[clamp(1.6rem,4vw,2.25rem)] text-fg">{t('admin.title')}</h1>

          {guard.kind === 'checking' ? (
            <p className="mt-6 text-sm text-fg-muted">{t('admin.checkingPermission')}</p>
          ) : guard.kind === 'forbidden' ? (
            <NoPermission />
          ) : (
            <>
              <p className="mt-2 text-sm text-fg-muted">{t('admin.currentAdmin', { email: guard.user.email })}</p>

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
                    {t(item.key)}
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
  const { t } = useI18n();
  return (
    <div className="mt-8 rounded-xl border border-line bg-surface p-6">
      <h2 className="text-lg font-semibold text-fg">{t('admin.noPermissionTitle')}</h2>
      <p className="mt-2 text-sm text-fg-muted">{t('admin.noPermissionBody')}</p>
      <Link to="/app" className={buttonClass('secondary', 'mt-5')}>
        {t('admin.backToApp')}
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
  const { t } = useI18n();
  if (loading) return <p className="text-sm text-fg-muted">{t('admin.loading')}</p>;
  if (error) {
    return (
      <div className="rounded-lg border border-danger/40 bg-danger/10 px-4 py-3 text-sm text-danger">
        <p className="break-anywhere">{error}</p>
        <button type="button" onClick={onRetry} className={buttonClass('secondary', 'mt-3')}>
          <RefreshCw className="h-4 w-4" aria-hidden />
          {t('admin.retry')}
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
  const { t } = useI18n();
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
        // 统一展示后端的中文 message（api.ts 已经做过映射；英文界面下它给英文）
        setError(err instanceof ApiRequestError ? err.message : t('admin.loadFailed'));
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
  const { lang, t } = useI18n();
  const { data, loading, error, reload } = useFetch(() => adminApi.stats());

  return (
    <Section loading={loading} error={error} onRetry={reload}>
      {data ? (
        <div className="flex flex-col gap-6">
          {/* 2 列：375px 下每列约 160px，数字放得下；不用 4 列避免挤爆 */}
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
            <StatCard label={t('admin.stat.users')} value={formatCount(data.userCount, lang)} />
            <StatCard label={t('admin.stat.todayTasks')} value={formatCount(data.todayTaskCount, lang)} />
            <StatCard label={t('admin.stat.todayTokens')} value={formatCount(data.todayTokens, lang)} />
            <StatCard
              label={t('admin.stat.storage')}
              value={formatBytes(data.artifactBytes)}
              hint={t('admin.stat.storageHint')}
            />
            <StatCard label={t('admin.stat.failedTasks')} value={formatCount(data.tasksByStatus.failed ?? 0, lang)} />
            <StatCard
              label={t('admin.stat.inProgress')}
              value={formatCount((data.tasksByStatus.running ?? 0) + (data.tasksByStatus.verifying ?? 0), lang)}
            />
          </div>

          <div className="rounded-xl border border-line bg-surface p-5">
            <h2 className="text-sm font-semibold text-fg">{t('admin.byStatus')}</h2>
            <ul className="mt-3 grid grid-cols-2 gap-x-6 gap-y-2 sm:grid-cols-3">
              {TASK_STATUSES.map((status) => (
                <li key={status} className="flex items-baseline justify-between gap-2 text-[13px]">
                  <span className="text-fg-muted">{taskStatusLabel(status, lang)}</span>
                  <span className="font-medium tabular-nums text-fg">{formatCount(data.tasksByStatus[status] ?? 0, lang)}</span>
                </li>
              ))}
            </ul>
          </div>

          {/* issue #77：按用户当日用量。只显示邮箱与数字 —— 后台不需要、也不应该看到对话内容。 */}
          <div className="rounded-xl border border-line bg-surface p-5">
            <h2 className="text-sm font-semibold text-fg">{t('admin.usageTitle')}</h2>
            <p className="mt-1 text-[11.5px] text-fg-muted">{t('admin.usageHint')}</p>
            {data.topUserUsageByTask.length === 0 ? (
              <p className="mt-3 text-[13px] text-fg-muted">{t('admin.usageEmpty')}</p>
            ) : (
              <table className="mt-3 w-full text-[13px]">
                <thead>
                  <tr className="text-left text-fg-muted">
                    <th className="py-1 font-normal">{t('admin.usageEmail')}</th>
                    <th className="py-1 text-right font-normal">{t('admin.usageTokens')}</th>
                  </tr>
                </thead>
                <tbody>
                  {data.topUserUsageByTask.map((row) => (
                    <tr key={row.email} className="border-t border-line/60">
                      <td className="max-w-0 truncate py-1.5 text-fg" title={row.email}>{row.email}</td>
                      <td className="py-1.5 text-right font-medium tabular-nums text-fg">{formatCount(row.tokens, lang)}</td>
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
  const { t } = useI18n();
  const { data, loading, error } = useFetch(() => adminApi.opsStats());

  return (
    <div className="rounded-xl border border-line bg-surface p-5 md:col-span-2">
      <h2 className="text-sm font-semibold text-fg">{t('admin.ops.recentTitle')}</h2>
      <p className="mt-1 text-[11.5px] text-fg-muted">{t('admin.ops.recentHint')}</p>
      {loading ? (
        <p className="mt-3 text-[13px] text-fg-subtle">{t('admin.loadingShort')}</p>
      ) : error ? (
        <p className="mt-3 text-[13px] text-fg-subtle">{t('admin.ops.unavailable', { error })}</p>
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
  const { lang, t } = useI18n();
  return (
    <div className="mt-3 overflow-x-auto">
      <table className="w-full min-w-[44rem] text-[13px]">
        <thead>
          <tr className="text-left text-fg-muted">
            <th className="py-1 font-normal">{t('admin.ops.colKind')}</th>
            <th className="py-1 text-right font-normal">{t('admin.ops.colCount')}</th>
            <th className="py-1 text-right font-normal">{t('admin.ops.colCpuAvg')}</th>
            <th className="py-1 text-right font-normal">{t('admin.ops.colCpuP90')}</th>
            <th className="py-1 text-right font-normal">{t('admin.ops.colMemAvg')}</th>
            <th className="py-1 text-right font-normal">{t('admin.ops.colMemP90')}</th>
            <th className="py-1 text-right font-normal">{t('admin.ops.colWallAvg')}</th>
            <th className="py-1 text-right font-normal">{t('admin.ops.colWallP90')}</th>
            <th className="py-1 text-right font-normal" title={t('admin.ops.tokenWaitTitle')}>{t('admin.ops.colTokenWaitAvg')}</th>
            <th className="py-1 text-right font-normal" title={t('admin.ops.tokenWaitTitle')}>{t('admin.ops.colTokenWaitP90')}</th>
            <th className="py-1 text-right font-normal" title={t('admin.ops.degradedTitle')}>{t('admin.ops.colDegraded')}</th>
          </tr>
        </thead>
        <tbody>
          {kinds.map((row) => (
            <tr key={row.kind} className="border-t border-line/60">
              <td className="py-1.5 text-fg">{opKindLabel(row.kind, lang)}</td>
              <td className="py-1.5 text-right tabular-nums text-fg">{formatCount(row.count, lang)}</td>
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
                title={row.tokenDegraded > 0 ? t('admin.ops.degradedCellTitle') : undefined}
              >
                <span className={row.tokenDegraded > 0 ? 'font-medium text-fg' : undefined}>
                  {formatCount(row.tokenDegraded, lang)}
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
  const { t } = useI18n();
  return (
    <div className="space-y-4">
      <div className="rounded-xl border border-line bg-surface p-5">
        <h2 className="text-sm font-semibold text-fg">{t('admin.ops.title')}</h2>
        <p className="mt-1 text-[11.5px] text-fg-muted">
          {t('admin.ops.descBefore')}
          <strong className="font-medium text-fg">{t('admin.ops.descStrong')}</strong>
          {t('admin.ops.descAfter')}
        </p>
        <OpsStatsSection />
      </div>

      <HeavyTokenCard />
    </div>
  );
}

/** 统计表的加载 / 错误包装（OpsTab 用，把 useFetch 的三种状态各渲染一次）。 */
function OpsStatsSection(): React.JSX.Element {
  const { t } = useI18n();
  const { data, loading, error } = useFetch(() => adminApi.opsStats());
  if (loading) return <p className="mt-3 text-[13px] text-fg-subtle">{t('admin.loadingShort')}</p>;
  if (error) return <p className="mt-3 text-[13px] text-fg-subtle">{t('admin.ops.unavailable', { error })}</p>;
  if (!data) return <p className="mt-3 text-[13px] text-fg-subtle">{t('admin.ops.empty')}</p>;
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
  const { lang, t } = useI18n();
  const { data, loading, error } = useFetch(() => adminApi.heavyTokens());

  return (
    <div className="rounded-xl border border-line bg-surface p-5">
      <h2 className="text-sm font-semibold text-fg">{t('admin.token.title')}</h2>
      <p className="mt-1 text-[11.5px] text-fg-muted">{t('admin.token.desc')}</p>
      {loading ? (
        <p className="mt-3 text-[13px] text-fg-subtle">{t('admin.loadingShort')}</p>
      ) : error ? (
        <p className="mt-3 text-[13px] text-fg-subtle">{t('admin.token.unavailable', { error })}</p>
      ) : !data ? null : !data.enabled ? (
        <p className="mt-3 text-[13px] text-fg-subtle">{t('admin.token.disabled')}</p>
      ) : data.error ? (
        <p className="mt-3 text-[13px] text-fg-subtle">{t('admin.token.readFailed', { error: data.error })}</p>
      ) : (
        <div className="mt-4 grid gap-3 sm:grid-cols-2">
          <TokenStat
            label={t('admin.token.used')}
            value={`${formatCount(data.used ?? 0, lang)} / ${formatCount(data.total ?? 0, lang)}`}
            hint={t('admin.token.usedHint')}
          />
          <TokenStat
            label={t('admin.token.queued')}
            value={formatCount(data.queued ?? 0, lang)}
            hint={t('admin.token.queuedHint')}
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
  const { lang, t } = useI18n();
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
    const errors = validateInviteForm({ maxUses, expiresInDays }, lang);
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
      setFormError(err instanceof ApiRequestError ? err.message : t('admin.invites.createFailed'));
    } finally {
      setCreating(false);
    }
  }

  return (
    <div className="flex flex-col gap-6">
      <form onSubmit={onSubmit} className="rounded-xl border border-line bg-surface p-5" noValidate>
        <h2 className="text-sm font-semibold text-fg">{t('admin.invites.title')}</h2>
        <p className="mt-1 text-[13px] text-fg-muted">{t('admin.invites.hint')}</p>

        <div className="mt-4 flex flex-col gap-4 sm:flex-row sm:items-start">
          <Field id="maxUses" label={t('admin.invites.maxUses')} error={fieldErrors.maxUses}>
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
          <Field id="expiresInDays" label={t('admin.invites.expiresInDays')} error={fieldErrors.expiresInDays}>
            <input
              id="expiresInDays"
              type="text"
              inputMode="numeric"
              className={inputClass}
              placeholder={t('admin.invites.neverExpires')}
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
            {creating ? t('admin.invites.creating') : t('admin.invites.create')}
          </button>
        </div>

        {created ? <CreatedInvite invite={created} /> : null}
      </form>

      <Section loading={loading} error={error} onRetry={reload}>
        {data && data.invites.length === 0 ? (
          <EmptyState title={t('admin.invites.empty')} hint={t('admin.invites.emptyHint')} />
        ) : (
          data && <InviteList invites={data.invites} />
        )}
      </Section>
    </div>
  );
}

function CreatedInvite({ invite }: { invite: Invite }): React.JSX.Element {
  const { lang, t } = useI18n();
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
      <p className="text-[13px] text-fg-muted">{t('admin.invites.newCode')}</p>
      <div className="mt-2 flex flex-col gap-2 sm:flex-row sm:items-center">
        <code className="select-all break-all rounded-md bg-surface px-3 py-2 font-mono text-sm text-fg">
          {invite.code}
        </code>
        <button type="button" onClick={() => void copy()} className={buttonClass('secondary', 'sm:shrink-0')}>
          {copied ? <Check className="h-4 w-4" aria-hidden /> : <Copy className="h-4 w-4" aria-hidden />}
          {copied ? t('admin.copied') : t('admin.copy')}
        </button>
      </div>
      <p className="mt-2 text-[12px] text-fg-subtle">
        {t('admin.invites.usesLine', { n: invite.maxUses, expiry: formatExpiry(invite.expiresAt, Date.now(), lang) })}
      </p>
    </div>
  );
}

function InviteList({ invites }: { invites: Invite[] }): React.JSX.Element {
  const { lang, t } = useI18n();
  return (
    <>
      {/* 窄屏卡片，宽屏表格（issue：375px 不许横向滚动） */}
      <ul className="flex flex-col gap-3 sm:hidden">
        {invites.map((invite) => (
          <li key={invite.id} className="rounded-xl border border-line bg-surface p-4">
            <code className="break-all font-mono text-sm text-fg">{invite.code}</code>
            <dl className="mt-2 grid grid-cols-2 gap-x-4 gap-y-1 text-[13px]">
              <dt className="text-fg-muted">{t('admin.invites.colUses')}</dt>
              <dd className="text-right font-medium tabular-nums text-fg">
                {invite.usedCount} / {invite.maxUses}
              </dd>
              <dt className="text-fg-muted">{t('admin.invites.expiryShort')}</dt>
              <dd className="text-right text-fg">{formatExpiry(invite.expiresAt, Date.now(), lang)}</dd>
              <dt className="text-fg-muted">{t('admin.invites.colStatus')}</dt>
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
              <th scope="col" className="px-4 py-2.5 font-medium">{t('admin.invites.colCode')}</th>
              <th scope="col" className="px-4 py-2.5 font-medium">{t('admin.invites.colUses')}</th>
              <th scope="col" className="px-4 py-2.5 font-medium">{t('admin.invites.colExpiry')}</th>
              <th scope="col" className="px-4 py-2.5 font-medium">{t('admin.invites.colStatus')}</th>
            </tr>
          </thead>
          <tbody>
            {invites.map((invite) => (
              <tr key={invite.id} className="border-t border-line">
                <td className="px-4 py-2.5 font-mono text-[13px] text-fg">{invite.code}</td>
                <td className="px-4 py-2.5 tabular-nums text-fg">
                  {invite.usedCount} / {invite.maxUses}
                </td>
                <td className="px-4 py-2.5 text-fg">{formatExpiry(invite.expiresAt, Date.now(), lang)}</td>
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
  const { t } = useI18n();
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
          <EmptyState title={t('admin.users.empty')} hint={t('admin.users.emptyHint')} />
        ) : (
          data && (
            <UserList
              users={data.users}
              onSaved={(email) => {
                setNotice(t('admin.users.savedLimits', { email }));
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
  const { lang, t } = useI18n();
  const [editingId, setEditingId] = useState<number | null>(null);
  const editingUser = users.find((user) => user.id === editingId) ?? null;
  const editing = (id: number): boolean => editingId === id;
  const dateLocale = lang === 'en' ? 'en-US' : 'zh-CN';

  return (
    <>
      <p className="mb-3 text-[13px] text-fg-subtle">{t('admin.users.limitsHint')}</p>

      <ul className="flex flex-col gap-3 sm:hidden">
        {users.map((user) => (
          <li key={user.id} className="rounded-xl border border-line bg-surface p-4">
            <p className="break-anywhere text-sm font-medium text-fg">{user.email}</p>
            <p className="mt-1 text-[13px] text-fg-muted">
              {user.role === 'admin' ? t('admin.users.admin') : t('admin.users.member')} ·{' '}
              {t('admin.users.registeredOn', { date: new Date(user.createdAt).toLocaleDateString(dateLocale) })}
            </p>
            <p className="mt-1.5 text-[13px] text-fg-muted">
              {t('admin.users.limitsLine', { value: formatUserLimits(user.limits, lang) })}
            </p>
            <button
              type="button"
              onClick={() => setEditingId(editing(user.id) ? null : user.id)}
              className={buttonClass('secondary', 'mt-3 px-3 py-2 text-[13px]')}
              aria-expanded={editing(user.id)}
            >
              <Pencil className="h-3.5 w-3.5" aria-hidden />
              {editing(user.id) ? t('admin.collapse') : t('admin.users.editLimits')}
            </button>
          </li>
        ))}
      </ul>

      <div className="hidden overflow-hidden rounded-xl border border-line sm:block">
        <table className="w-full border-collapse text-sm">
          <thead className="bg-surface-2 text-left text-[13px] text-fg-muted">
            <tr>
              <th scope="col" className="px-4 py-2.5 font-medium">ID</th>
              <th scope="col" className="px-4 py-2.5 font-medium">{t('admin.users.colEmail')}</th>
              <th scope="col" className="px-4 py-2.5 font-medium">{t('admin.users.colRole')}</th>
              <th scope="col" className="px-4 py-2.5 font-medium">{t('admin.users.colLimits')}</th>
              <th scope="col" className="px-4 py-2.5 font-medium">{t('admin.users.colCreated')}</th>
              <th scope="col" className="px-4 py-2.5 font-medium">
                <span className="sr-only">{t('admin.users.colActions')}</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {users.map((user) => (
              <tr key={user.id} className="border-t border-line">
                <td className="px-4 py-2.5 tabular-nums text-fg-muted">{user.id}</td>
                <td className="px-4 py-2.5 text-fg">{user.email}</td>
                <td className="px-4 py-2.5 text-fg">{user.role === 'admin' ? t('admin.users.admin') : t('admin.users.member')}</td>
                <td className="px-4 py-2.5 text-fg-muted">{formatUserLimits(user.limits, lang)}</td>
                <td className="px-4 py-2.5 text-fg-muted">
                  {new Date(user.createdAt).toLocaleString(dateLocale)}
                </td>
                <td className="px-4 py-2.5 text-right">
                  <button
                    type="button"
                    onClick={() => setEditingId(editing(user.id) ? null : user.id)}
                    className={buttonClass('ghost', 'px-3 py-1.5 text-[13px]')}
                    aria-expanded={editing(user.id)}
                  >
                    {editing(user.id) ? t('admin.collapse') : t('admin.users.edit')}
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
            {t('admin.users.editing')}
            <span className="break-anywhere font-medium text-fg">{editingUser.email}</span>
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
  const { lang, t } = useI18n();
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
      setFormError(err instanceof ApiRequestError ? err.message : t('admin.saveFailed'));
    } finally {
      setSaving(false);
    }
  }

  function onSubmit(e: FormEvent): void {
    e.preventDefault();
    const next = validateUserLimitsForm(values, lang);
    setErrors(next);
    if (Object.keys(next).length > 0) return;
    const payload = diffUserLimitsInput(values, initial);
    if (Object.keys(payload).length === 0) {
      setHint(t('admin.limits.unchanged'));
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
          placeholder={t('admin.limits.placeholder')}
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
        {renderField(
          'maxRunning',
          t('admin.limits.maxRunning'),
          t('admin.limits.maxRunningHint', { n: LIMITS.maxRunningPerUser }),
        )}
        {renderField(
          'submitsPerMinute',
          t('admin.limits.submitsPerMinute'),
          t('admin.limits.submitsPerMinuteHint', { n: LIMITS.submitsPerMinute }),
        )}
        {renderField(
          'dailyTokenBudget',
          t('admin.limits.dailyTokenBudget'),
          t('admin.limits.dailyTokenBudgetHint'),
        )}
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
          {saving ? t('admin.saving') : t('admin.save')}
        </button>
        <button
          type="button"
          onClick={restoreDefaults}
          className={buttonClass('secondary', 'px-3.5 py-2 text-[13px]')}
          disabled={saving}
        >
          <RotateCcw className="h-3.5 w-3.5" aria-hidden />
          {t('admin.limits.restore')}
        </button>
        <button
          type="button"
          onClick={onClose}
          className={buttonClass('ghost', 'px-3.5 py-2 text-[13px]')}
          disabled={saving}
        >
          {t('admin.close')}
        </button>
      </div>
      <p className="text-[12px] text-fg-subtle">
        {t('admin.limits.validRange', { max: formatCount(USER_LIMIT_MAX, lang) })}
      </p>
    </form>
  );
}

// ---------- 任务 ----------

/** 每页条数（issue #38：20）。与 api 的 ADMIN_TASKS_PAGE_SIZE 一致。 */
const TASKS_PAGE_SIZE = 20;

/**
 * 任务页（issue #38）。
 *
 * 三件事：
 *   1. **cursor 分页**：首屏 20 条，点「加载更多」用 `nextCursor` 追加下一页。
 *      追加而不是替换 —— 用户已经滚到的位置不能跳。
 *   2. **筛选切换回到第一页**：换状态等于换数据集，旧的 cursor 不能再用。
 *   3. **加载更多不整页转圈**：只有底部按钮进入 loading，表格本身保持可见。
 *
 * 状态全放在这里（而不是 TaskList 里），因为「已显示 N 条 / 还有更多」「展开了哪个任务的
 * 重活面板」这些跨表格与卡片的关注点需要一处管理。
 */
function TasksTab(): React.JSX.Element {
  const { lang, t } = useI18n();
  const [status, setStatus] = useState<string>('');
  /** 已加载的任务（跨页累加）。 */
  const [tasks, setTasks] = useState<Task[]>([]);
  /** 下一页游标；null / undefined = 到底了。 */
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string>();
  /** 当前展开重活面板的任务 id（同一时间只展开一个，issue #38）。 */
  const [expandedId, setExpandedId] = useState<string | null>(null);
  /** 本页数据到达后自增，用来触发「新行淡入」动画（只在追加时变）。 */
  const [appendToken, setAppendToken] = useState(0);

  /** 拉第一页；筛选变化 / 手动刷新都走它。 */
  const loadFirstPage = useCallback(async (signal: { cancelled: boolean }): Promise<void> => {
    setLoading(true);
    setError(undefined);
    setExpandedId(null);
    try {
      const res = await adminApi.tasks({ status: status as never, limit: TASKS_PAGE_SIZE });
      if (signal.cancelled) return;
      setTasks(res.tasks);
      setCursor(res.nextCursor ?? null);
      // 首屏不用淡入（否则一进页面就在动）
      setAppendToken(0);
    } catch (cause) {
      if (signal.cancelled) return;
      setError(cause instanceof ApiRequestError ? cause.message : t('admin.loadFailed'));
    } finally {
      if (!signal.cancelled) setLoading(false);
    }
  }, [status, t]);

  useEffect(() => {
    const signal = { cancelled: false };
    void loadFirstPage(signal);
    return () => {
      signal.cancelled = true;
    };
  }, [loadFirstPage]);

  /** 追加下一页：只有底部按钮 loading，表格不清空。 */
  const loadMore = useCallback(async (): Promise<void> => {
    if (cursor === null || loadingMore) return;
    setLoadingMore(true);
    setError(undefined);
    try {
      const res = await adminApi.tasks({ status: status as never, limit: TASKS_PAGE_SIZE, cursor });
      // 追加；按 id 去重（万一后端在翻页期间改动了排序也不会出现两行一样的）
      setTasks((prev) => {
        const seen = new Set(prev.map((t) => t.id));
        return [...prev, ...res.tasks.filter((t) => !seen.has(t.id))];
      });
      setCursor(res.nextCursor ?? null);
      setAppendToken((n) => n + 1);
    } catch (cause) {
      setError(cause instanceof ApiRequestError ? cause.message : t('admin.loadMoreFailed'));
    } finally {
      setLoadingMore(false);
    }
  }, [cursor, loadingMore, status, t]);

  const toggleOps = useCallback((taskId: string): void => {
    // 同一时间只展开一个：点同一个就收起，点别的就换过去
    setExpandedId((prev) => (prev === taskId ? null : taskId));
  }, []);

  const hasMore = cursor !== null;
  const dateLocale = lang === 'en' ? 'en-US' : 'zh-CN';

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-2">
        <label htmlFor="taskStatus" className="text-[13px] text-fg-muted">
          {t('admin.tasks.filterLabel')}
        </label>
        <select
          id="taskStatus"
          value={status}
          onChange={(e) => setStatus(e.target.value)}
          className="rounded-lg border border-line bg-surface px-3 py-2 text-sm text-fg outline-none focus:border-fg/40 focus:ring-2 focus:ring-fg/10"
        >
          {adminTaskFilters(lang).map((item) => (
            <option key={item.value} value={item.value}>
              {item.label}
            </option>
          ))}
        </select>
        <button
          type="button"
          onClick={() => void loadFirstPage({ cancelled: false })}
          className={buttonClass('ghost', 'px-3 py-2')}
          disabled={loading || loadingMore}
        >
          <RefreshCw className="h-4 w-4" aria-hidden />
          {t('admin.refresh')}
        </button>
        {/* issue #38：已显示 N 条 / 还有更多 */}
        {tasks.length > 0 ? (
          <span className="text-[13px] text-fg-subtle tabular-nums" role="status">
            {t('admin.tasks.showingCount', { n: formatCount(tasks.length, lang) })}
            {hasMore ? t('admin.tasks.moreAvailable') : t('admin.tasks.allLoaded')}
          </span>
        ) : null}
      </div>

      {/* 首屏加载：骨架屏（不是整页转圈，issue #38 第 3 条） */}
      {loading ? <TableSkeleton /> : null}

      {error && !loading ? (
        <div className="rounded-lg border border-danger/40 bg-danger/10 px-4 py-3 text-sm text-danger">
          <p className="break-anywhere">{error}</p>
          <button type="button" onClick={() => void loadFirstPage({ cancelled: false })} className={buttonClass('secondary', 'mt-3')}>
            <RefreshCw className="h-4 w-4" aria-hidden />
            {t('admin.retry')}
          </button>
        </div>
      ) : null}

      {!loading && !error && tasks.length === 0 ? (
        <EmptyState
          title={status ? t('admin.tasks.emptyFiltered') : t('admin.tasks.empty')}
          hint={status ? t('admin.tasks.emptyFilteredHint') : t('admin.tasks.emptyHint')}
        />
      ) : null}

      {!loading && tasks.length > 0 ? (
        <>
          <TaskList
            tasks={tasks}
            expandedId={expandedId}
            onToggleOps={toggleOps}
            appendToken={appendToken}
            dateLocale={dateLocale}
          />

          {/* 加载更多：只在有下一页时出现；加载中禁用 + 文案变化，不做整页骨架 */}
          {hasMore ? (
            <div className="flex justify-center pt-1">
              <button
                type="button"
                onClick={() => void loadMore()}
                disabled={loadingMore}
                className={buttonClass('secondary', 'admin-load-more px-4 py-2 text-[13px]')}
                aria-busy={loadingMore}
              >
                {loadingMore ? t('admin.loadingShort') : t('admin.tasks.loadMore')}
              </button>
            </div>
          ) : (
            <p className="pt-1 text-center text-[12px] text-fg-subtle">
              {t('admin.tasks.reachedEnd', { n: formatCount(tasks.length, lang) })}
            </p>
          )}
        </>
      ) : null}
    </div>
  );
}

/** 表格骨架：3–5 行灰色条，形状与真实行对齐（避免数据到达时跳动）。 */
function TableSkeleton(): React.JSX.Element {
  return (
    <div className="overflow-hidden rounded-xl border border-line bg-surface" aria-hidden>
      {/* 表头形状 */}
      <div className="flex gap-4 border-b border-line bg-surface-2 px-4 py-2.5">
        {[38, 16, 12, 16, 14, 14, 16, 12, 18, 12].map((w, i) => (
          <div
            key={i}
            className="h-3 rounded-sm bg-fg-subtle/25 motion-safe:animate-pulse"
            style={{ width: `${w}%`, animationDelay: `${i * 40}ms` }}
          />
        ))}
      </div>
      {/* 4 行骨架 */}
      {[0, 1, 2, 3].map((row) => (
        <div key={row} className="flex gap-4 border-b border-line px-4 py-3 last:border-b-0">
          {[38, 16, 12, 16, 14, 14, 16, 12, 18, 12].map((w, i) => (
            <div
              key={i}
              className="h-3 rounded-sm bg-fg-subtle/15 motion-safe:animate-pulse"
              style={{ width: `${w}%`, animationDelay: `${(row * 10 + i) * 30}ms` }}
            />
          ))}
        </div>
      ))}
    </div>
  );
}

// ---------- 重活记录（issue #115） ----------

/**
 * 一个任务的重活记录**面板**（issue #38 改造）。
 *
 * 旧版把记录铺在单元格里，10 列 + 多条记录会把表格撑破、「重活」列挤成竖排。
 * 现在它只是**表格下方的全宽面板**（由 TaskList 控制展开/收起），自身只管内容：
 *   - `max-h-[18rem] overflow-auto`：记录再多也不撑高表格
 *   - 内容按「kind · CPU · 峰值 · 用时」横向排列，窄屏自动换行
 *
 * 数据仍是「展开时才请求」（一页 20 行，不该先拉全部 ops）。
 */
function TaskOpsPanel({ task, ops, loading, error }: {
  task: Task;
  ops: TaskOp[] | null;
  loading: boolean;
  error?: string;
}): React.JSX.Element {
  const { lang, t } = useI18n();
  return (
    <div
      id={`ops-panel-${task.id}`}
      role="region"
      aria-label={t('admin.tasks.opsPanelLabel', { id: task.id })}
      className="max-h-[18rem] overflow-auto border-t border-line bg-surface-2/60 px-4 py-3"
    >
      <div className="mb-2 flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <h3 className="text-[13px] font-medium text-fg">{t('admin.tasks.opsPanelTitle')}</h3>
        <code className="break-all font-mono text-[11px] text-fg-subtle">{task.id}</code>
      </div>
      {loading ? (
        <div className="flex flex-col gap-1.5" aria-hidden>
          {[0, 1, 2].map((i) => (
            <div key={i} className="h-3 w-2/3 rounded-sm bg-fg-subtle/15 motion-safe:animate-pulse" />
          ))}
        </div>
      ) : null}
      {error ? <p className="text-[12px] text-danger">{error}</p> : null}
      {ops && ops.length === 0 ? <p className="text-[12px] text-fg-subtle">{t('admin.tasks.opsEmpty')}</p> : null}
      {ops && ops.length > 0 ? (
        <ul className="flex flex-col gap-1">
          {ops.map((op) => (
            <li key={op.id} className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 text-[12px] text-fg-muted">
              <span className={op.ok ? 'text-fg' : 'text-danger'}>{opKindLabel(op.kind, lang)}</span>
              <span className="tabular-nums whitespace-nowrap">CPU {formatCpuMs(op.cpuMs)}</span>
              <span className="tabular-nums whitespace-nowrap">
                {t('admin.tasks.opMem', { value: formatBytes(op.memPeakBytes) })}
              </span>
              <span className="tabular-nums whitespace-nowrap">
                {t('admin.tasks.opWall', { value: formatCpuMs(op.wallMs) })}
              </span>
              {op.detail ? <span className="break-anywhere text-fg-subtle">{op.detail}</span> : null}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

/**
 * 表格列宽（`table-fixed` 下每列固定宽，数据变化时列不左右摇摆）。
 *
 * **合计必须小于容器宽度**（1440px 视口下容器约 982px）：`table-fixed` 在给定宽度之和
 * 超过表格宽度时，会按比例把所有列一起压缩 —— 实测「任务」列被压到 62px，提示只剩「做...」。
 * 所以这里固定列合计约 728px，剩下的给「任务」列（24%），留出余量。
 * 单元格内边距用 px-3（不是 px-4）：10 列 × 32px = 320px 的内边距会把可用宽度吃光。
 */
const TASK_COL_WIDTHS = {
  task: 'w-[22%]',
  status: 'w-[5.5rem]',
  type: 'w-[3.5rem]',
  tokens: 'w-[4.5rem]',
  cpuAgent: 'w-[5.5rem]',
  cpuVerify: 'w-[5.5rem]',
  mem: 'w-[5rem]',
  wall: 'w-[4.5rem]',
  created: 'w-[8rem]',
  ops: 'w-[5.5rem]',
} as const;

/**
 * 任务列表（issue #38）。
 *
 * 桌面：`table-fixed` + 每列固定宽 + `overflow-x-auto`（窄屏横滚而不是切掉内容）。
 *   「重活」列**只放按钮**；记录在表格下方的全宽面板里（同一时间只展开一个）。
 * 窄屏（< sm）：卡片布局，重活面板在卡片内展开（同样是全宽）。
 *
 * `expandedId` / `onToggleOps` 由 TasksTab 持有 —— 保证「同一时间只展开一个」。
 * `appendToken` 变化时新追加的行做一次淡入（首屏不变，避免一进页面就动）。
 */
function TaskList({
  tasks,
  expandedId,
  onToggleOps,
  appendToken,
  dateLocale,
}: {
  tasks: Task[];
  expandedId: string | null;
  onToggleOps: (taskId: string) => void;
  appendToken: number;
  /** 日期格式的 locale（英文界面用 en-US）。 */
  dateLocale: string;
}): React.JSX.Element {
  const { lang, t } = useI18n();
  /**
   * 每行的 ops 缓存：`undefined` = 还没请求，`null` = 请求中，数组 = 已有结果。
   * 放在 TaskList 一层，切展开目标时不用重新请求已经拿过的任务。
   */
  const [opsCache, setOpsCache] = useState<Record<string, { ops: TaskOp[] | null; loading: boolean; error?: string }>>({});
  /** 上一批已知的任务 id（用来判断哪些是"新追加"的行）。 */
  const prevIdsRef = useRef<Set<string>>(new Set());
  /**
   * 本轮需要淡入的 id 集合。
   *
   * 用 **state** 而不是 ref：`rowAnim()` 在 render 时读值，而 ref 的更新发生在 effect 里 ——
   * React 的顺序是 render → effect，所以 ref 永远落后一拍，动画一次都放不出来（实测 freshRows=0）。
   * 用 state 会在 effect 里触发一次额外 render，那一轮就能读到正确的集合。
   * effect 只依赖 [tasks, appendToken]，改 freshIds 不会引起循环。
   */
  const [freshIds, setFreshIds] = useState<Set<string>>(new Set());

  useEffect(() => {
    const prev = prevIdsRef.current;
    const next = new Set(tasks.map((t) => t.id));
    // 首屏（prev 为空）不算新增，避免一进页面整表淡入
    setFreshIds(prev.size > 0 && appendToken > 0 ? new Set([...next].filter((id) => !prev.has(id))) : new Set());
    prevIdsRef.current = next;
  }, [tasks, appendToken]);

  const ensureOps = useCallback((taskId: string): void => {
    setOpsCache((prev) => {
      const existing = prev[taskId];
      // 已经有结果 / 正在加载 → 不发第二次
      if (existing && (existing.loading || existing.ops !== null)) return prev;
      void adminApi.taskOps(taskId)
        .then(({ ops }) => {
          setOpsCache((now) => ({ ...now, [taskId]: { ops, loading: false } }));
        })
        .catch((cause: unknown) => {
          setOpsCache((now) => ({
            ...now,
            [taskId]: { ops: null, loading: false, error: cause instanceof ApiRequestError ? cause.message : t('admin.tasks.opsLoadFailed') },
          }));
        });
      return { ...prev, [taskId]: { ops: null, loading: true } };
    });
  }, [t]);

  const handleToggle = (taskId: string): void => {
    const willOpen = expandedId !== taskId;
    onToggleOps(taskId);
    if (willOpen) ensureOps(taskId);
  };

  /** 一行是否该做淡入（新追加的行）。 */
  const isFresh = (taskId: string): boolean => freshIds.has(taskId);

  const rowAnim = (taskId: string): string =>
    isFresh(taskId) ? 'task-row-fresh' : '';

  return (
    <>
      {/* ---------- 窄屏：卡片 ---------- */}
      <ul className="flex flex-col gap-3 sm:hidden">
        {tasks.map((task) => {
          const entry = opsCache[task.id];
          const open = expandedId === task.id;
          return (
            <li key={task.id} className={`overflow-hidden rounded-xl border border-line bg-surface ${rowAnim(task.id)}`}>
              <div className="p-4">
                <div className="flex items-start justify-between gap-2">
                  <code className="break-all font-mono text-[12px] text-fg-muted">{task.id}</code>
                  <StatusBadge status={task.status} />
                </div>
                <p className="mt-2 break-anywhere text-sm text-fg">{task.prompt}</p>
                <p className="mt-1.5 text-[12px] text-fg-subtle">
                  {task.type} · {new Date(task.createdAt).toLocaleString(dateLocale)} · token {task.tokensIn + task.tokensOut}
                </p>
                <p className="mt-1 text-[12px] text-fg-subtle">
                  {t('admin.tasks.sandboxLine', {
                    agent: formatCpuMs(task.sandboxCpuMs),
                    verify: formatCpuMs(task.sandboxVerifyCpuMs),
                    mem: formatBytes(task.sandboxMemPeakBytes),
                    wall: formatCpuMs(task.sandboxWallMs),
                  })}
                </p>
                <button
                  type="button"
                  className={buttonClass('ghost', 'mt-2 px-2 py-1 text-[12px]')}
                  aria-expanded={open}
                  aria-controls={open ? `ops-panel-${task.id}` : undefined}
                  onClick={() => handleToggle(task.id)}
                >
                  {open
                    ? t('admin.tasks.collapseOps')
                    : entry?.ops === null || entry?.ops === undefined
                      ? t('admin.tasks.expandOps')
                      : t('admin.tasks.opsCountLong', { n: formatCount(entry.ops.length, lang) })}
                </button>
              </div>
              {/* issue #38：面板在全宽容器里展开（grid-rows 过渡，不动 height） */}
              <div className={`task-ops-collapse ${open ? 'is-open' : ''}`} aria-hidden={!open}>
                <div className="task-ops-collapse-inner">
                  {open ? (
                    <TaskOpsPanel
                      task={task}
                      ops={entry?.ops ?? null}
                      loading={entry?.loading ?? false}
                      error={entry?.error}
                    />
                  ) : null}
                </div>
              </div>
            </li>
          );
        })}
      </ul>

      {/* ---------- 桌面：表格 ---------- */}
      <div className="hidden overflow-x-auto rounded-xl border border-line sm:block">
        {/* min-width 不能用 Tailwind 的 min-w-[64rem]：index.css 的 `* { min-width: 0 }` 是未分层规则，
            会盖掉 @layer utilities 里的 utility（级联层优先于特异性），表格会被压扁而不是横滚。
            用 theme.css 里的 .admin-tasks-table（未分层类选择器）。 */}
        <table className="admin-tasks-table w-full table-fixed border-collapse text-sm">
          <thead className="bg-surface-2 text-left text-[13px] text-fg-muted">
            <tr>
              <th scope="col" className={`px-3 py-2.5 font-medium ${TASK_COL_WIDTHS.task}`}>{t('admin.tasks.colTask')}</th>
              <th scope="col" className={`px-3 py-2.5 font-medium ${TASK_COL_WIDTHS.status}`}>{t('admin.tasks.colStatus')}</th>
              <th scope="col" className={`px-3 py-2.5 font-medium ${TASK_COL_WIDTHS.type}`}>{t('admin.tasks.colType')}</th>
              <th scope="col" className={`px-3 py-2.5 font-medium tabular-nums ${TASK_COL_WIDTHS.tokens}`}>{t('admin.tasks.colTokens')}</th>
              <th scope="col" className={`whitespace-nowrap px-3 py-2.5 font-medium ${TASK_COL_WIDTHS.cpuAgent}`} title={t('admin.tasks.cpuAgentTitle')}>CPU agent</th>
              <th scope="col" className={`whitespace-nowrap px-3 py-2.5 font-medium ${TASK_COL_WIDTHS.cpuVerify}`} title={t('admin.tasks.cpuVerifyTitle')}>{t('admin.tasks.colCpuVerify')}</th>
              <th scope="col" className={`px-3 py-2.5 font-medium ${TASK_COL_WIDTHS.mem}`} title="cgroup memory.peak">{t('admin.tasks.colMem')}</th>
              <th scope="col" className={`px-3 py-2.5 font-medium ${TASK_COL_WIDTHS.wall}`} title={t('admin.tasks.wallTitle')}>{t('admin.tasks.colWall')}</th>
              <th scope="col" className={`px-3 py-2.5 font-medium ${TASK_COL_WIDTHS.created}`}>{t('admin.tasks.colCreated')}</th>
              <th scope="col" className={`px-3 py-2.5 font-medium ${TASK_COL_WIDTHS.ops}`} title={t('admin.tasks.colOpsTitle')}>{t('admin.tasks.colOps')}</th>
            </tr>
          </thead>
          <tbody>
            {tasks.map((task) => {
              const entry = opsCache[task.id];
              const open = expandedId === task.id;
              return (
                <Fragment key={task.id}>
                  <tr className={`border-t border-line task-row ${rowAnim(task.id)} ${open ? 'is-expanded' : ''}`}>
                    <td className="px-3 py-2.5">
                      <p className="truncate text-fg" title={task.prompt}>{task.prompt}</p>
                      <code className="block truncate font-mono text-[11px] text-fg-subtle">{task.id}</code>
                    </td>
                    <td className="px-3 py-2.5">
                      <StatusBadge status={task.status} />
                    </td>
                    <td className="whitespace-nowrap px-3 py-2.5 text-fg-muted">{task.type}</td>
                    <td className="whitespace-nowrap px-3 py-2.5 tabular-nums text-fg-muted">{task.tokensIn + task.tokensOut}</td>
                    <td className="whitespace-nowrap px-3 py-2.5 tabular-nums text-fg-muted">{formatCpuMs(task.sandboxCpuMs)}</td>
                    <td className="whitespace-nowrap px-3 py-2.5 tabular-nums text-fg-muted">{formatCpuMs(task.sandboxVerifyCpuMs)}</td>
                    <td className="whitespace-nowrap px-3 py-2.5 tabular-nums text-fg-muted">{formatBytes(task.sandboxMemPeakBytes)}</td>
                    <td className="whitespace-nowrap px-3 py-2.5 tabular-nums text-fg-muted">{formatCpuMs(task.sandboxWallMs)}</td>
                    <td className="whitespace-nowrap px-3 py-2.5 text-fg-muted">{new Date(task.createdAt).toLocaleString(dateLocale)}</td>
                    {/* 「重活」列只放按钮：记录不在这里铺开（issue #38） */}
                    <td className="px-3 py-2.5">
                      <button
                        type="button"
                        className={buttonClass('ghost', 'px-2 py-1 text-[12px]')}
                        aria-expanded={open}
                        aria-controls={open ? `ops-panel-${task.id}` : undefined}
                        onClick={() => handleToggle(task.id)}
                      >
                        <span className="whitespace-nowrap">
                          {open
                            ? t('admin.collapse')
                            : entry?.ops === null || entry?.ops === undefined
                              ? t('admin.expand')
                              : t('admin.tasks.opsCount', { n: formatCount(entry.ops.length, lang) })}
                        </span>
                      </button>
                    </td>
                  </tr>
                  {/*
                    全宽面板：单独一行 colSpan=10，放在表格内部（issue #38 要求「表格下方」）。
                    用隐藏行 + grid-rows 过渡，避免展开/收起时表格高度突变（不动 height 属性）。
                  */}
                  <tr className="border-0">
                    <td colSpan={10} className="p-0">
                      <div className={`task-ops-collapse ${open ? 'is-open' : ''}`} aria-hidden={!open}>
                        <div className="task-ops-collapse-inner">
                          {open ? (
                            <TaskOpsPanel
                              task={task}
                              ops={entry?.ops ?? null}
                              loading={entry?.loading ?? false}
                              error={entry?.error}
                            />
                          ) : null}
                        </div>
                      </div>
                    </td>
                  </tr>
                </Fragment>
              );
            })}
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
