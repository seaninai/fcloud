// 记忆工具与开关的单测（issue #82）。
//
// 用假的 MySQL Pool（只为断言 SQL 形状与 user_id 条件），不连真库：
//   1. remember：写入 / 敏感拒绝 / 上限拒绝
//   2. forget：按 id / 关键词，且**只删本人的**
//   3. search_past_chats：**搜不到别的用户**（这条是 issue 明确要求的）
//   4. 开关：关掉记忆不给 remember/forget；关掉搜索不给 search；无痕一律都不给
import { describe, expect, it, vi } from 'vitest';
import type { Pool } from 'mysql2/promise';
import { chatToolsFor, memoryToolsFor, runMemoryTool, type MemoryContext } from './chat-turn-runner.js';
import { bestUpdateTarget } from './memory-profile.js';
import {
  MAX_MEMORIES_PER_USER,
  escapeLike,
  forgetMemory,
  isIncognitoConversation,
  listMemories,
  rememberMemory,
  searchPastChats,
} from './memory-store.js';

/** 记录所有执行过的 SQL（语句 + 参数），并按 SQL 内容返回假数据。
 *
 * 注意 mysql2 的 `execute` 返回 `[rows, fields]`：第一项是结果集。
 * 所以这里的 handler 直接返回 **rows**（数组），由本函数包成 `[rows]`。
 */
function fakePool(handler: (sql: string, values: unknown[]) => unknown): { pool: Pool; calls: Array<{ sql: string; values: unknown[] }> } {
  const calls: Array<{ sql: string; values: unknown[] }> = [];
  const pool = {
    async execute(sql: string, values: unknown[] = []) {
      calls.push({ sql, values });
      return [handler(sql, values)];
    },
  } as unknown as Pool;
  return { pool, calls };
}

const row = (over: Record<string, unknown> = {}) => ({
  id: 1,
  user_id: 1,
  topic: '工作',
  content: '做跨境电商',
  source_conversation_id: 'conv-a',
  created_at: new Date('2026-12-01T00:00:00Z'),
  updated_at: new Date('2026-12-01T00:00:00Z'),
  ...over,
});

describe('remember：写入 / 相似更新 / 上限', () => {
  it('同主题相似 → 走 UPDATE（不新增）', async () => {
    const { pool, calls } = fakePool((sql) => {
      if (sql.startsWith('SELECT * FROM user_memories WHERE user_id')) {
        return [row({ id: 7, content: '做跨境电商，主营母婴用品' })];
      }
      if (sql.startsWith('UPDATE user_memories')) return [];
      if (sql.startsWith('SELECT * FROM user_memories WHERE id')) return [row({ id: 7, content: '做跨境电商，主营母婴' })];
      return [];
    });
    const result = await rememberMemory(pool, { userId: 1, topic: '工作', content: '做跨境电商，主营母婴' });
    expect(result.action).toBe('updated');
    expect(calls.some((c) => c.sql.startsWith('INSERT INTO user_memories'))).toBe(false);
    // UPDATE 必须带 user_id（不能改别人的）
    const update = calls.find((c) => c.sql.startsWith('UPDATE user_memories'))!;
    expect(update.sql).toContain('user_id = ?');
    expect(update.values.at(-1)).toBe(1);
  });

  it('主题相同但内容不同 → 新增', async () => {
    const { pool, calls } = fakePool((sql) => {
      if (sql.startsWith('SELECT * FROM user_memories WHERE user_id')) return [row({ id: 3, content: '每周三开选品会' })];
      if (sql.startsWith('INSERT INTO user_memories')) return [{ insertId: 9 }];
      if (sql.startsWith('SELECT * FROM user_memories WHERE id')) return [row({ id: 9, content: '喜欢用 Notion 记笔记' })];
      return [];
    });
    const result = await rememberMemory(pool, { userId: 1, topic: '工作', content: '喜欢用 Notion 记笔记' });
    expect(result.action).toBe('created');
    expect(calls.some((c) => c.sql.startsWith('INSERT INTO user_memories'))).toBe(true);
  });

  it('已满 50 条且没有可合并的 → 返回 limit（不自动删旧的）', async () => {
    const full = Array.from({ length: MAX_MEMORIES_PER_USER }, (_, i) => row({ id: i + 1, topic: `主题${i}`, content: `完全不同的第${i}条` }));
    const { pool } = fakePool((sql) => {
      if (sql.startsWith('SELECT * FROM user_memories WHERE user_id')) return full;
      return [];
    });
    const result = await rememberMemory(pool, { userId: 1, topic: '新主题', content: '截然不同的一件事' });
    expect(result.action).toBe('limit');
  });

  it('已满但能合并 → 仍然更新（「满 50 条先合并」）', async () => {
    const full = Array.from({ length: MAX_MEMORIES_PER_USER }, (_, i) => row({ id: i + 1, topic: i === 0 ? '工作' : `主题${i}`, content: i === 0 ? '做跨境电商，主营母婴用品' : `完全不同的第${i}条` }));
    const { pool, calls } = fakePool((sql) => {
      if (sql.startsWith('SELECT * FROM user_memories WHERE user_id')) return full;
      if (sql.startsWith('UPDATE user_memories')) return [];
      if (sql.startsWith('SELECT * FROM user_memories WHERE id')) return [row({ id: 1 })];
      return [];
    });
    const result = await rememberMemory(pool, { userId: 1, topic: '工作', content: '做跨境电商，主营母婴' });
    expect(result.action).toBe('updated');
    expect(calls.some((c) => c.sql.startsWith('INSERT INTO user_memories'))).toBe(false);
  });
});

describe('forget / list / 无痕判断：SQL 都带 user_id（不能碰别人的数据）', () => {
  it('按 id 删除带 user_id 条件', async () => {
    const { pool, calls } = fakePool(() => ({ affectedRows: 1 }));
    await forgetMemory(pool, { userId: 42, id: 7 });
    const del = calls.find((c) => c.sql.startsWith('DELETE FROM user_memories WHERE id'))!;
    expect(del.sql).toContain('user_id = ?');
    expect(del.values).toEqual([7, 42]);
  });

  it('按关键词删除带 user_id 条件', async () => {
    const { pool, calls } = fakePool(() => ({ affectedRows: 2 }));
    const removed = await forgetMemory(pool, { userId: 42, keyword: '母婴' });
    expect(removed).toBe(2);
    const del = calls.find((c) => c.sql.startsWith('DELETE FROM user_memories WHERE user_id'))!;
    expect(del.values[0]).toBe(42);
    expect(del.values.slice(1)).toEqual(['%母婴%', '%母婴%']);
  });

  it('listMemories 只查本人', async () => {
    const { pool, calls } = fakePool(() => [row()]);
    await listMemories(pool, 42);
    expect(calls[0]!.sql).toContain('WHERE user_id = ?');
    expect(calls[0]!.values).toEqual([42]);
  });

  it('isIncognitoConversation：别人的会话返回 null（不等于「不是无痕」）', async () => {
    const { pool } = fakePool(() => []);
    expect(await isIncognitoConversation(pool, 'conv-x', 42)).toBeNull();
    const found = fakePool(() => [{ incognito: 1 }]);
    expect(await isIncognitoConversation(found.pool, 'conv-x', 42)).toBe(true);
  });
});

describe('search_past_chats：**搜不到别的用户**（issue 明确要求）+ 不搜无痕', () => {
  it('SQL 同时带 user_id 与 incognito = 0，并排除当前会话', async () => {
    const { pool, calls } = fakePool(() => []);
    await searchPastChats(pool, { userId: 42, query: '咖啡馆', excludeConversationId: 'conv-now' });
    const sql = calls[0]!.sql.replace(/\s+/g, ' ');
    expect(sql).toContain('c.user_id = ?');
    expect(sql).toContain('c.incognito = 0');
    expect(sql).toContain('c.deleted_at IS NULL');
    expect(calls[0]!.values[0]).toBe(42);
  });

  it('两个用户的同名关键词互不串（参数化查询 + user 条件保证）', async () => {
    // 模拟：库里只有 user 2 的记录；查 user 1 时 SQL 带 user_id = 1，不该返回任何东西。
    const visible: Array<{ user_id: number; hit: Record<string, unknown> }> = [
      { user_id: 2, hit: { conversation_id: 'conv-of-user2', title: '别人家的会话', content: { type: 'text', text: '咖啡馆方案' }, created_at: new Date('2026-12-01') } },
    ];
    const { pool } = fakePool((sql, values) => {
      // 用「WHERE c.user_id = ?」的参数过滤，模拟 MySQL 的行为
      const userId = values[0] as number;
      if (!sql.includes('user_id = ?')) throw new Error('搜索没带 user_id 条件');
      return visible.filter((v) => v.user_id === userId).map((v) => v.hit);
    });
    expect(await searchPastChats(pool, { userId: 1, query: '咖啡馆' })).toEqual([]);
    const own = await searchPastChats(pool, { userId: 2, query: '咖啡馆' });
    expect(own).toHaveLength(1);
    expect(own[0]!.conversationId).toBe('conv-of-user2');
  });

  it('最多 5 条（issue 要求）', async () => {
    const many = Array.from({ length: 20 }, (_, i) => ({
      conversation_id: `conv-${i}`,
      title: `会话 ${i}`,
      content: { type: 'text', text: '咖啡馆' },
      created_at: new Date('2026-12-01'),
    }));
    const { pool } = fakePool(() => many);
    const hits = await searchPastChats(pool, { userId: 1, query: '咖啡馆' });
    expect(hits.length).toBeLessThanOrEqual(5);
  });

  it('空关键词直接返回空（不去查库）', async () => {
    const { pool, calls } = fakePool(() => []);
    expect(await searchPastChats(pool, { userId: 1, query: '   ' })).toEqual([]);
    expect(calls).toHaveLength(0);
  });
});

describe('开关与无痕：工具列表怎么变（issue #82）', () => {
  const base: MemoryContext = { injectMemory: true, allowSearch: true, userProfile: 'x' };

  it('全开：build + remember + forget + search_past_chats', () => {
    expect(memoryToolsFor(base)).toEqual(['build', 'remember', 'forget', 'search_past_chats']);
  });

  it('关掉记忆：只剩 build（+ 搜索若还开着）', () => {
    expect(memoryToolsFor({ ...base, injectMemory: false, userProfile: null })).toEqual(['build', 'search_past_chats']);
  });

  it('关掉搜索：没有 search_past_chats', () => {
    expect(memoryToolsFor({ ...base, allowSearch: false })).toEqual(['build', 'remember', 'forget']);
  });

  it('无痕：只有 build', () => {
    expect(memoryToolsFor({ injectMemory: false, allowSearch: false, userProfile: null })).toEqual(['build']);
  });

  it('聊天完整工具列表：记忆工具之后追加联网工具，联网不受记忆开关影响', () => {
    expect(chatToolsFor(base)).toEqual(['build', 'remember', 'forget', 'search_past_chats', 'web_search', 'web_fetch', 'ask_user']);
    expect(chatToolsFor({ injectMemory: false, allowSearch: false, userProfile: null })).toEqual(['build', 'web_search', 'web_fetch', 'ask_user']);
  });
});

describe('runMemoryTool：按开关拒绝，敏感内容不写入', () => {
  const openCtx: MemoryContext = { injectMemory: true, allowSearch: true, userProfile: null };

  it('remember 命中敏感信息 → 不写库，回复里说明不记', async () => {
    const { pool, calls } = fakePool(() => []);
    const result = await runMemoryTool(pool, { userId: 1, conversationId: 'conv-a', ctx: openCtx }, {
      name: 'remember',
      call: { topic: '联系', content: '手机 13812345678' },
    });
    expect(result.text).toContain('包含手机号');
    expect(result.sources).toBeUndefined();
    // 没有任何 INSERT
    expect(calls.some((c) => c.sql.startsWith('INSERT'))).toBe(false);
  });

  it('remember 正常内容 → 写库并返回 memory 来源', async () => {
    const { pool } = fakePool((sql) => {
      if (sql.startsWith('SELECT * FROM user_memories WHERE user_id')) return [];
      if (sql.startsWith('INSERT INTO user_memories')) return [{ insertId: 11 }];
      if (sql.startsWith('SELECT * FROM user_memories WHERE id')) return [row({ id: 11, topic: '工作', content: '做跨境电商' })];
      return [];
    });
    const result = await runMemoryTool(pool, { userId: 1, conversationId: 'conv-a', ctx: openCtx }, {
      name: 'remember',
      call: { topic: '工作', content: '做跨境电商' },
    });
    expect(result.text).toBe('已记住：工作');
    expect(result.sources).toEqual([{ kind: 'memory', id: 11, topic: '工作' }]);
  });

  it('记忆关闭时 remember 不写（返回一句「已关闭」）', async () => {
    const { pool, calls } = fakePool(() => []);
    const result = await runMemoryTool(
      pool,
      { userId: 1, conversationId: 'conv-a', ctx: { injectMemory: false, allowSearch: true, userProfile: null } },
      { name: 'remember', call: { topic: '工作', content: '做跨境电商' } },
    );
    expect(result.text).toContain('记忆功能已关闭');
    expect(calls).toHaveLength(0);
  });

  it('forget 按关键词删本人条目', async () => {
    const { pool } = fakePool(() => ({ affectedRows: 1 }));
    const result = await runMemoryTool(pool, { userId: 1, conversationId: 'conv-a', ctx: openCtx }, {
      name: 'forget',
      call: { keyword: '母婴' },
    });
    expect(result.text).toContain('1 条');
  });

  it('搜索关闭时 search 不查库', async () => {
    const { pool, calls } = fakePool(() => []);
    const result = await runMemoryTool(
      pool,
      { userId: 1, conversationId: 'conv-a', ctx: { injectMemory: true, allowSearch: false, userProfile: null } },
      { name: 'search_past_chats', call: { query: '咖啡馆' } },
    );
    expect(result.text).toContain('已关闭');
    expect(calls).toHaveLength(0);
  });
});

describe('LIKE 转义（review 意见：关键词里的 % / _ 不能当通配符）', () => {
  /** 按 MySQL 的默认 ESCAPE(`\`) 解释一个 LIKE 模式（只支持 % _ 与转义）。 */
  const likeMatches = (pattern: string, text: string): boolean => {
    let source = '';
    for (let i = 0; i < pattern.length; i += 1) {
      const ch = pattern[i]!;
      if (ch === '\\') {
        i += 1;
        source += pattern[i] !== undefined ? pattern[i]!.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') : '';
      } else if (ch === '%') source += '[^]*';
      else if (ch === '_') source += '[^]';
      else source += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }
    return new RegExp(`^${source}$`).test(text);
  };

  it('escapeLike：只转义 \\ % _，普通字符不动', () => {
    expect(escapeLike('母婴')).toBe('母婴');
    expect(escapeLike('100%')).toBe('100\\%');
    expect(escapeLike('a_b')).toBe('a\\_b');
    expect(escapeLike('c:\\x')).toBe('c:\\\\x');
    expect(escapeLike('%_\\')).toBe('\\%\\_\\\\');
  });

  it('关键词 `%` 只删字面含 % 的条目，不是全删', async () => {
    // 两条记忆：一条字面含「100%」，一条不含
    const rows = [
      { id: 1, topic: '折扣', content: '满 100% 返现' },
      { id: 2, topic: '工作', content: '做跨境电商' },
    ];
    const { pool, calls } = fakePool((sql, values) => {
      if (!sql.startsWith('DELETE FROM user_memories')) return [];
      const pattern = values[1] as string;
      const remaining = rows.filter((r) => !(likeMatches(pattern, r.topic) || likeMatches(pattern, r.content)));
      const removed = rows.length - remaining.length;
      // 用删掉的行数冒充 affectedRows
      return { affectedRows: removed };
    });
    const removed = await forgetMemory(pool, { userId: 1, keyword: '%' });
    expect(removed).toBe(1); // 只删掉字面含 % 的那条
    // 传进 SQL 的模式里 % 已被转义（否则就是全匹配）
    const del = calls.find((c) => c.sql.startsWith('DELETE FROM user_memories'))!;
    expect(del.values[1]).toBe('%\\%%');
  });

  it('关键词 `_` 不会被当成「任意一个字符」', async () => {
    const rows = [
      { id: 1, topic: '代号', content: '版本 a_1' },
      { id: 2, topic: '代号', content: '版本 ax1' }, // 旧写法（未转义）会误删这条
    ];
    const { pool } = fakePool((sql, values) => {
      if (!sql.startsWith('DELETE FROM user_memories')) return [];
      const pattern = values[1] as string;
      const remaining = rows.filter((r) => !(likeMatches(pattern, r.topic) || likeMatches(pattern, r.content)));
      return { affectedRows: rows.length - remaining.length };
    });
    expect(await forgetMemory(pool, { userId: 1, keyword: 'a_1' })).toBe(1);
  });

  it('搜索过去对话同样转义：query 里的 % 不会变成通配符', async () => {
    const { pool, calls } = fakePool(() => []);
    await searchPastChats(pool, { userId: 42, query: '100%' });
    expect(calls[0]!.values[1]).toBe('%100\\%%');
  });
});

describe('去重阈值与 bestUpdateTarget 的边界', () => {
  it('完全相同 → 1.0，必命中', () => {
    expect(bestUpdateTarget([{ id: 1, topic: '工作', content: '做跨境电商' }], { topic: '工作', content: '做跨境电商' })?.id).toBe(1);
  });

  it('空前缀（短文本）不会误合并', () => {
    expect(bestUpdateTarget([{ id: 1, topic: '工作', content: '做跨境电商，主营母婴，每周三选品' }], { topic: '工作', content: '' })).toBeNull();
  });
});
