import { createLlmGate } from '@fcloud/shared';
import { setChatLlmGate } from './chat-llm.js';
import { ConfigurationError, loadLocalEnvironment, parseApiConfig } from './config.js';
import { createMysqlPool } from './mysql.js';
import { assertProviderAllowed, isFakeChatEnabled } from './fake-chat.js';
import { createFakeSearchFetch, isChatWebFakeEnabled } from './chat-web-fake.js';
import { checkRabbitmq, closeRabbitmq } from './rabbitmq.js';
import { closeRedis, getRedis } from './redis.js';
import { buildServer } from './server.js';
import { TimeoutError, withTimeout } from './timeout.js';

async function main(): Promise<void> {
  loadLocalEnvironment();
  const config = parseApiConfig(process.env);
  // review 意见 4：LLM_PROVIDER=fake 只在 NODE_ENV=test 生效；拼错或生产误用直接拒绝启动
  assertProviderAllowed(process.env);
  const fakeLlm = isFakeChatEnabled(process.env);
  // 压测专用：只有 NODE_ENV=test 且 CHAT_WEB_FAKE=1 才注入假搜索 fetch，绝不访问网络。
  const fakeWebSearch = isChatWebFakeEnabled(process.env);
  const webSearch = fakeWebSearch
    ? { ...config.webSearch, fetchImpl: createFakeSearchFetch() }
    : config.webSearch;
  const mysql = createMysqlPool(config.mysqlUrl);
  const redis = getRedis(config.redisUrl);
  // 3.5.0 模型调用排队：和 worker 共用 Redis 上的名额池；LLM_CONCURRENCY_TOTAL=0 时不生效。
  setChatLlmGate(createLlmGate(config.llmConcurrency.total > 0 ? redis : null, {
    total: config.llmConcurrency.total,
    reservedInteractive: config.llmConcurrency.reservedInteractive,
    releaseHoldMs: config.llmConcurrency.releaseHoldMs,
    log: (line) => console.log(`[api] ${line}`),
  }));
  // 路由装配在 server.ts 的 buildServer() 里（issue #97：注册逻辑必须能被接线测试覆盖）。
  // dailyTokenBudgetPerUser 由 config 传给 buildServer —— 之前在这里漏传过一次（#97）。
  const app = buildServer(
    config,
    {
      mysql,
      redis,
      rabbitmqCheck: () => checkRabbitmq(config.amqpUrl),
      ...(fakeLlm ? { fakeLlm: true } : {}),
      ...(fakeWebSearch ? { webSearch } : {}),
    },
    true,
  );

  let stopping = false;
  async function shutdown(): Promise<void> {
    if (stopping) return;
    stopping = true;
    const deadline = setTimeout(() => {
      app.log.error('API shutdown exceeded its deadline.');
      process.exit(1);
    }, 10_000).unref();

    try {
      await withTimeout(app.close(), 7000);
    } catch (error) {
      if (error instanceof TimeoutError) {
        app.server.closeAllConnections();
        app.log.error('HTTP drain timed out. Remaining connections were closed.');
      } else {
        app.log.error('Failed to close the API listener.');
      }
      process.exitCode = 1;
    }

    const results = await Promise.allSettled([mysql.end(), closeRedis(), closeRabbitmq()]);
    if (results.some((result) => result.status === 'rejected')) {
      app.log.error('Failed to close one or more API dependencies.');
      process.exitCode = 1;
    }
    clearTimeout(deadline);
  }

  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
  try {
    await app.listen({ host: '0.0.0.0', port: config.port });
  } catch {
    if (!stopping) {
      app.log.error('Failed to start the API listener.');
      process.exitCode = 1;
      await shutdown();
    }
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof ConfigurationError ? error.message : 'Failed to start the API.');
  process.exitCode = 1;
});
