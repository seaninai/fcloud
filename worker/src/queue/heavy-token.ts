// 重活令牌：加权信号量（设计见 docs/DESIGN.md §14）。
//
// 目标：沙箱只在**重活**（截图验收 / 转 PDF / 视频渲染）时占用 CPU 份额，其余时间（等模型回复）
// 不占，从而能多开沙箱。做法是给「同时进行的重活」设一个总权重上限（默认 3 份），
// 每个请求按 kind 的权重扣份（截图 1 / PDF 1 / 视频 3），扣不到就原地排队等。
//
// 分层（便于单测，也让 Redis 只出现在一个适配器里）：
//   - 纯逻辑：`evaluateAdmission` / `weightFor` / `isLeaseExpired` —— 单测直接覆盖
//   - 调度：`createHeavyTokens(store, options)` —— 排队 / 重试 / 心跳 / 租约，与存储无关
//   - 存储：`HeavyTokenStore` 接口 + `createRedisHeavyStore`（Lua，跨副本一致）
//                  + `createMemoryHeavyStore`（单测用，语义与 Lua 一致）
//
// 为什么必须跨进程共享：worker 可能有多个副本（DESIGN §12 第二节点），进程内计数会各算各的。
//
// 四个机制（前三条在 PR 审查里定下的，第四条是审查后的修正）：
//   1. **租约**：拿令牌时写一条带到期时间的租约。worker 崩了不会再 release，租约到期自动回收。
//   2. **心跳**：活着的持有者续租；心跳停了就等租约过期被回收。
//   3. **预留防饿死**：大请求（视频权重 3）排队时，后来的小请求只能填「预留之后剩下的缝」。
//   4. **排队条目也要能过期**（PR #124 审查意见 1）：队列用 ZSET（score = 入队序号，严格 FIFO），
//      每个排队者在**每次轮询时**刷新自己的存活键（`SET heavy:alive:<id> 1 PX queueAliveMs`）。
//      准入的 Lua 里先清掉「存活键已不存在」的队首，再判断 —— 否则一个被 SIGKILL 的排队者
//      （finally 不会执行、条目永远留在队首）会让它需要的份额被永久预留，后面的请求全部等满超时。
//   5. **队首在 Lua 里读**（审查意见 3）：队首的 id 与权重都在 Lua 内取，调用方不再传 headWeight，
//      多副本口径一致、也不会出现「读到队首之后队首变了」的窗口。
//   6. **排队可取消**（审查阻塞项 7）：`acquire(kind, { signal })` 的退避 sleep 与 abort 竞速，
//      abort 立刻抛 `HeavyCanceledError`（不是 `HeavyBusyError`，上层据此当「任务被取消」而不是
//      「服务器忙」去重排），并在 finally 里主动 dequeue 自己那条（不等存活键过期）。
//
// **拿不到就抛，绝不降级放行**（2026-12 已删掉「拿不到就返回 null、调用方照旧执行」的后门）：
//   - 排队到上限仍没拿到 → `HeavyBusyError`（服务器忙 → 上层存检查点后重排）；
//   - 排队（含退避 sleep）期间被 AbortSignal 取消 → `HeavyCanceledError`（任务被取消 / worker 退出）；
//   - 已经干到一半、令牌被彻底收回 → `HeavyAbortedError`（中止这一步，由 agent 决定后续）。

/**
 * 各 kind 的默认权重（issue 第 1 条：截图 1 / PDF 1 / 视频 3）。
 *
 * 削峰（3.2）新增两类「执行前就能认出来」的重活：
 *   - preview_video：preview_frames 截预览帧（实测峰值约 640Mi，与渲染同级）
 *   - exec_build：exec 里的装依赖 / 构建 / LibreOffice 转换 / ffmpeg（实测 80–140Mi）
 * 线上按内存计份（1 份 ≈ 256Mi），总份额与各权重由 k8s/20-app-config.yaml 覆盖。
 */
export const DEFAULT_HEAVY_WEIGHTS = {
  verify_browser: 1,
  verify_document: 1,
  render_video: 3,
  preview_video: 3,
  exec_build: 1,
} as const;

/** 计入令牌的重活种类。其余（verify_video / 没认出来的 exec_heavy）不占令牌。 */
export type HeavyKind = keyof typeof DEFAULT_HEAVY_WEIGHTS;

/** 默认总份额（issue 第 1 条）。 */
export const DEFAULT_HEAVY_TOKENS_TOTAL = 3;
/** 默认租约时长：持有者不续租，这么久之后份额被回收。 */
export const DEFAULT_HEAVY_LEASE_MS = 60_000;
/** 默认心跳间隔：约租约的 1/3，留两次容错。 */
export const DEFAULT_HEAVY_HEARTBEAT_MS = 20_000;
/** 默认排队上限：等这么久还拿不到就抛 HeavyBusyError（由 lifecycle 存检查点后重试）。
 *
 * 2026-12：以前这里是「等 HEAVY_ACQUIRE_TIMEOUT_MS 拿不到就返回 null，调用方照旧执行」——
 * 等于高峰期额度满了还往里挤，闸门形同虚设。现在除了租约到期自动回收（见第 3 条的告警），
 * 不再有任何「放行」后门。
 *
 * 取 10 分钟：单轮任务时长上限是 15 分钟，排队 10 分钟之后还剩约 5 分钟真干活；
 * 再久就宁可存检查点重排一次，比“卡在排队里把预算耗光”划算。
 */
export const DEFAULT_HEAVY_MAX_QUEUE_MS = 10 * 60_000;
/** 默认排队超时（兼容旧名：排队上限就是这个值）。 */
export const DEFAULT_HEAVY_ACQUIRE_TIMEOUT_MS = DEFAULT_HEAVY_MAX_QUEUE_MS;
/** 续约失败后立刻重试几次（间隔 DEFAULT_HEAVY_RENEW_RETRY_GAP_MS）。 */
export const DEFAULT_HEAVY_RENEW_RETRY_TIMES = 3;
/** 续约重试间隔。 */
export const DEFAULT_HEAVY_RENEW_RETRY_GAP_MS = 2_000;
/**
 * 持有超过这么久告警（默认 15 分钟）：说明这个重活可能卡住了。
 *
 * 依据：一个重活正常最长的就是视频渲染 10 分钟上限，15 分钟还没结束基本就是卡死。
 */
export const DEFAULT_HEAVY_HOLD_ALERT_MS = 15 * 60_000;

/**
 * 排队到上限仍拿不到令牌（服务器内存繁忙）。
 *
 * **这是可重试错误**：调用方（lifecycle）必须存检查点、带 resume 进 retry、attempt 加一；
 * 超过重试上限写 failed，文案「服务器繁忙，已保存进度，稍后自动重试」。
 */
export class HeavyBusyError extends Error {
  readonly kind: string;
  /** 排队了多久（毫秒）。 */
  readonly waitedMs: number;
  /** 当时队列里还有几个在等（观测用）。 */
  readonly queued: number;

  constructor(input: { kind: string; waitedMs: number; queued?: number }) {
    super(
      `服务器内存繁忙：重活 ${input.kind} 排队 ${Math.round(input.waitedMs / 1000)} 秒仍未拿到额度，已放弃这一步`,
    );
    this.name = 'HeavyBusyError';
    this.kind = input.kind;
    this.waitedMs = input.waitedMs;
    this.queued = input.queued ?? 0;
  }
}

/**
 * 续约失败、重新申请也没拿到 → 这一步被中止（进程组已 kill）。
 *
 * 与 HeavyBusyError 的区别：
 *   - HeavyBusyError = **还没开始干**（排队就超限）→ 任务存检查点重排；
 *   - HeavyAbortedError = **干到一半令牌被收回**→ 中止这一步，但不一定重排整个任务
 *     （agent 会看到「请稍后重试这一步」，由它自己决定下一步）。
 */
export class HeavyAbortedError extends Error {
  constructor() {
    super('服务器内存繁忙，这一步被中止，请稍后重试这一步');
    this.name = 'HeavyAbortedError';
  }
}

/**
 * 排队（或刚拿到令牌的那一刻）被 AbortSignal 取消：任务被取消 / worker 正在退出。
 *
 * 与另外两个错误的区别（上层靠它决定下一步，不能混）：
 *   - `HeavyBusyError` = **服务器忙**（排队到上限）→ 可重试：存检查点、带 resume 重排、attempt +1；
 *   - `HeavyCanceledError` = **任务被取消了**（signal abort）→ **不要重排**，直接按取消收尾；
 *   - `HeavyAbortedError` = **已经干到一半**令牌被彻底收回 → 中止这一步（kill 进程组），
 *     由 agent 决定下一步。
 *
 * 为什么必须分开：把「取消」当成「忙」会让已经取消的任务又被重排、白跑一遍；
 * 反过来把「忙」当成「取消」会让本该重试的任务被误判成取消。
 */
export class HeavyCanceledError extends Error {
  readonly kind: string;
  /** 已经排队多久（毫秒）；0 = 还没进队列就被取消。 */
  readonly waitedMs: number;

  constructor(input: { kind: string; waitedMs?: number }) {
    super(
      `重活 ${input.kind} 排队时任务被取消，不再等待令牌` +
        (input.waitedMs ? `（已排队 ${Math.round(input.waitedMs / 1000)} 秒）` : ''),
    );
    this.name = 'HeavyCanceledError';
    this.kind = input.kind;
    this.waitedMs = Math.max(0, input.waitedMs ?? 0);
  }
}

/**
 * 判断一个错误是不是「排队时任务被取消」。
 *
 * 上层（lifecycle / ops）用它把「取消」与「服务器忙」分开：取消 → 直接按取消收尾（不重排）；
 * 忙 → 存检查点后重试。用函数而不是到处写 `instanceof`：错误跨界（序列化 / 另一份模块实例）时
 * 只有 name 还靠得住，这里两者都接受。
 */
export function isHeavyCanceledError(e: unknown): e is HeavyCanceledError {
  return e instanceof HeavyCanceledError || (e instanceof Error && e.name === 'HeavyCanceledError');
}

/** 排队时重新尝试的间隔。 */
export const DEFAULT_HEAVY_POLL_MS = 250;
/**
 * 排队者存活键的有效期。
 *
 * 排队者每次轮询都会刷新它（`PX queueAliveMs`），所以正常情况下永远有效；
 * 排队者崩了（SIGKILL / OOM / finally 没跑到）就不再刷新，超过这个时长后
 * 它会被当成僵尸从队首清掉，份额恢复准入。
 *
 * 取 30 秒：比轮询间隔（250ms）宽两个数量级（偶尔一次抖动不至于误判），
 * 又短到「等 2 分钟超时」之前就能恢复（约 30 秒）。
 */
export const DEFAULT_HEAVY_QUEUE_ALIVE_MS = 30_000;

/** Redis 键名（都是 worker 内部的调度状态，与 REDIS_KEYS 的对外键分开）。 */
export const HEAVY_TOKEN_KEYS = {
  /** 租约：ZSET，member = holderId，score = 到期时间（毫秒）。 */
  leases: 'heavy:leases',
  /** 租约权重：HASH，field = holderId，value = weight。 */
  leaseWeights: 'heavy:leases:w',
  /** 排队：ZSET，member = 请求 id，score = 入队序号（单调递增 → 严格 FIFO）。 */
  queue: 'heavy:queue',
  /** 排队权重：HASH，field = 请求 id，value = weight。 */
  queueWeights: 'heavy:queue:w',
  /** 排队 kind：HASH，field = 请求 id，value = kind（只为观测 / 排查，不参与判断）。 */
  queueKinds: 'heavy:queue:k',
  /** 入队序号计数器：INCR 得 score。 */
  queueSeq: 'heavy:queue:seq',
  /** 排队者存活键（带 PX）：`heavy:alive:<id>`。 */
  alive: (id: string) => `heavy:alive:${id}`,
  /** 存活键前缀（Lua 里拼 `prefix .. id` 用）。 */
  alivePrefix: 'heavy:alive:',
  /** 某个请求拿到的权重（放 release / 心跳用）。 */
  grant: (id: string) => `heavy:grant:${id}`,
} as const;

export interface HeavyTokenOptions {
  /** 总份额。 */
  total?: number;
  /** 各 kind 权重。 */
  weights?: Record<HeavyKind, number>;
  /** 租约时长（毫秒）。 */
  leaseMs?: number;
  /** 心跳间隔（毫秒）。 */
  heartbeatMs?: number;
  /** 排队等令牌的上限（毫秒）；超过就抛 HeavyBusyError（不放行）。 */
  acquireTimeoutMs?: number;
  /** 排队总上限（毫秒）；acquireTimeoutMs 的别名（新名字，语义更清楚）。 */
  maxQueueMs?: number;
  /** 续约失败后立刻重试几次。 */
  renewRetryTimes?: number;
  /** 续约重试间隔（毫秒）。 */
  renewRetryGapMs?: number;
  /**
   * 租约彻底拿不回来时回调（续约重试 + 重新申请都失败）。
   * 调用方据此中止重活（kill 进程组），向 agent 返回「服务器内存繁忙，这一步被中止」。
   */
  onLost?: (lease: { id: string; kind: string; weight: number }) => void;
  /** 轮询间隔（毫秒）。 */
  pollMs?: number;
  /** 排队者存活键的有效期（毫秒）。 */
  queueAliveMs?: number;
  /** 请求 id 生成器（测试里可固定）。 */
  makeId?: () => string;
  /** 时钟（测试里可推进）。 */
  now?: () => number;
  /** 日志（失败 / 权重被 clamp 时 warn，绝不抛）。 */
  log?: (msg: string) => void;
}

/** 队列里的一条。 */
export interface HeavyQueueEntry {
  id: string;
  kind: string;
  weight: number;
}

/**
 * 令牌的存储层。每个操作内部都要原子（Redis 用 Lua 保证；内存实现用单线程语义保证）。
 * 调度层只看这个接口，所以单测不需要真 Redis。
 */
export interface HeavyTokenStore {
  /**
   * 尝试占用：清僵尸队首 → 回收过期租约 → 算 used → 自己读队首 → 按 evaluateAdmission 判断，
   * 成功则写租约。**队首由存储层自己读**（调用方不再传 headWeight，跨副本口径一致）。
   * 返回实际占到的权重（0 = 没占到）。
   */
  tryAcquire(input: {
    id: string;
    weight: number;
    total: number;
    nowMs: number;
    leaseMs: number;
  }): Promise<number>;
  /** 释放（幂等）。 */
  release(id: string): Promise<void>;
  /** 续租；返回 false 表示租约已不在（被回收了）。 */
  heartbeat(id: string, nowMs: number, leaseMs: number): Promise<boolean>;
  /** 当前已用权重（已过期的不算）。 */
  used(nowMs: number): Promise<number>;
  /** 入队（FIFO），同时建立存活键。 */
  enqueue(entry: HeavyQueueEntry, opts: { nowMs: number; aliveMs: number }): Promise<void>;
  /** 刷新存活键（排队者每次轮询调用；崩了就不再刷新 → 条目会被清掉）。 */
  touchQueue(id: string, aliveMs: number): Promise<void>;
  /** 队列快照（头在前）。僵尸条目会被清掉，不返回。 */
  queue(): Promise<HeavyQueueEntry[]>;
  /** 按 id 出队（同时删权重 / kind / 存活键）。 */
  dequeue(id: string): Promise<void>;
  /** 队列长度（只算活着的）。 */
  queueLength(): Promise<number>;
}

export interface HeavyTokenLease {
  readonly id: string;
  readonly kind: HeavyKind;
  readonly weight: number;
  /** 拿到令牌的时刻（毫秒）：告警用它算「已经占了多久」。 */
  readonly grantedAt: number;
  /** 主动归还（幂等，会停掉心跳）。 */
  release(): Promise<void>;
  /** 续租一次（心跳会自动调；手动调用用于测试）。返回 false = 令牌已被回收。 */
  heartbeat(): Promise<boolean>;
  /**
   * 2026-12：续约失败后的完整补救流程。
   *
   *   1. 立刻重试 renewRetryTimes 次（间隔 renewRetryGapMs）；
   *   2. 仍失败 → 用同样权重重新申请一次（不排队）；
   *   3. 仍失败 → 调 onLost（调用方中止重活 / kill 进程组）。
   *
   * 返回 true = 令牌彻底没了（调用方必须中止这一步）；false = 续约或重申请成功，可以继续。
   */
  renewOrLose(): Promise<boolean>;
}

/** 一条活着的租约（告警用）。 */
export interface HeavyHold {
  id: string;
  kind: string;
  weight: number;
  /** 已经持有多久（毫秒）。 */
  heldMs: number;
  /**
   * 这个租约属于哪个任务（「单令牌占用超 15 分钟」告警靠它定位到具体任务）。
   *
   * 空串 = 调用方没传（acquire 的 `opts.taskId` 是可选的，旧调用方不传也能跑，
   * 告警里就只有 kind 没有 task）。
   */
  taskId: string;
}

/** acquire 的可选参数。全部可选：一个都不传时行为与以前完全一致。 */
export interface HeavyAcquireOptions {
  /**
   * 续约重试 + 重新申请都失败时回调（调用方据此中止重活 / kill 进程组）。
   * 按次传，不挂在构造参数上 —— 同一进程里多个重活各管各的。
   */
  onLost?: () => void;
  /**
   * 取消信号（任务被取消 / worker 要退出时传进来）。
   *
   * 排队（含退避 sleep）期间 abort → 立刻抛 `HeavyCanceledError`，并把自己的队列条目清掉；
   * 进来时就已经 aborted → 直接抛，不入队。
   */
  signal?: AbortSignal;
  /**
   * 这个租约属于哪个任务：会写进 `holds()`（供「单令牌占用超 15 分钟」告警定位）。
   * 不传 = 空串（向后兼容）。
   */
  taskId?: string;
}

export interface HeavyTokens {
  /** 申请一份。**拿不到就排队；超过排队上限抛 HeavyBusyError**（绝不放行）。
   *
   * `onLost`：续约重试 + 重新申请都失败时回调（调用方据此中止重活 / kill 进程组）。
   * `signal`：排队可被打断，abort 时抛 `HeavyCanceledError`（不是 HeavyBusyError）。
   * `taskId`：写进 holds()，供告警定位到具体任务。
   */
  acquire(kind: HeavyKind, opts?: HeavyAcquireOptions): Promise<HeavyTokenLease>;
  used(): Promise<number>;
  queued(): Promise<number>;
  /** 当前活着的租约快照（告警用：判断有没有重活卡住）。 */
  holds(): Promise<HeavyHold[]>;
}

/**
 * 这个 kind 的权重。
 *
 * - 未知 kind / 配成 0 或负数 → 按 1：权重 0 等于「不占份额」，会让这个 kind 无限并发，
 *   与「重活要限额」的目标相反，所以最小 1。
 * - 传了 `total` 且权重大于它 → **clamp 到 total**（PR #124 审查意见 2）：
 *   否则 `used + weight > total` 永远成立，这个 kind 每次都会白等到超时。
 *   这里只做 clamp，不打印 —— 「只 warn 一次」的去重由调用方（createHeavyTokens）负责。
 */
export function weightFor(
  kind: string,
  weights: Record<string, number> = DEFAULT_HEAVY_WEIGHTS,
  total?: number,
): number {
  const raw = (weights as Record<string, number | undefined>)[kind];
  const n = Number(raw);
  const normalized = Number.isFinite(n) && n >= 1 ? Math.floor(n) : 1;
  if (total !== undefined && Number.isFinite(total) && total >= 1 && normalized > total) {
    return Math.floor(total);
  }
  return normalized;
}

/** 未 clamp 的原始权重（用于判断「这次是不是被 clamp 了」，好只 warn 一次）。 */
export function rawWeightFor(kind: string, weights: Record<string, number> = DEFAULT_HEAVY_WEIGHTS): number {
  return weightFor(kind, weights);
}

/**
 * 准入判断（**纯函数**，与 Redis Lua 里的判断同口径）。
 *
 * 返回 true = 可以拿。
 *
 * reservation + backfill 规则：
 *   - 装不下自己（used + weight > total）→ false；
 *   - 队列里没有别人（headWeight === null）→ true；
 *   - 队首就是自己（headIsSelf）→ true（只有队首能吃到预留）；
 *   - 否则只能填「为队首预留之后剩下的缝」：total - used - headWeight >= weight。
 *     这样队首需要的份额始终留着，后来的小请求最多把缝填满，饿不死大请求。
 */
export function evaluateAdmission(input: {
  total: number;
  used: number;
  weight: number;
  /** 队首的权重；null = 队列里没有（活着的）别人。 */
  headWeight: number | null;
  /** 队首是不是本请求自己（按 id 判断，比「权重相同」更准）。 */
  headIsSelf?: boolean;
}): boolean {
  const { total, used, weight, headWeight } = input;
  if (!Number.isFinite(total) || total < 1) return false;
  if (!Number.isFinite(used) || used < 0) return false;
  if (!Number.isFinite(weight) || weight < 1) return false;
  if (used + weight > total) return false;
  if (headWeight === null) return true;
  if (input.headIsSelf) return true;
  if (!Number.isFinite(headWeight) || headWeight < 1) {
    // 队首权重读不到：按 1 预留（保守），不直接放行
    return total - used - 1 >= weight;
  }
  return total - used - headWeight >= weight;
}

/** 租约是否已过期（now >= 到期时间）。 */
export function isLeaseExpired(expiresAt: number, nowMs: number): boolean {
  return !Number.isFinite(expiresAt) || expiresAt <= nowMs;
}

/** 这个 kind 是否计入重活令牌（其余 kind 不占份额）。 */
export function isHeavyKind(kind: string): kind is HeavyKind {
  return Object.prototype.hasOwnProperty.call(DEFAULT_HEAVY_WEIGHTS, kind);
}

let seq = 0;
const defaultMakeId = (): string => {
  seq += 1;
  return `${process.pid}-${Date.now()}-${seq}`;
};

const sleep = (ms: number): Promise<void> => new Promise((resolve) => {
  const timer = setTimeout(resolve, Math.max(1, ms));
  // 定时器不该拖住进程退出
  timer.unref?.();
});

/**
 * 一次 acquire 的取消监听（review 阻塞项 7）。
 *
 * 用法：`watchAbort(signal, makeError)` → 用 `sleepUnlessCanceled(ms, watcher)` 等退避，
 * 结束时**必须** `watcher.dispose()`：不移除 listener 每来一次 acquire 就在调用方的 signal
 * 上挂一个，长时间跑会泄漏（signal 通常活到整个任务结束）。
 */
interface AbortWatcher {
  /** abort 时以 makeError() 的结果 reject；dispose 之后不会再 reject。 */
  readonly promise: Promise<never>;
  dispose(): void;
}

function watchAbort(signal: AbortSignal | undefined, makeError: () => Error): AbortWatcher | null {
  if (!signal) return null;
  if (signal.aborted) {
    // 已经 abort 过了：addEventListener 不会补发，只能直接造一个 rejected promise
    const rejected: Promise<never> = Promise.reject(makeError());
    rejected.catch(() => {}); // 万一调用方还没 race 它，不要变成 unhandled rejection
    return { promise: rejected, dispose() {} };
  }
  let disposed = false;
  let onAbort: (() => void) | null = null;
  const promise = new Promise<never>((_, reject) => {
    onAbort = () => {
      if (disposed) return;
      reject(makeError());
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
  // abort 可能发生在「没人在 race」的窗口（比如正卡在 store 调用里）：别让它变成 unhandled rejection
  promise.catch(() => {});
  return {
    promise,
    dispose() {
      disposed = true;
      if (onAbort) signal.removeEventListener('abort', onAbort);
      onAbort = null;
    },
  };
}

/** sleep，但 abort 时立刻以取消错误 reject（不再干等一个轮询周期）。 */
function sleepUnlessCanceled(ms: number, watcher: AbortWatcher | null): Promise<void> {
  const timer = sleep(ms);
  return watcher ? Promise.race([timer, watcher.promise]) : timer;
}

/**
 * 建一个令牌调度器。
 *
 * acquire 的语义：会排队；排队到上限抛 `HeavyBusyError`（**绝不降级放行**）；
 * 传了 `signal` 时排队可被打断，abort 抛 `HeavyCanceledError`。
 */
export function createHeavyTokens(store: HeavyTokenStore, options: HeavyTokenOptions = {}): HeavyTokens {
  const total = options.total ?? DEFAULT_HEAVY_TOKENS_TOTAL;
  const weights = options.weights ?? (DEFAULT_HEAVY_WEIGHTS as Record<HeavyKind, number>);
  const leaseMs = options.leaseMs ?? DEFAULT_HEAVY_LEASE_MS;
  const heartbeatMs = options.heartbeatMs ?? DEFAULT_HEAVY_HEARTBEAT_MS;
  const acquireTimeoutMs = options.maxQueueMs ?? options.acquireTimeoutMs ?? DEFAULT_HEAVY_MAX_QUEUE_MS;
  const pollMs = options.pollMs ?? DEFAULT_HEAVY_POLL_MS;
  const queueAliveMs = options.queueAliveMs ?? DEFAULT_HEAVY_QUEUE_ALIVE_MS;
  const renewRetryTimes = options.renewRetryTimes ?? DEFAULT_HEAVY_RENEW_RETRY_TIMES;
  const renewRetryGapMs = options.renewRetryGapMs ?? DEFAULT_HEAVY_RENEW_RETRY_GAP_MS;
  const onLost = options.onLost;
  const makeId = options.makeId ?? defaultMakeId;
  const now = options.now ?? (() => Date.now());
  const log = options.log ?? (() => {});

  /** 本进程里活着的租约（告警用：判断有没有重活卡住）。taskId 供告警定位到具体任务。 */
  const holds = new Map<string, { kind: string; weight: number; grantedAt: number; taskId: string }>();

  /** 权重被 clamp 过的 kind（只 warn 一次，避免每个请求刷一行）。 */
  const clampWarned = new Set<string>();

  /** 本 kind 实际使用的权重：越界时 clamp 到 total，并在第一次发生时 warn。 */
  const weightOf = (kind: HeavyKind): number => {
    const raw = rawWeightFor(kind, weights);
    const effective = weightFor(kind, weights, total);
    if (effective !== raw && !clampWarned.has(kind)) {
      clampWarned.add(kind);
      log(
        `重活权重 ${raw} 超过总份额 ${total}（${kind}），已按 ${total} 使用；` +
          `请调整 HEAVY_TOKENS_TOTAL 或 ${kind} 的权重，否则这个重活会独占全部份额`,
      );
    }
    return effective;
  };

  /** 造租约对象：自动心跳 + 幂等 release + 续约失败的补救流程。 */
  function makeLease(
    id: string,
    kind: HeavyKind,
    weight: number,
    leaseOnLost?: () => void,
    taskId = '',
  ): HeavyTokenLease {
    let released = false;
    let timer: NodeJS.Timeout | null = null;
    /** 当前租约 id（重新申请成功后会换新的）。 */
    let currentId = id;
    const grantedAt = now();
    holds.set(currentId, { kind, weight, grantedAt, taskId });

    const dropHold = (): void => {
      holds.delete(currentId);
    };

    const heartbeat = async (): Promise<boolean> => {
      if (released) return false;
      try {
        return await store.heartbeat(currentId, now(), leaseMs);
      } catch (e) {
        log(`续租失败（${kind}）：${(e as Error).message}`);
        return false;
      }
    };

    /**
     * 2026-12：续约失败后的补救（详情见 HeavyTokenLease.renewOrLose）。
     *
     * 为什么不能「续不上就不管」：租约 60 秒后被回收，但沙箱里的重活还在跑，
     * 内存没释放，同一份额度会被别人再用一次 —— 账和实物必须对得上。
     */
    const renewOrLose = async (): Promise<boolean> => {
      if (released) return false;
      // 1. 常规续期一次（正常情况走这里）。
      if (await heartbeat()) return false;

      // 2. 立刻重试（等两轮心跳周期太慢，租约就到期了）。
      for (let attempt = 1; attempt <= renewRetryTimes; attempt += 1) {
        await sleep(renewRetryGapMs);
        if (released) return false;
        if (await heartbeat()) return false;
      }

      // 3. 重试仍失败 → 用同样权重重新申请一次（不排队）。
      try {
        const granted = await store.tryAcquire({
          id: currentId, weight, total, nowMs: now(), leaseMs,
        });
        if (granted >= 1) {
          // **release 与续约的竞态**（review 小问题 2）：这一串 await 里，调用方可能已经
          // release 了（正常收工 / 任务被取消），release() 也已经删掉了旧租约。此时 tryAcquire
          // 又按同一个 id 写回一份新租约 —— 那是白拿的：没人会用它，却要占满 leaseMs 的份额。
          // 所以再查一次「是否已释放」：已释放就把刚拿到的租约立刻还回去，并且**不触发 onLost**
          // （onLost 的语义是「干到一半令牌被收回、要中止这一步」，而这里是我们自己不要了，
          // 调 onLost 会去 kill 一个已经结束的重活）。
          if (released) {
            log(`续约期间已被释放（${kind}），把刚重新申请到的租约还回去，不中止这一步`);
            try {
              await store.release(currentId);
            } catch {
              // 释放失败也没关系：租约到期会自动回收
            }
            return false;
          }
          log(`续约失败后用同权重重新申请成功（${kind}），继续执行`);
          return false;
        }
      } catch (e) {
        log(`重新申请令牌失败（${kind}）：${(e as Error).message}`);
      }

      // 4. 彻底拿不回来 → 告诉调用方中止这一步（kill 进程组）。
      log(`令牌彻底丢失（${kind}），中止这次重活`);
      dropHold();
      try {
        await store.release(currentId);
      } catch {
        // 租约到期会自动回收
      }
      try {
        onLost?.({ id: currentId, kind, weight });
        leaseOnLost?.();
      } catch (e) {
        log(`onLost 回调抛错（不影响中止）：${(e as Error).message}`);
      }
      return true;
    };

    const schedule = (): void => {
      if (released) return;
      const t = setTimeout(() => {
        void renewOrLose().then((lost) => {
          // 令牌没了就不再续：这次重活已经在被中止
          if (!lost) schedule();
        });
      }, heartbeatMs);
      t.unref?.();
      timer = t;
    };
    schedule();

    return {
      get id() {
        return currentId;
      },
      kind,
      weight,
      grantedAt,
      async release() {
        if (released) return;
        released = true;
        if (timer) clearTimeout(timer);
        timer = null;
        dropHold();
        try {
          await store.release(currentId);
        } catch (e) {
          // 释放失败也没关系：租约到期会自动回收（这正是租约的意义）
          log(`释放令牌失败（${kind}）：${(e as Error).message}`);
        }
      },
      heartbeat,
      renewOrLose,
    };
  }

  const acquire = async (kind: HeavyKind, acquireOpts?: HeavyAcquireOptions): Promise<HeavyTokenLease> => {
    const leaseOnLost = acquireOpts?.onLost;
    const signal = acquireOpts?.signal;
    const taskId = acquireOpts?.taskId ?? '';
    const id = makeId();
    const weight = weightOf(kind);
    const waitStartedAt = now();
    const deadline = waitStartedAt + acquireTimeoutMs;
    // 双保险：既看时钟也数轮询次数。
    // 只依赖 now() 的话，时钟不走（测试注入固定时钟 / 系统时间被冻结）就会死循环；
    // 只数次数的话，真实场景里 pollMs 抖动会让等待时长不准。两个都设上限。
    const maxPolls = Math.max(1, Math.ceil(acquireTimeoutMs / Math.max(1, pollMs)) + 1);
    let polls = 0;
    let queued = false;
    let lastQueued = 0;

    /**
     * 排队到上限仍没拿到：**抛错不放行**（2026-12）。
     * 以前的实现是 return null，调用方照旧执行 —— 那是闸门的后门，已删除。
     */
    const busy = (): HeavyBusyError => new HeavyBusyError({
      kind,
      waitedMs: Math.max(0, now() - waitStartedAt),
      queued: lastQueued,
    });

    /**
     * 被 AbortSignal 取消（review 阻塞项 7）。与 busy() 严格分开：
     * 上层看到 `HeavyCanceledError` 就按「任务被取消」收尾，不能当服务器忙去重排
     * （否则已经取消的任务会被重排、再白跑一遍）。
     */
    const canceled = (): HeavyCanceledError => new HeavyCanceledError({
      kind,
      waitedMs: Math.max(0, now() - waitStartedAt),
    });

    // 进来就已经被取消：立刻抛，**不入队**（先占一个队列位再清理，等于白挡别人一跳）。
    if (signal?.aborted) throw canceled();

    // 快速路径：还装得下就直接拿（多数情况走这里，不入队）
    try {
      const granted = await store.tryAcquire({ id, weight, total, nowMs: now(), leaseMs });
      if (granted >= 1) {
        // 拿到的这一刻被取消：把刚拿到的租约还回去，别让一份没人用的租约占住份额。
        if (signal?.aborted) {
          await store.release(id).catch(() => {});
          throw canceled();
        }
        return makeLease(id, kind, weight, leaseOnLost, taskId);
      }
    } catch (e) {
      // 取消是结论，不能被下面的兜底换成 HeavyBusyError
      if (e instanceof HeavyCanceledError) throw e;
      // 2026-12：存储判断失败也不能「当拿不到、放行」——那是同一个后门。
      // 拿不准就不放行：让任务存检查点重试（宁可晚一点，不能超卖内存）。
      log(`申请令牌失败（${kind}）：${(e as Error).message}；按「暂时拿不到」处理，继续排队`);
    }

    // 慢路径：入队等。入队带权重，后来者会为队首预留份额。
    if (signal?.aborted) throw canceled();
    try {
      await store.enqueue({ id, kind, weight }, { nowMs: now(), aliveMs: queueAliveMs });
      queued = true;
      lastQueued = await store.queueLength().catch(() => 0);
    } catch (e) {
      log(`入队失败（${kind}），不放行：${(e as Error).message}`);
      throw busy();
    }

    // 取消监听只覆盖「排队 + 退避 sleep」这一段（入队成功之后才有条目要能被打断）。
    // 监听在 finally 里 dispose，避免在调用方的 signal 上堆 listener。
    const watcher = watchAbort(signal, canceled);
    try {
      while (now() < deadline && polls < maxPolls) {
        polls += 1;
        // 退避 sleep 必须能被 abort 立刻唤醒：否则任务取消 / worker 退出要卡满排队上限（默认 10 分钟）。
        await sleepUnlessCanceled(pollMs, watcher);
        // 每次轮询都刷新存活键：崩溃后不再刷新 → 会在 queueAliveMs 之后被清出队首。
        // 刷新失败不致命（最坏是被当成僵尸清掉，之后重新入队）。
        await store.touchQueue(id, queueAliveMs).catch(() => {});
        const granted = await store.tryAcquire({ id, weight, total, nowMs: now(), leaseMs });
        if (granted >= 1) {
          await store.dequeue(id).catch(() => {});
          queued = false;
          if (signal?.aborted) {
            // 同上：拿到的瞬间被取消 → 还回去，别占着份额
            await store.release(id).catch(() => {});
            throw canceled();
          }
          return makeLease(id, kind, weight, leaseOnLost, taskId);
        }
      }
      log(`等令牌超限（${kind}，${acquireTimeoutMs}ms / ${polls} 次轮询），不放行，交给上层重试`);
      throw busy();
    } catch (e) {
      // 忙 / 取消都是「有意义的结论」，原样抛给上层（别被兜底折成 HeavyBusyError）
      if (e instanceof HeavyBusyError || e instanceof HeavyCanceledError) throw e;
      log(`等待令牌时出错（${kind}），不放行：${(e as Error).message}`);
      throw busy();
    } finally {
      watcher?.dispose();
      // 取消 / 超时 / 出错都主动把自己那条删掉：僵尸清理靠存活键（默认 30 秒），
      // 主动 dequeue 更及时 —— 否则自己那条还会当队首替别人预留份额。
      if (queued) await store.dequeue(id).catch(() => {});
    }
  };

  return {
    acquire,
    async used() {
      try {
        return await store.used(now());
      } catch (e) {
        log(`读已用份额失败：${(e as Error).message}`);
        return 0;
      }
    },
    async queued() {
      try {
        return await store.queueLength();
      } catch {
        return 0;
      }
    },
    async holds() {
      const t = now();
      return [...holds.entries()].map(([id, h]) => ({
        id,
        kind: h.kind,
        weight: h.weight,
        heldMs: Math.max(0, t - h.grantedAt),
        taskId: h.taskId,
      }));
    },
  };
}

// ---------- 存储实现 1：内存（单测用；语义与 Redis 适配器一致） ----------

export interface MemoryHeavyStore extends HeavyTokenStore {
  /** 把所有租约直接置为过期（测试里模拟「worker 崩了不 release」）。 */
  expireAll(nowMs: number): Promise<void>;
  /** 把所有排队者的存活键直接置为过期（测试里模拟「排队者崩了不刷新」）。 */
  expireQueueAlive(nowMs: number): Promise<void>;
}

/**
 * 内存实现。
 *
 * 每个操作都先清过期项，顺序与 Lua 一致：
 *   1. tryAcquire：清僵尸队首（存活键过期）→ 清过期租约 → 算 used → 读队首 → 判断 → 写租约
 *   2. queue / queueLength：清僵尸队首（否则观测到的长度会把死条目算进去）
 */
export function createMemoryHeavyStore(opts: { now?: () => number } = {}): MemoryHeavyStore {
  const clock = opts.now ?? (() => Date.now());
  const leases = new Map<string, { expiresAt: number; weight: number }>();
  /** 排队条目：id → {entry, seq, aliveUntil}。seq 单调递增 = FIFO 顺序。 */
  const queue = new Map<string, { entry: HeavyQueueEntry; seq: number; aliveUntil: number }>();
  let nextSeq = 0;

  const pruneLeases = (nowMs: number): void => {
    for (const [id, lease] of leases) {
      if (isLeaseExpired(lease.expiresAt, nowMs)) leases.delete(id);
    }
  };
  const usedNow = (nowMs: number): number => {
    pruneLeases(nowMs);
    let sum = 0;
    for (const lease of leases.values()) sum += lease.weight;
    return sum;
  };
  /** 清掉存活键过期的排队条目（与 Lua 里「清僵尸队首」等价：死掉的一律不参与）。 */
  const pruneQueue = (nowMs: number): void => {
    for (const [id, item] of queue) {
      if (isLeaseExpired(item.aliveUntil, nowMs)) queue.delete(id);
    }
  };
  /** 按 seq 排序后的队列（头 = 最小 seq）。 */
  const ordered = (): Array<{ id: string; entry: HeavyQueueEntry }> => {
    return [...queue.entries()]
      .sort((a, b) => a[1].seq - b[1].seq)
      .map(([id, item]) => ({ id, entry: item.entry }));
  };

  return {
    async tryAcquire(input) {
      pruneQueue(input.nowMs);
      const used = usedNow(input.nowMs);
      const head = ordered()[0] ?? null;
      if (
        !evaluateAdmission({
          total: input.total,
          used,
          weight: input.weight,
          headWeight: head ? head.entry.weight : null,
          headIsSelf: head?.id === input.id,
        })
      ) {
        return 0;
      }
      leases.set(input.id, { expiresAt: input.nowMs + input.leaseMs, weight: input.weight });
      return input.weight;
    },
    async release(id) {
      leases.delete(id);
    },
    async heartbeat(id, nowMs, leaseMs) {
      const lease = leases.get(id);
      if (!lease || isLeaseExpired(lease.expiresAt, nowMs)) {
        leases.delete(id);
        return false;
      }
      lease.expiresAt = nowMs + leaseMs;
      return true;
    },
    async used(nowMs) {
      return usedNow(nowMs);
    },
    async enqueue(entry, o) {
      nextSeq += 1;
      queue.set(entry.id, { entry: { ...entry }, seq: nextSeq, aliveUntil: o.nowMs + o.aliveMs });
    },
    async touchQueue(id, aliveMs) {
      const item = queue.get(id);
      if (item) item.aliveUntil = clock() + aliveMs;
    },
    async queue() {
      pruneQueue(clock());
      return ordered().map((q) => ({ ...q.entry }));
    },
    async dequeue(id) {
      queue.delete(id);
    },
    async queueLength() {
      pruneQueue(clock());
      return queue.size;
    },
    async expireAll(nowMs) {
      for (const lease of leases.values()) lease.expiresAt = nowMs;
      pruneLeases(nowMs);
    },
    async expireQueueAlive(nowMs) {
      for (const item of queue.values()) item.aliveUntil = nowMs;
      pruneQueue(nowMs);
    },
  };
}

// ---------- 存储实现 2：Redis（Lua，跨副本原子） ----------

/**
 * Lua：清僵尸队首 → 回收过期租约 → 算 used → **自己读队首** → 按 evaluateAdmission 判断 → 写租约。
 *
 * 必须原子：多副本同时申请时「读 used 再写」会互相覆盖，总权重被突破；
 * 队首也必须在这里读，否则「读到队首之后队首变了」会让预留失效（PR #124 审查意见 3）。
 *
 * KEYS[1] = leases(ZSET)  KEYS[2] = leaseWeights(HASH)  KEYS[3] = grant:<id>
 * KEYS[4] = queue(ZSET)   KEYS[5] = queueWeights(HASH)
 * ARGV[1] = nowMs  ARGV[2] = id  ARGV[3] = weight  ARGV[4] = leaseMs
 * ARGV[5] = total  ARGV[6] = 存活键前缀（`heavy:alive:`）
 *
 * 返回实际占到的权重（0 = 没占到）。
 *
 * 注：存活键名前缀放在 ARGV 里、在 Lua 内拼 —— 需要单实例 Redis（本项目就是，CONTRACTS §4）。
 * 走 Cluster 时要把 key 放进 KEYS（hash tag），那是换实现时的事，这里记一笔。
 */
export const ACQUIRE_LUA = `
local leases, weights, grant = KEYS[1], KEYS[2], KEYS[3]
local queue, queueWeights = KEYS[4], KEYS[5]
local nowMs = ARGV[1]
local id = ARGV[2]
local weight = tonumber(ARGV[3])
local leaseMs = tonumber(ARGV[4])
local total = tonumber(ARGV[5])
local alivePrefix = ARGV[6]

-- 1) 清僵尸队首：存活键（PX）已经不在了 = 排队者崩了 / 放弃了。
--    每次最多清 100 个，避免病态积压时脚本跑太久。
local pruned = 0
while pruned < 100 do
  local head = redis.call('ZRANGE', queue, 0, 0)
  if #head == 0 then break end
  local hid = head[1]
  if redis.call('EXISTS', alivePrefix .. hid) == 1 then break end
  redis.call('ZREM', queue, hid)
  redis.call('HDEL', queueWeights, hid)
  pruned = pruned + 1
end

-- 2) 回收过期租约并算已用
redis.call('ZREMRANGEBYSCORE', leases, '-inf', nowMs)
local used = 0
for _, member in ipairs(redis.call('ZRANGE', leases, 0, -1)) do
  local w = redis.call('HGET', weights, member)
  if w then used = used + tonumber(w) end
end

-- 3) 队首（读不到权重时按 1 预留，保守）
local headId = nil
local headWeight = nil
local headNow = redis.call('ZRANGE', queue, 0, 0)
if #headNow > 0 then
  headId = headNow[1]
  local hw = redis.call('HGET', queueWeights, headId)
  headWeight = tonumber(hw)
  if not headWeight then headWeight = 1 end
end

-- 4) 准入（与 evaluateAdmission 同口径）
local ok = false
if used + weight <= total then
  if headWeight == nil then
    ok = true
  elseif headId == id then
    ok = true
  elseif total - used - headWeight >= weight then
    ok = true
  end
end
if not ok then return 0 end

redis.call('ZADD', leases, nowMs + leaseMs, id)
redis.call('HSET', weights, id, weight)
redis.call('SET', grant, weight, 'PX', leaseMs)
return weight
`;

/** 入队：INCR 取序号（严格 FIFO）→ ZADD + HSET 权重 / kind → 建存活键（PX）。 */
export const ENQUEUE_LUA = `
local queue, queueWeights, queueKinds, seqKey = KEYS[1], KEYS[2], KEYS[3], KEYS[4]
local aliveKey = KEYS[5]
local id = ARGV[1]
local weight = ARGV[2]
local kind = ARGV[3]
local aliveMs = ARGV[4]

local seq = redis.call('INCR', seqKey)
redis.call('ZADD', queue, seq, id)
redis.call('HSET', queueWeights, id, weight)
redis.call('HSET', queueKinds, id, kind)
redis.call('SET', aliveKey, '1', 'PX', aliveMs)
return seq
`;

/** 出队：ZREM + HDEL（权重 / kind）+ DEL 存活键。 */
export const DEQUEUE_LUA = `
local queue, queueWeights, queueKinds = KEYS[1], KEYS[2], KEYS[3]
local aliveKey = KEYS[4]
local id = ARGV[1]
redis.call('ZREM', queue, id)
redis.call('HDEL', queueWeights, id)
redis.call('HDEL', queueKinds, id)
redis.call('DEL', aliveKey)
return 1
`;

/** 队列快照：先清僵尸队首，再按 seq 升序返回 [id, weight, kind...]。 */
export const QUEUE_SNAPSHOT_LUA = `
local queue, queueWeights, queueKinds = KEYS[1], KEYS[2], KEYS[3]
local alivePrefix = ARGV[1]
local out = {}

local pruned = 0
while pruned < 100 do
  local head = redis.call('ZRANGE', queue, 0, 0)
  if #head == 0 then break end
  local hid = head[1]
  if redis.call('EXISTS', alivePrefix .. hid) == 1 then break end
  redis.call('ZREM', queue, hid)
  redis.call('HDEL', queueWeights, hid)
  redis.call('HDEL', queueKinds, hid)
  pruned = pruned + 1
end

for _, id in ipairs(redis.call('ZRANGE', queue, 0, -1)) do
  local w = redis.call('HGET', queueWeights, id)
  local k = redis.call('HGET', queueKinds, id)
  out[#out + 1] = id
  out[#out + 1] = w or '1'
  out[#out + 1] = k or ''
end
return out
`;

/** 队列长度：先清僵尸队首，再 ZCARD。 */
export const QUEUE_LENGTH_LUA = `
local queue, queueWeights, queueKinds = KEYS[1], KEYS[2], KEYS[3]
local alivePrefix = ARGV[1]

local pruned = 0
while pruned < 100 do
  local head = redis.call('ZRANGE', queue, 0, 0)
  if #head == 0 then break end
  local hid = head[1]
  if redis.call('EXISTS', alivePrefix .. hid) == 1 then break end
  redis.call('ZREM', queue, hid)
  redis.call('HDEL', queueWeights, hid)
  redis.call('HDEL', queueKinds, hid)
  pruned = pruned + 1
end
return redis.call('ZCARD', queue)
`;

/** 释放：幂等。租约已被回收时什么都不做（不能误删别人的）。 */
export const RELEASE_LUA = `
local leases, weights, grant = KEYS[1], KEYS[2], KEYS[3]
local id = ARGV[1]
redis.call('ZREM', leases, id)
redis.call('HDEL', weights, id)
redis.call('DEL', grant)
return 1
`;

/** 心跳：租约还在就续，否则返回 0（调用方据此知道令牌已丢）。 */
export const HEARTBEAT_LUA = `
local leases, grant = KEYS[1], KEYS[2]
local nowMs = tonumber(ARGV[1])
local id = ARGV[2]
local leaseMs = tonumber(ARGV[3])
local score = redis.call('ZSCORE', leases, id)
if not score then return 0 end
if tonumber(score) <= nowMs then
  redis.call('ZREM', leases, id)
  return 0
end
redis.call('ZADD', leases, nowMs + leaseMs, id)
redis.call('SET', grant, 1, 'PX', leaseMs)
return 1
`;

/** 已用权重（先回收过期）。 */
export const USED_LUA = `
local leases, weights = KEYS[1], KEYS[2]
redis.call('ZREMRANGEBYSCORE', leases, '-inf', ARGV[1])
local used = 0
for _, member in ipairs(redis.call('ZRANGE', leases, 0, -1)) do
  local w = redis.call('HGET', weights, member)
  if w then used = used + tonumber(w) end
end
return used
`;

/** ioredis 里本适配器用到的方法（Pick 便于单测 / 替换）。 */
export interface HeavyRedis {
  eval(script: string, numKeys: number, ...args: Array<string | number>): Promise<unknown>;
  set(key: string, value: string, mode: 'PX', ms: number): Promise<unknown>;
}

/**
 * Redis 适配器（生产用）。
 *
 * `eval` 走 ioredis 的脚本缓存（同一段脚本只传一次），失败抛出由调度层吞成「拿不到」。
 */
export function createRedisHeavyStore(redis: HeavyRedis): HeavyTokenStore {
  return {
    async tryAcquire(input) {
      const granted = await redis.eval(
        ACQUIRE_LUA,
        5,
        HEAVY_TOKEN_KEYS.leases,
        HEAVY_TOKEN_KEYS.leaseWeights,
        HEAVY_TOKEN_KEYS.grant(input.id),
        HEAVY_TOKEN_KEYS.queue,
        HEAVY_TOKEN_KEYS.queueWeights,
        String(input.nowMs),
        input.id,
        String(input.weight),
        String(input.leaseMs),
        String(input.total),
        HEAVY_TOKEN_KEYS.alivePrefix,
      );
      const weight = Number(granted);
      return Number.isFinite(weight) && weight >= 1 ? weight : 0;
    },
    async release(id) {
      await redis.eval(RELEASE_LUA, 3, HEAVY_TOKEN_KEYS.leases, HEAVY_TOKEN_KEYS.leaseWeights, HEAVY_TOKEN_KEYS.grant(id), id);
    },
    async heartbeat(id, nowMs, leaseMs) {
      const ok = await redis.eval(
        HEARTBEAT_LUA,
        2,
        HEAVY_TOKEN_KEYS.leases,
        HEAVY_TOKEN_KEYS.grant(id),
        String(nowMs),
        id,
        String(leaseMs),
      );
      return Number(ok) === 1;
    },
    async used(nowMs) {
      const n = await redis.eval(USED_LUA, 2, HEAVY_TOKEN_KEYS.leases, HEAVY_TOKEN_KEYS.leaseWeights, String(nowMs));
      const value = Number(n);
      return Number.isFinite(value) && value >= 0 ? value : 0;
    },
    async enqueue(entry, o) {
      await redis.eval(
        ENQUEUE_LUA,
        5,
        HEAVY_TOKEN_KEYS.queue,
        HEAVY_TOKEN_KEYS.queueWeights,
        HEAVY_TOKEN_KEYS.queueKinds,
        HEAVY_TOKEN_KEYS.queueSeq,
        HEAVY_TOKEN_KEYS.alive(entry.id),
        entry.id,
        String(entry.weight),
        entry.kind,
        String(o.aliveMs),
      );
    },
    async touchQueue(id, aliveMs) {
      // 普通的 SET ... PX：不需要原子脚本，每次轮询一次
      await redis.set(HEAVY_TOKEN_KEYS.alive(id), '1', 'PX', Math.max(1, Math.floor(aliveMs)));
    },
    async queue() {
      const raw = (await redis.eval(
        QUEUE_SNAPSHOT_LUA,
        3,
        HEAVY_TOKEN_KEYS.queue,
        HEAVY_TOKEN_KEYS.queueWeights,
        HEAVY_TOKEN_KEYS.queueKinds,
        HEAVY_TOKEN_KEYS.alivePrefix,
      )) as unknown[];
      const out: HeavyQueueEntry[] = [];
      for (let i = 0; i + 2 < raw.length; i += 3) {
        const weight = Number(raw[i + 1]);
        out.push({
          id: String(raw[i]),
          kind: String(raw[i + 2] ?? ''),
          weight: Number.isFinite(weight) && weight >= 1 ? Math.floor(weight) : 1,
        });
      }
      return out;
    },
    async dequeue(id) {
      await redis.eval(
        DEQUEUE_LUA,
        4,
        HEAVY_TOKEN_KEYS.queue,
        HEAVY_TOKEN_KEYS.queueWeights,
        HEAVY_TOKEN_KEYS.queueKinds,
        HEAVY_TOKEN_KEYS.alive(id),
        id,
      );
    },
    async queueLength() {
      const n = await redis.eval(
        QUEUE_LENGTH_LUA,
        3,
        HEAVY_TOKEN_KEYS.queue,
        HEAVY_TOKEN_KEYS.queueWeights,
        HEAVY_TOKEN_KEYS.queueKinds,
        HEAVY_TOKEN_KEYS.alivePrefix,
      );
      const value = Number(n);
      return Number.isFinite(value) && value >= 0 ? value : 0;
    },
  };
}
