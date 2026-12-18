import { describe, expect, it } from 'vitest';
import { parseDotEnv } from './env.js';
import { loadConfig, checkLlmConfig } from './config.js';

/** 最小可用的环境：所有必填项都给一份本地开发用的值（不是真实密钥）。 */
const baseEnv = (): NodeJS.ProcessEnv => ({
  LLM_BASE_URL: 'http://127.0.0.1:8799/v1',
  LLM_API_KEY: 'local-dev-key',
  MYSQL_URL: 'mysql://fcloud:fcloud@127.0.0.1:3306/fcloud',
  REDIS_URL: 'redis://127.0.0.1:6379',
  AMQP_URL: 'amqp://fcloud:fcloud@127.0.0.1:5672',
  S3_ENDPOINT: 'http://127.0.0.1:9000',
  S3_ACCESS_KEY: 'fclouddev',
  S3_SECRET_KEY: 'fclouddev-secret',
});

describe('parseDotEnv', () => {
  it('解析 KEY=VALUE、忽略注释与空行、去掉引号', () => {
    const text = ['# comment', 'A=1', '', 'B = "two"', "C='three'", 'D=has=equals', 'bad line'].join('\n');
    expect(parseDotEnv(text)).toEqual({ A: '1', B: 'two', C: 'three', D: 'has=equals' });
  });
});

describe('loadConfig', () => {
  it('缺数据库 / 队列 / S3 连接串时明确报错，且错误信息里是变量名而不是值', () => {
    expect(() => loadConfig({})).toThrow(/MYSQL_URL/);
    expect(() => loadConfig({ ...baseEnv(), MYSQL_URL: undefined })).toThrow(/MYSQL_URL/);
    expect(() => loadConfig({ ...baseEnv(), REDIS_URL: undefined })).toThrow(/REDIS_URL/);
    expect(() => loadConfig({ ...baseEnv(), AMQP_URL: undefined })).toThrow(/AMQP_URL/);
    expect(() => loadConfig({ ...baseEnv(), S3_ENDPOINT: undefined })).toThrow(/S3_ENDPOINT/);
    expect(() => loadConfig({ ...baseEnv(), S3_SECRET_KEY: undefined })).toThrow(/S3_SECRET_KEY/);
  });

  // issue #16：LLM key 由用户自己建 Secret，没建时 worker 要能启动（不退出），
  // 由 main.ts 每分钟提示。所以 loadConfig 不因缺 LLM 配置抛错。
  it('缺 LLM 配置不抛错（留给启动期提示），缺失项由 checkLlmConfig 报告', () => {
    const cfg = loadConfig({ ...baseEnv(), LLM_BASE_URL: undefined, LLM_API_KEY: undefined });
    expect(cfg.llm.baseUrl).toBe('');
    expect(cfg.llm.apiKey).toBe('');
    expect(checkLlmConfig({ ...baseEnv(), LLM_API_KEY: undefined })).toBe('缺少大模型配置：LLM_API_KEY');
  });

  it('默认值：模型名、轮数、沙箱镜像、prefetch、产物前缀', () => {
    const cfg = loadConfig(baseEnv());
    expect(cfg.llm.model).toBe('deepseek-v4.1-flash-eco');
    expect(cfg.agent.maxTurns).toBe(60);
    expect(cfg.sandbox.image).toBe('node:22-debian-bookworm');
    expect(cfg.sandbox.driver).toBe('docker');
    // issue #109：默认 3，与沙箱配额（1500m / 500m）对齐
    expect(cfg.queue.prefetch).toBe(3);
    expect(cfg.queue.dailyTokenBudget).toBe(1_000_000_000); // issue #77：全站总闸 10 亿
    expect(cfg.queue.dailyTokenBudgetPerUser).toBe(300_000_000); // 每用户 3 亿
    // 容量等待：5s → 30s，最多等 30 分钟（issue #109）
    expect(cfg.queue.capacity).toEqual({ retryBaseMs: 5_000, retryMaxMs: 30_000, maxWaitMs: 30 * 60_000 });
    expect(cfg.filesBaseUrl).toBe('http://127.0.0.1:8088/p');
    expect(cfg.sandbox.staleMs).toBe(30 * 60_000);
    // 360 搜索兜底默认关闭；整次搜索硬上限 40s
    expect(cfg.webSearch).toEqual({ thirdPartyFallback: false, totalTimeoutMs: 40_000 });
  });

  it('WEB_SEARCH_360 / WEB_SEARCH_TOTAL_TIMEOUT_MS 可显式开启/调整，默认只认 true', () => {
    expect(loadConfig({ ...baseEnv(), WEB_SEARCH_360: 'true' }).webSearch.thirdPartyFallback).toBe(true);
    expect(loadConfig({ ...baseEnv(), WEB_SEARCH_360: '1' }).webSearch.thirdPartyFallback).toBe(false);
    expect(loadConfig({ ...baseEnv(), WEB_SEARCH_TOTAL_TIMEOUT_MS: '8000' }).webSearch.totalTimeoutMs).toBe(8000);
  });

  it('环境变量覆盖默认值', () => {
    const cfg = loadConfig({
      ...baseEnv(),
      LLM_MODEL: 'm2',
      SANDBOX_IMAGE: 'img',
      SANDBOX_MAX_CONTAINERS: '2',
      WORKER_MAX_TURNS: '10',
      WORKER_PREFETCH: '4',
      WORKER_CAPACITY_MAX_WAIT_MS: '60000',
      DAILY_TOKEN_BUDGET: '500000',
      FILES_BASE_URL: 'https://files.example/p/',
    });
    expect(cfg.llm.model).toBe('m2');
    expect(cfg.sandbox.image).toBe('img');
    expect(cfg.sandbox.maxContainers).toBe(2);
    expect(cfg.agent.maxTurns).toBe(10);
    expect(cfg.queue.prefetch).toBe(4);
    expect(cfg.queue.capacity.maxWaitMs).toBe(60_000);
    expect(cfg.queue.dailyTokenBudget).toBe(500_000);
    // 末尾斜杠被去掉，拼出来的 url 才不会出现 //。
    expect(cfg.filesBaseUrl).toBe('https://files.example/p');
  });

  it('密钥只从环境变量取，不会拼进 url 或其它可日志化字段', () => {
    const cfg = loadConfig({ ...baseEnv(), LLM_API_KEY: 'super-secret-key', S3_SECRET_KEY: 's3-secret' });
    expect(cfg.llm.apiKey).toBe('super-secret-key');
    expect(cfg.llm.baseUrl).not.toContain('super-secret-key');
    expect(cfg.filesBaseUrl).not.toContain('super-secret-key');
    expect(JSON.stringify(cfg.mysql)).not.toContain('s3-secret');
  });

  it('重活令牌默认关闭（这一版不该改变线上行为）', () => {
    const cfg = loadConfig(baseEnv());
    expect(cfg.heavyTokens.enabled).toBe(false);
    // 份额与权重仍是默认值，方便打开时直接用
    expect(cfg.heavyTokens.total).toBe(3);
    expect(cfg.heavyTokens.weights).toEqual({ verify_browser: 1, verify_document: 1, render_video: 3, preview_video: 3, exec_build: 1 });
    expect(cfg.heavyTokens.leaseMs).toBe(60_000);
    expect(cfg.heavyTokens.heartbeatMs).toBe(20_000);
    expect(cfg.heavyTokens.acquireTimeoutMs).toBe(600_000); // 2026-12：HEAVY_MAX_QUEUE_MS 默认 10 分钟
    expect(cfg.heavyTokens.pollMs).toBe(250);
    expect(cfg.heavyTokens.queueAliveMs).toBe(30_000);
  });

  it('HEAVY_TOKEN_ENABLED 只认 true（大小写不敏感，别的都是关）', () => {
    expect(loadConfig({ ...baseEnv(), HEAVY_TOKEN_ENABLED: 'true' }).heavyTokens.enabled).toBe(true);
    expect(loadConfig({ ...baseEnv(), HEAVY_TOKEN_ENABLED: 'TRUE' }).heavyTokens.enabled).toBe(true);
    for (const value of ['false', '1', 'yes', '', 'on']) {
      expect(loadConfig({ ...baseEnv(), HEAVY_TOKEN_ENABLED: value }).heavyTokens.enabled).toBe(false);
    }
  });

  it('令牌的份额 / 权重 / 时长都可以配', () => {
    const cfg = loadConfig({
      ...baseEnv(),
      HEAVY_TOKENS_TOTAL: '2',
      HEAVY_WEIGHT_VERIFY_BROWSER: '1',
      HEAVY_WEIGHT_VERIFY_DOCUMENT: '2',
      HEAVY_WEIGHT_RENDER_VIDEO: '4',
      HEAVY_WEIGHT_PREVIEW_VIDEO: '2',
      HEAVY_WEIGHT_EXEC_BUILD: '1',
      HEAVY_LEASE_MS: '30000',
      HEAVY_HEARTBEAT_MS: '10000',
      HEAVY_MAX_QUEUE_MS: '60000',
      HEAVY_POLL_MS: '50',
      HEAVY_QUEUE_ALIVE_MS: '5000',
      HEAVY_HOLD_ALERT_MS: '600000',
      WORKER_HEARTBEAT_MS: '10000',
      WORKER_OWNER_GONE_MS: '90000',
    });
    expect(cfg.heavyTokens.total).toBe(2);
    expect(cfg.heavyTokens.weights).toEqual({ verify_browser: 1, verify_document: 2, render_video: 4, preview_video: 2, exec_build: 1 });
    expect(cfg.heavyTokens.leaseMs).toBe(30_000);
    expect(cfg.heavyTokens.heartbeatMs).toBe(10_000);
    expect(cfg.heavyTokens.acquireTimeoutMs).toBe(60_000);
    expect(cfg.heavyTokens.pollMs).toBe(50);
    expect(cfg.heavyTokens.queueAliveMs).toBe(5_000);
  });
});
