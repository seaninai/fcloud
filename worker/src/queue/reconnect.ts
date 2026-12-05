// 重连策略（issue #101）：指数退避 + 消费者自检。
//
// 线上事故（2026-12-05 01:21 UTC）：CPU 打满时 RabbitMQ 被 kubelet 重启。
// worker 的 onDisconnect 只等 3 秒重连一次 —— 那时 broker 还没起来，
// `queue.consume()` 抛错就没人再管了。之后 worker 再没收到断开事件
// （连接是它自己连失败、根本没建成），于是永远没有消费者、任务全卡在排队。
//
// 这个模块只放**纯函数与不碰网络的循环**，便于单测覆盖退避曲线与自检计数；
// 真正的连接操作由 worker/src/queue/rabbit.ts 提供。
//
// 三条原则：
//   1. 重连要一直重试，直到成功或进程退出 —— 一次失败就把自己判死刑是事故的根因。
//   2. 退避指数增长、封顶 30 秒 —— 太快会把正在启动的 broker 打更惨，太慢用户等太久。
//   3. 有独立的自检 —— 重连逻辑本身也可能卡住（例如事件都没触发），
//      所以每 30 秒问一次「我的消费者还在吗」，连续 3 次不在就退出让 k8s 重启。

/** 首次重连的等待（毫秒）。 */
export const RECONNECT_BASE_DELAY_MS = 500;
/** 退避上限：issue #101 要求最长 30 秒。 */
export const RECONNECT_MAX_DELAY_MS = 30_000;
/** 消费者自检间隔（issue #101：每 30 秒一次）。 */
export const CONSUMER_CHECK_INTERVAL_MS = 30_000;
/** 连续多少次自检发现「消费者不在」就退出（issue #101：3 次）。 */
export const CONSUMER_CHECK_MAX_FAILURES = 3;

/**
 * 第 n 次重连前该等多久（毫秒）。
 *
 * n 从 0 开始：500 → 1000 → 2000 → 4000 → 8000 → 16000 → 30000 → 30000 …
 * 加 ±20% 的抖动，避免多副本同时醒来一起打 broker（worker 目前单副本，
 * 但扩容到多副本时这个抖动直接有用）。
 *
 * `random` 可注入，单测里传 `() => 0.5` 就能拿到确定值。
 */
export function reconnectDelay(attempt: number, random: () => number = Math.random): number {
  const base = Math.min(RECONNECT_MAX_DELAY_MS, RECONNECT_BASE_DELAY_MS * 2 ** Math.max(0, attempt));
  // 抖动范围 [0.8, 1.2]，但仍不超过上限
  const jittered = base * (0.8 + 0.4 * random());
  return Math.min(RECONNECT_MAX_DELAY_MS, Math.round(jittered));
}

/**
 * 带指数退避的重连循环。
 *
 * 与「重试 N 次就放弃」的区别：**没有次数上限**，一直重连到成功或 `isStopped()` 为真。
 * 进程退出由自检兜底（连续 3 次消费者不在 → process.exit），不靠这里放弃。
 *
 * 返回 { ok: true } 表示连上了；{ ok: false, reason } 只在 isStopped() 变真时出现。
 */
export async function reconnectWithBackoff(opts: {
  /** 尝试连接一次；成功返回，失败抛错。 */
  connect: () => Promise<void>;
  /** 每次尝试后检查：要停止就返回 true（优雅退出中）。 */
  isStopped: () => boolean;
  /** 记录一次失败的尝试（日志用）。 */
  onFailure?: (attempt: number, delayMs: number, error: Error) => void;
  /** 可注入，便于测试。 */
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  /** 退避上限（测试里调小，不用真等 30 秒）。 */
  maxDelayMs?: number;
}): Promise<{ ok: true } | { ok: false; reason: 'stopped' }> {
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  for (let attempt = 0; ; attempt++) {
    if (opts.isStopped()) return { ok: false, reason: 'stopped' };
    try {
      await opts.connect();
      return { ok: true };
    } catch (error) {
      const err = error as Error;
      const delay = Math.min(opts.maxDelayMs ?? RECONNECT_MAX_DELAY_MS, reconnectDelay(attempt, opts.random));
      opts.onFailure?.(attempt + 1, delay, err);
      if (opts.isStopped()) return { ok: false, reason: 'stopped' };
      await sleep(delay);
    }
  }
}

/**
 * 消费者自检计数器。
 *
 * 设计成显式状态机而不是「在循环里 write 一个变量」，这样单测能精确覆盖
 * 「连续 3 次才退出、中间成功一次就清零」——这正是 issue #101 要求的语义。
 */
export class ConsumerHealthTracker {
  private failures = 0;

  constructor(private readonly maxFailures: number = CONSUMER_CHECK_MAX_FAILURES) {}

  /** 记录一次自检结果。返回 true 表示该退出了（连续失败达到上限）。 */
  record(healthy: boolean): boolean {
    if (healthy) {
      this.failures = 0;
      return false;
    }
    this.failures += 1;
    return this.failures >= this.maxFailures;
  }

  /** 当前连续失败次数（日志 / 测试用）。 */
  get consecutiveFailures(): number {
    return this.failures;
  }

  reset(): void {
    this.failures = 0;
  }
}
