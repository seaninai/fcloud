// 用户长期记忆的存储层（issue #82）。
//
// 设计要点（对齐 ChatGPT saved memories / Claude memory）：
//   - 记忆是**主题条目列表**，独立存储；删会话不删记忆（记忆有自己的来源字段）。
//   - 每人最多 50 条（MAX_MEMORIES_PER_USER），满了先合并同主题相似条目，合不了就拒绝并告知。
//   - 无痕会话：不读、不写、不被搜索。
//   - **每个查询都必须带 user_id**：搜索/删除都要能证明「搜不到别的用户」。
//
// 这里只做 DB 读写；提示词、预算、去重判定在 memory-profile.ts / memory-sensitive.ts。
import type { Pool, RowDataPacket, ResultSetHeader } from 'mysql2/promise';
import type { ChatSearchHit, MemoryEntry, UsageProfile } from './memory-profile.js';
import { bestUpdateTarget, makeSnippet, SEARCH_MAX_HITS } from './memory-profile.js';

/** 每人最多保留的记忆条数（issue #82）。 */
export const MAX_MEMORIES_PER_USER = 50;

/**
 * 转义 LIKE 模式里的通配符（review 意见）。
 *
 * 用户输入会原样拼进 `%${keyword}%`：如果关键词里带 `%` 或 `_`，它们会被当成通配符
 * ——「忘掉 100%」会删光全部记忆，搜「a_b」会连 `axb` 一起匹配。
 * MySQL 的默认 ESCAPE 字符就是 `\`，所以这里把 `\` `%` `_` 前面各加一个反斜杠即可，SQL 不用改。
 */
export const escapeLike = (s: string): string => s.replace(/[\\%_]/g, (c) => `\\${c}`);

/** 单条记忆内容上限（字）。 */
export const MEMORY_CONTENT_MAX_CHARS = 200;
/** 主题长度上限。 */
export const MEMORY_TOPIC_MAX_CHARS = 20;

export interface MemoryRow extends RowDataPacket {
  id: number;
  user_id: number;
  topic: string;
  content: string;
  source_conversation_id: string | null;
  created_at: Date;
  updated_at: Date;
}

export interface UserMemorySettings {
  memoryEnabled: boolean;
  chatSearchEnabled: boolean;
}

export interface MemoryRecord {
  id: number;
  topic: string;
  content: string;
  sourceConversationId: string | null;
  createdAt: string;
  updatedAt: string;
}

const toRecord = (row: MemoryRow): MemoryRecord => ({
  id: Number(row.id),
  topic: row.topic,
  content: row.content,
  sourceConversationId: row.source_conversation_id,
  createdAt: new Date(row.created_at).toISOString(),
  updatedAt: new Date(row.updated_at).toISOString(),
});

/** 列出一个人的记忆（最新的在前）。调用方负责按 memory_enabled 决定要不要用。 */
export async function listMemories(mysql: Pool, userId: number): Promise<MemoryRecord[]> {
  const [rows] = await mysql.execute<MemoryRow[]>(
    'SELECT * FROM user_memories WHERE user_id = ? ORDER BY updated_at DESC, id DESC',
    [userId],
  );
  return rows.map(toRecord);
}

/** 读两个开关（用户不存在时返回 null）。 */
export async function readMemorySettings(mysql: Pool, userId: number): Promise<UserMemorySettings | null> {
  const [rows] = await mysql.execute<(RowDataPacket & { memory_enabled: number; chat_search_enabled: number })[]>(
    'SELECT memory_enabled, chat_search_enabled FROM users WHERE id = ?',
    [userId],
  );
  const row = rows[0];
  if (!row) return null;
  return { memoryEnabled: row.memory_enabled === 1, chatSearchEnabled: row.chat_search_enabled === 1 };
}

/** 改开关（只改传进来的那些）。 */
export async function updateMemorySettings(
  mysql: Pool,
  userId: number,
  patch: { memoryEnabled?: boolean; chatSearchEnabled?: boolean },
): Promise<UserMemorySettings | null> {
  const sets: string[] = [];
  const values: Array<string | number | null> = [];
  if (patch.memoryEnabled !== undefined) {
    sets.push('memory_enabled = ?');
    values.push(patch.memoryEnabled ? 1 : 0);
  }
  if (patch.chatSearchEnabled !== undefined) {
    sets.push('chat_search_enabled = ?');
    values.push(patch.chatSearchEnabled ? 1 : 0);
  }
  if (sets.length === 0) return readMemorySettings(mysql, userId);
  values.push(userId);
  await mysql.execute(`UPDATE users SET ${sets.join(', ')} WHERE id = ?`, values);
  return readMemorySettings(mysql, userId);
}

/** 会话是否无痕（不存在时返回 null）。 */
export async function isIncognitoConversation(mysql: Pool, conversationId: string, userId: number): Promise<boolean | null> {
  const [rows] = await mysql.execute<(RowDataPacket & { incognito: number })[]>(
    'SELECT incognito FROM conversations WHERE id = ? AND user_id = ? AND deleted_at IS NULL',
    [conversationId, userId],
  );
  const row = rows[0];
  if (!row) return null;
  return row.incognito === 1;
}

/**
 * 记住一条（同主题相似就更新，否则新增）。
 *
 * 返回：
 *   - `{ action: 'created' | 'updated', memory }`
 *   - `{ action: 'limit' }` —— 已满 50 条且没有可合并的条目，调用方要回一句人话
 *
 * 满额时的处理顺序（issue 要求「满 50 条先合并」）：先试同主题相似合并；
 * 合并不了才拒绝。不自动删旧的：记忆是用户资产，删要用户自己确认。
 */
export async function rememberMemory(
  mysql: Pool,
  input: { userId: number; topic: string; content: string; sourceConversationId?: string | null },
): Promise<{ action: 'created' | 'updated'; memory: MemoryRecord } | { action: 'limit' }> {
  const existing = await listMemories(mysql, input.userId);
  const target = bestUpdateTarget(
    existing.map((m): MemoryEntry => ({ id: m.id, topic: m.topic, content: m.content })),
    { topic: input.topic, content: input.content },
  );
  if (target) {
    // 更新：内容换成新的，来源改成最近这次对话（「这条是哪次对话记下的」跟最新一次走）
    await mysql.execute(
      'UPDATE user_memories SET content = ?, source_conversation_id = ?, updated_at = UTC_TIMESTAMP(3) WHERE id = ? AND user_id = ?',
      [input.content, input.sourceConversationId ?? null, target.id, input.userId],
    );
    const [rows] = await mysql.execute<MemoryRow[]>('SELECT * FROM user_memories WHERE id = ? AND user_id = ?', [target.id, input.userId]);
    return { action: 'updated', memory: toRecord(rows[0]!) };
  }
  if (existing.length >= MAX_MEMORIES_PER_USER) return { action: 'limit' };

  const [res] = await mysql.execute<ResultSetHeader>(
    'INSERT INTO user_memories (user_id, topic, content, source_conversation_id) VALUES (?, ?, ?, ?)',
    [input.userId, input.topic, input.content, input.sourceConversationId ?? null],
  );
  const [rows] = await mysql.execute<MemoryRow[]>('SELECT * FROM user_memories WHERE id = ? AND user_id = ?', [
    res.insertId,
    input.userId,
  ]);
  return { action: 'created', memory: toRecord(rows[0]!) };
}

/**
 * 忘掉：按 id，或按关键词（关键词匹配 topic 或 content）。
 * 返回删掉的行数。**只删本人的**（WHERE user_id 是硬条件）。
 */
export async function forgetMemory(
  mysql: Pool,
  input: { userId: number; id?: number; keyword?: string },
): Promise<number> {
  if (input.id !== undefined) {
    const [res] = await mysql.execute<ResultSetHeader>('DELETE FROM user_memories WHERE id = ? AND user_id = ?', [
      input.id,
      input.userId,
    ]);
    return res.affectedRows;
  }
  const keyword = (input.keyword ?? '').trim();
  if (keyword === '') return 0;
  // review 意见：转义 `%` / `_` / `\`，否则「忘掉 100%」会把全部记忆删光
  const pattern = `%${escapeLike(keyword)}%`;
  const [res] = await mysql.execute<ResultSetHeader>(
    'DELETE FROM user_memories WHERE user_id = ? AND (topic LIKE ? OR content LIKE ?)',
    [input.userId, pattern, pattern],
  );
  return res.affectedRows;
}

/** 清空一个人的全部记忆。 */
export async function clearMemories(mysql: Pool, userId: number): Promise<number> {
  const [res] = await mysql.execute<ResultSetHeader>('DELETE FROM user_memories WHERE user_id = ?', [userId]);
  return res.affectedRows;
}

/** 注入用的理解：记忆条目 + 使用画像（都从库里读，不调模型）。 */
export async function loadProfileInputs(
  mysql: Pool,
  userId: number,
  opts: { memoryEnabled: boolean },
): Promise<{ entries: MemoryEntry[]; profile: UsageProfile | null }> {
  const memoryRows: MemoryRow[] = opts.memoryEnabled
    ? ((
        await mysql.execute<MemoryRow[]>(
          'SELECT * FROM user_memories WHERE user_id = ? ORDER BY updated_at DESC, id DESC',
          [userId],
        )
      )[0] as MemoryRow[])
    : [];
  const entries: MemoryEntry[] = memoryRows.map((r) => ({
    id: Number(r.id),
    topic: r.topic,
    content: r.content,
  }));

  const [typeRows] = await mysql.execute<(RowDataPacket & { type: string; count: number })[]>(
    'SELECT type, COUNT(*) AS count FROM tasks WHERE user_id = ? GROUP BY type ORDER BY count DESC LIMIT 3',
    [userId],
  );
  const [recentRows] = await mysql.execute<(RowDataPacket & { prompt: string })[]>(
    'SELECT prompt FROM tasks WHERE user_id = ? ORDER BY created_at DESC, id DESC LIMIT 3',
    [userId],
  );
  const topTypes = typeRows.map((r) => ({ type: r.type, count: Number(r.count) }));
  const recentTasks = recentRows.map((r) => String(r.prompt ?? ''));
  const profile: UsageProfile | null =
    topTypes.length > 0 || recentTasks.length > 0 ? { topTypes, recentTasks } : null;
  return { entries, profile };
}

/**
 * 在**本人非无痕**的其它会话里按关键词检索（issue #82 第 2 条）。
 *
 * 用 LIKE 而不是 FULLTEXT：中文没有分词器，FULLTEXT 对中文基本不可用（issue 也允许 LIKE）。
 * SQL 里写死 `c.user_id = ?` 和 `c.incognito = 0`，避免调用方漏条件 —— 「搜不到别的用户」
 * 这条验收靠它 + 单测/集成测试兜住。
 */
export async function searchPastChats(
  mysql: Pool,
  input: { userId: number; query: string; excludeConversationId?: string; limit?: number },
): Promise<ChatSearchHit[]> {
  const query = input.query.trim();
  if (query === '') return [];
  const limit = Math.min(input.limit ?? SEARCH_MAX_HITS, SEARCH_MAX_HITS);
  const [rows] = await mysql.execute<
    (RowDataPacket & { conversation_id: string; title: string; content: unknown; created_at: Date })[]
  >(
    `SELECT m.conversation_id, c.title, m.content, m.created_at
       FROM messages m
       JOIN conversations c ON c.id = m.conversation_id
      WHERE c.user_id = ? AND c.incognito = 0 AND c.deleted_at IS NULL
        AND m.role = 'user'
        AND m.content LIKE ?
        AND (? IS NULL OR m.conversation_id <> ?)
      ORDER BY m.created_at DESC
      LIMIT ?`,
    [input.userId, `%${escapeLike(query)}%`, input.excludeConversationId ?? null, input.excludeConversationId ?? null, limit],
  );

  return rows.slice(0, limit).map((row) => {
    const content = row.content as { type?: string; text?: string } | null;
    const text = typeof content?.text === 'string' ? content.text : '';
    return {
      conversationId: row.conversation_id,
      title: row.title,
      snippet: makeSnippet(text, query),
      at: new Date(row.created_at).toISOString(),
    };
  });
}
