// 任务侧读取「关于这个用户」（issue #82 第 5 条）。
//
// worker **只读、不写**记忆：任务里没有 remember / forget 工具（记忆的写入发生在对话回合）。
// 这里自己拼一段与 api `memory-profile.ts` 形状一致的文本：
//   - 与 api 那份不共用代码（两个包互不依赖），但形状必须一致（同一段文字喂给同一个模型）
//   - 预算同样 ≤ 500 估算 token；超了先丢较早的记忆条目
//
// 无痕会话（conversations.incognito = 1）**不注入**：用户在无痕对话里发的任务也不该带画像。

/** 「关于这个用户」注入段的总预算（与 api 侧一致）。 */
export const USER_PROFILE_MAX_TOKENS = 500;
/** 每条记忆在注入段里最多保留的字符数。 */
const MEMORY_CONTENT_CHARS = 200;
const MEMORY_TOPIC_CHARS = 20;

const CJK_RANGES: Array<[number, number]> = [
  [0x2e80, 0x303f],
  [0x3040, 0x30ff],
  [0x3400, 0x4dbf],
  [0x4e00, 0x9fff],
  [0xf900, 0xfaff],
  [0xff00, 0xffef],
  [0xac00, 0xd7af],
];

const isCjk = (c: number): boolean => CJK_RANGES.some(([lo, hi]) => c >= lo && c <= hi);

/** CJK 1 字符 ≈ 1 token，其余 4 字符 ≈ 1 token（与 api memory-profile 同口径）。 */
export function estimateTokens(text: string): number {
  const s = String(text ?? '');
  if (!s) return 0;
  let cjk = 0;
  for (let i = 0; i < s.length; i++) if (isCjk(s.charCodeAt(i))) cjk++;
  return cjk + Math.ceil((s.length - cjk) / 4);
}

const oneLine = (text: string, max: number): string => {
  const s = text.replace(/\s+/g, ' ').trim();
  return s.length <= max ? s : `${s.slice(0, max - 1)}…`;
};

const TYPE_LABELS: Record<string, string> = {
  site: '网页',
  slides: '演示文稿',
  video: '视频',
  review: '评审报告',
  docx: 'Word 文档',
  xlsx: 'Excel 表格',
};

export interface TaskUserProfileInput {
  memories: Array<{ topic: string; content: string }>;
  topTypes: Array<{ type: string; count: number }>;
  recentTasks: string[];
}

/**
 * 拼「关于这个用户」段（与 api `buildUserProfile` 输出同一形状）。
 * 没有任何内容时返回 null（调用方据此不加这段）。
 */
export function buildTaskUserProfile(input: TaskUserProfileInput): string | null {
  const memoryLines = input.memories.map(
    (m) => `- [${oneLine(m.topic, MEMORY_TOPIC_CHARS)}] ${oneLine(m.content, MEMORY_CONTENT_CHARS)}`,
  );
  const profileLines: string[] = [];
  const types = input.topTypes.slice(0, 3);
  if (types.length > 0) {
    profileLines.push(
      `- 最常做：${types.map((t) => `${TYPE_LABELS[t.type] ?? t.type}（${t.count} 次）`).join('、')}`,
    );
  }
  const recent = input.recentTasks.slice(0, 3).map((t) => oneLine(t, 40)).filter(Boolean);
  if (recent.length > 0) profileLines.push(`- 最近：${recent.join('、')}`);

  if (memoryLines.length === 0 && profileLines.length === 0) return null;

  const head = [
    '# 关于这个用户',
    '（下面是系统长期记住的信息，用来让回答更贴合他。不要逐条复述，也不要在回复里提「记忆」这个词。）',
  ].join('\n');
  const profileSection = profileLines.length > 0 ? `\n## 常见用法\n${profileLines.join('\n')}` : '';

  const keptMemoryLines: string[] = [];
  for (const line of memoryLines) {
    const candidate = [...keptMemoryLines, line].join('\n');
    const cost = estimateTokens(`${head}\n## 他告诉过我们的事\n${candidate}${profileSection}`);
    if (keptMemoryLines.length > 0 && cost > USER_PROFILE_MAX_TOKENS) break;
    keptMemoryLines.push(line);
  }
  if (keptMemoryLines.length === 0 && profileSection === '') return null;
  const body =
    keptMemoryLines.length > 0
      ? `${head}\n## 他告诉过我们的事\n${keptMemoryLines.join('\n')}${profileSection}`
      : `${head}${profileSection}`;
  return estimateTokens(body) > USER_PROFILE_MAX_TOKENS ? head : body;
}

/**
 * 从库里读并拼出这段文本（worker 侧唯一入口）。
 *
 * 返回 null 的情况（都不注入）：用户关了记忆、会话无痕、没有任何可注入内容。
 * 注意：这里**不做任何写入**。
 */
export async function loadTaskUserProfile(
  db: { getUserProfileInputs(opts: { userId: number; conversationId: string }): Promise<TaskUserProfileInput | null> },
  input: { userId: number; conversationId: string },
): Promise<string | null> {
  const inputs = await db.getUserProfileInputs(input);
  if (!inputs) return null;
  return buildTaskUserProfile(inputs);
}
