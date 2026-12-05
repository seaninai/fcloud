import { Redis } from 'ioredis';

let client: Redis | undefined;

export function getRedis(url: string): Redis {
  if (!client) {
    client = new Redis(url, {
      connectTimeout: 1500,
      commandTimeout: 1500,
      enableOfflineQueue: false,
      autoResendUnfulfilledCommands: false,
      retryStrategy: (attempt) => Math.min(attempt * 200, 2000),
    });
    client.on('error', () => {
      // The readiness probe reports connection errors without exposing credentials.
    });
  }
  return client;
}

export async function closeRedis(): Promise<void> {
  const redis = client;
  client = undefined;
  if (!redis) return;

  try {
    if (redis.status === 'ready') await redis.quit();
  } finally {
    redis.disconnect();
  }
}
