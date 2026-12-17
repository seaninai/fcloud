// 2026-12 分支整合的防回归断言。
//
// 上传、聊天联网、MySQL 池排队、turn-active、搜索质量分别来自不同分支。
// 合并时最容易出的问题不是编译错误，而是解决冲突时把对方的一整段悄悄删掉。
// 这里用最小、离线、不依赖 MySQL / Redis / 网络的断言，把几项关键语义钉在同一个测试里；
// 具体行为仍由各模块自己的测试覆盖（mysql.test.ts / chat-web-tools.test.ts / uploads.test.ts 等）。
import { describe, expect, it } from 'vitest';
import { LIMITS, REDIS_KEYS } from '@fcloud/shared';
import { TOOL_NAMES } from './chat-llm.js';
import { chatToolsFor } from './chat-turn-runner.js';
import { parseApiConfig } from './config.js';
import { createMysqlPool } from './mysql.js';

const validEnv = {
  MYSQL_URL: 'mysql://example.invalid/fcloud',
  REDIS_URL: 'rediss://example.invalid/2',
  AMQP_URL: 'amqps://example.invalid/team%2Fapi',
};

describe('2026-12 release 整合不变量', () => {
  it('MySQL 池满时排队、连接上限仍是 10（不能被上传分支的旧值覆盖）', async () => {
    const pool = createMysqlPool('mysql://user:pass@127.0.0.1:3306/fcloud');
    try {
      expect(pool.pool.config.waitForConnections).toBe(true);
      expect(pool.pool.config.connectionLimit).toBe(10);
    } finally {
      await pool.end();
    }
  });

  it('聊天工具同时保留记忆工具与联网工具（web_search / web_fetch）', () => {
    expect(TOOL_NAMES).toEqual(expect.arrayContaining([
      'build', 'remember', 'forget', 'search_past_chats', 'web_search', 'web_fetch',
    ]));
    // 联网不依赖记忆开关：关了记忆也仍然有 web_search / web_fetch。
    expect(chatToolsFor({ injectMemory: false, allowSearch: false, userProfile: null }))
      .toEqual(['build', 'web_search', 'web_fetch', 'ask_user']);
    expect(chatToolsFor({ injectMemory: true, allowSearch: true, userProfile: null }))
      .toEqual(['build', 'remember', 'forget', 'search_past_chats', 'web_search', 'web_fetch', 'ask_user']);
  });

  it('默认配置里 360 兜底关闭、S3 未配置时上传关闭，但两套字段都还在', () => {
    const config = parseApiConfig(validEnv);
    expect(config.webSearch).toEqual({ thirdPartyFallback: false });
    expect(config.s3).toBeNull();
    // 显式开启才生效；'1' / 'yes' 仍当配置错误，避免静默打开第三方抓取。
    expect(parseApiConfig({ ...validEnv, WEB_SEARCH_360: 'true' }).webSearch.thirdPartyFallback).toBe(true);
    expect(() => parseApiConfig({ ...validEnv, WEB_SEARCH_360: '1' })).toThrow(/WEB_SEARCH_360/);
  });

  it('shared 同时保留附件上限、turn-active key 与 TTL', () => {
    expect(LIMITS.maxUploadsPerMessage).toBe(15);
    expect(LIMITS.uploadsTotalMaxBytes).toBe(200 * 1024 * 1024);
    expect(LIMITS.maxDeliverableFiles).toBe(8);
    expect(REDIS_KEYS.turnActive('c1')).toBe('turn-active:c1');
    expect(LIMITS.turnActiveTtlSeconds).toBe(2 * 3600);
  });
});
