// 沙箱容量等待（issue #109）：配额满时任务**原地等**，不丢排队位置。
//
// 原来的行为（lifecycle.ts 的容量分支）：
//   SandboxCapacityError → requeueTask + publishRetry + ack
//   → 消息进 fcloud.retry，30 秒 TTL 后回到 fcloud.tasks 的**队尾**
//   → 比它晚提交的任务反而先执行，用户还会看到「沙箱容量不足，稍后重试」。
//
// 现在的行为：
//   1. 消息**不 ack**，留在 worker 手里（broker 不会再发给别人）；
//   2. 任务状态放回 queued（started_at 清空）——/api/tasks/:id/queue 与前端
//      的「排队中 · 前面还有 N 个任务」都靠 status='queued'，这样等待期间位置可见；
//   3. 在 worker 内按退避（5s → 10s → 20s → 30s 封顶）重试创建沙箱；
//   4. 超过上限（默认 30 分钟）才退回原来的重试队列流程。
//
// 为什么需要 FIFO 闸门（CapacityGate）：
//   如果每个任务各自退避重试，谁先醒谁抢到空出来的槽位 —— 顺序又乱了。
//   所以同一泳道（= 同一个 RabbitMQ 队列）里**只有队首能尝试建沙箱**，
//   队首失败就继续占着位置退避，后面的任务等它成功或放弃。
//   泳道按 queueForType 分：与 /api/tasks/:id/queue 统计的位置口径一致，
//   用户在界面上看到「前面还有 2 个」，实际执行顺序就是那个顺序。
//
// 多副本说明：闸门是进程内的。当前 k8s/22-worker.yaml 的 replicas=1；
// 将来扩到多副本时，跨 Pod 的先来后到需要额外的分布式协调（不在本 issue 范围）。
import { SandboxCapacityError } from '@fcloud/shared';

/** 第一次重试前的等待（issue #109 给的例子是 5s）。 */
export const CAPACITY_RETRY_BASE_MS = 5_000;
/** 退避上限（issue #109 给的例子是 30s）。 */
export const CAPACITY_RETRY_MAX_MS = 30_000;
/** 最长等多久还没有容量就退回原来的重试队列流程（issue #109 给的例子是 30 分钟）。 */
export const CAPACITY_MAX_WAIT_MS = 30 * 60_000;

/** 给用户看的那句话（issue #109 第 1 条）。 */
export const CAPACITY_WAITING_TEXT = '前面的任务还在占用资源，排队中';

/** 3.5.1：重活（构建 / 验收 / 渲染）令牌排队超过 2 秒时给用户的提示。 */
export const HEAVY_WAITING_TEXT = '等待重活名额…（同时构建、验收、渲染的任务较多）';

/** 排水默认压住的优先级泳道（issue #141）：只有视频渲染需要独占整个配额。 */
export const DRENCH_PRIORITIZED_LANE = 'fcloud.render';

/** 排水最长持续多久（issue #141）：超时后 build / office 恢复，避免反被饿死。 */
export const DRAIN_MAX_MS = 10 * 60_000;

/** 排水期间给用户看的那句话（视频任务在等时会看到）。 */
export const DRAIN_WAITING_TEXT = '正在为视频渲染腾出资源，排队中';

export function isCapacityError(error: unknown): boolean {
  return error instanceof SandboxCapacityError || (error as { name?: string } | null)?.name === 'SandboxCapacityError';
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

/**
 * 第 attempt 次重试前的等待：5s → 10s → 20s → 30s → 30s …
 * 带 ±20% 抖动：多副本（或将来多个 worker）不会在同一毫秒一起打 API server。
 */
export function capacityRetryDelay(
  attempt: number,
  random: () => number = Math.random,
  baseMs: number = CAPACITY_RETRY_BASE_MS,
  maxMs: number = CAPACITY_RETRY_MAX_MS,
): number {
  const base = Math.min(maxMs, baseMs * 2 ** Math.max(0, attempt));
  const jittered = base * (0.8 + 0.4 * random());
  return Math.min(maxMs, Math.round(jittered));
}

interface Waiter {
  id: string;
  notify?: () => void;
}

/**
 * 同一泳道内的 FIFO 闸门 + 跨泳道的「排水」（issue #141）。
 *
 * 为什么不是普通互斥锁：容量够的时候任务要能**并行**建沙箱（prefetch=3 就是三个一起起）。
 * 所以第一次尝试不走闸门（见 createWithCapacityWait），只有已经确认「容量不够」的任务
 * 才进闸门排队 —— 它们本来就得等，串行尝试不影响吞吐，却能保证先来先做。
 *
 * **排水（drain）解决的是另一个问题**：`render` profile 要 1536Mi，正好等于配额总额，
 * 所以它必须独占整个配额才能建出来。而 build / office 的 prefetch=3 意味着它们总有任务在手，
 * 每次有沙箱销毁腾出空位，它们会和 render 公平竞争 —— render 大概率抢不到
 * （实测：视频排队 31 分钟才开始）。
 *
 * 所以：**某个 prioritized 泳道有人在等容量时，其它泳道暂停尝试建沙箱**，把空位留出来。
 * 排水最多持续 `drainMaxMs`（默认 10 分钟），超时后恢复正常 —— 否则 video 源源不断时
 * 会把 build 饿死（把「饿死 video」变成「饿死 build」）。
 */
export class CapacityGate {
  private readonly lanes = new Map<string, Waiter[]>();
  /**
   * 当前生效的排水：哪个泳道在用、什么时候开始、谁在等。
   * 同一时刻只允许一个排水（video 任务本来就是串行的：render 队列 prefetch=1）。
   */
  private drain: { lane: string; startedAt: number; maxMs: number } | null = null;
  /** 排水结束的通知（超时或 render 拿到容量时叫醒所有在等的 build/office）。 */
  private drainWaiters = new Set<() => void>();
  /** 已结束、但还没被排水者上报的排水事件（见 takeDrainEnd）。 */
  private pendingDrainEnds: Array<{ lane: string; sinceMs: number; reason: 'acquired' | 'timeout' | 'abandoned' }> = [];

  /**
   * @param opts.prioritizedLanes 享受排水的泳道（默认 `['fcloud.render']`）。
   *   只有它有人在等容量时，其它泳道才会被压住。
   * @param opts.drainMaxMs 排水最长多久（默认 10 分钟）。超时后 build/office 恢复，
   *   render 自己继续等 —— 防止「饿死 video」变成「饿死 build」。
   * @param opts.now 注入时钟（测试用）。
   */
  constructor(
    private readonly opts: { prioritizedLanes?: string[]; drainMaxMs?: number; now?: () => number } = {},
  ) {}

  private get prioritizedLanes(): string[] {
    return this.opts.prioritizedLanes ?? [DRENCH_PRIORITIZED_LANE];
  }
  private get drainMaxMs(): number {
    return this.opts.drainMaxMs ?? DRAIN_MAX_MS;
  }
  private now(): number {
    return (this.opts.now ?? Date.now)();
  }

  /**
   * 排到队尾。按任务 id 排序（ULID：时间在前，字典序 = 提交顺序）。
   * 正常情况 broker 按队列顺序投递，push 就是有序的；这里按 id 插入是兜底 ——
   * 重投、多消费者、并发 handler 都可能让到达顺序和提交顺序不一致。
   */
  enter(lane: string, id: string): Waiter {
    const queue = this.lanes.get(lane) ?? [];
    const waiter: Waiter = { id };
    const at = queue.findIndex((w) => w.id > id);
    if (at < 0) queue.push(waiter);
    else queue.splice(at, 0, waiter);
    this.lanes.set(lane, queue);
    // 新的等待者可能触发排水（见 maybeStartDrain）
    this.maybeStartDrain(lane);
    return waiter;
  }

  /**
   * 该泳道有人等容量时，开始排水（把其它泳道压住）。
   *
   * 只对**被标记为 prioritized 的泳道**生效（目前只有 render）。
   * 已经在排水中的话不重复开（保留最早开始时间，超时从那时算）。
   */
  private maybeStartDrain(lane: string): void {
    if (!this.isPrioritized(lane)) return;
    if (this.drain) return;
    if ((this.lanes.get(lane)?.length ?? 0) === 0) return;
    this.drain = { lane, startedAt: this.now(), maxMs: this.drainMaxMs };
  }

  /** 这条泳道是否享受「排水」优先级（默认只有 render）。 */
  private isPrioritized(lane: string): boolean {
    return this.prioritizedLanes.includes(lane);
  }

  /**
   * 现在是否应该暂停本泳道的建沙箱尝试。
   *
   * 返回 `{ draining: true, by, untilMs }` 时调用方应继续退避（不调 create）；
   * 排水已经到点会自动结束并返回 false（并叫醒所有人）。
   */
  drainState(lane: string, nowMs: number): { draining: boolean; by?: string; sinceMs?: number } {
    if (!this.drain) return { draining: false };
    // 排水者自己不受影响
    if (this.drain.lane === lane) return { draining: false };
    // 超时：结束排水，叫醒所有等待者（它们会重新检查）
    if (nowMs - this.drain.startedAt >= this.drain.maxMs) {
      const by = this.drain.lane;
      const sinceMs = nowMs - this.drain.startedAt;
      this.endDrain('timeout');
      return { draining: false, by, sinceMs };
    }
    return { draining: true, by: this.drain.lane, sinceMs: nowMs - this.drain.startedAt };
  }

  /**
   * 结束排水（render 拿到容量 / 超时 / 放弃等待）。
   *
   * 返回结束原因，供调用方写日志与 task_ops；不是排水状态时返回 null。
   *
   * 注意：**超时是由别的泳道（build/office）在 `drainState` 里发现的**，
   * 而「把这件事报告给调用方」必须由排水者自己（render）来做 —— 它的循环还在跑。
   * 所以这里把结束事件存进 `pendingDrainEnds`，让排水者下次循环时用
   * `takeDrainEnd(lane)` 取走并上报。
   */
  endDrain(reason: 'acquired' | 'timeout' | 'abandoned'): { lane: string; sinceMs: number } | null {
    if (!this.drain) return null;
    const ended = { lane: this.drain.lane, sinceMs: this.now() - this.drain.startedAt, reason };
    this.drain = null;
    // 叫醒所有在等的 build/office，让它们立刻重试（不用等退避到期）
    for (const notify of this.drainWaiters) notify();
    this.drainWaiters.clear();
    // 欠着的结束事件（由排水者取走上报）
    this.pendingDrainEnds.push(ended);
    return { lane: ended.lane, sinceMs: ended.sinceMs };
  }

  /**
   * 取走本泳道的排水结束事件（没有则返回 null）。
   *
   * 排水者（render）每轮循环开头调用它：不管超时是它自己撞见的、还是被 build 发现的，
   * 都能在这里拿到并只上报一次。
   */
  takeDrainEnd(lane: string): { reason: 'acquired' | 'timeout' | 'abandoned'; sinceMs: number } | null {
    const at = this.pendingDrainEnds.findIndex((e) => e.lane === lane);
    if (at < 0) return null;
    const [ended] = this.pendingDrainEnds.splice(at, 1);
    return ended ? { reason: ended.reason, sinceMs: ended.sinceMs } : null;
  }

  /** 注册「排水结束时叫醒我」。配合 drainState 用，避免空等一整个退避周期。 */
  onDrainEnd(notify: () => void): () => void {
    this.drainWaiters.add(notify);
    return () => this.drainWaiters.delete(notify);
  }

  /** 当前排水状态（观测 / 测试 / 日志用）。 */
  drainInfo(): { lane: string; sinceMs: number; maxMs: number } | null {
    return this.drain ? { lane: this.drain.lane, sinceMs: this.now() - this.drain.startedAt, maxMs: this.drain.maxMs } : null;
  }

  /** 等自己成为队首。前面的人都离开后才返回。 */
  async waitTurn(lane: string, waiter: Waiter): Promise<void> {
    for (;;) {
      const queue = this.lanes.get(lane) ?? [];
      if (queue[0] === waiter) return;
      // 单线程：从判断到注册回调之间不会插进别的代码，不存在丢唤醒。
      await new Promise<void>((resolve) => {
        waiter.notify = resolve;
      });
    }
  }

  /** 离开（成功 / 放弃 / 出错 / 中止都要走这里，否则后面的人永远等不到）。 */
  leave(lane: string, waiter: Waiter): void {
    const queue = this.lanes.get(lane);
    if (!queue) return;
    const at = queue.indexOf(waiter);
    if (at >= 0) queue.splice(at, 1);
    if (queue.length === 0) this.lanes.delete(lane);
    // 唤醒所有等待者重新检查队首（只有新的队首会真的返回）
    for (const w of queue) w.notify?.();
  }

  /** 当前排队数（测试 / 观测用）。 */
  waiting(lane: string): number {
    return this.lanes.get(lane)?.length ?? 0;
  }
}

/** 断线 / 进程退出：停止等待，**不 ack**，消息由 broker 重投给新 worker。 */
export class CapacityWaitAborted extends Error {
  constructor(message = '容量等待期间收到中止信号') {
    super(message);
    this.name = 'CapacityWaitAborted';
  }
}

/** 用户取消：停止等待，按取消收尾。 */
export class CapacityWaitCanceled extends Error {
  constructor(message = '容量等待期间任务被取消') {
    super(message);
    this.name = 'CapacityWaitCanceled';
  }
}

export interface CapacityWaitConfig {
  baseDelayMs: number;
  maxDelayMs: number;
  maxWaitMs: number;
  /** 测试注入：不真的等。 */
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  random?: () => number;
}

export interface CreateWithCapacityWaitOptions<T> {
  /** 泳道（同一个 RabbitMQ 队列的任务排同一条队）。 */
  lane: string;
  /** 排序键（任务 id，ULID）。 */
  orderId: string;
  gate: CapacityGate;
  create: () => Promise<T>;
  /** 第一次确认容量不足时调用一次：调用方把任务放回 queued、写一条进度。 */
  onWait: (info: { error: Error }) => void | Promise<void>;
  /** 终于拿到沙箱时调用一次（只用于日志，可选）。 */
  onAcquired?: (info: { waitedMs: number; attempts: number }) => void | Promise<void>;
  /**
   * 被别的水道排水压住、**故意没去建沙箱**时调用（issue #141）。
   * 调用方用来写日志 / 让前端显示「正在为视频渲染腾出资源」。
   */
  onDrained?: (info: { by: string; sinceMs: number }) => void | Promise<void>;
  /**
   * 本泳道自己的排水结束了（拿到容量 / 超时 / 放弃），issue #141 要求写进日志与 task_ops。
   * 只有 prioritized 泳道（render）会触发。
   */
  onDrainEnd?: (info: { reason: 'acquired' | 'timeout' | 'abandoned'; sinceMs: number }) => void | Promise<void>;
  /** 断线 / 退出：抛 CapacityWaitAborted，绝不能在这里 ack。 */
  isAborted: () => boolean;
  /** 用户取消：抛 CapacityWaitCanceled。 */
  isCanceled?: () => Promise<boolean>;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  random?: () => number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  maxWaitMs?: number;
}

export type CapacityCreateResult<T> =
  | { ok: true; value: T; waitedMs: number; attempts: number }
  | { ok: false; reason: 'timeout'; error: Error; waitedMs: number; attempts: number }
  | { ok: false; reason: 'error'; error: Error; waitedMs: number; attempts: number };

/**
 * 建沙箱，容量不足时原地等。
 *
 * - 容量够（且这条泳道没人排队）：第一次直接试，任务照常并行启动，不进闸门。
 * - 泳道里已经有人在等容量：**不抢跑**，直接排到队尾 —— 否则一个刚到的新任务
 *   会在「旧任务退避的空档」里把刚空出来的槽位抢走，先来先做就名存实亡。
 * - 只有 SandboxCapacityError 才等；其他错误按原样返回，交给 lifecycle 的失败分支。
 * - 中止 / 取消抛异常（不是返回 ok:false）：调用方必须走「不 ack」或「写 canceled」的专门路径。
 * - 等满 maxWaitMs 返回 timeout：调用方退回原来的「放回队列 + 重试队列」流程。
 */
export async function createWithCapacityWait<T>(
  opts: CreateWithCapacityWaitOptions<T>,
): Promise<CapacityCreateResult<T>> {
  const baseDelay = opts.baseDelayMs ?? CAPACITY_RETRY_BASE_MS;
  const maxDelay = opts.maxDelayMs ?? CAPACITY_RETRY_MAX_MS;
  const maxWait = opts.maxWaitMs ?? CAPACITY_MAX_WAIT_MS;
  const started = opts.now();
  let attempts = 0;
  let lastError: Error | null = null;
  /** 真正调 create 的次数（含第一次）：结果里的 attempts 就是这个。 */
  const tryCreate = async (): Promise<T> => {
    attempts += 1;
    return await opts.create();
  };

  // 泳道里已经有人在等：新来的也排队（不许插队）。否则先直接试一次。
  if (opts.gate.waiting(opts.lane) === 0) {
    try {
      return { ok: true, value: await tryCreate(), waitedMs: 0, attempts };
    } catch (e) {
      if (!isCapacityError(e)) return { ok: false, reason: 'error', error: asError(e), waitedMs: 0, attempts };
      lastError = asError(e);
    }
  }

  // 从这里开始是「容量不够、原地等」：先把任务让回 queued，再进闸门。
  await opts.onWait({ error: lastError ?? new Error('已有任务在等沙箱容量') });
  const waiter = opts.gate.enter(opts.lane, opts.orderId);
  try {
    for (let retry = 0; ; retry += 1) {
      if (opts.isAborted()) throw new CapacityWaitAborted();
      // issue #141：排水可能已经被**别的泳道**判为超时（build 侧调用 drainState 时发现），
      // 那种情况下结束事件在这里取走并上报 —— 排水者自己不会走到 drainState 的 draining 分支。
      const ended = opts.gate.takeDrainEnd(opts.lane);
      if (ended) await opts.onDrainEnd?.(ended);
      // 队首才有资格尝试。后面的任务即使定时器先醒也在这里等，顺序不会乱。
      await opts.gate.waitTurn(opts.lane, waiter);
      const delay = capacityRetryDelay(retry, opts.random ?? Math.random, baseDelay, maxDelay);
      if (opts.now() - started + delay > maxWait) {
        return {
          ok: false,
          reason: 'timeout',
          error: lastError ?? new Error('等待沙箱容量超时'),
          waitedMs: opts.now() - started,
          attempts,
        };
      }
      await opts.sleep(delay);
      if (opts.isAborted()) throw new CapacityWaitAborted();
      if (opts.isCanceled && (await opts.isCanceled())) throw new CapacityWaitCanceled();
      // issue #141：别的水道正在排水（等容量的是 render），本泳道**故意不去建沙箱**，
      // 把空位让给它。注意这一步在 tryCreate 之前 —— 否则就成了「抢一下再让」，
      // 而那一下正好会把腾出来的 1536Mi 占掉。
      const drain = opts.gate.drainState(opts.lane, opts.now());
      if (drain.draining) {
        await opts.onDrained?.({ by: drain.by!, sinceMs: drain.sinceMs! });
        lastError = lastError ?? new Error(`为 ${drain.by} 让出容量`);
        continue;
      }
      try {
        const value = await tryCreate();
        const waitedMs = opts.now() - started;
        // 本泳道的排水结束：**必须在拿到之后立刻结束**，否则 build/office 会白等满 10 分钟。
        await endOwnDrain(opts, 'acquired');
        await opts.onAcquired?.({ waitedMs, attempts });
        return { ok: true, value, waitedMs, attempts };
      } catch (e) {
        if (!isCapacityError(e)) {
          await endOwnDrain(opts, 'abandoned');
          return { ok: false, reason: 'error', error: asError(e), waitedMs: opts.now() - started, attempts };
        }
        lastError = asError(e);
      }
    }
  } finally {
    opts.gate.leave(opts.lane, waiter);
    // 走到 finally 说明这条泳道不再等了（成功 / 出错已在上面结过，这里是超时 / 中止）：
    // 排水必须一起结束，否则 build/office 会一直被压着。
    await endOwnDrain(opts, 'abandoned');
  }
}

/** 结束本泳道的排水（不是排水泳道时是 no-op），并把结束原因交给调用方。 */
async function endOwnDrain(
  opts: Pick<CreateWithCapacityWaitOptions<unknown>, 'lane' | 'gate' | 'onDrainEnd' | 'now'>,
  reason: 'acquired' | 'timeout' | 'abandoned',
): Promise<void> {
  const ended = opts.gate.endDrain(reason);
  // endDrain 只返回「当前那条排水」的信息；只有它就是我们自己时才回报给调用方。
  if (!ended || ended.lane !== opts.lane) return;
  await opts.onDrainEnd?.({ reason, sinceMs: ended.sinceMs });
}
