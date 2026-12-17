import { LIMITS, REDIS_KEYS, TASK_TYPES, activityFromTaskStatus, isTerminal, taskMessage } from '@fcloud/shared';
import type { ChatTurn, Conversation, ConversationActivity, Message, Task, TaskType } from '@fcloud/shared';
import type { FastifyBaseLogger, FastifyInstance } from 'fastify';
import type { Redis } from 'ioredis';
import type { Pool, PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { ulid } from 'ulid';
import { authenticatedUser, createAuthHooks } from './auth.js';
import { maybeAutoTitle } from './conversation-title.js';
import { HttpError } from './http-error.js';
import { findOwnedTask, isResourceId, taskColumns, toTask } from './task-data.js';
import type { TaskRow } from './task-data.js';
import { publishTask } from './task-publisher.js';
import { scheduleTurn } from './chat-turn-runner.js';
import { overBudgetFor } from './chat-turn-runner.js';
import { createTurnEmitter } from './chat-turn.js';
import type { ChatUploadsDeps } from './chat-attachments.js';
import { recordTurnOwner } from './turn-events.js';
import { assertUploadsOwned } from './uploads.js';
import { forgetTurnActive, markTurnActive, readActiveTurnId } from './turn-active.js';
import { defaultUserLimits, readUserLimits } from './user-limits.js';
import type { EffectiveUserLimits } from './user-limits.js';
import type { FetchLike } from '@fcloud/web-tools';
import { safeId } from './users.js';
import type { ReasoningEffort } from '@fcloud/shared';

export interface ConversationOptions {
  mysql: Pool;
  redis: Redis;
  amqpUrl: string;
  /** issue #43：对话回合用的轻量 LLM 配置（缺失时对话回合返回一句人话错误）。 */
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
  /** 全站每日 token 上限（总闸，与 worker 同一个 key）。 */
  dailyTokenBudget: number;
  /**
   * 单个用户每日 token 额度（issue #77）。**必填**：之前是可选、缺省当无限，
   * index.ts 漏传后线上 api 层的用户额度检查完全没生效（只剩 worker 兜底）。
   */
  dailyTokenBudgetPerUser: number;
  /** issue #74：对话历史预算用的上下文窗口与比例（不传用默认）。 */
  context?: { contextWindow?: number; historyBudgetRatio?: number };
  /** e2e：脚本化假模型（只有 NODE_ENV=test 且 LLM_PROVIDER=fake 时才为 true）。 */
  fakeLlm?: boolean;
  /** 联网搜索第三方兜底（WEB_SEARCH_360，默认 false）；fetchImpl 仅供显式启用的压测替身。 */
  webSearch?: { thirdPartyFallback?: boolean; fetchImpl?: FetchLike };
  /**
   * 聊天视觉输入（2026-12）：上传元数据仓储 + 预签名 GET 签名器。
   * **必填**（#97 的教训：可选项漏传会静默退化）。没配 S3 时传 `{ ...store, signer: null }`，
   * 回合只走文字；不要让 runner 自己临时读环境变量。
   */
  uploads: ChatUploadsDeps;
}

interface ConversationRow extends RowDataPacket {
  id: string;
  title: string;
  incognito?: number;
  created_at: Date;
  updated_at: Date;
}

interface MessageRow extends RowDataPacket {
  id: number;
  conversation_id: string;
  task_id: string | null;
  role: Message['role'];
  content: Message['content'];
  created_at: Date;
}

interface Submission {
  text: string;
  /** issue #43：可选。不带 = 普通对话回合；带了 = 用户明确要这类产物（仍由模型决定是否调用 build）。 */
  taskType?: TaskType;
  uploadIds: string[];
  /** 3.15.3：编辑最后一条消息——删掉它和它之后的回复，用新内容取代（不再另起一条）。 */
  replaceMessageId?: number;
}

const conversationColumns = 'id, title, incognito, created_at, updated_at';
const visibleConversation = 'id = ? AND user_id = ? AND deleted_at IS NULL';

const reserveSubmission = `
  local attempts = redis.call('INCR', KEYS[1])
  if attempts == 1 then redis.call('EXPIRE', KEYS[1], 120) end
  if attempts > tonumber(ARGV[1]) then return 'RATE_LIMITED' end
  redis.call('SET', KEYS[2], ARGV[3])
  local running = redis.call('INCR', KEYS[2])
  if running > tonumber(ARGV[2]) then
    redis.call('DECR', KEYS[2])
    return 'TOO_MANY_RUNNING'
  end
  return 'OK'
`;

const releaseSubmission = `
  local running = tonumber(redis.call('GET', KEYS[1]))
  if running and running > tonumber(ARGV[1]) then redis.call('DECR', KEYS[1]) end
`;

function toConversation(row: ConversationRow): Conversation {
  return {
    id: row.id,
    title: row.title,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
    incognito: row.incognito === 1,
  };
}

/** 3.15.10：最新任务（「状态:id」）+ 是否有对话回复在生成 → 侧栏状态点。 */
export function conversationActivity(lastTask: string | null | undefined, replying: boolean): ConversationActivity | null {
  const sep = lastTask ? lastTask.indexOf(':') : -1;
  const status = sep > 0 ? lastTask!.slice(0, sep) : null;
  const taskId = sep > 0 ? lastTask!.slice(sep + 1) : null;
  const state = activityFromTaskStatus(status);
  if (state === 'running' || replying) return { state: 'running', taskId: state === 'running' ? taskId : null };
  return state ? { state, taskId } : null;
}

function toMessage(row: MessageRow): Message {
  return {
    id: safeId(row.id),
    conversationId: row.conversation_id,
    taskId: row.task_id,
    role: row.role,
    content: row.content,
    createdAt: row.created_at.toISOString(),
  };
}

function conversationNotFound(): HttpError {
  return new HttpError(404, 'NOT_FOUND', '会话不存在');
}

function taskNotFound(): HttpError {
  return new HttpError(404, 'NOT_FOUND', '任务不存在');
}

function readBody(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new HttpError(400, 'BAD_REQUEST', '请输入有效的请求参数');
  }
  return value as Record<string, unknown>;
}

function readTitle(body: unknown): string {
  const { title = '' } = body === undefined ? {} : readBody(body);
  if (typeof title !== 'string' || title.length > 400 || [...title].length > 200) {
    throw new HttpError(400, 'BAD_REQUEST', '标题最多 200 个字符');
  }
  return title;
}

/** issue #82：创建会话时可以带 `incognito`（无痕：不读不写记忆、不被搜索）。 */
function readConversationBody(body: unknown): { title: string; incognito: boolean } {
  const title = readTitle(body);
  const { incognito = false } = body === undefined ? {} : readBody(body);
  if (typeof incognito !== 'boolean') throw new HttpError(400, 'BAD_REQUEST', 'incognito 必须是布尔值');
  return { title, incognito };
}

function isTaskType(type: unknown): type is TaskType {
  return TASK_TYPES.some((candidate) => type === candidate);
}

function isUploadId(id: unknown): id is string {
  // 2026-12：uploadId 由 `POST /api/uploads` 生成（ULID 小写），这里只做形状校验。
  // 归属在查询附件元数据时按 user_id 过滤（api/src/uploads.ts），不在这里查库。
  return typeof id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(id.trim());
}

function readSubmission(body: unknown): Submission {
  const { text, taskType, uploadIds = [], replaceMessageId } = readBody(body);
  if (replaceMessageId !== undefined && (typeof replaceMessageId !== 'string' || !/^\d{1,18}$/.test(replaceMessageId))) {
    throw new HttpError(400, 'BAD_REQUEST', '要替换的消息 ID 无效');
  }
  if (typeof text !== 'string' || !text.trim()) throw new HttpError(400, 'BAD_REQUEST', '消息不能为空');
  // issue #43：taskType 现在是**可选**的。不传 = 普通对话（由模型决定要不要动手）；
  // 传了就必须是合法类型（用户明确要这类产物）。
  if (taskType !== undefined && !isTaskType(taskType)) throw new HttpError(400, 'BAD_REQUEST', '任务类型无效');
  if (!Array.isArray(uploadIds) || !uploadIds.every(isUploadId)) {
    throw new HttpError(400, 'BAD_REQUEST', '上传文件 ID 无效');
  }
  // 一次最多 LIMITS.maxUploadsPerMessage 个附件（产品要求）；web 输入框按 LIMITS.maxUploadsPerMessage 限制，这里是兜底。
  if (uploadIds.length > LIMITS.maxUploadsPerMessage) {
    throw new HttpError(400, 'TOO_MANY_UPLOADS', `最多 ${LIMITS.maxUploadsPerMessage} 个附件`);
  }
  return {
    text,
    ...(taskType !== undefined ? { taskType: taskType as TaskType } : {}),
    uploadIds,
    ...(replaceMessageId !== undefined ? { replaceMessageId: Number(replaceMessageId) } : {}),
  };
}

async function inTransaction<T>(mysql: Pool, action: (connection: PoolConnection) => Promise<T>): Promise<T> {
  const connection = await mysql.getConnection();
  try {
    await connection.beginTransaction();
    const result = await action(connection);
    await connection.commit();
    return result;
  } catch (error) {
    await connection.rollback().catch(() => connection.destroy());
    throw error;
  } finally {
    connection.release();
  }
}

async function lockTaskOwner(connection: PoolConnection, userId: number): Promise<void> {
  const [rows] = await connection.execute<RowDataPacket[]>('SELECT id FROM users WHERE id = ? FOR UPDATE', [userId]);
  if (!rows.length) throw new HttpError(401, 'UNAUTHENTICATED', '请先登录');
}

async function countActiveTasks(connection: PoolConnection, userId: number): Promise<number> {
  const [rows] = await connection.execute<Array<RowDataPacket & { active: number }>>(`
    SELECT COUNT(*) AS active FROM tasks WHERE user_id = ? AND status IN ('queued', 'running', 'verifying')
  `, [userId]);
  return rows[0]!.active;
}

async function reserveTask(
  redis: Redis,
  userId: number,
  activeTasks: number,
  limits: EffectiveUserLimits,
): Promise<void> {
  const minute = new Date().toISOString().slice(0, 16).replace(/[-T:]/g, '');
  const result = await redis.eval(reserveSubmission, 2,
    REDIS_KEYS.rateLimitSubmit(userId, minute), REDIS_KEYS.running(userId),
    limits.submitsPerMinute, limits.maxRunning, activeTasks);
  if (result === 'RATE_LIMITED') throw new HttpError(429, result, '发送消息过于频繁');
  if (result === 'TOO_MANY_RUNNING') throw new HttpError(429, result, '进行中的任务过多');
  if (result !== 'OK') throw new Error('Redis returned an invalid reservation result.');
}

async function releaseTask(mysql: Pool, redis: Redis, userId: number, log: FastifyBaseLogger): Promise<void> {
  try {
    await inTransaction(mysql, async (connection) => {
      await lockTaskOwner(connection, userId);
      const activeTasks = await countActiveTasks(connection, userId);
      // Another submission may already have reconciled the slot after the terminal transition committed.
      await redis.eval(releaseSubmission, 1, REDIS_KEYS.running(userId), activeTasks);
    });
  } catch {
    // Admission will rebuild the counter from MySQL. Retrying a timed-out DECR could release two slots.
    log.warn({ userId }, 'Could not release the active task reservation.');
  }
}

async function failQueuedTask(mysql: Pool, userId: number, taskId: string): Promise<boolean> {
  const [result] = await mysql.execute<ResultSetHeader>(`
    UPDATE tasks SET status = 'failed', error = '任务未能入队',
      finished_at = UTC_TIMESTAMP(3), updated_at = UTC_TIMESTAMP(3)
    WHERE id = ? AND user_id = ? AND status = 'queued'
  `, [taskId, userId]);
  return result.affectedRows === 1;
}

async function insertMessage(
  connection: PoolConnection,
  conversationId: string,
  taskId: string | null,
  content: Message['content'],
  role: 'user' | 'assistant' = 'user',
): Promise<number> {
  const [result] = await connection.execute<ResultSetHeader>(`
    INSERT INTO messages (conversation_id, task_id, role, content, created_at)
    VALUES (?, ?, ?, ?, UTC_TIMESTAMP(3))
  `, [conversationId, taskId, role, JSON.stringify(content)]);
  return safeId(result.insertId);
}

/**
 * 3.15.3 编辑取代：删掉会话里最后一条用户文字消息，以及它之后的所有消息（附件消息、回复、任务结果），
 * 新内容随后作为新的一条写入——界面上看就是「原地改掉」，模型的上下文里也不再有旧的那一轮。
 * 只允许改**最后一条**用户消息，而且这一轮的任务必须已经结束（还在跑的不能改）。
 * 被删那一轮建的任务行保留（计费 / 产物记录），但没有消息再指向它，会话详情里就不再显示。
 */
async function removeLastExchange(connection: PoolConnection, conversationId: string, messageId: number): Promise<void> {
  const [rows] = await connection.execute<RowDataPacket[]>(`
    SELECT id, role, JSON_UNQUOTE(JSON_EXTRACT(content, '$.type')) AS type FROM messages
    WHERE conversation_id = ? AND role = 'user' AND JSON_UNQUOTE(JSON_EXTRACT(content, '$.type')) = 'text'
    ORDER BY id DESC LIMIT 1
  `, [conversationId]);
  const last = rows[0] as { id: number | string } | undefined;
  if (!last || Number(last.id) !== messageId) throw new HttpError(409, 'EDIT_NOT_LAST', '只能修改最后一条消息');
  const [active] = await connection.execute<RowDataPacket[]>(`
    SELECT 1 FROM messages m JOIN tasks t ON t.id = m.task_id
    WHERE m.conversation_id = ? AND m.id >= ? AND t.status IN ('queued', 'running', 'verifying') LIMIT 1
  `, [conversationId, messageId]);
  if (active.length) throw new HttpError(409, 'EDIT_TASK_RUNNING', '这一轮的任务还在进行，结束后再修改');
  await connection.execute('DELETE FROM messages WHERE conversation_id = ? AND id >= ?', [conversationId, messageId]);
}

/**
 * 提交一条「对话回合」消息（issue #43）：**不建任务、不起沙箱**。
 * 只把用户消息落库 + 创建一个 turn 记录（turn 的状态与流式输出走 Redis），
 * 后续由 chat-turn-runner 异步跑 LLM 并在模型调用 build 时再建任务。
 */
async function submitChatMessage(
  options: ConversationOptions,
  userId: number,
  conversationId: string,
  data: Submission,
  log: FastifyBaseLogger,
): Promise<{ message: Message; turn: ChatTurn }> {
  const { mysql, redis } = options;
  const turnId = ulid().toLowerCase();
  // 只做「会话存在性 + 限流」，不占 running 配额（对话不占沙箱槽位 = 不该被 TOO_MANY_RUNNING 拦）
  // 频率上限优先读该用户的覆盖（users.submits_per_minute），NULL 时回落全站默认。
  const limits = await readUserLimits(mysql, userId, defaultUserLimits(options.dailyTokenBudgetPerUser));
  const minute = new Date().toISOString().slice(0, 16).replace(/[-T:]/g, '');
  const attempts = await redis.incr(REDIS_KEYS.rateLimitSubmit(userId, minute));
  if (attempts === 1) await redis.expire(REDIS_KEYS.rateLimitSubmit(userId, minute), 120);
  if (attempts > limits.submitsPerMinute) throw new HttpError(429, 'RATE_LIMITED', '发送消息过于频繁');

  const inserted = await inTransaction(mysql, async (connection) => {
    const [locked] = await connection.execute<RowDataPacket[]>(`
      SELECT id FROM conversations WHERE ${visibleConversation} FOR UPDATE
    `, [conversationId, userId]);
    if (!locked.length) throw conversationNotFound();
    // 附件归属必须在写消息前校验：否则 A 可以把 B 的 uploadId 写进自己的消息，
    // 后续 worker 按 uploadId 下载附件时就会跨用户读取。
    if (data.uploadIds.length) await assertUploadsOwned(connection, userId, data.uploadIds);
    if (data.replaceMessageId !== undefined) await removeLastExchange(connection, conversationId, data.replaceMessageId);
    // 对话回合没有任务：这条用户消息先以 task_id = NULL 落库；
    // 如果后面模型决定动手，runner 会把它 UPDATE 到新建的 task 上（review 意见 3）。
    const messageId = await insertMessage(connection, conversationId, null, { type: 'text', text: data.text });
    if (data.uploadIds.length) await insertMessage(connection, conversationId, null, { type: 'uploads', uploadIds: data.uploadIds });
    await connection.execute('UPDATE conversations SET updated_at = UTC_TIMESTAMP(3) WHERE id = ?', [conversationId]);
    const [messages] = await connection.execute<MessageRow[]>('SELECT * FROM messages WHERE id = ?', [messageId]);
    if (!messages[0]) throw new Error('Could not load the persisted message.');
    return toMessage(messages[0]);
  });

  const turn: ChatTurn = {
    id: turnId,
    conversationId,
    messageId: String(inserted.id),
    status: 'streaming',
    taskId: null,
    reply: '',
    error: null,
    tokensIn: 0,
    tokensOut: 0,
    createdAt: new Date().toISOString(),
  };
  log.info({ turnId, conversationId }, 'Chat turn created');
  // 记 turn → conversation 的归属，SSE 订阅时用它校验（回合不落库）
  await recordTurnOwner(redis, turnId, conversationId);
  // review 意见 1：**返回 202 之前**先发一条 status 事件。
  // 否则 progress-log 为空，前端拿到 turn.id 立刻订阅会 404（第一条 text 要等模型首个 token）。
  await createTurnEmitter(turnId, redis).status('running');
  // 刷新续接：在 202 返回前把「这个会话正在跑的回合」写进 Redis。
  // 放在 status 之后，别的标签页此时读详情能拿到 activeTurnId 并立刻订阅（日志里已有 status）。
  await markTurnActive(redis, conversationId, turnId);
  return { message: inserted, turn };
}

/** issue #77：额度用完时给用户看的同一句话（api 拒绝、对话回合、worker 兜底都用它）。 */
export const DAILY_QUOTA_MESSAGE = '今天的额度用完了，明天再来吧。';

/** 建一个任务并以 202 返回（对话路由与压测 CLI 共用；CLI 见 stress-cli.ts）。 */
export async function submitMessage(
  options: ConversationOptions,
  userId: number,
  conversationId: string,
  data: Submission & { taskType: TaskType },
  log: FastifyBaseLogger,
) {
  const { mysql, redis, amqpUrl } = options;
  // 该用户的限制：三项都先解析（users 表的覆盖，NULL 回落全站默认），
  // 额度与频率/并发用同一份，避免只生效一半。
  const limits = await readUserLimits(mysql, userId, defaultUserLimits(options.dailyTokenBudgetPerUser));
  // issue #77：超额时**在提交阶段就拒绝**，不建任务（用户看到一句人话，而不是排了队再失败）。
  // 放在事务外：额度判断是 redis 读，不需要和建任务的事务同一个原子边界；
  // 极端并发下可能多放过去一两个任务，由 worker 侧的兜底检查收尾（写 failed）。
  if (await overBudgetFor(redis, {
    userId,
    globalLimit: options.dailyTokenBudget,
    userLimit: limits.dailyTokenBudget,
  })) {
    throw new HttpError(429, 'DAILY_QUOTA_EXCEEDED', DAILY_QUOTA_MESSAGE);
  }

  const id = ulid().toLowerCase();
  let reserved = false;
  let mayHaveCommitted = false;
  let submitted: { message: Message; task: Task };
  try {
    submitted = await inTransaction(mysql, async (connection) => {
      // Serialize admissions across the user's conversations before counting active tasks.
      await lockTaskOwner(connection, userId);
      const [locked] = await connection.execute<RowDataPacket[]>(`
        SELECT id FROM conversations WHERE ${visibleConversation} FOR UPDATE
      `, [conversationId, userId]);
      if (!locked.length) throw conversationNotFound();
      await reserveTask(redis, userId, await countActiveTasks(connection, userId), limits);
      reserved = true;

      await connection.execute(`
        INSERT INTO tasks (id, conversation_id, user_id, type, status, prompt, attempt, created_at, updated_at)
        VALUES (?, ?, ?, ?, 'queued', ?, 1, UTC_TIMESTAMP(3), UTC_TIMESTAMP(3))
      `, [id, conversationId, userId, data.taskType, data.text]);
      const messageId = await insertMessage(connection, conversationId, id, { type: 'text', text: data.text });
      if (data.uploadIds.length) await insertMessage(connection, conversationId, id, { type: 'uploads', uploadIds: data.uploadIds });
      await connection.execute('UPDATE conversations SET updated_at = UTC_TIMESTAMP(3) WHERE id = ?', [conversationId]);

      const [messages] = await connection.execute<MessageRow[]>('SELECT * FROM messages WHERE id = ?', [messageId]);
      const [tasks] = await connection.execute<TaskRow[]>(`SELECT ${taskColumns} FROM tasks WHERE id = ?`, [id]);
      if (!messages[0] || !tasks[0]) throw new Error('Could not load persisted task or message.');
      const result = { message: toMessage(messages[0]), task: toTask(tasks[0]) };
      mayHaveCommitted = true;
      return result;
    });
  } catch (error) {
    // Resolve a lost COMMIT response before releasing the slot or leaving an unpublished task.
    if (reserved && (!mayHaveCommitted || await failQueuedTask(mysql, userId, id) || !await findOwnedTask(mysql, userId, id))) {
      await releaseTask(mysql, redis, userId, log);
    }
    throw error;
  }

  try {
    // 用 shared 的构造函数（issue #67）：消息形状只在 packages/shared 定义一处，
    // worker 用同一个包里的 parseTaskMessage 解析，两边不会再写岔。
    await publishTask(amqpUrl, taskMessage(id, data.taskType, 1));
  } catch {
    if (await failQueuedTask(mysql, userId, id)) await releaseTask(mysql, redis, userId, log);
    throw new HttpError(503, 'TASK_ENQUEUE_FAILED', '任务暂时无法入队');
  }
  return submitted;
}

/** 2.8.0：首条消息后后台给会话起名（不 await，失败静默保留临时标题）。 */
function autoTitle(options: ConversationOptions, log: FastifyBaseLogger, conversationId: string, userId: number, text: string): void {
  void maybeAutoTitle(
    { mysql: options.mysql, llm: options.llm, ...(options.fakeLlm !== undefined ? { fake: options.fakeLlm } : {}), log },
    { conversationId, userId, text },
  );
}

export function registerConversationTaskRoutes(app: FastifyInstance, options: ConversationOptions): void {
  const { mysql, redis } = options;
  const { requireUser } = createAuthHooks(options);
  const auth = { preHandler: requireUser };

  app.get('/api/conversations', auth, async (request) => {
    // 3.15.10 侧栏状态点：每个会话最新一个任务的「状态:id」（走 idx_tasks_conv 索引，每个会话一次索引查找）
    const [rows] = await mysql.execute<Array<ConversationRow & { last_task?: string | null }>>(`
      SELECT ${conversationColumns},
        (SELECT CONCAT(t.status, ':', t.id) FROM tasks t WHERE t.conversation_id = conversations.id
          ORDER BY t.created_at DESC, t.id DESC LIMIT 1) AS last_task
      FROM conversations WHERE user_id = ? AND deleted_at IS NULL
      ORDER BY updated_at DESC, id DESC
    `, [authenticatedUser(request).id]);
    // 纯对话回复（没有任务）正在生成：turn-active 键还在。读不到 Redis 就当没有，不影响列表本身。
    let replying: Array<string | null> = [];
    if (rows.length > 0) {
      try {
        replying = await redis.mget(...rows.map((row) => REDIS_KEYS.turnActive(row.id)));
      } catch {
        replying = [];
      }
    }
    return {
      conversations: rows.map((row, i) => ({ ...toConversation(row), activity: conversationActivity(row.last_task, Boolean(replying[i])) })),
    };
  });

  app.post('/api/conversations', auth, async (request, reply) => {
    const { title, incognito } = readConversationBody(request.body);
    const id = ulid().toLowerCase();
    const now = new Date();
    await mysql.execute(`
      INSERT INTO conversations (id, user_id, title, incognito, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)
    `, [id, authenticatedUser(request).id, title, incognito ? 1 : 0, now, now]);
    const conversation: Conversation = { id, title, createdAt: now.toISOString(), updatedAt: now.toISOString() };
    // issue #82：无痕会话的标记也回给前端（前端据此显示「无痕」标识）
    return reply.code(201).send({ conversation: { ...conversation, incognito } });
  });

  // 重命名会话：只改标题与 updated_at；空标题不接受（前端回退显示「新会话」只用于历史数据）。
  app.patch<{ Params: { id: string } }>('/api/conversations/:id', auth, async (request) => {
    const { id } = request.params;
    if (!isResourceId(id)) throw conversationNotFound();
    const title = readTitle(request.body).trim();
    if (!title) throw new HttpError(400, 'BAD_REQUEST', '标题不能为空');
    const userId = authenticatedUser(request).id;
    const [result] = await mysql.execute<ResultSetHeader>(`
      UPDATE conversations SET title = ?, updated_at = UTC_TIMESTAMP(3)
      WHERE ${visibleConversation}
    `, [title, id, userId]);
    if (result.affectedRows !== 1) throw conversationNotFound();
    const [rows] = await mysql.execute<ConversationRow[]>(`
      SELECT ${conversationColumns} FROM conversations WHERE ${visibleConversation}
    `, [id, userId]);
    if (!rows[0]) throw conversationNotFound();
    return { conversation: toConversation(rows[0]) };
  });

  app.get<{ Params: { id: string } }>('/api/conversations/:id', auth, async (request) => {
    const { id } = request.params;
    if (!isResourceId(id)) throw conversationNotFound();
    const userId = authenticatedUser(request).id;
    const detail = await inTransaction(mysql, async (connection) => {
      const [conversations] = await connection.execute<ConversationRow[]>(`
        SELECT ${conversationColumns} FROM conversations WHERE ${visibleConversation}
      `, [id, userId]);
      if (!conversations[0]) throw conversationNotFound();
      const [messages] = await connection.execute<MessageRow[]>(`
        SELECT id, conversation_id, task_id, role, content, created_at
        FROM messages WHERE conversation_id = ? ORDER BY id
      `, [id]);
      const [tasks] = await connection.execute<TaskRow[]>(`
        SELECT ${taskColumns} FROM tasks t WHERE conversation_id = ? AND user_id = ?
          AND (status IN ('queued', 'running', 'verifying') OR EXISTS (SELECT 1 FROM messages m WHERE m.task_id = t.id))
        ORDER BY created_at, id
      `, [id, userId]);
      return { conversation: toConversation(conversations[0]), messages: messages.map(toMessage), tasks: tasks.map(toTask) };
    });
    // 刷新续接：把正在跑的对话回合 id 一起回给前端（没有就是 null）。
    // 事务里不读 Redis：数据库连接不占着等 Redis 往返；归属已在上面的查询校验过。
    const activeTurnId = await readActiveTurnId(redis, id);
    return { ...detail, activeTurnId };
  });

  app.delete<{ Params: { id: string } }>('/api/conversations/:id', auth, async (request, reply) => {
    const { id } = request.params;
    if (!isResourceId(id)) throw conversationNotFound();
    const [result] = await mysql.execute<ResultSetHeader>(`
      UPDATE conversations SET deleted_at = UTC_TIMESTAMP(3), updated_at = UTC_TIMESTAMP(3)
      WHERE ${visibleConversation}
    `, [id, authenticatedUser(request).id]);
    if (result.affectedRows !== 1) throw conversationNotFound();
    // 会话已删：它的活动回合指针也一并清掉（清理失败不改变「删除已成功」的结果，
    // 指针本身有 TTL 兜底）。
    try {
      await forgetTurnActive(redis, id);
    } catch {
      request.log.warn({ conversationId: id }, 'Could not clear the active turn pointer for a deleted conversation');
    }
    return reply.code(204).send();
  });

  app.post<{ Params: { id: string } }>('/api/conversations/:id/messages', auth, async (request, reply) => {
    const { id } = request.params;
    if (!isResourceId(id)) throw conversationNotFound();
    const userId = authenticatedUser(request).id;
    const data = readSubmission(request.body);

    // issue #43：
    //   - 不传 taskType → 普通对话回合（**不起沙箱**，由模型决定要不要动手）
    //   - 传了 taskType → 用户明确要这类产物：直接建任务（同步，202 里带 task），
    //     走现有的 agent + 验收流程（这条路径的语义在 #43 之前就存在，保持不变）
    if (data.taskType !== undefined) {
      if (data.replaceMessageId !== undefined) throw new HttpError(400, 'BAD_REQUEST', '指定任务类型时不能替换消息');
      const result = await submitMessage(options, userId, id, { ...data, taskType: data.taskType }, request.log);
      autoTitle(options, request.log, id, userId, data.text);
      return reply.code(202).send(result);
    }

    if (data.replaceMessageId !== undefined && await readActiveTurnId(redis, id)) {
      throw new HttpError(409, 'EDIT_TURN_RUNNING', '回复还在生成，结束后再修改');
    }
    const { message, turn } = await submitChatMessage(options, userId, id, data, request.log);
    autoTitle(options, request.log, id, userId, data.text);
    // 回合在后台跑：先返回 202，前端拿 turn.id 订阅 SSE
    scheduleTurn(
      {
        ...options,
        llm: options.llm,
        dailyTokenBudget: options.dailyTokenBudget,
        ...(options.context ? { context: options.context } : {}),
        ...(options.fakeLlm !== undefined ? { fakeLlm: options.fakeLlm } : {}),
        ...(options.webSearch ? { webSearch: options.webSearch } : {}),
      },
      request.log,
      {
        turnId: turn.id,
        conversationId: id,
        messageId: String(message.id),
        userId,
        text: data.text,
        uploadIds: data.uploadIds,
      },
    );
    return reply.code(202).send({ message, turn });
  });

  app.get<{ Params: { id: string } }>('/api/tasks/:id', auth, async (request) => {
    const task = await findOwnedTask(mysql, authenticatedUser(request).id, request.params.id);
    if (!task) throw taskNotFound();
    return { task };
  });

  app.post<{ Params: { id: string } }>('/api/tasks/:id/cancel', auth, async (request) => {
    const { id } = request.params;
    if (!isResourceId(id)) throw taskNotFound();
    const userId = authenticatedUser(request).id;
    const [result] = await mysql.execute<ResultSetHeader>(`
      UPDATE tasks SET status = 'canceled', finished_at = UTC_TIMESTAMP(3), updated_at = UTC_TIMESTAMP(3)
      WHERE id = ? AND user_id = ? AND status = 'queued'
    `, [id, userId]);
    if (result.affectedRows === 1) await releaseTask(mysql, redis, userId, request.log);

    const task = await findOwnedTask(mysql, userId, id);
    if (!task) throw taskNotFound();
    if (result.affectedRows === 1) return { task };
    if (isTerminal(task.status)) throw new HttpError(409, 'TASK_ALREADY_TERMINAL', '任务已经结束');
    await redis.set(REDIS_KEYS.cancel(id), '1', 'EX', 24 * 60 * 60);
    return { task };
  });
}
