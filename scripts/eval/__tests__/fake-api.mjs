// 假 fcloud API：只实现评测脚本用到的那几个端点，用来测 run.mjs 的流程。
//
// 为什么不连真环境：评测脚本的流程（建会话 → 发消息 → 等 SSE → 追问 → 自动继续 → 清理 → resume）
// 要能在 CI 和任何人的机器上跑到，不能依赖 MySQL / Redis / 真模型。
//
// 这个服务器刻意做成「最小但形状正确」：SSE 帧、202 响应体、404/429 错误体都按 CONTRACTS 来，
// 这样脚本里解析 SSE / 读 turn done 的代码走的是真实路径。
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';

export const CONVERSATION_ID = '01k0000000000000000000conv';
export const OTHER_CONVERSATION_ID = '01k0000000000000000000othr';

/** 一条 ULID 形状的 id（26 位，小写 Crockford base32）。 */
export function ulidLike(seed = 0) {
  const alphabet = '0123456789abcdefghjkmnpqrstvwxyz';
  const stamp = String(seed).padStart(10, '0');
  const random = randomBytes(16).toString('hex').replace(/[^0-9a-f]/g, '').slice(0, 16);
  return `${stamp}${random}`.slice(0, 26);
}

/**
 * 造一个假服务器。
 *
 * `behavior` 决定每次发消息会发生什么（按调用序号取，用完了重复最后一条）：
 *   - { build: true, status: 'done', url }    → 对话回合里模型调了 build，任务 done
 *   - { build: false, reply }                  → 只聊天
 *   - { build: true, status: 'failed' }        → 建了任务但失败
 *   - { byTurn: {...} }                        → 同一条消息里第一条回合 done 带 taskId
 *
 * 记录下来的 `calls` 让断言能看「发了什么消息、带了哪些 uploadIds、删了哪些会话」。
 */
export async function startFakeApi(behavior = {}) {
  const calls = { messages: [], conversations: [], uploads: [], deletes: [], sends: 0 };
  const state = {
    /** uploadId → { name, size, contentType } */
    uploads: new Map(),
    /** taskId → task 记录 */
    tasks: new Map(),
    /** conversationId → { id, title } */
    conversations: new Map(),
    /** turnId → 事件数组（data 已是字符串） */
    turnEvents: new Map(),
    /** taskId → 事件数组 */
    taskEvents: new Map(),
  };
  const behaviors = Array.isArray(behavior) ? behavior : [behavior];
  let messageIndex = 0;

  const server = createServer((request, response) => {
    void handle(request, response);
  });

  async function readBody(request) {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const text = Buffer.concat(chunks).toString('utf8');
    if (!text) return undefined;
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }

  function json(response, status, payload) {
    const body = payload === undefined ? '' : JSON.stringify(payload);
    response.writeHead(status, { 'content-type': 'application/json' });
    response.end(body);
  }

  function sse(response, events) {
    response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' });
    for (const event of events) {
      response.write(`event: progress\nid: ${event.seq}\ndata: ${JSON.stringify(event)}\n\n`);
    }
    response.end();
  }

  /** 给一个 turn 造事件：一条 status + 若干 text + 一条 done。 */
  function makeTurnEvents(turnId, data) {
    const events = [
      { v: 1, turnId, seq: 1, ts: now(), kind: 'status', data: { status: 'running' } },
    ];
    if (data.reply) {
      events.push({ v: 1, turnId, seq: 2, ts: now(), kind: 'text', data: { delta: data.reply } });
    }
    events.push({
      v: 1, turnId, seq: events.length + 1, ts: now(), kind: 'done',
      data: { status: 'done', taskId: data.taskId ?? null, ...(data.error ? { error: data.error } : {}) },
    });
    return events;
  }

  function makeTaskEvents(taskId, status, url) {
    return [
      { v: 1, taskId, seq: 1, ts: now(), kind: 'status', data: { status: 'running' } },
      { v: 1, taskId, seq: 2, ts: now(), kind: 'done', data: { status, url } },
    ];
  }

  async function handle(request, response) {
    const url = new URL(request.url, 'http://127.0.0.1');
    const path = url.pathname;
    const method = request.method;
    // 任何请求都必须带正确的 cookie：脚本的 401 分支靠它触发
    // PUT 预签名地址除外 —— 浏览器直传对象存储时不带 api 的 Cookie（CONTRACTS §8）。
    if (method !== 'PUT' && request.headers.cookie !== `fc_sess=${TEST_TOKEN}`) {
      return json(response, 401, { error: { code: 'UNAUTHENTICATED', message: '请先登录' } });
    }

    // GET /api/me
    if (method === 'GET' && path === '/api/me') {
      return json(response, 200, { user: { id: 7, email: 'eval@example.test', role: 'user', createdAt: now() } });
    }

    // POST /api/uploads
    if (method === 'POST' && path === '/api/uploads') {
      const body = await readBody(request);
      calls.uploads.push(body);
      const uploadId = ulidLike(calls.uploads.length);
      state.uploads.set(uploadId, { name: body.filename, size: body.size, contentType: body.contentType });
      return json(response, 201, {
        uploadId,
        putUrl: `${origin}/fake-put/${uploadId}`,
        expiresIn: 900,
        name: body.filename,
        size: body.size,
        contentType: body.contentType,
      });
    }

    // PUT 预签名地址：只记下来，不校验内容
    if (method === 'PUT' && path.startsWith('/fake-put/')) {
      await readBody(request);
      return json(response, 200, { ok: true });
    }

    // POST /api/conversations
    if (method === 'POST' && path === '/api/conversations') {
      const body = await readBody(request);
      const id = ulidLike(calls.conversations.length + 900);
      state.conversations.set(id, { id, title: body?.title ?? '' });
      calls.conversations.push({ id, title: body?.title ?? '' });
      return json(response, 201, { conversation: { id, title: body?.title ?? '', createdAt: now(), updatedAt: now() } });
    }

    // DELETE /api/conversations/:id
    if (method === 'DELETE' && /^\/api\/conversations\/[^/]+$/.test(path)) {
      const id = decodeURIComponent(path.split('/').pop());
      calls.deletes.push(id);
      state.conversations.delete(id);
      response.writeHead(204);
      return response.end();
    }

    // GET /api/conversations/:id
    if (method === 'GET' && /^\/api\/conversations\/[^/]+$/.test(path)) {
      const id = decodeURIComponent(path.split('/').pop());
      const conversation = state.conversations.get(id);
      if (!conversation) return json(response, 404, { error: { code: 'NOT_FOUND', message: '会话不存在' } });
      return json(response, 200, { conversation, messages: [], tasks: [] });
    }

    // POST /api/conversations/:id/messages
    if (method === 'POST' && /^\/api\/conversations\/[^/]+\/messages$/.test(path)) {
      const conversationId = decodeURIComponent(path.split('/')[3]);
      const body = await readBody(request);
      calls.sends += 1;
      calls.messages.push({ conversationId, ...body });
      if (!state.conversations.has(conversationId)) {
        return json(response, 404, { error: { code: 'NOT_FOUND', message: '会话不存在' } });
      }
      // 未知 uploadId（脚本自己造的假 id）也照收：这个服务器只测流程，不测归属
      const spec = behaviors[Math.min(messageIndex, behaviors.length - 1)] ?? {};
      messageIndex += 1;

      const turnId = ulidLike(messageIndex + 500);
      let taskId = null;
      if (spec.build) {
        taskId = ulidLike(messageIndex + 700);
        const status = spec.status ?? 'done';
        const url = spec.url ?? (status === 'done' ? `http://files.test/${taskId}/` : null);
        state.tasks.set(taskId, {
          id: taskId,
          conversationId,
          type: spec.type ?? 'site',
          status,
          prompt: body.text ?? '',
          url,
          error: null,
          attempt: 1,
          tokensIn: spec.tokensIn ?? 100_000,
          tokensOut: spec.tokensOut ?? 2_000,
          createdAt: now(),
          startedAt: now(),
          finishedAt: now(),
        });
        state.taskEvents.set(taskId, makeTaskEvents(taskId, status, url));
      }
      state.turnEvents.set(turnId, makeTurnEvents(turnId, { reply: spec.reply ?? '', taskId }));
      return json(response, 202, {
        message: { id: messageIndex, conversationId, taskId: null, role: 'user', content: { type: 'text', text: body.text ?? '' }, createdAt: now() },
        turn: { id: turnId, conversationId, messageId: String(messageIndex), status: 'streaming', taskId: null, reply: '', error: null, tokensIn: 0, tokensOut: 0, createdAt: now() },
      });
    }

    // GET /api/turns/:id/events
    if (method === 'GET' && /^\/api\/turns\/[^/]+\/events$/.test(path)) {
      const turnId = decodeURIComponent(path.split('/')[3]);
      const events = state.turnEvents.get(turnId);
      if (!events) return json(response, 404, { error: { code: 'NOT_FOUND', message: '对话回合不存在' } });
      return sse(response, events);
    }

    // GET /api/tasks/:id/events
    if (method === 'GET' && /^\/api\/tasks\/[^/]+\/events$/.test(path)) {
      const taskId = decodeURIComponent(path.split('/')[3]);
      const events = state.taskEvents.get(taskId);
      if (!events) return json(response, 404, { error: { code: 'NOT_FOUND', message: '任务不存在' } });
      return sse(response, events);
    }

    // GET /api/tasks/:id/metrics
    if (method === 'GET' && /^\/api\/tasks\/[^/]+\/metrics$/.test(path)) {
      const taskId = decodeURIComponent(path.split('/')[3]);
      const task = state.tasks.get(taskId);
      if (!task) return json(response, 404, { error: { code: 'NOT_FOUND', message: '任务不存在' } });
      return json(response, 200, {
        metrics: {
          taskId,
          status: task.status,
          type: task.type,
          attempt: task.attempt,
          tokensIn: task.tokensIn,
          tokensOut: task.tokensOut,
          durationMs: 42_000,
          finished: true,
          turns: 3,
          toolCalls: 6,
          sampledEvents: 12,
          truncated: false,
          verify: {
            status: task.status === 'done' ? 'done' : 'failed',
            checks: [{ name: 'verify.desktop.console', ok: true }],
            screenshots: [`http://files.test/${taskId}/shot.png`],
            verified: true,
          },
        },
      });
    }

    // GET /api/tasks/:id
    if (method === 'GET' && /^\/api\/tasks\/[^/]+$/.test(path) && !path.endsWith('/queue')) {
      const taskId = decodeURIComponent(path.split('/').pop());
      const task = state.tasks.get(taskId);
      if (!task) return json(response, 404, { error: { code: 'NOT_FOUND', message: '任务不存在' } });
      return json(response, 200, { task });
    }

    return json(response, 404, { error: { code: 'NOT_FOUND', message: `没有这个路由：${method} ${path}` } });
  }

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const origin = `http://127.0.0.1:${address.port}`;

  return {
    origin,
    calls,
    state,
    /** 关掉服务器（测试 finally 里一定要调，否则 Node 不退出）。 */
    async close() {
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

function now() {
  return new Date().toISOString();
}

/** 假服务器的合法 token（与 `TEST_COOKIE` 一致）；其余一律 401。 */
const TEST_TOKEN = 'a'.repeat(43);

/** 一个能被假服务器接受的 cookie。 */
export const TEST_COOKIE = `fc_sess=${TEST_TOKEN}`;
