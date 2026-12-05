import { setTimeout as delay } from 'node:timers/promises';
import { LIMITS, REDIS_KEYS } from '@fcloud/shared';
import type { ProgressEvent } from '@fcloud/shared';
import { Redis } from 'ioredis';
import { ConfigurationError, loadLocalEnvironment, parseRedisConfig } from './config.js';
import { isResourceId } from './task-data.js';

type Step = (base: Pick<ProgressEvent, 'v' | 'taskId' | 'seq' | 'ts'>) => ProgressEvent;

const steps: Step[] = [
  (base) => ({ ...base, kind: 'status', data: { status: 'running' } }),
  (base) => ({ ...base, kind: 'step', data: { title: '模拟创建网站' } }),
  (base) => ({ ...base, kind: 'log', data: { text: '已生成模拟构建输出' } }),
  (base) => ({ ...base, kind: 'status', data: { status: 'verifying' } }),
  (base) => ({ ...base, kind: 'done', data: { status: 'done', url: null } }),
];

async function publishStep(redis: Redis, taskId: string, step: Step): Promise<void> {
  const log = REDIS_KEYS.progressLog(taskId);
  for (let attempt = 0; attempt < 5; attempt++) {
    // Keep sequence allocation and publication consistent with the tail of the progress log.
    await redis.watch(log);
    const tail = await redis.lindex(log, -1);
    const previous = tail === null ? undefined : JSON.parse(tail) as ProgressEvent | null;
    const seq = (previous?.seq ?? 0) + 1;
    if (!Number.isSafeInteger(seq) || (tail !== null &&
        (previous?.v !== 1 || previous.taskId !== taskId || !Number.isSafeInteger(previous.seq) || previous.seq < 1))) {
      throw new Error('Invalid progress log.');
    }
    if (previous?.kind === 'done') throw new ConfigurationError('This task already has a done event.');

    const event = JSON.stringify(step({ v: 1, taskId, seq, ts: new Date().toISOString() }));
    const results = await redis.multi()
      .rpush(log, event)
      .ltrim(log, -LIMITS.progressLogMax, -1)
      .expire(log, LIMITS.progressLogTtlSeconds)
      .publish(REDIS_KEYS.progressChannel(taskId), event)
      .exec();
    if (results) {
      if (results.some(([error]) => error)) throw new Error('Unable to write the progress event.');
      return;
    }
  }
  throw new Error('The task progress log is busy.');
}

async function fakeProgress(): Promise<void> {
  const taskId = process.argv[2];
  if (process.argv.length !== 3 || !taskId || !isResourceId(taskId)) {
    throw new ConfigurationError('Usage: npm run -w api fake-progress -- <lowercase task ULID>');
  }
  loadLocalEnvironment();
  const { redisUrl } = parseRedisConfig(process.env);
  const redis = new Redis(redisUrl, {
    lazyConnect: true,
    connectTimeout: 1500,
    commandTimeout: 1500,
    retryStrategy: () => null,
  });
  redis.on('error', () => {
    // Command failures are reported without connection details.
  });
  try {
    await redis.connect();
    for (const [index, step] of steps.entries()) {
      if (index) await delay(250);
      await publishStep(redis, taskId, step);
    }
  } finally {
    redis.disconnect();
  }
  console.info(`Published ${steps.length} simulated progress events.`);
}

fakeProgress().catch((error: unknown) => {
  console.error(error instanceof ConfigurationError ? error.message : 'Unable to publish simulated progress.');
  process.exitCode = 1;
});
