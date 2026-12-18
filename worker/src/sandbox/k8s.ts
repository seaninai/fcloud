// k8s 沙箱驱动（线上用，SANDBOX_DRIVER=k8s）。
// 每个沙箱 = fcloud-sandbox 命名空间里的一个 Pod；exec / 读写文件都走 k8s exec，
// worker 进程搬运字节，沙箱里没有任何密钥（CONTRACTS §9）。
//
// 隔离由集群保证（见 k8s/00~03）：PSA restricted、NetworkPolicy 禁止访问内网、
// ResourceQuota 限总量、worker 的 ServiceAccount 只能管这个命名空间的 Pod。
import type { ExecResult, Sandbox, SandboxCreateOptions, SandboxDriver, SandboxOomSample, SandboxProfile } from '@fcloud/shared';
import { SANDBOX_WORKDIR, SandboxCapacityError } from '@fcloud/shared';
import { shellQuote } from './paths.js';
import { needsPipefail } from './exec-shell.js';
import { assertArchiveExtracted, tarExtractCommand } from './archive.js';
import { SandboxReadyTimeoutError, SandboxLostError } from './errors.js';
import { K8sApi, K8sApiError, assertK8sName, connectionFromEnv, type K8sEvent, type PodLike } from './k8s-api.js';
import { SANDBOX_LABEL, buildSandboxPod, exitCodeFromStatus, isQuotaRejection, sandboxPodName } from './k8s-spec.js';
import { CGROUP_READ_COMMAND, parseCgroupSample } from './usage.js';
import { decideSandboxStartup } from './k8s-wait.js';

const CONTAINER = 'sandbox';

export interface K8sSandboxDriverOptions {
  api: K8sApi;
  namespace?: string;
  image: string;
  /** 等 Pod 就绪的最长时间；超时视为容量不足（排不上节点），删除后让任务排队 */
  readyTimeoutMs?: number;
  /**
   * 识别到「正在拉镜像」后放宽的等待上限（issue #66）。
   *
   * 线上换镜像后节点要冷拉约 2.4GB，Pod 一直 ContainerCreating，旧的固定 120s
   * 会把这种正常的慢判成超时（任务重试 3 次后 failed）。默认 15 分钟。
   */
  imagePullTimeoutMs?: number;
  /** 拉镜像期间往任务进度发提示的间隔（默认 30 秒，issue #66 第 2 条）。 */
  progressEveryMs?: number;
  /** 轮询 Pod 状态的间隔（默认 1 秒；测试里调小）。 */
  pollIntervalMs?: number;
  /** Pod 最长存活（activeDeadlineSeconds） */
  maxLifetimeSeconds?: number;
  defaultTimeoutMs?: number;
  imagePullSecret?: string;
  /**
   * 压测 / 容量实验：覆盖 render profile 的 memory limit（如 `2Gi`）。
   * 不设 = 按 k8s-spec 的默认值（1536Mi），线上行为不变。
   */
  renderMemory?: string;
  /** 容量实验：覆盖沙箱 CPU / 内存 request（SANDBOX_CPU_REQUEST / SANDBOX_MEMORY_REQUEST）。 */
  cpuRequest?: string;
  memoryRequest?: string;
  /**
   * 2026-12（漏洞 4）：本 worker 的 id（启动时生成）。
   * 建沙箱时贴成 `fcloud.dev/worker=<id>` label，reap 据此找 owner 判断主人还在不在。
   * 不传 = 不贴 label（老调用方 / 单测行为不变）。
   */
  workerId?: string;
  /**
   * owner 心跳缺失多久后才判「主人真死了」（毫秒），对应 config 的 `cfg.workerOwnerGoneMs`。
   * 不传 = `OWNER_GONE_THRESHOLD_MS`（2 分钟），老调用方行为不变。
   */
  workerOwnerGoneMs?: number;
  /** 可注入的时钟（单测用假时钟，别用真时钟等两分钟）。不传 = `Date.now()`。 */
  now?: () => number;
}

/**
 * 2026-12（漏洞 4）：沙箱 Pod「哪个 worker 创建的」label。
 */
export const WORKER_LABEL = 'fcloud.dev/worker';

/**
 * owner 心跳键（Redis）。worker 每 WORKER_HEARTBEAT_MS 写一次，TTL WORKER_HEARTBEAT_TTL_SECONDS。
 * 崩溃后最多 60 秒键消失，再加 2 分钟阈值才删他的遗留沙箱。
 */
export function workerHeartbeatKey(workerId: string): string {
  return `worker:heartbeat:${workerId}`;
}
/**
 * 「最后一次心跳的时间戳」键。TTL 只告诉你「还剩多少」，算不出「已经过了多少」——
 * 所以另存一个时间戳键，reap 才能算出 owner 已经静了多久（决定要不要回收它的沙箱）。
 */
export function workerLastBeatKey(workerId: string): string {
  return `worker:lastbeat:${workerId}`;
}
/** 最后心跳键的保留时长（秒）：要大于「TTL + 饥饿阈值」，才算得出 goneMs。 */
export const WORKER_LASTBEAT_TTL_SECONDS = 300;

/** 心跳键 TTL（秒）= 3 个心跳周期，容忍两次丢包。 */
export const WORKER_HEARTBEAT_TTL_SECONDS = 60;
/** 心跳间隔（毫秒）。 */
export const WORKER_HEARTBEAT_MS = 20_000;
/**
 * owner 心跳消失多久后才认为它真的死了（毫秒）。
 *
 * 取 2 分钟：心跳键 TTL 是 60 秒，再加 2 分钟 = 冷启动 / 滚动更新留下的空窗；
 * 小于它就不删，避开「worker 正在重启、旧沙箱本该跟着被接管」的情形。
 */
export const OWNER_GONE_THRESHOLD_MS = 2 * 60_000;

/**
 * 「heartbeat 与 lastbeat 两个键都不见了」时 main.ts 的 ownerGoneMs 返回的哨兵值
 * （= lastbeat 键 TTL）。它**不是**真实的已静时长，而是「没有时间证据」。
 *
 * 2026-12 事故：Redis 重启 / 清空后所有 worker 的键同时消失，main.ts 一律返回这个 300 秒，
 * reap 于是当场判「主人已经没了 300 秒」→ 把**还活着**的 worker 的沙箱全部删掉。
 * 所以 reap 只把它当「证据不足」，改由本地观察表（见 `ownerMissingSince`）从首次观测起累计。
 */
export const OWNER_HEARTBEAT_LOST_SENTINEL_MS = WORKER_LASTBEAT_TTL_SECONDS * 1000;

/**
 * ownerGoneMs 里是否带着「真实过了多久」的证据。
 *
 * lastbeat 键 TTL 只有 `WORKER_LASTBEAT_TTL_SECONDS`（300s），所以真实值必然 < 300_000；
 * 等于/超过它的只可能是「两个键都没了」的哨兵（或 lastbeat 已经过期，同样没有时间证据）。
 * 没有证据时不能当场删 —— 必须先由本进程观测满 `workerOwnerGoneMs`。
 */
export function hasOwnerGoneEvidence(goneMs: number | null): goneMs is number {
  return goneMs !== null && Number.isFinite(goneMs) && goneMs >= 0 && goneMs < OWNER_HEARTBEAT_LOST_SENTINEL_MS;
}

/** reap 用的 Pod 描述（比原始 list 形状多一点：uid 与 labels）。 */
export interface SandboxPodLike {
  name: string;
  phase?: string;
  createdAt: string;
  /** Pod uid（删除时用作 precondition）。列表里没拿到就是 undefined。 */
  uid?: string;
  labels?: Record<string, string>;
}

/**
 * 删一个 Pod 的结果。
 *
 * 以前 `deletePod` 返回 void、409 直接抛：reapStale 碰到一个「uid 对不上」就整轮中断，
 * 后面的遗留沙箱全都不再清理（审查阻塞项 5）。现在把「不用删 / 删不了但不是我们的错」
 * 当正常结果报出来，调用方继续处理下一个 Pod。
 */
export interface DeletePodResult {
  /** 真的发出了删除（非 404 / 非 409）。 */
  deleted: boolean;
  /** 这次跳过了（没删，但也不是错误）：调用方当成「已处理完」继续下一个。 */
  skipped: boolean;
  /** 跳过的原因：404 = 已经不存在；409 = uid 对不上（Pod 已被替换成同名的另一个）。 */
  reason?: 'not-found' | 'uid-mismatch';
}

export class K8sSandbox implements Sandbox {
  readonly id: string;

  /**
   * 创建时从 k8s 拿到的 Pod uid（2026-12 事故）。
   * destroy 时作为 `DeleteOptions.preconditions.uid` 发回去：uid 对不上（名字相同但是另一个 Pod）
   * 就不删。晚到的异步 destroy 于是删不到重投后新建的同名沙箱。
   */
  /**
   * 创建时从 k8s 拿到的 Pod uid（2026-12 事故）。
   * destroy 时作为 `DeleteOptions.preconditions.uid` 发回去：uid 对不上（名字相同但是另一个 Pod）
   * 就不删。晚到的异步 destroy 于是删不到重投后新建的同名沙箱。
   */
  private uid: string | undefined;

  /**
   * 连续 exec 连接失败次数（2026-12 事故第 5 条的保险）。
   *
   * `podState()` 返回 'unknown'（k8s API 本身抖了 / 403）时看不出死活，于是同一个已经消失的沙箱
   * 会被 agent 反复重试十几分钟（线上就是这么浪费的）。所以再加一道保险：
   * 同一实例上连续 EXEC_FAILURE_LOST_THRESHOLD 次连接失败，不管 Pod 查不查得到都按沙箱失联处理。
   * 任何一次 exec 成功就清零 —— 一个活着的 Pod 不可能连续三次连不上。
   */
  private execFailures = 0;

  constructor(
    private readonly api: K8sApi,
    private readonly namespace: string,
    readonly pod: string,
    private readonly defaultTimeoutMs: number,
    uid?: string,
  ) {
    this.id = pod;
    this.uid = uid;
  }

  private async run(script: string, timeoutMs: number, stdin?: Uint8Array) {
    // 兜底断开时间比命令内 timeout 多 30 秒，正常情况下由命令自己的 timeout 结束
    return this.api.exec(this.namespace, this.pod, CONTAINER, ['sh', '-c', script], {
      stdin,
      timeoutMs: timeoutMs + 30_000,
    });
  }

  /**
   * exec 连接失败时查一次 Pod 状态（2026-12 事故的第 5 条）。
   *
   * 三态（不能只用 boolean：要区分「Pod 活着」和「没查到」）：
   *   - 'gone'    = 沙箱已经不在了（不存在 / 正在删除 / 不是 Running）→ 改报 SandboxLostError
   *   - 'alive'   = Pod 确实还在跑，这次连接失败就是真的网络抖动 → 按普通错误继续，计数清零
   *   - 'unknown' = k8s API 本身抖了 / 403 / 超时 → 看不出死活，交给连续失败计数兜底
   *
   * 以前返回 false 把后两者混为一谈，于是「查不到」时 agent 会对着一个早就消失的沙箱
   * 反复重试十几分钟（线上就是这么浪费的）——那才是第 5 条要修的。
   */
  private async podState(): Promise<'gone' | 'alive' | 'unknown'> {
    try {
      const pod = await this.api.request<PodLike>('GET', this.api.podPath(this.namespace, this.pod));
      if (pod.metadata?.deletionTimestamp) return 'gone';
      const phase = pod.status?.phase;
      // 其余不是 Running 的都算没了：Pending / Succeeded / Failed / Unknown。
      return phase === 'Running' ? 'alive' : 'gone';
    } catch (e) {
      if (e instanceof K8sApiError && e.status === 404) return 'gone';
      return 'unknown';
    }
  }

  async exec(
    cmd: string,
    opts: { cwd?: string; timeoutMs?: number; env?: Record<string, string> } = {},
  ): Promise<ExecResult> {
    const started = Date.now();
    const timeoutMs = opts.timeoutMs && opts.timeoutMs > 0 ? opts.timeoutMs : this.defaultTimeoutMs;
    const seconds = Math.ceil(timeoutMs / 1000);
    const cwd = opts.cwd ?? SANDBOX_WORKDIR;
    const envPrefix = Object.entries(opts.env ?? {})
      .filter(([k]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(k))
      .map(([k, v]) => `${k}=${shellQuote(v)}`)
      .join(' ');
    const inner = envPrefix ? `export ${envPrefix}; ${cmd}` : cmd;
    const script = `cd ${shellQuote(cwd)} && exec timeout -k 2s ${seconds}s ${needsPipefail(inner) ? 'bash -o pipefail' : 'sh'} -c ${shellQuote(inner)}`;
    let res;
    try {
      res = await this.run(script, timeoutMs);
    } catch (e) {
      // 2026-12 事故：exec 的「连接失败（非 101 / 网络错误）」不是命令报错，
      // 很可能是 Pod 被删了 / 被 OOM 了。查一次 Pod 状态，确实没了就报 SandboxLostError，
      // 让 agent loop 立即收手、lifecycle 从检查点重试，而不是把错误回给模型让它反复换命令。
      const message = (e as Error).message ?? '';
      if (isExecConnectionFailure(message)) {
        const state = await this.podState();
        // Pod 确实还在跑 → 这次就是网络抖动，计数清零，按普通错误继续。
        if (state === 'alive') {
          this.execFailures = 0;
        } else {
          this.execFailures += 1;
          // gone → 马上判失联。
          // unknown（k8s API 出错 / 没权限）→ 连续 EXEC_FAILURE_LOST_THRESHOLD 次连不上也判失联，
          // 不能让模型对着一个已经消失的沙箱反复重试（线上十几分钟就这么白花了）。
          if (state === 'gone' || this.execFailures >= EXEC_FAILURE_LOST_THRESHOLD) {
            throw new SandboxLostError(
              `沙箱 ${this.pod} 已不存在（exec 连接失败 ${this.execFailures} 次：${message.slice(0, 200)}）`,
            );
          }
        }
      }
      throw e;
    }
    // 连接成功（不管命令退出码）：清零计数。
    this.execFailures = 0;
    const code = exitCodeFromStatus(res.status);
    const timedOut = code === 124;
    return {
      exitCode: timedOut ? -1 : code,
      stdout: res.stdout.toString('utf8'),
      stderr: timedOut ? `${res.stderr.toString('utf8')}\n[超时已终止：${seconds}s]`.trim() : res.stderr.toString('utf8'),
      durationMs: Date.now() - started,
    };
  }

  private async checked(script: string, what: string, stdin?: Uint8Array): Promise<Buffer> {
    const res = await this.run(script, 120_000, stdin);
    const code = exitCodeFromStatus(res.status);
    if (code !== 0) {
      throw new Error(`${what}失败（exit ${code}）：${res.stderr.toString('utf8').slice(0, 500)}`);
    }
    return res.stdout;
  }

  async writeFile(path: string, data: string | Uint8Array): Promise<void> {
    const bytes = typeof data === 'string' ? Buffer.from(data, 'utf8') : Buffer.from(data);
    const dir = path.replace(/\/[^/]*$/, '') || '/';
    // head -c N：读够字节就退出，不依赖 stdin 关闭
    await this.checked(
      `mkdir -p ${shellQuote(dir)} && head -c ${bytes.length} > ${shellQuote(path)}`,
      `写入沙箱文件 ${path} `,
      bytes.length > 0 ? bytes : undefined,
    );
  }

  async readFile(path: string): Promise<Uint8Array> {
    return this.checked(`cat ${shellQuote(path)}`, `读取沙箱文件 ${path} `);
  }

  async putArchive(dir: string, tarGz: Uint8Array): Promise<void> {
    // 与 docker 驱动共用同一套解压参数和兜底（./archive.ts）。
    // 线上跑的是 k8s 驱动，非 root + 无 CAP_FOWNER 时 tar 还原 `.` 的元数据会 exit 2，
    // 直接把同会话第二轮打死（用户已踩到）。这里不能用 checked()：
    // 它一见非零退出码就抛，会把「只剩元数据告警」的情况也判死。
    const res = await this.run(
      `mkdir -p ${shellQuote(dir)} && head -c ${tarGz.length} | ${tarExtractCommand(shellQuote(dir))}`,
      120_000,
      tarGz,
    );
    const code = exitCodeFromStatus(res.status);
    assertArchiveExtracted({ dir, exitCode: code, stderr: res.stderr.toString('utf8') });
  }

  async getArchive(dir: string): Promise<Uint8Array> {
    return this.checked(`tar czf - -C ${shellQuote(dir)} .`, `打包 ${dir} `);
  }

  /**
   * 读沙箱 cgroup 的实测占用（issue #110 第 2 步）。
   *
   * **任何失败都返回 null，不抛**：这个方法在任务收尾路径上被调用，
   * 抛错会把一个本来成功的任务判成失败。沙箱已经崩了（exec 报错）、
   * cgroup 文件不存在（老内核）都只是「这次没采到」。
   */
  async sampleUsage(): Promise<{ cpuUseMicros: number | null; memPeakBytes: number | null }> {
    try {
      const res = await this.run(CGROUP_READ_COMMAND, 10_000);
      return parseCgroupSample(res.stdout.toString('utf8'));
    } catch {
      return { cpuUseMicros: null, memPeakBytes: null };
    }
  }

  /**
   * 沙箱是否被 OOMKilled（issue #141）。
   *
   * 读 Pod 的 `containerStatuses[*]` 里 `state.terminated.reason` 与 `lastState.terminated.reason`：
   * 前者是「现在这个容器已经因为 OOM 退出了」，后者是「之前重启过、那次是 OOM」。
   * 沙箱 Pod 是 `restartPolicy: Never`，所以正常情况下只有前者；两者都看是为了
   * 万一将来改了策略 / kubelet 记录了 lastState。
   *
   * **任何失败都返回 oomKilled: null，不抛**（同 sampleUsage：跑在收尾路径上）。
   */
  async sampleOom(): Promise<SandboxOomSample> {
    try {
      const pod = await this.api.request<PodLike>('GET', this.api.podPath(this.namespace, this.pod));
      const statuses = pod.status?.containerStatuses ?? [];
      if (statuses.length === 0) return { oomKilled: null };
      for (const s of statuses) {
        const now = s.state?.terminated?.reason;
        const last = s.lastState?.terminated?.reason;
        if (now === 'OOMKilled' || last === 'OOMKilled') {
          return { oomKilled: true, oomCount: 1 };
        }
      }
      // 读到了容器状态、且都不是 OOMKilled → 明确为 false（比 null 有价值）
      return { oomKilled: false, oomCount: 0 };
    } catch {
      return { oomKilled: null };
    }
  }

  /** 幂等：Pod 已不存在也算成功。带 uid precondition：名字相同但不是同一个 Pod 就不删 */
  async destroy(): Promise<void> {
    try {
      await this.api.request('DELETE', this.api.podPath(this.namespace, this.pod), {
        gracePeriodSeconds: 0,
        // 2026-12 事故：旧沙箱的异步 destroy 晚到时，同名的新沙箱已经被建出来，
        // 不带 precondition 就把它一起删了（k8s 事件：新 Pod 创建 4 秒后 Killing）。
        ...(this.uid ? { preconditions: { uid: this.uid } } : {}),
      });
    } catch (e) {
      if (e instanceof K8sApiError && e.status === 404) return;
      // uid 对不上：k8s 回 409 Conflict（`Precondition failed: UID in precondition`）。
      // 这正是「要删的那个已经被别人删了、现在这个同名 Pod 不是它」——不抛。
      if (e instanceof K8sApiError && e.status === 409 && this.uid && /precondition/i.test(e.message)) {
        return;
      }
      throw e;
    }
  }
}

/**
 * 连续多少次 exec 连接失败后，即使查不到 Pod 状态也判沙箱失联（2026-12 事故第 5 条的保险）。
 * 取 3：真正的网络抖动很少连续三次；而沙箱已经死掉时，每一次都必然失败。
 */
export const EXEC_FAILURE_LOST_THRESHOLD = 3;

/**
 * 这个 exec 错误是不是「连接失败」（而不是命令自己的非零退出）。
 *
 * k8s-api.exec 在 WebSocket 错 / 建不起来时抛 `exec 连接失败：…`；
 * 线上实测原文是 `exec 连接失败：Received network error or non-101 status code`。
 * 超时（`exec 超时（…ms）`）**不算**：那是我们自己的截止时间，Pod 可能好好的。
 */
export function isExecConnectionFailure(message: string): boolean {
  return /exec 连接失败/.test(message) || /non-101 status code/.test(message) || /Received network error/.test(message);
}

export class K8sSandboxDriver implements SandboxDriver {
  private readonly ns: string;
  private readonly readyTimeoutMs: number;
  private readonly imagePullTimeoutMs: number;
  private readonly progressEveryMs: number;
  private readonly pollIntervalMs: number;
  private readonly maxLifetimeSeconds: number;
  private readonly defaultTimeoutMs: number;

  /**
   * 2026-12（漏洞 4）：owner 心跳是否还在。由 main.ts 接上 Redis。
   * 不设 = 完全按以前的行为（只按存活时长清理）。
   */
  ownerAlive?: (workerId: string) => Promise<boolean>;
  /**
   * 2026-12（漏洞 4）：owner 心跳已经消失了多久（毫秒）；从来没出现过返回 null。
   * 与 ownerAlive 一起用：只有「确实已死 + 超过阈值」才删。
   */
  ownerGoneMs?: (workerId: string) => Promise<number | null>;
  /**
   * owner 心跳缺失多久后才判「主人真死了」（毫秒）。对应 `cfg.workerOwnerGoneMs`。
   */
  ownerGoneThresholdMs: number = OWNER_GONE_THRESHOLD_MS;

  /**
   * 「本进程第一次观测到某个 Pod 的 owner 心跳缺失」的时刻（毫秒），键 = `${ns}/${name}`。
   *
   * 为什么需要它（2026-12 误杀事故）：Redis 重启 / 清空后**所有** worker 的键同时消失，
   * ownerGoneMs 只能返回哨兵值（`OWNER_HEARTBEAT_LOST_SENTINEL_MS`），当场删就等于
   * 「一次 Redis 重启把在跑的任务全杀了」。改成从首次观测起累计：
   *   - 第一次看到缺 → 记时间，不删；
   *   - 之后每次 `now - firstMissingAt` 超过阈值才删；
   *   - 心跳回来（ownerAlive === true）或 Pod 已经不在列表里 → 删记录（表不会无限增长）。
   * 这样 Redis 重启后活跃 worker 有一个心跳周期（20 秒）把键写回来。
   */
  private readonly ownerMissingSince = new Map<string, number>();

  /** 时钟（可注入，单测用假时钟）。 */
  private readonly clock: () => number;

  constructor(private readonly opts: K8sSandboxDriverOptions) {
    // 命名空间来自 SANDBOX_NAMESPACE，会被拼进 API 路径；启动时校验一次，别等到第一次建沙箱才炸。
    this.ns = assertK8sName('namespace', opts.namespace ?? 'fcloud-sandbox');
    this.readyTimeoutMs = opts.readyTimeoutMs ?? 120_000;
    this.imagePullTimeoutMs = opts.imagePullTimeoutMs ?? 15 * 60_000;
    this.progressEveryMs = opts.progressEveryMs ?? 30_000;
    this.pollIntervalMs = opts.pollIntervalMs ?? 1000;
    this.maxLifetimeSeconds = opts.maxLifetimeSeconds ?? 3600;
    this.defaultTimeoutMs = opts.defaultTimeoutMs ?? 300_000;
    this.ownerGoneThresholdMs = opts.workerOwnerGoneMs ?? OWNER_GONE_THRESHOLD_MS;
    this.clock = opts.now ?? (() => Date.now());
  }

  private get api() {
    return this.opts.api;
  }

  async create(o: SandboxCreateOptions): Promise<Sandbox> {
    // 2026-12 事故：名字带 attempt，避免重投后新建的同名沙箱被旧的异步 destroy 删掉。
    const name = sandboxPodName(o.taskId, o.attempt);
    const body = buildSandboxPod({
      name,
      taskId: o.taskId,
      profile: o.profile,
      ...(o.taskType ? { taskType: o.taskType } : {}),
      image: this.opts.image,
      maxLifetimeSeconds: this.maxLifetimeSeconds,
      imagePullSecret: this.opts.imagePullSecret,
      // 只覆盖 render；build / office 仍按 CONTRACTS §9 的固定规格
      ...(o.profile === 'render' && this.opts.renderMemory ? { memoryLimit: this.opts.renderMemory } : {}),
      ...(this.opts.cpuRequest ? { cpuRequest: this.opts.cpuRequest } : {}),
      ...(this.opts.memoryRequest ? { memoryRequest: this.opts.memoryRequest } : {}),
      // 2026-12（漏洞 4）：给 Pod 打上「哪个 worker 建的」，reap 据此判断主人还在不在。
      ...(this.opts.workerId ? { workerId: this.opts.workerId } : {}),
    });
    const path = this.api.podPath(this.ns);
    let created; 
    try {
      created = await this.api.request<PodLike>('POST', path, body);
    } catch (e) {
      if (e instanceof K8sApiError && isQuotaRejection(e.status, e.message)) {
        throw new SandboxCapacityError(`沙箱配额已满：${e.message.slice(0, 200)}`);
      }
      if (e instanceof K8sApiError && e.status === 409) {
        // 同名 Pod 残留（上次 worker 崩溃）：删掉重建一次
        await this.deletePod(name);
        await this.waitGone(name, 30_000);
        try {
          created = await this.api.request<PodLike>('POST', path, body);
        } catch (e2) {
          if (e2 instanceof K8sApiError && isQuotaRejection(e2.status, e2.message)) {
            throw new SandboxCapacityError(`沙箱配额已满：${e2.message.slice(0, 200)}`);
          }
          throw e2;
        }
      } else {
        throw e;
      }
    }

    // 记下 uid：destroy 时作为 DeleteOptions.preconditions.uid 发回去，
    // uid 对不上（同名但不是同一个 Pod）就不删（2026-12 事故）。
    // POST 的返回体里就有 metadata.uid；没拿到也不阻塞（destroy 不带 precondition，行为同以前）。
    const uid = created?.metadata?.uid;
    const sandbox = new K8sSandbox(this.api, this.ns, name, this.defaultTimeoutMs, uid);
    try {
      await this.waitReady(name, o.onProgress);
    } catch (e) {
      await sandbox.destroy().catch(() => {});
      throw e;
    }
    return sandbox;
  }

  /**
   * 等 Pod 就绪（issue #66）。
   *
   * 两种截止时间：
   *   - 默认 readyTimeoutMs（120s）：排不上节点 / 起不来这类真问题
   *   - 一旦从 Pod 事件里认出「正在拉镜像」（Pulling、还没 Pulled/失败），放宽到
   *     imagePullTimeoutMs（默认 15 分钟）——换镜像后节点冷拉 2.4GB 是正常的慢，
   *     不是故障。放宽后**不会**再退回 120s（拉了一半再缩回去等于白拉）。
   *
   * 拉镜像期间每 progressEveryMs 调一次 onProgress，让任务进度里能看到一句话，
   * 而不是让用户以为卡死了（第 2 条）。
   * 拉镜像失败（ErrImagePull / ImagePullBackOff）仍然立即抛错（第 3 条，保持原逻辑）。
   */
  private async waitReady(name: string, onProgress?: (message: string) => void | Promise<void>): Promise<void> {
    const startedAt = Date.now();
    const hardDeadline = startedAt + this.readyTimeoutMs;
    const pullDeadline = startedAt + Math.max(this.imagePullTimeoutMs, this.readyTimeoutMs);
    let deadline = hardDeadline;
    let last = '';
    /** 是否曾经认出「正在拉镜像」（决定超时文案说「镜像下载」还是「未就绪」）。 */
    let pulling = false;
    /** 第一次发现镜像已经拉完的时刻（用来把放宽的截止时间收回来）。 */
    let pullEndedAt: number | undefined;
    let nextNoticeAt = startedAt + this.progressEveryMs;

    while (true) {
      if (Date.now() >= deadline) break;

      const pod = await this.api.request<PodLike>('GET', this.api.podPath(this.ns, name));
      const podReady = pod.status?.phase === 'Running' && pod.status.containerStatuses?.[0]?.ready === true;
      // 事件只在 Pod 还没就绪时才查：正常路径少一次 API 调用。
      const decision = podReady ? ({ kind: 'ready' } as const) : decideSandboxStartup(pod, await this.readEvents(name));

      if (decision.kind === 'ready') {
        // 拉过镜像的就补一条「已就绪」，免得进度里只停在「正在下载」
        if (pulling && onProgress) {
          const seconds = Math.round((Date.now() - startedAt) / 1000);
          await this.notify(onProgress, `运行环境已就绪（等待了 ${seconds} 秒，其中镜像下载占大部分）`);
        }
        return;
      }
      if (decision.kind === 'failed') throw new Error(`沙箱启动失败：${decision.detail}`);
      // 调度不上的话再等一会儿：Pod 刚创建时 PodScheduled 就是 False，
      // 只有等到截止时间还没排上才能判定「节点资源不够」（保持原来的语义）。
      // 容量不足在超时分支统一转成 SandboxCapacityError。
      last = decision.detail;
      if (decision.kind === 'pulling') {
        if (!pulling) {
          // 第一次认出「正在拉镜像」：把截止时间放宽到 imagePullTimeoutMs
          pulling = true;
          deadline = pullDeadline;
          await this.notify(
            onProgress,
            `首次准备运行环境，正在下载沙箱镜像（最长等 ${Math.round(this.imagePullTimeoutMs / 60_000)} 分钟）…`,
          );
          nextNoticeAt = Date.now() + this.progressEveryMs;
        } else if (onProgress && Date.now() >= nextNoticeAt) {
          const waited = Math.round((Date.now() - startedAt) / 1000);
          await this.notify(onProgress, `首次准备运行环境，正在下载沙箱镜像…（已等 ${waited} 秒）`);
          nextNoticeAt = Date.now() + this.progressEveryMs;
        }
      } else if (pulling && pullEndedAt === undefined) {
        // 镜像拉完了（或已不是拉取状态）但容器还没 ready：不再给 15 分钟余量，
        // 从这一刻起收回成 readyTimeoutMs，最多不超过拉取截止时间。
        // 否则「镜像拉成功、容器却起不来」要白等十几分钟。
        pullEndedAt = Date.now();
        deadline = Math.min(pullDeadline, pullEndedAt + this.readyTimeoutMs);
        await this.notify(onProgress, '运行环境镜像已下载完成，正在启动…');
      }

      await sleep(Math.min(this.pollIntervalMs, Math.max(1, deadline - Date.now())));
    }

    const seconds = Math.round((Date.now() - startedAt) / 1000);
    const limit = Math.round((deadline - startedAt) / 1000);
    // 调度不上 = 节点资源不够，按容量不足处理（任务回队列、不消耗 attempt）
    if (last.startsWith('Unschedulable')) throw new SandboxCapacityError(`沙箱排不上节点：${last.slice(0, 200)}`);
    // 给日志的原因要说清是「卡在下载」还是「拉完了但容器起不来」
    const why =
      pullEndedAt !== undefined
        ? `镜像已下载完成，但容器 ${limit}s 内没进入就绪`
        : pulling
          ? `镜像下载超过 ${limit}s 仍未完成`
          : `${limit} 秒内未就绪`;
    // 原始原因进日志 / 管理后台；用户看到的是 humanizeError 映射出的「运行环境准备超时，请稍后重试」。
    throw new SandboxReadyTimeoutError(`沙箱 ${why}（${last}，共等待 ${seconds}s，拉镜像=${pulling}）`);
  }

  /** 事件查不到（RBAC 没配 / API 抖动）不该打断等待：当作「没有事件」继续轮询。 */
  private async readEvents(name: string): Promise<K8sEvent[]> {
    try {
      return await this.api.podEvents(this.ns, name);
    } catch {
      return [];
    }
  }

  /** 进度回调允许是异步的（lifecycle 里要往 Redis 发事件），也允许不存在。 */
  private async notify(onProgress: ((message: string) => void | Promise<void>) | undefined, message: string): Promise<void> {
    if (!onProgress) return;
    try {
      await onProgress(message);
    } catch {
      // 发进度失败不能影响建沙箱
    }
  }

  /**
   * 删 Pod 的结果。`deleted: false, skipped: true` = 「这次不用删 / 删不了但不是我们的错」。
   *
   * 以前返回 void + 抛错：reapStale 遇到一个 409（uid 对不上 = Pod 已被替换）就整轮中断，
   * 后面的遗留沙箱都不再清理。现在把「已被替换」当正常结果报出来，调用方继续处理下一个。
   */
  private async deletePod(name: string, uid?: string): Promise<DeletePodResult> {
    try {
      await this.api.request('DELETE', this.api.podPath(this.ns, name), {
        gracePeriodSeconds: 0,
        // 2026-12（漏洞 4）：reap 删 Pod 也要带 uid precondition，
        // 否则会删到「重投后新建的同名 Pod」。
        ...(uid ? { preconditions: { uid } } : {}),
      });
      return { deleted: true, skipped: false };
    } catch (e) {
      if (!(e instanceof K8sApiError)) throw e;
      // 已经没了：幂等，算成功跳过。
      if (e.status === 404) return { deleted: false, skipped: true, reason: 'not-found' };
      // 409 Conflict：带 uid precondition 的删除，k8s 回 `Precondition failed: UID in precondition`。
      // 说明「要删的那个已经没了、现在这个名字属于另一个 Pod」→ 无需删除，也不能删，不许抛。
      if (e.status === 409) return { deleted: false, skipped: true, reason: 'uid-mismatch' };
      throw e;
    }
  }

  private async waitGone(name: string, timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        await this.api.request('GET', this.api.podPath(this.ns, name));
      } catch (e) {
        if (e instanceof K8sApiError && e.status === 404) return;
        throw e;
      }
      await sleep(500);
    }
  }

  /** 当前沙箱 Pod */
  async list(): Promise<SandboxPodLike[]> {
    const res = await this.api.request<any>(
      'GET',
      this.api.podPath(this.ns, undefined, `labelSelector=${encodeURIComponent(`${SANDBOX_LABEL}=1`)}`),
    );
    return (res.items ?? []).map((p: any) => ({
      name: p.metadata.name,
      phase: p.status?.phase ?? 'Unknown',
      createdAt: p.metadata.creationTimestamp,
      uid: p.metadata?.uid,
      labels: (p.metadata?.labels ?? {}) as Record<string, string>,
    }));
  }

  /**
   * 清理遗留沙箱。
   *
   * 2026-12（漏洞 4）：以前只看存活时长（maxAgeMs），worker 一崩就要等满 staleMs
   * （默认 30 分钟）才清 —— 这期间沙箱里的渲染还在跑、内存一直被占着。
   *
   * 现在多一道「主人还活着吗」：
   *   - Pod 带 `fcloud.dev/worker` label，且 owner 心跳键已消失超过 ownerGoneThresholdMs → 删；
   *   - 没 label 的老 Pod / owner 还活着 → 只走原来的存活时长逻辑（最后一道保险）；
   *   - Failed / Succeeded 无条件清（与以前一致）。
   *
   * 删除一律带 uid precondition（不能用名字删：重投后可能已经建了同名的新 Pod）。
   * 某个 Pod 的删除被 k8s 用 409 拒了（uid 对不上 = 已被替换）时只是跳过它，继续处理下一个。
   */
  async reapStale(maxAgeMs = (this.maxLifetimeSeconds + 300) * 1000, opts: { now?: number } = {}): Promise<string[]> {
    const now = opts.now ?? this.clock();
    const removed: string[] = [];
    const pods = await this.list();
    // 本轮见过的 Pod（用来清掉已经从集群消失的观察记录，表不会无限增长）。
    const seen = new Set<string>();
    for (const p of pods) {
      const key = `${this.ns}/${p.name}`;
      seen.add(key);
      const age = now - Date.parse(p.createdAt);
      let reason: 'finished' | 'too-old' | 'owner-gone' | null = null;
      if (p.phase === 'Failed' || p.phase === 'Succeeded') reason = 'finished';
      else if (age > maxAgeMs) reason = 'too-old';
      else {
        const workerId = p.labels?.[WORKER_LABEL];
        if (workerId) {
          // owner 还活着 / 刚消失（不到阈值）→ 不删；真没了才删。
          // 任何一步抛错都按「还活着」处理：清理不能因为 Redis 抖动就误删别人的沙箱。
          try {
            const alive = this.ownerAlive ? await this.ownerAlive(workerId) : null;
            if (alive === true) {
              // 心跳回来了（Redis 重启后 worker 重新写回心跳就走这里）→ 清掉观察记录。
              this.ownerMissingSince.delete(key);
            } else if (alive === false) {
              const goneMs = this.ownerGoneMs ? await this.ownerGoneMs(workerId) : null;
              if (hasOwnerGoneEvidence(goneMs)) {
                // lastbeat 还在：有真实的「已经静了多久」证据，够阈值就删。这条不能放宽，
                // 否则崩溃 worker 的沙箱会一直留着（审查要求的「防一律不删」）。
                this.ownerMissingSince.delete(key);
                if (goneMs >= this.ownerGoneThresholdMs) reason = 'owner-gone';
              } else if (this.observeOwnerMissing(key, now)) {
                // 两个键都没了（Redis 重启 / 清空，或 lastbeat 也已过期）：没有时间证据，
                // 只能从本进程第一次看到它缺失算起，累计够 ownerGoneThresholdMs 才删。
                reason = 'owner-gone';
              }
            }
          } catch {
            // 按「还活着」，并清掉观察记录：拿不到证据时宁可晚删，不能误删。
            this.ownerMissingSince.delete(key);
          }
        }
      }
      if (!reason) continue;
      const res = await this.deletePod(p.name, p.uid);
      // 409（已被替换）/ 404（已经没了）都算处理完了，继续下一个，且不要报成「删了」。
      this.ownerMissingSince.delete(key);
      if (res.deleted) removed.push(p.name);
    }
    // Pod 已经不在列表里（自己删掉了 / 别人清理了）→ 丢掉观察记录。
    if (this.ownerMissingSince.size > 0) {
      for (const key of this.ownerMissingSince.keys()) {
        if (!seen.has(key)) this.ownerMissingSince.delete(key);
      }
    }
    return removed;
  }

  /**
   * 记录「本进程第一次看到这个 Pod 的 owner 心跳缺失」并判断是否已累计够阈值。
   *
   * 为什么不能直接信 ownerGoneMs（2026-12 误杀事故）：Redis 重启 / 清空后**所有** worker
   * 的心跳键同时消失，main.ts 的 ownerGoneMs 只能返回哨兵值（两个键都没了 = 没有时间证据），
   * 旧实现拿这个哨兵值当「已静 300 秒」→ 一次 Redis 重启就把所有活跃 worker 的沙箱删光。
   * 改成按本进程观测起累计后，活跃 worker 有一个心跳周期（20 秒）把键写回来，心跳一回来
   * 记录就被清掉（见 reapStale）。
   *
   * 返回 true = 累计已够阈值（可以删）；false = 第一次看到 / 还没够（不删）。
   */
  private observeOwnerMissing(key: string, now: number): boolean {
    const first = this.ownerMissingSince.get(key);
    if (first === undefined) {
      this.ownerMissingSince.set(key, now);
      return false;
    }
    // 时钟回拨：重新起算，既不因为 now-first 为负而永不清理，也不因此误判为「已经很久」。
    if (now < first) {
      this.ownerMissingSince.set(key, now);
      return false;
    }
    return now - first >= this.ownerGoneThresholdMs;
  }
}

export function createK8sSandboxDriverFromEnv(env: NodeJS.ProcessEnv = process.env): K8sSandboxDriver {
  const image = env.SANDBOX_IMAGE;
  if (!image) throw new Error('SANDBOX_DRIVER=k8s 需要设置 SANDBOX_IMAGE');
  return new K8sSandboxDriver({
    api: new K8sApi(connectionFromEnv(env)),
    namespace: env.SANDBOX_NAMESPACE ?? 'fcloud-sandbox',
    image,
    imagePullSecret: env.SANDBOX_IMAGE_PULL_SECRET || undefined,
    // issue #66：拉镜像时放宽的等待上限（默认 15 分钟）。空 / 非法值退回默认，
    // 不能变成 NaN —— 那会让 `Date.now() + NaN` 的截止时间永远为假，等待直接失效。
    imagePullTimeoutMs: envInt(env.SANDBOX_IMAGE_PULL_TIMEOUT_MS, 15 * 60_000),
    progressEveryMs: envInt(env.SANDBOX_PULL_NOTICE_EVERY_MS, 30_000),
    // 压测用：render 规格的内存上限（默认不设 = 1536Mi）
    renderMemory: env.SANDBOX_RENDER_MEMORY?.trim() || undefined,
    // 与 config 的 cfg.workerOwnerGoneMs 同一个 env（WORKER_OWNER_GONE_MS）。
    // 从 env 构造驱动的老路径也要拿到它，否则阈值只能吃默认值。
    workerOwnerGoneMs: envInt(env.WORKER_OWNER_GONE_MS, OWNER_GONE_THRESHOLD_MS),
    // 容量实验：沙箱 request（不设 = k8s-spec 的默认常量；非法值同样退回默认）
    cpuRequest: env.SANDBOX_CPU_REQUEST?.trim() || undefined,
    memoryRequest: env.SANDBOX_MEMORY_REQUEST?.trim() || undefined,
  });
}

/** 正整数 env 值；没设 / 非法时用默认（不用 Number() 直接乘，避免 NaN）。 */
function envInt(value: string | undefined, fallback: number): number {
  if (value === undefined || value.trim() === '') return fallback;
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
