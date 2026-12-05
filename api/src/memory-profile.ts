// 「关于这个用户」注入段的构造（issue #82 第 1 条）+ 记忆去重 / 搜索片段格式化。
//
// 全部是纯函数，不碰数据库、不调模型：
//   - buildUserProfile()：把记忆条目 + 使用画像（tasks 表统计）拼成一段 ≤ 500 估算 token 的文本
//   - dedupeMemory()：同主题相似就更新、不要新增（Claude 的「按主题保存、合并重复」）
//   - formatSearchHits()：把 search_past_chats 的结果拼成给模型看的一小段
//
// token 估算统一用 `history-budget.ts`（issue #74 已合并进 main），避免两套算法。
import { estimateTokens } from './history-budget.js';

/** 「关于这个用户」注入段的总预算（issue 要求 ≤ 500 token）。 */
export const USER_PROFILE_MAX_TOKENS = 500;
/** 使用画像里最多列几个「常做」类型。 */
export const PROFILE_MAX_TYPES = 3;
/** 使用画像里最多列几个最近任务。 */
export const PROFILE_MAX_RECENT_TASKS = 3;
/** 单个记忆条目在注入段里最多占多少字（内容本身 ≤ 200 字，正常用不到截断）。 */
export const PROFILE_MEMORY_CONTENT_CHARS = 200;

/** 一条记忆（注入用，存库后由 memory store 转成这个形状）。 */
export interface MemoryEntry {
  id: number;
  topic: string;
  content: string;
}

/** 使用画像：从 tasks 表统计出来的事实，不调模型。 */
export interface UsageProfile {
  /** 最常做的任务类型（按次数从多到少，最多 PROFILE_MAX_TYPES 个）。 */
  topTypes: Array<{ type: string; count: number }>;
  /** 最近 3 个任务的标题（prompt 前 40 字）。 */
  recentTasks: string[];
}

const TYPE_LABELS: Record<string, string> = {
  site: '网页',
  slides: '演示文稿',
  video: '视频',
  review: '评审报告',
  docx: 'Word 文档',
  xlsx: 'Excel 表格',
};

const labelOf = (type: string): string => TYPE_LABELS[type] ?? type;

/** 压成一行（注入段里不要有换行带来的噪声）。 */
const oneLine = (text: string, max: number): string => {
  const s = text.replace(/\s+/g, ' ').trim();
  return s.length <= max ? s : `${s.slice(0, max - 1)}…`;
};

/**
 * 拼「关于这个用户」段。
 *
 * 形状（有内容时才出现对应小节）：
 * ```
 * # 关于这个用户
 * （下面是系统长期记住的信息，用来让回答更贴合他。不要逐条复述，也不要在回复里提「记忆」这个词。）
 *
 * ## 他告诉过我们的事
 * - [工作] 做跨境电商
 * - [偏好] 喜欢深色简洁风格
 *
 * ## 常见用法
 * - 最常做：网页（8 次）、演示文稿（3 次）
 * - 最近：店铺首页、周报模板
 * ```
 *
 * 预算超了就**先丢最近的记忆条目**（新的更重要），但至少保留第一条；
 * 用画像整体只占很小一块，超预算时先压缩画像而不是把记忆全丢。
 */
export function buildUserProfile(entries: MemoryEntry[], profile: UsageProfile | null): string | null {
  const memoryLines = entries
    .map((e) => `- [${oneLine(e.topic, 20)}] ${oneLine(e.content, PROFILE_MEMORY_CONTENT_CHARS)}`)
    .filter((l) => l !== '- [] ');
  const profileLines = profileLinesOf(profile);

  if (memoryLines.length === 0 && profileLines.length === 0) return null;

  const head = [
    '# 关于这个用户',
    '（下面是系统长期记住的信息，用来让回答更贴合他。不要逐条复述，也不要在回复里提「记忆」这个词。）',
  ].join('\n');

  // 从最近往更早加记忆（越新的越重要）；加不下就停。
  const memorySectionHead = '\n## 他告诉过我们的事\n';
  const profileSection =
    profileLines.length > 0 ? `\n## 常见用法\n${profileLines.join('\n')}` : '';

  let body = head + memorySectionHead;
  const keptMemoryLines: string[] = [];
  const baseCost = estimateTokens(head + profileSection);
  for (const line of memoryLines) {
    const cost = estimateTokens(`${line}\n`);
    if (keptMemoryLines.length > 0 && baseCost + estimateTokens(keptMemoryLines.join('\n') + line) > USER_PROFILE_MAX_TOKENS) {
      break;
    }
    keptMemoryLines.push(line);
  }
  if (keptMemoryLines.length === 0 && profileSection === '') return null;

  body =
    keptMemoryLines.length > 0
      ? `${head}${memorySectionHead}${keptMemoryLines.join('\n')}${profileSection}`
      : `${head}${profileSection}`;

  // 兜底：画像自己就超预算（极少见）时只保留画像的头一行，别把整段砍掉
  if (estimateTokens(body) > USER_PROFILE_MAX_TOKENS) {
    const compact = [head, ...profileLines.slice(0, 2)].join('\n');
    return estimateTokens(compact) <= USER_PROFILE_MAX_TOKENS ? compact : head;
  }
  return body;
}

/** 使用画像的文本行（没有数据时返回空数组）。 */
export function profileLinesOf(profile: UsageProfile | null): string[] {
  if (!profile) return [];
  const lines: string[] = [];
  const types = profile.topTypes.slice(0, PROFILE_MAX_TYPES);
  if (types.length > 0) {
    lines.push(`- 最常做：${types.map((t) => `${labelOf(t.type)}（${t.count} 次）`).join('、')}`);
  }
  const recent = profile.recentTasks.slice(0, PROFILE_MAX_RECENT_TASKS).map((t) => oneLine(t, 40)).filter(Boolean);
  if (recent.length > 0) lines.push(`- 最近：${recent.join('、')}`);
  return lines;
}

/** 两个记忆内容是否「同一件事」（中文短句用字符 bigram 重合度近似）。 */
export function contentSimilarity(a: string, b: string): number {
  const norm = (s: string): string => s.toLowerCase().replace(/\s+/g, '');
  const x = norm(a);
  const y = norm(b);
  if (x === y) return 1;
  if (x.length === 0 || y.length === 0) return 0;
  const grams = (s: string): string[] => (s.length < 2 ? [s] : Array.from({ length: s.length - 1 }, (_, i) => s.slice(i, i + 2)));
  const gx = grams(x);
  const gy = grams(y);
  const setY = new Set(gy);
  let hit = 0;
  for (const g of gx) if (setY.has(g)) hit += 1;
  // Jaccard on bigrams：短中文句子里 0.6 以上基本是同一件事的改写
  return hit / (gx.length + gy.length - hit);
}

/** 判定「该更新而不是新增」的阈值（调参依据见单测：改写能过、不同事不过）。 */
export const MEMORY_SIMILARITY_THRESHOLD = 0.6;

/** 命中应该更新哪一条（同主题内相似度最高的那条）；没有就返回 null（走新增）。 */
export function bestUpdateTarget(
  existing: MemoryEntry[],
  incoming: { topic: string; content: string },
): MemoryEntry | null {
  let best: { entry: MemoryEntry; score: number } | null = null;
  for (const e of existing) {
    // 主题不同就不合并（Claude 是「按主题」保存，跨主题合并会丢信息）
    if (e.topic.trim() !== incoming.topic.trim()) continue;
    const score = contentSimilarity(e.content, incoming.content);
    if (score >= MEMORY_SIMILARITY_THRESHOLD && (!best || score > best.score)) best = { entry: e, score };
  }
  return best?.entry ?? null;
}

/** 搜索片段（search_past_chats 的返回项）。 */
export interface ChatSearchHit {
  conversationId: string;
  title: string;
  /** 命中处的片段（已压成一行、已截断）。 */
  snippet: string;
  /** ISO 时间。 */
  at: string;
}

export const SEARCH_MAX_HITS = 5;
export const SEARCH_SNIPPET_CHARS = 120;

/**
 * 把检索结果拼成给模型看的一段。
 *
 * 形状：
 * ```
 * 在过去的对话里找到这些（引用时请说「你之前提到过」，不要编造没搜到的内容）：
 * 1. 《店铺首页怎么排》2026-11-20：…客户要深色主题，主推冬季新品…
 * 2. 《周报模板》…
 * ```
 * 没搜到返回一句明确的话（而不是空串），避免模型以为工具没被调用。
 */
export function formatSearchHits(hits: ChatSearchHit[]): string {
  if (hits.length === 0) return '过去的对话里没有找到相关内容。';
  const lines = hits
    .slice(0, SEARCH_MAX_HITS)
    .map((h, i) => {
      const when = h.at.slice(0, 10);
      return `${i + 1}. 《${oneLine(h.title || '未命名会话', 40)}》${when}：${oneLine(h.snippet, SEARCH_SNIPPET_CHARS)}`;
    });
  return [
    '在过去的对话里找到这些（引用时请说「你之前提到过」，不要编造没搜到的内容）：',
    ...lines,
  ].join('\n');
}

/** 把一段会话正文压成片段（围绕关键词截取，压成一行）。 */
export function makeSnippet(text: string, query: string, maxChars = SEARCH_SNIPPET_CHARS): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  if (flat === '') return '';
  const idx = query.trim() === '' ? -1 : flat.toLowerCase().indexOf(query.trim().toLowerCase());
  if (idx < 0) return oneLine(flat, maxChars);
  const half = Math.floor(maxChars / 2);
  const start = Math.max(0, idx - half);
  const end = Math.min(flat.length, idx + query.length + half);
  const body = flat.slice(start, end);
  return `${start > 0 ? '…' : ''}${body}${end < flat.length ? '…' : ''}`;
}
