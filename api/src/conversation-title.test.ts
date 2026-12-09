import { describe, expect, it, vi } from 'vitest';
import type { Pool } from 'mysql2/promise';
import { cleanTitle, maybeAutoTitle, provisionalTitle } from './conversation-title.js';

const llm = { baseUrl: 'http://x', apiKey: 'k', model: 'm' };
const log = { warn: vi.fn() };

/** 极简 mysql 替身：按 SQL 前缀回结果，记录 UPDATE 参数。 */
function fakeMysql(state: { title: string | undefined; textCount: number; incognito?: number }) {
  const updates: unknown[][] = [];
  const pool = {
    execute: vi.fn(async (sql: string, params: unknown[]) => {
      if (sql.startsWith('SELECT title')) {
        return [state.title === undefined ? [] : [{ title: state.title, incognito: state.incognito ?? 0 }]];
      }
      if (sql.startsWith('SELECT COUNT')) return [[{ n: state.textCount }]];
      if (sql.startsWith('UPDATE')) {
        updates.push(params);
        const ok = params[3] === state.title;
        if (ok) state.title = params[0] as string;
        return [{ affectedRows: ok ? 1 : 0 }];
      }
      throw new Error(`unexpected sql ${sql}`);
    }),
  };
  return { pool: pool as unknown as Pool, updates };
}

describe('cleanTitle', () => {
  it('strips prefixes, quotes and trailing punctuation', () => {
    expect(cleanTitle('标题：「香水品牌官网」。')).toBe('香水品牌官网');
    expect(cleanTitle('"Landing Page for Coffee Shop."\nextra')).toBe('Landing Page for Coffee Shop');
    expect(cleanTitle('\n\n  **季度复盘 PPT**  ')).toBe('季度复盘 PPT');
    expect(cleanTitle('')).toBe('');
  });
  it('caps very long output at 40 characters', () => {
    expect([...cleanTitle('很'.repeat(60))]).toHaveLength(40);
  });
});

describe('maybeAutoTitle', () => {
  const text = '帮我做一个高端香水品牌的官网，要有产品页和故事页';

  it('replaces the provisional title after the first message', async () => {
    const state = { title: provisionalTitle(text), textCount: 1 };
    const { pool } = fakeMysql(state);
    const complete = vi.fn(async () => '香水品牌官网');
    const result = await maybeAutoTitle({ mysql: pool, llm, log, complete }, { conversationId: 'c', userId: 1, text });
    expect(result).toBe('香水品牌官网');
    expect(state.title).toBe('香水品牌官网');
    expect(complete).toHaveBeenCalledOnce();
  });

  it('does not touch a conversation the user already renamed', async () => {
    const state = { title: '我的项目', textCount: 1 };
    const { pool, updates } = fakeMysql(state);
    const complete = vi.fn(async () => '香水品牌官网');
    expect(await maybeAutoTitle({ mysql: pool, llm, log, complete }, { conversationId: 'c', userId: 1, text })).toBeNull();
    expect(complete).not.toHaveBeenCalled();
    expect(updates).toHaveLength(0);
  });

  it('only names on the first text message', async () => {
    const state = { title: provisionalTitle(text), textCount: 2 };
    const { pool } = fakeMysql(state);
    const complete = vi.fn(async () => 'x');
    expect(await maybeAutoTitle({ mysql: pool, llm, log, complete }, { conversationId: 'c', userId: 1, text })).toBeNull();
    expect(complete).not.toHaveBeenCalled();
  });

  it('keeps the provisional title when the user renames mid-flight', async () => {
    const state = { title: provisionalTitle(text), textCount: 1 };
    const { pool } = fakeMysql(state);
    const complete = vi.fn(async () => {
      state.title = '用户改的名';
      return '香水品牌官网';
    });
    expect(await maybeAutoTitle({ mysql: pool, llm, log, complete }, { conversationId: 'c', userId: 1, text })).toBeNull();
    expect(state.title).toBe('用户改的名');
  });

  it('swallows model errors and empty output', async () => {
    const state = { title: provisionalTitle(text), textCount: 1 };
    const { pool } = fakeMysql(state);
    const failing = vi.fn(async () => { throw new Error('boom'); });
    expect(await maybeAutoTitle({ mysql: pool, llm, log, complete: failing }, { conversationId: 'c', userId: 1, text })).toBeNull();
    const empty = vi.fn(async () => '  \n ');
    expect(await maybeAutoTitle({ mysql: pool, llm, log, complete: empty }, { conversationId: 'c', userId: 1, text })).toBeNull();
    expect(state.title).toBe(provisionalTitle(text));
  });

  it('is a no-op with the e2e fake model or missing config', async () => {
    const state = { title: provisionalTitle(text), textCount: 1 };
    const { pool } = fakeMysql(state);
    expect(await maybeAutoTitle({ mysql: pool, llm, log, fake: true }, { conversationId: 'c', userId: 1, text })).toBeNull();
    expect(await maybeAutoTitle({ mysql: pool, llm: { ...llm, apiKey: '' }, log }, { conversationId: 'c', userId: 1, text })).toBeNull();
    expect(pool.execute).not.toHaveBeenCalled();
  });

  // issue #82：无痕会话的承诺是「不读不写记忆、不被搜索」。
  // 起标题要把首条消息原文发给外部模型并把概括写回库 —— 对无痕会话必须整段跳过。
  it('skips incognito conversations entirely: no model call, no UPDATE', async () => {
    const state = { title: provisionalTitle(text), textCount: 1, incognito: 1 };
    const { pool, updates } = fakeMysql(state);
    const complete = vi.fn(async () => '香水品牌官网');
    expect(await maybeAutoTitle({ mysql: pool, llm, log, complete }, { conversationId: 'c', userId: 1, text })).toBeNull();
    expect(complete).not.toHaveBeenCalled();
    expect(updates).toHaveLength(0);
    expect(state.title).toBe(provisionalTitle(text));
  });
});
