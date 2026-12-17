// 3.15.9 请求层重试：模型服务抖一下（超时、断流、5xx、限流），就在**这一次请求**上原地重试，
// agent 循环完全感觉不到 —— 不丢对话上下文、不重建沙箱、不浪费已经花掉的 token。
//
// 以前没有这一层：任何一次请求失败都会冒到任务层，整条任务从头重跑（见 OPTIMIZATION-NOTES 第 20 节）。
//
// 规则：
//   - 只重试 transient（classifyLlmError）；fatal 立刻抛出并通知熔断器；other 原样抛出。
//   - 指数退避 + 抖动：base × 2^(n-1)，封顶 maxDelayMs，再乘 [0.5, 1) 的随机系数（equal jitter），
//     避免几十个任务在同一毫秒一起重试、把刚恢复的服务再次打挂（惊群）。
//   - 服务端给了 Retry-After 就听它的（同样封顶）。
//   - 等待可被中止：用户取消 / 任务到时 / worker 退出时立刻停，不睡满。
import { classifyLlmError, type LlmFatalReason } from './errors.js';
import type { LLMClient, LLMRequest, LLMResult } from './types.js';

export interface LlmRetryOptions {
  /** 一次请求最多尝试几次（含第一次）。默认 4 = 最多重试 3 次。 */
  maxAttempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  /** 模型排队开着时为 true：并发超限交给排队处理，这里不重复重试。 */
  concurrencyHandledByGate?: boolean;
  /** 致命错误（额度 / 鉴权）：交给熔断器。不得抛错。 */
  onFatal?: (reason: LlmFatalReason, error: Error) => void | Promise<void>;
  /** 请求成功：熔断器的半开探测据此闭合。不得抛错。 */
  onSuccess?: () => void | Promise<void>;
  log?: (line: string) => void;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  random?: () => number;
}

export const LLM_RETRY_DEFAULTS = { maxAttempts: 4, baseDelayMs: 1_000, maxDelayMs: 20_000 } as const;

/** 可中止的 sleep：信号触发时立刻以中止原因 reject。 */
export function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error('aborted'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error('aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** 第 n 次重试前等多久（n 从 1 开始）。导出给测试。 */
export function retryDelayMs(
  n: number,
  opts: { baseDelayMs: number; maxDelayMs: number; retryAfterMs?: number; random: () => number },
): number {
  if (opts.retryAfterMs !== undefined) return Math.min(opts.retryAfterMs, opts.maxDelayMs * 3);
  const exp = Math.min(opts.maxDelayMs, opts.baseDelayMs * 2 ** (n - 1));
  return Math.round(exp * (0.5 + opts.random() * 0.5));
}

export function withLlmRetry(client: LLMClient, options: LlmRetryOptions = {}): LLMClient {
  const maxAttempts = Math.max(1, options.maxAttempts ?? LLM_RETRY_DEFAULTS.maxAttempts);
  const baseDelayMs = options.baseDelayMs ?? LLM_RETRY_DEFAULTS.baseDelayMs;
  const maxDelayMs = options.maxDelayMs ?? LLM_RETRY_DEFAULTS.maxDelayMs;
  const sleep = options.sleep ?? abortableSleep;
  const random = options.random ?? Math.random;
  const log = options.log ?? (() => undefined);
  const safe = async (fn: () => void | Promise<void>): Promise<void> => {
    try {
      await fn();
    } catch {
      /* 熔断器 / 观测钩子出错不影响请求本身 */
    }
  };

  return {
    async complete(req: LLMRequest): Promise<LLMResult> {
      const tag = req.tag ? ` tag=${req.tag}` : '';
      for (let attempt = 1; ; attempt++) {
        try {
          const result = await client.complete(req);
          if (attempt > 1) log(`llm_retry_ok${tag} attempts=${attempt}`);
          if (options.onSuccess) await safe(options.onSuccess);
          return result;
        } catch (e) {
          const error = e as Error;
          const c = classifyLlmError(error, {
            ...(req.signal ? { signal: req.signal } : {}),
            ...(options.concurrencyHandledByGate ? { concurrencyHandledByGate: true } : {}),
          });
          if (c.kind === 'fatal') {
            log(`llm_fatal${tag} reason=${c.reason} kind=${c.label}`);
            if (options.onFatal) await safe(() => options.onFatal!(c.reason, error));
            throw error;
          }
          if (c.kind !== 'transient' || attempt >= maxAttempts) {
            if (c.kind === 'transient') log(`llm_retry_exhausted${tag} attempts=${attempt} kind=${c.label}`);
            throw error;
          }
          const delayMs = retryDelayMs(attempt, {
            baseDelayMs,
            maxDelayMs,
            random,
            ...(c.retryAfterMs !== undefined ? { retryAfterMs: c.retryAfterMs } : {}),
          });
          log(`llm_retry${tag} attempt=${attempt + 1}/${maxAttempts} kind=${c.label} delay_ms=${delayMs}`);
          try {
            req.onRetry?.({ attempt: attempt + 1, delayMs, reason: c.label });
          } catch {
            /* 回调出错不影响重试 */
          }
          // 等待期间被中止（取消 / 到时）：抛出原始错误，由上层按「中止」处理。
          await sleep(delayMs, req.signal);
        }
      }
    },
  };
}
