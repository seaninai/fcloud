// exec 的输出截断与「头尾预览 + 全量落盘 + 按需回查」（2026-12）。
//
// 问题：以前 `EXEC_OUTPUT_CAP = 200_000`，stdout 和 stderr 各自保留头尾。一次 `cat` 大文件 /
// 一次带 `--verbose` 的构建就能塞进 30 万字符 ≈ 10 万 token，单个工具结果把整轮上下文吃爆，
// 后面几轮全部被历史预算裁剪，模型反而看不见自己刚跑的命令。
//
// 做法参考 Roo Code / Gemini CLI 的同一套模式：
//   ① 只给模型**头尾各半**的小预览（默认 32_768 字符）；
//   ② 完整 stdout+stderr 落到沙箱 `/workspace/.fcloud/logs/cmd-<序号>.log`；
//   ③ 预览末尾一行提示指向 `grep_log`，模型要细节时按关键词 / 正则回查，而不是让整段日志进上下文。
//
// 截断必须按**码点**（代理对）边界切：裸 `slice` 会把 emoji / 生僻字（U+1F600、U+20BB7 之类）
// 切成半个代理对，模型侧会看到乱码方块，日志里也再也拼不回来。
//
// 这个文件只放「纯计算 + 沙箱读写」：工具定义在 index.ts 里注册，避免 index.ts 继续变胖。
import type { Sandbox } from '@fcloud/shared';
import { shellQuote, WORKSPACE } from '../sandbox/paths.js';

/**
 * 单次 exec 结果给模型看的字符上限（stdout 与 stderr **合计**）。
 *
 * 32_768 ≈ 8~12k token（中英混排），是「一眼能看完、又不至于把上下文吃掉」的量级；
 * 原来 200_000 是 5 倍以上，实测一次 verbose 构建就能把整轮上下文吃爆。
 */
export const EXEC_OUTPUT_CAP = 32_768;

/**
 * 落盘目录。`.fcloud/` 是 agent 的工程目录，本来就不进产物桶（见 storage/s3.ts 的
 * ARTIFACT_EXCLUDED_PREFIXES），`logs/` 另外还要排除出源码归档（见 SOURCE_EXCLUDES）：
 * 日志可能几十 MB，跨轮带上它只会让 src 归档变肥，而重试时重新跑命令即可再生成。
 */
export const EXEC_LOG_DIR = `${WORKSPACE}/.fcloud/logs`;

/** 日志 id 的严格形状：只允许 `cmd-<数字>`，天然拒绝任何路径穿越（`/`、`..` 都进不来）。 */
export const LOG_ID_RE = /^cmd-\d+$/;

/** grep_log 单次返回的字符上限（超出就提示模型缩小正则）。 */
export const GREP_LOG_MAX_CHARS = 16_384;
/** grep_log 能读的最大日志字节数（防止一次读进几百 MB 把 worker 内存打爆）。 */
export const GREP_LOG_MAX_BYTES = 32 * 1024 * 1024;
/** 正则最长长度：超长正则 + 灾难性回溯会把 worker 线程卡死。 */
export const GREP_LOG_MAX_PATTERN_CHARS = 200;

/** 代理对边界：高位代理（0xD800-0xDBFF）与低位代理（0xDC00-0xDFFF）必须成对出现。 */
const isHighSurrogate = (code: number): boolean => code >= 0xd800 && code <= 0xdbff;
const isLowSurrogate = (code: number): boolean => code >= 0xdc00 && code <= 0xdfff;

/** 取前 n 个 UTF-16 单元，但不切开代理对（会把末尾半个 emoji 丢掉，而不是留个孤立高位代理）。 */
export function safeHead(text: string, n: number): string {
  if (n <= 0) return '';
  if (text.length <= n) return text;
  const cut = text.slice(0, n);
  const last = cut.charCodeAt(cut.length - 1);
  return isHighSurrogate(last) ? cut.slice(0, -1) : cut;
}

/** 取后 n 个 UTF-16 单元，同样不切开代理对（起始位置落在低位代理上时往后挪一位）。 */
export function safeTail(text: string, n: number): string {
  if (n <= 0) return '';
  if (text.length <= n) return text;
  let start = text.length - n;
  if (isLowSurrogate(text.charCodeAt(start))) start += 1;
  return text.slice(start);
}

/**
 * 头尾各半保留，接缝注明省略量（沿用 FinalCheck `appendKeepEnds` 的口径，但按码点安全切）。
 *
 * 返回 `omitted` 是**真正没给出去**的字符数（不含接缝标记本身）。
 */
export function keepEndsSafe(text: string, cap: number): { text: string; omitted: number } {
  const budget = Math.max(0, Math.floor(cap));
  if (text.length <= budget) return { text, omitted: 0 };
  const headBudget = Math.floor(budget / 2);
  const tailBudget = budget - headBudget;
  const head = safeHead(text, headBudget);
  const tail = safeTail(text, tailBudget);
  const omitted = text.length - head.length - tail.length;
  return {
    text: `${head}\n…[输出过长，中间省略 ${omitted} 字符]…\n${tail}`,
    omitted,
  };
}

/** 一条流按「按比例分预算」的结果。 */
export interface StreamPreview {
  text: string;
  omitted: number;
}

/** 两条流都非空时，短的那条至少拿这么多字符（否则 1:100 的两条流会把短的那条挤成几个字）。 */
const MIN_STREAM_BUDGET = 1_024;

/**
 * 两条流合计不超过 cap 时全部保留；超过时**按各自长度按比例**分配预算，再各自头尾各半截。
 *
 * 为什么不是「各给 cap/2」：`cat` 大文件时 stdout 几十万、stderr 只有一行警告，
 * 平分会把 16k 预算浪费在一条短流上，而真正要看的内容（stdout 尾部）只剩一半。
 */
export function previewTwoStreams(
  stdout: string,
  stderr: string,
  cap: number = EXEC_OUTPUT_CAP,
): { stdout: StreamPreview; stderr: StreamPreview; totalOmitted: number } {
  const budget = Math.max(0, Math.floor(cap));
  const total = stdout.length + stderr.length;
  if (total <= budget) {
    return {
      stdout: { text: stdout, omitted: 0 },
      stderr: { text: stderr, omitted: 0 },
      totalOmitted: 0,
    };
  }

  let outBudget: number;
  let errBudget: number;
  if (total === 0) {
    outBudget = 0;
    errBudget = 0;
  } else if (stdout.length === 0) {
    // 只有 stderr：全部预算给它（stdout 空的时候不该占名额）
    outBudget = 0;
    errBudget = budget;
  } else if (stderr.length === 0) {
    outBudget = budget;
    errBudget = 0;
  } else {
    // 按长度比例分，但两条非空流都保底 MIN_STREAM_BUDGET（单边不超过一半预算）。
    const rawOut = Math.floor((budget * stdout.length) / total);
    const floor = Math.min(MIN_STREAM_BUDGET, Math.floor(budget / 2));
    outBudget = Math.max(floor, Math.min(rawOut, budget - floor));
    errBudget = budget - outBudget;
  }

  const out = keepEndsSafe(stdout, outBudget);
  const err = keepEndsSafe(stderr, errBudget);
  return {
    stdout: { text: out.text, omitted: out.omitted },
    stderr: { text: err.text, omitted: err.omitted },
    totalOmitted: out.omitted + err.omitted,
  };
}

/**
 * 落盘内容：完整输出，绝不截断。
 *
 * 两条流都有内容时加 `=== stdout ===` / `=== stderr ===` 的分节行——否则模型拿 grep_log
 * 回查时不知道命中的是正常输出还是报错。只有一条流有内容时不加分节，保持原文。
 */
export function fullLogText(stdout: string, stderr: string): string {
  if (stdout === '' && stderr === '') return '';
  if (stdout === '' || stderr === '') {
    const body = stdout === '' ? stderr : stdout;
    return body.endsWith('\n') ? body : `${body}\n`;
  }
  const out = stdout.endsWith('\n') ? stdout : `${stdout}\n`;
  return `=== stdout ===\n${out}=== stderr ===\n${stderr}${stderr.endsWith('\n') ? '' : '\n'}`;
}

/**
 * 已分配给各沙箱的最大日志序号（进程内缓存）。
 *
 * 磁盘查询是权威来源（worker 重启 / 多个任务共用同一沙箱时不会撞号）；
 * 但沙箱 exec 的 ls/sed 一旦取不到结果（被限制、或单测里被 stub），
 * 序号会永远停在 1、把上一份日志覆盖掉。两者取 max：
 * 既不覆盖已写过的，也只需要多跑一次查询。
 */
const logIndexCache = new Map<string, number>();

/**
 * 测试用：清空日志序号缓存。
 *
 * 缓存按 `sandbox.id` 分组；生产里每个沙箱 id 唯一，但单测里的 fake 沙箱共用一个 id，
 * 不重置的话用例之间会互相影响（第二个用例拿到 cmd-3 而不是 cmd-1）。
 */
export function resetExecLogIndexCacheForTests(): void {
  logIndexCache.clear();
}

/** 沙箱里下一个可用的日志序号（磁盘上最大序号与内存序号取 max，再 +1）。 */
async function nextLogIndex(sandbox: Sandbox): Promise<number> {
  const key = sandbox.id;
  const cached = logIndexCache.get(key) ?? 0;
  // sed 里用单引号包表达式，避免 shell 再次解析 $ 与反斜杠。
  // `-type f`：只算真的文件——同名目录（罕见，但被 rm/重命名搞出来过）不该占序号。
  const script = [
    `mkdir -p ${shellQuote(EXEC_LOG_DIR)}`,
    `find ${shellQuote(EXEC_LOG_DIR)} -mindepth 1 -maxdepth 1 -type f -name 'cmd-*.log' 2>/dev/null | sed -n 's/^.*cmd-\\([0-9]\\{1,9\\}\\)\\.log$/\\1/p' | sort -n | tail -1`,
  ].join(' && ');
  let last = 0;
  try {
    const res = await sandbox.exec(script, { timeoutMs: 15_000 });
    const parsed = Number(res.stdout.trim());
    if (Number.isFinite(parsed) && parsed > 0) last = parsed;
  } catch {
    // 查不到磁盘上有什么：退回内存值（至少不会覆盖本次运行写过的日志）
  }
  const next = Math.max(last, cached) + 1;
  logIndexCache.set(key, next);
  return next;
}

/**
 * 把完整输出写到 `cmd-<序号>.log`，返回日志 id。
 *
 * **任何失败都返回 null，不抛**：写日志只是「让模型事后能回查」的增强，
 * 不能因为它把一条本来跑成功的命令判成失败（沙箱磁盘满 / 只读挂载都可能发生）。
 */
export async function saveExecLog(sandbox: Sandbox, full: string): Promise<string | null> {
  try {
    const index = await nextLogIndex(sandbox);
    const logId = `cmd-${index}`;
    await sandbox.writeFile(`${EXEC_LOG_DIR}/${logId}.log`, full);
    return logId;
  } catch {
    return null;
  }
}

/**
 * 截断提示（附在预览末尾，模型读到的最后一行）。
 *
 * 必须点明三件事：截断了多少、完整日志的文件名、以及**用什么工具回查**——
 * 只说「已截断」时模型会重新跑一遍命令（往往又是几十万字符），或者干脆放弃排查。
 */
export function truncationNotice(omittedChars: number, logId: string | null): string {
  if (logId) {
    return `...（已截断 ${omittedChars} 字符；完整输出已保存至 ${logId}.log，可用 grep_log 工具按关键词/正则回查）`;
  }
  // 落盘失败时不能说「已保存」——那会让模型去 grep 一个不存在的文件。
  return `...（已截断 ${omittedChars} 字符；完整输出落盘失败，需要更多细节请把命令改得更安静，例如 --quiet、head、grep）`;
}

export interface ExecPreviewResult {
  stdout: string;
  stderr: string;
  /** 是否发生了截断（= 完整输出超过上限）。 */
  truncated: boolean;
  /** 没给模型看的字符数（stdout + stderr）。 */
  omittedChars: number;
  /** 完整输出落到的日志 id（`cmd-3`）；没截断或落盘失败时为 null。 */
  logId: string | null;
}

/**
 * exec 结果 → 给模型看的两条流（超限时落盘 + 末尾加回查提示）。
 *
 * 提示挂在**最后一条非空流**的末尾：stderr 有内容时挂在 stderr 尾（模型习惯先看 stderr 的最后一行），
 * 否则挂 stdout 尾。这样「返回末尾」就是模型真正读到的末尾。
 */
export async function formatExecOutput(
  sandbox: Sandbox,
  stdout: string,
  stderr: string,
  cap: number = EXEC_OUTPUT_CAP,
): Promise<ExecPreviewResult> {
  const preview = previewTwoStreams(stdout, stderr, cap);
  if (preview.totalOmitted === 0) {
    return { stdout: preview.stdout.text, stderr: preview.stderr.text, truncated: false, omittedChars: 0, logId: null };
  }

  const logId = await saveExecLog(sandbox, fullLogText(stdout, stderr));
  const notice = truncationNotice(preview.totalOmitted, logId);
  const out = preview.stdout.text;
  const err = preview.stderr.text;
  if (err !== '') {
    return { stdout: out, stderr: `${err}\n${notice}`, truncated: true, omittedChars: preview.totalOmitted, logId };
  }
  return { stdout: `${out}\n${notice}`, stderr: err, truncated: true, omittedChars: preview.totalOmitted, logId };
}

// ---------- grep_log 的纯逻辑（工具定义在 index.ts） ----------

export interface LogLine {
  /** 1 起的行号。 */
  line: number;
  text: string;
  /** 这一行本身命中（false = 上下文行）。 */
  match: boolean;
}

export interface SearchLogResult {
  /** 日志总行数。 */
  lineCount: number;
  /** 命中行数（可能大于返回的：max_matches / 字符上限会截断）。 */
  matchCount: number;
  lines: LogLine[];
  /** 是否因为 max_matches 或字符上限没能返回全部命中。 */
  truncated: boolean;
  /** 实际返回的字符数（上限 GREP_LOG_MAX_CHARS）。 */
  chars: number;
  /** 命中行数超过 max_matches 时置位（提示模型换更精确的关键词）。 */
  hitLimit: boolean;
  /** 实际用的匹配方式（正则非法时退回字面量）。 */
  mode: 'regex' | 'literal';
}

/**
 * 把用户给的 pattern 变成匹配函数。
 *
 * 先当正则（大小写不敏感）；正则非法就退回**字面量**包含匹配——模型常常把 `[ERROR]`
 * 这种带方括号的文本当关键词传来，直接按正则解释会变成字符类、一条都匹配不上。
 */
export function buildMatcher(pattern: string): { test: (line: string) => boolean; mode: 'regex' | 'literal' } {
  try {
    const re = new RegExp(pattern, 'i');
    return { test: (line) => re.test(line), mode: 'regex' };
  } catch {
    const needle = pattern.toLowerCase();
    return { test: (line) => line.toLowerCase().includes(needle), mode: 'literal' };
  }
}

/**
 * 在日志文本里检索，返回命中行 + 上下文行，并按字符上限截断。
 *
 * 截断口径：**按行**累加，一旦再加一行就超过 `maxChars` 就停，并把剩余的命中丢弃，
 * 同时返回 `truncated: true`（调用方据此提示「缩小正则」）。
 */
export function searchLog(
  text: string,
  pattern: string,
  opts: { contextLines?: number; maxMatches?: number; maxChars?: number } = {},
): SearchLogResult {
  const contextLines = Math.max(0, Math.min(5, Math.floor(opts.contextLines ?? 2)));
  const maxMatches = Math.max(1, Math.min(50, Math.floor(opts.maxMatches ?? 20)));
  const maxChars = Math.max(1, Math.floor(opts.maxChars ?? GREP_LOG_MAX_CHARS));
  const lines = text.split('\n');
  const matcher = buildMatcher(pattern);

  const hits: number[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (matcher.test(lines[i] ?? '')) hits.push(i);
  }

  // 命中行 + 上下文，去重合并成连续区间（相邻命中不会把上下文重复输出）。
  const wanted = new Set<number>();
  for (const hit of hits.slice(0, maxMatches)) {
    for (let i = Math.max(0, hit - contextLines); i <= Math.min(lines.length - 1, hit + contextLines); i += 1) {
      wanted.add(i);
    }
  }
  const hitSet = new Set(hits.slice(0, maxMatches));

  const out: LogLine[] = [];
  let chars = 0;
  let truncated = false;
  for (const index of [...wanted].sort((a, b) => a - b)) {
    const lineText = lines[index] ?? '';
    const row: LogLine = { line: index + 1, text: lineText, match: hitSet.has(index) };
    const cost = lineText.length + String(row.line).length + 8;
    if (chars + cost > maxChars) {
      truncated = true;
      break;
    }
    out.push(row);
    chars += cost;
  }
  // 命中数超过 max_matches 也算截断（模型得知道「还有更多」）
  if (hits.length > maxMatches) truncated = true;
  return {
    lineCount: lines.length,
    matchCount: hits.length,
    lines: out,
    truncated,
    chars,
    hitLimit: hits.length > maxMatches,
    mode: matcher.mode,
  };
}
