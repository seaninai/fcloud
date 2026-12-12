// 压测用的 api 容器内 CLI（按用户限制之后不再需要登录 / 密码 / Cookie）。
//
// 在 api Pod 里跑（压测脚本通过 kubectl exec 调用它）：
//   node api/dist/stress-cli.js submit --user <email> --type <site|slides|docx|video> \
//     --prompt <text> [--conversation <id>]
//   node api/dist/stress-cli.js status --user <email> --ids <id1,id2,...>
//   node api/dist/stress-cli.js conversation --user <email>     # 只建会话（压测整批共用一个）
//
// 为什么放在 api 里：建任务必须走 **api 自己的逻辑**（每日额度、每秒提交数、并发上限、
// 入队发布都在 conversations.ts 的 submitMessage 里）。这里只做一个「以某个用户身份调用它」的壳，
// 不复制任何配额 / 事务 / 入队代码，所以按用户限制（users 表的三列）对这条路同样生效。
//
// 输出约定：stdout 只有一行 JSON；日志走 stderr。任何密码 / 密钥都不打印。
import type { FastifyBaseLogger } from 'fastify';
import type { RowDataPacket } from 'mysql2/promise';
import { ulid } from 'ulid';
import type { TaskType } from '@fcloud/shared';
import { ConfigurationError, loadLocalEnvironment, parseApiConfig } from './config.js';
import { submitMessage, type ConversationOptions } from './conversations.js';
import { HttpError } from './http-error.js';
import { createMysqlPool } from './mysql.js';
import { closeRabbitmq } from './rabbitmq.js';
import { closeRedis, getRedis } from './redis.js';
import { taskColumns } from './task-data.js';
import type { TaskRow } from './task-data.js';
import { createMysqlUploadStore } from './uploads.js';
import { normalizeEmail } from './users.js';

/** 压测只提交这四类任务（与 scripts/stress 的 --mix 一致）。 */
const STRESS_TASK_TYPES: readonly TaskType[] = ['site', 'slides', 'docx', 'video'];

/** 静默 logger：stdout 要留给 JSON 结果（Fastify 的日志对象只在本进程里用）。 */
const silentLog = (() => {
  const noop = (): void => undefined;
  const log = { info: noop, warn: noop, error: noop, debug: noop, fatal: noop, trace: noop, silent: noop };
  (log as Record<string, unknown>).child = () => log;
  return log as unknown as FastifyBaseLogger;
})();

type Args = Record<string, string | undefined>;

/** 每个子命令允许的参数（拼错 / 多给一律报错，避免悄悄忽略）。 */
const ALLOWED_ARGS: Record<string, readonly string[]> = {
  submit: ['user', 'type', 'prompt', 'conversation'],
  status: ['user', 'ids'],
  conversation: ['user'],
};

function parseArgs(argv: string[]): { command: string; args: Args } {
  const [command, ...rest] = argv;
  if (!command) throw new ConfigurationError('用法：stress-cli.js <submit|status|conversation> [--key value ...]');
  const args: Args = {};
  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i]!;
    if (!token.startsWith('--')) throw new ConfigurationError(`无法识别的参数：${token}`);
    const key = token.slice(2);
    const value = rest[i + 1];
    if (value === undefined) throw new ConfigurationError(`参数 ${token} 缺少值`);
    args[key] = value;
    i += 1;
  }
  const allowed = ALLOWED_ARGS[command];
  if (allowed) {
    for (const key of Object.keys(args)) {
      if (!allowed.includes(key)) {
        throw new ConfigurationError(`子命令 ${command} 不支持 --${key}（支持：${allowed.map((k) => `--${k}`).join(' ')}）`);
      }
    }
  }
  return { command, args };
}

function required(args: Args, key: string): string {
  const value = args[key]?.trim();
  if (!value) throw new ConfigurationError(`缺少 --${key}`);
  return value;
}

/** 输出一行 JSON（成功与失败都走 stdout，让调用方一把解析）。 */
function output(payload: unknown): void {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

/** 按邮箱找用户；不存在直接报错（压测账号必须事先存在）。 */
async function requireUserId(
  mysql: ReturnType<typeof createMysqlPool>,
  email: string,
): Promise<number> {
  const [users] = await mysql.execute<Array<RowDataPacket & { id: number }>>(
    'SELECT id FROM users WHERE email = ?',
    [email],
  );
  const userId = users[0]?.id;
  if (!userId) throw new ConfigurationError(`用户不存在：${email}`);
  return userId;
}

/** 建一个压测会话（一条 INSERT；任务创建的配额 / 事务 / 入队仍走 submitMessage）。 */
async function createConversation(mysql: ReturnType<typeof createMysqlPool>, userId: number): Promise<string> {
  const conversationId = ulid().toLowerCase();
  await mysql.execute(`
    INSERT INTO conversations (id, user_id, title, incognito, created_at, updated_at)
    VALUES (?, ?, ?, 0, ?, ?)
  `, [conversationId, userId, `压测任务（stress-cli ${new Date().toISOString()}）`, new Date(), new Date()]);
  return conversationId;
}

async function submit(env: NodeJS.ProcessEnv, args: Args): Promise<void> {
  const email = normalizeEmail(required(args, 'user'));
  if (!email) throw new ConfigurationError('--user 需要合法邮箱');
  const type = required(args, 'type') as TaskType;
  if (!STRESS_TASK_TYPES.includes(type)) {
    throw new ConfigurationError(`--type 只能是 ${STRESS_TASK_TYPES.join(' / ')}`);
  }
  const prompt = required(args, 'prompt');

  loadLocalEnvironment();
  const config = parseApiConfig(env);
  const mysql = createMysqlPool(config.mysqlUrl);
  const redis = getRedis(config.redisUrl);
  try {
    const userId = await requireUserId(mysql, email);

    let conversationId = args.conversation?.trim();
    if (conversationId) {
      const [rows] = await mysql.execute<RowDataPacket[]>(
        'SELECT id FROM conversations WHERE id = ? AND user_id = ? AND deleted_at IS NULL',
        [conversationId, userId],
      );
      if (!rows[0]) throw new ConfigurationError(`会话不存在或不属于 ${email}：${conversationId}`);
    } else {
      conversationId = await createConversation(mysql, userId);
    }

    const options: ConversationOptions = {
      mysql,
      redis,
      amqpUrl: config.amqpUrl,
      llm: config.llm,
      dailyTokenBudget: config.dailyTokenBudget,
      dailyTokenBudgetPerUser: config.dailyTokenBudgetPerUser,
      // 压测直接建任务（submitMessage），不跑对话回合；附件链按「未配置 S3」传，
      // 只是满足必填参数，不会触发任何签名。
      uploads: { store: createMysqlUploadStore(mysql), signer: null },
    };
    const { task } = await submitMessage(
      options,
      userId,
      conversationId,
      { text: prompt, taskType: type, uploadIds: [] },
      silentLog,
    );
    output({ ok: true, taskId: task.id, conversationId, userId, createdAt: task.createdAt });
  } finally {
    // 三样都要关：只关 MySQL / Redis 的话，publishTask 用模块级 RabbitMQ 连接还活着，
    // 进程不退出 → kubectl exec 一直挂到超时（压测会表现成「提交全超时」）。
    await mysql.end().catch(() => undefined);
    await closeRedis().catch(() => undefined);
    await closeRabbitmq().catch(() => undefined);
  }
}

/** 只建会话、不提交任务：压测脚本在整批提交之前先建一次，保证一批任务共用一个会话。 */
async function conversation(env: NodeJS.ProcessEnv, args: Args): Promise<void> {
  const email = normalizeEmail(required(args, 'user'));
  if (!email) throw new ConfigurationError('--user 需要合法邮箱');
  loadLocalEnvironment();
  const config = parseApiConfig(env);
  const mysql = createMysqlPool(config.mysqlUrl);
  try {
    const userId = await requireUserId(mysql, email);
    const conversationId = await createConversation(mysql, userId);
    output({ ok: true, conversationId, userId });
  } finally {
    await mysql.end().catch(() => undefined);
  }
}

async function status(env: NodeJS.ProcessEnv, args: Args): Promise<void> {
  const email = normalizeEmail(required(args, 'user'));
  if (!email) throw new ConfigurationError('--user 需要合法邮箱');
  const ids = required(args, 'ids').split(',').map((id) => id.trim()).filter(Boolean);
  if (ids.length === 0) throw new ConfigurationError('--ids 为空');
  if (ids.length > 500) throw new ConfigurationError('--ids 一次最多 500 个');
  if (ids.some((id) => !/^[0-9a-z]{26}$/.test(id))) throw new ConfigurationError('--ids 里有不合法的任务 ID');

  loadLocalEnvironment();
  const config = parseApiConfig(env);
  const mysql = createMysqlPool(config.mysqlUrl);
  try {
    const [users] = await mysql.execute<Array<RowDataPacket & { id: number }>>(
      'SELECT id FROM users WHERE email = ?',
      [email],
    );
    const userId = users[0]?.id;
    if (!userId) throw new ConfigurationError(`用户不存在：${email}`);
    const placeholders = ids.map(() => '?').join(',');
    // 按用户过滤：这个 CLI 只回答「--user 自己的任务」，不越权读别人的。
    const [rows] = await mysql.execute<TaskRow[]>(
      `SELECT ${taskColumns} FROM tasks WHERE user_id = ? AND id IN (${placeholders})`,
      [userId, ...ids],
    );
    output({
      ok: true,
      tasks: rows.map((row) => ({
        id: row.id,
        status: row.status,
        type: row.type,
        attempt: row.attempt,
        error: row.error,
        tokensIn: Number(row.tokens_in),
        tokensOut: Number(row.tokens_out),
        createdAt: row.created_at.toISOString(),
        startedAt: row.started_at?.toISOString() ?? null,
        finishedAt: row.finished_at?.toISOString() ?? null,
      })),
    });
  } finally {
    await mysql.end().catch(() => undefined);
  }
}

async function main(): Promise<void> {
  const { command, args } = parseArgs(process.argv.slice(2));
  if (command === 'submit') return submit(process.env, args);
  if (command === 'status') return status(process.env, args);
  if (command === 'conversation') return conversation(process.env, args);
  throw new ConfigurationError(`未知子命令：${command}（只有 submit / status / conversation）`);
}

/** 未知错误的安全摘要：类型名 + 错误码（不含 message 原文）。 */
function describeError(error: unknown): string {
  if (!(error instanceof Error)) return typeof error;
  const code = (error as { code?: unknown }).code;
  return [error.name, typeof code === 'string' || typeof code === 'number' ? String(code) : null].filter(Boolean).join(':');
}

main().catch((error: unknown) => {
  if (error instanceof HttpError) {
    output({ ok: false, error: { statusCode: error.statusCode, code: error.code, message: error.message } });
    process.exitCode = 2;
    return;
  }
  if (error instanceof ConfigurationError) {
    output({ ok: false, error: { statusCode: 400, code: 'BAD_REQUEST', message: error.message } });
    process.exitCode = 2;
    return;
  }
  // 3.3.1：以前这里把原因整个吞掉，压测里一次提交失败事后无从查起。
  // 只输出错误类型与错误码（如 ER_LOCK_DEADLOCK / ECONNRESET），不输出完整 message：
  // 连接类错误的 message 里可能带连接串。
  output({ ok: false, error: { statusCode: 500, code: 'INTERNAL', message: '压测 CLI 执行失败', cause: describeError(error) } });
  process.exitCode = 1;
});
