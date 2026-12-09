// 会话自动命名（2.8.0，仿 ChatGPT）：
//
// 前端第一次发送时先用「消息开头 24 个字」当临时标题建会话（立即可见、可点）；
// 首条消息提交成功后，api 在后台让模型读一遍这条消息，起一个 3~12 字的主题标题，
// 再把临时标题换掉。失败、超时、模型空回复都静默保留临时标题——命名永远不能挡住对话本身。
//
// 并发安全：UPDATE 带「标题仍等于临时标题」条件，用户在这几秒里手动重命名过就不覆盖。
import type { Pool, RowDataPacket, ResultSetHeader } from 'mysql2/promise';
import { runChatTurn, type ChatMessage } from './chat-llm.js';

export interface AutoTitleLlm {
  baseUrl: string;
  apiKey: string;
  model: string;
}

export interface AutoTitleDeps {
  mysql: Pool;
  llm: AutoTitleLlm;
  fake?: boolean;
  log: { warn: (obj: object, msg: string) => void };
  /** 测试注入：替代真实模型调用。 */
  complete?: (messages: ChatMessage[]) => Promise<string>;
}

/** 与前端 startTask 的临时标题规则一致：折叠空白、去首尾空白、截前 24 个 UTF-16 单元。 */
export function provisionalTitle(text: string): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, 24);
}

const SYSTEM_PROMPT = [
  '你是会话标题生成器。根据用户发给助手的第一条消息，起一个简短的会话标题，概括用户想做的事。',
  '规则：',
  '- 用用户消息的语言（中文消息用中文，英文消息用英文）。',
  '- 中文 4~12 个字；英文 2~6 个词，首字母大写（Title Case）。',
  '- 名词短语为主，例如「香水品牌官网」「季度复盘 PPT」「Python 爬虫调试」「Landing Page for Coffee Shop」。',
  '- 不要引号、书名号、句末标点、表情、前缀（如「标题：」），不要解释。',
  '- 消息只是打招呼或没有明确主题时，用「日常问候」/「Casual Greeting」这类概括。',
  '只输出标题本身。',
].join('\n');

/** 清洗模型输出：只取第一行，去前缀 / 引号 / 句末标点，长度兜底。 */
export function cleanTitle(raw: string): string {
  let t = (raw.split(/\r?\n/).map((line) => line.trim()).find((line) => line !== '') ?? '');
  t = t.replace(/^(标题|会话标题|title)\s*[:：]\s*/i, '');
  t = t.replace(/^[\s"'“”‘’「」『』《》【】*#`]+|[\s"'“”‘’「」『』《》【】*#`。．.！!？?，,；;：:、~～]+$/gu, '').trim();
  const chars = [...t];
  if (chars.length > 40) t = chars.slice(0, 40).join('');
  return t;
}

async function defaultComplete(llm: AutoTitleLlm, messages: ChatMessage[]): Promise<string> {
  const outcome = await runChatTurn({
    baseUrl: llm.baseUrl,
    apiKey: llm.apiKey,
    model: llm.model,
    messages,
    tools: [],
    // 思考模型会先推理再出正文；留足空间，但整体限时，命名不值得等太久
    maxOutputTokens: 4096,
    silenceTimeoutMs: 30_000,
    timeoutMs: 60_000,
  });
  return outcome.text;
}

interface CountRow extends RowDataPacket { n: number }
interface TitleRow extends RowDataPacket { title: string; incognito: number }

/**
 * 首条消息后给会话起名。调用方 fire-and-forget（`void maybeAutoTitle(...)`），这里吞掉所有错误。
 * 返回新标题（没改则 null），方便测试。
 */
export async function maybeAutoTitle(
  deps: AutoTitleDeps,
  input: { conversationId: string; userId: number; text: string },
): Promise<string | null> {
  try {
    // e2e 假模型：保持临时标题（e2e 用标题前缀定位侧栏条目）
    if (deps.fake && !deps.complete) return null;
    if (!deps.complete && (deps.llm.baseUrl === '' || deps.llm.apiKey === '')) return null;
    const text = input.text.trim();
    if (text === '') return null;

    // issue #82：无痕会话必须跳过自动命名。无痕的承诺是「不读不写记忆、不被搜索」，
    // 而起标题要把用户的第一条消息原文发给**外部模型**、再把概括写回库里 ——
    // 这既是一次外发（内容离开我们），也在库里留下了这条私密会话的主题。
    // 代价只是侧栏继续显示临时标题，用户随时可以自己改名。
    const [titles] = await deps.mysql.execute<TitleRow[]>(
      'SELECT title, incognito FROM conversations WHERE id = ? AND user_id = ? AND deleted_at IS NULL',
      [input.conversationId, input.userId],
    );
    const row = titles[0];
    const current = row?.title;
    if (current === undefined) return null;
    if (Number(row?.incognito ?? 0) === 1) return null;
    // 只有首条消息才命名；标题已不是临时标题（用户改过 / 老会话）就不动
    if (current !== '' && current !== provisionalTitle(text)) return null;
    const [counts] = await deps.mysql.execute<CountRow[]>(
      "SELECT COUNT(*) AS n FROM messages WHERE conversation_id = ? AND role = 'user' AND JSON_UNQUOTE(JSON_EXTRACT(content, '$.type')) = 'text'",
      [input.conversationId],
    );
    if (Number(counts[0]?.n ?? 0) > 1) return null;

    const messages: ChatMessage[] = [
      { role: 'system', content: SYSTEM_PROMPT },
      { role: 'user', content: text.slice(0, 2000) },
    ];
    const raw = deps.complete ? await deps.complete(messages) : await defaultComplete(deps.llm, messages);
    const title = cleanTitle(raw);
    if (title === '' || title === current) return null;

    const [result] = await deps.mysql.execute<ResultSetHeader>(
      'UPDATE conversations SET title = ? WHERE id = ? AND user_id = ? AND title = ? AND deleted_at IS NULL',
      [title, input.conversationId, input.userId, current],
    );
    return result.affectedRows === 1 ? title : null;
  } catch (error) {
    deps.log.warn({ conversationId: input.conversationId, err: error instanceof Error ? error.message : String(error) }, 'Auto title failed');
    return null;
  }
}
