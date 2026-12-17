// OpenAI 兼容 /chat/completions 的消息与结果类型。
// 移植自 FinalCheck desktop/src/main/agent-service.mjs 的 chat/completions 循环（去掉桌面端字段）。

export interface ToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

/** 3.10.0：user 消息可以带图片（工具看图 / 视觉验收）。图片只在内存里，从不落库。 */
export type UserContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string } };

export type ChatMessage =
  | { role: 'system'; content: string }
  | { role: 'user'; content: string | UserContentPart[] }
  | { role: 'assistant'; content: string | null; tool_calls?: ToolCall[] }
  | { role: 'tool'; tool_call_id: string; content: string };

/** 消息正文里的文字部分（图片忽略）。 */
export function contentText(content: string | null | UserContentPart[] | undefined): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((p) => (p.type === 'text' ? p.text : '')).filter(Boolean).join('\n');
}

/** 消息里有几张图片。 */
export function contentImageCount(content: string | null | UserContentPart[] | undefined): number {
  return Array.isArray(content) ? content.filter((p) => p.type === 'image_url').length : 0;
}

/** 模型可见的工具定义（OpenAI tools 数组的一项）。 */
export interface ToolSchema {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export interface TokenUsage {
  promptTokens: number;
  completionTokens: number;
  /** 命中前缀缓存的 prompt token（网关提供时才有，用于观测缓存命中率）。 */
  cachedTokens?: number;
}

export interface LLMResult {
  content: string;
  toolCalls: ToolCall[];
  usage: TokenUsage;
  finishReason: string | null;
}

export interface LLMRequest {
  messages: ChatMessage[];
  /** 不传 = 本次请求不带 tools（收尾轮用这个，而不是 tool_choice:"none"）。 */
  tools?: ToolSchema[];
  signal?: AbortSignal;
  temperature?: number;
  maxOutputTokens?: number;
  onDelta?: (text: string) => void;
  /** 思考模型的推理增量（delta.reasoning / reasoning_content）。 */
  onReasoning?: (text: string) => void;
  /** 流里出现一个新的工具调用名（参数还在生成）：前端显示「Writing write_file…」。 */
  onToolCallStart?: (name: string) => void;
  /** 模型调用排队超过 2 秒时回调一次（3.5.0）：前端显示「等待模型空闲…」。 */
  onQueueWait?: (waitedMs: number) => void;
  /** 观测标签（任务 id），只进 llm_call 日志行。 */
  tag?: string;
  /**
   * 3.15.9 请求层重试：这次请求失败、即将原地重试时回调（重试之前）。
   * 调用方据此清掉上一次已经流出来的半截推理，并给用户一行「模型服务抖动，正在重试」。
   */
  onRetry?: (info: { attempt: number; delayMs: number; reason: string }) => void;
}

export interface LLMClient {
  complete(req: LLMRequest): Promise<LLMResult>;
}

export class LLMHttpError extends Error {
  readonly status: number;
  /** 服务端 Retry-After 头换算成的毫秒数（没有就是 undefined）：请求层重试按它等。 */
  readonly retryAfterMs: number | undefined;
  constructor(status: number, message: string, retryAfterMs?: number) {
    super(message);
    this.name = 'LLMHttpError';
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

export class LLMEmptyResponseError extends Error {
  /** 3.16：这次请求实际花掉的 token（推理全吃光时也要记账）。 */
  readonly usage: TokenUsage | undefined;
  readonly finishReason: string | null;
  constructor(message = '模型返回了空回复（没有正文也没有工具调用）', opts: { usage?: TokenUsage; finishReason?: string | null } = {}) {
    super(message);
    this.name = 'LLMEmptyResponseError';
    this.usage = opts.usage;
    this.finishReason = opts.finishReason ?? null;
  }
}
