// worker 的装配层（issue #97 的教训：注册/接线逻辑必须可测）。
//
// 为什么要从 main.ts 抽出来：
//   main.ts 是**顶层副作用脚本**（连库、建连接、开始消费都在模块加载时发生），
//   没法在单测里 import。抽成 buildWorkerRuntime(cfg, deps) 之后，
//   测试可以：loadConfig(真实环境变量) → buildWorkerRuntime(config, 假依赖)
//   → 断言每个配置项都真的进了 lifecycle / 队列 / LLM 客户端。
//
//   #97 的同类事故：index.ts 漏传一个参数，单测和集成测试都绕过了那层，测不出来。
//   这个函数让「配置 → 消费者」这条线可测。
import type { Db } from '../db/mysql.js';
import { tokenDate, type RedisClient } from '../db/redis.js';
import type { ObjectStore } from '../storage/s3.js';
import type { QueueClient } from './rabbit.js';
import type { LLMClient } from '../llm/types.js';
import type { SandboxDriver } from '@fcloud/shared';
import type { WorkerConfig } from '../config.js';
import { createLifecycle } from './lifecycle.js';
import type { LlmBreaker } from '../llm/breaker.js';
import { heavyGateFromConfig } from './heavy-gate.js';
import type { HeavyRedis } from './heavy-token.js';
import type { SandboxFailureTracker } from '../alerts/sandbox-failures.js';

/** 已经建好的外部依赖（生产由 main.ts 建；测试传假的）。 */
export interface WorkerDeps {
  db: Db;
  redis: RedisClient;
  store: ObjectStore;
  queue: QueueClient;
  llm: LLMClient;
  driver: SandboxDriver;
  /** 中止信号（断线 / 优雅退出）。测试里给一个永不 abort 的即可。 */
  getSignal: () => AbortSignal;
  /** 进程是否正在优雅退出（issue #109：容量等待期间收到 SIGTERM 要立刻停，别白等满上限）。 */
  isStopping?: () => boolean;
  /**
   * 原始 ioredis 实例（重活令牌用；RedisClient 那层是业务封装，没有 eval / rpush）。
   * 不传 = 即使打开开关也不建闸门（单测里就不用真 Redis）。
   */
  heavyRedis?: HeavyRedis;
  /** 建沙箱连续失败计数（告警规则 c）；不传 = 不统计。 */
  sandboxFailures?: Pick<SandboxFailureTracker, 'recordSuccess' | 'recordFailure'>;
  /** 3.15.9 模型熔断器：额度耗尽 / key 失效时暂停新任务。 */
  llmBreaker?: LlmBreaker;
  logger?: { info(msg: string): void; warn(msg: string): void; error(msg: string): void };
}

/**
 * 按配置装配出 worker 的运行时。
 *
 * 这里把**每一个**影响行为的配置项显式交给 lifecycle / 队列：
 *   - queue.prefetch → 队列客户端（由调用方建 Queue 时就用它，所以这里只断言一致性）
 *   - queue.dailyTokenBudgetPerUser → lifecycle（issue #77 的用户级兜底）
 *   - agent.* / llm.maxOutputTokens → agent 循环
 *   - filesBaseUrl → 产物 URL 前缀
 */
export function buildWorkerRuntime(cfg: WorkerConfig, deps: WorkerDeps) {
  // 重活令牌闸（默认关闭：cfg.heavyTokens.enabled=false → undefined → lifecycle 完全跳过）。
  // 打开时还需要原始 ioredis 实例，否则不建闸门（单测里就不碰真 Redis）。
  const heavyGate = cfg.heavyTokens.enabled && deps.heavyRedis
    ? heavyGateFromConfig(cfg.heavyTokens, deps.heavyRedis, (msg) => deps.logger?.warn(msg))
    : undefined;

  const lifecycle = createLifecycle({
    db: deps.db,
    redis: deps.redis,
    store: deps.store,
    driver: deps.driver,
    queue: deps.queue,
    llm: deps.llm,
    filesBaseUrl: cfg.filesBaseUrl,
    // issue #77：用户级额度的兜底检查（超额只拒该用户的任务，不暂停消费者）
    dailyTokenBudgetPerUser: cfg.queue.dailyTokenBudgetPerUser,
    // issue #109：容量不足时原地等的退避节奏与上限（漏传这个配置 = 等待路径行为不对，
    // 所以 lifecycle 里它是必填项，由这里显式传）
    capacity: {
      baseDelayMs: cfg.queue.capacity.retryBaseMs,
      maxDelayMs: cfg.queue.capacity.retryMaxMs,
      maxWaitMs: cfg.queue.capacity.maxWaitMs,
    },
    ...(deps.isStopping ? { isStopping: deps.isStopping } : {}),
    agent: {
      maxTurns: cfg.agent.maxTurns,
      maxTokens: cfg.agent.maxTokens,
      maxDurationMs: cfg.agent.maxDurationMs,
      rescueMs: cfg.agent.rescueMs,
      contextWindow: cfg.context.contextWindow,
      maxOutputTokens: cfg.llm.maxOutputTokens,
    },
    webSearch: cfg.webSearch,
    getSignal: deps.getSignal,
    ...(heavyGate ? { heavyTokens: heavyGate } : {}),
    ...(deps.sandboxFailures ? { sandboxFailures: deps.sandboxFailures } : {}),
    ...(deps.llmBreaker ? { llmBreaker: deps.llmBreaker } : {}),
    ...(deps.logger ? { logger: deps.logger } : {}),
  });

  /** 全站总闸：当日 token 总量 < DAILY_TOKEN_BUDGET 才领新任务。 */
  const budgetAllowsWork = async (): Promise<boolean> => {
    const used = await deps.redis.getTokens(tokenDate());
    return used < cfg.queue.dailyTokenBudget;
  };

  return { lifecycle, budgetAllowsWork, heavyGate };
}
