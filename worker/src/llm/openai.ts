// OpenAI 兼容 /chat/completions 客户端（流式 + tool calls + usage）。
// 移植自 FinalCheck desktop/src/main/agent-service.mjs：
//   consumeStream(:845) 的 SSE 解析、mergeStreamingToolCall(:1150) 的并行调用归属规则、
//   STREAM_USAGE(:1985) 的「网关不认 stream_options 时降级」。
// 去掉桌面端的 write_file 落盘 / onToken / 看门狗，只留下 worker 需要的部分。
import { isLlmConcurrencyLimit, type ReasoningEffort } from '@fcloud/shared';
import {
  LLMEmptyResponseError,
  LLMHttpError,
  type ChatMessage,
  type LLMClient,
  type LLMRequest,
  type LLMResult,
  type TokenUsage,
  type ToolCall,
} from './types.js';

export interface OpenAICompatClientOptions {
  baseUrl: string;
  apiKey: string;
  model: string;
  fetchImpl?: typeof fetch;
  maxOutputTokens?: number;
  /** 个别网关不认 stream_options；构造时传 false 直接不带。 */
  streamUsage?: boolean;
  /** 3.16 思考强度（reasoning_effort）；null / 不传 = 不带，用模型默认。 */
  reasoningEffort?: ReasoningEffort | null;
}

/** 把 baseUrl 规范成 chat/completions 端点（允许用户直接写完整 URL）。 */
export function chatCompletionsUrl(baseUrl: string): string {
  const base = baseUrl.replace(/\/+$/, '');
  return base.endsWith('/chat/completions') ? base : `${base}/chat/completions`;
}

/** 逐行拆 SSE，产出 `data:` 后面的内容（不含 `data: ` 前缀）。 */
export async function* readSseLines(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    // eslint-disable-next-line no-constant-condition
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let index = buffer.indexOf('\n');
      while (index >= 0) {
        const line = buffer.slice(0, index).replace(/\r$/, '');
        buffer = buffer.slice(index + 1);
        if (line.startsWith('data:')) yield line.slice(5).trim();
        index = buffer.indexOf('\n');
      }
    }
    const tail = (buffer + decoder.decode()).trim();
    if (tail.startsWith('data:')) yield tail.slice(5).trim();
  } finally {
    reader.releaseLock();
  }
}

type IndexedToolCall = ToolCall & { index?: number | null };

/**
 * 合并一条流式 tool_call delta。
 * 关键：不能把 index 当唯一键——实测有网关把多个并行调用的 index 都写成 0，
 * `name +=` / `arguments +=` 会把两个调用粘成一个非法 JSON（FinalCheck agent-service.mjs:1150 的教训）。
 * 归属规则：id 相同 → 同一条；否则看同 index 的最近一条；出现新 id、或已有 name 又出现新 name → 新建。
 */
export function appendToolCallDelta(list: IndexedToolCall[], delta: unknown): void {
  const d = (delta ?? {}) as { id?: unknown; index?: unknown; function?: { name?: unknown; arguments?: unknown } };
  const id = d.id == null ? '' : String(d.id);
  const rawIndex = Number(d.index);
  const index = Number.isFinite(rawIndex) ? Math.max(0, Math.trunc(rawIndex)) : null;
  const name = typeof d.function?.name === 'string' ? d.function.name : '';
  const args = typeof d.function?.arguments === 'string' ? d.function.arguments : '';

  let target: IndexedToolCall | undefined = id ? list.find((call) => call.id === id) : undefined;
  if (!target) {
    const sameIndex = index === null ? [] : list.filter((call) => call.index === index);
    const last = sameIndex[sameIndex.length - 1];
    const startsNew = !last || (name !== '' && last.function.name !== '' && last.function.name !== name);
    if (last && !startsNew) {
      target = last;
    } else if (last) {
      const fresh: IndexedToolCall = { id, type: 'function', function: { name: '', arguments: '' }, index };
      list.push(fresh);
      target = fresh;
    }
  }
  if (!target) {
    const last = list[list.length - 1];
    const sameId = !!id && !!last?.id && last.id === id;
    const nameConflict = !!name && !!last?.function.name && last.function.name !== name;
    const startsNew = !last || nameConflict || (!!id && !!last.id && last.id !== id && !sameId);
    if (startsNew || !last) {
      const fresh: IndexedToolCall = { id, type: 'function', function: { name: '', arguments: '' }, index };
      list.push(fresh);
      target = fresh;
    } else {
      target = last;
    }
  }
  if (id && !target.id) target.id = id;
  if (index !== null && target.index == null) target.index = index;
  if (name) target.function.name += name;
  if (args) target.function.arguments += args;
}

/** 流结束后清掉非协议字段，并把缺 id 的调用补成稳定的序号 id。 */
export function finalizeToolCalls(list: IndexedToolCall[]): ToolCall[] {
  return list
    .filter((call) => call.function.name !== '')
    .map((call, i) => ({
      id: call.id || `call_${i + 1}`,
      type: 'function' as const,
      function: { name: call.function.name, arguments: call.function.arguments || '{}' },
    }));
}

interface ChunkPayload {
  choices?: Array<{
    delta?: { content?: string | null; tool_calls?: unknown[]; reasoning?: string | null; reasoning_content?: string | null };
    message?: { content?: string | null; tool_calls?: unknown[] };
    finish_reason?: string | null;
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    cached_tokens?: number;
    prompt_tokens_details?: { cached_tokens?: number };
  };
}

export function createOpenAICompatClient(options: OpenAICompatClientOptions): LLMClient {
  const url = chatCompletionsUrl(options.baseUrl);
  const doFetch = options.fetchImpl ?? globalThis.fetch;
  const streamUsage = options.streamUsage !== false;

  const requestBody = (req: LLMRequest, withUsage: boolean): Record<string, unknown> => {
    const body: Record<string, unknown> = {
      model: options.model,
      messages: req.messages,
      stream: true,
    };
    // 不传 tool_choice：实测 tool_choice:"none" 会让网关换渲染方式、破坏前缀缓存（issue #4）。
    // 收尾轮靠「不带 tools」强制出正文。
    if (req.tools && req.tools.length > 0) body.tools = req.tools;
    if (req.temperature !== undefined) body.temperature = req.temperature;
    const maxOut = req.maxOutputTokens ?? options.maxOutputTokens;
    if (maxOut !== undefined) body.max_tokens = maxOut;
    if (withUsage) body.stream_options = { include_usage: true };
    if (options.reasoningEffort) body.reasoning_effort = options.reasoningEffort;
    return body;
  };

  const post = async (req: LLMRequest, withUsage: boolean): Promise<Response> => {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    // key 只进请求头：错误信息、日志都不带它。
    if (options.apiKey) headers.authorization = `Bearer ${options.apiKey}`;
    return doFetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(requestBody(req, withUsage)),
      ...(req.signal ? { signal: req.signal } : {}),
    });
  };

  const fail = async (res: Response): Promise<never> => {
    let text = '';
    try {
      text = (await res.text()).slice(0, 500);
    } catch {
      /* 读不到响应体就只报状态码 */
    }
    throw new LLMHttpError(res.status, `LLM 请求失败 HTTP ${res.status}: ${text}`, parseRetryAfter(res.headers.get('retry-after')));
  };

  return {
    async complete(req: LLMRequest): Promise<LLMResult> {
      let res = await post(req, streamUsage);
      // 网关不认 stream_options：去掉该字段重试一次（FinalCheck STREAM_USAGE 的降级路径）。
      // 但套餐并发超限（400 tier_limit_exceeded）不是这个原因：直接按错误抛出，由模型调用排队退避重排。
      if (!res.ok && (res.status === 400 || res.status === 422) && streamUsage) {
        const text = await res.clone().text().catch(() => '');
        if (isLlmConcurrencyLimit(res.status, text)) {
          throw new LLMHttpError(res.status, `LLM 请求失败 HTTP ${res.status}: ${text.slice(0, 500)}`);
        }
        res = await post(req, false);
      }
      if (!res.ok) await fail(res);
      if (!res.body) throw new LLMHttpError(res.status, 'LLM 响应没有 body');

      const toolCalls: IndexedToolCall[] = [];
      let content = '';
      let finishReason: string | null = null;
      let usage: TokenUsage = { promptTokens: 0, completionTokens: 0, cachedTokens: 0 };

      for await (const data of readSseLines(res.body)) {
        if (data === '[DONE]') break;
        if (data === '') continue;
        let payload: ChunkPayload;
        try {
          payload = JSON.parse(data) as ChunkPayload;
        } catch {
          continue; // 网关偶尔夹注释 / 非 JSON 心跳，跳过
        }
        const choice = payload.choices?.[0];
        const delta = choice?.delta;
        if (typeof delta?.content === 'string' && delta.content) {
          content += delta.content;
          req.onDelta?.(delta.content);
        }
        const reasoning = delta?.reasoning_content ?? delta?.reasoning;
        if (typeof reasoning === 'string' && reasoning) req.onReasoning?.(reasoning);
        if (Array.isArray(delta?.tool_calls)) {
          for (const tc of delta.tool_calls) {
            const before = toolCalls.length;
            const named = toolCalls.filter((call) => call.function.name !== '').length;
            appendToolCallDelta(toolCalls, tc);
            const nowNamed = toolCalls.filter((call) => call.function.name !== '');
            if (toolCalls.length !== before || nowNamed.length !== named) {
              const latest = nowNamed[nowNamed.length - 1];
              if (latest && nowNamed.length > named) req.onToolCallStart?.(latest.function.name);
            }
          }
        }
        // 有的网关只给非流式 message 形状
        const msg = choice?.message;
        if (typeof msg?.content === 'string' && msg.content && !content) content = msg.content;
        if (Array.isArray(msg?.tool_calls)) for (const tc of msg.tool_calls) appendToolCallDelta(toolCalls, tc);
        if (choice?.finish_reason) finishReason = choice.finish_reason;
        if (payload.usage) {
          usage = {
            promptTokens: Number(payload.usage.prompt_tokens ?? 0) || 0,
            completionTokens: Number(payload.usage.completion_tokens ?? 0) || 0,
            // 网关（实测 amr-link）会把它放在 prompt_tokens_details 里；也可能平铺成 cached_tokens。
            cachedTokens:
              Number(payload.usage.prompt_tokens_details?.cached_tokens ?? payload.usage.cached_tokens ?? 0) || 0,
          };
        }
      }

      const calls = finalizeToolCalls(toolCalls);
      if (content === '' && calls.length === 0) {
        // 思考模型把输出上限全用在推理上时 finish_reason=length、正文与工具调用都为空（2026-12-04 线上实测）
        throw new LLMEmptyResponseError(finishReason === 'length'
          ? '模型输出达到上限（推理用光了输出 token，没有正文也没有工具调用）'
          : undefined, { usage, finishReason });
      }
      return { content, toolCalls: calls, usage, finishReason };
    },
  };
}

/**
 * Retry-After 头：秒数或 HTTP 日期两种写法（RFC 9110 §10.2.3）。读不懂、负数、过大都当没有。
 * 上限 5 分钟：网关偶尔给一个离谱的值，不能让一次请求睡上一小时。
 */
export function parseRetryAfter(value: string | null | undefined, now: number = Date.now()): number | undefined {
  if (!value) return undefined;
  const v = value.trim();
  let ms: number;
  if (/^\d+(\.\d+)?$/.test(v)) ms = Number(v) * 1000;
  else {
    const at = Date.parse(v);
    if (!Number.isFinite(at)) return undefined;
    ms = at - now;
  }
  if (!Number.isFinite(ms) || ms < 0) return undefined;
  return Math.min(ms, 5 * 60_000);
}

/** 测试与 run-once 共用的消息工厂，避免各处手写不合法形状。 */
export const userMessage = (text: string): ChatMessage => ({ role: 'user', content: text });
