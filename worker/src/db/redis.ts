// Redis 访问层（CONTRACTS §4）：进度事件双写（PUBLISH + RPUSH/LTRIM/TTL）、取消标记、
// running 计数、当日 token 累计、每日预算检查。
import { Redis } from 'ioredis';
import type { ProgressEvent, TaskStatus } from '@fcloud/shared';
import { LIMITS, REDIS_KEYS, tokensPerUserExpiryEpoch } from '@fcloud/shared';

export interface ProgressSink {
  publishProgress(event: ProgressEvent): Promise<void>;
}

export interface RedisClient {
  /**
   * 原始 ioredis 实例（重活令牌等需要 eval / rpush 的地方用）。
   * 业务层不要直接用它 —— 优先走上面这些封装方法。
   */
  readonly raw: Redis;
  /** 进度事件：PUBLISH 到频道 + RPUSH 到 log（LTRIM/TTL 按 CONTRACTS §4）。 */
  publishProgress(event: ProgressEvent): Promise<void>;
  /** 任务被取消？ */
  isCanceled(taskId: string): Promise<boolean>;
  /** 写取消标记（api 用；worker 侧测试时也用它）。 */
  setCanceled(taskId: string, ttlSeconds?: number): Promise<void>;
  /** 进行中任务数 -1（任务进入终态时调用）。 */
  decrRunning(userId: number): Promise<void>;
  /** 当日 token 累计（INCRBY）并返回累计后的值。 */
  addTokens(date: string, tokens: number): Promise<number>;
  /** 当日 token 总量。 */
  getTokens(date: string): Promise<number>;
  /** 单个用户当日 token 累计（issue #77，带跨天 TTL）。 */
  addTokensForUser(date: string, userId: number, tokens: number): Promise<number>;
  /** 单个用户当日 token 总量（issue #77）。 */
  getTokensForUser(date: string, userId: number): Promise<number>;
  ping(): Promise<void>;
  close(): Promise<void>;
}

/** YYYYMMDD（UTC，与 token 按日统计的口径一致）。 */
export function tokenDate(now: Date = new Date()): string {
  const y = now.getUTCFullYear();
  const m = String(now.getUTCMonth() + 1).padStart(2, '0');
  const d = String(now.getUTCDate()).padStart(2, '0');
  return `${y}${m}${d}`;
}

export function createRedis(url: string): RedisClient {
  const client = new Redis(url, { maxRetriesPerRequest: 3, lazyConnect: false });

  return {
    raw: client,
    async publishProgress(event) {
      const channel = REDIS_KEYS.progressChannel(event.taskId);
      const logKey = REDIS_KEYS.progressLog(event.taskId);
      const payload = JSON.stringify(event);
      // 管道：PUBLISH 与 RPUSH 一起发，减少往返。
      const pipe = client.multi();
      pipe.publish(channel, payload);
      pipe.rpush(logKey, payload);
      pipe.ltrim(logKey, -LIMITS.progressLogMax, -1);
      pipe.expire(logKey, LIMITS.progressLogTtlSeconds);
      await pipe.exec();
    },

    async isCanceled(taskId) {
      return (await client.exists(REDIS_KEYS.cancel(taskId))) === 1;
    },

    async setCanceled(taskId, ttlSeconds = LIMITS.progressLogTtlSeconds) {
      await client.set(REDIS_KEYS.cancel(taskId), '1', 'EX', ttlSeconds);
    },

    async decrRunning(userId) {
      await client.decr(REDIS_KEYS.running(userId));
    },

    async addTokens(date, tokens) {
      if (tokens <= 0) return await this.getTokens(date);
      return await client.incrby(REDIS_KEYS.tokensDaily(date), tokens);
    },

    async getTokens(date) {
      const v = await client.get(REDIS_KEYS.tokensDaily(date));
      return Number(v ?? 0) || 0;
    },

    async addTokensForUser(date, userId, tokens) {
      const key = REDIS_KEYS.tokensDailyPerUser(date, userId);
      if (tokens <= 0) return await this.getTokensForUser(date, userId);
      const total = await client.incrby(key, tokens);
      // TTL 设成「次日 UTC 零点 + 1 小时」：跨天自动过期，不用定时清理。
      await client.expireat(key, tokensPerUserExpiryEpoch());
      return total;
    },

    async getTokensForUser(date, userId) {
      const v = await client.get(REDIS_KEYS.tokensDailyPerUser(date, userId));
      return Number(v ?? 0) || 0;
    },

    async ping() {
      await client.ping();
    },

    async close() {
      await client.quit();
    },
  };
}

/** 进度事件发射器：每个任务自己的 seq 从 1 递增（CONTRACTS §5）。 */
export function createProgressEmitter(taskId: string, sink: ProgressSink) {
  let seq = 0;
  return {
    async status(status: TaskStatus): Promise<void> {
      await sink.publishProgress({ v: 1, taskId, seq: ++seq, ts: new Date().toISOString(), kind: 'status', data: { status } });
    },
    /**
     * 一条过程提示（issue #66：拉镜像期间每 30 秒一句）。
     *
     * 用 `step` 而不是重复发 `status: running`：status 是状态变化（CONTRACTS §5），
     * 前端见到第二次 running 会当成一次重试（时间线上多出「重试」行），
     * 而 step 本来就是一行的过程提示（`{ title }`）。
     */
    async step(title: string): Promise<void> {
      await sink.publishProgress({
        v: 1,
        taskId,
        seq: ++seq,
        ts: new Date().toISOString(),
        kind: 'step',
        data: { title: title.slice(0, 200) },
      });
    },
    async log(text: string): Promise<void> {
      await sink.publishProgress({
        v: 1,
        taskId,
        seq: ++seq,
        ts: new Date().toISOString(),
        kind: 'log',
        data: { text: text.slice(0, LIMITS.logTextMax) },
      });
    },
    async error(message: string): Promise<void> {
      await sink.publishProgress({ v: 1, taskId, seq: ++seq, ts: new Date().toISOString(), kind: 'error', data: { message } });
    },
    async done(status: 'done' | 'failed' | 'canceled', url: string | null): Promise<void> {
      await sink.publishProgress({ v: 1, taskId, seq: ++seq, ts: new Date().toISOString(), kind: 'done', data: { status, url } });
    },
    /** agent 的 onEvent 直接接到这里（agent 已按 CONTRACTS §5 生成事件，但没有全局 seq）。 */
    async fromAgent(event: ProgressEvent): Promise<void> {
      await sink.publishProgress({ ...event, seq: ++seq });
    },
    get seq(): number {
      return seq;
    },
  };
}
