// agent 主循环。移植自 FinalCheck desktop/src/main/agent-service.mjs 的 runAgentTurn(:1739)：
//   for 轮次 → 取消/预算检查 → 上下文压缩 → 请求模型 → 有 tool_calls 就执行并回填 → 没有就收尾。
// 去掉桌面端的 Electron / 会话落库 / 看门狗 / 子代理，换成 worker 需要的：
//   - 每轮检查取消回调（issue #4 第 2 条）
//   - 每步发 step / tool 进度事件（进度事件形状 = docs/CONTRACTS.md §5）
//   - 最终产物目录扫描（默认 /workspace/dist）
import type { ProgressEvent, Sandbox, SandboxProfile, TaskType } from '@fcloud/shared';
import { findTool, TOOL_SCHEMAS, type AgentTool, type ToolContext } from '../tools/index.js';
import type { ChatMessage, LLMClient, TokenUsage, ToolCall, UserContentPart } from '../llm/types.js';
import { compactThreshold, compactZone, estimateMessagesTokens, microcompact } from './compact.js';
import { extractHandoff, renderHandoffContext, renderNotesContext } from './notes.js';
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
 * 把两者混成 canceled 会让一次 broker 抖动把所有进行中任务永久标成「任务已取消」。
 */
export type StopReason = 'final' | 'max-turns' | 'token-budget' | 'duration-budget' | 'canceled' | 'aborted' | 'empty-response';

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
    recordOp,
    withOp,
    log,
  } = options;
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
  const startedAt = Date.now();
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
  const toolSignal = options.signal && options.cancelSignal
    ? AbortSignal.any([options.signal, options.cancelSignal])
    : options.signal ?? options.cancelSignal;

  /** 预算检查：时长优先（挂死比烧 token 更常见），其次按「成本」而非裸 token。 */
  const budgetStop = (): StopReason | null => {
    if (maxDurationMs > 0 && Date.now() - startedAt >= maxDurationMs) return 'duration-budget';
    if (usageCost(usage) >= maxTokens) return 'token-budget';
    return null;
  };

  for (let turn = 1; turn <= maxTurns; turn++) {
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
    const budget = budgetStop();
    if (budget) {
      stopReason = budget;
      break;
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
    try {
      res = await llm.complete({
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
        tag: taskId,
      });
    } catch (error) {
      // 用户取消时 lifecycle 会 abort cancelSignal；这里不要当成基础设施异常往上抛。
      if (!canceledNow()) throw error;
      canceledRequest = true;
    } finally {
      if (reasoning) sendThought();
    }
    if (canceledRequest) {
      stopReason = 'canceled';
      summary = '任务已取消。';
      break;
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
      messages.push({ role: 'tool', tool_call_id: call.id, content: out.content });
      if (out.images) roundImages.push(...out.images);
      handled += 1;
    }
    // 3.10.0：工具返回的图片 —— 等这一轮所有 tool 消息都回填完，再追加一条带图片的 user 消息
    // （tool_calls 后面必须紧跟对应的 tool 消息，中间不能插 user）。之前轮的图片换成一句占位，
    // 只保留最新一组，避免每轮都重复付图片的 token。
    if (roundImages.length > 0 && stopReason !== 'canceled' && stopReason !== 'aborted') {
      attachToolImages(messages, roundImages);
    }
    if (stopReason === 'canceled' || stopReason === 'aborted') {
      // 审查意见 #5：assistant 的 tool_calls 每条都必须有对应的 tool 消息，
      // 否则这段历史存库后下一轮拼请求会被网关以 400 拒绝（悬空 tool_call）。
      // 没来得及执行的调用在这里补一条结果（中止与取消分别是不同原因）。
      const reason = stopReason === 'aborted' ? 'aborted' : 'canceled';
      for (const call of res.toolCalls.slice(handled)) {
        messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify({ error: reason }) });
      }
      summary =
        stopReason === 'aborted'
          ? 'worker 已中止（连接断开或正在退出），任务留给 broker 重投后重做。'
          : '任务已取消。';
      break;
    }
    if (allFailed && res.toolCalls.length > 0) {
      emit('log', { text: `这一轮 ${res.toolCalls.length} 个工具调用全部失败，继续让模型修正` });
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
      const overDeadline = maxDurationMs > 0 && Date.now() - startedAt >= maxDurationMs;
      if (overDeadline) {
        summary = `${BUDGET_STOP_TEXT}（已到总时长上限，跳过收尾请求）`;
      } else {
        const res = await llm.complete({ messages, signal: toolSignal, maxOutputTokens });
        usage.promptTokens += res.usage.promptTokens;
        usage.cachedTokens = (usage.cachedTokens ?? 0) + (res.usage.cachedTokens ?? 0);
        usage.completionTokens += res.usage.completionTokens;
        summary = res.content.trim() || BUDGET_STOP_TEXT;
      }
    } catch (e) {
      summary = `${BUDGET_STOP_TEXT}（收尾请求失败：${(e as Error).message.slice(0, 200)}）`;
    }
  }

  const files = await listArtifactFiles(sandbox, artifactDir);
  return { summary, stopReason, turns, usage, files, artifactDir, ...(handoff ? { handoff } : {}) };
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
