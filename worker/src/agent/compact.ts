// 上下文压缩（移植自 FinalCheck desktop/src/main/compact.mjs + context.mjs，去掉磁盘 / git 依赖）。
//
// 保留三层的核心思想：
//   ① 能不摘要就不摘要：平时全量保留、只往后追加；
//   ② 真要摘要时一次性让模型写一份交接摘要，压缩结果落成一条「边界消息」，之后只追加；
//   ③ 确定性事实兜底：用户原话逐字保留；模型摘要失败时用本地动作清单兜底。
//
// 移植时去掉的部分：writeTranscript（写本机文件）、restoreSnapshot（读本机磁盘 / git status）——
// 沙箱里这些都要经 Sandbox 接口，属于 #5 / 后续工作，这里只保留消息级压缩。
import { contentImageCount, contentText, type ChatMessage } from '../llm/types.js';

export const BOUNDARY_HEAD = '[历史摘要]';
export const USER_BLOCK_HEAD = '【用户原话（原样保留）】';
export const SUMMARY_HEAD = '【交接摘要】';
export const COMPACT_MARK = '[压缩上下文]';

const USER_TEXT_MAX_CHARS = 30_000;

// CJK 1 字符 ≈ 1 token，其余 4 字符 ≈ 1 token（FinalCheck context.mjs:156 的估算口径）。
const isCjkCode = (c: number): boolean =>
  (c >= 0x2e80 && c <= 0x303f) ||
  (c >= 0x3040 && c <= 0x30ff) ||
  (c >= 0x3400 && c <= 0x4dbf) ||
  (c >= 0x4e00 && c <= 0x9fff) ||
  (c >= 0xf900 && c <= 0xfaff) ||
  (c >= 0xff00 && c <= 0xffef) ||
  (c >= 0xac00 && c <= 0xd7af);

export function estimateTokens(text: string): number {
  const s = String(text ?? '');
  if (!s) return 0;
  let cjk = 0;
  for (let i = 0; i < s.length; i++) if (isCjkCode(s.charCodeAt(i))) cjk++;
  return cjk + Math.ceil((s.length - cjk) / 4);
}

export function estimateMessagesTokens(list: ChatMessage[]): number {
  return list.reduce((n, m) => {
    const calls = 'tool_calls' in m && Array.isArray(m.tool_calls) ? JSON.stringify(m.tool_calls) : '';
    // 图片按约 1000 token 一张估（网关实测：截图 / 一页 PDF 约 1000）
    return n + estimateTokens(contentText(m.content)) + estimateTokens(calls) + contentImageCount(m.content) * IMAGE_TOKENS;
  }, 0);
}

/** 触发压缩的阈值：窗口减输出预留（FinalCheck contextBudget:202）。 */
export function compactThreshold(contextWindow: number, maxOutputTokens: number): number {
  return Math.max(256, contextWindow - Math.min(maxOutputTokens, 21_000));
}

export const isRealUserText = (m: ChatMessage): boolean =>
  m.role === 'user' &&
  typeof m.content === 'string' &&
  m.content.trim() !== '' &&
  !m.content.trim().startsWith('[系统]') &&
  !m.content.trim().startsWith(BOUNDARY_HEAD) &&
  !m.content.trim().startsWith(COMPACT_MARK);

/** 估算用：一张图片约多少 token。 */
export const IMAGE_TOKENS = 1000;

export const isBoundaryMessage = (m: ChatMessage): boolean =>
  m.role === 'user' && typeof m.content === 'string' && m.content.startsWith(BOUNDARY_HEAD);

/** 压缩指令：9 段交接摘要（FinalCheck compactInstruction:61）。 */
export function compactInstruction(): string {
  return [
    `${COMPACT_MARK} 上下文快满了。请为上面的全部对话写一份交接摘要：之后较早的过程会被这份摘要替换，你会带着它接着把当前任务做完。`,
    '用户说过的原话会由程序原样附在摘要旁边，你不用抄写它们；你要写的是「只有读过整个过程才知道的东西」。',
    '这一次只输出文字，不要调用任何工具。',
    '',
    '先在 <analysis> 里按时间顺序过一遍全过程，确认没有遗漏；然后在 <summary> 里按下面的小节输出（每节用「## 」开头，只写事实）：',
    '## 1. 主要请求与意图',
    '## 2. 关键事实与数据（具体值，禁止只写「已读取」「成功」）',
    '## 3. 关键技术概念',
    '## 4. 文件与代码（完整路径 + 改了什么）',
    '## 5. 错误与修复',
    '## 6. 问题解决',
    '## 7. 待办',
    '## 8. 当前工作',
    '## 9. 下一步（一个具体动作；没有就写「无」）',
    '',
    '<analysis> 只用来帮你想清楚，程序会丢掉它；<summary> 才会被保留。',
  ].join('\n');
}

/** 去掉 <analysis>，取 <summary>；模型没按格式写就原样用。 */
export function formatSummary(raw: string): string {
  let s = String(raw ?? '');
  s = s.replace(/<analysis>[\s\S]*?<\/analysis>/gi, '');
  const m = s.match(/<summary>([\s\S]*?)(<\/summary>|$)/i);
  if (m?.[1] !== undefined) s = m[1];
  return s.replace(/\n{3,}/g, '\n\n').trim();
}

function argsOf(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** 本地兜底摘要：模型摘要失败时列做过的动作（FinalCheck localSummary:272）。 */
export function localSummary(zone: ChatMessage[]): string {
  const lines: string[] = [];
  for (const m of zone) {
    if (m.role !== 'assistant') continue;
    const say = (m.content ?? '').replace(/\s+/g, ' ').trim();
    if (say) lines.push(`- 助手：${say.slice(0, 200)}`);
    for (const tc of m.tool_calls ?? []) {
      const a = argsOf(tc.function.arguments);
      const target = String(a.path ?? a.cmd ?? a.pattern ?? '').replace(/\s+/g, ' ').slice(0, 120);
      lines.push(`- 调用 ${tc.function.name}${target ? ' ' + target : ''}`);
    }
  }
  const body = lines.slice(-200).join('\n');
  return `（模型摘要失败，这是本地整理的动作清单；细节请读过程记录）\n${body || '（无）'}`;
}

/** 区段里用户的原话（含上一份边界里带的原话），按时间顺序（FinalCheck collectUserTexts:...）。 */
export function collectUserTexts(zone: ChatMessage[]): string[] {
  const out: string[] = [];
  for (const m of zone) {
    if (m.role === 'user' && typeof m.content === 'string') {
      if (isRealUserText(m)) {
        out.push(m.content.trim());
        continue;
      }
      if (!m.content.startsWith(BOUNDARY_HEAD)) continue;
      const text = m.content;
      const start = text.indexOf(USER_BLOCK_HEAD);
      if (start < 0) continue;
      const end = text.indexOf(SUMMARY_HEAD, start);
      const carried = text.slice(start + USER_BLOCK_HEAD.length, end >= 0 ? end : undefined).trim();
      if (carried) out.push(carried);
    }
  }
  return out;
}

function capUserTexts(texts: string[]): string {
  const joined = texts.join('\n---\n');
  if (joined.length <= USER_TEXT_MAX_CHARS) return joined;
  const head = Math.floor(USER_TEXT_MAX_CHARS / 3);
  return `${joined.slice(0, head)}\n…（中间的原话太长，已省略 ${joined.length - USER_TEXT_MAX_CHARS} 字）…\n${joined.slice(-(USER_TEXT_MAX_CHARS - head))}`;
}

export function renderBoundary(opts: { summary: string; userTexts?: string[] }): string {
  const userBlock = capUserTexts((opts.userTexts ?? []).filter(Boolean));
  return [
    `${BOUNDARY_HEAD} 这个任务从之前的对话继续：较早的过程已压缩成下面的交接摘要。用户原话是原文，已确认的结论不要重复验证。`,
    userBlock ? `\n${USER_BLOCK_HEAD}\n${userBlock}` : '',
    `\n${SUMMARY_HEAD}\n${opts.summary}`,
    '\n接着「当前工作 / 下一步」把任务做完，不要向用户重复确认已经确认过的事。',
  ]
    .filter(Boolean)
    .join('\n');
}

/**
 * 回合开始时历史已超预算：按「整轮」切。最近几轮（合计不超过 keepTokens）原样保留，更早的进压缩区。
 * system 消息（非边界）不压，放在边界之后（FinalCheck splitByTurns:340）。
 */
export function splitByTurns(
  messages: ChatMessage[],
  opts: { keepTokens: number; costOf?: (m: ChatMessage) => number },
): { pinned: ChatMessage[]; zone: ChatMessage[]; kept: ChatMessage[] } {
  const cost = opts.costOf ?? ((m: ChatMessage) => estimateMessagesTokens([m]));
  const starts: number[] = [];
  messages.forEach((m, i) => {
    if (isRealUserText(m)) starts.push(i);
  });
  if (starts.length === 0) return { pinned: [], zone: [], kept: messages };

  let keepFrom = starts[starts.length - 1] as number; // 本轮用户消息永远保留
  let used = messages.slice(keepFrom).reduce((n, m) => n + cost(m), 0);
  for (let k = starts.length - 2; k >= 0; k--) {
    const from = starts[k] as number;
    const c = messages.slice(from, keepFrom).reduce((n, m) => n + cost(m), 0);
    if (used + c > opts.keepTokens) break;
    used += c;
    keepFrom = from;
  }
  const region = messages.slice(0, keepFrom);
  const kept = messages.slice(keepFrom);
  return {
    pinned: region.filter((m) => m.role === 'system'),
    zone: region.filter((m) => m.role !== 'system'),
    kept,
  };
}

const INDEX_MARK = '[索引]';
const FOLD_TARGET_RATIO = 0.5;

/**
 * microcompact：最近 keepRecentTool 条工具结果保留原文，更早的正文换成一行的索引行
 * （保留「工具名 + 目标 + 结果大小」，模型仍然知道自己读过什么）——FinalCheck context.mjs:311。
 * 只改 tool 消息的 content，保留 tool_call_id，不破坏 assistant.tool_calls ↔ tool 的配对。
 */
export function microcompact(list: ChatMessage[], opts: { keepRecentTool?: number; maxFold?: number } = {}): boolean {
  const keepRecentTool = opts.keepRecentTool ?? 12; // FinalCheck MICRO_KEEP_RECENT_IN_TURN:1985
  const maxFold = opts.maxFold ?? Number.POSITIVE_INFINITY;
  const toolIdx: number[] = [];
  list.forEach((m, i) => {
    if (m.role === 'tool') toolIdx.push(i);
  });
  const keep = new Set(toolIdx.slice(-Math.max(0, keepRecentTool)));
  if (toolIdx.length <= keep.size) return false;

  const calls = new Map<string, { name: string; args: string }>();
  for (const m of list) {
    if (m.role === 'assistant') {
      for (const tc of m.tool_calls ?? []) calls.set(tc.id, { name: tc.function.name, args: tc.function.arguments });
    }
  }
  let changed = false;
  let folded = 0;
  for (const i of toolIdx) {
    if (keep.has(i)) continue;
    const msg = list[i];
    if (!msg || msg.role !== 'tool') continue;
    const old = msg.content;
    if (old.startsWith(INDEX_MARK)) continue;
    if (folded >= maxFold) continue;
    const call = calls.get(msg.tool_call_id) ?? { name: '工具', args: '{}' };
    const target = toolTargetOf(call.args, call.name);
    const tok = Math.max(1, Math.round(old.length / 4));
    list[i] = { ...msg, content: `${INDEX_MARK} ${call.name}${target ? ' ' + target : ''} (~${tok} tok)` };
    folded++;
    changed = true;
  }
  return changed;
}

/** 从工具参数里挑一个模型看得懂的目标（FinalCheck toolTargetOf）。 */
export function toolTargetOf(argsRaw: string, toolName: string): string {
  const a = argsOf(argsRaw);
  const pick =
    toolName === 'grep'
      ? a.pattern ?? a.path ?? ''
      : a.path ?? a.cmd ?? a.pattern ?? a.file ?? '';
  let target = String(pick ?? '').replace(/\s+/g, ' ').trim();
  if (!target) return '';
  if (target.length > 60) target = '…' + target.slice(-58);
  if (toolName === 'exec') return target.split(/\s+/)[0] ?? '';
  return target;
}

/** 一次压缩：模型写摘要 → 失败退到本地清单 → 拼边界消息。 */
export async function compactZone(opts: {
  zone: ChatMessage[];
  summarize: (instruction: string) => Promise<string>;
}): Promise<{ content: string; summary: string; via: 'model' | 'local'; error?: string }> {
  let summary = '';
  let via: 'model' | 'local' = 'local';
  let error: string | undefined;
  try {
    summary = formatSummary(await opts.summarize(compactInstruction()));
    via = summary ? 'model' : 'local';
  } catch (e) {
    error = (e as Error).message;
  }
  if (!summary) summary = localSummary(opts.zone);
  return { content: renderBoundary({ summary, userTexts: collectUserTexts(opts.zone) }), summary, via, ...(error ? { error } : {}) };
}

/** 压缩后的消息序列：边界 + pinned system + kept。 */
export function applyCompaction(messages: ChatMessage[], opts: { keepTokens: number }): {
  messages: ChatMessage[];
  compacted: boolean;
} {
  const { pinned, zone, kept } = splitByTurns(messages, { keepTokens: opts.keepTokens });
  if (zone.length === 0) return { messages, compacted: false };
  const boundary: ChatMessage = {
    role: 'user',
    content: renderBoundary({ summary: localSummary(zone), userTexts: collectUserTexts(zone) }),
  };
  return { messages: [boundary, ...pinned, ...kept], compacted: true };
}

export { FOLD_TARGET_RATIO };
