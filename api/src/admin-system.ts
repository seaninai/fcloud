// GET /api/admin/system（issue #37）：管理后台「系统」页的数据。
//
// 只读、仅 admin。所有子项都可能为 null（k8s 不可用 / metrics-server 没装 /
// AMQP 连不上），接口本身永远 200——issue 明确要求不要因为某一路失败就 500。
import type { FastifyInstance } from 'fastify';
import type { Redis } from 'ioredis';
import type { Pool } from 'mysql2/promise';
import { createAuthHooks } from './auth.js';
import { buildSystemAlerts } from './system-alerts.js';
import { collectSystem } from './system.js';

interface AdminSystemOptions {
  mysql: Pool;
  redis: Redis;
  amqpUrl?: string;
  namespaces?: { app: string; sandbox: string };
  /**
   * 测试注入用：替换 requireAdmin。
   * 生产路径不传，走 createAuthHooks（真 Redis 会话 + role 校验）。
   */
  authorize?: (request: unknown) => Promise<void>;
}

export function registerAdminSystemRoutes(app: FastifyInstance, options: AdminSystemOptions): void {
  const { mysql, amqpUrl } = options;
  const requireAdmin = options.authorize ?? createAuthHooks(options).requireAdmin;
  const namespaces = options.namespaces ?? { app: 'fcloud', sandbox: 'fcloud-sandbox' };

  app.get('/api/admin/system', { preHandler: requireAdmin }, async () => {
    // collectSystem 内部已对每一路降级并做 10 秒缓存；
    // 这里再兜一层：真出现意外异常也返回 200 + 全 null，避免管理后台整页报错。
    try {
      return await collectSystem({ mysql, amqpUrl, namespaces });
    } catch {
      const unavailable = {
        node: null,
        pods: null,
        sandbox: null,
        queues: null,
        storage: null,
      };
      const now = Date.now();
      return { ...unavailable, alerts: buildSystemAlerts(unavailable, now), fetchedAt: new Date(now).toISOString() };
    }
  });
}
