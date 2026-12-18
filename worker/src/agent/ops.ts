// 按工具调用记录重活占用（issue #115）。
//
// 背景：#113 按「agent 阶段 / 验收阶段」记了 CPU，但视频渲染被算进 agent 阶段，
// 截图和转 PDF 也混在一起。要按重量分配「重活令牌」，得知道**每一次重活**各自占多少。
//
// 两种用法：
//   - `withOp(input, fn)`  —— 自动「采样前 → 执行 → 采样后 → 落库」，验收步骤 / render_video 用它；
//   - `recordOp(input)`    —— 已经有了前后采样，只要落库（比如 exec 工具事后补记）。
//
// **采样和落库失败都不能让任务失败**：withOp 把 fn 的异常原样抛出（任务该怎么走还怎么走），
// 只把采样 / 落库的失败吞成一条 warn。recordOp 本身从不抛。
import type { Sandbox, SandboxOomSample } from '@fcloud/shared';
import type { SandboxSample } from '../sandbox/usage.js';
import { cpuMsBetween } from '../sandbox/usage.js';
import type { Db } from '../db/mysql.js';
import { NO_PAUSE, type PauseClock } from '../queue/pause-clock.js';
import { HeavyAbortedError } from '../queue/heavy-token.js';
import { killHeavyProcessGroup } from '../sandbox/process-group.js';

/** 重活的种类（与 db/migrations/007_task_ops.sql 的 ENUM 一致）。 */
export const OP_KINDS = ['verify_browser', 'verify_document', 'verify_video', 'render_video', 'exec_heavy'] as const;
export type OpKind = typeof OP_KINDS[number];

/** exec 命令超过这个耗时就算一次重活（issue #115 第 3 条）。 */
export const EXEC_HEAVY_THRESHOLD_MS = 5_000;
/** exec_heavy 里命令文本的截断长度（issue 第 3 条）。 */
export const EXEC_DETAIL_MAX_CHARS = 200;

/** 一次重活要落库的内容。cpu / mem / wall 都可以是 null（读不到）。 */
export interface RecordOpInput {
  taskId: string;
  kind: OpKind;
  /** 开始前采样；读不到传 null。 */
  start?: SandboxSample | null;
  /** 结束后采样；读不到传 null。 */
  end?: SandboxSample | null;
  /** 这一段的实际耗时（毫秒）。调用方量的挂钟时间。 */
  wallMs?: number | null;
  /** 这一步是否成功（默认 true）。 */
  ok?: boolean;
  /** 附加说明：exec_heavy 的命令文本（自动截断到 200 字）。 */
  detail?: string | null;
  /**
   * 拿重活令牌排队等了多久（毫秒）。
   *
   * **null = 不适用**：开关关闭、或这个 kind 本来就不占令牌（verify_video / exec_heavy）。
   * `0` 是有意义的正样本：申请了、立刻就拿到 —— 统计 P90 时它是要计入的（见迁移 008）。
   */
  tokenWaitMs?: number | null;
  /** 等超时、没拿到令牌就照常执行（降级）。默认 false。 */
  tokenDegraded?: boolean;
  /** 沙箱是否被 OOMKilled（issue #141）；undefined / null = 读不到。 */
  oomKilled?: boolean | null;
  /** 内核 OOM 计数（读不到为 null）。 */
  oomCount?: number | null;
  /** 排水记录（issue #141）：这次重活期间发生过排水时写一行说明。 */
  drain?: string | null;
}

/** 一次重活的实测占用（三项都可能为 null = 读不到）。 */
export interface OpMetrics {
  cpuMs: number | null;
  memPeakBytes: number | null;
  /** 这段自己的内存增量（end.peak - start.peak）；读不到 / 计数器回退时为 null，0 是有效值。 */
  memDeltaBytes: number | null;
  wallMs: number | null;
}

/** withOp 的入参：比 recordOp 少 start / end（由 withOp 自己采），多一个采样来源。 */
export interface WithOpInput {
  taskId: string;
  kind: OpKind;
  /**
   * 采样来源，通常就是当前沙箱。没有 sampleUsage 方法 / 抛错时四项记 null。
   *
   * 2026-12：令牌丢失时要**杀掉沙箱里的重活进程组**（killHeavyProcessGroup 用 exec / readFile），
   * 所以这里必须是真正的 Sandbox；单测里可以传一个只实现了用到的几个方法的假对象。
   */
  sandbox: Sandbox;
  /** 中止信号（worker 断线 / 退出 / 任务取消）：监听它时提前结束 fn。不传 = 不监听。 */
  signal?: AbortSignal;
  /** 这步是否成功；传函数则在 fn 返回后判断（验收步骤用它判断 report.ok）。默认 true。 */
  ok?: boolean | ((result: unknown) => boolean);
  /**
   * 附加说明（写进 task_ops.detail，VARCHAR(200)，自动压成一行并截断）。
   *
   * 传函数时在 fn 之后求值，拿到返回值与产生的异常 —— 验收步骤用它把「为什么失败」写进去：
   *   - 工具抛错（浏览器起不来 / 脚本 exit 1）→ 异常文本；
   *   - 验收跑完但页面不合格 → 第一条 failed check 的 name。
   * 函数本身抛错只 warn，不影响 fn 的结果（统计不能反过来搞坏任务）。
   */
  detail?: string | null | ((result: unknown, error: unknown) => string | null);
  /**
   * 采样结束后回调这次实测值（issue #114：render_video 要把 CPU / 内存峰值 / 耗时写进工具返回值）。
   * 回调抛错只 warn，不影响 fn 的结果与落库。
   */
  onMeasured?: (metrics: OpMetrics) => void;
  /** 排水记录（issue #141）：这次重活期间发生过排水时写一行说明（写进 task_ops.drain）。 */
  drain?: string | null;
  /**
   * 削峰（3.2）：令牌按哪一类重活算。不传 = 用 kind。
   * 例如 preview_frames 落库仍记 exec_heavy，但按 preview_video 的权重拿令牌。
   */
  gateKind?: string;
  /**
   * 3.5.1：重活令牌排队超过 HEAVY_WAIT_NOTIFY_MS 时回调一次（前端显示「等待重活名额…」）。
   * 立刻拿到令牌就不调用，平时不打扰。
   */
  onQueueWait?: () => void;
  /**
   * 2026-12：续约失败、重新申请也没成功、令牌被彻底回收时回调。
   *
   * 调用方（lifecycle）据此中止这一步（kill 进程组），并向 agent 返回
   * 「服务器内存繁忙，这一步被中止，请稍后重试这一步」。
   * 不传 = 只记一条 warn（兼容旧调用方）。
   */
  onTokenLost?: () => void;
}

/** 重活排队多久才提示用户（与模型调用排队同口径：2 秒）。 */
export const HEAVY_WAIT_NOTIFY_MS = 2_000;

/**
 * 重活令牌的接入点（issue：沙箱只在重活时占 CPU 份额）。
 *
 * withOp 在跑 fn 之前申请令牌、跑完之后归还。**开关默认关闭**（不传这个对象 = 完全沿用旧行为）。
 *
 * 2026-12：**拿不到令牌不再放行**。以前的「降级执行」是闸门的后门（额度满了还往里挤），
 * 已删除：acquire 超限抛 HeavyBusyError，由 lifecycle 存检查点后重排任务。
 */
export interface OpsHeavyGate {
  /** 这一类是否要过令牌闸（见 heavy-token 的 DEFAULT_HEAVY_WEIGHTS）。 */
  isHeavy(kind: string): boolean;
  /**
   * 申请令牌；返回 release 函数；null = 这个 kind 不需要令牌。
   * **拿不到就抛重型错误**（不返回 null）。
   *
   * `onLost`：这个租约彻底拿不回来时回调（调用方据此中止重活）。按次传。
   * `taskId`：写进租约，供「单令牌占用超 15 分钟」告警定位到具体任务。
   * `signal`：排队可被打断（任务取消 / worker 退出）。
   */
  acquire(
    kind: string,
    opts?: { onLost?: () => void; taskId?: string; signal?: AbortSignal },
  ): Promise<(() => Promise<void>) | null>;
}

export interface OpsLogger {
  warn(msg: string): void;
  /**
   * 重活排队观测行：`heavy_wait task=<id> kind=<kind> wait_ms=<n> outcome=acquired|degraded`。
   * 压测脚本用它算「重活平均排队时间」和降级次数；不传就不打。
   */
  info?(msg: string): void;
}

export interface OpsRecorder {
  /** 把一次重活的实测占用写进 task_ops。**从不抛**（失败只 warn）。 */
  recordOp(input: RecordOpInput): Promise<void>;
  /**
   * 采样前 → 执行 fn → 采样后 → 落库。fn 的异常原样抛出，采样 / 落库的失败吞成 warn。
   *
   * 2026-12：`fn` 会收到一个 `OpRunContext`，里面有**只中止这一个重活**的 signal
   * （令牌被彻底回收时 abort）与 opId（用来杀进程组）。拿不到令牌就抛 HeavyBusyError，
   * 执行中途令牌丢失就杀进程组并抛 HeavyAbortedError。
   */
  withOp<T>(input: WithOpInput, fn: (ctx: OpRunContext) => Promise<T>): Promise<T>;
}

/** 交给 fn 的运行上下文（2026-12：重活被中止时用来杀进程组）。 */
export interface OpRunContext {
  /** 令牌彻底丢失时 abort；没开令牌闸 / 没丢过时为 null。 */
  signal: AbortSignal | null;
  /** 这次重活的 id（pgid 文件名用它）；没开令牌闸时为 null。 */
  opId: string | null;
}

/**
 * 把命令文本收敛成能存进 VARCHAR(200) 的一行（换行压成空格，超长截断加省略号）。
 */
export function compactCommand(text: string): string {
  const oneLine = text.replace(/\s+/g, ' ').trim();
  return oneLine.length <= EXEC_DETAIL_MAX_CHARS ? oneLine : `${oneLine.slice(0, EXEC_DETAIL_MAX_CHARS - 1)}…`;
}

/**
 * 求一次 withOp 的 detail（可能是固定值、函数或空）。
 *
 * 函数抛错只 warn 并返回 null：统计字段算不出来，不能把一次正常的验收变成失败。
 */
export function resolveDetail(
  detail: WithOpInput['detail'],
  result: unknown,
  error: unknown,
  kind: OpKind,
  logger: OpsLogger,
): string | null {
  if (detail === undefined || detail === null) return null;
  if (typeof detail === 'string') return detail;
  try {
    return detail(result, error);
  } catch (e) {
    logger.warn(`计算 ${kind} 的 detail 失败（记 null，不影响任务）：${(e as Error).message}`);
    return null;
  }
}

/**
 * 这个 exec 是否该记成一条 exec_heavy。
 *
 * 阈值按**实际耗时**判断（issue 第 3 条「命令耗时超过 5 秒」），不看命令内容：
 * `npm run build` 有时 3 秒有时 40 秒，只有实测才有意义。
 */
export function isHeavyExec(wallMs: number, thresholdMs: number = EXEC_HEAVY_THRESHOLD_MS): boolean {
  return Number.isFinite(wallMs) && wallMs > thresholdMs;
}

/**
 * 由两次采样 + 挂钟时间合成一行 task_ops 的数值部分。
 *
 * `memPeakBytes` 是**累计峰值**（cgroup 的 memory.peak，单调不减），`memDeltaBytes` 才是
 * 「这一段自己涨了多少」（迁移 013）。两者不能混用：
 *   - 看「沙箱最高吃多少」用 memPeakBytes；
 *   - 看「这一步（比如浏览器验收）自己用了多少」用 memDeltaBytes。
 * end < start 说明计数器不是同一个沙箱 / 回绕了，按读不到记 null（不写负数）。
 */
export function buildOpMetrics(input: {
  start?: SandboxSample | null;
  end?: SandboxSample | null;
  wallMs?: number | null;
}): OpMetrics {
  return {
    cpuMs: cpuMsBetween(input.start?.cpuUseMicros ?? null, input.end?.cpuUseMicros ?? null),
    memPeakBytes: input.end?.memPeakBytes ?? null,
    memDeltaBytes: memDeltaBetween(input.start?.memPeakBytes ?? null, input.end?.memPeakBytes ?? null),
    wallMs:
      input.wallMs !== null && input.wallMs !== undefined && Number.isFinite(input.wallMs) && input.wallMs >= 0
        ? Math.round(input.wallMs)
        : null,
  };
}

/**
 * 两次 memory.peak 的差（这一段自己涨了多少）。
 *
 * null 的三种情况都是「读不到」而不是 0：
 *   - 任一端没采到；
 *   - end < start（不是同一个沙箱、或计数器被重置）；
 *   - 值不是有限数。
 * `0` 是有效值：读到了，这两次之间内存峰值没再涨。
 */
export function memDeltaBetween(start: number | null, end: number | null): number | null {
  if (start === null || end === null) return null;
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  const delta = end - start;
  if (delta < 0) return null;
  return Math.round(delta);
}

/** 采样一次；失败 / 没有这个方法都返回 null（绝不抛）。 */
async function sampleSafely(
  sandbox: { sampleUsage?(): Promise<SandboxSample> },
  kind: OpKind,
  logger: OpsLogger,
): Promise<SandboxSample | null> {
  if (typeof sandbox.sampleUsage !== 'function') return null;
  try {
    return await sandbox.sampleUsage();
  } catch (e) {
    logger.warn(`记录 ${kind} 占用时采样失败（记 null，不影响任务）：${(e as Error).message}`);
    return null;
  }
}

/**
 * 采样一次 OOM 状态（issue #141）。**任何失败都返回 { oomKilled: null }，绝不抛**：
 * 它跑在任务收尾路径上，抛错会把本来成功的任务判成失败。
 */
async function sampleOomSafely(
  sandbox: { sampleOom?(): Promise<SandboxOomSample> },
  kind: OpKind,
  logger: OpsLogger,
): Promise<SandboxOomSample> {
  if (typeof sandbox.sampleOom !== 'function') return { oomKilled: null };
  try {
    return await sandbox.sampleOom();
  } catch (e) {
    logger.warn(`记录 ${kind} 时读取 OOM 状态失败（记 null，不影响任务）：${(e as Error).message}`);
    return { oomKilled: null };
  }
}

/**
 * 建一个 recorder。
 *
 * db 用 Pick 是为了单测能只给 `insertTaskOp`；生产上直接传 createDb() 的结果。
 */
export function createOpsRecorder(
  db: Pick<Db, 'insertTaskOp'>,
  logger: OpsLogger = { warn() {} },
  /** 重活令牌闸（不传 = 开关关闭，行为与接入前完全一致）。 */
  heavyGate?: OpsHeavyGate,
  /** 2026-12：暂停时钟（等令牌期间暂停计时）。不传 = NO_PAUSE，行为与接入前一致。 */
  clock: PauseClock = NO_PAUSE,
): OpsRecorder {
  const recordOp = async (input: RecordOpInput): Promise<void> => {
    try {
      const metrics = buildOpMetrics(input);
      await db.insertTaskOp({
        taskId: input.taskId,
        kind: input.kind,
        ...metrics,
        // 迁移 013：把基线也存下来，事后能核对 delta 是否可信（start 读不到 → NULL）
        memStartPeakBytes: input.start?.memPeakBytes ?? null,
        ok: input.ok ?? true,
        detail: input.detail == null ? null : compactCommand(input.detail),
        // undefined（老调用方没传）按「不适用」处理，写成 NULL —— 与「开关关闭」同口径
        tokenWaitMs: input.tokenWaitMs ?? null,
        tokenDegraded: input.tokenDegraded ?? false,
        // issue #141：三态透传（true/false 有意义，undefined → NULL）
        oomKilled: input.oomKilled ?? null,
        oomCount: input.oomCount ?? null,
        drain: input.drain ?? null,
      });
    } catch (e) {
      // 落库失败只 warn：task_ops 是统计用的，绝不能因为它把任务判失败
      logger.warn(`记录 ${input.kind} 占用失败（不影响任务）：${(e as Error).message}`);
    }
  };

  const withOp = async <T>(input: WithOpInput, fn: (ctx: OpRunContext) => Promise<T>): Promise<T> => {
    const startedAt = Date.now();
    // 重活令牌（开关关闭时 heavyGate 为空 → 这里完全跳过，行为与接入前一致）。
    //
    // tokenWaitMs / tokenDegraded 的口径（迁移 008）：
    //   - 不需要令牌（开关关闭 / 非重活）→ wait = null（不适用），degraded = false；
    //   - 申请了 → wait = 申请耗时（**0 也是有效样本**：立刻就拿到）；
    //              拿到 → wait<T> 值为该时长，拿不到（排队超限 / 令牌系统挂了）= 抛 HeavyBusyError。
    // 计时只包 acquire 本身，不把采样算进「排队」。
    let tokenWaitMs: number | null = null;
    let tokenDegraded = false;
    let release: (() => Promise<void>) | null = null;
    /** 令牌彻底丢失时的中止信号（只中止这一个重活）。 */
    let lostSignal: AbortSignal | null = null;
    /** 交给令牌闸的 onLost（由 lifecycle 在 heavyGate 里回接）。 */
    let gateOnLost: (() => void) | undefined;
    /**
     * 这次重活的 id：作为 pgid 文件名（`/tmp/heavy-<opId>.pgid`）。
     * 只有真的申请了令牌（= 重活）才生成：非重活 / 关闸时不建进程组标记。
     */
    const opId = `op-${startedAt.toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    const gateKind = input.gateKind ?? input.kind;
    if (heavyGate && heavyGate.isHeavy(gateKind)) {
      const waitStartedAt = Date.now();
      // 2026-12：续约彻底失败 → 中止这一步（kill 进程组）。
      // 用一个自己的 AbortController：它只中止这一个重活，不影响任务里其它步骤。
      const lostCtl = new AbortController();
      lostSignal = lostCtl.signal;
      gateOnLost = () => {
        try {
          input.onTokenLost?.();
        } catch {
          /* 回调失败不影响中止 */
        }
        lostCtl.abort();
      };
      const notify = input.onQueueWait
        ? setTimeout(() => {
            try {
              input.onQueueWait?.();
            } catch {
              /* 提示失败不影响重活 */
            }
          }, HEAVY_WAIT_NOTIFY_MS)
        : null;
      // 2026-12：等令牌的时间不算进任务时长（暂停时钟）。
      // 必须包住 acquire 本身：排队可能几分钟，而 agent 的 deadlineAt 是按墙钟算的。
      clock.pause();
      try {
        // onLost 按次传：同一个进程里多个重活各管各的（不能挂在全局）。
        // taskId 写进租约 → holds() 能看到是哪个任务占着（「占用超 15 分钟」告警靠它定位）。
        // signal（如果有）让排队可被打断：任务取消 / worker 退出时不再卡满排队上限。
        const acquireOpts = {
          ...(gateOnLost ? { onLost: gateOnLost } : {}),
          taskId: input.taskId,
          ...(input.signal ? { signal: input.signal } : {}),
        };
        release = await heavyGate.acquire(gateKind, acquireOpts);
      } finally {
        clock.resume();
        if (notify) clearTimeout(notify);
      }
      // 拿不到就由 heavyGate.acquire 抛 HeavyBusyError（**不再降级执行**），
      // 让它原样抛给 lifecycle，由后者存检查点 + 重排任务。
      tokenWaitMs = Math.max(0, Date.now() - waitStartedAt);
      tokenDegraded = false;
      // 压测 / 观测用：一行一个重活，task + 排队时长。日志里不含密钥。
      logger.info?.(
        `heavy_wait task=${input.taskId} kind=${gateKind} wait_ms=${tokenWaitMs} outcome=acquired`,
      );
    }
    const start = await sampleSafely(input.sandbox, input.kind, logger);
    // 2026-12：令牌彻底丢失已经中止了这一步：先把可能已经在跑的进程组杀掉，
    // 再把那条人话抛给上层（否则内存额度被回收了却还在干活 = 账实不符）。
    if (lostSignal?.aborted) {
      await killHeavyProcessGroup(input.sandbox, opId).catch(() => undefined);
      throw new HeavyAbortedError();
    }
    /**
     * 2026-12：执行**期间**令牌被彻底回收也要立刻停手。
     *
     * 以前只在跑 fn 之前检查一次 abort —— 但重活大多是几十秒到几分钟的长命令，
     * 租约往往正是在执行中丢的（续约失败 + 重新申请也失败），那时如果不管，
     * 过程会继续吃满内存直到自然结束，而额度已经发给了别人（同一份内存被用两次）。
     * 监听方式：fn 拿到 signal，自己决定要不要响应（沙箱 exec 不应 signal）；
     * 同时这里在 abort 那一刻直接 kill 进程组，保底能杀掉沙箱里的重活。
     */
    let lostListener: (() => void) | null = null;
    if (lostSignal) {
      lostListener = () => {
        // 不 await：abort 回调里不能阻塞；kill 自身绝不抛。
        void killHeavyProcessGroup(input.sandbox, opId, { escalateMs: 0 }).catch(() => undefined);
      };
      lostSignal.addEventListener('abort', lostListener, { once: true });
    }
    // 注意这里不能包 try：fn 的异常要原样抛给上层（任务该重试还是重试），
    // 但采样与落库的失败必须吞掉。用 try/finally 保证「即使 fn 抛了也记一行」。
    let result: T;
    let failed = false;
    /** fn 抛出的原始错误：给 detail 函数用（它要能写出「为什么失败」）。 */
    let failure: unknown = null;
    try {
      result = await fn({ signal: lostSignal, opId: lostSignal ? opId : null });
      // 跑完了但期间令牌丢过：结果不可信（可能被半路杀了），按中止处理。
      if (lostSignal?.aborted) {
        failed = true;
        failure = new HeavyAbortedError();
        throw failure;
      }
      return result;
    } catch (e) {
      // 执行中令牌丢失导致的失败统一收成 HeavyAbortedError：上层据此走「这一步被中止」
      // 而不是「模型写错了 / 验收不过」（exec 被杀时往往只是一个 exit 1 / 莫名错误）。
      failed = true;
      failure = lostSignal?.aborted && !(e instanceof HeavyAbortedError) ? new HeavyAbortedError() : e;
      throw failure;
    } finally {
      if (lostSignal && lostListener) lostSignal.removeEventListener('abort', lostListener);
      // 先还令牌再记台账：让下一个重活能尽早开始
      if (release) await release().catch(() => {});
      const end = await sampleSafely(input.sandbox, input.kind, logger);
      // issue #141：采一次 OOMKilled（读不到 → null，绝不影响任务）。
      // 放在 fn 之后采样，正好覆盖「这一步有没有被 OOM 杀过」。
      const oom = await sampleOomSafely(input.sandbox, input.kind, logger);
      const wallMs = Date.now() - startedAt;
      const ok = failed
        ? false
        : typeof input.ok === 'function'
          ? input.ok(result!)
          : input.ok ?? true;
      // issue #114：把实测值回传给调用方（render_video 要写进工具返回值）。
      // 回调抛错不能影响任务：只 warn。
      if (input.onMeasured) {
        try {
          input.onMeasured(buildOpMetrics({ start, end, wallMs }));
        } catch (e) {
          logger.warn(`记录 ${input.kind} 占用时 onMeasured 回调失败（不影响任务）：${(e as Error).message}`);
        }
      }
      await recordOp({
        taskId: input.taskId,
        kind: input.kind,
        start,
        end,
        wallMs,
        ok,
        detail: resolveDetail(input.detail, failed ? undefined : result!, failure, input.kind, logger),
        tokenWaitMs,
        tokenDegraded,
        oomKilled: oom.oomKilled,
        oomCount: oom.oomCount,
        drain: input.drain ?? null,
      });
    }
  };

  return { recordOp, withOp };
}
