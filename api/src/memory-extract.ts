// 3.24 主动记忆：用户一说到自己，就有一个专门的小调用在旁边把「值得长期记住的事」挑出来记下。
//
// 为什么不只靠主对话模型自己调 remember：线上统计（一个账号 11 天 76 条消息）只主动记了 3 条，
// 用户说过学校、专业、求职方向、在做的项目都没记。主模型一边要答技术问题、一边要记得调工具，
// 后者经常被挤掉。改成和主回复**并行**的独立调用：只做一件事，不拖慢回复。
//
// 与主模型分工（避免同一件事记两遍）：
//   - 用户明确说「记住 / 记下」→ 照旧由主模型调 remember（它知道用户指的是哪件事），不跑这里；
//   - 用户提到自己但没要求记 → 跑这里，同时主模型这一轮不给 remember。
import { chatMessageText, runChatTurn, type ChatMessage, type RememberCall } from './chat-llm.js';
import type { ReasoningEffort } from '@fcloud/shared';

/** 用户明确要求记住（交给主模型处理）。 */
export const EXPLICIT_REMEMBER = /记住|记下|记一下|记着|别忘|帮我记|\bremember\b|don'?t forget/i;

/** 用户在说自己的事：第一人称 + 不是一两个字的短句。宁可多跑（便宜），不可漏掉。 */
const SELF_CUE = /我|本人|咱|\b(i|i'm|im|i am|i've|my|me|we|our)\b/i;

export function shouldExtractMemory(userText: string): boolean {
  const text = userText.trim();
  if (text.length < 6 || EXPLICIT_REMEMBER.test(text)) return false;
  return SELF_CUE.test(text);
}

export function extractorSystemPrompt(): string {
  return [
    '你是记忆整理员。你只做一件事：从用户最近说的话里，挑出**以后的对话里还用得上**的关于用户本人的事实，调用 remember 记下来。',
    '不要回答用户的问题，不要输出正文；没有值得记的就什么都不调用、直接结束。',
    '',
    '# 值得记（只要用户说了，就记）',
    '- 身份背景：学校、专业、年级、职业 / 行业、公司或团队、所在城市 / 国家。',
    '- 目标与计划：求职方向、在准备的考试 / 面试、长期在做的项目（项目名、技术栈、用途）。',
    '- 长期偏好：语言、回答风格、格式、配色、常用工具 / 技术栈；他纠正过 AI 的做法。',
    '- 常用的品牌 / 店名 / 产品名。',
    '',
    '# 不记',
    '- 一次性要求（「这次用红色」）、临时情绪、问题本身（「LFU 怎么实现」不是关于用户的事实）。',
    '- AI 自己的推测；用户没说的不要补。',
    '- 「已有记忆」里已经有的同样事实。内容有变化（例如年级、目标变了）就用**同一个 topic** 记新的说法。',
    '- **绝对不记**：身份证号、手机号、银行卡号、密码 / 密钥 / 令牌、健康医疗、宗教、政治立场、性取向。',
    '',
    '# 写法',
    '- 每件事调用一次 remember；topic 2-6 个字（学业、工作、求职、项目、偏好、技术栈、城市……）。',
    '- content 一句话写事实，第三人称：「用户是 X 大学软件工程大三学生」，不要写成命令。',
  ].join('\n');
}

export interface ExtractDeps {
  llm: {
    baseUrl: string;
    apiKey: string;
    model: string;
    silenceTimeoutMs?: number;
    timeoutMs?: number;
    reasoningEffort?: ReasoningEffort | null;
  };
}

/** 最近几条用户消息（含本条），旧的在前；只取文字。 */
export function recentUserTexts(history: ChatMessage[], current: string, max = 4): string[] {
  const earlier = history
    .filter((m) => m.role === 'user')
    .map((m) => chatMessageText(m.content).trim())
    .filter((t) => t !== '');
  return [...earlier.slice(-(max - 1)), current.trim()].map((t) => t.slice(0, 1500));
}

/**
 * 跑一次提取，返回要记的条目（最多 5 条）。只负责「挑」，写库与敏感词过滤由调用方走 remember 的原路径。
 * 出错一律抛给调用方（调用方只记日志，不影响主回复）。
 */
export async function extractMemories(
  deps: ExtractDeps,
  input: { userTexts: string[]; existing: string | null; signal?: AbortSignal },
): Promise<{ calls: RememberCall[]; usage: { promptTokens: number; completionTokens: number } }> {
  const said = input.userTexts.map((t, i) => `【${i === input.userTexts.length - 1 ? '最新' : `之前 ${input.userTexts.length - 1 - i}`}】${t}`).join('\n\n');
  const outcome = await runChatTurn({
    baseUrl: deps.llm.baseUrl,
    apiKey: deps.llm.apiKey,
    model: deps.llm.model,
    maxOutputTokens: 2048,
    reasoningEffort: deps.llm.reasoningEffort ?? 'low',
    ...(deps.llm.silenceTimeoutMs ? { silenceTimeoutMs: deps.llm.silenceTimeoutMs } : {}),
    timeoutMs: Math.min(deps.llm.timeoutMs ?? 60_000, 60_000),
    tools: ['remember'],
    messages: [
      { role: 'system', content: extractorSystemPrompt() },
      { role: 'user', content: `# 已有记忆\n${input.existing?.trim() || '（还没有）'}\n\n# 用户最近说的话\n${said}` },
    ],
    onDelta: () => {},
    ...(input.signal ? { signal: input.signal } : {}),
  });
  const calls = outcome.toolCalls
    .flatMap((c) => (c.name === 'remember' ? [c.call] : []))
    .slice(0, 5);
  return { calls, usage: outcome.usage };
}

/** 回复以冒号结尾（「现在补上：」）却没有下文，而这一轮确实记了东西 → 补一句记了哪些。 */
export function rememberedFooter(reply: string, topics: string[]): string | null {
  if (topics.length === 0 || !/[：:]\s*$/.test(reply)) return null;
  return `\n\n已记下：${[...new Set(topics)].join('、')}（可在设置 → 记忆里查看）`;
}
