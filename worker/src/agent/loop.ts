// agent 主循环。移植自 FinalCheck desktop/src/main/agent-service.mjs 的 runAgentTurn(:1739)：
//   for 轮次 → 取消/预算检查 → 上下文压缩 → 请求模型 → 有 tool_calls 就执行并回填 → 没有就收尾。
// 去掉桌面端的 Electron / 会话落库 / 看门狗 / 子代理，换成 worker 需要的：
//   - 每轮检查取消回调（issue #4 第 2 条）
//   - 每步发 step / tool 进度事件（进度事件形状 = docs/CONTRACTS.md §5）
//   - 最终产物目录扫描（默认 /workspace/dist）
import type { ProgressEvent, Sandbox, SandboxProfile, TaskType } from '@fcloud/shared';
import { findTool, TOOL_SCHEMAS, type AgentTool, type ToolContext } from '../tools/index.js';
import { LLMEmptyResponseError, type ChatMessage, type LLMClient, type TokenUsage, type ToolCall, type UserContentPart } from '../llm/types.js';
import { compactThreshold, compactZone, estimateMessagesTokens, microcompact } from './compact.js';
import { clampHandoff, extractHandoff, renderHandoffContext, renderNotesContext } from './notes.js';
import { NO_PAUSE, type PauseClock } from '../queue/pause-clock.js';
import { HeavyAbortedError, HeavyBusyError } from '../queue/heavy-token.js';
import { SandboxLostError } from '../sandbox/errors.js';
import { BUDGET_STOP_TEXT, FINAL_TURN_INSTRUCTION, systemPromptForTask } from './prompts.js';

/**
 * 停止原因。
 * 注意没有 'error'（审查意见 #6）：LLM / 沙箱的基础设施异常不在这里吞掉，直接向调用方抛出，
 * 由生命周期层（worker/src/queue/lifecycle.ts）负责重试与写 failed。
 *
 * 'canceled' 与 'aborted' 必须分开：
 *   - canceled = 用户主动取消（Redis cancel:<taskId>），任务写成终态 canceled
 *   - aborted  = worker 自己中止（RabbitMQ 断线 / 优雅退出，AbortSignal），
 *                任务**不能**写终态：不写库、不 requeue、不 publishRetry、不 ack，
 *                留给 broker 重投后由 redelivered 的 worker 接管重做。
 *   - watchdog = 单任务看门狗（运行超过 watchdogLimitMs），既不是用户取消也不是 worker 退出：
 *                任务按**可重试错误**走重试 / 写 failed，绝不能写成「已取消」。
 * 把前两者混成 canceled 会让一次 broker 抖动把所有进行中任务永久标成「任务已取消」。
 */
export type StopReason = 'final' | 'max-turns' | 'token-budget' | 'duration-budget' | 'canceled' | 'aborted' | 'watchdog' | 'empty-response';

export interface RunAgentOptions {
  taskId: string;
  taskType: TaskType;
  /** 用户的原始需求（本轮）。 */
  prompt: string;
  /** 之前轮次的历史消息（继续修改时用；不含本轮 prompt）。 */
  history?: ChatMessage[];
  /**
   * 上一轮的工程笔记（issue #81，/workspace/.fcloud/NOTES.md 的内容）。
   * 有内容时注入到本轮 prompt 之前，并要求模型先读完再动手。
   */
  notes?: string;
  /**
   * 上一轮任务的交接摘要（issue #81，同一会话最近一个任务的 compact 摘要）。
   * 与 notes 一起注入：notes 讲「为什么/试过什么」，handoff 讲「做到哪了」。
   */
  handoff?: string;
  sandbox: Sandbox;
  llm: LLMClient;
  tools?: AgentTool[];
  /**
   * 记一次重活（issue #115）。目前给 exec 工具补记 exec_heavy；不传就不记。
   * 由 lifecycle 传入（它持有 taskId 与 db）。**实现方保证不抛**。
   */
  recordOp?: ToolContext['recordOp'];
  /**
   * 带采样的重活记录（issue #114）：render_video 用它把 CPU / 内存 / 耗时写进 task_ops。
   * 由 lifecycle 绑定 taskId 与当前沙箱；不传就只执行、不记录。
   */
  withOp?: ToolContext['withOp'];
  /** worker 日志（issue #114：渲染的耗时 / CPU 进日志）。不传就静默。 */
  log?: ToolContext['log'];
  /** web_search 后端策略（WEB_SEARCH_360 等，由 lifecycle 从配置透传）。 */
  webSearch?: ToolContext['webSearch'];
  systemPrompt?: string;
  /** 最大轮数，默认 60。 */
  maxTurns?: number;
  /**
   * 单任务累计「成本」上限（cost 不是裸 token 数）。
   * cost = 未命中缓存的 prompt + completion + cached × CACHED_COST_RATIO，
   * 因为命中前缀缓存的 prompt token 便宜得多（见 CONTRACTS 的每日预算口径）。
   */
  maxTokens?: number;
  /**
   * Office 任务的轮数软上限（issue #135）。不传时 docx / slides 默认 `OFFICE_SOFT_TURN_LIMIT`，
   * xlsx 默认 `XLSX_SOFT_TURN_LIMIT`，其它类型为 0（不生效）。到上限时不掐断，只追加一条「现在收尾」的指令。
   */
  softTurnLimit?: number;
  /** 单任务总时长上限（毫秒），0 = 不限；超时以 duration-budget 收尾。 */
  maxDurationMs?: number;
  /**
   * 3.12.0：判断产物目录里有没有「该交付的东西」（docx 要 .docx、site 要 index.html…）。
   * 由 lifecycle 按任务类型传入；不传时下面三项时间相关的保护（先出第一版提醒、到点收尾提醒、
   * 抢救阶段）都不生效，行为与 3.11 一致。
   */
  hasDeliverable?: (files: string[]) => boolean;
  /**
   * 3.12.0 抢救阶段（毫秒，0 = 关闭）：到了时长 / 轮数上限、产物目录里却还没有可交付的文件时，
   * 再给这么长时间（最多 RESCUE_MAX_TURNS 轮、带工具），只做一件事：把已有内容生成成文件交付。
   */
  rescueMs?: number;
  /**
   * 3.12.0：进行中的单次模型请求最多可以超出时长上限多久（毫秒），超过就中止这次请求、按超时收尾。
   * 以前没有这层保护：最后一轮开始时还没到 15 分钟，模型思考了 4 分钟，整体拖到 16 分钟。
   */
  callGraceMs?: number;
  /**
   * 3.12.0 检查点：工作区有改动且距上次检查点超过 checkpointEveryMs 时，在两轮之间调用一次
   * （lifecycle 用它把工作区源码归档到 src 桶）。worker 崩溃 / Pod 被删后由 broker 重投接管时，
   * 恢复出来的就是最近一次检查点，而不是任务开始前的样子。实现方保证不抛（抛了也只记日志）。
   */
  onCheckpoint?: () => Promise<void>;
  /** 检查点最小间隔（毫秒），默认 CHECKPOINT_EVERY_MS。 */
  checkpointEveryMs?: number;
  /** 时钟（单测注入），默认 Date.now。 */
  now?: () => number;
  /**
   * 2026-12：暂停时钟（等重活令牌期间暂停计时）。
   *
   * 不传 = 行为与接入前完全一致（deadlineAt = startedAt + maxDurationMs 纯墙钟）。
   * 传了之后 deadlineAt / 时间提醒 / 看门狗全部按「有效已用 = 墙钟 - 累计暂停」算。
   */
  clock?: PauseClock;
  /** 上下文窗口（估算压缩阈值用），默认 200000。 */
  contextWindow?: number;
  /** 模型单次输出上限（决定压缩阈值里的输出预留），默认 8192。 */
  maxOutputTokens?: number;
  /** 产物目录，默认 /workspace/dist。 */
  artifactDir?: string;
  onEvent?: (event: ProgressEvent) => void;
  /** 每轮检查一次：true = 用户已取消。 */
  isCanceled?: () => boolean | Promise<boolean>;
  /**
   * 用户取消的即时信号（与 signal 区分）：lifecycle 每秒查一次 Redis cancel 键，
   * 命中后 abort 它并销毁沙箱。它只用来打断正在进行的 LLM / 工具，最终 stopReason 仍是 canceled。
   */
  cancelSignal?: AbortSignal;
  /**
   * 单任务看门狗的即时信号（与 cancelSignal / signal 都不同）：
   * 看门狗触发时 abort 它。收到后 stopReason 是 'watchdog'，生命周期按可重试错误处理；
   * 绝不能复用 cancelSignal —— 那会把「运行时间过长」写成「任务已取消」。
   */
  watchdogSignal?: AbortSignal;
  signal?: AbortSignal;
}

export interface RunAgentResult {
  summary: string;
  stopReason: StopReason;
  turns: number;
  usage: TokenUsage;
  /** 产物目录里实际存在的文件（相对 artifactDir）。 */
  files: string[];
  artifactDir: string;
  /**
   * 任务中最后一次上下文压缩写下的交接摘要（issue #81）。
   * 没有触发过压缩时为 undefined；由 lifecycle 存进 tasks.handoff，供同会话下一个任务使用。
   */
  handoff?: string;
  /** 保留字段（当前总为空）：基础设施异常按审查意见 #6 直接抛出，不在这里吞。 */
  error?: string;
  /** 3.12.0：是否进过抢救阶段（到点时还没有可交付的产物）。 */
  rescued?: boolean;
}

const DEFAULT_MAX_TURNS = 60;

/**
 * 文件型任务（docx / xlsx / slides）的**轮数软上限**（issue #135 / 2026-12 slides）。
 *
 * 线上实测：一份 2 页 Word 文档跑了 23–35 轮，其中大半是「把 3 页压成正好 2 页」的版式微调，
 * 每一轮都把越来越长的历史重发给模型 —— tokens_in 就是这么涨起来的（78.5 万那次）。
 * slides 同理：页数在 ±1 内就该收尾，不要为了凑数反复调。
 *
 * 与硬上限 `maxTurns` 的区别：到软上限时不直接掐断，而是**给模型最后一条指令**
 * 「现在就收尾」，让它用手里的产物交差（文档通常早就生成好了，只是还在打磨）。
 * 这样既省 token，又不会把已经做好的产物浪费掉。
 */
export const OFFICE_SOFT_TURN_LIMIT = 12;

/**
 * xlsx 的软上限单独收紧到 8（2026-12 降 token）。
 *
 * xlsx 改成「JSON spec + /opt/xlsx/build.mjs」后，正常路径是 3–4 轮：
 * 写 spec → 跑 helper → 更新笔记/收尾。线上 13–14 轮的旧路径主要是
 * 现场 npm i、手写脚本和自己转 PDF；8 轮足够兜住 spec 改错一两次，
 * 再多就是在重复打磨，继续跑只会成倍放大历史重发的 token。
 */
export const XLSX_SOFT_TURN_LIMIT = 8;

/**
 * 按任务类型取默认软上限（显式传 softTurnLimit 时以调用方为准）。
 * 单独抽成函数是为了让单测直接验证生产逻辑，而不是在测试里重写一遍 if。
 */
export function softTurnLimitFor(taskType: TaskType): number {
  if (taskType === 'xlsx') return XLSX_SOFT_TURN_LIMIT;
  if (taskType === 'docx' || taskType === 'slides') return OFFICE_SOFT_TURN_LIMIT;
  return 0;
}

/** 到软上限时追加的指令（和 FINAL_TURN_INSTRUCTION 不同：这条还允许最后修一次）。 */
export const SOFT_LIMIT_INSTRUCTION =
  '已经到本次任务的建议轮数上限。如果你已经生成过产物，**现在就收尾**：' +
  '不要再做版式微调 / 不要反复数页数，直接输出最终结论（纯文字，不再调用工具）。' +
  '如果产物还不存在，只用 1 轮把文件生成出来，然后立即收尾。';
const DEFAULT_MAX_TOKENS = 1_000_000;

/**
 * 3.12.0 时间感知（2026-12-15 线上事故：一份长计算书 docx 跑满 15 分钟，dist 里 0 个文件）。
 *
 * 事故任务的 9 轮里，第 5–9 轮每轮都先**思考 129–233 秒**，然后只发一个很小的探查命令
 * （查字体、查 docx 的 API）；思考内容不会带到下一轮，于是下一轮又从头构思整本文档。
 * 思考合计 916 秒，占 967 秒墙钟的 95%，生成脚本一次都没写出来。
 *
 * 所以按「已用时长」给模型两次提醒（只在传了 hasDeliverable、且设了时长上限时生效）：
 *   - 用掉 FIRST_DRAFT_AT（40%）还没有产物 → 要求下一轮就生成第一版（内容不全也行）；
 *   - 用掉 WRAP_UP_AT（75%）→ 有产物就收尾；没有就必须马上生成。
 */
export const FIRST_DRAFT_AT = 0.4;
export const WRAP_UP_AT = 0.75;
/** 抢救阶段最多几轮。 */
export const RESCUE_MAX_TURNS = 4;
/** 单次模型请求超出时长上限的宽限（见 RunAgentOptions.callGraceMs）。 */
export const CALL_GRACE_MS = 2 * 60_000;
/** 检查点最小间隔。 */
export const CHECKPOINT_EVERY_MS = 3 * 60_000;

const minutes = (ms: number): number => Math.max(1, Math.round(ms / 60_000));

/**
 * 2026-12：按「有效已用」判断到点（墙钟 - 暂停）。
 *
 * 暂停只发生在等重活令牌时（见 queue/pause-clock.ts）。不传时钟时 pausedMs() 恒为 0，
 * 与以前的 `now() >= deadlineAt` 一字不差。
 */
export function isPastDeadline(input: {
  nowMs: number;
  /** 本任务的起点（挂在时间轴上，不是「有效已用」）。 */
  startedAt: number;
  /** 时长上限；0 / 非有限 = 不限。 */
  maxDurationMs: number;
  /** 累计暂停毫秒数（不传 = 0）。 */
  pausedMs?: number;
}): boolean {
  const { nowMs, startedAt, maxDurationMs } = input;
  if (!Number.isFinite(maxDurationMs) || maxDurationMs <= 0) return false;
  const effective = Math.max(0, nowMs - startedAt - (input.pausedMs ?? 0));
  return effective >= maxDurationMs;
}

/**
 * 2026-12：delegate 到 isPastDeadline 的便捷版（runAgent 主循环里每轮用）。
 * 把「起点 + 上限 + 累计暂停」收在一处，避免多个判断点口径不一致。
 */
function pastDeadline(opts: {
  nowMs: number;
  startedAt: number;
  maxDurationMs: number;
  pausedMs: number;
  /** 抢救阶段把上限放宽过一次：放宽后的上限（不传 = 用 maxDurationMs）。 */
  overrideMs?: number;
}): boolean {
  return isPastDeadline({
    nowMs: opts.nowMs,
    startedAt: opts.startedAt,
    maxDurationMs: opts.overrideMs ?? opts.maxDurationMs,
    pausedMs: opts.pausedMs,
  });
}

/** 用掉 40% 时长还没有产物时追加的指令。 */
export function firstDraftInstruction(elapsedMs: number, totalMs: number): string {
  return (
    `[系统] 本任务已用约 ${minutes(elapsedMs)} 分钟（上限约 ${minutes(totalMs)} 分钟），产物目录里还没有可交付的文件。` +
    '**下一轮就把生成脚本写出来并生成第一版文件**：章节结构写全，没写完的部分先标「待补充」，' +
    '之后每轮补一两节再重新生成。不要再做探查、不要在一轮里构思全部内容——这一轮的思考不会保留到下一轮。'
  );
}

/**
 * 3.24.1：用掉一半时长、**已经有产物**时追加的指令。
 *
 * 线上一个 Word 模板任务跑满时限、最后只交了方案：中途一直在手写表格 XML，dist 里早就有文件了，
 * 但没人告诉它「已经有能打开的版本，接下来该在它上面迭代，而不是重写一遍」。
 * 与 firstDraftInstruction 的区别：那条是「还没有产物」，这条是「有产物了，接着在它上面改」。
 */
export function halfTimeInstruction(elapsedMs: number, totalMs: number): string {
  return (
    `[系统] 本任务已用约 ${minutes(elapsedMs)} 分钟（上限约 ${minutes(totalMs)} 分钟），产物目录里已经有可交付的文件了。` +
    '**接下来在已有文件上迭代改进，不要从头重写成另一套方案**：后续每轮都基于它改。' +
    '如果上一轮你用的是手写 XML 的脚本（自己拼 OOXML / 算 dxa 列宽），**现在就弃用它**，' +
    '改用照模板做时提供的工具操作（template.mjs edit 的 setText / insertAfter / table / image / setCell）重做。'
  );
}

/** 用掉 75% 时长、产物还不存在时追加的指令。 */
/**
 * 3.16：模型把整次输出额度都花在思考上、一个字和一个工具调用都没产出（finish_reason=length）。
 * 以前这会抛错让整条任务重跑（新沙箱 + 丢光上下文，很可能再想 6 分钟再撞一次）。
 * 现在就地追加这句，要求它停止整体规划、马上分步动手。每个任务最多给 EMPTY_OUTPUT_MAX_NUDGES 次。
 */
export const EMPTY_OUTPUT_INSTRUCTION =
  '[系统] 你上一次回复把输出额度全部用在了思考上，没有产生任何正文或工具调用。' +
  '不要再做整体规划：现在立刻调用工具开始写文件。大文件分几次写（先写能运行的骨架，再逐段补充），每次只想下一步。';
export const EMPTY_OUTPUT_MAX_NUDGES = 2;

export const TIME_UP_NO_ARTIFACT_INSTRUCTION =
  '[系统] 时间快到了，产物目录里还没有可交付的文件。**这一轮必须把文件生成出来**：' +
  '用已经写好的脚本 / 数据直接生成，没完成的章节标「待补充」；生成后用一句话收尾。' +
  '同时在 `.fcloud/NOTES.md` 的「已知问题与下一步」里写清还缺哪些部分，用户回复「继续」时会接着做。';

/** 抢救阶段的指令（已经到点、产物还不存在）。 */
export const RESCUE_INSTRUCTION =
  '[系统] 已到本任务的执行上限，但产物目录里还没有可交付的文件。现在额外给你几分钟、最多 ' +
  `${RESCUE_MAX_TURNS} 轮，**只做一件事**：把已有的内容生成成文件放进产物目录（不完整也可以，未完成的部分标「待补充」）。` +
  '不要再扩写、不要做任何检查或美化；生成成功后在 `.fcloud/NOTES.md` 写清还缺什么，然后用一句话收尾。';
/** 命中前缀缓存的 prompt token 按 0.1 计（比未命中的便宜一个数量级）。 */
export const CACHED_COST_RATIO = 0.1;

/**
 * 「成本」口径：未命中缓存的 prompt + completion + cached × CACHED_COST_RATIO。
 * 裸 prompt+completion 会把 45 轮重发历史算成 100 万 token 而提前撞线，
 * 实际上 93% 命中缓存（实测 cached 945,792 / prompt 1,017,835）。
 */
export function usageCost(usage: TokenUsage): number {
  const cached = Math.min(usage.cachedTokens ?? 0, usage.promptTokens);
  const uncached = Math.max(0, usage.promptTokens - cached);
  return uncached + usage.completionTokens + Math.round(cached * CACHED_COST_RATIO);
}

/** 进度事件发射器：seq 从 1 递增（CONTRACTS §5）。data 必须与 kind 配对。 */
export type EmitFn = <K extends ProgressEvent['kind']>(
  kind: K,
  data: Extract<ProgressEvent, { kind: K }>['data'],
) => void;

function createEmitter(taskId: string, onEvent?: (e: ProgressEvent) => void): EmitFn {
  let seq = 0;
  const emit: EmitFn = (kind, data) => {
    if (!onEvent) return;
    seq += 1;
    onEvent({ v: 1, taskId, seq, ts: new Date().toISOString(), kind, data } as ProgressEvent);
  };
  return emit;
}

/** 参数不是合法 JSON 时不要执行工具——把原因回给模型（FinalCheck 的 ARGS_INVALID_JSON 闸）。 */
function parseToolArgs(raw: string): { ok: true; value: Record<string, unknown> } | { ok: false; error: string } {
  try {
    const parsed = JSON.parse(raw || '{}');
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, error: '参数必须是 JSON 对象' };
    }
    return { ok: true, value: parsed as Record<string, unknown> };
  } catch (e) {
    return { ok: false, error: `参数不是合法 JSON：${(e as Error).message}` };
  }
}

/** 列产物目录（相对路径 + 字节数），失败时返回空列表而不是抛错。 */
export async function listArtifactFiles(sandbox: Sandbox, dir: string): Promise<string[]> {
  const res = await sandbox.exec(
    `cd ${dir} 2>/dev/null || exit 0; find . -type f | sed 's|^\\./||' | sort`,
    { timeoutMs: 30_000 },
  );
  if (res.exitCode !== 0) return [];
  return res.stdout
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '');
}

/** 不改动工作区的工具：只跑过这些的一轮不触发检查点。 */
const READ_ONLY_TOOLS = new Set(['read_file', 'list_dir', 'grep', 'web_search', 'web_fetch', 'view_image', 'review_diff']);

/** 被时限打断时写进交接摘要的那段（3.12.0）：「继续」时下一个任务从这里接上。 */
export function interruptNote(opts: {
  stopReason: StopReason;
  workspaceFiles: string;
  recentActions: string[];
  lastThought: string;
  hasDeliverable: boolean | null;
}): string {
  const why = opts.stopReason === 'duration-budget' ? '已到总时长上限'
    : opts.stopReason === 'max-turns' ? '已到轮数上限' : '已到 token 预算上限';
  const lines = [
    '## 上一次执行被时限打断（未完成）',
    `- 停止原因：${why}；产物目录里${opts.hasDeliverable === true ? '已有可交付文件（可能不完整）' : opts.hasDeliverable === false ? '还没有可交付文件' : '的情况未知'}。`,
    '- 接着做时：先看下面这些已有文件，在它们的基础上继续，**不要从头重写**；先尽快生成一版产物，再补未完成的部分。',
  ];
  if (opts.workspaceFiles.trim()) lines.push('', '### 当时工作区的文件（字节数 路径）', opts.workspaceFiles.trim());
  if (opts.recentActions.length) lines.push('', '### 最后几步操作', ...opts.recentActions.map((a) => `- ${a}`));
  const thought = opts.lastThought.trim();
  if (thought) {
    const clipped = thought.length > 1500 ? `…${thought.slice(-1500)}` : thought;
    lines.push('', '### 最后一轮的思路（节选）', clipped);
  }
  return lines.join('\n');
}

/** 思考正文最多带多少字给前端（Redis 进度日志里每条都存着，不能太长）。 */
const THOUGHT_MAX = 4000;
const THOUGHT_LIVE_EVERY_MS = 4000;
const THOUGHT_LIVE_CHARS = 240;

/** 工具的关键参数：前端显示成「Write index.html」「Terminal npm run build」。 */
export function toolTarget(args: unknown): { target?: string } {
  const a = (args ?? {}) as Record<string, unknown>;
  const pick = [a.path, a.file, a.command, a.cmd, a.url, a.query].find((v) => typeof v === 'string' && v.trim() !== '');
  return typeof pick === 'string' ? { target: pick.replace(/\s+/g, ' ').trim().slice(0, 300) } : {};
}

/** 执行一次工具调用，返回回填给模型的消息内容。 */
async function runToolCall(
  call: ToolCall,
  opts: {
    sandbox: Sandbox;
    tools: AgentTool[];
    emit: EmitFn;
    signal?: AbortSignal;
    /** issue #115：给 exec 工具补记 exec_heavy 用。 */
    recordOp?: ToolContext['recordOp'];
    /** issue #114：给 render_video 记 render_video 这段（含前后采样）。 */
    withOp?: ToolContext['withOp'];
    /** issue #114：worker 日志（渲染耗时 / CPU）。 */
    log?: ToolContext['log'];
    /** web_search 后端策略（WEB_SEARCH_360 等）。 */
    webSearch?: ToolContext['webSearch'];
    /** 当前任务类型：exec 用它拦截 xlsx 的重复自检（转 PDF）。 */
    taskType?: TaskType;
  },
): Promise<{ content: string; ok: boolean; images?: Array<{ label: string; url: string }> }> {
  const name = call.function.name;
  const tool = opts.tools.find((t) => t.schema.function.name === name) ?? findTool(name);
  if (!tool) {
    opts.emit('tool', { name, summary: `未知工具 ${name}`, ok: false, durationMs: 0 });
    return { ok: false, content: JSON.stringify({ error: `未知工具：${name}` }) };
  }
  const args = parseToolArgs(call.function.arguments);
  if (!args.ok) {
    opts.emit('tool', { name, summary: `参数非法：${args.error}`.slice(0, 200), ok: false, durationMs: 0 });
    return { ok: false, content: JSON.stringify({ error: `ARGS_INVALID_JSON：${args.error}；请用合法 JSON 重发这次调用` }) };
  }
  const started = Date.now();
  try {
    const result = await tool.run(args.value, {
      sandbox: opts.sandbox,
      signal: opts.signal,
      recordOp: opts.recordOp,
      withOp: opts.withOp,
      log: opts.log,
      webSearch: opts.webSearch,
      taskType: opts.taskType,
    });
    opts.emit('tool', {
      name,
      summary: result.summary.slice(0, 300),
      ok: result.ok,
      durationMs: Date.now() - started,
      ...toolTarget(args.value),
    });
    return { content: result.content, ok: result.ok, ...(result.images?.length ? { images: result.images } : {}) };
  } catch (e) {
    // 2026-12 事故：沙箱已经没了（exec 连接失败 + Pod 不在了）不是「命令报错」，
    // 不能当普通工具错误回给模型 —— 模型拿到这个只会反复换命令试，实测白跑十几分钟。
    // 这里原样抛出，runAgent 的循环会立即结束本次执行，lifecycle 把它当可重试错误从检查点恢复。
    //
    // 2026-12 重活令牌的两种错误同样**必须穿透**，否则重试链路走不通：
    //   - HeavyBusyError = 排队到上限都没拿到令牌。吞成工具报错的话，模型会以为
    //     「这条命令失败了」，改写命令/重试，而真正该做的是**存检查点 + 重排整个任务**；
    //   - HeavyAbortedError = 干到一半令牌被收回（进程组已 kill）。吞成工具报错的话，
    //     模型会拿着一个假的「命令失败」继续磨，而这一步已经不该再执行了。
    if (e instanceof SandboxLostError || e instanceof HeavyBusyError || e instanceof HeavyAbortedError) throw e;
    const message = (e as Error).message ?? String(e);
    opts.emit('tool', { name, summary: message.slice(0, 300), ok: false, durationMs: Date.now() - started });
    return { ok: false, content: JSON.stringify({ error: `工具执行异常：${message.slice(0, 500)}` }) };
  }
}

/**
 * 3.10.1：每次 runAgent 最多调用几次 view_image。
 * 3.10.0 线上复测：没有任何上传图片的 14 个任务里，agent 自己调了 59 次 view_image
 * （下载图库照片一批批挑、反复截图自查），一个任务看了约 110 张图、轮数耗尽失败。
 */
export const MAX_IMAGE_VIEWS_PER_RUN = 4;

/** 一轮最多附几张图片（超出的丢弃并在文字里说明）。 */
export const MAX_IMAGES_PER_ROUND = 6;
const OLD_IMAGE_PLACEHOLDER = '[之前看过的图片已省略；需要的话再用 view_image 看一次]';

/** 去掉消息里的图片（只留文字）。 */
export function withoutImages(m: ChatMessage): ChatMessage {
  if (m.role !== 'user' || typeof m.content === 'string') return m;
  const text = m.content.map((p) => (p.type === 'text' ? p.text : '')).filter(Boolean).join('\n');
  return { role: 'user', content: text ? `${text}\n${OLD_IMAGE_PLACEHOLDER}` : OLD_IMAGE_PLACEHOLDER };
}

/** 把之前的图片换成占位，再追加本轮的图片消息。 */
export function attachToolImages(messages: ChatMessage[], images: Array<{ label: string; url: string }>): void {
  for (let i = 0; i < messages.length; i++) messages[i] = withoutImages(messages[i]!);
  const kept = images.slice(0, MAX_IMAGES_PER_ROUND);
  const dropped = images.length - kept.length;
  const parts: UserContentPart[] = [{
    type: 'text',
    text: `[系统] 上面工具返回的图片，按顺序：${kept.map((img, i) => `${i + 1}. ${img.label}`).join('；')}${dropped > 0 ? `（另有 ${dropped} 张超出每轮 ${MAX_IMAGES_PER_ROUND} 张的上限，没有附上）` : ''}`,
  }];
  for (const img of kept) parts.push({ type: 'image_url', image_url: { url: img.url } });
  messages.push({ role: 'user', content: parts });
}

/**
 * 跑一个任务：直到模型不再调用工具、或到达轮数 / token 上限、或用户取消。
 * 沙箱的创建 / 销毁由调用方负责（`finally { sandbox.destroy() }`）。
 */
export async function runAgent(options: RunAgentOptions): Promise<RunAgentResult> {
  const {
    taskId,
    prompt,
    sandbox,
    llm,
    tools = [],
    maxTurns = DEFAULT_MAX_TURNS,
    maxTokens = DEFAULT_MAX_TOKENS,
    maxDurationMs = 0,
    contextWindow = 200_000,
    maxOutputTokens = 8_192,
    artifactDir = '/workspace/dist',
    rescueMs = 0,
    callGraceMs = CALL_GRACE_MS,
    checkpointEveryMs = CHECKPOINT_EVERY_MS,
    recordOp,
    withOp,
    log,
  } = options;
  const now = options.now ?? Date.now;
  /** 2026-12：暂停时钟（等重活令牌期间暂停计时）。不传 = 与接入前完全一致。 */
  const clock = options.clock ?? NO_PAUSE;
  // 默认工具清单保持 6 个（issue #114 审查意见：render_video 由调用方按任务类型传，
  // 视频任务用 toolsForTask('video')；不传 tools 的调用方不应该白拿一个视频专用工具）。
  const toolList = tools.length > 0 ? tools : [findTool('read_file')!, findTool('write_file')!, findTool('edit_file')!, findTool('list_dir')!, findTool('grep')!, findTool('exec')!];
  const schemas = toolList.map((t) => t.schema);
  const emit = createEmitter(taskId, options.onEvent);

  /**
   * 记忆上下文（issue #81）：上一轮的工程笔记与交接摘要，拼在**本轮任务之前**。
   * 两者都空时不加任何消息 —— 不能生成一条「上一轮没有笔记」的空 user 消息，
   * 那会让模型以为这是用户说的话。
   */
  const memoryMessages: ChatMessage[] = [];
  const notesCtx = renderNotesContext(options.notes ?? '');
  if (notesCtx !== '') memoryMessages.push({ role: 'user', content: notesCtx });
  const handoffCtx = renderHandoffContext(options.handoff ?? '');
  if (handoffCtx !== '') memoryMessages.push({ role: 'user', content: handoffCtx });

  const messages: ChatMessage[] = [
    { role: 'system', content: options.systemPrompt ?? systemPromptForTask(options.taskType) },
    ...(options.history ?? []),
    ...memoryMessages,
    { role: 'user', content: prompt },
  ];

  /**
   * 文件型任务的轮数软上限（issue #135）：docx / xlsx / slides 到 `softTurnLimit` 轮时，
   * 在下一轮请求里追加一条「现在就收尾」的指令，而不是直接掐断。
   *
   * 只在文件型任务生效；其它类型（site / video）不受影响 —— 它们的产物形态
   * 本来就需要更多轮（site 常要写多个文件、video 要调动画）。
   */
  const softTurnLimit = options.softTurnLimit ?? softTurnLimitFor(options.taskType);
  /** 软上限指令只追加一次，避免后续每轮都重复加。 */
  let imageViews = 0;
  let softLimitNoticeSent = false;

  const usage: TokenUsage = { promptTokens: 0, completionTokens: 0, cachedTokens: 0 };
  const threshold = compactThreshold(contextWindow, maxOutputTokens);
  const startedAt = now();
  /** 时长截止点：抢救阶段会把它往后挪一次。 */
  let deadlineAt = maxDurationMs > 0 ? startedAt + maxDurationMs : Number.POSITIVE_INFINITY;
  /**
   * 2026-12：等重活令牌的暂停时间要顺延 deadline（否则重活还没开始干就到点了）。
   *
   * 实现：deadlineAt 仍是「含抢救顺延的截止点」（抢救把它挪到 now() + rescueMs）；
   * 真实判断统一走 deadlineWithPaused()：把 clock.pausedMs() 加回去，等价于截止时间顺延同样多。
   * 不传时钟时 pausedMs() 恒为 0，行为与接入前一致。
   */
  const pausedMs = (): number => clock.pausedMs();
  /**
   * 抢救阶段重设 deadlineAt 时的**暂停基准**。
   *
   * 抢救把 deadlineAt 挪到 `now() + rescueMs`，那是从「现在」重新算的 ——
   * 如果此时把过去累计的 pausedMs 也加回去（`+ pausedMs()`），等于把抢救前
   * 已经用掉的暂停时间**又白送一遍**，任务实际能多跑一大截。
   * 所以记下当时的 pausedMs 作基准，之后只顺延「抢救之后新增的暂停」。
   */
  let pauseBaseAtDeadline = 0;
  /** 当前实际生效的截止点（含暂停顺延）。 */
  const deadlineWithPaused = (): number => deadlineAt + (pausedMs() - pauseBaseAtDeadline);
  /** 轮数上限：抢救阶段同样会放宽一次。 */
  let turnLimit = maxTurns;
  let rescued = false;
  let firstDraftNoticeSent = false;
  /** 3.24.1：已过一半时长、且当时已有产物的提醒（只发一次，与 firstDraftNoticeSent 互斥）。 */
  let halfTimeNoticeSent = false;
  let timeNoticeSent = false;
  /** 交接用：最后一轮的思考全文、最近几步操作。 */
  let lastThought = '';
  const recentActions: string[] = [];
  let lastCheckpointAt = startedAt;
  let dirtySinceCheckpoint = false;
  let turns = 0;
  let summary = '';
  let stopReason: StopReason = 'max-turns';
  /** 最后一次压缩写下的交接摘要（issue #81）：同一次任务里可能压缩多次，只留最后一份。 */
  let handoff: string | undefined;

  /**
   * 用户主动取消（Redis cancel:<taskId>）。
   * 只认 isCanceled，**不认** options.signal —— signal 是 worker 自己的中止（断线/退出），
   * 两者后果完全不同（见 StopReason 的注释）。
   */
  const userCanceled = async (): Promise<boolean> => {
    if (!options.isCanceled) return false;
    return await options.isCanceled();
  };
  /** worker 自己中止（AbortSignal）。 */
  const aborted = (): boolean => options.signal?.aborted === true;
  /** 用户取消的即时信号：给 LLM / 工具用；不会改变 aborted 的语义。 */
  const canceledNow = (): boolean => options.cancelSignal?.aborted === true;
  /** 看门狗触发的信号（运行时间过长）：与用户取消 / worker 中止都区分开。 */
  const watchdogNow = (): boolean => options.watchdogSignal?.aborted === true;
  const signals = [options.signal, options.cancelSignal, options.watchdogSignal].filter(
    (s): s is AbortSignal => s !== undefined,
  );
  const toolSignal = signals.length > 1 ? AbortSignal.any(signals) : signals[0];

  /** 预算检查：时长优先（挂死比烧 token 更常见），其次按「成本」而非裸 token。 */
  const budgetStop = (): StopReason | null => {
    // 2026-12：有效已用（墙钟 − 累计暂停）。暂停只发生在等重活令牌时，
    // 把 pausedMs 加回来 = 截止点顺延同样多，否则重活还没开始干任务就到点了。
    if (now() >= deadlineWithPaused()) return 'duration-budget';
    if (usageCost(usage) >= maxTokens) return 'token-budget';
    return null;
  };

  /** 产物目录里有没有可交付的文件；没传 hasDeliverable 或列目录失败时返回 null（未知）。 */
  const deliverableNow = async (): Promise<boolean | null> => {
    if (!options.hasDeliverable) return null;
    try {
      return options.hasDeliverable(await listArtifactFiles(sandbox, artifactDir));
    } catch {
      return null;
    }
  };

  /**
   * 3.12.0 抢救：到了时长 / 轮数上限、产物却还不存在 → 再给 rescueMs、最多 RESCUE_MAX_TURNS 轮，
   * 只要求把已有内容生成成文件。每个任务最多一次；token 超预算不抢救（那是费用闸）。
   */
  const tryRescue = async (): Promise<boolean> => {
    if (rescued || rescueMs <= 0 || !options.hasDeliverable) return false;
    if (aborted() || canceledNow()) return false;
    if ((await deliverableNow()) !== false) return false;
    rescued = true;
    deadlineAt = now() + rescueMs;
    // 抢救后的截止点从「现在」重新算：把当时的 pausedMs 记作基准，
    // 之后只顺延抢救之后新增的暂停 —— 否则把之前累计的暂停时间又白送一遍。
    pauseBaseAtDeadline = pausedMs();
    turnLimit = turns + RESCUE_MAX_TURNS;
    messages.push({ role: 'user', content: RESCUE_INSTRUCTION });
    emit('step', { title: '已到执行上限但还没有产物：抢救一次，先把已有内容生成出来' });
    log?.(`任务 ${taskId} 到上限时产物目录为空，进入抢救阶段（${Math.round(rescueMs / 1000)}s / ${RESCUE_MAX_TURNS} 轮）`);
    return true;
  };

  /**
   * 带硬截止的模型请求：超过「当前生效截止点 + callGraceMs」还没返回就中止这次请求。
   * 返回 null 表示被截止打断（不是基础设施异常，不往上抛）。
   */
  const completeWithDeadline = async (
    req: Parameters<LLMClient['complete']>[0],
  ): Promise<Awaited<ReturnType<LLMClient['complete']>> | null> => {
    // 2026-12：硬截止也要加暂停顺延（等令牌的时间不吞任务时长）。
    // 用相对量写：绝对长度仍是 callGraceMs，但起点是当前生效的截止点。
    const hardAt = deadlineWithPaused() + callGraceMs;
    if (!Number.isFinite(hardAt)) return await llm.complete(req);
    const ctl = new AbortController();
    let hit = false;
    const timer = setTimeout(() => {
      hit = true;
      ctl.abort(new Error('已超过时长上限'));
    }, Math.max(0, hardAt - now()));
    try {
      return await llm.complete({ ...req, signal: req.signal ? AbortSignal.any([req.signal, ctl.signal]) : ctl.signal });
    } catch (error) {
      if (hit && !aborted() && !canceledNow() && !watchdogNow()) return null;
      throw error;
    } finally {
      clearTimeout(timer);
    }
  };

  // 3.16：本任务已经因为「思考吃光输出额度」提醒过几次
  let emptyNudges = 0;
  for (let turn = 1; ; turn++) {
    // 中止优先判定：断线/退出时不写任何终端状态，直接返回 'aborted'
    if (aborted()) {
      stopReason = 'aborted';
      summary = 'worker 已中止（连接断开或正在退出），任务留给 broker 重投后重做。';
      break;
    }
    if (canceledNow() || await userCanceled()) {
      stopReason = 'canceled';
      summary = '任务已取消。';
      break;
    }
    if (watchdogNow()) {
      stopReason = 'watchdog';
      summary = '任务运行时间过长，已中止。';
      break;
    }
    const budget = turn > turnLimit ? 'max-turns' : budgetStop();
    if (budget) {
      if (budget === 'token-budget' || !(await tryRescue())) {
        stopReason = budget;
        break;
      }
    }
    turns = turn;

    // 上下文逼近窗口：先折旧工具结果为索引行；仍超线就让模型写交接摘要，换成边界消息。
    const tokensNow = estimateMessagesTokens(messages);
    if (tokensNow > threshold) {
      microcompact(messages, { keepRecentTool: 12 });
      if (estimateMessagesTokens(messages) > threshold) {
        emit('step', { title: '上下文压缩' });
        const zone = messages.filter((m) => m.role !== 'system');
        const pinned = messages.filter((m) => m.role === 'system');
        const compacted = await compactZone({
          zone,
          summarize: async (instruction) => {
            const res = await llm.complete({
              // 摘要请求不带图片（图片只对当下有用，还很贵）
              messages: [...pinned, ...zone.map(withoutImages), { role: 'user', content: instruction }],
              signal: toolSignal,
              maxOutputTokens,
            });
            usage.promptTokens += res.usage.promptTokens;
            usage.cachedTokens = (usage.cachedTokens ?? 0) + (res.usage.cachedTokens ?? 0);
            usage.completionTokens += res.usage.completionTokens;
            return res.content;
          },
        });
        messages.length = 0;
        messages.push(...pinned, { role: 'user', content: compacted.content });
        // issue #81：留一份交接摘要给同会话的下一个任务（覆盖，只留最后一份）。
        handoff = extractHandoff(compacted.summary);
        emit('log', { text: `上下文已压缩（${compacted.via === 'model' ? '模型摘要' : '本地摘要'}）` });
      }
    }

    emit('step', { title: `第 ${turn} 轮：思考中` });
    // issue #135：Office 任务到软上限时追加一条「现在收尾」的指令（只加一次）。
    // 放在请求之前、而不是直接 break，是为了让模型用已有的产物收尾
    // （文档通常更早就生成好了，只是在反复打磨版式）。
    if (softTurnLimit > 0 && turn > softTurnLimit && !softLimitNoticeSent) {
      softLimitNoticeSent = true;
      messages.push({ role: 'user', content: SOFT_LIMIT_INSTRUCTION });
      emit('step', { title: `已到建议轮数（${softTurnLimit} 轮），要求收尾` });
    }
    // 3.12.0：按已用时长提醒（见 FIRST_DRAFT_AT / WRAP_UP_AT 的注释）。抢救阶段有自己的指令，不再叠加。
    if (maxDurationMs > 0 && options.hasDeliverable && !rescued) {
      // 2026-12：按「有效已用 = 墙钟 - 累计暂停」算（用 now() 而不是 clock 自带的时钟：
      // 单测注入的 now 必须生效，否则所有时间相关用例都失去可控性）。
      const elapsed = Math.max(0, now() - startedAt - clock.pausedMs());
      if (!firstDraftNoticeSent && elapsed >= maxDurationMs * FIRST_DRAFT_AT) {
        firstDraftNoticeSent = true;
        const has = await deliverableNow();
        if (has === false) {
          messages.push({ role: 'user', content: firstDraftInstruction(elapsed, maxDurationMs) });
          emit('step', { title: '已用时过半仍没有产物，要求先生成第一版' });
        } else if (has === true) {
          // 3.24.1：已经有产物 → 要求「先交一版、在它上面迭代」，并弃用手写 XML 的老脚本。
          halfTimeNoticeSent = true;
          messages.push({ role: 'user', content: halfTimeInstruction(elapsed, maxDurationMs) });
          emit('step', { title: '已用时过半且已有产物，要求在已有文件上迭代' });
        }
      }
      // 3.12.1：和轮数软上限分开记。线上复测里第 13 轮先触发了轮数软上限，75% 的时间提醒就被吞掉了，
      // 而那时产物还不存在（最后在截止前 1 秒才生成出来）。没有产物时这条提醒必须发。
      if (!timeNoticeSent && elapsed >= maxDurationMs * WRAP_UP_AT) {
        timeNoticeSent = true;
        const has = await deliverableNow();
        if (has === false || !softLimitNoticeSent) {
          softLimitNoticeSent = true;
          messages.push({ role: 'user', content: has === false ? TIME_UP_NO_ARTIFACT_INSTRUCTION : SOFT_LIMIT_INSTRUCTION });
          emit('step', { title: has === false ? '时间快到了，要求马上生成产物' : '时间快到了，要求收尾' });
        }
      }
    }
    const thinkStarted = Date.now();
    let reasoning = '';
    let thoughtSent = false;
    const sendThought = (): void => {
      if (thoughtSent) return;
      thoughtSent = true;
      const text = reasoning.trim();
      // 只截头尾：开头是思路，结尾是决定；中间省略
      const clipped = text.length > THOUGHT_MAX ? `${text.slice(0, THOUGHT_MAX - 600)}\n…\n${text.slice(-500)}` : text;
      emit('thought', { ms: Date.now() - thinkStarted, text: clipped });
    };
    // 思考进行中：每隔一段时间发一条 live thought（只带结尾一小段），前端实时刷新预览。
    // 间隔不能太密：Redis 进度日志只保留最近 500 条。
    let lastLive = thinkStarted;
    const onReasoning = (text: string): void => {
      reasoning += text;
      const now = Date.now();
      if (thoughtSent || now - lastLive < THOUGHT_LIVE_EVERY_MS) return;
      lastLive = now;
      emit('thought', { ms: now - thinkStarted, text: reasoning.trim().slice(-THOUGHT_LIVE_CHARS), live: true });
    };
    let res!: Awaited<ReturnType<typeof llm.complete>>;
    let canceledRequest = false;
    let watchdogStop = false;
    let emptyOutput: LLMEmptyResponseError | null = null;
    let overDeadline = false;
    try {
      const got = await completeWithDeadline({
        messages,
        tools: schemas,
        signal: toolSignal,
        maxOutputTokens,
        onReasoning,
        // 正文或工具调用开始输出 = 思考结束
        onDelta: () => { if (reasoning) sendThought(); },
        onToolCallStart: (name) => {
          if (reasoning) sendThought();
          emit('step', { title: `生成工具调用 ${name}` });
        },
        // 3.5.0 模型调用排队：等了 2 秒以上才提示，平时不打扰
        onQueueWait: () => emit('step', { title: '等待模型空闲…' }),
        // 3.15.9 请求层重试：上一次请求已经流出来的半截推理作废（重试会重新流一遍），并告诉用户在重试
        onRetry: ({ attempt, delayMs }) => {
          reasoning = '';
          thoughtSent = false;
          emit('step', { title: `模型服务响应异常，${Math.max(1, Math.round(delayMs / 1000))} 秒后自动重试（第 ${attempt} 次尝试）` });
        },
        tag: taskId,
      });
      if (got) res = got;
      else overDeadline = true;
    } catch (error) {
      // 看门狗触发（运行时间过长）：打断在途请求后按 watchdog 收尾，不当基础设施异常往上抛。
      if (watchdogNow()) {
        watchdogStop = true;
        // 3.16：思考吃光输出额度 → 就地提醒后接着做，不让整条任务重跑
      } else if (error instanceof LLMEmptyResponseError && !canceledNow() && emptyNudges < EMPTY_OUTPUT_MAX_NUDGES) {
        emptyOutput = error;
      } else {
        // 用户取消时 lifecycle 会 abort cancelSignal；这里不要当成基础设施异常往上抛。
        if (!canceledNow()) throw error;
        canceledRequest = true;
      }
    } finally {
      if (reasoning) sendThought();
      if (reasoning.trim()) lastThought = reasoning;
    }
    if (watchdogStop) {
      stopReason = 'watchdog';
      summary = '任务运行时间过长，已中止。';
      break;
    }
    if (canceledRequest) {
      stopReason = 'canceled';
      summary = '任务已取消。';
      break;
    }
    if (overDeadline) {
      // 这一次请求拖过了时长上限 + 宽限：中止它，按超时处理（能抢救就进抢救阶段）。
      emit('log', { text: `这一轮模型请求超过时长上限 ${Math.round(callGraceMs / 1000)} 秒仍未返回，已中止` });
      if (await tryRescue()) continue;
      stopReason = 'duration-budget';
      break;
    }
    if (emptyOutput) {
      emptyNudges += 1;
      if (emptyOutput.usage) {
        usage.promptTokens += emptyOutput.usage.promptTokens;
        usage.cachedTokens = (usage.cachedTokens ?? 0) + (emptyOutput.usage.cachedTokens ?? 0);
        usage.completionTokens += emptyOutput.usage.completionTokens;
      }
      log?.(`任务 ${taskId} 第 ${turn} 轮：${emptyOutput.message}，追加提醒后继续（第 ${emptyNudges}/${EMPTY_OUTPUT_MAX_NUDGES} 次）`);
      emit('step', { title: '模型想得太久没写出内容，已提醒它直接动手' });
      messages.push({ role: 'user', content: EMPTY_OUTPUT_INSTRUCTION });
      continue;
    }
    if (reasoning) sendThought();
    usage.promptTokens += res.usage.promptTokens;
    usage.cachedTokens = (usage.cachedTokens ?? 0) + (res.usage.cachedTokens ?? 0);
    usage.completionTokens += res.usage.completionTokens;

    if (res.toolCalls.length === 0) {
      summary = res.content.trim();
      stopReason = summary === '' ? 'empty-response' : 'final';
      break;
    }

    // 有 tool_calls：先把 assistant 消息压进历史（OpenAI 要求 tool 结果必须跟在对应的 tool_call 后面）。
    messages.push({ role: 'assistant', content: res.content === '' ? null : res.content, tool_calls: res.toolCalls });
    let allFailed = true;
    let handled = 0;
    const roundImages: Array<{ label: string; url: string }> = [];
    for (const call of res.toolCalls) {
      if (aborted()) {
        stopReason = 'aborted';
        break;
      }
      if (canceledNow() || await userCanceled()) {
        stopReason = 'canceled';
        break;
      }
      if (watchdogNow()) {
        stopReason = 'watchdog';
        break;
      }
      emit('step', { title: `调用工具 ${call.function.name}` });
      if (call.function.name === 'view_image' && ++imageViews > MAX_IMAGE_VIEWS_PER_RUN) {
        const error = `view_image 已经用了 ${MAX_IMAGE_VIEWS_PER_RUN} 次，本任务不能再看图了。不要靠看图挑素材或自查效果：直接完成并交付，FinalCheck 会截图做视觉检查。`;
        emit('tool', { name: 'view_image', summary: '已达看图次数上限', ok: false, durationMs: 0 });
        messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify({ error }) });
        handled += 1;
        continue;
      }
      const out = await runToolCall(call, { sandbox, tools: toolList, emit, signal: toolSignal, recordOp: options.recordOp, withOp: options.withOp, log: options.log, webSearch: options.webSearch, taskType: options.taskType });
      if (out.ok) allFailed = false;
      if (!READ_ONLY_TOOLS.has(call.function.name)) dirtySinceCheckpoint = true;
      const parsed = parseToolArgs(call.function.arguments);
      recentActions.push(`${call.function.name} ${parsed.ok ? toolTarget(parsed.value).target ?? '' : ''}${out.ok ? '' : '（失败）'}`.trim().slice(0, 200));
      if (recentActions.length > 8) recentActions.shift();
      messages.push({ role: 'tool', tool_call_id: call.id, content: out.content });
      if (out.images) roundImages.push(...out.images);
      handled += 1;
    }
    // 3.10.0：工具返回的图片 —— 等这一轮所有 tool 消息都回填完，再追加一条带图片的 user 消息
    // （tool_calls 后面必须紧跟对应的 tool 消息，中间不能插 user）。之前轮的图片换成一句占位，
    // 只保留最新一组，避免每轮都重复付图片的 token。
    if (roundImages.length > 0 && stopReason !== 'canceled' && stopReason !== 'aborted' && stopReason !== 'watchdog') {
      attachToolImages(messages, roundImages);
    }
    if (stopReason === 'canceled' || stopReason === 'aborted' || stopReason === 'watchdog') {
      // 审查意见 #5：assistant 的 tool_calls 每条都必须有对应的 tool 消息，
      // 否则这段历史存库后下一轮拼请求会被网关以 400 拒绝（悬空 tool_call）。
      // 没来得及执行的调用在这里补一条结果（中止与取消分别是不同原因）。
      const reason = stopReason === 'aborted' ? 'aborted' : stopReason === 'watchdog' ? 'watchdog' : 'canceled';
      for (const call of res.toolCalls.slice(handled)) {
        messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify({ error: reason }) });
      }
      summary =
        stopReason === 'aborted'
          ? 'worker 已中止（连接断开或正在退出），任务留给 broker 重投后重做。'
          : stopReason === 'watchdog'
            ? '任务运行时间过长，已中止。'
            : '任务已取消。';
      break;
    }
    if (allFailed && res.toolCalls.length > 0) {
      emit('log', { text: `这一轮 ${res.toolCalls.length} 个工具调用全部失败，继续让模型修正` });
    }
    // 3.12.0 检查点：工作区有改动、且距上次超过间隔 → 归档一次（崩溃重投时从这里恢复）。
    if (options.onCheckpoint && dirtySinceCheckpoint && now() - lastCheckpointAt >= checkpointEveryMs) {
      dirtySinceCheckpoint = false;
      lastCheckpointAt = now();
      try {
        await options.onCheckpoint();
      } catch (e) {
        log?.(`任务 ${taskId} 检查点失败（继续执行）：${(e as Error).message}`);
      }
    }
  }

  // 收尾：不给 tools，让模型只输出结论（不用 tool_choice:"none"，避免破坏前缀缓存）。
  if (
    stopReason === 'max-turns' ||
    stopReason === 'token-budget' ||
    stopReason === 'duration-budget'
  ) {
    emit('step', { title: '收尾：整理结论' });
    messages.push({ role: 'user', content: `${FINAL_TURN_INSTRUCTION}\n${BUDGET_STOP_TEXT}` });
    try {
      // 收尾请求也受时长约束：已经超时就不再等一次可能很慢的收尾。
      const overDeadline = now() >= deadlineWithPaused();
      if (overDeadline) {
        summary = `${BUDGET_STOP_TEXT}（已到总时长上限，跳过收尾请求）`;
      } else {
        const res = await completeWithDeadline({ messages, signal: toolSignal, maxOutputTokens });
        if (res) {
          usage.promptTokens += res.usage.promptTokens;
          usage.cachedTokens = (usage.cachedTokens ?? 0) + (res.usage.cachedTokens ?? 0);
          usage.completionTokens += res.usage.completionTokens;
          summary = res.content.trim() || BUDGET_STOP_TEXT;
        } else {
          summary = `${BUDGET_STOP_TEXT}（收尾请求超时）`;
        }
      }
    } catch (e) {
      summary = `${BUDGET_STOP_TEXT}（收尾请求失败：${(e as Error).message.slice(0, 200)}）`;
    }
  }

  const files = await listArtifactFiles(sandbox, artifactDir);
  // 3.12.0：被时限打断时，把「做到哪了」确定性地写进交接摘要（不依赖模型配合，收尾请求被跳过时也有）。
  // 同会话下一个任务（用户回复「继续」）会带上它，从已有文件接着做而不是从头来。
  if (stopReason === 'max-turns' || stopReason === 'token-budget' || stopReason === 'duration-budget') {
    const listing = await sandbox
      .exec(
        "cd /workspace 2>/dev/null && find . \\( -name node_modules -o -name .git -o -name uploads \\) -prune -o -type f -printf '%s\\t%P\\n' 2>/dev/null | head -40",
        { timeoutMs: 30_000 },
      )
      .then((r) => (r.exitCode === 0 ? r.stdout : ''))
      .catch(() => '');
    const note = interruptNote({
      stopReason,
      workspaceFiles: listing,
      recentActions,
      lastThought,
      hasDeliverable: options.hasDeliverable ? options.hasDeliverable(files) : null,
    });
    handoff = clampHandoff(handoff ? `${note}\n\n${handoff}` : note);
  }
  return { summary, stopReason, turns, usage, files, artifactDir, ...(handoff ? { handoff } : {}), ...(rescued ? { rescued } : {}) };
}

/** 便捷封装：建沙箱 → 跑 → 一定销毁（issue #4 验收「成功、失败、超时都被删除」）。 */
export async function runInSandbox<T>(
  driver: { create(o: { taskId: string; profile: SandboxProfile }): Promise<Sandbox> },
  opts: { taskId: string; profile: SandboxProfile },
  fn: (sandbox: Sandbox) => Promise<T>,
): Promise<T> {
  const sandbox = await driver.create(opts);
  try {
    return await fn(sandbox);
  } finally {
    await sandbox.destroy();
  }
}

export { TOOL_SCHEMAS };
