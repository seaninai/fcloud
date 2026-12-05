// 30 分钟去重：Redis SET NX EX 跨副本生效（worker 滚动更新时会短暂有两个进程）。
//
// 先抢占 key 再发送：
//   - 成功 → key 保留 30 分钟；
//   - 明确的发送失败（HTTP / 业务码）→ engine 释放 key，下一轮可重试；
//   - 超时 / 结果未知 → 保留 key（最多一次），避免重复轰炸。
import { ALERT_DEDUPE_KEY_PREFIX, ALERT_DEDUPE_SECONDS } from './constants.js';
import type { AlertKind } from './types.js';

/** 只依赖 ioredis 的这两个方法，单测可传内存假实现。 */
export interface DedupeStore {
  set(key: string, value: string, ex: 'EX', ttlSeconds: number, nx: 'NX'): Promise<'OK' | null>;
  del(key: string): Promise<number>;
}

export class AlertDedupe {
  constructor(
    private readonly store: DedupeStore,
    private readonly ttlSeconds: number = ALERT_DEDUPE_SECONDS,
  ) {}

  /** key 只含告警类，不含任务 id / 数字 / URL。 */
  key(kind: AlertKind): string {
    return `${ALERT_DEDUPE_KEY_PREFIX}${kind}`;
  }

  /** true = 抢到窗口，可以发送；false = 30 分钟内已经发过。 */
  async acquire(kind: AlertKind): Promise<boolean> {
    const result = await this.store.set(this.key(kind), '1', 'EX', this.ttlSeconds, 'NX');
    return result === 'OK';
  }

  /** 明确的发送失败：释放窗口，下一轮可以重试。 */
  async release(kind: AlertKind): Promise<void> {
    await this.store.del(this.key(kind));
  }
}
