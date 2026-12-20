// 应用装配（issue #97 的教训：注册逻辑必须可测）。
//
// 为什么把注册从 index.ts 的 main() 里抽出来：
//   #97 线上事故 —— index.ts 注册对话路由时漏传 `dailyTokenBudgetPerUser`。
//   那个参数当时是**可选**的，缺省等于无限，于是 api 层的用户额度检查完全没生效，
//   只靠 worker 兜底。单测和集成测试都是直接传参、绕过了 index.ts，所以测不出来。
//
// 抽成 buildServer() 之后，测试可以：parseApiConfig(真实环境变量) → buildServer(config)
// → 断言每个配置项都真的进了对应的路由。以后再漏传，wiring.test.ts 会直接红。
import type { FastifyInstance, FastifyServerOptions } from 'fastify';
import type { Pool } from 'mysql2/promise';
import type { Redis } from 'ioredis';
import { buildApp } from './app.js';
import { registerAdminSystemRoutes } from './admin-system.js';
import { registerAdminTaskRoutes } from './admin-tasks.js';
import { registerOpsRoutes } from './admin-ops.js';
import { registerHeavyTokenRoutes } from './admin-heavy-tokens.js';
import { registerAuthRoutes } from './auth.js';
import type { ApiConfig } from './config.js';
import type { FetchLike } from '@fcloud/web-tools';
import { registerConversationTaskRoutes } from './conversations.js';
import { registerMemoryRoutes } from './memory-routes.js';
import { registerSecurityAuditRoutes } from './security-audit.js';
import { registerProgressRoutes } from './progress.js';
import { registerQueuePositionRoutes } from './queue-position.js';
import { registerTaskMetricsRoutes } from './task-metrics.js';
import { registerTurnRoutes } from './turn-events.js';
import { createMysqlUploadStore, createUploadReader, createUploadSigner, registerUploadRoutes } from './uploads.js';
import { redisFileTextCache } from './chat-attachments.js';

/** 已经建好的外部依赖（测试里换成假的，生产里由 main() 建）。 */
export interface ServerDeps {
  mysql: Pool;
  redis: Redis;
  /** e2e：脚本化假模型（只有 NODE_ENV=test 且 LLM_PROVIDER=fake 时才为 true）。 */
  fakeLlm?: boolean;
  /**
   * 压测专用假搜索（只有 NODE_ENV=test 且 CHAT_WEB_FAKE=1 时才由 main() 注入）。
   * 不传时完全沿用 config.webSearch（生产路径不变）。
   */
  webSearch?: { thirdPartyFallback?: boolean; fetchImpl?: FetchLike };
  /**
   * readyz 的 RabbitMQ 探针。生产传 checkRabbitmq(amqpUrl)；单测不传时用 no-op，
   * 这样接线测试不需要真 broker 也能把整个应用装起来。
   */
  rabbitmqCheck?: () => Promise<unknown>;
}

/**
 * 装配一个完整的 api 应用：路由 + 错误处理 + 健康检查。
 *
 * **所有**配置项都必须在这里交给对应模块 —— 这是接线测试的对象。
 * 注意：连接池 / Redis 客户端由调用方建好传进来（不在这里连），
 * 所以这个函数在单测里可以完全离线运行。
 */
export function buildServer(
  config: Pick<
    ApiConfig,
    'amqpUrl' | 'cookieSecure' | 'llm' | 'dailyTokenBudget' | 'dailyTokenBudgetPerUser' | 'context' | 'trustProxy' | 'heavyTokens' | 's3' | 'webSearch'
  >,
  deps: ServerDeps,
  logger: FastifyServerOptions['logger'] = false,
): FastifyInstance {
  const { mysql, redis } = deps;
  // readyz 的依赖探针：生产里是真实查询，测试里传进来的连接池也会真的查一次。
  const app = buildApp(
    {
      mysql: () => mysql.query({ sql: 'SELECT 1', timeout: 1500 }),
      redis: () => redis.ping(),
      rabbitmq: deps.rabbitmqCheck ?? (() => Promise.resolve(true)),
    },
    logger,
    config.trustProxy,
  );

  registerAuthRoutes(app, { mysql, redis, cookieSecure: config.cookieSecure });
  // 上传与聊天视觉输入共用同一个存储仓储 / 签名器：
  // 没配 S3 时 signer=null，上传端点返回 503，聊天回合只走文字（不伪造「已看图」）。
  const uploadStore = createMysqlUploadStore(mysql);
  const uploadSigner = config.s3 ? createUploadSigner(config.s3) : null;
  registerConversationTaskRoutes(app, {
    mysql,
    redis,
    amqpUrl: config.amqpUrl,
    llm: config.llm,
    dailyTokenBudget: config.dailyTokenBudget,
    // #97 就是漏了这一行。参数改成必填后，漏传会直接编译失败。
    dailyTokenBudgetPerUser: config.dailyTokenBudgetPerUser,
    ...(config.context ? { context: config.context } : {}),
    ...(deps.fakeLlm ? { fakeLlm: true } : {}),
    webSearch: deps.webSearch ?? config.webSearch,
    // 2026-12 视觉输入：uploadIds → uploads 表 → 预签名 GET → image_url
    // 3.7.0：文档转文字（集群内地址读字节 + Redis 缓存解析结果）
    uploads: {
      store: uploadStore,
      signer: uploadSigner,
      reader: config.s3 ? createUploadReader(config.s3) : null,
      cache: redisFileTextCache(redis),
    },
  });
  registerProgressRoutes(app, { mysql, redis });
  registerQueuePositionRoutes(app, { mysql, redis });
  // agent 评测（scripts/eval）：单个任务的只读指标（轮数 / 工具调用 / token / 耗时 / 验收）。
  // 只返回当前用户自己的任务，鉴权与归属见 task-metrics.ts。
  registerTaskMetricsRoutes(app, { mysql, redis });
  registerTurnRoutes(app, { mysql, redis });
  // 上传（2026-12）：浏览器预签名直传对象存储；没配 S3 时端点返回 503，不会伪造成功。
  registerUploadRoutes(app, {
    mysql,
    redis,
    store: uploadStore,
    signer: uploadSigner,
  });
  registerMemoryRoutes(app, { mysql, redis });
  registerSecurityAuditRoutes(app, { mysql, redis });
  registerAdminTaskRoutes(app, { mysql, redis });
  // issue #115：任务的重活记录 + 近 7 天按 kind 汇总
  registerOpsRoutes(app, { mysql, redis });
  // 重活令牌面板：开关与份额都跟 worker 同源（HEAVY_TOKEN_ENABLED / HEAVY_TOKENS_TOTAL）
  registerHeavyTokenRoutes(app, {
    mysql,
    redis,
    enabled: config.heavyTokens.enabled,
    total: config.heavyTokens.total,
  });
  registerAdminSystemRoutes(app, { mysql, redis, amqpUrl: config.amqpUrl });

  return app;
}
