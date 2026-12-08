// 对话回合的脚本化假模型（issue #43 / review 意见 4）。
//
// 为什么需要：Playwright e2e（#47）用「自动」类型发消息 = 不带 taskType = 走对话回合。
// e2e 栈里 api 没有真 LLM 配置，对话回合必然失败。这里给 api 也接一套假模型，
// 让 e2e 能断言「你好只回复、不建任务」「明确要网页才建任务」。
//
// 安全边界（沿用 worker 的白名单做法，见 worker/src/llm/provider.ts）：
// 只有 **NODE_ENV=test 且 LLM_PROVIDER=fake** 才启用；生产环境（或 NODE_ENV 未设置）
// 一律拒绝，否则用户任务会凭空「成功」，产物是测试内容。
import type { BuildType } from '@fcloud/shared';
import { chatMessageText, type ChatMessage } from './chat-llm.js';

export const FAKE_CHAT_MODEL = 'fake-scripted';

/** 假模型是否已启用（配置校验用：假模型不需要 LLM_BASE_URL / LLM_API_KEY）。 */
export function isFakeChatEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.LLM_PROVIDER ?? '').trim() === 'fake' && (env.NODE_ENV ?? '').trim() === 'test';
}

/**
 * 解析 LLM_PROVIDER（与 worker 同口径）：
 * - 未设置 → openai（正常路径）
 * - `fake` → 只有 NODE_ENV=test 才允许
 * - 其他值 → 抛错（拼错时不能悄悄用真实模型）
 */
export function assertProviderAllowed(env: NodeJS.ProcessEnv = process.env): void {
  const raw = (env.LLM_PROVIDER ?? '').trim();
  if (raw === '' || (raw === 'fake' && isFakeChatEnabled(env))) return;
  if (raw === 'fake') {
    throw new Error('LLM_PROVIDER=fake 只能在 NODE_ENV=test 下使用；生产环境必须调用真实模型。');
  }
  throw new Error(`未知的 LLM_PROVIDER=${raw}（可选：留空（真实模型）| fake（仅测试））`);
}

/** 假的流式回复：按关键词决定「只聊天」还是「调 build」。 */
export interface FakeChatTurn {
  text: string;
  build: { type: BuildType; brief: string } | null;
}

/** 用户要「做东西」的信号（e2e 用它来断言 build 被调用）。 */
const BUILD_INTENT = /做.*(网站|网页|落地页|页面)|网站|网页|做一个/i;

/**
 * 文档 / 表格意图（issue #57）。
 * 必须在 BUILD_INTENT 之前判断：「做一份周报 Word 文档」也含「做」，但产物是 docx。
 * 顺序：xlsx 特征更强（表格/预算/清单），先判 xlsx 再判 docx，避免
 * 「做一份带表格的预算说明」被误判成 docx。
 */
const XLSX_INTENT = /表格|预算|清单|明细|统计表|Excel|excel|\.xlsx|xlsx|算.*合计|排期表|对比表/;
const DOCX_INTENT = /文档|周报|月报|方案书|计划书|通知|公文|报告|说明书|会议纪要|Word|word|\.docx|docx/;

/**
 * 生成一次假回合的结果。
 * 确定性：同一段输入永远同样回复，e2e 每一步都可靠。
 */
export function fakeChatOutcome(messages: ChatMessage[]): FakeChatTurn {
  // 2026-12 视觉输入：带图消息的 content 是数组，假模型只按文字部分做关键词匹配。
  const lastUser = chatMessageText([...messages].reverse().find((m) => m.role === 'user')?.content ?? '');
  const briefFor = (kind: string): string =>
    `按需求生成${kind}：${lastUser.replace(/\s+/g, ' ').slice(0, 200)}`;

  if (XLSX_INTENT.test(lastUser)) {
    return { text: '好的，我来做这张表格。', build: { type: 'xlsx', brief: briefFor(' Excel 表格') } };
  }
  if (DOCX_INTENT.test(lastUser)) {
    return { text: '好的，我来写这份文档。', build: { type: 'docx', brief: briefFor(' Word 文档') } };
  }
  if (BUILD_INTENT.test(lastUser)) {
    return { text: '好的，我来做。', build: { type: 'site', brief: `按需求生成页面：${lastUser.replace(/\s+/g, ' ').slice(0, 200)}` } };
  }
  return { text: `收到：「${lastUser.replace(/\s+/g, ' ').slice(0, 60)}」。需要做网页、文档或表格的话跟我说一声。`, build: null };
}

/** 假回合的 token 用量（固定值，便于断言记账）。 */
export const FAKE_CHAT_USAGE = { promptTokens: 40, completionTokens: 12 } as const;
