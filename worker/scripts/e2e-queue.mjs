// 一次真正的端到端验收（issue #5 第一条验收）：手动往 fcloud.tasks 发一条消息，
// 由真实的 worker 主进程消费，最后确认产物能通过 nginx 打开。
//
//   node worker/scripts/e2e-queue.mjs            # 造任务 + 发消息 + 等待结果
//   node worker/scripts/e2e-queue.mjs --watch    # 只发消息，由外部 worker 消费
//
// 它会：建用户/会话/任务（queued）→ 投递 {v:1, taskId, type:'site', attempt:0} →
// 轮询 tasks 表直到终态 → 打印 url 并请求一次 http://127.0.0.1:8088/p/<taskId>/。
import mysql from 'mysql2/promise';
import amqp from 'amqplib';
import { randomUUID } from 'node:crypto';

const MYSQL_URL = process.env.MYSQL_URL ?? 'mysql://fcloud:fcloud@127.0.0.1:3306/fcloud';
const AMQP_URL = process.env.AMQP_URL ?? 'amqp://fcloud:fcloud@127.0.0.1:5672';
const FILES_BASE = process.env.FILES_BASE_URL ?? 'http://127.0.0.1:8088/p';

/** ULID 的极简实现（26 位 Crockford Base32，与 CONTRACTS §1 一致：小写）。 */
const CROCKFORD = '0123456789abcdefghjkmnpqrstvwxyz';
function ulid() {
  const time = Date.now();
  let out = '';
  let t = time;
  for (let i = 0; i < 10; i++) {
    out = CROCKFORD[t % 32] + out;
    t = Math.floor(t / 32);
  }
  const bytes = new Uint8Array(16);
  for (let i = 0; i < 16; i++) bytes[i] = Math.floor(Math.random() * 256);
  let random = '';
  for (let i = 0; i < 16; i++) random += CROCKFORD[bytes[i] % 32];
  return (out + random).toLowerCase();
}

export async function seedTask({ prompt = '做一个番茄钟网页', type = 'site' } = {}) {
  const conn = await mysql.createConnection(MYSQL_URL);
  try {
    const taskId = ulid();
    const conversationId = ulid();
    const [userRes] = await conn.query(
      "INSERT INTO users (email, password_hash, role) VALUES (?, 'x', 'user')",
      [`e2e-${randomUUID()}@example.com`],
    );
    const userId = userRes.insertId;
    await conn.query('INSERT INTO conversations (id, user_id, title) VALUES (?, ?, ?)', [conversationId, userId, 'e2e 验收']);
    await conn.query('INSERT INTO tasks (id, conversation_id, user_id, type, status, prompt) VALUES (?, ?, ?, ?, ?, ?)', [
      taskId,
      conversationId,
      userId,
      type,
      'queued',
      prompt,
    ]);
    await conn.query('INSERT INTO messages (conversation_id, task_id, role, content) VALUES (?, ?, ?, ?)', [
      conversationId,
      taskId,
      'user',
      JSON.stringify({ type: 'text', text: prompt }),
    ]);
    return { taskId, conversationId, userId };
  } finally {
    await conn.end();
  }
}

export async function publishTask({ taskId, type = 'site', attempt = 0 }) {
  const conn = await amqp.connect(AMQP_URL);
  try {
    const ch = await conn.createChannel();
    const payload = JSON.stringify({ v: 1, taskId, type, attempt });
    ch.publish('', 'fcloud.tasks', Buffer.from(payload), {
      persistent: true,
      contentType: 'application/json',
    });
    await ch.close();
  } finally {
    await conn.close();
  }
}

export async function waitForTerminal(taskId, timeoutMs = 300_000) {
  const conn = await mysql.createConnection(MYSQL_URL);
  try {
    const started = Date.now();
    while (Date.now() - started < timeoutMs) {
      const [rows] = await conn.query('SELECT status, url, error, tokens_in, tokens_out FROM tasks WHERE id = ?', [taskId]);
      const row = rows[0];
      if (row && ['done', 'failed', 'canceled'].includes(row.status)) return row;
      await new Promise((r) => setTimeout(r, 1000));
    }
    throw new Error(`任务 ${taskId} 在 ${timeoutMs / 1000}s 内没有进入终态`);
  } finally {
    await conn.end();
  }
}

export async function fetchArtifact(url) {
  const { get } = await import('node:http');
  return await new Promise((resolve, reject) => {
    const u = new URL(url);
    get(u, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => (body += c));
      res.on('end', () => resolve({ status: res.statusCode, contentType: res.headers['content-type'], body }));
    }).on('error', reject);
  });
}

const main = async () => {
  const watchOnly = process.argv.includes('--watch');
  const prompt = process.argv.slice(2).filter((a) => !a.startsWith('--')).join(' ') || '做一个番茄钟网页';
  const seeded = await seedTask({ prompt });
  console.log(`已建任务 ${seeded.taskId}（queued）`);
  await publishTask({ taskId: seeded.taskId });
  console.log(`已投递到 fcloud.tasks：{v:1,taskId:${seeded.taskId},type:"site",attempt:0}`);
  if (watchOnly) {
    console.log('等待外部 worker 消费…');
  }
  const row = await waitForTerminal(seeded.taskId);
  console.log(`\n终态：${row.status}`);
  if (row.url) {
    const page = await fetchArtifact(row.url);
    console.log(`打开 ${row.url} → HTTP ${page.status}，Content-Type: ${page.contentType}`);
    console.log(`前 120 字节：${page.body.slice(0, 120).replace(/\n/g, ' ')}`);
  } else if (row.error) {
    console.log(`错误：${row.error}`);
  }
  console.log(`token：in ${row.tokens_in} / out ${row.tokens_out}`);
  process.exitCode = row.status === 'done' && String(row.url ?? '').startsWith(FILES_BASE) ? 0 : 1;
};

if (import.meta.url === `file://${process.argv[1].replace(/\\/g, '/')}` || process.argv[1]?.endsWith('e2e-queue.mjs')) {
  main().catch((e) => {
    console.error(`e2e 失败：${e.message}`);
    process.exitCode = 1;
  });
}
