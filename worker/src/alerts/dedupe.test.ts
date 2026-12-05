import { describe, expect, it } from 'vitest';
import { AlertDedupe, type DedupeStore } from './dedupe.js';

/** 内存版 SET NX EX：用可控时钟验证 30 分钟窗口。 */
class MemoryDedupeStore implements DedupeStore {
  now = 0;
  readonly data = new Map<string, { value: string; expiresAt: number }>();

  async set(key: string, value: string, _ex: 'EX', ttlSeconds: number, _nx: 'NX'): Promise<'OK' | null> {
    const current = this.data.get(key);
    if (current && current.expiresAt > this.now) return null;
    this.data.set(key, { value, expiresAt: this.now + ttlSeconds * 1000 });
    return 'OK';
  }

  async del(key: string): Promise<number> {
    return this.data.delete(key) ? 1 : 0;
  }
}

describe('30 分钟告警去重', () => {
  it('第一次抢到窗口，30 分钟内第二次被挡；不同类互不影响', async () => {
    const store = new MemoryDedupeStore();
    const dedupe = new AlertDedupe(store);

    expect(await dedupe.acquire('failure_rate')).toBe(true);
    expect(await dedupe.acquire('failure_rate')).toBe(false);
    expect(await dedupe.acquire('queue_stuck')).toBe(true);
    expect(dedupe.key('failure_rate')).toBe('alert:dedup:failure_rate');
  });

  it('29:59 仍被挡，满 30 分钟可再次发送', async () => {
    const store = new MemoryDedupeStore();
    const dedupe = new AlertDedupe(store);
    expect(await dedupe.acquire('backup')).toBe(true);

    store.now = 1799_000;
    expect(await dedupe.acquire('backup')).toBe(false);
    store.now = 1800_000;
    expect(await dedupe.acquire('backup')).toBe(true);
  });

  it('明确的发送失败释放窗口后，下一轮可以重试', async () => {
    const store = new MemoryDedupeStore();
    const dedupe = new AlertDedupe(store);
    expect(await dedupe.acquire('sandbox')).toBe(true);
    await dedupe.release('sandbox');
    expect(await dedupe.acquire('sandbox')).toBe(true);
  });

  it('跨实例（两个 worker）共享同一 Redis 时只放行一个', async () => {
    const store = new MemoryDedupeStore();
    const a = new AlertDedupe(store);
    const b = new AlertDedupe(store);
    expect(await a.acquire('disk')).toBe(true);
    expect(await b.acquire('disk')).toBe(false);
  });
});
