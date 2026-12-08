// 聊天侧联网工具的全局限流（api 单进程内）。
//
// 为什么不用 Redis 信号量：聊天抓取是「秒级、低并发」的辅助能力，进程内闸门足够；
// 用 Redis 会增加一次网络往返，也会把限流状态变成跨副本共享的额外故障点。
//
// 保守口径：
//   - 同时最多 4 个联网请求（搜索/抓取都算）
//   - 排队最多 8 个，等 8 秒还拿不到就直接告诉模型「忙」，不让整个回合挂住
//   - 超时/取消的等待者会从队列移除
export const WEB_MAX_ACTIVE = 4;
export const WEB_MAX_QUEUE = 8;
export const WEB_QUEUE_WAIT_MS = 8_000;

export class WebBusyError extends Error {
  constructor(message = '联网工具当前繁忙') {
    super(message);
    this.name = 'WebBusyError';
  }
}

interface Waiter {
  resolve: () => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
  signal?: AbortSignal;
  onAbort?: () => void;
}

let active = 0;
const waiters: Waiter[] = [];

function removeWaiter(waiter: Waiter): void {
  const index = waiters.indexOf(waiter);
  if (index >= 0) waiters.splice(index, 1);
}

function cleanupWaiter(waiter: Waiter): void {
  clearTimeout(waiter.timer);
  if (waiter.signal && waiter.onAbort) waiter.signal.removeEventListener('abort', waiter.onAbort);
}

function release(): void {
  const next = waiters.shift();
  if (!next) {
    active = Math.max(0, active - 1);
    return;
  }
  cleanupWaiter(next);
  // 名额直接转给下一个等待者，active 不变
  next.resolve();
}

/** 拿一个联网名额；满了就排队，队列也满/等太久抛 WebBusyError。 */
export async function acquireWebSlot(signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) throw new WebBusyError('已取消');
  if (active < WEB_MAX_ACTIVE) {
    active += 1;
    return;
  }
  if (waiters.length >= WEB_MAX_QUEUE) throw new WebBusyError();
  await new Promise<void>((resolve, reject) => {
    let waiter!: Waiter;
    const timer = setTimeout(() => {
      removeWaiter(waiter);
      if (waiter.signal && waiter.onAbort) waiter.signal.removeEventListener('abort', waiter.onAbort);
      reject(new WebBusyError());
    }, WEB_QUEUE_WAIT_MS);
    waiter = {
      resolve,
      reject,
      timer,
      ...(signal ? { signal } : {}),
      onAbort: signal
        ? () => {
          removeWaiter(waiter);
          clearTimeout(waiter.timer);
          signal.removeEventListener('abort', waiter.onAbort!);
          reject(new WebBusyError('已取消'));
        }
        : undefined,
    };
    waiters.push(waiter);
    if (waiter.onAbort) {
      signal?.addEventListener('abort', waiter.onAbort, { once: true });
      // 处理「初始检查之后、监听器注册之前」发生的取消，避免孤儿 waiter。
      if (signal?.aborted) waiter.onAbort();
    }
  });
}

/** 在名额内执行；无论成功失败都归还名额并唤醒下一个等待者。 */
export async function withWebSlot<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  await acquireWebSlot(signal);
  try {
    return await fn();
  } finally {
    release();
  }
}

/** 仅测试用：重置进程内计数。 */
export function resetWebLimiterForTests(): void {
  active = 0;
  for (const waiter of waiters.splice(0)) {
    clearTimeout(waiter.timer);
    if (waiter.signal && waiter.onAbort) waiter.signal.removeEventListener('abort', waiter.onAbort);
    waiter.reject(new WebBusyError('重置'));
  }
}
