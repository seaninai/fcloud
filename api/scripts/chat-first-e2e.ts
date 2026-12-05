// issue #43 验收：真 LLM 跑三条消息，记录耗时 / 是否起沙箱 / 是否建 task。
// 用法：npx tsx scripts/chat-first-e2e.ts（在 api/ 目录下，用仓库根的 .env 真配置）
//
// 走真实 HTTP（fastify inject）+ 真 LLM 网关 + 真 MySQL/Redis，不碰沙箱，
// 用来证明「你好」这类普通消息确实不走 agent。
import { randomBytes } from 'node:crypto';
import { REDIS_KEYS } from '@fcloud/shared';
import { ulid } from 'ulid';
import { loadLocalEnvironment, parseApiConfig } from '../src/config.js';
import { buildApp } from '../src/app.js';
import { registerAuthRoutes } from '../src/auth.js';
import { registerConversationTaskRoutes } from '../src/conversations.js';
import { registerTurnRoutes } from '../src/turn-events.js';
import { createMysqlPool } from '../src/mysql.js';
import { getRedis } from '../src/redis.js';
import { closeRabbitmq } from '../src/rabbitmq.js';

loadLocalEnvironment();
const config = parseApiConfig(process.env);
const mysql = createMysqlPool(config.mysqlUrl);
const redis = getRedis(config.redisUrl);
const app = buildApp({ mysql: async () => {}, redis: async () => {}, rabbitmq: async () => {} });
registerAuthRoutes(app, { mysql, redis, cookieSecure: false });
registerConversationTaskRoutes(app, { mysql, redis, amqpUrl: config.amqpUrl, llm: config.llm });
registerTurnRoutes(app, { mysql, redis });

const cases = [
  '你好',
  '比较一下 REST 和 GraphQL 的取舍',
  '做一个咖啡馆介绍页：深色主题，含菜单、营业时间和地址，单页就行',
] as const;

interface Row extends Record<string, unknown> {
  insertId?: number;
  id?: string;
}

async function main(): Promise<void> {
  const email = `chat43-${randomBytes(6).toString('hex')}@example.test`;
  const [userResult] = await mysql.execute<Row[]>("INSERT INTO users (email, password_hash, role) VALUES (?, 'x', 'user')", [email]);
  const userId = Number((userResult as unknown as { insertId: number }).insertId);
  const token = randomBytes(32).toString('base64url');
  await redis.set(REDIS_KEYS.authSession(token), JSON.stringify({ userId, role: 'user' }), 'EX', 600);
  const conversationId = ulid().toLowerCase();
  await mysql.execute('INSERT INTO conversations (id, user_id, title) VALUES (?, ?, ?)', [conversationId, userId, 'issue43 验收']);

  const cookies = { fc_sess: token };
  const results: Array<Record<string, unknown>> = [];

  for (const text of cases) {
    const t0 = Date.now();
    const res = await app.inject({
      method: 'POST',
      url: `/api/conversations/${conversationId}/messages`,
      cookies,
      payload: { text }, // 注意：不带 taskType
    });
    if (res.statusCode !== 202) throw new Error(`提交失败 ${res.statusCode}: ${res.body.slice(0, 200)}`);
    const body = res.json<{ turn: { id: string } }>();

    let events: Array<{ kind: string; data: unknown }> = [];
    const waitStart = Date.now();
    while (Date.now() - waitStart < 120_000) {
      const rows = await redis.lrange(REDIS_KEYS.progressLog(body.turn.id), 0, -1);
      events = rows.map((r) => JSON.parse(r) as { kind: string; data: unknown });
      if (events.some((e) => e.kind === 'done')) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    const elapsed = Date.now() - t0;
    // issue #51 验收：贴事件序列（只 kind 与 ms，不贴正文）；
    // 连续的 text 合并显示，否则一个字的增量会刷成几百段
    const rawKinds = events
      .filter((e) => e.kind === 'thought' || e.kind === 'text' || e.kind === 'done')
      .map((e) => {
        if (e.kind === 'thought') {
          const d = e.data as { ms: number; live?: boolean };
          return `thought(ms=${d.ms}${d.live ? ' live' : ''})`;
        }
        return e.kind;
      });
    const timeline: string[] = [];
    for (const k of rawKinds) {
      if (k === 'text' && timeline.at(-1) === 'text') continue;
      timeline.push(k);
    }
    console.log(`事件序列：${timeline.join(' → ')}`);
    const reply = events
      .filter((e) => e.kind === 'text')
      .map((e) => (e.data as { delta: string }).delta)
      .join('');
    const done = events.find((e) => e.kind === 'done')?.data as
      | { status: string; taskId: string | null; error?: string }
      | undefined;

    const [taskRows] = await mysql.execute<Row[]>('SELECT id FROM tasks WHERE conversation_id = ?', [conversationId]);
    const tasksNow = (taskRows as unknown as Row[]).length;
    results.push({
      text,
      elapsedMs: elapsed,
      status: done?.status ?? 'no-done',
      taskId: done?.taskId ?? null,
      tasksInConversation: tasksNow,
      replyPreview: reply.replace(/\s+/g, ' ').slice(0, 140),
    });
    console.log(`\n=== 「${text}」 ===`);
    console.log(`耗时 ${elapsed}ms  状态 ${done?.status ?? '?'}  taskId ${done?.taskId ?? '（无 → 未起沙箱）'}`);
    console.log(`会话内 task 数：${tasksNow}`);
    console.log(`回复（前 140 字）：${reply.replace(/\s+/g, ' ').slice(0, 140)}`);
  }

  console.log('\n=== JSON ===');
  console.log(JSON.stringify(results, null, 2));

  await mysql.execute(
    'DELETE messages FROM messages JOIN conversations ON conversations.id = messages.conversation_id WHERE conversations.user_id = ?',
    [userId],
  );
  await mysql.execute('DELETE FROM tasks WHERE user_id = ?', [userId]);
  await mysql.execute('DELETE FROM conversations WHERE user_id = ?', [userId]);
  await mysql.execute('DELETE FROM users WHERE id = ?', [userId]);
  await redis.del(REDIS_KEYS.authSession(token));
  await app.close();
  redis.disconnect();
  await mysql.end();
  await closeRabbitmq();
}

main().catch((e: unknown) => {
  console.error('失败：', (e as Error).message);
  process.exitCode = 1;
});
