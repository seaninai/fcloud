// 3.15.9 模型错误分类：决定一次失败「原地重试」「立刻熔断」还是「照旧交给任务层」。
//
// 为什么要分类：以前所有模型错误一律往上抛，由任务层整条重跑（新建沙箱、agent 丢掉全部思考过程），
// 而且额度用完这种「重试一万次也没用」的错误也会被重跑 3 次。分类之后：
//   transient —— 网络抖动、超时、5xx、限流：请求层原地重试（指数退避 + 抖动），agent 无感；
//   fatal     —— 额度耗尽、key 无效/没权限：重试无用，交给熔断器暂停全站任务、通知管理员；
//   other     —— 参数错误等真问题：不重试，照旧按任务层的老流程处理。
import { isLlmConcurrencyLimit, isLlmQuotaExhausted } from '@fcloud/shared';
import { LLMHttpError } from './types.js';

export type LlmFatalReason = 'quota' | 'auth';

export type LlmErrorClass =
  | { kind: 'canceled' }
  | { kind: 'transient'; label: string; retryAfterMs?: number }
  | { kind: 'fatal'; reason: LlmFatalReason; label: string }
  | { kind: 'other'; label: string };

/** 一次性的瞬时 HTTP 状态：请求超时、冲突、太早、限流、服务端错误、Cloudflare 52x、Anthropic 529 过载。 */
const TRANSIENT_STATUS = new Set([408, 409, 425, 429, 500, 502, 503, 504, 520, 521, 522, 523, 524, 529]);

/** Node fetch（undici）与底层 socket 的网络类错误：连接被重置、超时、DNS 抖动、流中途断开。 */
const NETWORK_PATTERN =
  /fetch failed|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|EAI_AGAIN|ENOTFOUND|socket hang up|other side closed|terminated|UND_ERR_|network error/i;

function errorText(error: unknown): string {
  if (!error || typeof error !== 'object') return String(error ?? '');
  const e = error as { message?: unknown; cause?: unknown; code?: unknown };
  const cause = e.cause && typeof e.cause === 'object' ? (e.cause as { message?: unknown; code?: unknown }) : null;
  return [e.message, e.code, cause?.message, cause?.code].filter((x) => typeof x === 'string').join(' ');
}

/**
 * 给一个模型调用抛出的错误分类。
 * @param signal 本次请求的中止信号：已中止（用户取消 / 超时上限 / worker 退出）就不是模型的问题。
 * @param concurrencyHandledByGate 模型排队（llm-gate）开着时，「套餐并发超限」由它退避重排，这里不再叠一层重试。
 */
export function classifyLlmError(
  error: unknown,
  opts: { signal?: AbortSignal; concurrencyHandledByGate?: boolean } = {},
): LlmErrorClass {
  const name = (error as { name?: unknown } | null)?.name;
  if (opts.signal?.aborted || name === 'AbortError') return { kind: 'canceled' };

  if (error instanceof LLMHttpError) {
    const { status } = error;
    const body = error.message;
    if (isLlmQuotaExhausted(status, body)) return { kind: 'fatal', reason: 'quota', label: `http_${status}_quota` };
    if (status === 401 || status === 403) return { kind: 'fatal', reason: 'auth', label: `http_${status}` };
    if (opts.concurrencyHandledByGate && isLlmConcurrencyLimit(status, body)) return { kind: 'other', label: `http_${status}_gate` };
    if (TRANSIENT_STATUS.has(status)) {
      return { kind: 'transient', label: `http_${status}`, ...(error.retryAfterMs !== undefined ? { retryAfterMs: error.retryAfterMs } : {}) };
    }
    if (isLlmConcurrencyLimit(status, body)) return { kind: 'transient', label: `http_${status}_limit` };
    return { kind: 'other', label: `http_${status}` };
  }

  if (NETWORK_PATTERN.test(errorText(error))) return { kind: 'transient', label: 'network' };
  return { kind: 'other', label: typeof name === 'string' && name ? name : 'error' };
}

/**
 * 熔断类错误：从任务层的 catch 里也要认出来（请求层已经把它原样抛上去了）。
 * 返回 null 表示不是。
 */
export function llmFatalReason(error: unknown): LlmFatalReason | null {
  const c = classifyLlmError(error);
  return c.kind === 'fatal' ? c.reason : null;
}

/** 给用户看的一句人话（不含原始响应体，原文另进日志）。 */
export const LLM_FATAL_TEXT: Record<LlmFatalReason, string> = {
  quota: 'AI 服务额度不足',
  auth: 'AI 服务鉴权失败（API Key 无效或没有权限）',
};
