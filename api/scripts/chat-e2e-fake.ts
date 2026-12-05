// issue #43 review 意见 4 的本地验证：以 e2e 同款环境（NODE_ENV=test + LLM_PROVIDER=fake）
// 起 api，打三条消息，确认「你好」只回复不建任务、要网页才建任务。
// 用法：NODE_ENV=test LLM_PROVIDER=fake npx tsx scripts/chat-e2e-fake.ts（在 api/ 下）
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
registerConversationTaskRoutes(app, {
  mysql,
  redis,
  amqpUrl: config.amqpUrl,
  llm: config.llm,
  dailyTokenBudget: config.dailyTokenBudget,
  dailyTokenBudgetPerUser: config.dailyTokenBudgetPerUser,
  fakeLlm: true, // e2e 假模式
});
registerTurnRoutes(app, { mysql, redis });

const cases = ['你好', '解释一下 HTTP', '帮我做一个咖啡馆网站'] as const;

interface Row extends Record<string, unknown> {
  insertId?: number;
}

async function main(): Promise<void> {
  const email = `chat-e2e-${randomBytes(6).toString('hex')}@example.test`;
  const [ins] = await mysql.execute<Row[]>("INSERT INTO users (email, password_hash, role) VALUES (?, 'x', 'user')", [email]);
  const userId = Number((ins as unknown as { insertId: number }).insertId);
  const token = randomBytes(32).toString('base64url');
  await redis.set(REDIS_KEYS.authSession(token), JSON.stringify({ userId, role: 'user' }), 'EX', 600);
  const conversationId = ulid().toLowerCase();
  await mysql.execute('INSERT INTO conversations (id, user_id, title) VALUES (?, ?, ?)', [conversationId, userId, 'e2e-fake']);

  for (const text of cases) {
    const res = await app.inject({
      method: 'POST',
      url: `/api/conversations/${conversationId}/messages`,
      cookies: { fc_sess: token },
      payload: { text },
    });
    if (res.statusCode !== 202) throw new Error(`提交失败 ${res.statusCode}: ${res.body.slice(0, 200)}`);
    const body = res.json<{ turn: { id: string } }>();

    let events: Array<{ kind: string; data: unknown }> = [];
    const start = Date.now();
    while (Date.now() - start < 20_000) {
      const rows = await redis.lrange(REDIS_KEYS.progressLog(body.turn.id), 0, -1);
      events = rows.map((r) => JSON.parse(r) as { kind: string; data: unknown });
      if (events.some((e) => e.kind === 'done')) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    const reply = events.filter((e) => e.kind === 'text').map((e) => (e.data as { delta: string }).delta).join('');
    const done = events.find((e) => e.kind === 'done')?.data as { taskId: string | null } | undefined;
    const [taskRows] = await mysql.execute<Row[]>('SELECT id FROM tasks WHERE conversation_id = ?', [conversationId]);
    console.log(`「${text}」 → taskId=${done?.taskId ?? 'null'}  会话内任务数=${(taskRows as unknown as Row[]).length}  回复=${reply.slice(0, 50)}`);
  }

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
