import { useCallback, useEffect, useRef, useState } from 'react';
import { CircleAlert, Info, RefreshCw, TriangleAlert } from 'lucide-react';
import { buttonClass } from '../components/ui.js';
import { useI18n, type MessageKey } from '../i18n.js';
import {
  SYSTEM_REFRESH_MS,
  formatBytes,
  formatCoreNumber,
  formatMillicores,
  formatSandbox,
  podStatusText,
  podTone,
  queueHasBacklog,
  systemApi,
  usagePercent,
  type PodTone,
  type SystemAlert,
  type SystemSnapshot,
} from '../admin-system.js';
import { ApiRequestError } from '../api.js';

/**
 * 管理后台「系统」标签（issue #37）。
 *
 * - 每 15 秒自动刷新；页面不可见（document.hidden）时暂停，回来后立刻补一次
 * - 任何字段为 null 都显示「—」，不显示 0
 * - 375px 下 Pod 表横向滚动（issue 明确允许）
 */
export function SystemTab(): React.JSX.Element {
  const { lang, t } = useI18n();
  const [data, setData] = useState<SystemSnapshot>();
  const [error, setError] = useState<string>();
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const timerRef = useRef<number | null>(null);
  const timeLocale = lang === 'en' ? 'en-US' : 'zh-CN';

  const load = useCallback(async (opts: { silent?: boolean } = {}): Promise<void> => {
    if (!opts.silent) setRefreshing(true);
    try {
      const snapshot = await systemApi.snapshot();
      setData(snapshot);
      setError(undefined);
    } catch (err) {
      // 自动刷新失败不要把已有数据清掉，只在顶部提示
      setError(err instanceof ApiRequestError ? err.message : t('admin.loadFailed'));
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, [t]);

  // 首次加载 + 15 秒轮询（页面不可见时暂停）
  useEffect(() => {
    void load();

    const tick = (): void => {
      if (document.hidden) return;
      void load({ silent: true });
    };

    const start = (): void => {
      if (timerRef.current !== null) return;
      timerRef.current = window.setInterval(tick, SYSTEM_REFRESH_MS);
    };
    const stop = (): void => {
      if (timerRef.current === null) return;
      window.clearInterval(timerRef.current);
      timerRef.current = null;
    };

    start();

    const onVisibility = (): void => {
      if (document.hidden) {
        stop();
      } else {
        // 回到前台：立刻补一次，然后恢复轮询
        void load({ silent: true });
        start();
      }
    };
    document.addEventListener('visibilitychange', onVisibility);

    return () => {
      stop();
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [load]);

  if (loading) return <p className="text-sm text-fg-muted">{t('admin.system.loading')}</p>;

  const node = data?.node;
  const cpuPct = node ? usagePercent(node.cpuMillicores, node.cpuCores === null ? null : node.cpuCores * 1000) : null;
  const memPct = node ? usagePercent(node.memoryUsedBytes, node.memoryTotalBytes) : null;

  return (
    <div className="flex flex-col gap-6">
      {error ? (
        <div className="flex flex-wrap items-center gap-3 rounded-lg border border-danger/40 bg-danger/10 px-3.5 py-2.5 text-[13px] text-danger">
          <span className="break-anywhere">{error}</span>
          <button type="button" onClick={() => void load()} className={buttonClass('secondary', 'mt-0 px-3 py-1.5')}>
            {t('admin.retry')}
          </button>
        </div>
      ) : null}

      {data?.alerts?.length ? <SystemAlerts alerts={data.alerts} /> : null}

      <div className="flex items-center justify-between gap-3">
        <p className="text-[12px] text-fg-subtle">
          {data
            ? t('admin.system.updatedAt', { time: new Date(data.fetchedAt).toLocaleTimeString(timeLocale) })
            : ''}
        </p>
        <button
          type="button"
          onClick={() => void load()}
          disabled={refreshing}
          className={buttonClass('ghost', 'px-2.5 py-1.5 text-[13px]')}
        >
          <RefreshCw className={`h-3.5 w-3.5 ${refreshing ? 'animate-spin' : ''}`} aria-hidden />
          {t('admin.refresh')}
        </button>
      </div>

      {/* 节点卡片 */}
      <section className="rounded-xl border border-line bg-surface p-5">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h2 className="text-sm font-semibold text-fg">{t('admin.system.node')}</h2>
          <span className="font-mono text-[11.5px] text-fg-subtle">{node?.name ?? '—'}</span>
        </div>
        <div className="mt-4 grid gap-4 sm:grid-cols-2">
          <UsageBar
            label="CPU"
            percent={cpuPct}
            text={
              node
                ? t('admin.system.cpuUsage', {
                    // 中文沿用原来的「1.25 核 / 8 核」；英文不重复单位，写成「1.25 / 8 cores」
                    used:
                      lang === 'en'
                        ? formatCoreNumber(node.cpuMillicores)
                        : formatMillicores(node.cpuMillicores, lang),
                    total: formatCoreNumber(node.cpuCores === null ? null : node.cpuCores * 1000),
                  })
                : '—'
            }
          />
          <UsageBar
            label={t('admin.system.memory')}
            percent={memPct}
            text={node ? `${formatBytes(node.memoryUsedBytes)} / ${formatBytes(node.memoryTotalBytes)}` : '—'}
          />
        </div>
        <div className="mt-4 flex flex-wrap gap-x-6 gap-y-1 border-t border-line-soft pt-3 text-[13px]">
          <span className="text-fg-muted">
            {t('admin.system.podCount')}{' '}
            <span className="ml-1 font-medium tabular-nums text-fg">{node?.podCount ?? '—'}</span>
          </span>
          <span className="text-fg-muted">
            {t('admin.system.sandbox')}{' '}
            <span className="ml-1 font-medium tabular-nums text-fg">{formatSandbox(data?.sandbox ?? null)}</span>
          </span>
        </div>
      </section>

      {/* 队列 */}
      <section className="rounded-xl border border-line bg-surface p-5">
        <h2 className="text-sm font-semibold text-fg">{t('admin.system.queues')}</h2>
        <ul className="mt-3 grid gap-2 sm:grid-cols-3">
          {(data?.queues ?? []).length === 0 ? (
            <li className="text-[13px] text-fg-subtle">
              {data?.queues === null ? t('admin.system.queueUnavailable') : '—'}
            </li>
          ) : (
            data!.queues!.map((q) => (
              <li
                key={q.name}
                className={
                  'rounded-lg border px-3 py-2.5 ' +
                  (queueHasBacklog(q) ? 'border-gold/40 bg-gold/10' : 'border-line bg-surface-2')
                }
              >
                <p className="font-mono text-[11.5px] text-fg-muted">{q.name}</p>
                <p className="mt-1 flex items-baseline gap-1.5">
                  <span
                    className={
                      'text-lg font-semibold tabular-nums ' + (queueHasBacklog(q) ? 'text-gold' : 'text-fg')
                    }
                  >
                    {q.messages ?? '—'}
                  </span>
                  <span className="text-[12px] text-fg-subtle">{t('admin.system.pendingMessages')}</span>
                  <span className="ml-auto text-[12px] text-fg-subtle">
                    {t('admin.system.consumers', { n: q.consumers ?? '—' })}
                  </span>
                </p>
              </li>
            ))
          )}
        </ul>
      </section>

      {/* 存储 */}
      <section className="rounded-xl border border-line bg-surface p-5">
        <h2 className="text-sm font-semibold text-fg">{t('admin.system.storage')}</h2>
        <dl className="mt-3 grid grid-cols-2 gap-4 text-[13px]">
          <div>
            <dt className="text-fg-muted">MySQL</dt>
            <dd className="mt-0.5 text-base font-semibold tabular-nums text-fg">
              {formatBytes(data?.storage?.mysqlBytes ?? null)}
            </dd>
          </div>
          <div>
            <dt className="text-fg-muted">{t('admin.system.objectStorage')}</dt>
            <dd className="mt-0.5 text-base font-semibold tabular-nums text-fg">
              {formatBytes(data?.storage?.artifactBytes ?? null)}
            </dd>
          </div>
        </dl>
      </section>

      {/* Pod 表 */}
      <section className="rounded-xl border border-line bg-surface">
        <h2 className="px-5 pt-5 text-sm font-semibold text-fg">Pod</h2>
        {data?.pods === null || (data?.pods?.length ?? 0) === 0 ? (
          <p className="px-5 py-6 text-[13px] text-fg-subtle">
            {data?.pods === null ? t('admin.system.clusterUnavailable') : t('admin.system.noPods')}
          </p>
        ) : (
          // 375px 允许横向滚动（issue 明确允许）
          <div className="mt-3 overflow-x-auto">
            <table className="w-full min-w-[34rem] border-collapse text-[13px]">
              <thead className="bg-surface-2 text-left text-[12px] text-fg-muted">
                <tr>
                  <th scope="col" className="px-5 py-2 font-medium">{t('admin.system.colName')}</th>
                  <th scope="col" className="px-3 py-2 font-medium">{t('admin.system.colStatus')}</th>
                  <th scope="col" className="px-3 py-2 font-medium">{t('admin.system.colRestarts')}</th>
                  <th scope="col" className="px-3 py-2 font-medium">CPU</th>
                  <th scope="col" className="px-5 py-2 font-medium">{t('admin.system.colMemory')}</th>
                </tr>
              </thead>
              <tbody>
                {data!.pods!.map((pod) => (
                  <tr key={pod.name} className="border-t border-line-soft">
                    <td className="px-5 py-2 font-mono text-[12px] text-fg">{pod.name}</td>
                    <td className="px-3 py-2">
                      <span className={pillClass(podTone(pod))}>{podStatusText(pod, lang)}</span>
                    </td>
                    <td className="px-3 py-2">
                      <span className={pod.restarts > 0 ? 'font-medium text-danger' : 'text-fg-muted'}>
                        {pod.restarts}
                      </span>
                    </td>
                    <td className="px-3 py-2 tabular-nums text-fg-muted">{formatMillicores(pod.cpuMillicores, lang)}</td>
                    <td className="px-5 py-2 tabular-nums text-fg-muted">{formatBytes(pod.memoryBytes)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}

const ALERT_STYLES: Record<
  SystemAlert['severity'],
  { labelKey: MessageKey; Icon: typeof CircleAlert; tone: string }
> = {
  critical: { labelKey: 'admin.system.critical', Icon: CircleAlert, tone: 'border-danger/40 bg-danger/10 text-danger' },
  warning: { labelKey: 'admin.system.warning', Icon: TriangleAlert, tone: 'border-gold/40 bg-gold/10 text-gold' },
  info: { labelKey: 'admin.system.info', Icon: Info, tone: 'border-line bg-surface-2 text-fg-muted' },
};

function SystemAlerts({ alerts }: { alerts: SystemAlert[] }): React.JSX.Element {
  const { t } = useI18n();
  return (
    <section aria-labelledby="system-alerts-heading">
      <h2 id="system-alerts-heading" className="mb-2 text-sm font-semibold text-fg">{t('admin.system.alerts')}</h2>
      <ul className="flex flex-col gap-2" aria-live="polite">
        {alerts.map(({ severity, message }) => {
          const { labelKey, Icon, tone } = ALERT_STYLES[severity];
          return (
            <li key={`${severity}:${message}`} className={`flex items-start gap-2 rounded-lg border px-3 py-2.5 text-sm ${tone}`}>
              <Icon className="mt-0.5 size-4 shrink-0" aria-hidden />
              <span className="shrink-0 font-semibold text-fg">{t(labelKey)}</span>
              <span className="min-w-0 break-anywhere text-fg">{message}</span>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

/** 状态胶囊的类名（本分支没有 #34 的 StatusPill 组件，这里给等价实现）。 */
function pillClass(tone: PodTone): string {
  const base = 'inline-flex items-center rounded-full border px-2 py-0.5 text-[12px] font-medium whitespace-nowrap';
  switch (tone) {
    case 'pill-jade':
      return `${base} border-fg/20 bg-fg/5 text-fg`;
    case 'pill-gold':
      return `${base} border-fg/20 bg-surface-2 text-fg-muted`;
    case 'pill-danger':
      return `${base} border-danger/40 bg-danger/10 text-danger`;
    case 'pill-muted':
    default:
      return `${base} border-line bg-surface-2 text-fg-subtle`;
  }
}

/** 用量条：数值 + 百分比（百分比拿不到时只显示数值）。 */
function UsageBar({ label, percent, text }: { label: string; percent: number | null; text: string }): React.JSX.Element {
  return (
    <div>
      <div className="flex items-baseline justify-between gap-2">
        <span className="text-[13px] text-fg-muted">{label}</span>
        <span className="text-[13px] tabular-nums text-fg">
          {text}
          {percent !== null ? <span className="ml-2 text-fg-subtle">{percent}%</span> : null}
        </span>
      </div>
      <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-surface-2">
        <div
          className={
            'h-full rounded-full transition-[width] duration-500 ' +
            (percent === null
              ? 'bg-transparent'
              : percent >= 90
                ? 'bg-danger'
                : percent >= 70
                  ? 'bg-gold'
                  : 'bg-jade')
          }
          style={{ width: percent === null ? '0%' : `${percent}%` }}
          role="progressbar"
          aria-valuenow={percent ?? undefined}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-label={label}
        />
      </div>
    </div>
  );
}
