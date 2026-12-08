// 会话的「正在跑的对话回合」指针（刷新后续接回合）。
//
// 为什么需要它：turnId 只在 `POST /api/conversations/:id/messages` 的 202 里返回，
// 前端把 turnId 存在 JS 内存（Workbench 的 turns Map）里。刷新页面后 Map 丢了，
// 前端不知道 turnId 就不会打开 SSE；但回合仍在 api 里跑、事件仍在写 Redis
// （`progress-log:<turnId>`），assistant 消息要等回合结束才落 MySQL，
// 于是第一次刷新看不到回复、第二次刷新才看到。
//
// 服务端在创建回合时写 `turn-active:<conversationId> = turnId`（TTL = 兜底），
// 前端载入会话详情时从 `activeTurnId` 拿到它，再走原有的 subscribeToTurn
// （SSE 会先回放 Redis 里已发生的 text/thought/done）。
import { LIMITS, REDIS_KEYS } from '@fcloud/shared';
import type { Redis } from 'ioredis';
import { isResourceId } from './task-data.js';

/**
 * compare-and-delete：只有值仍是这个 turn 才删。
 *
 * 单条 Lua 在 Redis 里原子执行——分成 GET + DEL 两步的话，两个回合的收尾
 * 并发时可能「都 GET 到同一个值、后到的 DEL 删掉别人刚写的新回合」。
 * 用旧回合的 turnId 作为 ARGV[1]，旧回合结束永远删不掉新回合的指针。
 */
const clearActiveScript = `
  if redis.call('GET', KEYS[1]) == ARGV[1] then
    return redis.call('DEL', KEYS[1])
  end
  return 0
`;

/** 创建对话回合时调用：指针指向新回合（TTL 只是崩溃兜底，正常结束会主动删）。 */
export async function markTurnActive(
  redis: Pick<Redis, 'set'>,
  conversationId: string,
  turnId: string,
): Promise<void> {
  await redis.set(REDIS_KEYS.turnActive(conversationId), turnId, 'EX', LIMITS.turnActiveTtlSeconds);
}

/** 读当前活动回合；没有 / 脏值返回 null（详情接口的 `activeTurnId`）。 */
export async function readActiveTurnId(
  redis: Pick<Redis, 'get'>,
  conversationId: string,
): Promise<string | null> {
  const value = await redis.get(REDIS_KEYS.turnActive(conversationId));
  // 只认合法 id：Redis 里的值不该被当成任意字符串回给前端
  return value && isResourceId(value) ? value : null;
}

/**
 * 回合结束（done / failed）时调用：compare-and-delete 自己的指针。
 * 返回 true 表示确实删掉了本回合的指针（调用方只用于测试 / 日志）。
 * 不吞错误——由 runner 决定是否降级成 warn。
 */
export async function clearTurnActive(
  redis: Pick<Redis, 'eval'>,
  conversationId: string,
  turnId: string,
): Promise<boolean> {
  const result = await redis.eval(clearActiveScript, 1, REDIS_KEYS.turnActive(conversationId), turnId);
  return result === 1;
}

/**
 * 删除会话时调用：会话没了，指针一定无效，不需要 compare（也拿不到 turnId）。
 * 条件删除只用于「回合结束」路径，避免旧回合误删新回合。
 */
export async function forgetTurnActive(
  redis: Pick<Redis, 'del'>,
  conversationId: string,
): Promise<void> {
  await redis.del(REDIS_KEYS.turnActive(conversationId));
}
