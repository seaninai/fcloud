// 测试用的假沙箱（agent / ops / loop 的单测共用）。
//
// 2026-12：`withOp` 在令牌丢失时要杀掉沙箱里的重活进程组（`killHeavyProcessGroup` 用
// `exec` + `readFile`），所以 WithOpInput.sandbox 成了完整 `Sandbox`。测试里既不想
// 每个用例手写八个方法，也不想为了类型凑一堆空实现，所以统一在这里补：
//   - 采样 / OOM / exec / readFile / writeFile 都可以按用例注入；
//   - 没注入的走「无害默认」（exec 返回 exit 0、读不到文件）；
//   - 记录下每一次 exec，方便断言「有没有真的发 kill」。
import type { ExecResult, Sandbox } from '@fcloud/shared';
import type { SandboxSample } from '../sandbox/usage.js';

export interface FakeSandboxOptions {
  /** 采样返回什么；传函数则每次调用都求值。不传 = 没有 sampleUsage 方法。 */
  sampleUsage?: () => Promise<SandboxSample> | SandboxSample;
  /** OOM 采样；不传 = 没有 sampleOom 方法。 */
  sampleOom?: () => Promise<{ oomKilled: boolean | null; oomCount?: number | null }>;
  /** 预置的文件内容（按沙箱绝对路径）；readFile 找不到时抛错（与真沙箱一致）。 */
  files?: Record<string, string>;
  /** exec 的返回值；传函数可拿到命令串。默认 exitCode 0。 */
  exec?: (cmd: string) => ExecResult | Promise<ExecResult>;
  /** 是否真的有 sampleUsage 方法（某些用例要覆盖「老驱动没有这个方法」）。 */
  withoutSampleUsage?: boolean;
  /** 是否真的有 sampleOom 方法。 */
  withoutSampleOom?: boolean;
}

export interface FakeSandbox {
  sandbox: Sandbox;
  /** 收到的所有 exec 命令（按顺序）。 */
  commands: string[];
  /** 写入的文件（路径 → 内容）。 */
  written: Map<string, string>;
}

/**
 * 造一个能当 `Sandbox` 用的假实现。
 *
 * 注意 `destroy()` 默认是空操作但**会记录调用**（部分用例要断言「只销毁一次」）。
 */
export function makeFakeSandbox(opts: FakeSandboxOptions = {}): FakeSandbox & { destroyed: number } {
  const commands: string[] = [];
  const written = new Map<string, string>(Object.entries(opts.files ?? {}));
  const state = { destroyed: 0 };

  const execResult = (cmd: string): ExecResult => ({ exitCode: 0, stdout: '', stderr: '', durationMs: 0 });

  const sandbox = {
    id: 'fake-sandbox',
    async exec(cmd: string): Promise<ExecResult> {
      commands.push(cmd);
      return await (opts.exec ? opts.exec(cmd) : execResult(cmd));
    },
    async writeFile(path: string, data: string | Uint8Array): Promise<void> {
      written.set(path, typeof data === 'string' ? data : new TextDecoder().decode(data));
    },
    async readFile(path: string): Promise<Uint8Array> {
      const content = written.get(path);
      if (content === undefined) throw new Error(`ENOENT: ${path}`);
      return new TextEncoder().encode(content);
    },
    async putArchive(): Promise<void> {},
    async getArchive(): Promise<Uint8Array> {
      return new Uint8Array();
    },
    async destroy(): Promise<void> {
      state.destroyed += 1;
    },
    ...(opts.withoutSampleUsage
      ? {}
      : {
        async sampleUsage(): Promise<SandboxSample> {
          if (!opts.sampleUsage) return { cpuUseMicros: null, memPeakBytes: null };
          return await opts.sampleUsage();
        },
      }),
    ...(opts.withoutSampleOom
      ? {}
      : {
        async sampleOom() {
          if (!opts.sampleOom) return { oomKilled: null };
          return await opts.sampleOom();
        },
      }),
  } as unknown as Sandbox;

  return {
    sandbox,
    commands,
    written,
    get destroyed() {
      return state.destroyed;
    },
  };
}
