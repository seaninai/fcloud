// 3.15.9 请求层重试 + 错误分类 + Retry-After 解析。
import { describe, expect, it, vi } from 'vitest';
import { classifyLlmError, llmFatalReason } from './errors.js';
import { parseRetryAfter } from './openai.js';
import { retryDelayMs, withLlmRetry } from './retry.js';
import { LLMEmptyResponseError, LLMHttpError, type LLMClient, type LLMResult } from './types.js';

const ok: LLMResult = { content: 'hi', toolCalls: [], usage: { promptTokens: 1, completionTokens: 1 }, finishReason: 'stop' };
const http = (status: number, body = '', retryAfterMs?: number) =>
  new LLMHttpError(status, `LLM 请求失败 HTTP ${status}: ${body}`, retryAfterMs);

/** 按顺序依次抛出 / 返回的假模型。 */
function scripted(steps: Array<Error | LLMResult>): LLMClient & { calls: number } {
  const c = {
    calls: 0,
    async complete() {
      const step = steps[Math.min(c.calls, steps.length - 1)];
      c.calls += 1;
      if (step instanceof Error) throw step;
      return step!;
    },
  };
  return c;
}

const noSleep = { sleep: async () => undefined, random: () => 0 };

describe('classifyLlmError', () => {
  it('5xx / 408 / 429 / 网络错误 → 瞬时', () => {
    for (const s of [500, 502, 503, 504, 408, 429, 529, 522]) expect(classifyLlmError(http(s)).kind).toBe('transient');
    expect(classifyLlmError(new TypeError('fetch failed')).kind).toBe('transient');
    expect(classifyLlmError(Object.assign(new Error('x'), { cause: { code: 'ECONNRESET' } })).kind).toBe('transient');
    expect(classifyLlmError(new Error('terminated')).kind).toBe('transient');
  });

  it('额度耗尽（402，或带 insufficient_quota 的 429）与鉴权失败 → 致命', () => {
    expect(classifyLlmError(http(402))).toMatchObject({ kind: 'fatal', reason: 'quota' });
    expect(classifyLlmError(http(429, '{"error":{"code":"insufficient_quota"}}'))).toMatchObject({ kind: 'fatal', reason: 'quota' });
    expect(classifyLlmError(http(400, '余额不足'))).toMatchObject({ kind: 'fatal', reason: 'quota' });
    expect(classifyLlmError(http(401))).toMatchObject({ kind: 'fatal', reason: 'auth' });
    expect(classifyLlmError(http(403))).toMatchObject({ kind: 'fatal', reason: 'auth' });
    expect(llmFatalReason(http(402))).toBe('quota');
    expect(llmFatalReason(http(503))).toBeNull();
  });

  it('参数错误、空回复 → other（不重试）', () => {
    expect(classifyLlmError(http(400, 'bad request')).kind).toBe('other');
    expect(classifyLlmError(http(404)).kind).toBe('other');
    expect(classifyLlmError(new LLMEmptyResponseError()).kind).toBe('other');
  });

  it('请求已中止 → canceled（不管错误长什么样）', () => {
    const ctl = new AbortController();
    ctl.abort();
    expect(classifyLlmError(http(503), { signal: ctl.signal }).kind).toBe('canceled');
  });

  it('排队开着时，并发超限交给排队，不在这里重试', () => {
    expect(classifyLlmError(http(429), { concurrencyHandledByGate: true }).kind).toBe('other');
    expect(classifyLlmError(http(400, 'tier_limit_exceeded'), { concurrencyHandledByGate: true }).kind).toBe('other');
    expect(classifyLlmError(http(400, 'tier_limit_exceeded')).kind).toBe('transient');
  });
});

describe('withLlmRetry', () => {
  it('瞬时错误原地重试，成功后返回结果；调用方收到 onRetry', async () => {
    const llm = scripted([http(503), new TypeError('fetch failed'), ok]);
    const retries: number[] = [];
    const res = await withLlmRetry(llm, noSleep).complete({ messages: [], onRetry: (i) => retries.push(i.attempt) });
    expect(res).toBe(ok);
    expect(llm.calls).toBe(3);
    expect(retries).toEqual([2, 3]);
  });

  it('重试次数用完：抛出最后一次的原始错误', async () => {
    const llm = scripted([http(502)]);
    await expect(withLlmRetry(llm, { ...noSleep, maxAttempts: 3 }).complete({ messages: [] })).rejects.toThrow('HTTP 502');
    expect(llm.calls).toBe(3);
  });

  it('致命错误：不重试，立刻通知熔断器并抛出', async () => {
    const llm = scripted([http(402, 'insufficient_quota'), ok]);
    const onFatal = vi.fn();
    await expect(withLlmRetry(llm, { ...noSleep, onFatal }).complete({ messages: [] })).rejects.toThrow('HTTP 402');
    expect(llm.calls).toBe(1);
    expect(onFatal).toHaveBeenCalledWith('quota', expect.any(LLMHttpError));
  });

  it('other 错误不重试', async () => {
    const llm = scripted([http(400, 'bad'), ok]);
    await expect(withLlmRetry(llm, noSleep).complete({ messages: [] })).rejects.toThrow('HTTP 400');
    expect(llm.calls).toBe(1);
  });

  it('成功时调用 onSuccess（熔断器据此闭合）；熔断器钩子出错不影响结果', async () => {
    const onSuccess = vi.fn(() => { throw new Error('redis down'); });
    await expect(withLlmRetry(scripted([ok]), { ...noSleep, onSuccess }).complete({ messages: [] })).resolves.toBe(ok);
    expect(onSuccess).toHaveBeenCalledTimes(1);
  });

  it('服务端给了 Retry-After 就按它等', async () => {
    const waits: number[] = [];
    const llm = scripted([http(429, 'slow down', 7_000), ok]);
    await withLlmRetry(llm, { sleep: async (ms) => { waits.push(ms); }, random: () => 0 }).complete({ messages: [] });
    expect(waits).toEqual([7_000]);
  });

  it('退避等待期间被中止：立刻停下，不再发请求', async () => {
    const ctl = new AbortController();
    const llm = scripted([http(503), ok]);
    // 第一次失败 → 进入 60 秒退避；退避开始的同时用户点了取消
    const p = withLlmRetry(llm, { baseDelayMs: 60_000 }).complete({
      messages: [],
      signal: ctl.signal,
      onRetry: () => queueMicrotask(() => ctl.abort(new Error('用户取消'))),
    });
    await expect(p).rejects.toThrow('用户取消');
    expect(llm.calls).toBe(1);
  });
});

describe('retryDelayMs（指数退避 + 抖动）', () => {
  const base = { baseDelayMs: 1_000, maxDelayMs: 20_000 };
  it('翻倍增长、封顶，抖动落在 [50%, 100%)', () => {
    expect(retryDelayMs(1, { ...base, random: () => 0 })).toBe(500);
    expect(retryDelayMs(2, { ...base, random: () => 0 })).toBe(1_000);
    expect(retryDelayMs(3, { ...base, random: () => 0.999 })).toBeLessThan(4_000);
    expect(retryDelayMs(10, { ...base, random: () => 0.999 })).toBeLessThanOrEqual(20_000);
  });
  it('Retry-After 优先，但有上限', () => {
    expect(retryDelayMs(1, { ...base, random: () => 0, retryAfterMs: 3_000 })).toBe(3_000);
    expect(retryDelayMs(1, { ...base, random: () => 0, retryAfterMs: 10 * 60_000 })).toBe(60_000);
  });
});

describe('parseRetryAfter', () => {
  it('秒数与 HTTP 日期两种写法', () => {
    expect(parseRetryAfter('5')).toBe(5_000);
    expect(parseRetryAfter('Wed, 21 Oct 2026 07:28:10 GMT', Date.parse('Wed, 21 Oct 2026 07:28:00 GMT'))).toBe(10_000);
  });
  it('读不懂、负数、空 → undefined；过大封顶 5 分钟', () => {
    expect(parseRetryAfter('soon')).toBeUndefined();
    expect(parseRetryAfter('')).toBeUndefined();
    expect(parseRetryAfter(null)).toBeUndefined();
    expect(parseRetryAfter('99999')).toBe(5 * 60_000);
  });
});
