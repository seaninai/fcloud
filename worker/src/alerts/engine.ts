// 告警引擎：每轮采集数据 → 逐条规则求值 → 去重 → 发送。
//
// 隔离原则：
//   - 一个数据源失败只跳过依赖它的规则，其他规则照常；
//   - 任何异常都不向调用方抛，定时器不会被一条坏数据打断；
//   - URL 为空时在入口直接返回，不查库 / 不建 K8s 客户端 / 不写 Redis / 不发 HTTP。
import {
  ALERT_DEDUPE_SECONDS,
  FAILURE_WINDOW_MINUTES,
  OOM_LOOKBACK_MS,
  QUEUE_STUCK_MINUTES,
  WEBHOOK_TIMEOUT_MS,
} from './constants.js';
import type { AlertDedupe } from './dedupe.js';
import type { AlertSchedulerDb, AlertK8sSource } from './sources.js';
import {
  evaluateBackup,
  evaluateDisk,
  evaluateFailureRate,
  evaluateHeavyHold,
  evaluateLlmBreaker,
  evaluateQueueBacklog,
  evaluateSandbox,
  type SandboxOomIncident,
} from './rules.js';
import type { SandboxFailureTracker } from './sandbox-failures.js';
import type { LlmBreaker } from '../llm/breaker.js';
import { oneLine, truncateUtf8 } from './text.js';
import type { AlertConfig, AlertKind, AlertLogger, AlertMessage } from './types.js';
import { sendWebhook, WebhookError, type WebhookTarget } from './webhook.js';

export interface AlertEngineDeps {
  /** enabled=false 时 runOnce 直接返回；生产只在 enabled=true 时才会创建 engine。 */
  config: AlertConfig;
  db: AlertSchedulerDb;
  /** 没有 K8s 环境（本地 docker 驱动 / 连接失败）时省略；OOM / 备份规则跳过。 */
  k8s?: AlertK8sSource;
  failures: SandboxFailureTracker;
  /** 3.15.9 模型熔断器：只读 status()。不传 = 规则 f 跳过。 */
  llmBreaker?: Pick<LlmBreaker, 'status'>;
  /**
   * 2026-12（漏洞 3）：重活令牌的当前持有快照（由 lifecycle 的 heavyTokens.holds() 提供）。
   * 不传 = 规则 g 跳过（很多部署不跑重活令牌）。
   */
  heavyHolds?: () => Promise<Array<{ id: string; kind: string; heldMs: number; taskId?: string | null }>>;
  /** 重活持有过久阈值（毫秒）；不传用 HEAVY_HOLD_ALERT_MS。 */
  heavyHoldAlertMs?: number;
  dedupe: AlertDedupe;
  logger: AlertLogger;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

export interface AlertRunSummary {
  enabled: boolean;
  /** 本轮实际发送成功的告警类。 */
  sent: AlertKind[];
  /** 被 30 分钟去重窗口挡下的条数。 */
  suppressed: number;
  /** 数据源 / 去重 / 发送失败次数（不影响下一轮）。 */
  errors: number;
}

/** 同一数据源的同类错误 30 分钟内只打一次，避免每 60 秒刷屏。 */
class ThrottledWarn {
  private readonly last = new Map<string, { message: string; at: number }>();

  constructor(
    private readonly logger: AlertLogger,
    private readonly windowMs: number = ALERT_DEDUPE_SECONDS * 1000,
  ) {}

  warn(key: string, message: string, now: number): void {
    const prev = this.last.get(key);
    if (prev && prev.message === message && now - prev.at < this.windowMs) return;
    this.last.set(key, { message, at: now });
    this.logger.warn(message);
  }
}

/** 数据源错误的安全描述：只保留短消息；K8s 403 提示检查 RBAC。不拼接 URL。 */
function describeSourceError(error: unknown): string {
  const err = error as Error & { status?: number };
  const message = typeof err?.message === 'string' ? oneLine(err.message).slice(0, 180) : '未知错误';
  const hint = err?.status === 403 ? '；检查 k8s/05-worker-alerts-rbac.yaml 是否已应用' : '';
  return `${message || '未知错误'}${hint}`;
}

/** 发送错误：WebhookError 的文案本身不含 URL；其他异常只报类型。 */
function describeSendError(error: unknown): string {
  return error instanceof WebhookError ? error.message : `未知错误（${(error as Error)?.name ?? 'Error'}）`;
}

export function createAlertEngine(deps: AlertEngineDeps) {
  const now = deps.now ?? Date.now;
  const warn = new ThrottledWarn(deps.logger);
  const target: WebhookTarget = {
    kind: deps.config.webhookKind,
    url: deps.config.webhookUrl,
    telegramChatId: deps.config.telegramChatId,
  };

  const runOnce = async (): Promise<AlertRunSummary> => {
    if (!deps.config.enabled) return { enabled: false, sent: [], suppressed: 0, errors: 0 };

    const at = now();
    const messages: AlertMessage[] = [];
    let errors = 0;

    // a. 失败率
    try {
      const stats = await deps.db.getAlertTaskStats(FAILURE_WINDOW_MINUTES);
      const alert = evaluateFailureRate(stats);
      if (alert) messages.push(alert);
    } catch (error) {
      errors += 1;
      warn.warn('source:task-failure', `告警数据源失败（任务失败率）：${describeSourceError(error)}`, at);
    }

    // b. 排队过久
    try {
      const rows = await deps.db.getStaleQueuedTasks(QUEUE_STUCK_MINUTES);
      const alert = evaluateQueueBacklog(rows);
      if (alert) messages.push(alert);
    } catch (error) {
      errors += 1;
      warn.warn('source:queue', `告警数据源失败（排队过久）：${describeSourceError(error)}`, at);
    }

    // c. 沙箱异常：OOM（K8s）+ 建沙箱连续失败（进程内计数）
    let oom: SandboxOomIncident[] = [];
    if (deps.k8s) {
      try {
        oom = await deps.k8s.oomIncidents(at - OOM_LOOKBACK_MS);
      } catch (error) {
        errors += 1;
        warn.warn('source:oom', `告警数据源失败（沙箱 OOM）：${describeSourceError(error)}`, at);
      }
    }
    const sandboxAlert = evaluateSandbox({ oom, failures: deps.failures.snapshot() }, at);
    if (sandboxAlert) messages.push(sandboxAlert);

    // d. 备份
    if (deps.k8s) {
      try {
        const alert = evaluateBackup(await deps.k8s.backupSnapshot(), at);
        if (alert) messages.push(alert);
      } catch (error) {
        errors += 1;
        warn.warn('source:backup', `告警数据源失败（MySQL 备份）：${describeSourceError(error)}`, at);
      }
    }

    // e. 磁盘：当前数据源固定 null（拿不到就跳过），规则本身已实现并单测。
    if (deps.k8s) {
      try {
        const alert = evaluateDisk(await deps.k8s.pvcUsage());
        if (alert) messages.push(alert);
      } catch (error) {
        errors += 1;
        warn.warn('source:disk', `告警数据源失败（磁盘）：${describeSourceError(error)}`, at);
      }
    }

    // f. 模型熔断（3.15.9）：status() 自己吞掉 Redis 异常（返回 null）
    if (deps.llmBreaker) {
      const alert = evaluateLlmBreaker(await deps.llmBreaker.status());
      if (alert) messages.push(alert);
    }

    // g. 重活令牌持有过久（2026-12 漏洞 3）：
    // 续约成功说明持有者还活着，但一个重活正常最长的就是视频渲染 10 分钟，
    // 15 分钟还在续说明它卡住了，而且占着内存名额让其他任务排队。
    if (deps.heavyHolds) {
      try {
        const holds = await deps.heavyHolds();
        const alert = evaluateHeavyHold(holds, deps.heavyHoldAlertMs);
        if (alert) messages.push(alert);
      } catch (error) {
        errors += 1;
        warn.warn('source:heavy', `告警数据源失败（重活令牌）：${describeSourceError(error)}`, at);
      }
    }

    const sent: AlertKind[] = [];
    let suppressed = 0;
    for (const message of messages) {
      let acquired: boolean;
      try {
        acquired = await deps.dedupe.acquire(message.kind);
      } catch (error) {
        // fail-closed：去重不可用时宁可不发，也不突破「同一类 30 分钟一次」。
        errors += 1;
        warn.warn('dedupe', `告警去重失败（${message.kind}，本轮跳过）：${describeSourceError(error)}`, at);
        continue;
      }
      if (!acquired) {
        suppressed += 1;
        continue;
      }

      const text = truncateUtf8(oneLine(message.text));
      try {
        await sendWebhook(target, text, { ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}), timeoutMs: WEBHOOK_TIMEOUT_MS });
        sent.push(message.kind);
        deps.logger.info(`已发送告警（${message.kind}）`);
      } catch (error) {
        errors += 1;
        const definitive = error instanceof WebhookError && error.definitive;
        if (definitive) {
          // 明确失败：释放窗口，下一轮可以重试。
          await deps.dedupe.release(message.kind).catch(() => {});
        }
        deps.logger.warn(
          `告警发送失败（${message.kind}，${definitive ? '下一轮重试' : '结果未知，保留 30 分钟去重窗口'}）：${describeSendError(error)}`,
        );
      }
    }

    return { enabled: true, sent, suppressed, errors };
  };

  return { runOnce };
}

export type AlertEngine = ReturnType<typeof createAlertEngine>;
