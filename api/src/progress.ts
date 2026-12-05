import { isTerminal, REDIS_KEYS } from '@fcloud/shared';
import type { FastifyInstance } from 'fastify';
import type { Redis } from 'ioredis';
import type { Pool } from 'mysql2/promise';
import { authenticatedUser, createAuthHooks } from './auth.js';
import { HttpError } from './http-error.js';
import { findOwnedTask } from './task-data.js';

const heartbeatMs = 20_000;
const maxPendingBytes = 8 * 1024 * 1024;
const progressKinds = new Set(['status', 'step', 'tool', 'thought', 'log', 'artifact', 'error', 'done']);

interface Frame {
  seq: number;
  done: boolean;
  data: string;
}

function parseFrame(data: string, taskId: string): Frame | undefined {
  try {
    const event = JSON.parse(data) as Record<string, unknown> | null;
    if (event?.v !== 1 || event.taskId !== taskId || typeof event.seq !== 'number' ||
        !Number.isSafeInteger(event.seq) || event.seq < 1 || typeof event.ts !== 'string' ||
        typeof event.kind !== 'string' || !progressKinds.has(event.kind) || !Object.hasOwn(event, 'data')) return;
    return { seq: event.seq, done: event.kind === 'done', data: JSON.stringify(event) };
  } catch {
    // Ignore malformed Redis entries without logging their contents.
  }
}

function resumeSequence(header: unknown): number {
  if (typeof header !== 'string' || !/^\d+$/.test(header)) return 0;
  const seq = Number(header);
  return Number.isSafeInteger(seq) ? seq : 0;
}

export function registerProgressRoutes(app: FastifyInstance, options: { mysql: Pool; redis: Redis }): void {
  const { mysql, redis } = options;
  const { requireUser } = createAuthHooks(options);
  const activeStreams = new Set<() => void>();
  let stopping = false;

  app.addHook('preClose', async () => {
    stopping = true;
    for (const stop of activeStreams) stop();
  });

  app.get<{ Params: { id: string } }>('/api/tasks/:id/events', {
    preHandler: requireUser,
    exposeHeadRoute: false,
  }, async (request, reply) => {
    const userId = authenticatedUser(request).id;
    const task = await findOwnedTask(mysql, userId, request.params.id);
    if (!task) throw new HttpError(404, 'NOT_FOUND', '任务不存在');
    if (stopping) throw new HttpError(503, 'SERVICE_UNAVAILABLE', '进度服务暂不可用');

    const raw = reply.raw;
    if (raw.destroyed) return reply.hijack();
    const { id } = task;
    const channel = REDIS_KEYS.progressChannel(id);
    // On a Redis disconnect, have the browser reconnect and recover missed events from the log.
    const subscriber = redis.duplicate({ lazyConnect: true, retryStrategy: () => null });
    let buffered: Frame[] | undefined = [];
    let lastSent = resumeSequence(request.headers['last-event-id']);
    let heartbeat: NodeJS.Timeout | undefined;
    let checkingStatus = false;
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
      // Bound the bytes queued for a stalled client. EventSource can resume from its last event ID.
      if (raw.writableLength >= maxPendingBytes) {
        raw.destroy();
        stop();
        return;
      }
      raw.write(message);
    }

    function send(frame: Frame): void {
      if (frame.seq > lastSent) {
        writeFrame(`event: progress\nid: ${frame.seq}\ndata: ${frame.data}\n\n`);
        lastSent = frame.seq;
      }
      if (frame.done) stop();
    }

    async function readHistory(): Promise<void> {
      const history = await redis.lrange(REDIS_KEYS.progressLog(id), 0, -1);
      if (!buffered) return;
      for (const data of history) {
        const frame = parseFrame(data, id);
        if (frame) buffered.push(frame);
      }
    }

    function replayHistory(): void {
      if (!buffered) return;
      const replay = buffered;
      buffered = undefined;
      for (const frame of replay.sort((left, right) => left.seq - right.seq)) {
        if (stopped) break;
        send(frame);
      }
    }

    async function taskEnded(): Promise<boolean> {
      const current = await findOwnedTask(mysql, userId, id);
      return !current || isTerminal(current.status);
    }

    async function onHeartbeat(): Promise<void> {
      if (stopped || checkingStatus) return;
      checkingStatus = true;
      try {
        const ended = await taskEnded();
        if (stopped) return;
        if (ended) {
          buffered = [];
          await readHistory();
          replayHistory();
          stop();
        } else {
          writeFrame(': ping\n\n');
        }
      } catch {
        stop();
        request.log.warn('Task progress stream failed');
      } finally {
        checkingStatus = false;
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
      // The setup catch or close handler will handle the failure without logging Redis details.
    });
    subscriber.on('message', (messageChannel, data) => {
      if (stopped || messageChannel !== channel) return;
      const frame = parseFrame(data, id);
      if (!frame) return;
      if (buffered) buffered.push(frame);
      else send(frame);
    });

    try {
      // Buffer live messages during replay setup. A frame present in both sources is sent only once.
      await subscriber.connect();
      await subscriber.subscribe(channel);
      await readHistory();
      const ended = await taskEnded();
      if (ended && !stopped) await readHistory();
      if (stopped) throw new Error('Progress stream closed during setup.');

      reply.hijack();
      raw.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        'x-accel-buffering': 'no',
        // Release the HTTP/1.1 socket once this stream ends, including during server shutdown.
        connection: 'close',
      });
      raw.flushHeaders();
      replayHistory();
      if (ended) stop();
      if (!stopped) heartbeat = setInterval(onHeartbeat, heartbeatMs);
    } catch {
      stop();
      if (raw.destroyed) return reply.hijack();
      if (!reply.sent) throw new HttpError(503, 'SERVICE_UNAVAILABLE', '进度服务暂不可用');
      raw.destroy();
      request.log.warn('Task progress stream failed');
    }
    return reply;
  });
}
