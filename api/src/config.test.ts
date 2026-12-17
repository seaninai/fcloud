import { describe, expect, it } from 'vitest';
import { ConfigurationError, parseApiConfig, parseMysqlConfig, parseS3Config } from './config.js';

const valid = {
  MYSQL_URL: 'mysql://example.invalid/fcloud',
  REDIS_URL: 'rediss://example.invalid/2',
  AMQP_URL: 'amqps://example.invalid/team%2Fapi',
};

describe('API configuration', () => {
  it('uses the injected connection URLs and accepts an optional PORT', () => {
    expect(parseApiConfig(valid)).toEqual({
      mysqlUrl: valid.MYSQL_URL,
      redisUrl: valid.REDIS_URL,
      amqpUrl: valid.AMQP_URL,
      port: 8000,
      cookieSecure: true,
      trustProxy: [],
      // 上传（2026-12）：S3 四项都没配 → null（上传端点 503）
      s3: null,
      // issue #43：对话回合的 LLM 配置（没配时是空串，不阻止启动）
      llm: { baseUrl: '', apiKey: '', model: '', maxOutputTokens: 16384, silenceTimeoutMs: 180000, reasoningEffort: 'low' },
      // issue #77：全站总闸 10 亿 + 每用户 3 亿
      dailyTokenBudget: 1_000_000_000,
      dailyTokenBudgetPerUser: 300_000_000,
      // issue #74：历史预算用的上下文窗口与比例
      context: { contextWindow: 200_000, historyBudgetRatio: 0.5 },
      // 360 搜索兜底默认关闭
      webSearch: { thirdPartyFallback: false },
      // 重活令牌面板：与 worker 读同一个 HEAVY_TOKEN_ENABLED，没设就是关
      heavyTokens: { enabled: false, total: 3 },
      llmConcurrency: { total: 0, reservedInteractive: 1, releaseHoldMs: 0 },
    });
    expect(parseApiConfig({ ...valid, PORT: '18000' }).port).toBe(18000);
  });

  it('WEB_SEARCH_360 默认关闭，只有显式 true 才开启', () => {
    expect(parseApiConfig(valid).webSearch).toEqual({ thirdPartyFallback: false });
    expect(parseApiConfig({ ...valid, WEB_SEARCH_360: 'true' }).webSearch.thirdPartyFallback).toBe(true);
    // 只认 true/false；'1' / 'yes' 当配置错误，避免静默打开第三方抓取
    expect(() => parseApiConfig({ ...valid, WEB_SEARCH_360: '1' })).toThrow(/WEB_SEARCH_360/);
    expect(() => parseApiConfig({ ...valid, WEB_SEARCH_360: 'yes' })).toThrow(/WEB_SEARCH_360/);
  });

  it('重活令牌的开关与总份额都从环境变量读（与 worker 同源）', () => {
    expect(parseApiConfig(valid).heavyTokens).toEqual({ enabled: false, total: 3 });
    expect(parseApiConfig({ ...valid, HEAVY_TOKEN_ENABLED: 'true' }).heavyTokens.enabled).toBe(true);
    // 只认 true：管道里常写成 1 / yes，那些都当关
    expect(parseApiConfig({ ...valid, HEAVY_TOKEN_ENABLED: '1' }).heavyTokens.enabled).toBe(false);
    expect(parseApiConfig({ ...valid, HEAVY_TOKENS_TOTAL: '5' }).heavyTokens.total).toBe(5);
  });

  it('LLM 配置不强制：没配也能解析（对话回合会返回一句人话错误）', () => {
    const config = parseApiConfig(valid);
    expect(config.llm).toEqual({ baseUrl: '', apiKey: '', model: '', maxOutputTokens: 16384, silenceTimeoutMs: 180000, reasoningEffort: 'low' });
  });

  it('LLM 配置齐全时读进 llm 字段', () => {
    const config = parseApiConfig({
      ...valid,
      LLM_BASE_URL: 'http://gw/v1',
      LLM_API_KEY: 'k',
      LLM_MODEL: 'm',
      CHAT_MAX_OUTPUT_TOKENS: '1024',
    });
    expect(config.llm).toEqual({ baseUrl: 'http://gw/v1', apiKey: 'k', model: 'm', maxOutputTokens: 1024, silenceTimeoutMs: 180000, reasoningEffort: 'low' });
  });

  it('CHAT_MAX_OUTPUT_TOKENS 默认 16384、上限 65536（思考模型需要推理空间）', () => {
    // 默认值：没配也要够思考模型用（800 会被推理吃光、回空）
    expect(parseApiConfig(valid).llm.maxOutputTokens).toBe(16384);
    // 上界 65536 合法
    expect(parseApiConfig({ ...valid, CHAT_MAX_OUTPUT_TOKENS: '65536' }).llm.maxOutputTokens).toBe(65536);
    expect(parseApiConfig({ ...valid, CHAT_MAX_OUTPUT_TOKENS: '1' }).llm.maxOutputTokens).toBe(1);
    // 越界 / 非数字报错
    expect(() => parseApiConfig({ ...valid, CHAT_MAX_OUTPUT_TOKENS: '0' })).toThrow(/CHAT_MAX_OUTPUT_TOKENS/);
    expect(() => parseApiConfig({ ...valid, CHAT_MAX_OUTPUT_TOKENS: '65537' })).toThrow(/CHAT_MAX_OUTPUT_TOKENS/);
    expect(() => parseApiConfig({ ...valid, CHAT_MAX_OUTPUT_TOKENS: 'abc' })).toThrow(/CHAT_MAX_OUTPUT_TOKENS/);
  });

  it('CHAT_SILENCE_TIMEOUT_MS 默认 180s，可覆盖/关闭/越界报错', () => {
    expect(parseApiConfig(valid).llm.silenceTimeoutMs).toBe(180000);
    expect(parseApiConfig({ ...valid, CHAT_SILENCE_TIMEOUT_MS: '300000' }).llm.silenceTimeoutMs).toBe(300000);
    expect(parseApiConfig({ ...valid, CHAT_SILENCE_TIMEOUT_MS: '0' }).llm.silenceTimeoutMs).toBe(0);
    expect(() => parseApiConfig({ ...valid, CHAT_SILENCE_TIMEOUT_MS: '3600001' })).toThrow(/CHAT_SILENCE_TIMEOUT_MS/);
    expect(() => parseApiConfig({ ...valid, CHAT_SILENCE_TIMEOUT_MS: 'abc' })).toThrow(/CHAT_SILENCE_TIMEOUT_MS/);
  });

  it('accepts explicit cookie and proxy settings', () => {
    expect(parseApiConfig({ ...valid, COOKIE_SECURE: 'false', TRUST_PROXY: ' 127.0.0.1, fd00::/8 ' }))
      .toMatchObject({ cookieSecure: false, trustProxy: ['127.0.0.1', 'fd00::/8'] });
  });

  // issue #74：历史预算的两个新配置项
  it('LLM_CONTEXT_WINDOW / CHAT_HISTORY_BUDGET_RATIO：默认 200000 与 0.5，可配，非法值报错', () => {
    expect(parseApiConfig(valid).context).toEqual({ contextWindow: 200_000, historyBudgetRatio: 0.5 });
    expect(parseApiConfig({ ...valid, LLM_CONTEXT_WINDOW: '32000', CHAT_HISTORY_BUDGET_RATIO: '0.25' }).context)
      .toEqual({ contextWindow: 32_000, historyBudgetRatio: 0.25 });
    expect(parseApiConfig({ ...valid, CHAT_HISTORY_BUDGET_RATIO: '1' }).context.historyBudgetRatio).toBe(1);
    expect(() => parseApiConfig({ ...valid, LLM_CONTEXT_WINDOW: '0' })).toThrow(/LLM_CONTEXT_WINDOW/);
    expect(() => parseApiConfig({ ...valid, LLM_CONTEXT_WINDOW: 'abc' })).toThrow(/LLM_CONTEXT_WINDOW/);
    expect(() => parseApiConfig({ ...valid, CHAT_HISTORY_BUDGET_RATIO: '0' })).toThrow(/CHAT_HISTORY_BUDGET_RATIO/);
    expect(() => parseApiConfig({ ...valid, CHAT_HISTORY_BUDGET_RATIO: '1.5' })).toThrow(/CHAT_HISTORY_BUDGET_RATIO/);
    expect(() => parseApiConfig({ ...valid, CHAT_HISTORY_BUDGET_RATIO: '-0.5' })).toThrow(/CHAT_HISTORY_BUDGET_RATIO/);
    expect(() => parseApiConfig({ ...valid, CHAT_HISTORY_BUDGET_RATIO: 'half' })).toThrow(/CHAT_HISTORY_BUDGET_RATIO/);
  });

  it.each(['MYSQL_URL', 'REDIS_URL', 'AMQP_URL'] as const)('reports a missing %s', (name) => {
    expect(() => parseApiConfig({ ...valid, [name]: '' })).toThrow(`${name} is required.`);
  });

  it.each([
    ['MYSQL_URL', 'mysql://example.invalid'],
    ['MYSQL_URL', 'mysql://example.invalid/fcloud?multipleStatements=true'],
    ['REDIS_URL', 'redis://example.invalid/not-a-database'],
    ['AMQP_URL', 'amqp://example.invalid/%FF'],
    ['PORT', '8000x'],
    ['PORT', '0'],
    ['PORT', '65536'],
    ['COOKIE_SECURE', 'no'],
    ['TRUST_PROXY', 'true'],
    ['TRUST_PROXY', '0.0.0.0/0'],
    ['TRUST_PROXY', '192.0.2.0/33'],
  ])('reports an invalid %s', (name, value) => {
    expect(() => parseApiConfig({ ...valid, [name]: value })).toThrow(name);
  });

  it('omits sensitive URL values in diagnostics', () => {
    const secret = 'sensitive-test-marker';
    try {
      parseApiConfig({ ...valid, AMQP_URL: `http://username:${secret}@example.invalid` });
      expect.unreachable('The invalid protocol was accepted');
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigurationError);
      expect((error as Error).message).toContain('AMQP_URL');
      expect((error as Error).message).not.toContain(secret);
    }
  });

  it('can validate just MySQL for the migration command', () => {
    expect(parseMysqlConfig({ MYSQL_URL: valid.MYSQL_URL })).toEqual({ mysqlUrl: valid.MYSQL_URL });
  });

  it('accepts an explicit public key retrieval setting for local MySQL', () => {
    const mysqlUrl = `${valid.MYSQL_URL}?allowPublicKeyRetrieval=true`;
    expect(parseMysqlConfig({ MYSQL_URL: mysqlUrl })).toEqual({ mysqlUrl });
  });
});

describe('S3 配置（上传预签名用，2026-12）', () => {
  const s3 = {
    S3_ENDPOINT: 'http://127.0.0.1:9000/',
    S3_ACCESS_KEY: 'local-access',
    S3_SECRET_KEY: 'local-secret',
    S3_REGION: 'us-east-1',
  };

  it('没配任何 S3 变量 → null（api 照常启动，上传端点 503）', () => {
    expect(parseS3Config({})).toBeNull();
  });

  it('配齐时读进 endpoint / publicEndpoint / region（去掉尾部斜杠）', () => {
    expect(parseS3Config(s3)).toEqual({
      endpoint: 'http://127.0.0.1:9000',
      publicEndpoint: 'http://127.0.0.1:9000',
      accessKey: 'local-access',
      secretKey: 'local-secret',
      region: 'us-east-1',
    });
  });

  it('S3_PUBLIC_ENDPOINT 优先（线上 S3_ENDPOINT 是集群内地址，浏览器连不到）', () => {
    expect(parseS3Config({ ...s3, S3_PUBLIC_ENDPOINT: 'https://files.example.invalid' })?.publicEndpoint)
      .toBe('https://files.example.invalid');
  });

  it('生产环境可从 FILES_BASE_URL 推导浏览器可达的 S3 origin', () => {
    expect(parseS3Config({
      ...s3,
      NODE_ENV: 'production',
      FILES_BASE_URL: 'https://files.example.invalid/p',
    })?.publicEndpoint).toBe('https://files.example.invalid');
  });

  it('生产环境缺 S3_PUBLIC_ENDPOINT 与 FILES_BASE_URL → 启动失败', () => {
    expect(() => parseS3Config({ ...s3, NODE_ENV: 'production' })).toThrow(/FILES_BASE_URL/);
    expect(parseS3Config({ ...s3, NODE_ENV: 'development' })?.publicEndpoint).toBe('http://127.0.0.1:9000');
  });

  it('S3_PUBLIC_ENDPOINT 不能带 path（预签名路径会变成 /uploads/...）', () => {
    expect(() => parseS3Config({ ...s3, S3_PUBLIC_ENDPOINT: 'https://files.example.invalid/p' }))
      .toThrow(/without a path/);
  });

  it('只配一部分 → 报错（缺 key 时不启动，而不是默默关掉上传）', () => {
    expect(() => parseS3Config({ ...s3, S3_SECRET_KEY: '' })).toThrow(/S3_ENDPOINT/);
    expect(() => parseS3Config({ S3_ACCESS_KEY: 'a', S3_SECRET_KEY: 'b' })).toThrow(/S3_ENDPOINT/);
  });

  it('地址非法 / 协议不对 → 报错，且错误信息里不带密钥', () => {
    const secret = 'sensitive-test-marker';
    for (const bad of ['ftp://example.invalid', 'not a url', 'http://example.invalid/a?x=1']) {
      expect(() => parseS3Config({ ...s3, S3_ENDPOINT: bad, S3_SECRET_KEY: secret })).toThrow(/S3_ENDPOINT/);
    }
    try {
      parseS3Config({ ...s3, S3_ENDPOINT: 'ftp://example.invalid', S3_SECRET_KEY: secret });
    } catch (error) {
      expect((error as Error).message).not.toContain(secret);
    }
  });
});
