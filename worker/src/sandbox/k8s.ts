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
import { SandboxReadyTimeoutError } from './errors.js';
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
}

export class K8sSandbox implements Sandbox {
  readonly id: string;

  constructor(
    private readonly api: K8sApi,
    private readonly namespace: string,
    readonly pod: string,
    private readonly defaultTimeoutMs: number,
  ) {
    this.id = pod;
  }

  private async run(script: string, timeoutMs: number, stdin?: Uint8Array) {
    // 兜底断开时间比命令内 timeout 多 30 秒，正常情况下由命令自己的 timeout 结束
    return this.api.exec(this.namespace, this.pod, CONTAINER, ['sh', '-c', script], {
      stdin,
      timeoutMs: timeoutMs + 30_000,
    });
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
    const res = await this.run(script, timeoutMs);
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

  /** 幂等：Pod 已不存在也算成功 */
  async destroy(): Promise<void> {
    try {
      await this.api.request('DELETE', this.api.podPath(this.namespace, this.pod), {
        gracePeriodSeconds: 0,
      });
    } catch (e) {
      if (e instanceof K8sApiError && e.status === 404) return;
      throw e;
    }
  }
}

export class K8sSandboxDriver implements SandboxDriver {
  private readonly ns: string;
  private readonly readyTimeoutMs: number;
  private readonly imagePullTimeoutMs: number;
  private readonly progressEveryMs: number;
  private readonly pollIntervalMs: number;
  private readonly maxLifetimeSeconds: number;
  private readonly defaultTimeoutMs: number;

  constructor(private readonly opts: K8sSandboxDriverOptions) {
    // 命名空间来自 SANDBOX_NAMESPACE，会被拼进 API 路径；启动时校验一次，别等到第一次建沙箱才炸。
    this.ns = assertK8sName('namespace', opts.namespace ?? 'fcloud-sandbox');
    this.readyTimeoutMs = opts.readyTimeoutMs ?? 120_000;
    this.imagePullTimeoutMs = opts.imagePullTimeoutMs ?? 15 * 60_000;
    this.progressEveryMs = opts.progressEveryMs ?? 30_000;
    this.pollIntervalMs = opts.pollIntervalMs ?? 1000;
    this.maxLifetimeSeconds = opts.maxLifetimeSeconds ?? 3600;
    this.defaultTimeoutMs = opts.defaultTimeoutMs ?? 300_000;
  }

  private get api() {
    return this.opts.api;
  }

  async create(o: SandboxCreateOptions): Promise<Sandbox> {
    const name = sandboxPodName(o.taskId);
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
    });
    const path = this.api.podPath(this.ns);
    try {
      await this.api.request('POST', path, body);
    } catch (e) {
      if (e instanceof K8sApiError && isQuotaRejection(e.status, e.message)) {
        throw new SandboxCapacityError(`沙箱配额已满：${e.message.slice(0, 200)}`);
      }
      if (e instanceof K8sApiError && e.status === 409) {
        // 同名 Pod 残留（上次 worker 崩溃）：删掉重建一次
        await this.deletePod(name);
        await this.waitGone(name, 30_000);
        try {
          await this.api.request('POST', path, body);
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

    const sandbox = new K8sSandbox(this.api, this.ns, name, this.defaultTimeoutMs);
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

  private async deletePod(name: string): Promise<void> {
    try {
      await this.api.request('DELETE', this.api.podPath(this.ns, name), { gracePeriodSeconds: 0 });
    } catch (e) {
      if (!(e instanceof K8sApiError && e.status === 404)) throw e;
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
  async list(): Promise<{ name: string; phase: string; createdAt: string }[]> {
    const res = await this.api.request<any>(
      'GET',
      this.api.podPath(this.ns, undefined, `labelSelector=${encodeURIComponent(`${SANDBOX_LABEL}=1`)}`),
    );
    return (res.items ?? []).map((p: any) => ({
      name: p.metadata.name,
      phase: p.status?.phase ?? 'Unknown',
      createdAt: p.metadata.creationTimestamp,
    }));
  }

  /**
   * 清理遗留沙箱：已结束的（Failed/Succeeded，含 activeDeadline 到期），
   * 以及存活超过 maxAgeMs 的。worker 启动时和定时调用。
   */
  async reapStale(maxAgeMs = (this.maxLifetimeSeconds + 300) * 1000): Promise<string[]> {
    const now = Date.now();
    const removed: string[] = [];
    for (const p of await this.list()) {
      const age = now - Date.parse(p.createdAt);
      if (p.phase === 'Failed' || p.phase === 'Succeeded' || age > maxAgeMs) {
        await this.deletePod(p.name);
        removed.push(p.name);
      }
    }
    return removed;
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
