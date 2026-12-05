// 工程笔记与交接摘要（issue #81）。
//
// 背景：每个任务由一次性 agent 在沙箱里完成，任务结束后工作上下文（工具调用、失败尝试、
// 验收问题）就没了。下一个「再改一下」的 agent 只拿到会话文字、任务总结和恢复的源码，
// 不知道**为什么**这么设计、哪些方案试过失败、验收出过什么问题。
//
// 这一层的做法（对应 Anthropic 长时 agent 的「上下文压缩 + 持久记忆文件」）：
//   1. 工程笔记 /workspace/.fcloud/NOTES.md —— 随源码归档进 src/<会话ID>.tar.gz，
//      **不进 dist、不对外发布**；四节固定结构，覆盖更新、总长 ≤ 1500 字。
//   2. 上一轮交接摘要（handoff）—— agent 在任务中触发上下文压缩时，把最后一份 9 段摘要留下，
//      同一会话的下一个任务带**最近一个**任务的 handoff。
//
// 这里只放纯函数（拼上下文、清洗、截断、判长度），沙箱读写由调用方负责，
// 这样单测不需要 Docker / MySQL。

/** 工程笔记在沙箱里的路径（相对 /workspace）。 */
export const NOTES_REL_PATH = '.fcloud/NOTES.md';
export const NOTES_ABS_PATH = `/workspace/${NOTES_REL_PATH}`;
/** 笔记所在目录：dist 上传前要把它排除掉（issue #81 第 4 条）。 */
export const NOTES_DIR = '.fcloud';

/** 笔记总长上限（字符）。超了要模型自己压缩，不能靠程序截断丢掉关键信息。 */
export const NOTES_MAX_CHARS = 1500;
/** 交接摘要上限（issue #81：≤ 4000 字）。 */
export const HANDOFF_MAX_CHARS = 4000;

/**
 * 笔记的四节标题（固定，便于人和模型都按同一结构写）。
 * 用「## 」开头，和 compact 的交接摘要格式一致。
 */
export const NOTES_SECTIONS = [
  '做了什么',
  '关键设计决定及原因',
  '试过但放弃的方案',
  '已知问题与下一步',
] as const;

/** 写进系统提示词的笔记要求（所有任务类型共用，追加到各自提示词末尾）。 */
export function notesInstructions(): string {
  return [
    '# 工程笔记（必须做）',
    `- 收尾前更新 \`${NOTES_ABS_PATH}\`：这是给「下一轮接着改这个工程的人」看的记忆，不是给用户看的说明书。`,
    '- 固定四节，标题原样用 `## 做了什么` / `## 关键设计决定及原因` / `## 试过但放弃的方案` / `## 已知问题与下一步`。',
    `- 全文 ≤ ${NOTES_MAX_CHARS} 字。**覆盖更新**：整份重写，不要往下追加历史；旧的、已经不再重要的内容直接删掉。`,
    '- 只写「读过整个过程才知道的事」：为什么这么设计、哪个方案试过但不通、验收还差什么。不要抄文件清单，不要写「已完成」这种空话。',
    '- 本轮如果收到过验收问题清单，把还没解决的那些写进「已知问题与下一步」。',
    '- **绝对不要**把密钥、令牌、密码、内网地址写进笔记——它会随源码归档长期保留。',
    `- 这个文件在 \`.fcloud/\` 下，不会作为产物发布，但会跟着源码进下一轮；下一轮开始时会把它读给你。`,
  ].join('\n');
}

/** 拼到「本轮任务」之前的那段上下文：上一轮的工程笔记。 */
export function renderNotesContext(notes: string): string {
  const body = notes.trim();
  if (body === '') return '';
  return [
    '【上一轮的工程笔记】',
    '下面是上一轮任务结束时留下的笔记（来自 .fcloud/NOTES.md）。',
    '**先读完它再动手**：里面写着为什么这么设计、哪些方案试过不行、还差什么。',
    '',
    body,
    '',
    '本轮结束时按同样的四节结构覆盖更新它。',
  ].join('\n');
}

/** 拼到「本轮任务」之前的那段上下文：上一轮的交接摘要。 */
export function renderHandoffContext(handoff: string, opts: { fromSameTask?: boolean } = {}): string {
  const body = handoff.trim();
  if (body === '') return '';
  const where = opts.fromSameTask ? '本次任务上一段过程' : '上一轮任务';
  return [
    `【${where}的交接摘要】`,
    `这是${where}在上下文被压缩时写下的交接摘要，用来替代更早的过程记录。它只是摘要，不是结论——`,
    '以磁盘上的实际文件为准，需要细节就重新读文件。',
    '',
    body,
  ].join('\n');
}

/**
 * 把笔记压缩到上限内（确定性截断，只在模型没照要求压缩时兜底）。
 *
 * 优先保留每一节的**开头**（结论通常在前），把超出的部分按比例从各节中部截掉，
 * 并在末尾注明省略了多少字。这样四节标题都还在，下一轮至少知道有哪些节。
 */
export function clampNotes(notes: string, max = NOTES_MAX_CHARS): string {
  const text = String(notes ?? '').trim();
  if (text.length <= max) return text;

  // 按 `## 标题` 切块；第一块可能是标题前的开场白
  const parts: string[] = [];
  const lines = text.split('\n');
  let buf: string[] = [];
  for (const line of lines) {
    if (/^##\s+/.test(line) && buf.length > 0) {
      parts.push(buf.join('\n'));
      buf = [line];
    } else {
      buf.push(line);
    }
  }
  if (buf.length > 0) parts.push(buf.join('\n'));

  const budget = max - 40; // 给省略说明留位置
  const per = Math.max(80, Math.floor(budget / Math.max(1, parts.length)));
  const kept = parts.map((part) => (part.length <= per ? part : `${part.slice(0, per - 1).trimEnd()}…`));
  let out = kept.join('\n\n');
  if (out.length > max) out = out.slice(0, max);
  const dropped = text.length - out.length;
  return `${out}\n\n…（笔记超出 ${max} 字上限，已省略约 ${dropped} 字；下一轮请压缩后重写）`;
}

/** 判断一段笔记是否「有内容」（只有标题 / 空白算没有）。 */
export function hasNotesContent(notes: string | null | undefined): boolean {
  const text = String(notes ?? '').trim();
  if (text === '') return false;
  // 去掉所有 `## xxx` 标题与空白后还有实质内容才算
  return text.replace(/^##\s+.*$/gm, '').trim() !== '';
}

/** 交接摘要的截断（≤ 4000 字）：保留开头与结尾，中间标注省略。 */
export function clampHandoff(text: string, max = HANDOFF_MAX_CHARS): string {
  const s = String(text ?? '').trim();
  if (s.length <= max) return s;
  const head = Math.floor(max * 0.6);
  const tail = max - head - 40;
  return `${s.slice(0, head)}\n…（中间省略 ${s.length - head - tail} 字）…\n${s.slice(-tail)}`;
}

/**
 * 把验收问题清单并进笔记的「已知问题与下一步」一节（issue #81 第 3 条）。
 *
 * 为什么由程序写而不是让模型自己记：验收不过的那一轮，模型收到的是 `buildFixPrompt`
 * 拼的修复要求，它未必会顺手更新笔记；而「验收出过什么问题」恰恰是下一轮最需要知道的。
 * 所以这里确定性合并：已有该节就把清单插在标题下面，没有就补一节，最后统一截断。
 */
export function mergeFixIssues(
  notes: string,
  checks: Array<{ name: string; ok: boolean; detail?: string }>,
  opts: { round?: number } = {},
): string {
  const problems = checks
    .filter((c) => !c.ok)
    .map((c) => `- ${(c.detail ?? c.name).replace(/\s+/g, ' ').trim()}`);
  if (problems.length === 0) return clampNotes(notes);

  const round = opts.round !== undefined ? `（第 ${opts.round} 轮验收）` : '';
  const block = [`- 自动验收未通过${round}：`, ...problems.map((p) => `  ${p}`)].join('\n');

  const heading = `## ${NOTES_SECTIONS[NOTES_SECTIONS.length - 1]}`; // 「已知问题与下一步」
  const text = clampNotes(notes);
  const at = text.indexOf(heading);
  if (at < 0) {
    // 笔记还没有这一节：补一节放在最后，保留其余内容
    return clampNotes(`${text.trim()}\n\n${heading}\n${block}`.trim());
  }
  const headEnd = at + heading.length;
  const body = text.slice(headEnd);
  // 已有内容：清单插在标题下方，原来的正文跟在后面（覆盖更新的语义仍然由模型负责）
  return clampNotes(`${text.slice(0, headEnd)}\n${block}${body}`);
}

/** 笔记内容里是否已经有本轮验收问题的记录（避免修复轮重复追加同一份清单）。 */
export function alreadyHasFixIssues(notes: string, round: number): boolean {
  return notes.includes(`自动验收未通过（第 ${round} 轮验收）`);
}

/** 读笔记时的字节上限（200KB，远超 1500 字，留足容错）。 */
export const NOTES_READ_MAX_BYTES = 200_000;

/**
 * 从沙箱里读上一轮的工程笔记（issue #81）。
 *
 * 直接用 Sandbox.readFile，**不走 shell**：路径是模块常量，把它拼进命令只会给注入留口子，
 * 而这里根本不需要 shell 的能力。
 *
 * 两种情况都不能把任务搞挂：
 *   - 文件不存在 / 是目录 → readFile 抛错 → 返回空串（第一轮本来就没有笔记）
 *   - 超出 200KB → 只取前 200KB（防止上一轮写出病态大文件把上下文撑爆）
 *
 * 笔记是加分项，任何读取异常都不该让整条任务失败。
 */
export async function readNotesFromSandbox(sandbox: {
  readFile(path: string): Promise<Uint8Array>;
}): Promise<string> {
  try {
    const bytes = await sandbox.readFile(NOTES_ABS_PATH);
    const capped = bytes.byteLength > NOTES_READ_MAX_BYTES ? bytes.slice(0, NOTES_READ_MAX_BYTES) : bytes;
    return new TextDecoder().decode(capped);
  } catch {
    return '';
  }
}

/**
 * 把验收问题写回沙箱里的笔记（issue #81 第 3 条）。
 * 写失败只返回 false，不影响任务本身（笔记不是交付物）。
 */
export async function writeNotesToSandbox(
  sandbox: {
    writeFile(path: string, data: string | Uint8Array): Promise<void>;
  },
  notes: string,
): Promise<boolean> {
  try {
    await sandbox.writeFile(NOTES_ABS_PATH, clampNotes(notes));
    return true;
  } catch {
    return false;
  }
}

/** 有内容的笔记才值得注入（`hasNotesContent` 的便捷组合）。 */
export const notesForContext = (notes: string | null | undefined): string =>
  hasNotesContent(notes) ? String(notes) : '';

/**
 * 从一份压缩结果里取出「9 段摘要」正文，用于存 handoff。
 * 压缩产物是 renderBoundary 拼的边界消息（带 [历史摘要] 与【用户原话】），
 * 存 handoff 时只留【交接摘要】之后的部分——用户原话下一轮会从 messages 表重新取。
 */
export function extractHandoff(boundaryText: string): string {
  const text = String(boundaryText ?? '');
  const marker = '【交接摘要】';
  const at = text.indexOf(marker);
  const body = at >= 0 ? text.slice(at + marker.length) : text;
  return clampHandoff(
    body
      .replace(/^\s*接着「当前工作 \/ 下一步」把任务做完，不要向用户重复确认已经确认过的事。\s*$/m, '')
      .trim(),
  );
}
