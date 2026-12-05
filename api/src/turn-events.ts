// 对话回合的 SSE 订阅（issue #43）。
//
// 复用任务的进度通道（`progress:<turnId>`）与回放机制：前端订阅 `/api/turns/:id/events`，
// 收到的事件形状与任务进度一致（CONTRACTS §5），所以前端只需要多认 `kind: 'text'`
// 和 done 里的 `taskId`。
import type { FastifyInstance, FastifyReply } from 'fastify';
import type { Redis } from 'ioredis';
import type { Pool, RowDataPacket } from 'mysql2/promise';
import { isTerminal, REDIS_KEYS } from '@fcloud/shared';
import { authenticatedUser, createAuthHooks } from './auth.js';
import { HttpError } from './http-error.js';
import { isResourceId } from './task-data.js';

const heartbeatMs = 20_000;
const maxPendingBytes = 8 * 1024 * 1024;
/** 回合事件允许的类型（比任务多一个 text；thought 与 worker 一致，issue #51）。 */
const turnKinds = new Set(['status', 'step', 'tool', 'thought', 'log', 'artifact', 'error', 'done', 'text']);

interface TurnFrame {
  seq: number;
  done: boolean;
  data: string;
}

function parseTurnFrame(data: string, turnId: string): TurnFrame | undefined {
  try {
    const event = JSON.parse(data) as Record<string, unknown> | null;
    if (
      event?.v !== 1 ||
      event.turnId !== turnId ||
      typeof event.seq !== 'number' ||
      !Number.isSafeInteger(event.seq) ||
      event.seq < 1 ||
      typeof event.ts !== 'string' ||
      typeof event.kind !== 'string' ||
      !turnKinds.has(event.kind) ||
      !Object.hasOwn(event, 'data')
    ) {
      return;
    }
    return { seq: event.seq, done: event.kind === 'done', data: JSON.stringify(event) };
  } catch {
    // 忽略格式错误的历史条目，不打日志（可能含用户内容）
    return;
  }
}

function resumeSequence(header: unknown): number {
  if (typeof header !== 'string' || !/^\d+$/.test(header)) return 0;
  const seq = Number(header);
  return Number.isSafeInteger(seq) ? seq : 0;
}

/** 用 Redis 记录 turn → conversationId 的归属（回合不落库，这是唯一的绑定关系）。 */
export function turnOwnerKey(turnId: string): string {
  return `turn:${turnId}`;
}

export async function recordTurnOwner(redis: Pick<Redis, 'set'>, turnId: string, conversationId: string): Promise<void> {
  await redis.set(turnOwnerKey(turnId), conversationId, 'EX', 24 * 60 * 60);
}

export function registerTurnRoutes(app: FastifyInstance, options: { mysql: Pool; redis: Redis }): void {
  const { mysql, redis } = options;
  const { requireUser } = createAuthHooks(options);
  const activeStreams = new Set<() => void>();
  let stopping = false;

  app.addHook('preClose', async () => {
    stopping = true;
    for (const stop of activeStreams) stop();
  });

  app.get<{ Params: { id: string }; Querystring: { conversationId?: string } }>(
    '/api/turns/:id/events',
    { preHandler: requireUser, exposeHeadRoute: false },
    async (request, reply) => {
      const userId = authenticatedUser(request).id;
      const turnId = request.params.id;
      if (!isResourceId(turnId)) throw new HttpError(404, 'NOT_FOUND', '对话回合不存在');
      if (stopping) throw new HttpError(503, 'SERVICE_UNAVAILABLE', '进度服务暂不可用');

      // 归属校验：turn → conversation 的绑定记在 Redis；会话再校验是不是这个用户的。
      // 双重校验避免「猜到 turnId 就能读到别人对话内容」。
      const conversationId = request.query.conversationId;
      if (typeof conversationId !== 'string') throw new HttpError(404, 'NOT_FOUND', '对话回合不存在');
      const bound = await redis.get(turnOwnerKey(turnId));
      if (bound !== conversationId) throw new HttpError(404, 'NOT_FOUND', '对话回合不存在');
      if (!(await ownsConversation(mysql, userId, conversationId))) {
        throw new HttpError(404, 'NOT_FOUND', '对话回合不存在');
      }
      const exists = (await redis.llen(REDIS_KEYS.progressLog(turnId))) > 0;
      if (!exists) throw new HttpError(404, 'NOT_FOUND', '对话回合不存在');

      await streamTurn({ redis, turnId, reply, request, activeStreams });
      return reply;
    },
  );

  void isTerminal;
}

async function ownsConversation(mysql: Pool, userId: number, conversationId: string): Promise<boolean> {
  if (!isResourceId(conversationId)) return false;
  const [rows] = await mysql.execute<RowDataPacket[]>(
    'SELECT id FROM conversations WHERE id = ? AND user_id = ? AND deleted_at IS NULL',
    [conversationId, userId],
  );
  return rows.length > 0;
}

/** 把回合的事件流出去：先回放 Redis 里的历史，再订阅新事件；结束时关闭。 */
async function streamTurn(opts: {
  redis: Redis;
  turnId: string;
  reply: FastifyReply;
  request: { log: { warn(msg: string): void } };
  activeStreams: Set<() => void>;
}): Promise<void> {
  const { redis, turnId, reply, activeStreams } = opts;
  const raw = reply.raw;
  if (raw.destroyed) {
    reply.hijack();
    return;
  }
  const channel = REDIS_KEYS.progressChannel(turnId);
  const subscriber = redis.duplicate({ lazyConnect: true, retryStrategy: () => null });
  let buffered: TurnFrame[] | undefined = [];
  let lastSent = 0;
  let heartbeat: NodeJS.Timeout | undefined;
  let stopped = false;

  function stop(): void {
    if (stopped) return;
    stopped = true;
    buffered = undefined;
    activeStreams.delete(stop);
    clearInterval(heartbeat);
    subscriber.disconnect();
    if (reply.sent && !raw.destroyed && !raw.writableEnded) raw.end();
  }

  function writeFrame(message: string): void {
    if (stopped || raw.destroyed || raw.writableEnded) return;
    if (raw.writableLength >= maxPendingBytes) {
      raw.destroy();
      stop();
      return;
    }
    raw.write(message);
  }

  function send(frame: TurnFrame): void {
    if (frame.seq > lastSent) {
      writeFrame(`event: progress\nid: ${frame.seq}\ndata: ${frame.data}\n\n`);
      lastSent = frame.seq;
    }
    if (frame.done) stop();
  }

  async function readHistory(): Promise<void> {
    const history = await redis.lrange(REDIS_KEYS.progressLog(turnId), 0, -1);
    if (!buffered) return;
    for (const data of history) {
      const frame = parseTurnFrame(data, turnId);
      if (frame) buffered.push(frame);
    }
  }

  function replayHistory(): void {
    if (!buffered) return;
    const replay = buffered;
    buffered = undefined;
    for (const frame of replay.sort((a, b) => a.seq - b.seq)) {
      if (stopped) break;
      send(frame);
    }
  }

  activeStreams.add(stop);
  raw.once('close', stop);
  raw.once('error', () => {
    raw.destroy();
    stop();
  });
  subscriber.once('close', stop);
  subscriber.on('error', () => {
    /* close 处理器会收尾 */
  });
  subscriber.on('message', (messageChannel, data) => {
    if (stopped || messageChannel !== channel) return;
    const frame = parseTurnFrame(data, turnId);
    if (!frame) return;
    if (buffered) buffered.push(frame);
    else send(frame);
  });

  try {
    await subscriber.connect();
    await subscriber.subscribe(channel);
    await readHistory();
    // 历史里有 done 说明回合已结束：回放完就关
    if (stopped) throw new Error('closed during setup');
    reply.hijack();
    raw.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      'x-accel-buffering': 'no',
      connection: 'close',
    });
    raw.flushHeaders();
    replayHistory();
    if (!stopped) {
      heartbeat = setInterval(() => {
        if (!stopped) writeFrame(': ping\n\n');
      }, heartbeatMs);
    }
  } catch {
    stop();
    if (raw.destroyed) {
      reply.hijack();
      return;
    }
    if (!reply.sent) throw new HttpError(503, 'SERVICE_UNAVAILABLE', '进度服务暂不可用');
    raw.destroy();
    opts.request.log.warn('Turn progress stream failed');
  }
}

/** 供测试用：判断一个 turn 是否已结束（读 Redis 里的 done）。 */
export async function turnEnded(redis: Redis, turnId: string): Promise<boolean> {
  const rows = await redis.lrange(REDIS_KEYS.progressLog(turnId), 0, -1);
  for (const r of rows) {
    const frame = parseTurnFrame(r, turnId);
    if (frame?.done) return true;
  }
  return false;
}

export { isTerminal, resumeSequence };
