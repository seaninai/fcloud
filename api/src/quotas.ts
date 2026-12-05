// 提交 / 建任务的配额 Lua（直接建任务与对话回合的 build 共用）。
//
// review 意见 2：模型在对话里调 build 时也必须受同一个 running 配额约束，
// 否则用户连发几句「帮我做个网站」就能同时起任意多个沙箱。
// 所以这段脚本从 conversations.ts 抽出来，两条路径都调它——保证口径一致。
import { REDIS_KEYS } from '@fcloud/shared';
import type { Redis } from 'ioredis';

/**
 * 先按 MySQL 的活动任务数校准 running 计数，再原子地 INCR 并检查上限。
 * 返回 'OK' | 'RATE_LIMITED' | 'TOO_MANY_RUNNING'。
 */
export const RESERVE_SUBMISSION_LUA = `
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

/** 释放一个槽位：只在 currently > activeTasks 时 DECR（避免把别人的计数减成 0）。 */
export const RELEASE_SUBMISSION_LUA = `
  local running = tonumber(redis.call('GET', KEYS[1]))
  if running and running > tonumber(ARGV[1]) then redis.call('DECR', KEYS[1]) end
`;

export type Reservation = 'OK' | 'RATE_LIMITED' | 'TOO_MANY_RUNNING';

/**
 * 只占并发槽位、不计「每分钟提交数」：对话回合里模型调 build 时用。
 * 那条用户消息在 POST /messages 时已经计过一次频率，再计一次会让「你好 + 三次建站」
 * 在一分钟内就撞上 6 次上限（e2e 与真实用户都会遇到）。
 */
export const RESERVE_RUNNING_LUA = `
  redis.call('SET', KEYS[1], ARGV[2])
  local running = redis.call('INCR', KEYS[1])
  if running > tonumber(ARGV[1]) then
    redis.call('DECR', KEYS[1])
    return 'TOO_MANY_RUNNING'
  end
  return 'OK'
`;

/**
 * 对话回合建任务的并发检查（原子）。调用方负责先算出 activeTasks（MySQL 里 queued/running/verifying 的条数），
 * 并传入**该用户的有效上限**（users.max_running 的覆盖，NULL 时调用方已回落默认）。
 */
export async function reserveRunning(
  redis: Redis,
  userId: number,
  activeTasks: number,
  maxRunning: number,
): Promise<Reservation> {
  const result = await redis.eval(
    RESERVE_RUNNING_LUA,
    1,
    REDIS_KEYS.running(userId),
    maxRunning,
    activeTasks,
  );
  if (result === 'OK' || result === 'TOO_MANY_RUNNING') return result;
  throw new Error('Redis returned an invalid reservation result.');
}

/** 释放槽位（建任务失败时回滚用）。 */
export async function releaseRunning(redis: Redis, userId: number, activeTasks: number): Promise<void> {
  await redis.eval(RELEASE_SUBMISSION_LUA, 1, REDIS_KEYS.running(userId), activeTasks);
}
