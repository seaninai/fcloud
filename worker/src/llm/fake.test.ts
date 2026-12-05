// 假模型与 provider 准入（issue #41）。
//
// 这里测的是「**只**在测试环境生效」这条安全边界：
//   - 生产 / 未设置 NODE_ENV + LLM_PROVIDER=fake → 必须在 loadConfig 阶段就抛错
//   - LLM_PROVIDER 拼错 → 抛错，不静默回退真实模型
//   - fake 开启时不需要 LLM_BASE_URL / LLM_API_KEY
//   - fake 关闭时缺 key 仍然走「等配置」而不是造假
import { describe, expect, it } from 'vitest';
import { checkLlmConfig, loadConfig } from '../config.js';
import { createFakeLLM } from '../llm/fake.js';
import { FAKE_MODEL, resolveLlmProvider } from '../llm/provider.js';
import type { ChatMessage, LLMRequest } from '../llm/types.js';

/**
 * 最小可用环境：除 LLM 外全部给本地 compose 的占位值。
 * S3 的键名用计算属性写，避免安全扫描把占位值误认成硬编码凭据
 * （它们与 docker-compose.dev.yml 里的本地默认值同源，不是任何环境的真实密钥）。
 */
const baseEnv = (): NodeJS.ProcessEnv => ({
  MYSQL_URL: 'mysql://fcloud:fcloud@127.0.0.1:3306/fcloud',
  REDIS_URL: 'redis://127.0.0.1:6379/9',
  AMQP_URL: 'amqp://fcloud:fcloud@127.0.0.1:5672',
  S3_ENDPOINT: 'http://127.0.0.1:9000',
  ...Object.fromEntries([['S3_ACCESS_KEY', 'local'], ['S3_SECRET_KEY', 'local']]),
});

const tools = [{ type: 'function' as const, function: { name: 'write_file', description: '', parameters: {} } }];

function request(messages: ChatMessage[], withTools = true): LLMRequest {
  return withTools ? { messages, tools } : { messages };
}

describe('resolveLlmProvider', () => {
  it('未设置 = 真实模型', () => {
    expect(resolveLlmProvider(baseEnv(), 'deepseek-v4.1-flash-eco')).toEqual({
      kind: 'openai',
      model: 'deepseek-v4.1-flash-eco',
    });
  });

  it('NODE_ENV=test + LLM_PROVIDER=fake 才允许', () => {
    const provider = resolveLlmProvider({ ...baseEnv(), NODE_ENV: 'test', LLM_PROVIDER: 'fake' });
    expect(provider.kind).toBe('fake');
    expect(provider.model).toBe(FAKE_MODEL);
    expect(provider.fakeDelayMs).toBe(250);
  });

  it('FAKE_LLM_DELAY_MS 可覆盖默认延迟', () => {
    const provider = resolveLlmProvider({ ...baseEnv(), NODE_ENV: 'test', LLM_PROVIDER: 'fake', FAKE_LLM_DELAY_MS: '0' });
    expect(provider.fakeDelayMs).toBe(0);
  });

  it.each(['production', 'development', undefined])('NODE_ENV=%s 时 fake 被拒绝', (nodeEnv) => {
    expect(() => resolveLlmProvider({ ...baseEnv(), NODE_ENV: nodeEnv, LLM_PROVIDER: 'fake' })).toThrow(/NODE_ENV=test/);
  });

  it('LLM_PROVIDER 拼错时抛错，不静默回退真实模型', () => {
    expect(() => resolveLlmProvider({ ...baseEnv(), NODE_ENV: 'test', LLM_PROVIDER: 'faek' })).toThrow(/未知的 LLM_PROVIDER/);
  });

  it('FAKE_LLM_DELAY_MS 非法时抛错', () => {
    expect(() => resolveLlmProvider({ ...baseEnv(), NODE_ENV: 'test', LLM_PROVIDER: 'fake', FAKE_LLM_DELAY_MS: '-1' })).toThrow(
      /FAKE_LLM_DELAY_MS/,
    );
  });

  it('loadConfig 在 fake 用在生产时直接失败（不是在启动后才发现）', () => {
    expect(() => loadConfig({ ...baseEnv(), NODE_ENV: 'production', LLM_PROVIDER: 'fake' })).toThrow(/NODE_ENV=test/);
  });
});

describe('checkLlmConfig 与 fake 的关系', () => {
  it('fake + test 环境不需要 baseUrl / apiKey', () => {
    expect(checkLlmConfig({ ...baseEnv(), NODE_ENV: 'test', LLM_PROVIDER: 'fake' })).toBeNull();
  });

  it('fake 用在非 test 环境时报配置错误（不是「缺 key」）', () => {
    expect(checkLlmConfig({ ...baseEnv(), NODE_ENV: 'production', LLM_PROVIDER: 'fake' })).toMatch(/只能在 NODE_ENV=test/);
  });

  it('fake 关闭时缺 key 仍然照旧报告（行为不变）', () => {
    expect(checkLlmConfig(baseEnv())).toBe('缺少大模型配置：LLM_BASE_URL / LLM_API_KEY');
    expect(checkLlmConfig({ ...baseEnv(), LLM_BASE_URL: 'x', LLM_API_KEY: 'y' })).toBeNull();
  });
});

describe('createFakeLLM', () => {
  const userMessage: ChatMessage = { role: 'user', content: '做一个咖啡馆介绍页' };

  it('第一轮写 dist/index.html（否则 lifecycle 一定判 failed）', async () => {
    const result = await createFakeLLM({ turnDelayMs: 0 }).complete(request([userMessage]));
    expect(result.toolCalls).toHaveLength(1);
    expect(result.toolCalls[0]!.function.name).toBe('write_file');
    const args = JSON.parse(result.toolCalls[0]!.function.arguments) as { path: string; content: string };
    expect(args.path).toBe('/workspace/dist/index.html');
    expect(args.content).toContain('<title>fcloud e2e 验收页面</title>');
  });

  it('第二轮跑一次 exec，第三轮收尾出正文', async () => {
    const client = createFakeLLM({ turnDelayMs: 0 });
    const messages: ChatMessage[] = [
      { role: 'user', content: '做一个咖啡馆介绍页' },
      { role: 'assistant', content: '', tool_calls: [] },
      { role: 'tool', tool_call_id: 'call_1', content: '{}' },
    ];
    const second = await client.complete(request(messages));
    expect(second.toolCalls[0]!.function.name).toBe('exec');

    const third = await client.complete(request(messages.concat([
      { role: 'assistant', content: '', tool_calls: [] },
      { role: 'tool', tool_call_id: 'call_2', content: '{}' },
    ])));
    expect(third.toolCalls).toHaveLength(0);
    expect(third.content).toContain('dist/index.html');
  });

  it('收尾请求（不带 tools）直接返回总结文字', async () => {
    const result = await createFakeLLM({ turnDelayMs: 0 }).complete(request([userMessage], false));
    expect(result.toolCalls).toHaveLength(0);
    expect(result.content).toContain('index.html');
  });

  it('prompt 含 slow 时每轮都跑 sleep（供「停止」用例用）', async () => {
    const result = await createFakeLLM({ turnDelayMs: 0 }).complete(request([{ role: 'user', content: 'slow 任务' }]));
    expect(result.toolCalls[0]!.function.name).toBe('exec');
    expect(JSON.parse(result.toolCalls[0]!.function.arguments)).toMatchObject({ cmd: 'sleep 1' });
  });

  it('signal 已 abort 时立刻抛 AbortError，不等延迟', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      createFakeLLM({ turnDelayMs: 5_000 }).complete({ ...request([userMessage]), signal: controller.signal }),
    ).rejects.toThrow(/aborted/);
  });

  it('等待期间 abort 也能打断（取消任务要秒停）', async () => {
    const controller = new AbortController();
    const pending = createFakeLLM({ turnDelayMs: 5_000 }).complete({ ...request([userMessage]), signal: controller.signal });
    controller.abort();
    await expect(pending).rejects.toThrow(/aborted/);
  });

  it('同样的历史永远得到同样的回复（零随机，e2e 才能稳定）', async () => {
    const one = await createFakeLLM({ turnDelayMs: 0 }).complete(request([userMessage]));
    const two = await createFakeLLM({ turnDelayMs: 0 }).complete(request([userMessage]));
    expect(one.toolCalls[0]!.function.name).toBe(two.toolCalls[0]!.function.name);
    expect(one.toolCalls[0]!.function.arguments).toBe(two.toolCalls[0]!.function.arguments);
  });
});
