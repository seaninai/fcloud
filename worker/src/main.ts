// worker 主进程：连 MySQL / Redis / RabbitMQ / S3，声明队列，开始消费，带优雅退出。
// 运行：npm run -w worker start（或 tsx src/main.ts）
import { existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { loadDotEnv } from './env.js';
import { loadConfig, checkLlmConfig } from './config.js';
import { createDb } from './db/mysql.js';
import { createRedis, tokenDate } from './db/redis.js';
import { createObjectStore } from './storage/s3.js';
import { createQueue, shouldRetry } from './queue/rabbit.js';
import { ARTIFACT_DIR } from './queue/lifecycle.js';
import { buildWorkerRuntime } from './queue/runtime.js';
import { removeHealthFile, touchHealthFile } from './queue/health.js';
import {
  CONSUMER_CHECK_INTERVAL_MS,
  CONSUMER_CHECK_MAX_FAILURES,
  ConsumerHealthTracker,
  reconnectWithBackoff,
} from './queue/reconnect.js';
import { createOpenAICompatClient } from './llm/openai.js';
import { gateLlmClient } from './llm/gated.js';
import { createLlmBreaker, type BreakerRedis } from './llm/breaker.js';
import { withLlmRetry } from './llm/retry.js';
import { createLlmGate } from '@fcloud/shared';
import { createFakeLLM } from './llm/fake.js';
import { createSandboxDriverFromEnv } from './sandbox/index.js';
import { reapIntervalFromConfig, shouldConsumeAfterReconnect, startInMode, startMissingLlmConfigReporter } from './startup.js';
import {
  WORKER_HEARTBEAT_MS,
  WORKER_HEARTBEAT_TTL_SECONDS,
  WORKER_LASTBEAT_TTL_SECONDS,
  workerHeartbeatKey,
  workerLastBeatKey,
} from './sandbox/k8s.js';
import { SandboxFailureTracker } from './alerts/sandbox-failures.js';
import { startAlertsFromConfig } from './alerts/start.js';
import type { AlertLoop } from './alerts/loop.js';

const envFile = fileURLToPath(new URL('../../.env', import.meta.url));
if (existsSync(envFile)) loadDotEnv(envFile);

// 配置错误（缺连接串 / 非法 SANDBOX_DRIVER）要打一行清楚的话就退出，
// 不要让 Node 打一整段栈——运维看日志时栈只增加噪音。
let cfg: ReturnType<typeof loadConfig>;
try {
  cfg = loadConfig();
} catch (e) {
  console.error(`[worker] 配置错误：${(e as Error).message}`);
  console.error('[worker] 检查环境变量：MYSQL_URL / REDIS_URL / AMQP_URL / S3_ENDPOINT / S3_ACCESS_KEY / S3_SECRET_KEY');
  process.exit(2);
}

const log = {
  info: (m: string) => console.log(`[worker] ${m}`),
  warn: (m: string) => console.warn(`[worker] ${m}`),
  error: (m: string) => console.error(`[worker] ${m}`),
};

/**
 * LLM 配置是否齐全（issue #16）。线上 fcloud-llm Secret 由用户自己创建，
 * 没建时 worker 要**启动成功但不领任务**，每分钟提示一次——直接退出会 CrashLoop。
 * 非 null = 缺配置，值是要打印的说明。
 */
const llmConfigIssue = checkLlmConfig();

/** 连接串格式不对（如 MYSQL_URL=x）时给一行清楚的说明，而不是 mysql2 的栈。 */
const createOrExit = <T>(what: string, make: () => T): T => {
  try {
    return make();
  } catch (e) {
    console.error(`[worker] ${what}初始化失败：${(e as Error).message}`);
    process.exit(2);
  }
};

const db = createOrExit('数据库连接', () => createDb(cfg.mysql.url));
const redis = createOrExit('Redis 连接', () => createRedis(cfg.redis.url));
const store = createOrExit('对象存储客户端', () => createObjectStore(cfg.s3));
const queue = createOrExit('RabbitMQ 连接', () => createQueue(cfg.amqp.url, { prefetchTasks: cfg.queue.prefetch }));
// 模型按 provider 选择（issue #41）：openai（默认）/ fake（仅 NODE_ENV=test）。
// fake 的准入判定在 llm/provider.ts，这里只做分支，不重复判断环境。
const rawLlm = cfg.llm.provider.kind === 'fake'
  ? createFakeLLM({ turnDelayMs: cfg.llm.provider.fakeDelayMs })
  : createOpenAICompatClient({
      baseUrl: cfg.llm.baseUrl,
      apiKey: cfg.llm.apiKey,
      model: cfg.llm.model,
      maxOutputTokens: cfg.llm.maxOutputTokens,
      reasoningEffort: cfg.llm.reasoningEffort,
    });
// 3.5.0 模型调用排队：和 api（对话）共用 Redis 上的同一个名额池；LLM_CONCURRENCY_TOTAL=0 时不生效。
const llmGate = createLlmGate(cfg.llm.concurrencyTotal > 0 ? redis.raw : null, {
  total: cfg.llm.concurrencyTotal,
  reservedInteractive: cfg.llm.concurrencyReservedInteractive,
  releaseHoldMs: cfg.llm.releaseHoldMs,
  log: (line) => log.info(line),
});
// 3.15.9 熔断器（额度耗尽 / key 失效时暂停全站新任务）与请求层重试（瞬时错误原地重试）。
// 重试套在排队**外面**：每次重试都重新排队拿名额，退避等待期间不占着名额。
const llmBreaker = createLlmBreaker(redis.raw as unknown as BreakerRedis, { log: (line) => log.info(line) });
const llm = withLlmRetry(gateLlmClient(rawLlm, llmGate), {
  concurrencyHandledByGate: llmGate.enabled,
  onFatal: (reason, error) => llmBreaker.trip(reason, error.message),
  onSuccess: () => llmBreaker.recordSuccess(),
  log: (line) => log.info(line),
});
// 驱动按 SANDBOX_DRIVER 选择（docker / k8s）。判断逻辑在 sandbox/index.ts，
// 这里只依赖 WorkerSandboxDriver 接口，不依赖具体实现类。
const driver = createOrExit('沙箱驱动配置', () => createSandboxDriverFromEnv(process.env, cfg.sandbox));

/**
 * 2026-12（漏洞 4）：worker 的心跳。
 *
 * 两个键（写法在 sandbox/k8s.ts 的 workerHeartbeatKey / workerLastBeatKey）：
 *   - `worker:heartbeat:<id>`（TTL 60s）：存活标志，reap 先查它；
 *   - `worker:lastbeat:<id>`（值 = 时间戳，TTL 5 分钟）：能算出「已经消失多久」。
 *
 * 为什么要区分：心跳刚消失（比如 worker 正在重启）不能马上删它的沙箱，
 * 要过了 OWNER_GONE_THRESHOLD_MS（2 分钟）才能确定它是真死了。
 */
const workerId = `worker-${randomUUID().slice(0, 12)}`;

/** 写心跳：存活标志 + 最后心跳时间。两个键一起写。 */
const workerHeartbeat = async (): Promise<void> => {
  try {
    const nowMs = Date.now();
    await redis.raw.multi()
      .set(workerHeartbeatKey(workerId), '1', 'EX', WORKER_HEARTBEAT_TTL_SECONDS)
      .set(workerLastBeatKey(workerId), String(nowMs), 'EX', WORKER_LASTBEAT_TTL_SECONDS)
      .exec();
  } catch (e) {
    // 心跳写失败只 warn：Redis 抖动一会儿不该把 worker 打死（reap 那边会按「还活着」处理）。
    log.warn(`写 worker 心跳失败：${(e as Error).message}`);
  }
};
let workerHeartbeatTimer: NodeJS.Timeout | null = null;
const startWorkerHeartbeat = (): void => {
  void workerHeartbeat(); // 启动立即写一次
  workerHeartbeatTimer = setInterval(() => void workerHeartbeat(), cfg.workerHeartbeatMs);
  workerHeartbeatTimer.unref?.();
};

/**
 * 2026-12（漏洞 4）：把 owner 检查接到 k8s 驱动上（只有 k8s 驱动有这两个钩子）。
 *
 * ownerAlive：心跳键还在 = 主人活着；
 * ownerGoneMs：心跳键已不在时，用 lastbeat 时间戳算「已经多久没心跳了」。
 *   lastbeat 也没了（超过 5 分钟）→ 返回一个大值（肯定超阈值）。
 * 任何失败 → 抛错由 reap 当「还活着」处理（宁可晚点删，不能误删）。
 */
{
  const k8s = driver as unknown as {
    ownerAlive?: (id: string) => Promise<boolean>;
    ownerGoneMs?: (id: string) => Promise<number | null>;
    opts?: { workerId?: string };
  };
  k8s.ownerAlive = async (id: string) => (await redis.raw.exists(workerHeartbeatKey(id))) === 1;
  /**
   * 2026-12 修正：**不能**在 heartbeat 与 lastbeat 同时缺失时直接返回一个大值。
   *
   * Redis 重启 / 被清空后所有心跳键一起消失，那时如果立刻算出「已消失 5 分钟」
   * 就会把**还活着的 worker 的沙箱全部删掉**（线上隐患）。
   * 处理方式：缺失时记下「本进程第一次观测到它失联的时刻」，拿 now - firstMissingAt 当已消失时长，
   * 不到 workerOwnerGoneMs 就不删 —— 这样正常运行的 worker 有机会在 20 秒内写回心跳。
   * 心跳恢复就把这条观察记录删掉。
   */
  const missingSince = new Map<string, number>();
  k8s.ownerGoneMs = async (id: string) => {
    const raw = await redis.raw.get(workerLastBeatKey(id));
    if (raw !== null) {
      missingSince.delete(id);
      const beatAt = Number(raw);
      if (!Number.isFinite(beatAt) || beatAt <= 0) return null;
      return Math.max(0, Date.now() - beatAt);
    }
    // 键真的不在：先看是不是 Redis 側一起没了（restart），按本地观测起点累计。
    const now = Date.now();
    const first = missingSince.get(id);
    if (first === undefined) {
      missingSince.set(id, now);
      return 0;
    }
    return Math.max(0, now - first);
  };
  // 建沙箱时贴 label：k8s 驱动把 opts.workerId 传给 buildSandboxPod。
  if (k8s.opts) k8s.opts.workerId = workerId;
}

/**
 * 全局中止开关（issue #5 审查要求）：worker 与 RabbitMQ 的连接/通道断开时，
 * 进行中的任务立即中止（agent 每轮检查 signal），沙箱在 lifecycle 的 finally 里销毁。
 * 消息不会 ack，broker 重投后由新 worker 以 redelivered 接管重做。
 * 用一个可替换的 holder：重连后要换新的 controller，否则之后的任务一启动就被中止。
 */
let abortAll = new AbortController();
const currentSignal = (): AbortSignal => abortAll.signal;
const resetAbort = (): void => {
  if (abortAll.signal.aborted) abortAll = new AbortController();
};

// 装配逻辑抽在 queue/runtime.ts 的 buildWorkerRuntime()：单测能 import 它来断言
// 「配置项都真的到了 lifecycle / 队列」。#97 的事故就是注册层漏传参数，
// 而测试绕过了注册层，所以测不出来。
/** 是否正在优雅退出（提前声明：装配层要把它交给 lifecycle，见 issue #109 的容量等待）。 */
let stopping = false;
/**
 * 建沙箱连续失败计数（告警规则 c）。
 * 同一个实例同时交给 lifecycle（埋点）和告警循环（读取），不经过 Redis。
 */
const sandboxFailures = new SandboxFailureTracker();
const { lifecycle, budgetAllowsWork, heavyGate } = buildWorkerRuntime(cfg, {
  db,
  redis,
  store,
  driver,
  queue,
  llm,
  // 重活令牌要 eval / rpush，业务封装层没有这些方法，给原始 ioredis 实例
  heavyRedis: redis.raw,
  getSignal: currentSignal,
  isStopping: () => stopping,
  sandboxFailures,
  llmBreaker,
  logger: log,
});

/** 关闭连接的总超时（见 shutdown）：redis.quit / pool.end 卡住时别吃光 grace 余量。 */
const CLOSE_TIMEOUT_MS = 10_000;

/** 进行中的任务数（优雅退出时要等它们结束）。 */
let inflight = 0;
/** 是否因为 token 预算用尽而暂停领新任务。 */
let paused = false;
/**
 * 是否因为缺大模型配置而不领任务（issue #16）。
 * 与 paused 分开：两者原因不同、恢复方式也不同（paused 会自动恢复，这个要重启 Pod），
 * 但「不得调用 queue.consume」的效果一样——重连路径也要看它（见 reconnectConsumers）。
 */
let waitingForLlm = false;

const run = async (fn: () => Promise<void>): Promise<void> => {
  inflight += 1;
  try {
    await fn();
  } finally {
    inflight -= 1;
  }
};

/** 预算够不够领新任务交给 runtime（见上面 buildWorkerRuntime 的返回值）。 */

const stopConsuming = async (reason: string): Promise<void> => {
  if (paused) return;
  paused = true;
  log.warn(`暂停领新任务：${reason}`);
  await queue.cancelConsumers();
};

const resumeConsuming = async (): Promise<void> => {
  if (!paused || stopping) return;
  paused = false;
  log.info('token 预算已恢复，重新开始领任务');
  // issue #101：恢复也要用退避循环 —— 暂停期间 broker 可能刚重启过，
  // 一次性 consume() 失败就再没人管了（与断线重连同一个坑）。
  await reconnectConsumers();
};

/**
 * 重新建立消费者（issue #101）。
 *
 * 线上事故：原来这里是「断线 3 秒后试一次」。RabbitMQ 被 kubelet 重启时 3 秒远远不够，
 * consume() 抛错后就再没人管了 —— 而且连接是**它自己连失败**的，
 * 之后不会再有 close 事件，于是 worker 永远没有消费者、任务全卡在排队。
 *
 * 现在改成：指数退避一直重试到成功（上限 30 秒间隔），除非进程要退出。
 * 并发保护用 reconnecting 标志：多个断线事件同时到达时只跑一个循环。
 */
let reconnecting: Promise<void> | null = null;

const reconnectConsumers = async (): Promise<void> => {
  if (stopping) return;
  // 三种「先不领任务」都要挡住重连路径（判断集中在 startup.ts，有测试）。
  // 尤其是 waitingForLlm：放行就会拿空 baseUrl / apiKey 领任务，任务必然失败。
  if (!shouldConsumeAfterReconnect({ stopping, paused, waitingForLlm })) return;
  if (reconnecting) return reconnecting; // 已经有一个重连循环在跑
  reconnecting = (async () => {
    try {
      const result = await reconnectWithBackoff({
        connect: async () => {
          // 每次尝试都先清掉中止态：否则重连成功后第一个任务一启动就被 abort。
          resetAbort();
          await queue.consume({ onTask: onDelivery, onRender: onDelivery });
          log.info('消费者已重建：fcloud.tasks / fcloud.render');
        },
        isStopped: () => stopping,
        onFailure: (attempt, delayMs, error) => {
          // 前几次打 warn，之后降成 info：broker 重启常常要几十秒，别把日志刷满
          const say = attempt <= 3 ? log.warn : log.info;
          say(`重建消费者失败（第 ${attempt} 次，${delayMs}ms 后重试）：${error.message}`);
        },
      });
      if (!result.ok) log.info('停止重连（进程正在退出）');
    } finally {
      reconnecting = null;
    }
  })();
  return reconnecting;
};

const onDelivery = async (delivery: Parameters<typeof lifecycle.handle>[0]): Promise<void> => {
  await run(async () => {
    try {
      const result = await lifecycle.handle(delivery);
      log.info(`任务 ${delivery.message.taskId} → ${result.outcome}${result.reason ? `（${result.reason}）` : ''}`);
    } catch (e) {
      log.error(`任务 ${delivery.message.taskId} 生命周期异常：${(e as Error).message}`);
    }
  });
};

/**
 * 与 broker 失联（2026-12 事故：**不再中止进行中的任务**）。
 *
 * 以前这里 abortAll：channel 一断就把进程内所有任务中止、沙箱一起销毁，等 broker 重投。
 * 后果：一个任务 ack 超时（consumer_timeout），同一个 worker 上的任务全部陪葬。
 *
 * 现在只做两件事：
 *   1. 停止领新消息（重连自己会重新 consume）；
 *   2. 重连。
 * 进行中的任务继续跑；结束后若原 delivery 已失效（channel 已关）就不 ack，
 * 状态照常落库，重投回来的那条由 lifecycle 第一步的「终态直接 ack 跳过」吃掉。
 *
 * 真正要中止全部任务的只剩进程退出（SIGTERM / 优雅退出，见 shutdown）。
 * issue #101：connection 与 channel 的 close / error 都会调到这里。
 */
queue.onDisconnect((reason) => {
  log.warn(
    `与 RabbitMQ 断开（${reason}），停止领新任务并重连；进行中的 ${inflight} 个任务继续执行（不再中止）`,
  );
  // 不中止 abortAll（保持原样）；只停消费者、走重连。
  void queue.cancelConsumers().catch((e: Error) => log.warn(`断线后停消费者失败：${e.message}`));
  // 不在这里 setTimeout(3000)：直接进退避循环，让重连自己掌握节奏。
  void reconnectConsumers().catch((e: Error) => log.error(`重连循环异常：${e.message}`));
});

/**
 * 消费者自检（issue #101 第 2 条）。
 *
 * 为什么需要它：重连逻辑本身也可能失效（事件没触发、循环卡住、channel 悄悄关了）。
 * 每 30 秒问一次「我的消费者还在吗」，连续 3 次不在就 exit(1) 让 k8s 重启 Pod ——
 * 重启比一个「活着但永远不消费」的僵尸进程好。
 *
 * 只看本地状态，不发网络请求（isConsuming 的注释里说明了原因）。
 */
let healthTimer: NodeJS.Timeout | null = null;
const health = new ConsumerHealthTracker(CONSUMER_CHECK_MAX_FAILURES);


const startConsumerHealthLoop = (): void => {
  // 启动时先写一次，避免 initialDelaySeconds 期间文件不存在（虽然探针也给了延迟）
  void touchHealthFile();
  healthTimer = setInterval(() => {
    // 要退出了 / 本来就该暂停领任务（等 LLM 配置、token 预算超了）：不算「消费者丢了」
    if (stopping || waitingForLlm || paused) {
      health.reset();
      void touchHealthFile();
      return;
    }
    const state = queue.isConsuming();
    if (state.ok) {
      if (health.consecutiveFailures > 0) log.info('消费者自检恢复正常');
      health.record(true);
      void touchHealthFile();
      return;
    }
    const shouldExit = health.record(false);
    log.warn(`消费者自检失败（连续 ${health.consecutiveFailures}/${CONSUMER_CHECK_MAX_FAILURES}）：${state.reason ?? '未知'}`);
    // 注意：**不刷新心跳**。连续失败到阈值时进程会退出；没到阈值就靠重连修，
    // 修好了下一轮自然继续刷新。这样探针与自检的语义完全一致。
    if (shouldExit) {
      log.error(`消费者连续 ${CONSUMER_CHECK_MAX_FAILURES} 次不在，退出让 k8s 重启 Pod`);
      // 直接 exit(1)：进程里可能卡着半死连接，优雅退出反而可能超时被 SIGKILL。
      // 未 ack 的消息会由 broker 重投（见 PR 里的「断线时进行中的任务」一节）。
      process.exit(1);
    }
    // 先尝试修：触发一次重连，下一轮自检再看结果
    void reconnectConsumers().catch((e: Error) => log.error(`自检触发的重连失败：${e.message}`));
  }, CONSUMER_CHECK_INTERVAL_MS);
  healthTimer.unref?.();
};

/** 预算检查循环：暂停后定期恢复；未暂停时也检查一次（跨过预算线的瞬间要停下）。 */
let budgetTimer: NodeJS.Timeout | null = null;
const startBudgetLoop = (): void => {
  budgetTimer = setInterval(() => {
    void (async () => {
      try {
        const allows = await budgetAllowsWork();
        if (!allows && !paused) await stopConsuming('当日 token 已超过 DAILY_TOKEN_BUDGET');
        else if (allows && paused) await resumeConsuming();
      } catch (e) {
        log.error(`token 预算检查失败：${(e as Error).message}`);
      }
    })();
  }, cfg.queue.budgetCheckIntervalMs);
  budgetTimer.unref?.();
};

/** 定时清理遗留沙箱（worker 崩溃留下的容器）。 */
let reapTimer: NodeJS.Timeout | null = null;
const reapStale = async (): Promise<void> => {
  try {
    const removed = await driver.reapStale(cfg.sandbox.staleMs);
    if (removed.length > 0) log.warn(`清理了 ${removed.length} 个遗留沙箱：${removed.join(', ')}`);
  } catch (e) {
    log.error(`清理遗留沙箱失败：${(e as Error).message}`);
  }
};
const startReapLoop = (): void => {
  void reapStale(); // 启动时先扫一次
  // 2026-12 修正：回收周期改成按配置驱动。以前是 staleMs / 2（默认 15 分钟），
  // 遗留沙箱最长能活将近一小时。现在按 worker 心跳 / 失主判定阈值里的**较小者**算，
  // 并用 30 秒作上限：至少每个心跳周期扫一次，失主沙箱能在一分钟内回收。
  const reapIntervalMs = reapIntervalFromConfig(cfg);
  reapTimer = setInterval(() => void reapStale(), reapIntervalMs);
  reapTimer.unref?.();
};

/** 告警循环（URL 为空 = null，不装计时器）。 */
let alertLoop: AlertLoop | null = null;

/**
 * 优雅退出：停止领新消息 → 等进行中的任务结束（有上限）→ 关连接。
 *
 * 2026-12 事故：**只有这里才中止全部任务**。断线（onDisconnect）不再中止，
 * 因为进程还活着、沙箱还在跑，杀了只会让一堆本来能成功的任务失败。
 * 进程真的要走（SIGTERM）时才是对的：容器马上没了，沙箱留着也没用。
 */
const shutdown = async (signal: string): Promise<void> => {
  if (stopping) return;
  stopping = true;
  log.info(`收到 ${signal}，停止领新任务（进行中 ${inflight} 个）`);
  // 2026-12 事故：进程真要退出才中止全部任务（沙箱随 lifecycle 的 finally 销毁）。
  if (!abortAll.signal.aborted) {
    log.warn(`进程退出，中止 ${inflight} 个进行中的任务（消息不 ack，重启后由 broker 重投）`);
    abortAll.abort();
  }
  // 先停告警：不要在关闭连接的过程中再发起新的 DB / HTTP 请求。
  alertLoop?.stop();
  if (budgetTimer) clearInterval(budgetTimer);
  if (reapTimer) clearInterval(reapTimer);
  if (healthTimer) clearInterval(healthTimer);
  if (workerHeartbeatTimer) clearInterval(workerHeartbeatTimer);
  try {
    await queue.cancelConsumers();
  } catch (e) {
    log.warn(`停止消费失败：${(e as Error).message}`);
  }

  const deadline = Date.now() + cfg.shutdownGraceMs;
  while (inflight > 0 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 500));
  }
  if (inflight > 0) log.warn(`仍有 ${inflight} 个任务未结束，强制退出（消息未 ack，重启后会重新投递）`);

  // 关连接也要有上限：redis.quit() / pool.end() / model.close() 都可能卡住，
  // 卡住就会吃光 terminationGracePeriodSeconds 剩下的余量，最后被 SIGKILL。
  // 这里给 10s；关不掉就直接退，进程退出时内核会回收连接。
  const closing = Promise.allSettled([
    queue.close(),
    db.close(),
    redis.close(),
    Promise.resolve(store.close()),
  ]);
  const closeTimeout = new Promise<'timeout'>((resolve) => {
    const t = setTimeout(() => resolve('timeout'), CLOSE_TIMEOUT_MS);
    t.unref?.();
  });
  if ((await Promise.race([closing, closeTimeout])) === 'timeout') {
    log.warn(`关闭连接超过 ${CLOSE_TIMEOUT_MS / 1000}s，直接退出`);
  }
  // issue #101：删掉心跳文件，探针立刻就能看到「这个容器要走了」。
  // 不删的话，旧容器留下的文件在重启后可能被误读成「健康」。
  await removeHealthFile();
  log.info('已退出');
  process.exit(0);
};

const main = async (): Promise<void> => {
  log.info(`启动：模型 ${cfg.llm.model}，沙箱驱动 ${cfg.sandbox.driver}，沙箱镜像 ${cfg.sandbox.image}，prefetch ${cfg.queue.prefetch}`);
  await Promise.all([db.ping(), redis.ping()]);
  await queue.assertQueues();
  log.info('队列已声明：fcloud.tasks / fcloud.render / fcloud.retry');

  // 缺 LLM 配置：连接/队列都正常，但不领任务，每分钟提示一次，进程不退出。
  // 用户建好 Secret fcloud-llm 后重启 Pod 即恢复（配置只在启动时读一次）。
  // 注意：这个分支里 startReapLoop 也要跑——沙箱 Pod 可能还留着，与领不领任务无关；
  // 提示定时器不 unref，是它保证进程活着（见 startup.ts）。
  startReapLoop();
  // 2026-12（漏洞 4）：worker 心跳（reap 靠它判断「我的沙箱主人还在不在」）。
  startWorkerHeartbeat();
  // 告警循环与「是否在领任务」无关：缺 LLM 配置 / 预算暂停时也要继续检查。
  // ALERT_WEBHOOK_URL 为空时 startAlertsFromConfig 直接返回 null，不建 K8s 客户端。
  alertLoop = startAlertsFromConfig(cfg, {
    db,
    redis,
    failures: sandboxFailures,
    llmBreaker,
    // 规则 g：单令牌占用超 15 分钟。数据源是**同一个**令牌器的 holds()
    // （heavy-gate 里那份与限制共用状态），阈值来自 cfg.heavyHoldAlertMs。
    ...(heavyGate ? { heavyHolds: () => heavyGate.tokens.holds() } : {}),
    heavyHoldAlertMs: cfg.heavyHoldAlertMs,
    logger: log,
  });
  // issue #101：消费者自检要一直跑（不只是在开始消费之后）——
  // 缺 LLM 配置 / 预算暂停时它的 reset 分支会跳过判断，不会误报。
  startConsumerHealthLoop();
  const mode = await startInMode({
    llmIssue: llmConfigIssue,
    startConsuming: async () => {
      if (!(await budgetAllowsWork())) {
        log.warn('当日 token 已超过预算，先暂停领任务');
        paused = true;
        startBudgetLoop();
        return;
      }
      await queue.consume({ onTask: onDelivery, onRender: onDelivery });
      startBudgetLoop();
    },
    onMissingConfig: (issue) => {
      // 这个标志必须在装提示之前置上：onDisconnect 是模块加载时就注册的，
      // 若 broker 先断一次，重连回调会读它来决定要不要 consume。
      waitingForLlm = true;
      startMissingLlmConfigReporter(issue, log.warn);
      log.info('已暂停领任务（等大模型配置）。队列里的消息会一直留着，不会丢。');
    },
  });

  if (!waitingForLlm && mode === 'consuming') log.info('开始消费（产物目录 ' + ARTIFACT_DIR + '）');
};

process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));

main().catch((e: unknown) => {
  log.error(`启动失败：${(e as Error).message}`);
  // 必须真的退出：只设 exitCode 的话，ioredis / amqp 已建的连接会把事件循环撑住，
  // 进程变成「Running 但没有消费者、队列也没声明」的僵尸；liveness 探针
  // 只跑 `node -e process.exit(0)`，永远绿，k8s 不会重启它，也没人会发现。
  // 用 exit(1) 让 k8s 按 CrashLoopBackOff 重启，至少日志里能看到。
  process.exit(1);
});

export { shouldRetry };
