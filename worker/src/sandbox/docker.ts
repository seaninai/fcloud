// Docker 沙箱驱动（本地开发用，SANDBOX_DRIVER=docker）。
// 每个沙箱 = 一个 `docker run -d` 的容器；exec 走 `docker exec`，destroy 走 `docker rm -f`。
// 接口与 docs/CONTRACTS.md §9 完全一致，线上 k8s 驱动（#9）实现同一套 Sandbox。
//
// 与 FinalCheck 的差别：FinalCheck 的工具直接读写本机文件 / 起 Git Bash 子进程，
// 这里所有落点都在容器里，worker 进程只搬运字节（writeFile / readFile / tar 流）。
import { spawn } from 'node:child_process';
import { posix } from 'node:path';
import type { ExecResult, Sandbox, SandboxCreateOptions, SandboxCapacityError as SandboxCapacityErrorType, SandboxDriver, SandboxOomSample, SandboxProfile } from '@fcloud/shared';
import { SandboxCapacityError } from '@fcloud/shared';
import { shellQuote } from './paths.js';
import { buildExecScript } from './exec-shell.js';
import { assertArchiveExtracted, tarExtractCommand } from './archive.js';
import { CGROUP_READ_COMMAND, parseCgroupSample } from './usage.js';

const LABEL = 'fcloud.sandbox';
const DEFAULT_IMAGE = 'node:22-bookworm';

interface ProfileLimits {
  memory: string;
  cpus: string;
}

// 沙箱资源上限见 CONTRACTS §9（与 k8s-spec.ts 的 PROFILE_RESOURCES 一一对应，改一处必须改另一处）。
// office 1g → 512m 的理由见 k8s-spec.ts 顶部注释（线上 P99=386MiB）。
const PROFILE_LIMITS: Record<SandboxProfile, ProfileLimits> = {
  build: { memory: '512m', cpus: '0.5' },
  office: { memory: '512m', cpus: '0.5' },
  render: { memory: '1536m', cpus: '1.5' },
};

export interface DockerSandboxDriverOptions {
  image?: string;
  /** 容器里跑 exec 的用户（镜像里必须存在）。默认 node。 */
  user?: string;
  /** 最多同时存在的沙箱容器，超过抛 SandboxCapacityError。 */
  maxContainers?: number;
  /** exec 的默认超时。 */
  defaultTimeoutMs?: number;
  /** 单条 docker 命令的本地安全超时，超时强杀本地进程。 */
  dockerCallTimeoutMs?: number;
  /** 容器名前缀，测试时可以换掉避免和真实任务撞名。 */
  namePrefix?: string;
}

export interface DockerRunResult {
  code: number;
  stdout: Buffer;
  stderr: string;
}

/** 跑一条 docker 命令（可选把 stdin 喂进去），返回原始字节。 */
function runDocker(args: string[], opts: { input?: string | Uint8Array; timeoutMs?: number } = {}): Promise<DockerRunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn('docker', args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    const out: Buffer[] = [];
    let err = '';
    let settled = false;
    const timer = opts.timeoutMs
      ? setTimeout(() => {
          if (settled) return;
          child.kill('SIGKILL');
        }, opts.timeoutMs)
      : null;

    child.stdout.on('data', (chunk: Buffer) => out.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => {
      err += chunk.toString();
    });
    child.on('error', (e) => {
      settled = true;
      if (timer) clearTimeout(timer);
      reject(new Error(`docker 命令执行失败：${e.message}`));
    });
    child.on('close', (code) => {
      settled = true;
      if (timer) clearTimeout(timer);
      resolve({ code: code ?? -1, stdout: Buffer.concat(out), stderr: err });
    });
    if (opts.input != null) child.stdin.end(opts.input);
    else child.stdin.end();
  });
}

export class DockerSandbox implements Sandbox {
  readonly id: string;
  private readonly container: string;
  private readonly user: string;
  private readonly defaultTimeoutMs: number;
  private readonly dockerCallTimeoutMs: number;

  constructor(container: string, opts: { user?: string; defaultTimeoutMs?: number; dockerCallTimeoutMs?: number } = {}) {
    this.id = container;
    this.container = container;
    this.user = opts.user ?? 'node';
    this.defaultTimeoutMs = opts.defaultTimeoutMs ?? 300_000;
    this.dockerCallTimeoutMs = opts.dockerCallTimeoutMs ?? this.defaultTimeoutMs + 30_000;
  }

  async exec(
    cmd: string,
    opts: { cwd?: string; timeoutMs?: number; env?: Record<string, string> } = {},
  ): Promise<ExecResult> {
    const started = Date.now();
    const timeoutMs = opts.timeoutMs && opts.timeoutMs > 0 ? opts.timeoutMs : this.defaultTimeoutMs;
    const seconds = Math.ceil(timeoutMs / 1000);
    const cwd = opts.cwd ?? '/workspace';
    // 超时在容器内由 timeout 处理：杀掉整个进程组，GNU timeout 的超时退出码是 124，
    // 映射成契约里的 exitCode=-1（CONTRACTS §9）。
    // 137（128+SIGKILL）**不算超时**：OOM killer、docker 强杀、用户 kill -9 都是这个码，
    // 若一律当成超时会把「内存超限」误报成超时（审查意见 #2）。
    const script = buildExecScript(cmd, cwd, seconds);
    const envArgs = Object.entries(opts.env ?? {}).flatMap(([k, v]) => ['-e', `${k}=${v}`]);
    const res = await runDocker(
      ['exec', '--user', this.user, ...envArgs, '-w', cwd, this.container, 'sh', '-c', script],
      { timeoutMs: this.dockerCallTimeoutMs },
    );
    const timedOut = res.code === 124;
    const killed = res.code === 137;
    let stderr = res.stderr;
    if (timedOut) stderr = `${stderr}\n[超时已终止：${seconds}s]`.trim();
    else if (killed) stderr = `${stderr}\n[进程被 SIGKILL 杀掉：可能是内存超限（容器限额见 profile）或被外部强杀]`.trim();
    return {
      exitCode: timedOut ? -1 : res.code,
      stdout: res.stdout.toString(),
      stderr,
      durationMs: Date.now() - started,
    };
  }

  async writeFile(path: string, data: string | Uint8Array): Promise<void> {
    const dir = posix.dirname(path);
    const script = `mkdir -p ${shellQuote(dir)} && cat > ${shellQuote(path)}`;
    const res = await runDocker(
      ['exec', '-i', '--user', this.user, '-w', '/workspace', this.container, 'sh', '-c', script],
      { input: data, timeoutMs: this.dockerCallTimeoutMs },
    );
    if (res.code !== 0) throw new Error(`写入沙箱文件失败（${path}）：${res.stderr.slice(0, 500)}`);
  }

  async readFile(path: string): Promise<Uint8Array> {
    const res = await runDocker(
      ['exec', '--user', this.user, '-w', '/workspace', this.container, 'cat', path],
      { timeoutMs: this.dockerCallTimeoutMs },
    );
    if (res.code !== 0) throw new Error(`读取沙箱文件失败（${path}）：${res.stderr.slice(0, 500)}`);
    return res.stdout;
  }

  async putArchive(dir: string, tarGz: Uint8Array): Promise<void> {
    // 解压参数与「只剩元数据告警也按成功」的判定都在 ./archive.ts（docker / k8s 共用）：
    // 非 root + --cap-drop=ALL 下 tar 无法还原属主/权限/时间戳，实测会报 `tar: .: Cannot utime`
    // 并 exit 2（issue #32 同会话第二轮）。参数只是第一层防线；线上已存的旧归档还带着 `.`，
    // 靠 assertArchiveExtracted 的元数据兜底才不会一直失败（它会打 warn 留痕）。
    const script = `mkdir -p ${shellQuote(dir)} && ${tarExtractCommand(shellQuote(dir))}`;
    const res = await runDocker(
      ['exec', '-i', '--user', this.user, '-w', '/workspace', this.container, 'sh', '-c', script],
      { input: tarGz, timeoutMs: this.dockerCallTimeoutMs },
    );
    assertArchiveExtracted({ dir, exitCode: res.code, stderr: res.stderr });
  }

  async getArchive(dir: string): Promise<Uint8Array> {
    const res = await runDocker(
      ['exec', '--user', this.user, '-w', '/workspace', this.container, 'tar', 'czf', '-', '-C', dir, '.'],
      { timeoutMs: this.dockerCallTimeoutMs },
    );
    if (res.code !== 0) throw new Error(`打包沙箱目录失败（${dir}）：${res.stderr.slice(0, 500)}`);
    return res.stdout;
  }

  /**
   * 读容器的 cgroup 实测占用（issue #110 第 2 步）。docker 下本地开发也记一份，
   * 口径与线上 k8s 一致（同一个 CGROUP_READ_COMMAND）。
   *
   * **任何失败都返回 null，不抛**：调用点在任务收尾路径上。
   */
  async sampleUsage(): Promise<{ cpuUseMicros: number | null; memPeakBytes: number | null }> {
    try {
      const res = await runDocker(
        ['exec', '--user', this.user, '-w', '/workspace', this.container, 'sh', '-c', CGROUP_READ_COMMAND],
        { timeoutMs: 10_000 },
      );
      return parseCgroupSample(res.stdout.toString());
    } catch {
      return { cpuUseMicros: null, memPeakBytes: null };
    }
  }

  /**
   * 沙箱是否被 OOMKilled（issue #141），与 k8s 驱动同语义。
   *
   * 读 `docker inspect` 的 `State.OOMKilled`（布尔）。容器已经被销毁时返回 null
   * —— 那说明压根没有可读的状态，不是「没 OOM」。
   *
   * **不抛**：跑在收尾路径上。
   */
  async sampleOom(): Promise<SandboxOomSample> {
    try {
      const res = await runDocker(
        ['inspect', '--format', '{{.State.OOMKilled}}', this.container],
        { timeoutMs: 10_000 },
      );
      if (res.code !== 0) return { oomKilled: null };
      const text = res.stdout.toString().trim();
      if (text === 'true') return { oomKilled: true, oomCount: 1 };
      if (text === 'false') return { oomKilled: false, oomCount: 0 };
      return { oomKilled: null };
    } catch {
      return { oomKilled: null };
    }
  }

  /** 幂等：容器已经不在了也算销毁成功。 */
  async destroy(): Promise<void> {
    const res = await runDocker(['rm', '-f', this.container], { timeoutMs: 60_000 });
    if (res.code !== 0 && !/No such container/i.test(res.stderr)) {
      throw new Error(`销毁沙箱失败（${this.container}）：${res.stderr.slice(0, 500)}`);
    }
  }
}

export class DockerSandboxDriver implements SandboxDriver {
  private readonly opts: Required<DockerSandboxDriverOptions>;

  constructor(options: DockerSandboxDriverOptions = {}) {
    this.opts = {
      image: options.image ?? DEFAULT_IMAGE,
      user: options.user ?? 'node',
      maxContainers: options.maxContainers ?? 4,
      defaultTimeoutMs: options.defaultTimeoutMs ?? 300_000,
      dockerCallTimeoutMs: options.dockerCallTimeoutMs ?? 330_000,
      namePrefix: options.namePrefix ?? 'fcloud-sandbox',
    };
  }

  async create(opts: SandboxCreateOptions): Promise<Sandbox> {
    // onProgress 只在 k8s 驱动有意义（本地拉镜像是 docker 自己的事，秒级完成）。
    // 签名统一成 SandboxCreateOptions，调用方不用区分驱动。
    const alive = await this.countContainers();
    if (alive >= this.opts.maxContainers) {
      throw new SandboxCapacityError(`沙箱容量已满（${alive}/${this.opts.maxContainers}）`) as SandboxCapacityErrorType;
    }
    const limits = PROFILE_LIMITS[opts.profile];
    const name = `${this.opts.namePrefix}-${opts.taskId.replace(/[^a-zA-Z0-9_.-]/g, '').slice(0, 40) || 'task'}`;

    // 容器以 root 起一个 sleep 常驻，只做一件事：把 /workspace 建成、放开权限。
    // 不能 chown：--cap-drop=ALL 已经把 CAP_CHOWN 拿掉了（实测 chown 失败 → 容器 Exited(1)）。
    // 之后所有 exec 都用 --user <user>，任务真正跑起来时不是 root（CONTRACTS §9）。
    const setup = 'mkdir -p /workspace && chmod 0777 /workspace && exec sleep infinity';
    const runArgs = [
      'run',
      '-d',
      '--name',
      name,
      '--label',
      `${LABEL}=1`,
      '--label',
      `fcloud.task=${opts.taskId}`,
      '--memory',
      limits.memory,
      '--memory-swap',
      limits.memory,
      '--cpus',
      limits.cpus,
      '--pids-limit',
      '512',
      '--cap-drop=ALL',
      '--security-opt=no-new-privileges',
      '--workdir',
      '/workspace',
      '--entrypoint',
      'sh',
      this.opts.image,
      '-c',
      setup,
    ];

    let res = await runDocker(runArgs);

    if (res.code !== 0) {
      // 同名容器残留时先删掉再试一次（上次进程崩溃留下的）。
      if (/Conflict/i.test(res.stderr)) {
        await runDocker(['rm', '-f', name], { timeoutMs: 60_000 });
        res = await runDocker(runArgs);
      }
      if (res.code !== 0) throw new Error(`创建沙箱失败：${res.stderr.slice(0, 500)}`);
    }

    const sandbox = new DockerSandbox(name, {
      user: this.opts.user,
      defaultTimeoutMs: this.opts.defaultTimeoutMs,
      dockerCallTimeoutMs: this.opts.dockerCallTimeoutMs,
    });
    // 等容器里 sleep 真正起来，避免紧跟着的 exec 打到未就绪的容器。
    for (let i = 0; i < 20; i++) {
      const ping = await sandbox.exec('true', { timeoutMs: 10_000 });
      if (ping.exitCode === 0) return sandbox;
      await new Promise((r) => setTimeout(r, 200));
    }
    await sandbox.destroy();
    throw new Error('沙箱启动后无法执行命令（容器未就绪）');
  }

  /** 当前存活的沙箱容器数（容量判断用）。 */
  async countContainers(): Promise<number> {
    const res = await runDocker(['ps', '-q', '--filter', `label=${LABEL}=1`], { timeoutMs: 30_000 });
    if (res.code !== 0) throw new Error(`查询沙箱容器失败：${res.stderr.slice(0, 300)}`);
    return res.stdout.toString().split('\n').filter((line) => line.trim() !== '').length;
  }

  /**
   * 清理遗留沙箱（审查意见 #4：注释里承诺过、之前没实现）。
   * worker 崩溃 / 被 kill 时容器会留下来，启动时和定时任务各扫一次。
   * 只删带本驱动 label 的容器，且创建时间早于 maxAgeMs——不碰别的容器。
   * 返回被删掉的容器名。
   */
  async reapStale(maxAgeMs = 30 * 60_000): Promise<string[]> {
    const res = await runDocker(
      ['ps', '-a', '--filter', `label=${LABEL}=1`, '--format', '{{.Names}}\t{{.CreatedAt}}'],
      { timeoutMs: 30_000 },
    );
    if (res.code !== 0) throw new Error(`列出沙箱容器失败：${res.stderr.slice(0, 300)}`);
    const now = Date.now();
    const stale: string[] = [];
    for (const line of res.stdout.toString().split('\n')) {
      const [name, createdAt] = line.split('\t');
      if (!name || !createdAt) continue;
      // docker 的 CreatedAt 形如 "2026-12-03 07:20:00 +0800 CST"
      const created = Date.parse(createdAt.replace(/(\+[0-9]{4}) (\w+)$/, '$1'));
      if (!Number.isFinite(created)) continue;
      if (now - created >= maxAgeMs) stale.push(name);
    }
    for (const name of stale) {
      await runDocker(['rm', '-f', name], { timeoutMs: 60_000 });
    }
    return stale;
  }
}

// 驱动选择在 ./index.ts（docker / k8s 平级），这里不再导出工厂，避免两处判断分叉。
