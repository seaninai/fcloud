// 任务生命周期（CONTRACTS §2–§5、§8）。
//
// 一条消息的处理顺序（失败点全部落成可观测状态，消息最后才 ack）：
//   1. 读 MySQL；已是终态 → ack 跳过（幂等）
//   2. 抢 running（只在 queued 时生效，防重复投递并发执行）+ status 事件
//   3. 建沙箱 → 恢复源码 → 跑 agent（历史从 messages 表来）
//      容量不足（issue #109）：任务让回 queued、消息不 ack，原地退避等容量；
//      只有等满上限（默认 30 分钟）才回到「发 fcloud.retry」的老流程。
//   4. verifying：检查 dist/index.html 存在
//   5. 上传 dist/ 到 sites/<taskId>/（按扩展名设 Content-Type）+ 源码到 src/<conversationId>.tar.gz
//   6. 写终态 + url + token；写 assistant 消息；done 事件；DECR running；INCRBY tokens
//   7. ack（在 finishTask 之后）
//   沙箱在 finally 里销毁。
import type { Sandbox, SandboxProfile, TaskMessage, TaskType } from '@fcloud/shared';
import { isOfficeTaskType, queueForType } from '@fcloud/shared';
import type { Db, TaskRow } from '../db/mysql.js';
import type { RedisClient } from '../db/redis.js';
import { createProgressEmitter, tokenDate } from '../db/redis.js';
import type { ObjectStore } from '../storage/s3.js';
import type { QueueClient, Delivery } from './rabbit.js';
import { shouldRetry } from './rabbit.js';
import type { SandboxDriver } from '@fcloud/shared';
import { createSandboxTracked } from '../alerts/tracked-create.js';
import { runAgent, listArtifactFiles, type RunAgentResult } from '../agent/loop.js';
import { systemPromptWithUserProfile } from '../agent/prompts.js';
import { loadTaskUserProfile } from '../agent/user-profile.js';
import { attachSlidesPreviewPdf } from './slides-preview.js';
import { stageUploads, uploadsPromptSection, type StagedUpload } from './stage-uploads.js';
import { hasTemplatePages, prepareTemplates, runTemplateChecks, TEMPLATE_CHECK_NAME, templatePromptSection, type TemplatePrep } from './template-prep.js';
import type { TaskUpload } from '../db/mysql.js';
import { buildZip, findFilesOfKind, listDeliverables, MAX_VERIFY_FILES, MAX_ZIP_BYTES, mergeDocumentReports, unverifiedFilesCheck, ZIP_NAME, type FileViewport } from './deliverables.js';
import { alreadyHasFixIssues, hasNotesContent, mergeFixIssues, readNotesFromSandbox, writeNotesToSandbox } from '../agent/notes.js';
import type { ChatMessage, LLMClient } from '../llm/types.js';
import type { LlmBreaker } from '../llm/breaker.js';
import { LLM_FATAL_TEXT, llmFatalReason, type LlmFatalReason } from '../llm/errors.js';
import { runBrowserVerify, runVideoVerify } from '../verify/browser.js';
import { runVisualReview, VISUAL_CHECK_NAME } from '../verify/visual.js';
import { runDocumentVerify } from '../verify/document.js';
import { runSlidesVerify } from '../verify/slides.js';
import { buildFixPrompt, humanizeError, infraFailureReport, summarize, truncate, type BrowserVerifyReport } from '../verify/report.js';
import type { TaskResultFile, VerifyCheck } from '@fcloud/shared';
import { MAX_TASK_ATTEMPTS } from '@fcloud/shared';
import { buildSandboxUsage, type SandboxSample, type SandboxUsageRecord } from '../sandbox/usage.js';
import { createOpsRecorder, type OpsHeavyGate } from '../agent/ops.js';
import { prepareReviewBaseline } from '../tools/review-baseline.js';
import { WORKSPACE } from '../sandbox/paths.js';
import { verifyFailureDetail } from '../verify/report.js';
import { hasImageUpload, toolsForTask } from '../tools/index.js';
import {
  CAPACITY_WAITING_TEXT,
  HEAVY_WAITING_TEXT,
  CapacityGate,
  CapacityWaitAborted,
  CapacityWaitCanceled,
  DRAIN_WAITING_TEXT,
  createWithCapacityWait,
  type CapacityWaitConfig,
} from './capacity.js';

/** agent 产出目录（CONTRACTS §8 / DESIGN §6）。 */
export const ARTIFACT_DIR = '/workspace/dist';

/** 验收不过时最多让 agent 修几轮（issue #40：最多 2 轮）。 */
export const MAX_FIX_ROUNDS = 2;
/**
 * slides 的版式修复最多 1 轮（2026-12）：
 * 页数在 N±1 内就交付，不要为了凑页数反复调 JSON；与提示词里的「最多 1 轮」一致。
 */
export const SLIDES_MAX_FIX_ROUNDS = 1;

/**
 * 崩溃重投（broker redelivery）最多接管几次。
 *
 * 背景（2026-12-06 崩溃实验）：worker 被 SIGKILL 后消息回队列、redelivered=true 被新 worker
 * 接管重做 —— 这条路径**不走** `attempt < MAX_TASK_ATTEMPTS` 那一套（那是业务异常的重试），
 * 于是 attempt 一直是 1，反复崩就无限重跑、无限烧 token。
 *
 * 现在接管时把 `tasks.attempt` 加一（Db.markRunning 的 bumpOnTakeover），
 * 这样崩溃重投也消费同一份重试额度：`attempt` 超过 MAX_TASK_ATTEMPTS 时判 failed。
 * 用 `>` 而不是 `>=`：接管的加一发生在**开始执行之前**，此时 attempt 已经代表「这一次是第几次」。
 */
export function takeoverExceedsAttempts(attemptAfterBump: number): boolean {
  return attemptAfterBump > MAX_TASK_ATTEMPTS;
}

/**
 * 3.12.0：broker 重投接管、并且从检查点恢复出了工作区时，追加在任务需求后面的一段说明。
 * 没有它，接管的 agent 会把恢复出来的半成品当成「上一轮的成果」，从头再做一遍。
 */
/**
 * 3.15.9：出错重试（或模型熔断恢复）时，重试前已经把工作区存进检查点；新沙箱恢复出来后追加这段说明。
 * 以前只有 worker 崩溃接管才有提示，报错重试的 agent 会把自己上次做了一半的文件当成「上一轮的成果」。
 */
export const RESUME_PROMPT_NOTE =
  '\n\n[系统] 这个任务上一次执行到一半出错（模型服务异常），已经自动重试；工作区已经从出错前保存的检查点恢复。' +
  '先用 list_dir 看一下已有文件，在它们的基础上接着做，不要从头重写。';

/** 3.15.9：模型熔断期间任务最多暂停多久（默认 6 小时），超过就判失败，不让任务永远挂着。 */
export const LLM_BREAKER_MAX_PAUSE_MS = 6 * 3600_000;

/** 3.15.9：任务因模型熔断暂停排队时给用户看的话。 */
export function llmPausedText(reason: LlmFatalReason): string {
  return `${LLM_FATAL_TEXT[reason]}，任务已暂停排队；管理员处理好后会自动继续，不用重新提交。`;
}

/** 3.15.9：熔断暂停超过上限时的失败原因。 */
export function llmPauseExpiredText(reason: LlmFatalReason, saved: boolean): string {
  return `${LLM_FATAL_TEXT[reason]}，等待恢复超时。${saved ? '进度已保存，恢复后回复「继续」会从断点接着做。' : '请稍后重新提交。'}`;
}

export const TAKEOVER_PROMPT_NOTE =
  '\n\n[系统] 这个任务上一次执行到一半被中断了（worker 重启），工作区已经从中断前的检查点恢复。' +
  '先用 list_dir 看一下已有文件，在它们的基础上接着做，不要从头重写。';

/** 是否因为时长 / 轮数 / 预算上限停下（而不是模型自己说完了）。 */
export function isInterrupted(stopReason: RunAgentResult['stopReason']): boolean {
  return stopReason === 'max-turns' || stopReason === 'duration-budget' || stopReason === 'token-budget';
}

/**
 * 3.12.0：产物不存在时给用户 / 对话模型看的话。
 *   error   —— 前端「任务失败：…」那一行，要能看懂下一步怎么办；
 *   summary —— 写进 task_result.summary，对话模型下一轮能看到（它看不到 error），
 *              用户回复「继续」时它据此发起接着做的任务。
 */
export function describeMissingArtifact(opts: {
  reason: string;
  label: string;
  stopReason: RunAgentResult['stopReason'];
  saved: boolean;
}): { error: string; summary: string } {
  const resume = opts.saved ? '进度已保存，回复「继续」会从断点接着做。' : '';
  if (isInterrupted(opts.stopReason)) {
    const why = opts.stopReason === 'max-turns' ? '轮数上限' : opts.stopReason === 'token-budget' ? '用量上限' : '时长上限';
    return {
      error: `到了本次执行的${why}，${opts.label}还没生成出来。${resume}`.trim(),
      summary: `本次执行到了${why}，${opts.label}还没生成出来。${
        opts.saved ? '工作区文件和进度说明已保存；用户回复「继续」时，发起一个接着做的任务即可（会从已有文件继续，不会从头开始）。' : ''
      }`,
    };
  }
  return { error: opts.saved ? `${opts.reason}。${resume}` : opts.reason, summary: '' };
}

/** 崩溃重投达到上限时给用户看的同一句话（人话，不含内部细节）。 */
export const REDELIVERY_EXCEEDED_TEXT =
  '任务多次中断、自动重做了几次仍未完成，已停止重试。可以重新发起任务。';

export interface LifecycleDeps {
  db: Db;
  redis: RedisClient;
  store: ObjectStore;
  driver: SandboxDriver;
  queue: QueueClient;
  llm: LLMClient;
  filesBaseUrl: string;
  agent: {
    maxTurns: number;
    maxTokens: number;
    maxDurationMs: number;
    contextWindow: number;
    maxOutputTokens: number;
    /** 3.12.0：到上限时产物还不存在，再给多久抢救（毫秒）；不传 = 0（关闭）。 */
    rescueMs?: number;
  };
  /**
   * web_search 后端策略（WEB_SEARCH_360 / WEB_SEARCH_TOTAL_TIMEOUT_MS）。
   * 不传就走安全默认：360 关闭、40s 硬上限（单测 / 老调用方）。
   */
  webSearch?: { thirdPartyFallback: boolean; totalTimeoutMs: number };
  /**
   * 单个用户每日 token 额度（issue #77）。不传则不检查（老调用方 / 单测）。
   * 超额时只把**这个用户**的任务写 failed，不暂停消费者。
   */
  dailyTokenBudgetPerUser?: number;
  /**
   * 沙箱容量不足时的等待策略（issue #109）：退避节奏、最长等多久。
   * **必填**：走 buildWorkerRuntime 时由配置传入；漏传等于用错默认值，
   * 而且这条路径不做「选项缺省 = 不等待」的降级（那会把任务立刻退回队尾，正是要修的 bug）。
   */
  capacity: CapacityWaitConfig;
  /**
   * 进程是否正在优雅退出（main.ts 的 stopping）。
   * 容量等待期间收到 SIGTERM 要立刻停下：消息不 ack，重启后由 broker 重投，
   * 而不是白等满 30 分钟再被 SIGKILL。
   */
  isStopping?: () => boolean;
  /**
   * 中止信号（给函数而不是固定 AbortSignal）：连接断开 / 优雅退出时 abort，
   * 进行中的 agent 会在下一轮检查点停下，沙箱在 finally 里销毁。
   * 用函数是因为连接可能重连、重连后要换成新的 controller。
   */
  getSignal?: () => AbortSignal;
  /** 只有任务结束时才需要，测试里可以不传。 */
  logger?: { info(msg: string): void; warn(msg: string): void; error(msg: string): void };
  /**
   * 建沙箱连续失败计数（告警规则 c）。不传 = 不统计（老调用方 / 单测）。
   * 只在 driver.create 的真实调用处埋点；容量不足 / 中止不计入（见 alerts/sandbox-failures.ts）。
   */
  sandboxFailures?: { recordSuccess(): void; recordFailure(error: Error): void };
  /**
   * 重活令牌闸（不传 = 关闭，行为与今天完全一致）。
   *
   * 开关在 config 里是 `HEAVY_TOKEN_ENABLED`（默认 false）；打开时由 wiring 构造一个
   * 基于 Redis 的实现，这里只负责把它交给 ops.withOp。
   */
  heavyTokens?: OpsHeavyGate;
  /**
   * 3.15.9 模型熔断器（额度耗尽 / key 失效时暂停全站新任务）。不传 = 没有熔断：
   * 致命错误直接判失败（不浪费重试次数），其余行为与以前一致。
   */
  llmBreaker?: LlmBreaker;
  /** 熔断期间任务最多暂停多久；默认 LLM_BREAKER_MAX_PAUSE_MS。 */
  llmBreakerMaxPauseMs?: number;
}

/** 把 messages 表里的历史拼成 agent 能用的 ChatMessage（只取能用形状的那些）。 */
export function historyToChatMessages(rows: Array<{ role: string; content: unknown }>): ChatMessage[] {
  const out: ChatMessage[] = [];
  for (const row of rows) {
    const c = row.content as { type?: string; text?: string; summary?: string } | null;
    if (row.role === 'user' && c?.type === 'text' && typeof c.text === 'string') {
      out.push({ role: 'user', content: c.text });
    } else if (row.role === 'assistant' && c?.type === 'task_result' && typeof c.summary === 'string' && c.summary !== '') {
      // 上一轮的结果作为 assistant 的正文，让下一轮知道做过什么。
      out.push({ role: 'assistant', content: c.summary });
    }
    // tool / system 两类消息不进 agent 历史：工具过程由上一轮的 summary 与 src 源码承载。
  }
  return out;
}

/**
 * 读同会话最近一个已结束任务的交接摘要（issue #81）。
 *
 * 三道兜底，任一条都不该让任务失败：
 *   - Db 实现没有这个方法（旧版本 / 单测里的假 db）→ 当成没有
 *   - 查库抛错 → 当成没有
 *   - 查到的内容是空白 → 当成没有
 */
async function loadPreviousHandoff(
  db: LifecycleDeps['db'],
  conversationId: string,
  taskId: string,
): Promise<string | null> {
  const fn = (db as { previousHandoff?: (o: { conversationId: string; beforeTaskId: string }) => Promise<string | null> })
    .previousHandoff;
  if (typeof fn !== 'function') return null;
  try {
    const value = await fn.call(db, { conversationId, beforeTaskId: taskId });
    return typeof value === 'string' && value.trim() !== '' ? value : null;
  } catch {
    return null;
  }
}

/** 3.7.0：查会话附件并放进沙箱。Db 没有这个方法 / 查库失败 → 当成没有附件。 */
async function loadAndStageUploads(
  deps: LifecycleDeps,
  sandbox: Sandbox,
  taskId: string,
  logger: { warn(message: string): void },
): Promise<StagedUpload[]> {
  const fn = (deps.db as { listTaskUploads?: (id: string) => Promise<TaskUpload[]> }).listTaskUploads;
  if (typeof fn !== 'function') return [];
  try {
    const uploads = await fn.call(deps.db, taskId);
    if (!uploads.length) return [];
    return await stageUploads({ uploads, store: deps.store, sandbox, warn: (m) => logger.warn(`任务 ${taskId} ${m}`) });
  } catch (e) {
    logger.warn(`任务 ${taskId} 读取附件失败（继续执行）：${(e as Error).message}`);
    return [];
  }
}

/** issue #77：额度用完时给用户看的同一句话（与 api 的 DAILY_QUOTA_MESSAGE 一致）。 */
export const DAILY_QUOTA_MESSAGE = '今天的额度用完了，明天再来吧。';

/**
 * 这个用户今天是否已超额（issue #77 的 worker 兜底检查）。
 *
 * 没配 `dailyTokenBudgetPerUser` 时不限制（返回 false）——
 * 这样老的调用方和单测不需要跟着改，只受全站总闸约束。
 * 读 redis 失败按「没超」处理：额度检查挂掉不该把正常任务判失败。
 */
async function userQuotaExceeded(redis: RedisClient, userId: number, limit?: number): Promise<boolean> {
  if (limit === undefined || limit <= 0) return false;
  // 老版本 RedisClient（单测里的假实现）可能还没有 getTokensForUser：当成没超。
  const read = (redis as { getTokensForUser?: (date: string, id: number) => Promise<number> }).getTokensForUser;
  if (typeof read !== 'function') return false;
  try {
    return (await read.call(redis, tokenDate(), userId)) >= limit;
  } catch {
    return false;
  }
}

export interface LifecycleResult {
  /**
   * aborted = worker 自己中止（断线/退出）：不写终态、不 ack，任务停在 running，
   * 由 broker 重投后的 redelivered 接管重做。
   */
  outcome: 'done' | 'failed' | 'canceled' | 'retry' | 'skipped' | 'aborted';
  reason?: string;
  url?: string | null;
}

const urlFor = (filesBaseUrl: string, taskId: string): string => `${filesBaseUrl}/${taskId}/`;

/**
 * 读一次 sandbox cgroup 采样（issue #110 第 2 步），**任何失败都返回 null**。
 *
 * 这个方法跑在任务的正常路径与收尾路径上：沙箱已经崩了、老驱动没有 sampleUsage、
 * cgroup 文件不存在（老内核）——都只是「这次没采到」，绝不能把任务判失败。
 */
async function sampleUsageSafely(
  sandbox: { sampleUsage?(): Promise<SandboxSample> },
  taskId: string,
  logger: { warn(msg: string): void },
): Promise<SandboxSample | null> {
  if (typeof sandbox.sampleUsage !== 'function') return null;
  try {
    return await sandbox.sampleUsage();
  } catch (e) {
    logger.warn(`任务 ${taskId} 读取沙箱占用失败（记为 null，不影响任务）：${(e as Error).message}`);
    return null;
  }
}

export function createLifecycle(deps: LifecycleDeps) {
  const logger = deps.logger ?? { info() {}, warn() {}, error() {} };
  /**
   * 容量闸门（issue #109）是**进程级**的：同一个 worker 里同时等容量的任务共用一条泳道，
   * 只有队首能尝试建沙箱，先来先做。放在 createLifecycle 外面会让每个 lifecycle 各排各的队。
   */
  const capacityGate = new CapacityGate();
  const capacitySleep =
    deps.capacity.sleep ??
    ((ms: number) => new Promise<void>((resolve) => {
      setTimeout(resolve, ms);
    }));
  /**
   * 重活令牌器（issue：沙箱只在重活时占 CPU 份额）。
   * **开关默认关闭**（`deps.heavyTokens` 不传），此时 ops 的 withOp 完全跳过闸门，
   * 行为与接入前一字不差。打开后拿不到令牌也照旧执行（降级，不卡任务）。
   */
  const ops = createOpsRecorder(deps.db, logger, deps.heavyTokens);

  /** 处理一条投递：所有 ack 都发生在「业务状态已经落库」之后。 */
  const handle = async (delivery: Delivery): Promise<LifecycleResult> => {
    const { message, raw } = delivery;
    const { taskId } = message;
    const ack = (): void => delivery.ack();

    // 中止信号**在本条消息开头捕获一次**（issue #24）。
    // 不能每次判断都重新 deps.getSignal()：main.ts 断线时 abort 老 controller，
    // 3 秒后 resetAbort() 换成新的（未中止）controller。若异常在这之后才回到 catch，
    // 重新取 signal 会读到「新的、没被中止的」那个，abort 就被误判成普通失败 → requeue + publishRetry，
    // 把一次断线变成一次重试（正是 #15 那类 bug）。捕获到的 signal 一旦 abort 就永久 aborted。
    const signal = deps.getSignal?.();

    // 1. 幂等：终态直接 ack 跳过。
    if (await deps.db.isTerminal(taskId)) {
      logger.info(`任务 ${taskId} 已是终态，跳过`);
      ack();
      return { outcome: 'skipped', reason: 'terminal' };
    }
    const task = await deps.db.getTask(taskId);
    if (!task) {
      logger.warn(`任务 ${taskId} 在数据库里不存在，丢弃这条消息`);
      ack();
      return { outcome: 'skipped', reason: 'not-found' };
    }

    // 2. 抢 running：
    //    - redelivered（broker 重投 = 上一个 worker 崩了没 ack）：允许接管停在 running 的任务，
    //      否则重启后就永远跳过、任务卡死在 running（CONTRACTS §3 要求「从这一轮开头重做」）。
    //    - 普通投递：只有 queued 能抢，重复投递的并发消费者在这里拿不到就跳过。
    //    - 重投接管要把 attempt 加一（bumpOnTakeover）：让崩溃重跑也消耗重试额度，
    //      否则 worker 反复崩会无限重跑、无限烧 token（2026-12-06 崩溃实验）。
    const takeover = delivery.redelivered;
    if (!(await deps.db.markRunning(taskId, {
      allowTakeover: takeover,
      attempt: message.attempt,
      ...(takeover ? { bumpOnTakeover: true } : {}),
    }))) {
      logger.info(`任务 ${taskId} 已被其他消费者接手，跳过`);
      ack();
      return { outcome: 'skipped', reason: 'not-queued' };
    }

    // 接管后的 attempt 是「这一次是第几次」，超过 MAX_TASK_ATTEMPTS 就停止重跑。
    // 必须重新读一次库（markRunning 的返回值只说抢到没抢到，不给新 attempt）。
    // 读库失败按「没超」处理：统计读不到不该把任务直接判死。
    let attemptNow = message.attempt;
    if (takeover) {
      try {
        const refreshed = await deps.db.getTask(taskId);
        if (refreshed) attemptNow = refreshed.attempt;
      } catch (e) {
        logger.warn(`任务 ${taskId} 重投后读 attempt 失败（按消息里的 ${message.attempt} 继续）：${(e as Error).message}`);
      }
      if (takeoverExceedsAttempts(attemptNow)) {
        logger.warn(
          `任务 ${taskId} 已被 broker 重投接管 ${attemptNow} 次（上限 ${MAX_TASK_ATTEMPTS}），停止重跑并判 failed`,
        );
        const progress = createProgressEmitter(taskId, {
          publishProgress: (e) => deps.redis.publishProgress(e),
        });
        await progress.error(REDELIVERY_EXCEEDED_TEXT);
        await finish(task, 'failed', { summary: '', error: REDELIVERY_EXCEEDED_TEXT, url: null });
        await progress.done('failed', null);
        ack();
        return { outcome: 'failed', reason: 'redelivery-exceeded' };
      }
      logger.info(
        `任务 ${taskId} 是 broker 重投（上一个 worker 未 ack），接管并从这一轮开头重做（第 ${attemptNow}/${MAX_TASK_ATTEMPTS} 次执行）`,
      );
    }

    const progress = createProgressEmitter(taskId, {
      publishProgress: (e) => deps.redis.publishProgress(e),
    });
    await progress.status('running');

    let sandbox: Sandbox | null = null;
    /** 用户取消的即时信号：打断正在进行的 LLM 请求 / 工具，不只是等下一轮检查。 */
    const cancelCtl = new AbortController();
    let cancelDestroyStarted = false;
    let cancelWatch: ReturnType<typeof setInterval> | undefined;
    const startCancelWatch = (): void => {
      cancelWatch = setInterval(() => {
        void deps.redis.isCanceled(taskId).then((canceled) => {
          if (!canceled || cancelCtl.signal.aborted) return;
          cancelCtl.abort();
          if (sandbox && !cancelDestroyStarted) {
            cancelDestroyStarted = true;
            // 正在跑的 exec 只有把沙箱销毁才会真正断开（kubectl exec 本身不杀远端进程）。
            void sandbox.destroy().catch((e: unknown) => {
              logger.warn(`任务 ${taskId} 取消时销毁沙箱失败：${(e as Error).message}`);
            });
          }
        }).catch(() => {
          // Redis 抖动不影响任务；下一轮 agent 检查还会再查一次
        });
      }, 1000);
    };
    /**
     * 3.12.0 检查点：把当前工作区归档到 src/<会话ID>.tar.gz（与成功结束时同一个对象）。
     * 用在三处：执行中定期保存（worker 崩溃 / Pod 被删后重投接管能从这里恢复）、
     * 没有产物时、验收没过时（用户回复「继续」能接着做）。失败只记 warn，绝不影响任务结局。
     */
    const checkpoint = async (why: string): Promise<boolean> => {
      if (!sandbox || cancelCtl.signal.aborted) return false;
      try {
        const src = await deps.store.uploadSourceArchive(sandbox, { conversationId: task.conversationId });
        logger.info(`任务 ${taskId} 已保存检查点（${why}，${src.size} 字节）`);
        return true;
      } catch (e) {
        logger.warn(`任务 ${taskId} 保存检查点失败（${why}）：${(e as Error).message}`);
        return false;
      }
    };
    let result: RunAgentResult | null = null;
    /** issue #110：三个采样点（agent 前 / 验收前 / 结束前），读不到就是 null。 */
    let usageStart: SandboxSample | null = null;
    let usageVerifyStart: SandboxSample | null = null;
    /**
     * issue #110：按环节计时的起点。默认是抢到 running 的时刻；
     * 如果中间因为容量不足让回过 queued（issue #109），拿到沙箱后要重新计 ——
     * 等容量的时间不算「执行」，否则 wall time 会被排队时间污染。
     */
    let startedAt = Date.now();

    /**
     * 写终态前先做最后一次 cgroup 采样（t2），合成按环节的实测占用（issue #110 第 2 步）。
     *
     * 采样与落库**都不能影响任务结局**：sampleUsageSafely 已经吞掉所有异常，
     * 合成是纯计算。定义放在 handle 最前面：额度兜底那条路径也要经过它。
     */
    const finishWithUsage = async (
      target: TaskRow,
      status: 'done' | 'failed' | 'canceled',
      opts: Parameters<typeof finish>[2],
    ): Promise<void> => {
      const end = sandbox ? await sampleUsageSafely(sandbox, target.id, logger) : null;
      const sandboxUsage = buildSandboxUsage({
        start: usageStart,
        verifyStart: usageVerifyStart,
        end,
        wallMs: Date.now() - startedAt,
      });
      await finish(target, status, { ...opts, sandboxUsage });
    };

    // issue #77 的兜底：api 在提交时已经拦过用户超额，但任务可能已经在队列里等了一会儿，
    // 这期间额度被同一用户的其他任务用完了。这里只拒**这个用户**的任务（写 failed），
    // 绝不暂停消费者、不影响其他用户 —— 全站总闸才由 main.ts 的预算循环负责。
    // 额度优先读该用户的覆盖（users.daily_token_budget，按用户限制）；没设置才回落全站默认。
    // 读库失败按「没设置」处理并留日志：兜底检查挂掉不该把正常任务判失败。
    let userLimit = deps.dailyTokenBudgetPerUser;
    if (typeof deps.db.getUserDailyTokenBudget === 'function') {
      try {
        userLimit = (await deps.db.getUserDailyTokenBudget(task.userId)) ?? deps.dailyTokenBudgetPerUser;
      } catch {
        logger.warn(`读取用户 ${task.userId} 的每日额度覆盖失败，按全站默认处理`);
      }
    }
    const quota = await userQuotaExceeded(deps.redis, task.userId, userLimit);
    if (quota) {
      logger.info(`任务 ${taskId} 因用户 ${task.userId} 当日额度用完被拒（兜底）`);
      await progress.error(DAILY_QUOTA_MESSAGE);
      await finishWithUsage(task, 'failed', { summary: DAILY_QUOTA_MESSAGE, error: DAILY_QUOTA_MESSAGE, url: null });
      await progress.done('failed', null);
      ack();
      return { outcome: 'failed', reason: 'daily-quota' };
    }

    // 3.15.9 模型熔断：额度耗尽 / key 失效期间，不建沙箱、不调模型，任务原样放回队列，
    // 30 秒后（retry 队列的 TTL）再来问一次。这样回队**不消耗**重试次数（attempt 不变）。
    let breakerProbe = false;
    if (deps.llmBreaker) {
      const decision = await deps.llmBreaker.check();
      if (!decision.allow) {
        const pausedSince = message.pausedSince ?? Date.now();
        const maxPause = deps.llmBreakerMaxPauseMs ?? LLM_BREAKER_MAX_PAUSE_MS;
        if (Date.now() - pausedSince > maxPause) {
          const text = llmPauseExpiredText(decision.reason, message.resume === true);
          logger.warn(`任务 ${taskId} 因模型熔断暂停超过 ${Math.round(maxPause / 60_000)} 分钟，判失败`);
          await progress.error(truncate(text, 80));
          await finishWithUsage(task, 'failed', { summary: text, error: text, url: null });
          await progress.done('failed', null);
          ack();
          return { outcome: 'failed', reason: 'llm-breaker-expired' };
        }
        // 只在第一次暂停时说一句，之后每 30 秒回队都不再刷进度
        if (message.pausedSince === undefined) await progress.step(llmPausedText(decision.reason));
        logger.info(`任务 ${taskId} 遇到模型熔断（${decision.reason}），放回队列，约 ${Math.round(decision.retryInMs / 1000)}s 后熔断器再放行`);
        await deps.db.requeueTask(taskId);
        await deps.queue.publishRetry({ ...message, pausedSince }, { 'x-retry-reason': 'llm-breaker' });
        ack();
        return { outcome: 'retry', reason: 'llm-breaker' };
      }
      breakerProbe = decision.probe;
      if (breakerProbe) await progress.log('AI 服务之前不可用，本任务作为恢复探测先行执行');
    }

    /** 是否因为容量不足把任务让回过 queued（决定拿到沙箱后要不要重新抢 running）。 */
    let requeuedForCapacity = false;
    /** issue #141：排水只提示一次，避免每轮退避都刷一条进度。 */
    let drainedNotified = false;
    try {
      startCancelWatch();
      // 3. 建沙箱（issue #109：容量不足时**原地等**，不 ack、不退回队尾）
      //    onProgress 只在慢启动时被调用（issue #66：线上首次拉沙箱镜像要几分钟）。
      //    用 step 发出去，前端时间线上就是一行「首次准备运行环境，正在下载沙箱镜像…」，
      //    不会因为重复的 status 事件被误判成一次重试。
      const created = await createWithCapacityWait({
        lane: queueForType(task.type),
        orderId: task.id,
        gate: capacityGate,
        create: () =>
          createSandboxTracked(deps.driver, deps.sandboxFailures, {
            taskId,
            profile: profileFor(task.type),
            taskType: task.type,
            onProgress: (message) => void progress.step(message),
          }),
        // 断线（signal）与优雅退出（stopping）都不能继续等：消息不 ack，重启后重投。
        isAborted: () => signal?.aborted === true || deps.isStopping?.() === true,
        isCanceled: () => deps.redis.isCanceled(taskId),
        sleep: capacitySleep,
        now: deps.capacity.now ?? Date.now,
        ...(deps.capacity.random ? { random: deps.capacity.random } : {}),
        baseDelayMs: deps.capacity.baseDelayMs,
        maxDelayMs: deps.capacity.maxDelayMs,
        maxWaitMs: deps.capacity.maxWaitMs,
        onWait: async () => {
          requeuedForCapacity = true;
          // 放回 queued（started_at 一起清空）：/api/tasks/:id/queue 只统计 status='queued'，
          // 前端也据此显示「排队中 · 前面还有 N 个任务」——等待期间位置对用户可见（issue #109 第 3 条）。
          await deps.db.requeueTask(taskId);
          await progress.step(CAPACITY_WAITING_TEXT);
        },
        onAcquired: async ({ waitedMs }) => {
          // 只留一条 log，不再发第二个 running 状态事件（前端会当成一次重试）
          await progress.log(`前面的任务已释放资源，等待 ${Math.max(1, Math.round(waitedMs / 1000))} 秒后开始执行`);
        },
        // issue #141：被 render 的排水压住时，别一声不吭 —— 用户会以为卡住了。
        // 只在状态变化时说一次（每轮退避都说会把进度日志刷满）。
        onDrained: async ({ by, sinceMs }) => {
          if (drainedNotified) return;
          drainedNotified = true;
          await progress.step(DRAIN_WAITING_TEXT);
          logger.info(
            `任务 ${taskId} 暂停建沙箱：${by} 正在等容量（排水 ${Math.round(sinceMs / 1000)}s），把空位让给它`,
          );
        },
        // issue #141：排水结束（拿到容量 / 超时 / 放弃）要能看出来 —— 日志 + 进度。
        onDrainEnd: async ({ reason, sinceMs }) => {
          const seconds = Math.round(sinceMs / 1000);
          const text =
            reason === 'acquired'
              ? `视频渲染已拿到沙箱，排水结束（持续 ${seconds}s），其他任务恢复`
              : reason === 'timeout'
                ? `排水超时（${seconds}s），其他任务恢复建沙箱；视频继续排队`
                : `排水提前结束（${seconds}s，原因：${reason}）`;
          logger.info(text);
          await progress.log(text);
        },
      });

      if (!created.ok) {
        if (created.reason === 'error') throw created.error;
        // 等满上限（默认 30 分钟）还是没有容量：退回原来的流程 —— 放回队列 + 发到 retry 队列，
        // 让它在 TTL 之后重新排队。这一步一定会丢位置，所以只在「等了很久」时才走。
        await progress.log(
          `等了 ${Math.round(created.waitedMs / 60_000)} 分钟仍没有沙箱容量（${truncate(created.error.message, 200)}），放回队列稍后再试`,
        );
        await deps.db.requeueTask(taskId);
        await deps.queue.publishRetry({ ...message, attempt: message.attempt }, { 'x-retry-reason': 'capacity' });
        ack();
        return { outcome: 'retry', reason: 'capacity' };
      }

      sandbox = created.value;
      if (requeuedForCapacity) {
        // 等容量期间任务在库里是 queued，现在要重新抢回来才能继续执行。
        // 不能用 allowTakeover：如果期间已经被别的 worker 接手（running），说明不该再由我们跑。
        if (!(await deps.db.markRunning(taskId, { attempt: message.attempt }))) {
          logger.info(`任务 ${taskId} 在等待容量期间已被取消或被其他消费者接手，跳过`);
          ack();
          return { outcome: 'skipped', reason: 'not-queued' };
        }
        // issue #110：wall time 从真正开始执行算起（不含等容量）
        startedAt = Date.now();
      }
      const restored = await deps.store.restoreSourceArchive(sandbox, { conversationId: task.conversationId });
      if (restored) await progress.log(takeover ? '已从检查点恢复中断前的工作区' : '已从 src 恢复上一轮的源码');

      // issue #32：给 review_diff 准备一个基线快照（在 /tmp，不进 /workspace）。
      //
      // 为什么必须在**这里**做：沙箱的 /workspace 是空目录、不是 git 仓库，agent 从零写文件。
      // review_diff 要能看出「这一轮改了什么」，就得有一个「agent 动手之前」的提交作为 base。
      // 恢复上一轮源码之后做，正好把「上一轮的成果」算进基线 —— 这一轮新写的才算改动。
      //
      // **失败绝不影响任务**：沙箱里没有 git / 权限不对都只是「这次没有基线」，
      // review_diff 会照常返回「不是 git 仓库」，与没接这个能力时一致。
      const baseline = await prepareReviewBaseline(sandbox, { workTree: WORKSPACE })
        .catch((e: Error) => ({ ok: false as const, reason: e.message }));
      if (baseline.ok) {
        logger.info(`任务 ${taskId} 已建立 review_diff 基线快照`);
      } else {
        logger.warn(`任务 ${taskId} 建立 review_diff 基线失败（工具仍可用，只是看不到改动）：${baseline.reason}`);
      }

      // issue #110 第 2 步：t0 —— agent 开始前的 cgroup 采样基线。
      // 这一步只读两个文件；失败按「读不到」处理（绝不打断任务）。
      usageStart = await sampleUsageSafely(sandbox, taskId, logger);

      const userProfile = await loadTaskUserProfile(deps.db, {
        userId: task.userId,
        conversationId: task.conversationId,
      }).catch((e: Error) => {
        // 读画像失败不该让任务失败：记忆是增强项
        logger.warn(`任务 ${taskId} 读取用户画像失败（继续执行）：${e.message}`);
        return null;
      });
      // issue #82 第 5 条：任务开始时也注入同一段「关于这个用户」（只读，不在任务里写记忆）。
      const systemPrompt = systemPromptWithUserProfile(task.type, userProfile);

      // issue #81：把上一轮的记忆交给 agent。
      //   notes   —— 从恢复出来的工作区里读 .fcloud/NOTES.md（传下去之后不再重读）
      //   handoff —— 同一会话最近一个已结束任务存下的交接摘要（MySQL tasks.handoff）
      // 两者都是可选增强：读不到就当没有，绝不能让任务失败。
      const notes = await readNotesFromSandbox(sandbox);
      if (hasNotesContent(notes)) await progress.log('已读到上一轮的工程笔记（.fcloud/NOTES.md）');
      // 交接摘要是可选增强：查库失败（含老版本 Db 实现没这个方法）就当没有，
      // 不能因为它把整条任务打成 retry。
      const handoff = await loadPreviousHandoff(deps.db, task.conversationId, taskId);
      if (handoff) await progress.log('已带上上一轮的交接摘要');

      // 3.7.0：用户在这个会话里上传的文件 → /workspace/.fcloud/uploads/（失败只少放，不影响任务）
      const staged = await loadAndStageUploads(deps, sandbox, taskId, logger);
      if (staged.length) await progress.log(`已放入 ${staged.length} 个上传文件`);
      // 3.11.0：Office / PDF 上传文件 → 页面图 + 格式说明，agent 能看到模板原样
      const templates: TemplatePrep[] = staged.length
        ? await prepareTemplates({ sandbox, staged, warn: (m) => logger.warn(`任务 ${taskId} ${m}`) })
        : [];
      if (templates.length) await progress.log(`已为 ${templates.length} 个文件生成页面图和格式说明`);
      const canViewUploads = hasImageUpload(staged) || hasTemplatePages(templates);

      const history = historyToChatMessages(await deps.db.getHistory(taskId));
      const required = requiredArtifactFor(task.type);
      result = await runAgent({
        taskId,
        taskType: task.type,
        // issue #114 审查意见：render_video 只给视频任务，其余类型保持 6 个通用工具。
        tools: toolsForTask(task.type, { viewImage: canViewUploads }),
        prompt: `${task.prompt}${uploadsPromptSection(staged)}${templatePromptSection(templates, task.type)}${takeover && restored ? TAKEOVER_PROMPT_NOTE : !takeover && restored && message.resume ? RESUME_PROMPT_NOTE : ''}`,
        history,
        notes,
        handoff: handoff ?? undefined,
        sandbox,
        llm: deps.llm,
        // #85 的「关于这个用户」已含在 systemPrompt 里；#81 的笔记要求由它内部调用的 systemPromptForTask 追加
        systemPrompt,
        maxTurns: deps.agent.maxTurns,
        maxTokens: deps.agent.maxTokens,
        maxDurationMs: deps.agent.maxDurationMs,
        // 3.12.0：时间感知 + 抢救 + 检查点（见 loop.ts FIRST_DRAFT_AT / RESCUE_INSTRUCTION / onCheckpoint）
        hasDeliverable: required.test,
        rescueMs: deps.agent.rescueMs ?? 0,
        onCheckpoint: () => checkpoint('定期检查点').then(() => undefined),
        contextWindow: deps.agent.contextWindow,
        maxOutputTokens: deps.agent.maxOutputTokens,
        webSearch: deps.webSearch,
        artifactDir: ARTIFACT_DIR,
        signal,
        cancelSignal: cancelCtl.signal,
        onEvent: (e) => void progress.fromAgent(e),
        isCanceled: () => deps.redis.isCanceled(taskId),
        // issue #115：exec 工具耗时 >5s 时补记一行 exec_heavy（recordOp 内部不抛）
        recordOp: (op) => ops.recordOp({ ...op, taskId }),
        // issue #114：render_video 用它记 render_video 这一段（前后各采一次 cgroup，写 task_ops）
        withOp: (input, fn) => ops.withOp({ onQueueWait: () => void progress.step(HEAVY_WAITING_TEXT), ...input, taskId, sandbox: sandbox! }, fn),
        log: (m) => logger.info(m),
      });

      // 中止优先：worker 自己中止（断线/退出）时不写任何终态、不 ack，
      // 任务停在 running，由 broker 重投后的 redelivered 接管（见文件头注释）。
      if (result.stopReason === 'aborted' || signal?.aborted) {
        return abortOutcome(task, result.summary);
      }

      // 用户取消也要在 markVerifying 之前判定，否则前端会看到状态闪一下 verifying。
      if (result.stopReason === 'canceled') {
        await finishWithUsage(task, 'canceled', { summary: '任务已取消。', url: null });
        await progress.done('canceled', null);
        ack();
        return { outcome: 'canceled' };
      }

      // 4. verifying：真浏览器验收（issue #40）
      // 注意「什么算产物」按任务类型区分（issue #32）：
      //   site / slides → 必须有 index.html（站点入口）
      //   video        → 必须有 .mp4
      await deps.db.markVerifying(taskId);
      await progress.status('verifying');

      // issue #110 第 2 步：t1 —— 开始验收前。
      // 这一点的累计值减去 t0 = agent 阶段的 CPU（写代码、等模型）。
      usageVerifyStart = await sampleUsageSafely(sandbox, taskId, logger);

      let verifyReport: BrowserVerifyReport | null = null;
      let fixRounds = 0;
      // slides 只允许一轮版式修复；其他类型的验收修复上限保持 2 轮。
      const maxFixRounds = task.type === 'slides' ? SLIDES_MAX_FIX_ROUNDS : MAX_FIX_ROUNDS;
      // 审查意见：修复轮的 token 不能被覆盖。第一轮 + 每轮修复的 usage 都要累加，
      // 否则用量统计只记最后一轮（少算一整轮 agent 的消耗）。
      const usage = { ...result.usage };
      const addUsage = (u: RunAgentResult['usage']): void => {
        usage.promptTokens += u.promptTokens;
        usage.completionTokens += u.completionTokens;
        usage.cachedTokens = (usage.cachedTokens ?? 0) + (u.cachedTokens ?? 0);
      };

      // 最多 2 轮：验收不过 → 把报告喂回 agent 修 → 再验收（issue #40 第 2 条）
      for (;;) {
        const hasRequired = required.test(result.files);
        if (!hasRequired) {
          // 产物压根没有：算基础设施级的失败，不喂回修（没东西可改）
          const reason = `产物目录 ${ARTIFACT_DIR} 里没有 ${required.label}（实际 ${result.files.length} 个文件）`;
          // 3.12.0：失败也保存进度（工作区归档 + 交接摘要），用户回复「继续」时从断点接着做，而不是从头再来。
          const saved = await checkpoint('没有产物，保存进度');
          const failure = describeMissingArtifact({ reason, label: required.label, stopReason: result.stopReason, saved });
          await progress.error(failure.error);
          await progress.log(`${reason}；实际文件：${result.files.slice(0, 20).join(', ') || '（空）'}`);
          await finishWithUsage(task, 'failed', {
            summary: failure.summary || result.summary,
            error: failure.error,
            url: null,
            tokens: usage,
            ...(result.handoff ? { handoff: result.handoff } : {}),
          });
          await progress.done('failed', null);
          ack();
          return { outcome: 'failed', reason };
        }

        verifyReport = await runVerification(task, sandbox, result, progress);
        // 3.10.0 视觉验收：网站任务把截图交给模型看一眼，找程序查不出的显示问题
        if (task.type === 'site' && !verifyReport.infra) {
          const started = Date.now();
          const visual = await runVisualReview({ llm: deps.llm, prompt: task.prompt, viewports: verifyReport.viewports, signal, tag: taskId });
          addUsage(visual.usage);
          if (visual.check) {
            const checks = [...verifyReport.checks, visual.check];
            verifyReport = { ...verifyReport, checks, ...summarize(checks) };
            void progress.fromAgent({
              v: 1, taskId, seq: 0, ts: new Date().toISOString(), kind: 'tool',
              data: { name: visual.check.name, summary: truncate(visual.check.detail ?? '', 200), ok: visual.check.ok, durationMs: Date.now() - started },
            });
            logger.info(`视觉检查 ${taskId}：blocking=${visual.blocking.length} minor=${visual.minor.length}`);
          } else {
            logger.info(`视觉检查跳过 ${taskId}：${visual.skipped ?? ''}`);
          }
        }
        // 3.11.0 模板格式对比：用户给了模板时，成品的纸张 / 页边距 / 默认字体 / 样式 / 母版要和模板一致
        if (templates.length && !verifyReport.infra && (task.type === 'docx' || task.type === 'xlsx' || task.type === 'slides')) {
          // 3.13：每个成品都和对应的模板比（以前只比第一个），上限与逐个验收一致
          const outFiles = task.type === 'slides'
            ? [findPptxFile(result.files)].filter((f): f is string => Boolean(f))
            : findFilesOfKind(result.files, task.type).slice(0, MAX_VERIFY_FILES);
          const tplChecks = await runTemplateChecks({
            sandbox, preps: templates, taskType: task.type, prompt: task.prompt,
            outputs: outFiles.map((f) => `${ARTIFACT_DIR}/${f}`),
          });
          if (tplChecks.length) {
            const checks = [...verifyReport.checks, ...tplChecks];
            verifyReport = { ...verifyReport, checks, ...summarize(checks) };
            for (const check of tplChecks) {
              void progress.fromAgent({
                v: 1, taskId, seq: 0, ts: new Date().toISOString(), kind: 'tool',
                data: { name: check.name, summary: truncate(check.detail ?? '', 200), ok: check.ok, durationMs: 0 },
              });
            }
            logger.info(`模板对比 ${taskId}：${tplChecks.length}/${outFiles.length} 个成品，未通过 ${tplChecks.filter((c) => !c.ok).length}`);
          }
        }
        // infra=true：验收工具坏了，不喂回修也不判 failed，直接按 done 收尾（审查意见）
        if (verifyReport.infra) {
          await progress.log(`这次没能自动验收（${verifyReport.summary}），任务照常完成`);
          break;
        }
        if (verifyReport.ok || fixRounds >= maxFixRounds) break;

        // 不通过：把要点喂回 agent 修（不塞原始输出）
        fixRounds += 1;
        await progress.log(`验收没通过，让 agent 修（第 ${fixRounds}/${maxFixRounds} 轮）：${verifyReport.summary}`);

        // issue #81 第 3 条：把验收问题并进工程笔记的「已知问题与下一步」。
        // 由程序确定性写入而不是指望模型顺手记：修复轮收到的是 buildFixPrompt，
        // 它未必会更新笔记；而「验收出过什么问题」恰恰是下一轮最该知道的。
        // 读不到笔记就以空串开始（只写这一节），写失败只记一条 warn。
        const currentNotes = await readNotesFromSandbox(sandbox);
        const merged = alreadyHasFixIssues(currentNotes, fixRounds)
          ? currentNotes
          : mergeFixIssues(currentNotes, verifyReport.checks, { round: fixRounds });
        const wrote = await writeNotesToSandbox(sandbox, merged);
        if (!wrote) await progress.log('验收问题没能写进工程笔记（不影响本次修复）');

        result = await runAgent({
          taskId,
          taskType: task.type,
          // 修复轮同样按类型给工具（视频任务这一轮可能重渲）
          tools: toolsForTask(task.type, {
            viewImage: canViewUploads || verifyReport.checks.some((c) => c.name === VISUAL_CHECK_NAME && !c.ok),
          }),
          prompt: buildFixPrompt(verifyReport),
          history: historyToChatMessages(await deps.db.getHistory(taskId)),
          // 修复轮同样带上记忆：模型改的正是「上一轮/上一段」留下的工程
          notes: merged,
          handoff: result.handoff ?? handoff ?? undefined,
          sandbox,
          llm: deps.llm,
          // 修复轮沿用同一个 systemPrompt（用户画像 + 笔记要求都在里面）
          systemPrompt,
          maxTurns: Math.min(deps.agent.maxTurns, 12),
          maxTokens: deps.agent.maxTokens,
          maxDurationMs: deps.agent.maxDurationMs,
          hasDeliverable: required.test,
          rescueMs: deps.agent.rescueMs ?? 0,
          onCheckpoint: () => checkpoint('定期检查点').then(() => undefined),
          contextWindow: deps.agent.contextWindow,
          maxOutputTokens: deps.agent.maxOutputTokens,
          artifactDir: ARTIFACT_DIR,
          signal,
          cancelSignal: cancelCtl.signal,
          onEvent: (e) => void progress.fromAgent(e),
          isCanceled: () => deps.redis.isCanceled(taskId),
          recordOp: (op) => ops.recordOp({ ...op, taskId }),
          // 修复轮同样可用 render_video（模型可能在这一轮重渲）
          withOp: (input, fn) => ops.withOp({ onQueueWait: () => void progress.step(HEAVY_WAITING_TEXT), ...input, taskId, sandbox: sandbox! }, fn),
          log: (m) => logger.info(m),
        });
        if (result.stopReason === 'aborted' || signal?.aborted) return abortOutcome(task, result.summary);
        // 修复轮的花费也要记进总用量（审查意见：不能只留最后一轮）
        addUsage(result.usage);
        if (result.stopReason === 'canceled') {
          await finishWithUsage(task, 'canceled', { summary: '任务已取消。', url: null });
          await progress.done('canceled', null);
          ack();
          return { outcome: 'canceled' };
        }
      }

      // 3.10.0：只剩视觉问题没修好 → 不判失败（页面能用，只是模型觉得显示有问题）；检查项照样显示未通过
      // 3.11.0：模板格式差异同理（文件能用，只是和模板不完全一样）
      if (verifyReport && !verifyReport.ok && verifyReport.checks.every((c) => c.ok || c.name === VISUAL_CHECK_NAME || c.name === TEMPLATE_CHECK_NAME)) {
        await progress.log(`视觉 / 模板格式问题修了 ${fixRounds} 轮仍没完全解决，任务照常完成：${verifyReport.summary}`);
        verifyReport = { ...verifyReport, ok: true };
      }
      // 验收仍不通过：写 failed，原因用人话（不整段原始输出）
      if (verifyReport && !verifyReport.ok) {
        await progress.error(verifyReport.summary);
        // 3.12.0：验收没过也保存工作区，用户说「继续修」时在这份上面改。
        const saved = await checkpoint('验收未通过，保存进度');
        await finishWithUsage(task, 'failed', {
          summary: saved ? `${result.summary}\n\n（验收没通过，进度已保存：回复「继续」会在现有文件上接着修。）` : result.summary,
          ...(result.handoff ? { handoff: result.handoff } : {}),
          error: verifyReport.summary,
          url: null,
          checks: verifyReport.checks,
          tokens: usage,
        });
        await progress.done('failed', null);
        ack();
        return { outcome: 'failed', reason: verifyReport.summary };
      }

      // 5. 上传 dist/ + 源码；写 artifacts 索引
      //
      // 产物 URL 的口径按类型区分（CONTRACTS §6.1 / issue #44）：
      //   site / slides / video → 目录（<filesBaseUrl>/<taskId>/）
      //   docx / xlsx           → 文件本身（<filesBaseUrl>/<taskId>/<文件名>），可直接下载
      // 注意不要另造前缀：uploadDir 把 dist 里的文件原样传到 <taskId>/<文件名>，
      // nginx 的 /p/<id>/<path> 规则会把路径直接映射到对象 key，多一层目录就对不上了。
      const dirUrl = urlFor(deps.filesBaseUrl, taskId);
      const uploaded = await deps.store.uploadDir(sandbox, { dir: ARTIFACT_DIR, bucket: 'sites', prefix: taskId });
      const officeFile = task.type === 'docx' || task.type === 'xlsx'
        ? findOfficeFile(result.files, task.type)
        : undefined;
      // 3.13 多文件交付：docx / xlsx 任务把 dist 里所有可下载文件都列给前端（以前只有第一个）。
      const deliverables = task.type === 'docx' || task.type === 'xlsx'
        ? listDeliverables(result.files, task.type)
        : [];
      const multiFile = deliverables.length > 1;
      const deliverableKeys = new Map(deliverables.map((d) => [`${taskId}/${d.file}`, d]));
      // slides：.pptx 是主产物；验收阶段生成的同名 .pdf 是第二个下载。
      const pptxFile = task.type === 'slides' ? findPptxFile(result.files) : undefined;
      const pdfFile = pptxFile?.replace(/\.pptx$/i, '.pdf');
      // 视频的产物 URL 也必须是 mp4 文件本身：目录 URL 在 nginx 上是 404，
      // 成果卡的 <video> 播不了（2026-12-04 线上视频任务验收通过但页面放不出来）。
      const videoFile = task.type === 'video' ? findVideoFile(result.files) : undefined;
      let siteUrl = videoFile
        ? fileUrl(deps.filesBaseUrl, taskId, videoFile)
        : pptxFile
          ? fileUrl(deps.filesBaseUrl, taskId, pptxFile)
          : dirUrl;
      const files: TaskResultFile[] = [];
      for (const file of uploaded) {
        // 下载类产物记为自己的 kind；其余按 contentType 归类。
        const isOffice = officeFile !== undefined && file.key === `${taskId}/${officeFile}`;
        const isPptx = pptxFile !== undefined && file.key === `${taskId}/${pptxFile}`;
        const isPdf = pdfFile !== undefined && file.key === `${taskId}/${pdfFile}`;
        const deliverable = deliverableKeys.get(file.key);
        const kind = isOffice
          ? (task.type as 'docx' | 'xlsx')
          : isPptx ? 'pptx'
            : isPdf ? 'pdf'
              : deliverable && deliverable.kind !== 'csv' ? deliverable.kind
                : file.contentType.startsWith('video/') ? 'video' : 'site';
        await deps.db.insertArtifact({
          taskId,
          kind,
          bucket: 'sites',
          objectKey: file.key,
          size: file.size,
          contentType: file.contentType,
        });
        if (isOffice) {
          // 文件本身（对象 key 就是 <taskId>/<文件名>，与 nginx 的路径映射一致）
          siteUrl = fileUrl(deps.filesBaseUrl, taskId, officeFile);
        }
        if (isPptx) {
          siteUrl = fileUrl(deps.filesBaseUrl, taskId, pptxFile);
          files.push({ kind: 'pptx', name: pptxFile, url: siteUrl });
        }
        if (isPdf) {
          files.push({ kind: 'pdf', name: pdfFile, url: fileUrl(deps.filesBaseUrl, taskId, pdfFile) });
        }
      }
      // 3.15.6：PPT 的整份 PDF 预览（不带下载头的副本，挂在 pptx 那条的 pdf 上；失败只是没有翻页预览）
      if (pptxFile) {
        await attachSlidesPreviewPdf({ store: deps.store, db: deps.db, filesBaseUrl: deps.filesBaseUrl, taskId, files, pptxFile, pdfFile, logger });
      }
      // 3.15.2：单个 Word / Excel 也写进 files，预览面板才拿得到它的整份 PDF（以前只有多文件才有 files）。
      if (!multiFile && officeFile) {
        const size = uploaded.find((u) => u.key === `${taskId}/${officeFile}`)?.size;
        if (size !== undefined) {
          files.push({ kind: task.type as 'docx' | 'xlsx', name: officeFile, url: fileUrl(deps.filesBaseUrl, taskId, officeFile), size });
        }
      }
      if (multiFile) {
        const sizes = new Map(uploaded.map((u) => [u.key, u.size]));
        for (const d of deliverables) {
          const size = sizes.get(`${taskId}/${d.file}`);
          if (size === undefined) continue; // 被上传过滤掉的不列
          files.push({ kind: d.kind, name: d.file, url: fileUrl(deps.filesBaseUrl, taskId, d.file), size });
        }
      }
      await progress.fromAgent({
        v: 1,
        taskId,
        seq: 0,
        ts: new Date().toISOString(),
        kind: 'artifact',
        data: {
          kind: officeFile ? (task.type as 'docx' | 'xlsx')
            : pptxFile ? 'pptx'
              : videoFile ? 'video' : 'site',
          url: siteUrl,
        },
      });

      // 5b. 截图作为产物上传：Office 使用 preview.png，其它截图按视口命名。
      // 用 __checks 前缀，避免和 agent 自己的 dist 文件重名。
      const screenshotUrls: string[] = [];
      let previewIndex = 0;
      for (const v of (verifyReport?.viewports ?? []) as FileViewport[]) {
        if (!v.screenshot || v.screenshot.byteLength === 0) continue;
        // 多文件：第一张仍叫 preview.png（老前端只认 screenshots[0]），其后 preview-2.png、preview-3.png…
        previewIndex += 1;
        const screenshotName = officeFile || pptxFile ? (previewIndex === 1 ? 'preview' : `preview-${previewIndex}`) : v.name;
        const objectKey = `${taskId}/__checks/${screenshotName}.png`;
        try {
          await deps.store.put({ bucket: 'sites', objectKey, body: v.screenshot, contentType: 'image/png' });
          await deps.db.insertArtifact({
            taskId,
            kind: 'screenshot',
            bucket: 'sites',
            objectKey,
            size: v.screenshot.byteLength,
            contentType: 'image/png',
          });
          const shotUrl = `${deps.filesBaseUrl}/${objectKey}`;
          screenshotUrls.push(shotUrl);
          // 单文件验收的截图不带 file：归到那个唯一的 Office 文件上
          const shotFile = v.file ?? (!multiFile ? officeFile : undefined);
          if (shotFile) {
            const entry = files.find((f) => f.name === shotFile);
            if (entry) entry.preview = shotUrl;
            // 3.15.0：整份 PDF 一起传，预览面板按文件 tab 翻页看全部内容（失败只是没有翻页预览）
            if (entry && v.pdf && v.pdf.byteLength > 0) {
              const pdfKey = `${taskId}/__checks/${screenshotName}.pdf`;
              try {
                await deps.store.put({ bucket: 'sites', objectKey: pdfKey, body: v.pdf, contentType: 'application/pdf' });
                await deps.db.insertArtifact({
                  taskId, kind: 'screenshot', bucket: 'sites', objectKey: pdfKey, size: v.pdf.byteLength, contentType: 'application/pdf',
                });
                entry.pdf = `${deps.filesBaseUrl}/${pdfKey}`;
              } catch (e) {
                logger.warn(`任务 ${taskId} 预览 PDF 上传失败（${shotFile}）：${(e as Error).message}`);
              }
            }
          }
          await progress.fromAgent({
            v: 1,
            taskId,
            seq: 0,
            ts: new Date().toISOString(),
            kind: 'artifact',
            data: { kind: 'screenshot', url: shotUrl },
          });
        } catch (e) {
          // 截图上传失败不影响任务成功：只是少一张图
          logger.warn(`任务 ${taskId} 截图上传失败（${v.name}）：${(e as Error).message}`);
        }
      }
      // 5c. 多文件「全部下载」：交付文件打成一个 zip（失败只是少一个按钮）
      if (multiFile) {
        const zipFile = await buildDeliverablesZip(sandbox, taskId, files);
        if (zipFile) files.push(zipFile);
        logger.info(`多文件交付 ${taskId}：${files.filter((f) => f.kind !== 'zip').length} 个文件，预览 ${files.filter((f) => f.preview).length} 张${zipFile ? '，已打包 zip' : ''}`);
      }
      try {
        const src = await deps.store.uploadSourceArchive(sandbox, { conversationId: task.conversationId });
        await deps.db.insertArtifact({
          taskId,
          kind: 'src',
          bucket: 'src',
          objectKey: src.key,
          size: src.size,
          contentType: 'application/gzip',
        });
      } catch (e) {
        // 源码归档失败不判任务失败：产物已经能访问，下一轮最多从空目录开始。
        logger.warn(`任务 ${taskId} 源码归档失败：${(e as Error).message}`);
        await progress.log(`源码归档失败（不影响产物）：${(e as Error).message.slice(0, 200)}`);
      }

      // 6. 写终态 + token + assistant 消息（issue #40：验收结果与截图一起写进 task_result）
      //    issue #81：把本轮 agent 最后一份交接摘要存进 tasks.handoff，同会话下一个任务会带上它。
      await finishWithUsage(task, 'done', {
        summary: isInterrupted(result.stopReason)
          ? `${result.summary}\n\n（本次到了执行时限，已交付当前版本，可能还有没完成的部分；回复「继续」会接着完善。）`
          : result.summary,
        url: siteUrl,
        tokens: usage,
        checks: verifyReport?.checks,
        screenshots: screenshotUrls,
        ...(files.length > 0 ? { files } : {}),
        handoff: result.handoff,
      });
      await progress.done('done', siteUrl);
      ack();
      return { outcome: 'done', url: siteUrl };
    } catch (e) {
      const err = e as Error;

      // 最先判断「worker 自己中止」（断线 / 优雅退出）：
      // 不写终态、不 requeue、不 publishRetry、不 ack —— 消息留给 broker 重投，
      // 新 worker 以 redelivered 接管重做。在这里写 canceled/重试都会把状态搞乱
      // （channel 已断时 publishRetry 本身还会抛错）。
      // 判断用上面捕获的 signal，不用 deps.getSignal?.()：重连会换 controller，
      // 重取会读到未中止的新 signal，把这次断线误判成普通失败（issue #24）。
      if (signal?.aborted) {
        return abortOutcome(task, '中止发生在执行异常路径（signal 已 abort）');
      }

      // 容量等待期间进程要退出了（SIGTERM / 重连失败）：与断线一样不 ack、不写终态，
      // 消息留在 broker，新 Pod 起来后重新投递。注意这时的库状态通常是 queued（onWait 让出去的）。
      if (e instanceof CapacityWaitAborted) {
        return abortOutcome(task, '容量等待期间进程中止（不 ack，等 broker 重投）');
      }

      // 用户取消可能在 agent 之外发生（比如恢复源码、等沙箱），这里也认。
      // CapacityWaitCanceled 是等待循环主动发现的（每轮退避查一次 redis）。
      if (e instanceof CapacityWaitCanceled || (await deps.redis.isCanceled(taskId))) {
        await finishWithUsage(task, 'canceled', { summary: '任务已取消。', url: null });
        await progress.done('canceled', null);
        ack();
        return { outcome: 'canceled' };
      }

      // 容量不足不再在这里处理：createWithCapacityWait 已经原地等过（issue #109），
      // 只有「等满上限」才会走到它自己的退回队列分支，不会以 SandboxCapacityError 冒到这里。

      // 3.15.9 致命的模型错误（额度耗尽 / key 失效）：重试无用。
      //   有熔断器：先存检查点，再把任务放回队列（不消耗重试次数）；熔断器已由请求层打开，
      //             之后的任务都在入口排队，恢复后自动接着做。
      //   没有熔断器：直接判失败，不再白跑 3 次。
      const fatal = llmFatalReason(err);
      if (fatal) {
        const saved = await checkpoint('模型不可用，保存进度');
        await progress.log(`模型请求失败（原始）：${truncate(err.message, 500)}`);
        if (deps.llmBreaker) {
          await progress.step(llmPausedText(fatal));
          await deps.db.requeueTask(taskId);
          await deps.queue.publishRetry(
            { ...message, ...(saved ? { resume: true as const } : {}), pausedSince: message.pausedSince ?? Date.now() },
            { 'x-retry-reason': 'llm-breaker' },
          );
          ack();
          return { outcome: 'retry', reason: 'llm-breaker' };
        }
        const text = `${LLM_FATAL_TEXT[fatal]}。${saved ? '进度已保存，恢复后回复「继续」会从断点接着做。' : ''}`;
        await progress.error(truncate(text, 80));
        await finishWithUsage(task, 'failed', { summary: text, error: text, url: null });
        await progress.done('failed', null);
        ack();
        return { outcome: 'failed', reason: `llm-${fatal}` };
      }

      // 其他错误：按 CONTRACTS §3 重试。
      // attempt 是「这是第几次执行」，从 1 开始（api 发 attempt: 1）。
      // 所以判断用**当前** attempt：attempt < 3 → 再发一条 attempt+1 到 retry；attempt = 3 → failed。
      // 一个任务因此最多执行 3 次（attempt 1、2、3）。
      const nextAttempt = message.attempt + 1;
      if (shouldRetry(message.attempt)) {
        // issue #40 第 5 条：error 事件只放一句人话，原始 stderr 进 log 事件。
        await progress.log(`第 ${message.attempt} 次执行失败（原始）：${truncate(err.message, 500)}`);
        await progress.error(
          truncate(`第 ${message.attempt} 次执行失败，将以第 ${nextAttempt} 次重试：${humanizeError(err)}`, 80),
        );
        // 3.15.9：重试前先存一次检查点（沙箱马上要销毁），并在消息里标 resume：
        // 新沙箱恢复工作区后，agent 会被告知「接着做」，而不是从头重写。以前这里最多丢 3 分钟的改动。
        const saved = await checkpoint('出错重试前保存进度');
        // 先放回 queued 再投 retry（与上面 capacity 分支同样的理由）。
        await deps.db.requeueTask(taskId);
        await deps.queue.publishRetry(
          { ...message, attempt: nextAttempt, ...(saved ? { resume: true as const } : {}) },
          { 'x-retry-reason': 'error' },
        );
        ack();
        return { outcome: 'retry', reason: err.message };
      }

      // issue #40 第 5 条：失败时给用户看的是一句人话，原始内容进 log 事件。
      const human = humanizeError(err);
      await progress.log(`执行失败（原始）：${truncate(err.message, 500)}`);
      await progress.error(truncate(`执行失败：${human}`, 80));
      await finishWithUsage(task, 'failed', { summary: '', error: human, url: null });
      await progress.done('failed', null);
      ack();
      return { outcome: 'failed', reason: human };
    } finally {
      if (cancelWatch) clearInterval(cancelWatch);
      // 3.15.9：半开探测任务结束就交还租约（成功时熔断器已经闭合，交还是空操作）
      if (breakerProbe) await deps.llmBreaker?.endProbe();
      if (sandbox) {
        try {
          await sandbox.destroy();
        } catch (e) {
          logger.warn(`任务 ${taskId} 沙箱销毁失败：${(e as Error).message}`);
        }
      }
    }
  };

  /**
   * worker 自己中止时的统一出口：**什么都不做**。
   * 不写终态、不写 assistant 消息、不 DECR running、不 requeue、不 publishRetry、不 ack。
   * 只打一条日志（尽力而为，channel 可能已断）。任务停在 running，等 broker 重投后
   * 由 redelivered 的 worker 接管重做；running 计数由那个 worker 结束时 DECR。
   */
  const abortOutcome = (task: TaskRow, reason: string): LifecycleResult => {
    logger.warn(`任务 ${task.id} 中止（不写终态，留给 broker 重投）：${reason}`);
    return { outcome: 'aborted', reason };
  };

  /** 把交付文件打成 zip 上传到 <taskId>/__checks/all-files.zip；超限 / 出错返回 null。 */
  const buildDeliverablesZip = async (sandbox: Sandbox, taskId: string, files: TaskResultFile[]): Promise<TaskResultFile | null> => {
    const targets = files.filter((f) => f.kind !== 'zip');
    const total = targets.reduce((n, f) => n + (f.size ?? 0), 0);
    if (targets.length < 2 || total > MAX_ZIP_BYTES) return null;
    try {
      const entries: Array<{ name: string; data: Uint8Array }> = [];
      for (const f of targets) {
        entries.push({ name: f.name, data: new Uint8Array(await sandbox.readFile(`${ARTIFACT_DIR}/${f.name}`)) });
      }
      const body = buildZip(entries);
      const objectKey = `${taskId}/__checks/${ZIP_NAME}`;
      await deps.store.put({ bucket: 'sites', objectKey, body, contentType: 'application/zip', contentDisposition: 'attachment' });
      await deps.db.insertArtifact({ taskId, kind: 'site', bucket: 'sites', objectKey, size: body.byteLength, contentType: 'application/zip' });
      return { kind: 'zip', name: ZIP_NAME, url: `${deps.filesBaseUrl}/${objectKey}`, size: body.byteLength };
    } catch (e) {
      logger.warn(`任务 ${taskId} 打包全部文件失败：${(e as Error).message}`);
      return null;
    }
  };

  /**
   * 跑一次验收。site / slides 走真浏览器，video 检查时长与抽样画面。
   * 每一项都发一条 tool 进度事件（name 如 verify.mobile.overflow，summary 是人话）。
   */
  const runVerification = async (
    task: TaskRow,
    sandbox: Sandbox,
    result: RunAgentResult,
    progress: ReturnType<typeof createProgressEmitter>,
  ): Promise<BrowserVerifyReport> => {
    const onProgress = (e: { name: string; summary: string; ok: boolean; durationMs: number }): void => {
      void progress.fromAgent({
        v: 1,
        taskId: task.id,
        seq: 0,
        ts: new Date().toISOString(),
        kind: 'tool',
        data: { name: e.name, summary: truncate(e.summary, 200), ok: e.ok, durationMs: e.durationMs },
      });
    };

    try {
      // issue #115：每个验收步骤前后各采样一次，各写一行 task_ops。
      // withOp 只在 fn 抛错时把错误往下传（这里会被下面的 catch 接住，语义不变），
      // 采样 / 落库失败由它自己吞成 warn —— 验收结果不受影响。
      if (task.type === 'video') {
        const mp4 = findVideoFile(result.files);
        if (!mp4) {
          // requiredArtifactFor 已经拦过这种情况，这里兜底
          return { ok: false, checks: [], viewports: [], summary: '没有可验收的视频文件' };
        }
        return await ops.withOp(
          {
            taskId: task.id,
            onQueueWait: () => void progress.step(HEAVY_WAITING_TEXT),
            kind: 'verify_video',
            sandbox,
            ok: (r) => (r as BrowserVerifyReport).ok,
            detail: (r, e) => verifyFailureDetail(r, e),
          },
          () => runVideoVerify({ sandbox, file: mp4, artifactDir: ARTIFACT_DIR, onProgress }),
        );
      }
      if (task.type === 'docx' || task.type === 'xlsx') {
        const kind: 'docx' | 'xlsx' = task.type;
        // 3.13：dist 里的每个 .docx / .xlsx 都验（以前只验第一个），上限 MAX_VERIFY_FILES。
        // 每个文件单独排一次重活队列：别的任务不会被一个多文件任务整段堵住。
        const all = findFilesOfKind(result.files, kind);
        if (!all.length) {
          // requiredArtifactFor 已经拦过，这里兜底
          return { ok: false, checks: [], viewports: [], summary: `没有可验收的 .${kind} 文件` };
        }
        const targets = all.slice(0, MAX_VERIFY_FILES);
        if (all.length > targets.length) {
          await progress.log(`共有 ${all.length} 个 .${kind} 文件，FinalCheck 逐个验收前 ${targets.length} 个`);
        }
        const entries: Array<{ file: string; report: BrowserVerifyReport }> = [];
        for (const file of targets) {
          let report: BrowserVerifyReport;
          try {
            report = await ops.withOp(
              {
                taskId: task.id,
                onQueueWait: () => void progress.step(HEAVY_WAITING_TEXT),
                kind: 'verify_document',
                sandbox,
                ok: (r) => (r as BrowserVerifyReport).ok,
                detail: (r, e) => verifyFailureDetail(r, e),
              },
              () => runDocumentVerify({
                sandbox,
                file,
                kind,
                artifactDir: ARTIFACT_DIR,
                onProgress,
              }),
            );
          } catch (e) {
            // 单个文件的验收工具出错：只算这个文件 infra，其余照常验
            if (targets.length === 1) throw e;
            await progress.log(`验收 ${file} 时工具出错（原始）：${truncate((e as Error).message, 300)}`);
            report = infraFailureReport(humanizeError(e));
          }
          entries.push({ file, report });
        }
        const merged = mergeDocumentReports(entries);
        const unverified = unverifiedFilesCheck(all, targets.length);
        if (unverified) merged.checks.push(unverified);
        logger.info(`文档验收 ${task.id}：${entries.length}/${all.length} 个 .${kind}，ok=${merged.ok}${merged.infra ? ' infra' : ''}，预览 ${merged.viewports.filter((v) => v.screenshot?.byteLength).length} 张`);
        return merged;
      }
      if (task.type === 'slides') {
        const file = findPptxFile(result.files);
        if (!file) {
          // requiredArtifactFor 已经拦过，这里兜底
          return { ok: false, checks: [], viewports: [], summary: '没有可验收的 .pptx 文件' };
        }
        return await ops.withOp(
          {
            taskId: task.id,
            onQueueWait: () => void progress.step(HEAVY_WAITING_TEXT),
            kind: 'verify_document',
            sandbox,
            ok: (r) => (r as BrowserVerifyReport).ok,
            detail: (r, e) => verifyFailureDetail(r, e),
          },
          () => runSlidesVerify({
            sandbox,
            file,
            prompt: task.prompt,
            artifactDir: ARTIFACT_DIR,
            onProgress,
          }),
        );
      }
      return await ops.withOp(
        {
          taskId: task.id,
          onQueueWait: () => void progress.step(HEAVY_WAITING_TEXT),
          kind: 'verify_browser',
          sandbox,
          ok: (r) => (r as BrowserVerifyReport).ok,
          detail: (r, e) => verifyFailureDetail(r, e),
        },
        () => runBrowserVerify({
          sandbox,
          // 子路径模拟线上 /p/<taskId>/，绝对路径引用会真的 404
          basePath: `/p/${task.id}`,
          page: '/index.html',
          onProgress,
        }),
      );
    } catch (e) {
      // 验收**工具本身**出错（浏览器起不来 / ffprobe 挂了）：不是页面有问题。
      // 按审查意见：不 throw（throw 会被外层当成执行失败 → 整条任务重试 3 次，agent 白跑、白烧 token），
      // 也不喂回 agent 修（它修不了浏览器）；只记一条 log（原始内容），返回一条 verify.infra 让任务照常 done。
      const raw = (e as Error).message;
      await progress.log(`验收工具出错（原始）：${truncate(raw, 500)}`);
      return infraFailureReport(humanizeError(e));
    }
  };

  /** 写终态 + 配套副作用（token、assistant 消息、running 计数）。只在终态时调用一次。 */
  const finish = async (
    task: TaskRow,
    status: 'done' | 'failed' | 'canceled',
    opts: {
      summary: string;
      url: string | null;
      error?: string;
      tokens?: { promptTokens: number; completionTokens: number; cachedTokens?: number };
      /** issue #40：FinalCheck 验收结果，写进 task_result.checks（前端直接用）。 */
      checks?: VerifyCheck[];
      /** issue #40：截图 URL，写进 task_result.screenshots。 */
      screenshots?: string[];
      /** slides：可直接下载的 .pptx / .pdf（写进 task_result.files）。 */
      files?: TaskResultFile[];
      /** issue #81：本轮交接摘要（agent 触发过上下文压缩才有）。 */
      handoff?: string;
      /** issue #110：按环节的沙箱实测占用（读不到的项是 null）。 */
      sandboxUsage?: SandboxUsageRecord;
    },
  ): Promise<void> => {
    const tokensIn = opts.tokens?.promptTokens ?? 0;
    const tokensOut = opts.tokens?.completionTokens ?? 0;
    await deps.db.finishTask({
      taskId: task.id,
      status,
      url: opts.url,
      error: opts.error ?? null,
      tokensIn,
      tokensOut,
      // 没触发压缩就不传，避免把这一行已有的值写成 null
      ...(opts.handoff !== undefined ? { handoff: opts.handoff } : {}),
      // issue #110：读不到的项传 null（不传 = 不动库里已有的值）
      ...(opts.sandboxUsage ? { sandboxUsage: opts.sandboxUsage } : {}),
    });
    // CONTRACTS §6：worker 写 agent 的最终回复（assistant + task_result）。
    await deps.db.insertMessage({
      conversationId: task.conversationId,
      taskId: task.id,
      role: 'assistant',
      content: {
        type: 'task_result',
        taskId: task.id,
        status,
        url: opts.url,
        summary: opts.summary,
        ...(opts.checks && opts.checks.length > 0 ? { checks: opts.checks } : {}),
        ...(opts.screenshots && opts.screenshots.length > 0 ? { screenshots: opts.screenshots } : {}),
        ...(opts.files && opts.files.length > 0 ? { files: opts.files } : {}),
      },
    });
    await deps.db.touchConversation(task.conversationId);
    await deps.redis.decrRunning(task.userId);
    const total = tokensIn + tokensOut;
    if (total > 0) {
      // issue #77：全站与用户两个键都要记。只写全站的话，用户额度永远是 0；
      // 只写用户的话，全站总闸失效。两次写各自失败不影响任务终态。
      await deps.redis.addTokens(tokenDate(), total);
      // 老版本 RedisClient（单测里的假实现）可能还没有 addTokensForUser：跳过即可。
      const addForUser = (deps.redis as {
        addTokensForUser?: (date: string, userId: number, tokens: number) => Promise<number>;
      }).addTokensForUser;
      if (typeof addForUser === 'function') {
        await addForUser.call(deps.redis, tokenDate(), task.userId, total).catch((e: Error) => {
          logger.warn(`任务 ${task.id} 写用户额度失败（不影响终态）：${e.message}`);
        });
      }
    }
  };

  return { handle, finish, ops };
}

function profileFor(type: TaskType): SandboxProfile {
  // Office 验证用 LibreOffice 转 PDF，内存峰值可能超过 build 的 512Mi（issue #110）。
  // slides 也要跑 Impress，同样用 office 规格。
  if (isOfficeTaskType(type) || type === 'slides') return 'office';
  return type === 'video' ? 'render' : 'build';
}

/**
 * 每种任务的产物要求（issue #32）。
 * site / slides 的交付物是能打开的站点，入口必须是 dist/index.html；
 * video 的交付物是视频文件，必须有 .mp4（实测原来一律要求 index.html，视频任务必挂）。
 * docx / xlsx（issue #44）的交付物是单个 Office 文件。
 */
export function requiredArtifactFor(type: TaskType): { label: string; test: (files: string[]) => boolean } {
  if (type === 'video') {
    return { label: '视频文件（.mp4）', test: (files) => files.some((f) => f.toLowerCase().endsWith('.mp4')) };
  }
  if (type === 'docx') {
    return { label: 'Word 文档（.docx）', test: (files) => files.some((f) => f.toLowerCase().endsWith('.docx')) };
  }
  if (type === 'xlsx') {
    return { label: 'Excel 表格（.xlsx）', test: (files) => files.some((f) => f.toLowerCase().endsWith('.xlsx')) };
  }
  if (type === 'slides') {
    return { label: 'PowerPoint 演示文稿（.pptx）', test: (files) => files.some((f) => f.toLowerCase().endsWith('.pptx')) };
  }
  return { label: 'index.html', test: (files) => files.includes('index.html') };
}

/** 找到第一个匹配扩展名的产物（docx / xlsx 的验收与 URL 都要用它）。 */
/** dist 里的 mp4：优先 video.mp4（视频提示词约定的名字），否则取第一个 .mp4。 */
export function findVideoFile(files: string[]): string | undefined {
  const mp4s = files.filter((f) => f.toLowerCase().endsWith('.mp4'));
  return mp4s.find((f) => f === 'video.mp4') ?? mp4s[0];
}

/** dist 里单个文件的公开 URL；子目录各段分别编码，保留 /。 */
export function fileUrl(filesBaseUrl: string, taskId: string, file: string): string {
  return `${filesBaseUrl}/${taskId}/${file.split('/').map(encodeURIComponent).join('/')}`;
}

/** 主文件（task.url 指向它）：自然顺序的第一个；3.13 起验收 / 列表用 findFilesOfKind 取全部。 */
export function findOfficeFile(files: string[], kind: 'docx' | 'xlsx'): string | undefined {
  return findFilesOfKind(files, kind)[0] ?? files.find((f) => f.toLowerCase().endsWith(`.${kind}`));
}

/** dist 里的 .pptx：优先取第一个（提示词要求恰好一个）。 */
export function findPptxFile(files: string[]): string | undefined {
  return files.find((f) => f.toLowerCase().endsWith('.pptx'));
}

export { listArtifactFiles };
