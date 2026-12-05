// webhook 发送：feishu / wecom / dingtalk / telegram / generic 五种格式。
//
// 安全约定：
//   - 日志/错误里**不出现** URL（飞书 token 在 path、企微 key 在 query、telegram token 在 path）；
//   - 平台返回非 2xx 或业务码非 0 都算失败，由 engine 决定是否释放去重窗口。
import { WEBHOOK_TIMEOUT_MS } from './constants.js';
import type { WebhookKind } from './types.js';

export interface WebhookTarget {
  kind: WebhookKind;
  url: string;
  /** 可选：telegram 的 chat_id；没填时从 URL 的 ?chat_id= 读。 */
  telegramChatId?: string;
}

export interface WebhookSendOptions {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

/**
 * 发送失败。
 * - definitive=true：已经拿到明确结果（HTTP 非 2xx / 平台业务码非 0）→ 可安全重试；
 * - definitive=false：超时 / 网络错误 / 结果未知 → 保留去重窗口（最多一次），避免重复轰炸。
 */
export class WebhookError extends Error {
  constructor(
    message: string,
    readonly definitive: boolean,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'WebhookError';
  }
}

/** 组装请求体。telegram 必须知道 chat_id；缺失时直接失败（不发畸形请求）。 */
export function buildWebhookBody(target: WebhookTarget, text: string): Record<string, unknown> {
  switch (target.kind) {
    case 'feishu':
      return { msg_type: 'text', content: { text } };
    case 'wecom':
    case 'dingtalk':
      return { msgtype: 'text', text: { content: text } };
    case 'telegram': {
      const chatId = resolveTelegramChatId(target);
      if (!chatId) throw new WebhookError('telegram 缺少 chat_id', true);
      return { chat_id: chatId, text };
    }
    case 'generic':
      return { text };
  }
}

export function resolveTelegramChatId(target: WebhookTarget): string {
  const explicit = (target.telegramChatId ?? '').trim();
  if (explicit) return explicit;
  try {
    return new URL(target.url).searchParams.get('chat_id')?.trim() ?? '';
  } catch {
    return '';
  }
}

interface PlatformResponse {
  code?: unknown;
  StatusCode?: unknown;
  errcode?: unknown;
  ok?: unknown;
  description?: unknown;
  msg?: unknown;
  errmsg?: unknown;
}

const asCode = (value: unknown): number | null => {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) return Number(value);
  return null;
};

const short = (value: unknown): string => (typeof value === 'string' ? value.trim().slice(0, 120) : '');

/** 平台业务码校验：返回 null = 成功；字符串 = 失败原因（只含平台码/短描述，不含 URL）。 */
export function platformIssue(kind: WebhookKind, data: unknown): string | null {
  if (kind === 'generic') return null;
  if (data === null || typeof data !== 'object') return 'webhook 返回空响应或非 JSON，无法确认发送成功';
  const body = data as PlatformResponse;
  switch (kind) {
    case 'feishu': {
      const code = asCode(body.code ?? body.StatusCode);
      if (code === null) return '飞书响应缺少 code';
      if (code !== 0) return `飞书返回 code=${code}${short(body.msg) ? `（${short(body.msg)}）` : ''}`;
      return null;
    }
    case 'wecom':
    case 'dingtalk': {
      const code = asCode(body.errcode);
      if (code === null) return `${kind === 'wecom' ? '企业微信' : '钉钉'}响应缺少 errcode`;
      if (code !== 0) return `${kind === 'wecom' ? '企业微信' : '钉钉'}返回 errcode=${code}${short(body.errmsg) ? `（${short(body.errmsg)}）` : ''}`;
      return null;
    }
    case 'telegram': {
      if (body.ok === true) return null;
      const why = short(body.description);
      return `Telegram 返回 ok=${String(body.ok)}${why ? `（${why}）` : ''}`;
    }
  }
}

/**
 * 发送一条消息。成功返回 void；失败抛 WebhookError（不抛原始 fetch 错误，避免把 URL 带进日志）。
 */
export async function sendWebhook(
  target: WebhookTarget,
  text: string,
  options: WebhookSendOptions = {},
): Promise<void> {
  const body = buildWebhookBody(target, text);
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? WEBHOOK_TIMEOUT_MS;

  let res: Response;
  try {
    res = await fetchImpl(target.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    // 原样抛 fetch 的错误可能带 URL / token；这里只给一个安全的分类。
    throw new WebhookError('webhook 请求失败（网络或超时）', false);
  }

  if (!res.ok) throw new WebhookError(`webhook 返回 HTTP ${res.status}`, true, res.status);

  // generic 只要求 2xx；其余平台还要校验业务码。
  if (target.kind === 'generic') return;

  let raw: string;
  try {
    raw = await res.text();
  } catch {
    // 已经拿到 2xx 响应头，但读 body 时连接中断 / 超时：结果未知，
    // 不能按「明确失败」释放去重窗口（消息可能已经送达）。
    throw new WebhookError('读取 webhook 响应失败（结果未知）', false);
  }
  if (raw.trim() === '') throw new WebhookError('webhook 返回空响应，无法确认发送成功', true);
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new WebhookError('webhook 返回不是 JSON，按失败处理', true);
  }
  const issue = platformIssue(target.kind, data);
  if (issue) throw new WebhookError(issue, true);
}
