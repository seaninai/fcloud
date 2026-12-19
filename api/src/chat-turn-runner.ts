// 对话回合执行器（issue #43）：接住 HTTP 202 之后在后台跑一次轻量回合。
//
// 一次回合的完整流程：
//   1. 发 text 事件（流式 delta）到 `progress:<turnId>`
//   2. 模型调了 build → 建 task（复用 conversations.ts 的建任务逻辑）+ 入队，taskId 记进 turn
//   3. 写一条 assistant `text` 消息（完整回复）
//   4. 发 done 事件（带 taskId，前端据此去订阅任务的进度）
//
// 全程不碰沙箱：只看/写 MySQL、Redis、RabbitMQ，所以能做「秒回」。
import { REDIS_KEYS, taskMessage, tokensPerUserExpiryEpoch } from '@fcloud/shared';
import type { AskUserPrompt, BuildType, ChatTurn, TurnToolEvent } from '@fcloud/shared';
import type { FastifyBaseLogger } from 'fastify';
import type { Redis } from 'ioredis';
import type { Pool, RowDataPacket } from 'mysql2/promise';
import { ulid } from 'ulid';
import { ChatLlmError, type ChatMessage, type ToolCallOutcome, type ToolName } from './chat-llm.js';
import { EARLIER_IMAGE_WINDOW_MESSAGES, resolveChatAttachments, type ChatUploadsDeps } from './chat-attachments.js';
import { ATTACHMENTS_ANCHOR, buildAnnouncement, createTurnEmitter, historyEntries, isContinueInstruction, runTurn, type ToolSource } from './chat-turn.js';
import { extractMemories, recentUserTexts, rememberedFooter, shouldExtractMemory } from './memory-extract.js';
import { budgetHistory, historyBudget } from './history-budget.js';
import { defaultUserLimits, readUserLimits } from './user-limits.js';
import { buildUserProfile, formatSearchHits } from './memory-profile.js';
import { detectSensitive } from './memory-sensitive.js';
import {
  forgetMemory,
  isIncognitoConversation,
  loadProfileInputs,
  readMemorySettings,
  rememberMemory,
  searchPastChats,
  MEMORY_CONTENT_MAX_CHARS,
  MEMORY_TOPIC_MAX_CHARS,
} from './memory-store.js';
import { reserveRunning, releaseRunning } from './quotas.js';
import { publishTask } from './task-publisher.js';
import { canUseChatSearch, createChatWebUsage, runChatWebTool } from './chat-web-tools.js';
import type { FetchLike, LookupLike } from '@fcloud/web-tools';

/** 3.5.1：对话排队等模型时显示的一行（模型套餐同时只允许 10 个请求）。 */
export const CHAT_QUEUE_NOTICE = '模型繁忙，排队中…';
import { clearTurnActive } from './turn-active.js';
import type { ReasoningEffort } from '@fcloud/shared';

export interface TurnJob {
  turnId: string;
  conversationId: string;
  messageId: string;
  userId: number;
  text: string;
  /** 这条用户消息附带的附件 id（2026-12 视觉输入）。消息库里只存 id，回合里再查表签名。 */
  uploadIds?: string[];
  taskTypeHint?: BuildType;
}

export interface TurnRunnerOptions {
  mysql: Pool;
  redis: Redis;
  amqpUrl: string;
  llm: {
    baseUrl: string;
    apiKey: string;
    model: string;
    maxOutputTokens: number;
    silenceTimeoutMs?: number;
    timeoutMs?: number;
    /** 3.16 对话思考强度；null / 不传 = 模型默认。 */
    reasoningEffort?: ReasoningEffort | null;
  };
  /** 全站每日 token 上限（总闸，与 worker 同一个 key，超了对话回合也不再调模型）。 */
  dailyTokenBudget: number;
  /** 单个用户每日 token 额度（issue #77；不传则不做用户级限制，只受全站总闸约束）。 */
  dailyTokenBudgetPerUser?: number;
  /**
   * 历史预算（issue #74）：上下文窗口与「历史最多占窗口的几成」。
   * 不传就用默认（200_000 × 0.5 = 100_000 估算 token）。
   */
  context?: { contextWindow?: number; historyBudgetRatio?: number };
  /** review 意见 4：e2e 用脚本化假模型（只有 NODE_ENV=test 且 LLM_PROVIDER=fake 时才为 true）。 */
  fakeLlm?: boolean;
  /** 联网搜索第三方兜底（WEB_SEARCH_360，默认 false）。 */
  webSearch?: { thirdPartyFallback?: boolean; fetchImpl?: FetchLike; lookup?: LookupLike };
  /**
   * 聊天视觉输入（2026-12）：按 uploadIds 查 uploads 表 + 签预签名 GET。
   * 不传 / signer=null（没配 S3）时只走文字，不崩。
   */
  uploads?: ChatUploadsDeps | null;
  /** 兼容旧调用；线上保护由 chat-llm 的静默看门狗（CHAT_SILENCE_TIMEOUT_MS，默认 180s）负责。 */
  timeoutMs?: number;
}

/**
 * 3.24.1：这个会话里上一个任务是不是没做完（失败 / 被取消 / 还在跑但用户拿到的成果不完整）。
 *
 * 用途：用户说「继续」时，如果上一轮确实没交出东西，就必须让模型真的调工具重开任务，
 * 而不是回一句「这次直接重新生成」。查不到任务（新会话 / 从没发起过）返回 false。
 * 查询失败不影响回合（当作没有上一个任务）。
 */
export async function previousTaskUnfinished(mysql: Pool, conversationId: string): Promise<boolean> {
  try {
    const [rows] = await mysql.execute<RowDataPacket[]>(`
      SELECT status FROM tasks WHERE conversation_id = ? ORDER BY created_at DESC, id DESC LIMIT 1
    `, [conversationId]);
    const status = rows[0]?.status;
    if (typeof status !== 'string') return false;
    // 只认失败 / 取消：queued / running 时再强制 build 会开出重复任务（不幂等）。
    return status === 'failed' || status === 'canceled';
  } catch {
    return false;
  }
}

/**
 * 3.24.1：这一轮要不要「强制调工具」——用户这句是续做短指令，而且上一个任务没做完。
 * 抽成函数是为了让单测直接验证生产逻辑（runner 里的真实调用与这里一致）。
 */
export function shouldRequireToolCall(text: string, previousUnfinished: boolean): boolean {
  return previousUnfinished && isContinueInstruction(text);
}

/** 取会话历史（这个会话里本回合之前的消息）。 */
async function readHistory(mysql: Pool, conversationId: string, userId: number): Promise<Array<{ role: string; content: unknown }>> {
  const [rows] = await mysql.execute<RowDataPacket[]>(`
    SELECT role, content FROM messages
    WHERE conversation_id = ? ORDER BY id
  `, [conversationId]);
  void userId;
  return rows.map((r) => ({ role: String(r.role), content: r.content }));
}

/**
 * 3.7.0：本会话最近几条附件消息里的 uploadIds（新的在前）。
 * 给追问用：用户上一条传了 PDF，这一条问「第二段什么意思」，模型还要能看到内容。
 * 查询失败不影响回合（返回空）。
 */
export async function readEarlierUploadIds(mysql: Pool, conversationId: string): Promise<string[]> {
  try {
    const [rows] = await mysql.execute<RowDataPacket[]>(`
      SELECT content FROM messages
      WHERE conversation_id = ? AND JSON_UNQUOTE(JSON_EXTRACT(content, '$.type')) = 'uploads'
      ORDER BY id DESC LIMIT 6
    `, [conversationId]);
    const ids: string[] = [];
    for (const row of rows) {
      const content = typeof row.content === 'string' ? JSON.parse(row.content) as unknown : row.content;
      // 窗口按全部消息数（不只数附件消息），再在窗口里挑附件消息：否则 20 轮前的图也会被翻出来。
      if ((content as { type?: unknown } | null)?.type !== 'uploads') continue;
      const list = (content as { uploadIds?: unknown } | null)?.uploadIds;
      if (Array.isArray(list)) for (const id of list) if (typeof id === 'string') ids.push(id);
    }
    return ids;
  } catch {
    return [];
  }
}

/**
 * 2026-12 多轮图片上下文：窗口内**前面消息里**的图片 uploadId（由近到远，最多 EARLIER_IMAGE_MAX 个）。
 *
 * 线上两个真实场景：
 *   ① 用户传了 4 张作业照片，下一条说「不用做文件，直接写出答案」——图片只在第一条消息里发过，
 *      第二回合的请求里根本没有 image_url，模型于是回「图片没有传上来，我看不到」；
 *   ② 第 1 轮发图 A（「这是要求」），第 2 轮再发图 B（「这是模板，按刚才的要求做」）——只补
 *      「最近一条带图消息」的话图 A 会被丢掉，模型只看得到 B。
 *
 * 所以这里在窗口里把**所有**附件消息的图都收上来（由近到远、去重），由 resolveChatAttachments
 * 按「本轮新图优先占名额、剩余名额补历史图」合并，并在 note 里标清每张图的出处。
 * 窗口只需盖住连续两三轮传图；再往前的图不再重发（每张约 1k token）。
 * 查询失败不影响回合（返回空）。
 */
export async function readEarlierImageUploadIds(mysql: Pool, conversationId: string, currentUploadIds: string[] = []): Promise<string[]> {
  const current = new Set(currentUploadIds.map((id) => id.trim()).filter(Boolean));
  try {
    const [rows] = await mysql.execute<RowDataPacket[]>(`
      SELECT content FROM messages
      WHERE conversation_id = ?
      ORDER BY id DESC LIMIT ${EARLIER_IMAGE_WINDOW_MESSAGES}
    `, [conversationId]);
    // 窗口内从新到旧逐条收集所有非本轮 uploadIds（此处尚不知 content_type，不能按 EARLIER_IMAGE_MAX 提前截断，
    // 否则前面消息里的 PDF/Word 附件会把更早的图片挤出候选池）。
    const ids: string[] = [];
    for (const row of rows) {
      const content = typeof row.content === 'string' ? JSON.parse(row.content) as unknown : row.content;
      // 窗口按全部消息数（不只数附件消息），再在窗口里挑附件消息：否则 20 轮前的图也会被翻出来。
      if ((content as { type?: unknown } | null)?.type !== 'uploads') continue;
      const list = (content as { uploadIds?: unknown } | null)?.uploadIds;
      if (!Array.isArray(list)) continue;
      for (const id of list) {
        if (typeof id !== 'string') continue;
        const trimmed = id.trim();
        if (trimmed === '' || current.has(trimmed) || ids.includes(trimmed)) continue;
        ids.push(trimmed);
      }
    }
    return ids;
  } catch {
    return [];
  }
}

/**
 * 读出历史并按预算裁剪（issue #74）。
 *
 * 原来这里是「全量读出、全量发给模型」——会话聊久了就超上下文。现在：
 *   读 → 去掉本轮那条用户消息（提交时已落库）→ 按估算 token 裁到预算，
 *   被截掉的较早轮次换成一条确定性摘要（不调模型，见 history-budget.ts）。
 *
 * 注意顺序：**先去掉本轮消息、再裁预算**，否则本轮那条会被当成历史的一部分。
 */
export async function readHistoryForTurn(
  opts: TurnRunnerOptions,
  job: TurnJob,
): Promise<{
  history: ChatMessage[];
  dropped: number;
  tokensBefore: number;
  tokensAfter: number;
}> {
  const entries = historyEntries(await readHistory(opts.mysql, job.conversationId, job.userId));
  const trimmed = trimLastUserEntries(entries, job.text);
  const budget = historyBudget(opts.context?.contextWindow, opts.context?.historyBudgetRatio);
  const result = budgetHistory(trimmed, { budgetTokens: budget });
  return {
    history: result.messages,
    dropped: result.dropped,
    tokensBefore: result.tokensBefore,
    tokensAfter: result.tokensAfter,
  };
}

/**
 * 写一条 assistant 消息（对话回合的完整回复）。
 * thought：结束时的思考快照，只为刷新后还能看到 Thought 行（和桌面端一样）；
 * historyToChatMessages 只取 text，所以它不会进模型上下文。
 * sources（issue #82）：本轮用到的记忆 / 过去对话，前端据此显示「已用记忆」。
 */
async function insertAssistantText(
  mysql: Pool,
  conversationId: string,
  text: string,
  thought?: { ms: number; text: string },
  sources?: ToolSource[],
  toolEvents?: TurnToolEvent[],
  ask?: AskUserPrompt | null,
): Promise<void> {
  const content: Record<string, unknown> = { type: 'text', text };
  if (ask) content.ask = ask;
  if (thought) content.thought = thought;
  if (sources && sources.length > 0) content.sources = sources;
  if (toolEvents && toolEvents.length > 0) content.toolEvents = toolEvents;
  await mysql.execute(`
    INSERT INTO messages (conversation_id, task_id, role, content, created_at)
    VALUES (?, NULL, 'assistant', ?, UTC_TIMESTAMP(3))
  `, [conversationId, JSON.stringify(content)]);
  await mysql.execute('UPDATE conversations SET updated_at = UTC_TIMESTAMP(3) WHERE id = ?', [conversationId]);
}

/**
 * 回复正文是否已经原样包含这个问题。
 * 3.22：问题显示在卡片里（前端会从正文里去掉它），所以只要正文里没有原句就追加进存库的正文，
 * 保证回答过的旧消息和模型下一轮的历史里都能看到问了什么。
 */
export function askAlreadyInReply(reply: string, question: string): boolean {
  return reply !== '' && reply.includes(question);
}

/**
 * 建一个任务并把**本轮用户消息**挂到它上面（模型调了 build 时）。
 *
 * review 意见 2：必须复用直接路径的原子配额检查（同一个 running 集合 + maxRunningPerUser），
 * 否则用户连发几句「帮我做个网站」就能同时起任意多个沙箱。
 * 超额时不建任务，由调用方回一句人话。
 *
 * review 意见 3：建完要把本轮用户消息的 task_id 更新成新任务，否则任务在会话里是孤儿，
 * 前端挂不上成果卡。
 */
async function createTaskForBuild(
  opts: TurnRunnerOptions,
  job: TurnJob,
  build: { type: BuildType; brief: string },
  log: FastifyBaseLogger,
): Promise<{ taskId: string } | { quotaExceeded: true }> {
  // 并发配额：先按 MySQL 活动任务数校准，再原子 INCR（频率已在 POST /messages 时计过，这里不再计）。
  // 上限优先读该用户的覆盖（users.max_running），NULL 时回落全站默认。
  const [countRows] = await opts.mysql.execute<RowDataPacket[]>(
    "SELECT COUNT(*) AS active FROM tasks WHERE user_id = ? AND status IN ('queued','running','verifying')",
    [job.userId],
  );
  const activeTasks = Number((countRows as RowDataPacket[])[0]!.active ?? 0);
  const limits = await readUserLimits(opts.mysql, job.userId, defaultUserLimits(opts.dailyTokenBudgetPerUser ?? Number.POSITIVE_INFINITY));
  const reservation = await reserveRunning(opts.redis, job.userId, activeTasks, limits.maxRunning);
  if (reservation === 'TOO_MANY_RUNNING') return { quotaExceeded: true };

  const taskId = ulid().toLowerCase();
  try {
    await opts.mysql.execute(`
      INSERT INTO tasks (id, conversation_id, user_id, type, status, prompt, attempt, created_at, updated_at)
      VALUES (?, ?, ?, ?, 'queued', ?, 1, UTC_TIMESTAMP(3), UTC_TIMESTAMP(3))
    `, [taskId, job.conversationId, job.userId, build.type, build.brief]);
    // review 意见 3：把本轮用户消息挂到新任务上（原来一直是 NULL → 任务成孤儿）
    await opts.mysql.execute('UPDATE messages SET task_id = ? WHERE id = ?', [taskId, job.messageId]);
    await opts.mysql.execute('UPDATE conversations SET updated_at = UTC_TIMESTAMP(3) WHERE id = ?', [job.conversationId]);
    await publishTask(opts.amqpUrl, taskMessage(taskId, build.type, 1));
  } catch (e) {
    // 建任务/入队失败：回滚任务行 + 释放刚占的配额（否则这个槽位永远占着）
    await opts.mysql.execute(`
      UPDATE tasks SET status = 'failed', error = '任务未能入队', finished_at = UTC_TIMESTAMP(3)
      WHERE id = ? AND status = 'queued'
    `, [taskId]);
    await releaseRunning(opts.redis, job.userId, activeTasks);
    log.error({ taskId }, 'Failed to enqueue the built task');
    throw e instanceof Error ? e : new Error(String(e));
  }
  return { taskId };
}

/** 记忆相关的上下文（issue #82）：一轮对话能用哪些记忆工具、注入什么段。 */
export interface MemoryContext {
  /** 用户开了「生成并使用记忆」且本会话不是无痕 → 注入记忆、允许 remember/forget。 */
  injectMemory: boolean;
  /** 用户开了「搜索过去对话」且本会话不是无痕 → 允许 search_past_chats。 */
  allowSearch: boolean;
  /** 已拼好的「关于这个用户」段（没有可注入内容时为 null）。 */
  userProfile: string | null;
}

/**
 * 算出一轮对话的记忆上下文（issue #82 第 1 条）。
 *
 * 规则（与 ChatGPT / Claude 一致）：
 *   - 无痕会话：**不读**（不注入）**不写**（不给 remember/forget）**不被搜**（不给 search 工具）
 *   - users.memory_enabled = 0：不注入记忆，也不给 remember/forget
 *   - users.chat_search_enabled = 0：不给 search_past_chats，但注入记忆照旧
 *
 * 使用画像（tasks 统计）与记忆分开：画像本身不是记忆，但开关关闭时也一律不注入
 * （用户关掉记忆是「别拿我的历史来个性化」，画像也算个性化）。
 */
export async function buildMemoryContext(
  mysql: Pool,
  input: { userId: number; conversationId: string },
): Promise<MemoryContext> {
  const [settings, incognito] = await Promise.all([
    readMemorySettings(mysql, input.userId),
    isIncognitoConversation(mysql, input.conversationId, input.userId),
  ]);

  // 用户不存在 / 会话不存在（理论上不会发生）：按「不注入」处理，不抛错
  if (!settings || incognito === null || incognito) {
    return { injectMemory: false, allowSearch: false, userProfile: null };
  }

  const { entries, profile } = await loadProfileInputs(mysql, input.userId, {
    memoryEnabled: settings.memoryEnabled,
  });
  const userProfile = settings.memoryEnabled ? buildUserProfile(entries, profile) : null;
  return { injectMemory: settings.memoryEnabled, allowSearch: settings.chatSearchEnabled, userProfile };
}

/** 一轮对话可用的工具列表（issue #82；联网工具 2026-12 加入，保守限额）。 */
export function memoryToolsFor(ctx: MemoryContext): ToolName[] {
  const tools: ToolName[] = ['build'];
  if (ctx.injectMemory) tools.push('remember', 'forget');
  if (ctx.allowSearch) tools.push('search_past_chats');
  return tools;
}

/** 聊天侧完整工具列表：记忆工具 + 联网工具（联网不依赖记忆开关）。 */
export function chatToolsFor(ctx: MemoryContext): ToolName[] {
  return [...memoryToolsFor(ctx), 'web_search', 'web_fetch', 'ask_user'];
}

/**
 * 执行一次非 build 的工具调用（issue #82）。
 *
 * 返回 { ok, text, sources }：
 *   - remember / forget：text 是给模型看的一句话结果（不回灌，只用于日志），sources 是受影响的记忆
 *   - search_past_chats：text 是要回灌给模型的检索结果
 *
 * 敏感信息在这里被拒（第一道正则）；提示词是第二道。
 */
export async function runMemoryTool(
  mysql: Pool,
  input: { userId: number; conversationId: string; ctx: MemoryContext },
  call: ToolCallOutcome,
  log?: FastifyBaseLogger,
): Promise<{ ok: boolean; text: string; sources?: ToolSource[] }> {
  const { userId, conversationId } = input;

  if (call.name === 'remember') {
    if (!input.ctx.injectMemory) return { ok: false, text: '（记忆功能已关闭，没有记录）' };
    const topic = call.call.topic.trim().slice(0, MEMORY_TOPIC_MAX_CHARS) || '其他';
    const content = call.call.content.trim().slice(0, MEMORY_CONTENT_MAX_CHARS);
    if (content === '') return { ok: false, text: '（内容为空，没有记录）' };
    // 第一道：应用侧正则。命中就拒，并明确告诉模型别换写法再试。
    const sensitive = detectSensitive(`${topic} ${content}`);
    if (sensitive) {
      log?.info({ turnId: conversationId, kind: sensitive.kind }, 'Rejected memory: sensitive content');
      return { ok: false, text: `（没有记录：${sensitive.reason}，这类信息不会写进长期记忆。不要换个说法再试。）` };
    }
    const result = await rememberMemory(mysql, { userId, topic, content, sourceConversationId: conversationId });
    if (result.action === 'limit') {
      return { ok: false, text: '（没有记录：记忆已满 50 条，请先在设置里删掉一些或合并同主题条目）' };
    }
    return {
      ok: true,
      text: result.action === 'updated' ? `已更新记忆：${topic}` : `已记住：${topic}`,
      sources: [{ kind: 'memory', id: result.memory.id, topic }],
    };
  }

  if (call.name === 'forget') {
    if (!input.ctx.injectMemory) return { ok: false, text: '（记忆功能已关闭）' };
    const removed = await forgetMemory(mysql, {
      userId,
      ...('id' in call.call && call.call.id !== undefined ? { id: call.call.id } : {}),
      ...('keyword' in call.call && call.call.keyword !== undefined ? { keyword: call.call.keyword } : {}),
    });
    return { ok: removed > 0, text: removed > 0 ? `已忘掉 ${removed} 条记忆` : '没有找到要忘掉的记忆' };
  }

  if (call.name === 'search_past_chats') {
    if (!input.ctx.allowSearch) return { ok: false, text: '（搜索过去对话已关闭，没有检索）' };
    const hits = await searchPastChats(mysql, {
      userId,
      query: call.call.query,
      // 不搜当前会话（当前会话的内容模型已经看得到）
      excludeConversationId: conversationId,
    });
    log?.info({ turnId: conversationId, hits: hits.length }, 'Searched past chats');
    return {
      ok: true,
      text: formatSearchHits(hits),
      sources: hits.map((h): ToolSource => ({ kind: 'chat', conversationId: h.conversationId, title: h.title })),
    };
  }

  // build 走 createTaskForBuild，不在这里处理
  return { ok: false, text: '' };
}

const CREDENTIAL_PARAM = /^(?:x-amz-|x-goog-)|^(?:auth(?:orization)?|code|credential|client[_-]?(?:assertion|secret)|(?:api|access|secret)[_-]?key|jwt|sig(?:nature)?|key|password|secret|(?:(?:access|refresh|id|session)[_-]?)?token)$/i;

/** 工具历史会跨刷新保留，遇到凭据或敏感值时整条参数省略。 */
/** 3.24：主回复结束后，最多再等记忆提取多久（毫秒）。超时也会照样写库，只是不显示在这条回复下。 */
export const MEMORY_SIDECAR_WAIT_MS = 6000;

/** 记忆工具在过程里显示的结果（固定文案，不含主题 / 内容）。 */
export const MEMORY_TOOL_OUTCOME = {
  remember: { ok: '已记住 1 条（可在设置 → 记忆里查看）', fail: '没有记录' },
  forget: { ok: '已删除', fail: '没有找到要删的记忆' },
} as const;

function toolEventTarget(name: ToolName, target: string | undefined): string | undefined {
  if (!target || detectSensitive(target) || /\bBearer\s+\S+/i.test(target)) return undefined;
  const urls = name === 'web_fetch' ? [target] : target.match(/https?:\/\/[^\s]+/gi) ?? [];
  for (const raw of urls) {
    try {
      const url = new URL(/^[a-z][a-z\d+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`);
      const fragmentParams = new URLSearchParams(url.hash.slice(1));
      if (url.username || url.password || detectSensitive(decodeURIComponent(raw)) ||
          [...url.searchParams.keys(), ...fragmentParams.keys()].some((key) => CREDENTIAL_PARAM.test(key))) return undefined;
    } catch {
      return undefined;
    }
  }
  return name === 'build' ? Array.from(target).slice(0, 60).join('') : target;
}

export async function executeTurn(opts: TurnRunnerOptions, job: TurnJob, log: FastifyBaseLogger): Promise<ChatTurn> {
  // submit 已发出第 1 条 status 事件，这里从 2 接着编号（否则 seq 重复，前端会漏事件）
  const emitter = createTurnEmitter(job.turnId, opts.redis, 1);
  let queueNoticeSent = false;
  const startedAt = Date.now();

  let reply = '';
  let build: { type: BuildType; brief: string } | null = null;
  let usage = { promptTokens: 0, completionTokens: 0 };
  let taskId: string | null = null;
  let error: string | null = null;
  const webUsage = createChatWebUsage();
  const toolEvents: TurnToolEvent[] = [];
  let assistantWriteStarted = false;

  async function runTimedTool<T extends { ok: boolean }>(
    name: ToolName, rawTarget: string | undefined, run: () => Promise<T>, outcome?: (ok: boolean) => string,
  ): Promise<T> {
    let target = toolEventTarget(name, rawTarget);
    const started = Date.now();
    let ok = false;
    try {
      const result = await run();
      ok = result.ok;
      return result;
    } finally {
      if (outcome) target = outcome(ok);
      // 发事件失败不能影响工具结果：finally 里抛出会覆盖 try 的 return，异常冒泡到下面的
      // catch 会把整轮判 failed —— 工具明明成功了，用户却看到「回复失败」。
      // Redis 抖动（连接重置）是真实发生过的，这里只降级成一条 warn。
      try {
        toolEvents.push(await emitter.tool({
          name, summary: target ? `${name} ${target}` : name, ok, durationMs: Math.max(0, Date.now() - started),
          ...(target ? { target } : {}),
        }));
      } catch {
        log.warn({ turnId: job.turnId, tool: name }, 'Could not publish chat tool event');
      }
    }
  }

  try {
    // review 小项 4：每日 token 上限对对话回合也生效（同一个 tokens:<date> key）
    // issue #77：全站总闸与**该用户**额度任一命中即不再调模型。
    // 每用户额度优先读 users.daily_token_budget 的覆盖，NULL 回落全站默认。
    const limits = await readUserLimits(
      opts.mysql,
      job.userId,
      defaultUserLimits(opts.dailyTokenBudgetPerUser ?? Number.POSITIVE_INFINITY),
    );
    if (
      await overBudgetFor(opts.redis, {
        userId: job.userId,
        globalLimit: opts.dailyTokenBudget,
        userLimit: limits.dailyTokenBudget,
      })
    ) {
      reply = '今天的额度用完了，明天再来吧。';
      await emitter.text(reply);
      await insertAssistantText(opts.mysql, job.conversationId, reply);
      await emitter.done('done', null);
      return {
        id: job.turnId,
        conversationId: job.conversationId,
        messageId: job.messageId,
        status: 'done',
        taskId: null,
        reply,
        error: null,
        tokensIn: 0,
        tokensOut: 0,
        createdAt: new Date(startedAt).toISOString(),
      };
    }

    let finalThought: { ms: number; text: string } | undefined;
    // issue #82：无痕 / 开关关闭时不注入、也不给记忆工具。
    const memoryContext = await buildMemoryContext(opts.mysql, {
      userId: job.userId,
      conversationId: job.conversationId,
    });
    // issue #74：历史按预算裁剪（较早轮次换成确定性摘要），不再全量发给模型。
    // 注意本轮用户消息在提交时已落库，readHistoryForTurn 里会先去掉它，避免重复。
    // 2026-12 视觉输入：同时解析本轮的 uploadIds（查 uploads 表 → 签预签名 GET）。
    // 两件事互不依赖，并行做；附件失败不影响文字回合。
    const [historyResult, attachments] = await Promise.all([
      readHistoryForTurn(opts, job),
      (async () => resolveChatAttachments({
        uploads: opts.uploads ?? null,
        userId: job.userId,
        uploadIds: job.uploadIds ?? [],
        // 3.7.0：之前消息里的文档也带上（只在配了 reader 时才查）
        earlierUploadIds: opts.uploads?.reader ? await readEarlierUploadIds(opts.mysql, job.conversationId) : [],
        // 2026-12 多轮图片上下文：**不论本轮有没有图**都去历史里找图（本轮图优先占名额，
        // 剩余名额由 resolveChatAttachments 按由近到远补）。只在「本轮一张图都没有」时才补，
        // 会让「第 1 轮发要求图、第 2 轮发模板图」直接丢掉第 1 轮那张。
        earlierImageUploadIds: await readEarlierImageUploadIds(opts.mysql, job.conversationId, job.uploadIds ?? []),
        log,
      }))(),
    ]);
    if (historyResult.dropped > 0) {
      log.info(
        {
          turnId: job.turnId,
          dropped: historyResult.dropped,
          tokensBefore: historyResult.tokensBefore,
          tokensAfter: historyResult.tokensAfter,
        },
        'Chat history trimmed to budget',
      );
    }
    // 只记张数，不记 URL / 文件名（预签名 URL 等同临时凭据）
    if ((job.uploadIds?.length ?? 0) > 0 || attachments.documentCount > 0 || attachments.imageCount > 0) {
      log.info(
        { turnId: job.turnId, requested: job.uploadIds?.length ?? 0, images: attachments.imageCount, earlierImages: attachments.earlierImageCount, documents: attachments.documentCount, pdfFiles: attachments.files.length, skipped: attachments.skippedCount },
        'Chat turn attachments',
      );
    }
    let sources: ToolSource[] = [];
    // 3.24 主动记忆：用户说到自己（且没明确要求「记住」）→ 并行跑一个专门挑记忆的小调用，
    // 主模型这一轮不给 remember，避免同一件事记两遍。见 memory-extract.ts。
    const extractMemory = memoryContext.injectMemory && !opts.fakeLlm && opts.llm.apiKey !== '' && shouldExtractMemory(job.text);
    const rememberedTopics: string[] = [];
    const sidecarSources: ToolSource[] = [];
    let sidecarUsage = { promptTokens: 0, completionTokens: 0 };
    let sidecarLate = false;
    const sidecar = extractMemory
      ? (async () => {
        const { calls, usage: extractUsage } = await extractMemories({ llm: opts.llm }, {
          userTexts: recentUserTexts(historyResult.history, job.text),
          existing: memoryContext.userProfile,
        });
        sidecarUsage = extractUsage;
        const memoryInput = { userId: job.userId, conversationId: job.conversationId, ctx: memoryContext };
        for (const call of calls) {
          const run = () => runMemoryTool(opts.mysql, memoryInput, { name: 'remember', call }, log);
          // 主回复已经结束（超过等待上限）：照样写库，但不再往已结束的回合里发事件
          const result = sidecarLate
            ? await run()
            : await runTimedTool('remember', undefined, run, (ok) => MEMORY_TOOL_OUTCOME.remember[ok ? 'ok' : 'fail']);
          if (result.ok) rememberedTopics.push(call.topic);
          if (result.sources && !sidecarLate) sidecarSources.push(...result.sources);
        }
        log.info({ turnId: job.turnId, picked: calls.length }, 'Memory extraction done');
      })().catch((e: unknown) => {
        log.warn({ turnId: job.turnId, err: String(e).slice(0, 200) }, 'Memory extraction failed');
      })
      : null;
    const turnTools = chatToolsFor(memoryContext).filter((name) => !extractMemory || name !== 'remember');
    // 3.24.1：「继续」而上一轮没做完 → 要求模型真的调工具（不能只回计划）。
    // 放在 runTurn 之前查库：这一个查询失败只当作「没有上一个任务」，不影响回合。
    const requireToolCall = shouldRequireToolCall(job.text, await previousTaskUnfinished(opts.mysql, job.conversationId));
    if (requireToolCall) {
      log.info({ turnId: job.turnId }, 'Continue instruction after an unfinished task: requiring a tool call');
    }
    const outcome = await runTurn(
      { redis: opts.redis, llm: opts.llm, ...(opts.fakeLlm ? { fake: true } : {}) },
      {
        turnId: job.turnId,
        history: historyResult.history,
        userText: job.text,
        ...(attachments.imageCount > 0 || attachments.note || attachments.files.length > 0
          ? { userAttachments: {
            images: attachments.images,
            ...(attachments.note ? { note: attachments.note } : {}),
            ...(attachments.files.length > 0 ? { files: attachments.files } : {}),
          } }
          : {}),
        // 只记网关的错误摘要，不记文件内容
        onFileFallback: (raw) => log.warn({ turnId: job.turnId, raw: raw.slice(0, 200) }, 'PDF file part rejected, retried with text only'),
        taskTypeHint: job.taskTypeHint,
        ...(memoryContext.userProfile ? { userProfile: memoryContext.userProfile } : {}),
        tools: turnTools,
        ...(requireToolCall ? { requireToolCall: true } : {}),
        isToolAvailable: (name) => name !== 'web_search' || canUseChatSearch(webUsage),
        executeTool: (call) => {
          if (call.name === 'web_search' || call.name === 'web_fetch') {
            const target = call.name === 'web_search' ? call.call.query : call.call.url;
            return runTimedTool(call.name, target, () => runChatWebTool(call, webUsage, {
              log,
              thirdPartyFallback: opts.webSearch?.thirdPartyFallback === true,
              ...(opts.webSearch?.fetchImpl ? { fetchImpl: opts.webSearch.fetchImpl } : {}),
              ...(opts.webSearch?.lookup ? { lookup: opts.webSearch.lookup } : {}),
              onActivity: (text) => void emitter.thought({ ms: Date.now() - startedAt, text, live: true, activity: true }),
            }));
          }
          const target = call.name === 'search_past_chats' ? call.call.query : undefined;
          // 3.14.2：remember / forget 的事件只写结果（「已记住 1 条」），不写主题和内容：
          // 事件会存进消息历史，记忆内容只在设置 → 记忆里看。以前只写工具名，界面上显示成「remember remember」。
          const outcome = call.name === 'remember' || call.name === 'forget'
            ? (ok: boolean): string => MEMORY_TOOL_OUTCOME[call.name as 'remember' | 'forget'][ok ? 'ok' : 'fail']
            : undefined;
          return runTimedTool(call.name, target, async () => {
            const result = await runMemoryTool(
              opts.mysql,
              { userId: job.userId, conversationId: job.conversationId, ctx: memoryContext },
              call,
              log,
            );
            if (call.name === 'remember' && result.ok) rememberedTopics.push(call.call.topic);
            return result;
          }, outcome);
        },
        onSources: (next) => {
          sources = next;
        },
        onDelta: (delta) => void emitter.text(delta),
        // 思考链（issue #51）：实时走进度通道；结束快照随回复存进消息（不进模型历史）
        onThought: (data) => {
          if (!data.live) finalThought = { ms: data.ms, text: data.text };
          void emitter.thought(data);
        },
        // 3.5.1 模型调用排队：等了 2 秒以上才显示一行，平时不打扰（一回合只显示一次）
        onQueueWait: () => {
          if (queueNoticeSent) return;
          queueNoticeSent = true;
          void emitter.tool({ name: CHAT_QUEUE_NOTICE, summary: CHAT_QUEUE_NOTICE, ok: true, durationMs: 0 })
            .catch(() => log.warn({ turnId: job.turnId }, 'Could not publish chat queue notice'));
        },
      },
    );
    // 注意：runTurn 内部用静默看门狗（默认 180s 无数据才 abort），这里不再额外计时
    reply = outcome.text;
    build = outcome.build;
    usage = outcome.usage;
    sources = outcome.sources;
    // 3.24：主回复结束后最多再等记忆提取一小会儿，让「已记住」和记忆来源能跟这条回复一起存下
    if (sidecar) {
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([sidecar, new Promise<void>((resolve) => { timer = setTimeout(resolve, MEMORY_SIDECAR_WAIT_MS); })]);
      clearTimeout(timer);
      sidecarLate = true;
      sources = [...sources, ...sidecarSources];
      usage = { promptTokens: usage.promptTokens + sidecarUsage.promptTokens, completionTokens: usage.completionTokens + sidecarUsage.completionTokens };
    }
    // 3.24：回复停在「现在补上：」这种冒号上、而这一轮确实记了东西 → 补一句记了哪些，不让回复看起来断了
    const footer = rememberedFooter(reply, rememberedTopics);
    if (footer) {
      reply = `${reply.trimEnd()}${footer}`;
      await emitter.text(footer);
    }
    // 3.20：模型提了选择题 → 选项存进消息。
    // 3.22：问题由卡片显示，不再流式输出；但存库的正文里要有它（旧消息 / 模型历史用）
    const ask = outcome.ask;
    if (ask) {
      const said = reply.trim();
      if (!askAlreadyInReply(said, ask.question)) reply = said === '' ? ask.question : `${reply}\n\n${ask.question}`;
    }

    if (build) {
      const requestedBuild = build;
      const created = await runTimedTool('build', `${build.type} · ${build.brief}`, async () => {
        const result = await createTaskForBuild(opts, job, requestedBuild, log);
        return { ...result, ok: 'taskId' in result };
      });
      if ('quotaExceeded' in created) {
        // review 意见 2：超额不建任务，回一句人话，done 里 taskId 为 null。
        // 数字用该用户的有效上限（users.max_running 的覆盖，NULL 回落默认），与拒绝口径一致。
        reply = `你已经有 ${limits.maxRunning} 个任务在做，等它们完成再开新的吧。`;
        await emitter.text(reply);
      } else {
        taskId = created.taskId;
        // 模型只调了工具、没说话时补一句，让用户知道已经开工
        if (reply.trim() === '') {
          reply = buildAnnouncement(build.type, build.brief);
          await emitter.text(reply);
        }
      }
    }
    // 兜底：既没建任务、又一句正文都没有（例如模型直接 stop 但内容为空）——
    // 不能静默空回复，给用户一句人话（review 阻塞项）。
    if (reply.trim() === '' && taskId === null) {
      reply = '这次没能生成回复，换个说法再试试。';
      await emitter.text(reply);
    }
    if (reply.trim() !== '') {
      assistantWriteStarted = true;
      await insertAssistantText(opts.mysql, job.conversationId, reply, finalThought, sources, toolEvents, ask);
    }
    // issue #77：全站与用户两个键都记（job.userId 一定有，回合总是属于某个用户）
    await recordTokens(opts.redis, usage, job.userId);
    await emitter.done('done', taskId);
  } catch (e) {
    // 对话层出错（模型挂了/超时）：给用户一句人话，回合标 failed，不重试（重试也修不了网关）
    error = e instanceof ChatLlmError ? e.message : '回复失败，请稍后再试';
    log.warn({ turnId: job.turnId, reason: e instanceof ChatLlmError ? e.message : 'unknown' }, 'Chat turn failed');
    if (!assistantWriteStarted && toolEvents.length > 0) {
      await insertAssistantText(opts.mysql, job.conversationId, reply.trim() ? reply : error, undefined, undefined, toolEvents).catch(() => {
        log.warn({ turnId: job.turnId }, 'Could not save chat tool history');
      });
    }
    try {
      await emitter.done('failed', null, error);
    } catch {
      /* 停止时 Redis 可能已关，忽略 */
    }
  } finally {
    // 回合结束（done / failed；也包括上面的额度早退路径）后清掉 active 指针。
    // compare-and-delete：旧回合删不掉新回合的指针（同一会话并发时后者优先）。
    // 清理失败只 warn——不能让 Redis 抖动改变回合结果；残留指针最多活到 TTL。
    await clearTurnActive(opts.redis, job.conversationId, job.turnId).catch(() => {
      log.warn({ turnId: job.turnId, conversationId: job.conversationId }, 'Could not clear the active turn pointer');
    });
  }

  return {
    id: job.turnId,
    conversationId: job.conversationId,
    messageId: job.messageId,
    status: error ? 'failed' : 'done',
    taskId,
    reply,
    error,
    tokensIn: usage.promptTokens,
    tokensOut: usage.completionTokens,
    createdAt: new Date(startedAt).toISOString(),
  };
}

function isSameUserTurnContent(content: string, text: string): boolean {
  return content === text || content === `${text}\n${ATTACHMENTS_ANCHOR}` || (text === '' && content === ATTACHMENTS_ANCHOR);
}

/** 去掉历史末尾那条与本轮相同的 user 消息（提交时已经写进库了，含带附件锚点的情况）。 */
export function trimLastUser(history: Array<{ role: string; content: string }>, text: string): Array<{ role: 'user' | 'assistant'; content: string }> {
  const out = history as Array<{ role: 'user' | 'assistant'; content: string }>;
  const last = out[out.length - 1];
  if (last && last.role === 'user' && isSameUserTurnContent(last.content, text)) return out.slice(0, -1);
  return out;
}

/**
 * 同 trimLastUser，但保留 `kind`（issue #74：摘要要靠 kind 区分用户原话与任务结果）。
 * 导出以便单测直接覆盖「先进摘要再裁预算」的顺序。
 */
export function trimLastUserEntries<T extends { role: string; content: string }>(entries: T[], text: string): T[] {
  const last = entries[entries.length - 1];
  if (last && last.role === 'user' && isSameUserTurnContent(last.content, text)) return entries.slice(0, -1);
  return entries;
}

/**
 * 记 token：tasks 表之外，对话回合的消耗也要进当日总量（issue #43 第 4 条）。
 *
 * issue #77：同时写**全站**与**该用户**两个键。两个键必须在同一个往返里递增，
 * 否则用户超额了但全站没记上，全站总闸就形同虚设。
 */
export async function recordTokens(
  redis: Redis,
  usage: { promptTokens: number; completionTokens: number },
  userId?: number,
): Promise<void> {
  const total = usage.promptTokens + usage.completionTokens;
  if (total <= 0) return;
  const date = tokenDateKey();
  const keys = [REDIS_KEYS.tokensDaily(date)];
  if (userId !== undefined) keys.push(REDIS_KEYS.tokensDailyPerUser(date, userId));
  // pipeline：一次往返写完两个键（少一次 RTT，且失败时一起失败）
  const pipeline = redis.pipeline();
  for (const key of keys) pipeline.incrby(key, total);
  await pipeline.exec();
  // 用户键带 TTL（次日 UTC 零点 + 1 小时自动过期）；EXPIRE 是幂等的，每次重设也没问题。
  if (userId !== undefined) {
    await redis.expire(REDIS_KEYS.tokensDailyPerUser(date, userId), secondsUntilPerUserExpiry());
  }
}

function tokenDateKey(now: Date = new Date()): string {
  return `${now.getUTCFullYear()}${String(now.getUTCMonth() + 1).padStart(2, '0')}${String(now.getUTCDate()).padStart(2, '0')}`;
}

/** 用户键的 TTL（秒）：到次日 UTC 零点 + 宽限 1 小时（与 shared 的 tokensPerUserExpiryEpoch 同一口径）。 */
function secondsUntilPerUserExpiry(now: Date = new Date()): number {
  return Math.max(1, tokensPerUserExpiryEpoch(now) - Math.floor(now.getTime() / 1000));
}

/**
 * 全站每日 token 上限（review 小项 4）：对话回合也受同一个 key 约束。
 * 超了就不再调模型，回一句人话（和 worker 暂停领任务的口径一致）。
 *
 * issue #77：这只是**总闸**；单个用户还要看 overUserDailyBudget。
 */
export async function overDailyBudget(redis: Redis, limit: number): Promise<boolean> {
  const used = Number((await redis.get(REDIS_KEYS.tokensDaily(tokenDateKey()))) ?? 0);
  return used >= limit;
}

/** 单个用户当日是否已超额（issue #77）。没有记录（键已过期或从未用过）算 0。 */
export async function overUserDailyBudget(redis: Redis, userId: number, limit: number): Promise<boolean> {
  const used = Number((await redis.get(REDIS_KEYS.tokensDailyPerUser(tokenDateKey(), userId))) ?? 0);
  return used >= limit;
}

/**
 * 这个用户现在还能不能继续用（issue #77）：全站总闸与用户额度任一命中即拒绝。
 * api 在「建任务」和「对话回合」两处都用它，保证两条路径口径一致。
 */
export async function overBudgetFor(
  redis: Redis,
  opts: { userId: number; globalLimit: number; userLimit: number },
): Promise<boolean> {
  if (await overDailyBudget(redis, opts.globalLimit)) return true;
  return await overUserDailyBudget(redis, opts.userId, opts.userLimit);
}

/** 后台调度：不阻塞 HTTP 响应。 */
export function scheduleTurn(options: TurnRunnerOptions, log: FastifyBaseLogger, job: TurnJob): void {
  // 不 await：HTTP 已经返回 202，回合在后台跑
  void executeTurn(options, job, log).catch((e: unknown) => {
    log.error({ turnId: job.turnId, error: (e as Error).message }, 'Chat turn runner crashed');
  });
}

