// 记忆与开关的 HTTP 路由（issue #82）。
//
// 端点（都是「当前登录用户自己的」数据，任何时候都不接受别人的 id）：
//   GET    /api/memory            记忆列表 + 两个开关 + 上限
//   PUT    /api/memory/settings   改开关
//   DELETE /api/memory/:id        删一条
//   DELETE /api/memory            清空
//
// 这里只有「看 / 删 / 开关」；写入由对话回合里的 remember 工具做（Claude 的做法）。
import type { FastifyInstance } from 'fastify';
import type { Redis } from 'ioredis';
import type { Pool } from 'mysql2/promise';
import { authenticatedUser, createAuthHooks } from './auth.js';
import { HttpError } from './http-error.js';
import {
  clearMemories,
  forgetMemory,
  listMemories,
  readMemorySettings,
  updateMemorySettings,
  MAX_MEMORIES_PER_USER,
} from './memory-store.js';

interface MemoryRoutesOptions {
  mysql: Pool;
  redis: Redis;
}

function readSettingsPatch(body: unknown): { memoryEnabled?: boolean; chatSearchEnabled?: boolean } {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new HttpError(400, 'BAD_REQUEST', '请输入有效的请求参数');
  }
  const { memoryEnabled, chatSearchEnabled } = body as Record<string, unknown>;
  if (memoryEnabled !== undefined && typeof memoryEnabled !== 'boolean') {
    throw new HttpError(400, 'BAD_REQUEST', 'memoryEnabled 必须是布尔值');
  }
  if (chatSearchEnabled !== undefined && typeof chatSearchEnabled !== 'boolean') {
    throw new HttpError(400, 'BAD_REQUEST', 'chatSearchEnabled 必须是布尔值');
  }
  return {
    ...(memoryEnabled !== undefined ? { memoryEnabled } : {}),
    ...(chatSearchEnabled !== undefined ? { chatSearchEnabled } : {}),
  };
}

/** 路由挂载（与其它 register*Routes 同一套 requireUser 钩子）。 */
export function registerMemoryRoutes(app: FastifyInstance, options: MemoryRoutesOptions): void {
  const { mysql } = options;
  const { requireUser } = createAuthHooks(options);
  const auth = { preHandler: requireUser };

  app.get('/api/memory', auth, async (request) => {
    const userId = authenticatedUser(request).id;
    const [settings, memories] = await Promise.all([readMemorySettings(mysql, userId), listMemories(mysql, userId)]);
    if (!settings) throw new HttpError(404, 'NOT_FOUND', '用户不存在');
    return { settings, memories, maxMemories: MAX_MEMORIES_PER_USER };
  });

  app.put('/api/memory/settings', auth, async (request) => {
    const patch = readSettingsPatch(request.body);
    const settings = await updateMemorySettings(mysql, authenticatedUser(request).id, patch);
    if (!settings) throw new HttpError(404, 'NOT_FOUND', '用户不存在');
    return { settings };
  });

  app.delete<{ Params: { id: string } }>('/api/memory/:id', auth, async (request, reply) => {
    const id = Number(request.params.id);
    if (!Number.isInteger(id) || id < 1) throw new HttpError(400, 'BAD_REQUEST', '记忆 id 无效');
    // forgetMemory 内部带 user_id 条件：别人的 id 删不掉（返回 0）
    const removed = await forgetMemory(mysql, { userId: authenticatedUser(request).id, id });
    if (removed === 0) throw new HttpError(404, 'NOT_FOUND', '记忆不存在');
    return reply.code(204).send();
  });

  app.delete('/api/memory', auth, async (request, reply) => {
    await clearMemories(mysql, authenticatedUser(request).id);
    return reply.code(204).send();
  });
}
