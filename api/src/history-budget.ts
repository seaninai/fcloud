// 对话回合的历史预算（issue #74）。
//
// 问题：`readHistory` 把整个会话的所有消息读出来，`historyToChatMessages` 全量发给模型，
// 没有条数 / 长度上限。会话聊久了就超出上下文窗口（报错、变慢、烧 token）。
//
// 做法（**不调模型**，纯确定性）：
//   ① 从**最近**往回收，按估算 token 填到预算为止（预算是上下文窗口的一半，可配）；
//   ② 被截掉的较早部分换成一条摘要消息：较早轮次里用户原话的前若干字 + 每个任务的
//      `task_result.summary` 一行（参考 worker `compact.ts` 的「用户原话原样保留」思路）；
//   ③ 截断后第一条必须是 user 消息（否则模型收到一个孤立的 assistant 开头）；
//   ④ 单条超长的用户消息截短，而不是整条丢掉（否则那一轮彻底消失，模型会答非所问）。
//
// token 估算口径与 worker `agent/compact.ts` 的 `estimateTokens` 一致：CJK 1 字符 ≈ 1 token，
// 其余 4 字符 ≈ 1 token。本文件不 import worker（api 不依赖 worker），所以这里是同一份实现。
import { chatMessageText, type ChatMessage } from './chat-llm.js';

/** 摘要消息的开头（与 worker compact.ts 的 BOUNDARY_HEAD 同形，模型一看就知道是程序生成的）。 */
export const HISTORY_SUMMARY_HEAD = '[历史摘要]';

/** 预算默认取上下文窗口的一半（issue #74 的建议值）。 */
export const DEFAULT_HISTORY_BUDGET_RATIO = 0.5;
/** 上下文窗口默认值（与 worker LLM_CONTEXT_WINDOW 的默认一致）。 */
export const DEFAULT_CONTEXT_WINDOW = 200_000;

/** 摘要里每条用户原话保留的字数上限。 */
export const SUMMARY_USER_TEXT_CHARS = 80;
/** 摘要里每条任务结果保留的字数上限。 */
export const SUMMARY_TASK_LINE_CHARS = 80;
/** 摘要整体上限（防止较早部分特别长时摘要自己把预算吃掉）。 */
export const SUMMARY_MAX_CHARS = 1600;
/** 单条用户消息在保留区里的最大字数（超出就截短，不整条丢）。 */
export const MAX_USER_MESSAGE_CHARS = 2000;

/** CJK 1 字符 ≈ 1 token，其余 4 字符 ≈ 1 token（与 worker compact.ts 同口径）。 */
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

/**
 * 列表的估算 token 合计。
 *
 * 2026-12 视觉输入：这里只估算**文字**。图片 token 由 provider 按实际尺寸计费，
 * 模型会按真实 usage 回报；历史预算不因此丢图（图片只出现在**当前**用户消息里，
 * 不进历史），8 张图的上限见 `CHAT_MAX_IMAGES`（chat-attachments.ts）与 CONTRACTS §6.2。
 */
export function estimateMessagesTokens(list: Array<{ content: ChatMessage['content'] }>): number {
  return list.reduce((n, m) => n + estimateTokens(chatMessageText(m.content)), 0);
}

/** 历史预算：上下文窗口的 ratio（默认一半）。 */
export function historyBudget(
  contextWindow: number = DEFAULT_CONTEXT_WINDOW,
  ratio: number = DEFAULT_HISTORY_BUDGET_RATIO,
): number {
  const safeWindow = Number.isFinite(contextWindow) && contextWindow > 0 ? contextWindow : DEFAULT_CONTEXT_WINDOW;
  const safeRatio = Number.isFinite(ratio) && ratio > 0 && ratio <= 1 ? ratio : DEFAULT_HISTORY_BUDGET_RATIO;
  return Math.max(1, Math.floor(safeWindow * safeRatio));
}

/** 历史条目来源（决定摘要里怎么写这一条）。 */
export type EntryKind = 'user-text' | 'assistant-text' | 'task-summary';

export interface BudgetedInput {
  role: 'user' | 'assistant';
  content: string;
  /** 缺省按 role 推断：user → user-text，assistant → assistant-text。 */
  kind?: EntryKind;
}

export interface BudgetOptions {
  /** 估算 token 预算。 */
  budgetTokens: number;
  /** 单条用户消息保留的最大字数（默认 MAX_USER_MESSAGE_CHARS）。 */
  maxUserChars?: number;
  /** 摘要总长度上限（默认 SUMMARY_MAX_CHARS）。 */
  summaryMaxChars?: number;
}

export interface BudgetResult {
  /** 发给模型的历史（截断后）。第一条一定是 user；可能是摘要消息。 */
  messages: ChatMessage[];
  /** 被摘要掉的条目数（0 = 没截断）。 */
  dropped: number;
  /** 摘要消息内容（没截断时为 null）。 */
  summary: string | null;
  /** 截断前 / 后的估算 token（PR 里要贴的数）。 */
  tokensBefore: number;
  tokensAfter: number;
}

const kindOf = (e: BudgetedInput): EntryKind => e.kind ?? (e.role === 'user' ? 'user-text' : 'assistant-text');

/** 压成一行并截到 n 字（摘要里的每条都用它）。 */
function oneLine(text: string, n: number): string {
  const s = text.replace(/\s+/g, ' ').trim();
  return s.length <= n ? s : `${s.slice(0, n - 1)}…`;
}

/**
 * 截短单条过长的用户消息（保留开头 + 结尾：开头通常是需求，结尾常是补充条件）。
 * 不整条丢——那一轮如果整条消失，模型会丢掉用户明确要求过的事。
 *
 * 总长度严格不超过 maxChars：省略标记本身也占位，所以先给它留出 MARKER_RESERVE。
 */
const MARKER_RESERVE = 40;

export function clipUserMessage(text: string, maxChars: number = MAX_USER_MESSAGE_CHARS): string {
  if (text.length <= maxChars) return text;
  const room = Math.max(1, maxChars - MARKER_RESERVE);
  const head = Math.max(1, Math.floor(room * 0.7));
  const tail = Math.max(0, room - head);
  const omitted = text.length - head - tail;
  const marker = `\n…（这条消息太长，中间省略 ${omitted} 字）…\n`;
  // tail 很小时不能 slice(-0)：slice(-0) 等于 slice(0)，会把整段原样拼回来
  return tail > 0 ? `${text.slice(0, head)}${marker}${text.slice(-tail)}` : `${text.slice(0, head)}${marker}`;
}

/**
 * 把一条消息截到指定的估算 token 预算内（issue #74 测试要求 4 的核心）。
 * 先粗裁再二分收敛——保证「超长单条用户消息被截短，而不是因为装不下被整条丢掉」。
 *
 * 下限 MIN_CLIP_TOKENS：预算再小也保留这么长的一段用户原话。
 * 否则把预算压到个位数时，最近这条用户消息只剩一两个字，等于半条消息被丢了。
 */
export const MIN_CLIP_TOKENS = 120;

export function clipToTokenBudget(text: string, budgetTokens: number): string {
  const target = Math.max(MIN_CLIP_TOKENS, budgetTokens);
  if (estimateTokens(text) <= target) return text;
  // 先按 target 个字符粗裁一次（中文 1 字符 ≈ 1 token，粗裁的结果一定 ≤ target token）
  const rough = clipUserMessage(text, target);
  if (estimateTokens(rough) <= target) return rough;
  // 英文为主的文本：字符数不等于 token 数，二分收敛到真正装得下
  let lo = 1;
  let hi = target;
  while (lo < hi) {
    const mid = Math.floor((lo + hi + 1) / 2);
    if (estimateTokens(clipUserMessage(text, mid)) <= target) lo = mid;
    else hi = mid - 1;
  }
  return clipUserMessage(text, Math.max(1, lo));
}

/**
 * 确定性摘要（不调模型）：
 *   较早轮次里的用户原话，每条保留前 SUMMARY_USER_TEXT_CHARS 字；
 *   每个任务结果一行（`task_result.summary` 前 SUMMARY_TASK_LINE_CHARS 字）。
 * 只列事实、不做归纳，也不调用任何模型。
 *
 * 任务结果排在用户消息**前面**并先占位：长会话里用户消息太多，如果把任务结论放在后面，
 * 摘要一超长就先被截掉，模型就不知道「之前做过什么」了（实测 200 轮会把任务段挤没）。
 */
export function deterministicSummary(
  dropped: BudgetedInput[],
  opts: { maxChars?: number } = {},
): string {
  const maxChars = opts.maxChars ?? SUMMARY_MAX_CHARS;
  const head = [
    `${HISTORY_SUMMARY_HEAD} 这是更早对话的确定性摘要（程序生成，没有调用模型）：用户原话只保留开头，`,
    '任务结果只保留一行结论。要细节就问用户或让他重发。已确认的事不要重复追问。',
  ];
  const tasks: string[] = [];
  const users: string[] = [];
  for (const e of dropped) {
    const kind = kindOf(e);
    if (kind === 'user-text') {
      const t = oneLine(e.content, SUMMARY_USER_TEXT_CHARS);
      if (t !== '') users.push(`- 用户：${t}`);
    } else if (kind === 'task-summary') {
      const t = oneLine(e.content, SUMMARY_TASK_LINE_CHARS);
      if (t !== '') tasks.push(`- 任务结果：${t}`);
    }
    // assistant-text 不进摘要：它是模型自己的话，压缩后留一句没有信息量的「已回复」只会占预算，
    // 而用户原话 + 任务结论已经覆盖「发生过什么」。
  }

  const parts: string[] = [head.join('\n')];
  let used = head.join('\n').length;
  const taskBlock = tasks.length > 0 ? ['', '较早的任务结果（最近的在最后）：', ...tasks].join('\n') : '';
  parts.push(taskBlock);
  used += taskBlock.length;
  if (users.length > 0) {
    // 用户消息按时间顺序铺，铺不下就停（越早的越可能已经过时）
    const lines: string[] = ['', '较早的用户消息：'];
    let room = maxChars - used - 40;
    for (const u of users) {
      if (u.length + 1 > room) break;
      lines.push(u);
      room -= u.length + 1;
    }
    if (lines.length > 2) parts.push(lines.join('\n'));
  }

  const body = parts.join('\n');
  if (body.length <= maxChars) return body;
  // 超长就只留头尾，中间用一个标记顶上（摘要自己不能把预算吃光）
  const cut = Math.floor(maxChars * 0.75);
  return `${body.slice(0, cut)}\n…（较早对话太多，摘要已省略 ${body.length - maxChars} 字）…`;
}

/**
 * 按预算裁历史（issue #74 的核心）。
 *
 * 按「整轮」切（与 worker `compact.ts` 的 `splitByTurns` 同一个思路）：
 *   1. **最近一轮**（最后一条用户消息 → 之后所有回复）无条件保留，预算再小也不丢；
 *   2. 从最近往更早**整轮**回填，直到再加一轮就超预算为止；
 *   3. 被截掉的较早部分换成一条确定性摘要放在最前面（role=user）；
 *   4. 因此截断后第一条一定是 user 消息（要么是最早保留的那轮用户消息，要么是摘要）。
 */
export function budgetHistory(entries: BudgetedInput[], opts: BudgetOptions): BudgetResult {
  const maxUserChars = opts.maxUserChars ?? MAX_USER_MESSAGE_CHARS;
  const budgetTokens = Math.max(1, opts.budgetTokens);
  const tokensBefore = estimateMessagesTokens(entries);

  // 单条用户消息先截短（这样超长消息不会因为「装不下」被整条丢掉）
  const prepared: BudgetedInput[] = entries.map((e) =>
    kindOf(e) === 'user-text' ? { ...e, content: clipUserMessage(e.content, maxUserChars) } : e,
  );

  // 每轮的起点 = 每条用户消息的位置（含本轮）
  const roundStarts = prepared.map((e, i) => (e.role === 'user' ? i : -1)).filter((i) => i >= 0);

  let keepFrom: number;
  let kept: BudgetedInput[];
  if (roundStarts.length === 0) {
    // 没有用户消息（理论上不该出现）：只按预算从后往前留，摘要兜在最前面
    let from = prepared.length;
    let used = 0;
    for (let i = prepared.length - 1; i >= 0; i--) {
      const cost = estimateTokens(prepared[i]!.content);
      if (from !== prepared.length && used + cost > budgetTokens) break;
      used += cost;
      from = i;
    }
    keepFrom = from;
    kept = prepared.slice(from);
  } else {
    // 最近一轮无条件保留
    keepFrom = roundStarts[roundStarts.length - 1]!;
    // 前面还有更早的轮次时要留一块给摘要：否则「保留的历史 + 摘要」会比原来的预算还大，
    // 压缩反而让请求更长（实测就踩到过：100448 > 100000）。
    const summaryRoom = keepFrom > 0 ? SUMMARY_MAX_CHARS : 0;
    const ceiling = Math.max(1, budgetTokens - summaryRoom);
    // 最近一轮本身就超预算（比如用户贴了一大段需求）：把这一轮里的用户消息截短，
    // 而不是把这轮丢掉或原样超预算发出去（issue #74 测试要求 4）。
    if (estimateMessagesTokens(prepared.slice(keepFrom)) > ceiling) {
      const round = prepared.slice(keepFrom);
      const userIdx = round.findIndex((e) => kindOf(e) === 'user-text');
      if (userIdx >= 0) {
        const rest = round.filter((_, i) => i !== userIdx);
        const room = Math.max(1, ceiling - estimateMessagesTokens(rest));
        const clipped: BudgetedInput = { ...round[userIdx]!, content: clipToTokenBudget(round[userIdx]!.content, room) };
        prepared.splice(keepFrom + userIdx, 1, clipped);
      }
    }
    let used = estimateMessagesTokens(prepared.slice(keepFrom));
    // 整轮回填：只有「从某轮用户消息开始到这里 + 摘要」装得下才收
    for (let k = roundStarts.length - 2; k >= 0; k--) {
      const from = roundStarts[k]!;
      const cost = estimateMessagesTokens(prepared.slice(from, keepFrom));
      if (used + cost > ceiling) break;
      used += cost;
      keepFrom = from;
    }
    kept = prepared.slice(keepFrom);
  }

  const dropped = prepared.slice(0, keepFrom);
  if (dropped.length === 0) {
    return {
      messages: kept.map((e): ChatMessage => ({ role: e.role, content: e.content })),
      dropped: 0,
      summary: null,
      tokensBefore,
      tokensAfter: estimateMessagesTokens(kept),
    };
  }

  const summary = deterministicSummary(
    dropped,
    opts.summaryMaxChars !== undefined ? { maxChars: opts.summaryMaxChars } : {},
  );
  // 摘要当成一条 user 消息放在最前面：既保证「第一条是 user」，也让模型知道这段是程序压缩的
  const messages: ChatMessage[] = [
    { role: 'user', content: summary },
    ...kept.map((e): ChatMessage => ({ role: e.role, content: e.content })),
  ];
  return {
    messages,
    dropped: dropped.length,
    summary,
    tokensBefore,
    tokensAfter: estimateMessagesTokens(messages),
  };
}
