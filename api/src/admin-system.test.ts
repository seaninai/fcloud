// GET /api/admin/system 的路由层测试（issue #37）。
//
// 不启真 MySQL / Redis / 集群：鉴权钩子用 options.authorize 注入，
// 只验证两条硬要求——
//   1. 非 admin → 403（preHandler 真的挂在路由上）
//   2. admin + 全路不可用 → 200 且各字段为 null（不是 500）
// 采集逻辑本身在 system.test.ts 里覆盖。
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { Redis } from 'ioredis';
import type { Pool } from 'mysql2/promise';
import { buildApp } from './app.js';
import { HttpError } from './http-error.js';
import { registerAdminSystemRoutes } from './admin-system.js';
import * as system from './system.js';

afterEach(() => {
  system.resetSystemCache();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

/** 一个什么都连不上的 MySQL 替身。 */
const deadMysql = (): Pool => ({ execute: vi.fn().mockRejectedValue(new Error('down')) }) as unknown as Pool;
const deadRedis = (): Redis => ({ get: vi.fn().mockRejectedValue(new Error('down')) }) as unknown as Redis;

function appWithSystem(authorize: (request: unknown) => Promise<void>) {
  const app = buildApp({ mysql: async () => {}, redis: async () => {}, rabbitmq: async () => {} });
  onTestFinished(() => app.close());
  registerAdminSystemRoutes(app, {
    mysql: deadMysql(),
    redis: deadRedis(),
    amqpUrl: undefined,
    authorize,
  });
  return app;
}

describe('GET /api/admin/system', () => {
  it('非 admin → 403（preHandler 生效）', async () => {
    const app = appWithSystem(async () => {
      // 与 auth.ts 的 requireAdmin 一致：非管理员抛 403
      throw new HttpError(403, 'FORBIDDEN', '需要管理员权限');
    });
    const res = await app.inject('/api/admin/system');
    expect(res.statusCode).toBe(403);
    expect(res.json()).toEqual({ error: { code: 'FORBIDDEN', message: '需要管理员权限' } });
  });

  it('未登录 → 401', async () => {
    const app = appWithSystem(async () => {
      throw new HttpError(401, 'UNAUTHENTICATED', '请先登录');
    });
    expect((await app.inject('/api/admin/system')).statusCode).toBe(401);
  });

  it('admin + k8s/AMQP/MySQL 全不可用 → 200，来源字段为 null，告警提示数据缺失', async () => {
    const app = appWithSystem(async () => undefined);
    vi.stubEnv('KUBERNETES_SERVICE_HOST', '');

    const res = await app.inject('/api/admin/system');
    expect(res.statusCode).toBe(200);
    const body = res.json() as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(['alerts', 'fetchedAt', 'node', 'pods', 'queues', 'sandbox', 'storage']);
    expect(body.node).toBeNull();
    expect(body.pods).toBeNull();
    expect(body.sandbox).toBeNull();
    expect(body.queues).toBeNull();
    expect(body.storage).toBeNull();
    expect(body.alerts).toEqual([
      { severity: 'info', message: '暂时无法获取部分系统数据（节点、Pod、沙箱配额、队列、存储）' },
    ]);
    expect(typeof body.fetchedAt).toBe('string');
    expect(Number.isNaN(Date.parse(body.fetchedAt as string))).toBe(false);
  });

  it('admin + 采集过程抛意外异常 → 仍然 200（外层兜底）', async () => {
    vi.spyOn(system, 'collectSystem').mockRejectedValueOnce(new Error('unexpected'));
    const app = appWithSystem(async () => undefined);
    const res = await app.inject('/api/admin/system');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      node: null,
      pods: null,
      queues: null,
      sandbox: null,
      storage: null,
      alerts: [{ severity: 'info', message: '暂时无法获取部分系统数据（节点、Pod、沙箱配额、队列、存储）' }],
      fetchedAt: expect.any(String),
    });
  });
});
