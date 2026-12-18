// 告警功能的启动接线（main.ts 只调用这里，不在顶层副作用脚本里写规则/发送逻辑）。
//
// URL 为空时在**创建任何 K8s 客户端之前**返回 null：不装 timer、不连集群、不查库。
import type { WorkerConfig } from '../config.js';
import { K8sApi, connectionFromEnv } from '../sandbox/k8s-api.js';
import { AlertDedupe, type DedupeStore } from './dedupe.js';
import { createAlertEngine } from './engine.js';
import { startAlertLoop, type AlertLoop } from './loop.js';
import type { SandboxFailureTracker } from './sandbox-failures.js';
import type { LlmBreaker } from '../llm/breaker.js';
import { createAlertK8sSource, type AlertK8sSource, type AlertSchedulerDb } from './sources.js';
import type { AlertLogger } from './types.js';

export interface StartAlertsDeps {
  db: AlertSchedulerDb;
  /** RedisClient：只用 raw（ioredis）做 SET NX EX / DEL。 */
  redis: { raw: unknown };
  failures: SandboxFailureTracker;
  /** 3.15.9 模型熔断器（规则 f）。 */
  llmBreaker?: Pick<LlmBreaker, 'status'>;
  /**
   * 「单令牌占用超 15 分钟」告警（规则 g）的数据源。
   *
   * 传的是重活令牌器自己的 `holds()`：**必须和限制共用同一份状态**，
   * 另外 new 一个会各建一套心跳，看到的数字对不上（见 heavy-gate.ts 的注释）。
   * 不传 = 没开重活令牌（开关关闭时本来也没有 holds 可看），规则 g 直接跳过。
   */
  heavyHolds?: () => Promise<Array<{ id: string; kind: string; heldMs: number; taskId?: string | null }>>;
  /** 「单令牌占用超多久算卡住」（cfg.heavyHoldAlertMs，默认 15 分钟）。 */
  heavyHoldAlertMs?: number;
  logger: AlertLogger;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  fetchImpl?: typeof fetch;
}

export function startAlertsFromConfig(
  cfg: Pick<WorkerConfig, 'alerts'> & { sandbox: Pick<WorkerConfig['sandbox'], 'driver'> },
  deps: StartAlertsDeps,
): AlertLoop | null {
  const alerts = cfg.alerts;
  if (!alerts.enabled) {
    if (alerts.issue) deps.logger.warn(`告警已禁用：${alerts.issue}`);
    else deps.logger.info('告警未启用（ALERT_WEBHOOK_URL 为空）');
    return null;
  }

  const env = deps.env ?? process.env;
  let k8s: AlertK8sSource | undefined;

  // K8s 规则（OOM / 备份 / 磁盘）只在 k8s 驱动下有意义；本地 docker 驱动只跑任务类规则。
  if (cfg.sandbox.driver === 'k8s') {
    try {
      const api = new K8sApi(connectionFromEnv(env));
      k8s = createAlertK8sSource({
        api,
        // 备份 Job 在应用命名空间；用 downward API 注入的 POD_NAMESPACE，缺省按 fcloud。
        appNamespace: (env.POD_NAMESPACE ?? '').trim() || 'fcloud',
        sandboxNamespace: (env.SANDBOX_NAMESPACE ?? '').trim() || 'fcloud-sandbox',
        onWarning: (message) => deps.logger.warn(message),
      });
    } catch (error) {
      // 本地 / 非集群环境没有 SA token：告警不应因此崩溃，任务统计规则仍可运行。
      deps.logger.warn(`告警的 K8s 规则不可用（${(error as Error).message}），任务统计规则仍会运行`);
    }
  } else {
    deps.logger.info('告警的 K8s 规则未启用（SANDBOX_DRIVER 不是 k8s），只检查任务失败率 / 排队 / 建沙箱失败');
  }

  const dedupe = new AlertDedupe(deps.redis.raw as unknown as DedupeStore);
  const engine = createAlertEngine({
    config: alerts,
    db: deps.db,
    ...(k8s ? { k8s } : {}),
    failures: deps.failures,
    ...(deps.llmBreaker ? { llmBreaker: deps.llmBreaker } : {}),
    // 规则 g：「单令牌占用超 15 分钟」。数据源与限制共用同一份令牌状态，
    // 阈值来自 cfg.heavyHoldAlertMs（默认 15 分钟）。两样缺一就不能判，直接不传。
    ...(deps.heavyHolds ? { heavyHolds: deps.heavyHolds } : {}),
    ...(deps.heavyHolds && deps.heavyHoldAlertMs !== undefined ? { heavyHoldAlertMs: deps.heavyHoldAlertMs } : {}),
    dedupe,
    logger: deps.logger,
    ...(deps.now ? { now: deps.now } : {}),
    ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
  });

  deps.logger.info(`告警已启用：每 60 秒检查一次（webhook 类型 ${alerts.webhookKind}）`);
  return startAlertLoop({ engine, logger: deps.logger });
}
