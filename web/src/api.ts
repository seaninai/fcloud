// api 封装（CONTRACTS §7）。
// - 类型从 @fcloud/shared 导入
// - 所有请求 credentials: 'include'（登录态是 HttpOnly Cookie）
// - 统一解析 { error: { code, message } }，给出中文提示
//
// 单测见 api.test.ts：错误解析与网络异常都要有明确的中文文案。
import { readLang, type Lang } from './i18n.js';
import type { ApiError, Conversation, MemorySettings, Message, Task, TaskType, User, UserMemory } from '@fcloud/shared';

export interface QueuePosition { position: number | null; etaMinutes: number | null }

export interface AuthUserResponse {
  user: User;
}

export interface ConversationDetail {
  conversation: Conversation;
  messages: Message[];
  tasks: Task[];
  /**
   * 刷新续接：该会话当前仍在跑的对话回合（服务端 Redis `turn-active:<id>`）。
   * 没有 / 老 api 没这个字段时是 null/undefined，前端按「没有活动回合」处理。
   */
  activeTurnId?: string | null;
  fetchedAt?: number;
}

/** 统一的请求错误：带 code 与中文 message，页面直接展示 message。 */
export class ApiRequestError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(code: string, message: string, status: number) {
    super(message);
    this.name = 'ApiRequestError';
    this.code = code;
    this.status = status;
  }
}

/**
 * 后端错误码 → 中文提示。
 * 后端实际用的是：INVALID_INVITE / EMAIL_EXISTS / INVALID_CREDENTIALS / RATE_LIMITED / UNAUTHORIZED
 * （见 api/src/auth.ts），而且它自己就带了中文 message。
 * 所以：已知码只补后端没给 message 的情况；后端给了中文就以它为准（更准确）。
 */
const ERROR_MESSAGES: Record<string, string> = {
  INVALID_INVITE: '邀请码无效或已被用完',
  INVITE_EXPIRED: '邀请码已过期',
  EMAIL_EXISTS: '这个邮箱已经注册过了',
  EMAIL_TAKEN: '这个邮箱已经注册过了',
  INVALID_CREDENTIALS: '邮箱或密码不正确',
  UNAUTHORIZED: '登录已过期，请重新登录',
  FORBIDDEN: '没有权限执行这个操作',
  RATE_LIMITED: '请求太频繁，请稍后再试',
  EDIT_NOT_LAST: '只能修改最后一条消息',
  EDIT_TASK_RUNNING: '这一轮的任务还在进行，结束后再修改',
  EDIT_TURN_RUNNING: '回复还在生成，结束后再修改',
  VALIDATION_FAILED: '填写的内容不符合要求',
  NOT_FOUND: '请求的资源不存在',
};

/** 3.6.0：英文界面的错误文案（后端 message 是中文，英文界面不直接显示它）。 */
const ERROR_MESSAGES_EN: Record<string, string> = {
  INVALID_INVITE: 'This invite code is invalid or has been used up',
  INVITE_EXPIRED: 'This invite code has expired',
  EMAIL_EXISTS: 'This email is already registered',
  EMAIL_TAKEN: 'This email is already registered',
  INVALID_CREDENTIALS: 'Incorrect email or password',
  UNAUTHORIZED: 'Your session has expired. Please log in again',
  FORBIDDEN: 'You do not have permission to do this',
  RATE_LIMITED: 'Too many requests. Please try again shortly',
  EDIT_NOT_LAST: 'Only the last message can be edited',
  EDIT_TASK_RUNNING: 'This turn\'s task is still running. Edit it when it finishes',
  EDIT_TURN_RUNNING: 'The reply is still being written. Edit it when it finishes',
  VALIDATION_FAILED: 'Some of the details you entered are not valid',
  NOT_FOUND: 'The requested item does not exist',
  NETWORK: 'Cannot reach the server. Check your connection and try again',
};

/** 错误码的提示文案；中文界面：后端给了中文用后端，否则用本地映射，最后给通用文案。 */
export function describeError(code: string, backendMessage?: string, lang: Lang = readLang()): string {
  const msg = (backendMessage ?? '').trim();
  if (lang === 'en') {
    const known = ERROR_MESSAGES_EN[code];
    if (known) return known;
    // 后端是中文提示就不直接显示；英文的（或纯技术信息）照用
    if (msg && !/[\u4e00-\u9fff]/.test(msg)) return msg;
    return `Request failed (${code}). Please try again later`;
  }
  // 后端 message 是中文就直接用（它比前端猜的文案更贴合具体失败原因）
  if (msg && /[\u4e00-\u9fff]/.test(msg)) return msg;
  const known = ERROR_MESSAGES[code];
  if (known) return known;
  return msg || '请求失败，请稍后再试';
}

export interface RequestOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  body?: unknown;
  signal?: AbortSignal;
  onResponse?: (response: Response) => void;
  /** 注入给测试用；默认 globalThis.fetch */
  fetchImpl?: typeof fetch;
}

/** 发一次请求并把错误统一成 ApiRequestError。 */
export async function request<T>(path: string, opts: RequestOptions = {}): Promise<T> {
  const doFetch = opts.fetchImpl ?? globalThis.fetch;
  let res: Response;
  try {
    res = await doFetch(path, {
      method: opts.method ?? 'GET',
      // 登录态在 HttpOnly Cookie 里，经 Vite 代理访问时必须带上
      credentials: 'include',
      headers: opts.body === undefined ? {} : { 'content-type': 'application/json' },
      ...(opts.body === undefined ? {} : { body: JSON.stringify(opts.body) }),
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
  } catch {
    // 网络层失败（DNS / 断网 / 代理未起）：给一句能指导用户的中文
    throw new ApiRequestError('NETWORK', readLang() === 'en' ? ERROR_MESSAGES_EN.NETWORK! : '无法连接服务器，请检查网络后重试', 0);
  }

  opts.onResponse?.(res);
  if (res.status === 204) return undefined as T;

  let payload: unknown = null;
  const text = await res.text().catch(() => '');
  if (text) {
    try {
      payload = JSON.parse(text);
    } catch {
      payload = null;
    }
  }

  if (!res.ok) {
    const err = (payload as ApiError | null)?.error;
    const code = err?.code ?? `HTTP_${res.status}`;
    throw new ApiRequestError(code, describeError(code, err?.message), res.status);
  }
  return payload as T;
}

/** 表单里的邮箱格式（前后端都校验一遍；前端只是为了即时反馈）。 */
export const isValidEmail = (email: string): boolean => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim());

export const PASSWORD_MIN_LENGTH = 8;

export interface RegisterInput {
  inviteCode: string;
  email: string;
  password: string;
  confirmPassword: string;
}

export interface LoginInput {
  email: string;
  password: string;
}

export interface FieldErrors {
  inviteCode?: string;
  email?: string;
  password?: string;
  confirmPassword?: string;
}

/**
 * 注册表单的前端校验（issue 要求：邮箱格式、密码 ≥ 8 位、两次一致）。
 * 返回每个字段的错误文案；空对象表示通过。
 */
const FORM_TEXT = {
  zh: {
    inviteRequired: '请填写邀请码',
    emailRequired: '请填写邮箱',
    emailInvalid: '邮箱格式不正确',
    passwordRequired: '请填写密码',
    passwordShort: (n: number) => `密码至少 ${n} 位`,
    confirmRequired: '请再输入一次密码',
    confirmMismatch: '两次输入的密码不一致',
  },
  en: {
    inviteRequired: 'Enter your invite code',
    emailRequired: 'Enter your email',
    emailInvalid: 'That email address does not look right',
    passwordRequired: 'Enter your password',
    passwordShort: (n: number) => `Password must be at least ${n} characters`,
    confirmRequired: 'Enter your password again',
    confirmMismatch: 'The passwords do not match',
  },
} as const;

export function validateRegisterForm(input: RegisterInput, lang: Lang = readLang()): FieldErrors {
  const t = FORM_TEXT[lang];
  const errors: FieldErrors = {};
  if (input.inviteCode.trim() === '') errors.inviteCode = t.inviteRequired;
  if (input.email.trim() === '') errors.email = t.emailRequired;
  else if (!isValidEmail(input.email)) errors.email = t.emailInvalid;
  if (input.password === '') errors.password = t.passwordRequired;
  else if (input.password.length < PASSWORD_MIN_LENGTH) errors.password = t.passwordShort(PASSWORD_MIN_LENGTH);
  if (input.confirmPassword === '') errors.confirmPassword = t.confirmRequired;
  else if (input.confirmPassword !== input.password) errors.confirmPassword = t.confirmMismatch;
  return errors;
}

export function validateLoginForm(input: LoginInput, lang: Lang = readLang()): FieldErrors {
  const t = FORM_TEXT[lang];
  const errors: FieldErrors = {};
  if (input.email.trim() === '') errors.email = t.emailRequired;
  else if (!isValidEmail(input.email)) errors.email = t.emailInvalid;
  if (input.password === '') errors.password = t.passwordRequired;
  return errors;
}

/** 对话回合（#43）：202 里带回，前端只用 id 订阅流式回复。 */
export interface ChatTurnRef {
  id: string;
  conversationId: string;
}

/** issue #82：记忆响应（与 CONTRACTS §7.1 一致）。 */
export interface MemoryResponse {
  settings: MemorySettings;
  memories: UserMemory[];
  maxMemories: number;
}

// ---------- 业务接口 ----------

export const api = {
  login: (input: LoginInput) => request<AuthUserResponse>('/api/auth/login', { method: 'POST', body: input }),
  register: (input: { inviteCode: string; email: string; password: string }) =>
    request<AuthUserResponse>('/api/auth/register', { method: 'POST', body: input }),
  logout: () => request<void>('/api/auth/logout', { method: 'POST' }),
  me: () => request<AuthUserResponse>('/api/me'),
  conversations: (signal?: AbortSignal) => request<{ conversations: Conversation[] }>('/api/conversations', { signal }),
  // issue #82：新建会话可带 incognito（无痕：不读不写记忆、不被搜索）
  // 注意：非无痕时请求体里**不带** incognito 字段（老行为不变，测试与后端都按这个口径）。
  createConversation: (title: string, incognito?: boolean) =>
    request<{ conversation: Conversation }>('/api/conversations', {
      method: 'POST',
      body: incognito ? { title, incognito: true } : { title },
    }),
  renameConversation: (id: string, title: string) =>
    request<{ conversation: Conversation }>(`/api/conversations/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: { title },
    }),
  /** issue #82：记忆列表 + 两个开关。 */
  memory: () => request<MemoryResponse>('/api/memory'),
  updateMemorySettings: (patch: { memoryEnabled?: boolean; chatSearchEnabled?: boolean }) =>
    request<{ settings: MemorySettings }>('/api/memory/settings', { method: 'PUT', body: patch }),
  deleteMemory: (id: number) => request<void>(`/api/memory/${encodeURIComponent(String(id))}`, { method: 'DELETE' }),
  clearMemories: () => request<void>('/api/memory', { method: 'DELETE' }),
  conversation: async (id: string, signal?: AbortSignal): Promise<ConversationDetail> => {
    let fetchedAt = Date.now();
    const detail = await request<ConversationDetail>(`/api/conversations/${encodeURIComponent(id)}`, {
      signal,
      onResponse: (response) => {
        const serverTime = Date.parse(response.headers.get('date') ?? '');
        if (Number.isFinite(serverTime)) fetchedAt = serverTime;
      },
    });
    return { ...detail, fetchedAt };
  },
  deleteConversation: (id: string) =>
    request<void>(`/api/conversations/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  // taskType 可选：不传 = 普通对话，由模型决定要不要动手（#43）；传了 = 用户明确要这类产物。
  // uploadIds（2026-12）：先经 POST /api/uploads 预签名直传，发送时只带 id；没有附件时不带这个字段。
  // replaceMessageId（3.15.3）：编辑最后一条消息时带上，服务端删掉它和之后的回复，用新内容取代。
  submitMessage: (id: string, text: string, taskType?: TaskType, uploadIds?: string[], replaceMessageId?: number) =>
    request<{ message: Message; task?: Task; turn?: ChatTurnRef }>(`/api/conversations/${encodeURIComponent(id)}/messages`, {
      method: 'POST',
      body: {
        text,
        ...(taskType ? { taskType } : {}),
        ...(uploadIds && uploadIds.length ? { uploadIds } : {}),
        ...(replaceMessageId !== undefined ? { replaceMessageId: String(replaceMessageId) } : {}),
      },
    }),
  task: (id: string, signal?: AbortSignal) =>
    request<{ task: Task }>(`/api/tasks/${encodeURIComponent(id)}`, { signal }),
  // 排队位置（#84）：只有数字，不含别人任务的任何内容；不在排队时 position 为 null
  queuePosition: (id: string, signal?: AbortSignal) =>
    request<QueuePosition>(`/api/tasks/${encodeURIComponent(id)}/queue`, { signal }),
  cancelTask: (id: string) =>
    request<{ task: Task }>(`/api/tasks/${encodeURIComponent(id)}/cancel`, { method: 'POST' }),
};
